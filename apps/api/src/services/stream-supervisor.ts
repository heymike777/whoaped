import type { ParsedSolanaTransaction } from '../chains/solana.js';
import { mainnetRpc } from './mainnet-rpc.js';
import {
  ADDRESSES_PER_CONNECTION,
  chunks,
  streamSubscriptions,
} from './parsed-stream-protocol.js';
import { ingestParsedTransaction } from './parsed-transactions.js';
import { drainNotificationJobs } from './push.js';
import { drainUsdcPayments } from './usdc-payments.js';
import { drainTelegramJobs } from './telegram.js';
import { drainTelegramGa4Events } from './telegram-ga4.js';
import { eligibleSubscriptionPlan, resumeAccountsAtSlot } from './rate-limits.js';
import { StreamTimingReporter } from './stream-timing.js';
import { AddressTraffic, quarantineHotAddresses, screenWalletBatch } from './watch-guard.js';
import { solanaAdapter } from '../chains/solana.js';
import WebSocket from 'ws';

function positiveInteger(value: string | undefined, fallback: number, maximum = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(Math.floor(parsed), maximum) : fallback;
}

const DEFAULT_STREAM_URL = 'wss://beta.helius-rpc.com';
// Existing DigitalOcean deployments still have the retired beta URL in runtime env.
// Migrate that exact legacy host, while retaining explicit custom gateway overrides.
export function parsedStreamUrl(configured = process.env.HELIUS_PARSED_STREAM_URL) {
  const url = new URL(configured?.trim() || DEFAULT_STREAM_URL);
  if (url.hostname === 'fs-beta.helius-rpc.com') url.hostname = 'beta.helius-rpc.com';
  return url.toString().replace(/\/$/, '');
}
const REFRESH_MS = positiveInteger(process.env.HELIUS_WALLET_REFRESH_MS, 5_000);
const PING_MS = positiveInteger(process.env.HELIUS_STREAM_PING_MS, 240_000, 540_000);
const SLOT_RETRY_MS = 30_000;
const SLOT_PING_GRACE_MS = 1_500;
const SLOT_RPC_TIMEOUT_MS = 5_000;
const SUBSCRIPTION_TIMEOUT_MS = 20_000;
const TRANSPORT_PING_MS = 15_000;
const TRANSPORT_TIMEOUT_MS = 60_000;
const PROCESSING_TIMEOUT_MS = 120_000;
const DRAIN_TIMEOUT_MS = 5 * 60_000;
const QUIET_STREAM_PROBE_MS = 10 * 60_000;
const PROBE_SLOT_GRACE = 150;

type ConnectionHealth = {
  lastTransportAt: number;
  lastProgressAt: number;
  pending: number;
  acknowledged: boolean;
};

type StreamValue = {
  transaction: ParsedSolanaTransaction;
  instructions?: ParsedSolanaTransaction['instructions'];
};

type StreamNotification = {
  method: 'parsedTransactionNotification';
  params: {
    result: {
      context: { slot: number };
      value: StreamValue;
    };
  };
};

type RpcResponse = {
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string };
};

function positiveSlot(value: unknown): number | null {
  const slot = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof slot === 'number' && Number.isSafeInteger(slot) && slot > 0 ? slot : null;
}

function pingSlot(result: unknown): number | null {
  // Parsed Streams currently returns { slot }; keep accepting the older scalar reply.
  return result !== null && typeof result === 'object' && 'slot' in result
    ? positiveSlot(result.slot)
    : positiveSlot(result);
}

async function confirmedRpcSlot(signal: AbortSignal): Promise<number> {
  const response = await mainnetRpc({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSlot', params: [{ commitment: 'confirmed' }] }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(SLOT_RPC_TIMEOUT_MS)]),
  });
  if (!response.ok) throw new Error(`Slot RPC returned ${response.status}`);
  const payload = await response.json() as RpcResponse;
  const slot = payload.error ? null : positiveSlot(payload.result);
  if (slot === null) throw new Error('Slot RPC did not return a valid slot');
  return slot;
}

// On an apparently quiet connection, look for a newer confirmed signature for
// one watched account. This only checks stream liveness; it never ingests older transactions.
async function newestAddressSlot(address: string, signal: AbortSignal) {
  const response = await mainnetRpc({
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSignaturesForAddress',
      params: [address, { limit: 1, commitment: 'confirmed' }] }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(SLOT_RPC_TIMEOUT_MS)]),
  });
  if (!response.ok) return null;
  const payload = await response.json() as { result?: Array<{ slot?: number }> };
  return positiveSlot(payload.result?.[0]?.slot);
}

function streamTransaction(notification: StreamNotification): ParsedSolanaTransaction {
  const value = notification.params.result.value;
  return {
    ...value.transaction,
    slot: value.transaction.slot ?? notification.params.result.context.slot,
    instructions: value.instructions ?? value.transaction.instructions ?? [],
  };
}

async function messageText(data: unknown) {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (typeof Blob !== 'undefined' && data instanceof Blob) return data.text();
  return String(data);
}

export class ParsedStreamSupervisor {
  private generation = 0;
  private fingerprint = '';
  private sockets = new Set<WebSocket>();
  private stopped = false;
  private refreshTimer?: NodeJS.Timeout;
  private pushTimer?: NodeJS.Timeout;
  private readonly activeDrains = new Set<string>();
  private readonly lastSuccessfulDrain = new Map<string, number>();
  private readonly timing = new StreamTimingReporter();
  private lastRefreshAt = 0;
  private expectedConnections = 0;
  private watchedAddresses = 0;
  private lastLiveFrameAt = Date.now();
  private readonly connectionHealth = new Map<number, ConnectionHealth>();
  private lastDrainStartedAt = 0;
  private refreshing?: Promise<void>;
  private screening?: Promise<void>;
  private readonly traffic = new AddressTraffic();

  constructor(private readonly createSocket: (url: string) => WebSocket =
    url => new WebSocket(url, { handshakeTimeout: SUBSCRIPTION_TIMEOUT_MS })) {}

  async start() {
    if (!process.env.HELIUS_API_KEY) throw new Error('HELIUS_API_KEY is not configured');
    await this.refreshSubscriptions();
    if (this.stopped) return;
    this.lastDrainStartedAt = Date.now();
    this.refreshTimer = setInterval(() => {
      this.refreshSubscriptions().catch((error) => console.error('Wallet subscription refresh failed', error));
    }, REFRESH_MS);
    this.pushTimer = setInterval(() => {
      this.drainPush().catch((error) => console.error('Notification drain failed', error));
    }, 1_000);
  }

  stop() {
    this.stopped = true;
    this.generation += 1;
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    if (this.pushTimer) clearInterval(this.pushTimer);
    for (const socket of this.sockets) socket.close(1000, 'worker stopping');
    this.sockets.clear();
    this.connectionHealth.clear();
  }

  // Deployment readiness is about the worker and its database-backed plan,
  // not the upstream connection. During a rolling deploy the old worker may
  // still hold the Helius connection, and the replacement can retry it safely.
  isReadyForDeployment() {
    const maximumRefreshAge = Math.max(REFRESH_MS * 3, 30_000);
    return !this.stopped && this.lastRefreshAt > 0 && Date.now() - this.lastRefreshAt <= maximumRefreshAge;
  }

  isHealthy() {
    const now = Date.now();
    return this.isReadyForDeployment()
      && this.connectionHealth.size === this.expectedConnections
      && [...this.connectionHealth.values()].every(connection => connection.acknowledged
        && now - connection.lastTransportAt < TRANSPORT_TIMEOUT_MS
        && (!connection.pending || now - connection.lastProgressAt < PROCESSING_TIMEOUT_MS))
      && ['push', 'telegram'].every(name => now - (this.lastSuccessfulDrain.get(name) ?? this.lastDrainStartedAt) < DRAIN_TIMEOUT_MS);
  }

  liveActivity() {
    return { watchedAddresses: this.watchedAddresses, lastLiveFrameAt: new Date(this.lastLiveFrameAt) };
  }

  private async drainPush() {
    // Portfolio commands may inspect many wallets. Do not let a slow Telegram
    // command stop mobile push delivery or the other background drains.
    for (const [name, drain] of [
      ['push', drainNotificationJobs], ['telegram', drainTelegramJobs],
      ['payments', drainUsdcPayments], ['analytics', drainTelegramGa4Events],
    ] as const) {
      if (this.activeDrains.has(name)) continue;
      this.activeDrains.add(name);
      void Promise.resolve().then(async () => {
        await drain();
        this.lastSuccessfulDrain.set(name, Date.now());
      })
        .catch(error => console.error(`${name} drain failed`, { reason: error instanceof Error ? error.name : 'UnknownError' }))
        .finally(() => this.activeDrains.delete(name));
    }
  }

  async refreshSubscriptions() {
    if (this.stopped) return;
    while (this.refreshing) await this.refreshing;
    if (this.stopped) return;
    this.refreshing = this.rebuildSubscriptions().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private async rebuildSubscriptions() {
    // Keep readiness, socket health and notification drains independent of RPC latency.
    this.screening ??= screenWalletBatch()
      .catch(() => console.warn('watch_guard_check_failed'))
      .finally(() => { this.screening = undefined; });
    const plan = await eligibleSubscriptionPlan();
    if (this.stopped) return;
    this.traffic.prune();
    const addresses = plan.addresses.filter(address => !this.traffic.blocked(address));
    const fingerprint = JSON.stringify([addresses, plan.resuming]);
    this.lastRefreshAt = Date.now();
    if (fingerprint === this.fingerprint) return;

    this.fingerprint = fingerprint;
    this.generation += 1;
    const generation = this.generation;
    for (const socket of this.sockets) socket.close(1000, 'wallet set changed');
    this.sockets.clear();
    this.connectionHealth.clear();
    this.expectedConnections = 0;
    if (!this.watchedAddresses && addresses.length) this.lastLiveFrameAt = Date.now();
    this.watchedAddresses = addresses.length;

    if (!addresses.length) {
      console.log('Parsed Streams idle: no active Solana wallets');
      return;
    }

    const groups = chunks(addresses, ADDRESSES_PER_CONNECTION);
    this.expectedConnections = groups.length;
    console.log(`Opening ${groups.length} Parsed Streams connection(s) for ${addresses.length} wallets`);
    groups.forEach((group, index) => this.connect(group, index, generation, 1_000));
  }

  private connect(addresses: string[], connectionIndex: number, generation: number, backoffMs: number) {
    if (this.stopped || generation !== this.generation) return;
    const apiKey = process.env.HELIUS_API_KEY as string;
    const socket = this.createSocket(`${parsedStreamUrl()}/?api-key=${encodeURIComponent(apiKey)}`);
    const health: ConnectionHealth = {
      lastTransportAt: Date.now(), lastProgressAt: Date.now(),
      pending: 0, acknowledged: false,
    };
    this.connectionHealth.set(connectionIndex, health);
    const pingIds = new Set<number>();
    const subscriptionIds = new Set(streamSubscriptions(addresses, true).map((request) => request.id));
    const subscribed = new Set(addresses);
    let pingSequence = 0;
    let processing = Promise.resolve();
    let processingFailed = false;
    let pingTimer: NodeJS.Timeout | undefined;
    let transportTimer: NodeJS.Timeout | undefined;
    let subscriptionTimer: NodeJS.Timeout | undefined;
    let anchored = false;
    let closed = false;
    let slotFallbackTimer: NodeJS.Timeout | undefined;
    let latestLiveSlot = 0;
    let lastLiveFrameAt = Date.now();
    let lastProbeAt = Date.now();
    let probeAddress = addresses[0];
    let probing = false;
    const controller = new AbortController();
    const current = () => !closed && !processingFailed && !this.stopped && generation === this.generation;
    const received = () => { health.lastTransportAt = Date.now(); };

    const probeQuietStream = async () => {
      if (!current() || health.pending || probing || !probeAddress) return;
      const now = Date.now();
      if (now - lastLiveFrameAt < QUIET_STREAM_PROBE_MS || now - lastProbeAt < QUIET_STREAM_PROBE_MS) return;
      probing = true;
      lastProbeAt = now;
      const frameAt = lastLiveFrameAt;
      try {
        const upstreamSlot = await newestAddressSlot(probeAddress, controller.signal);
        const lastSeen = latestLiveSlot;
        if (current() && frameAt === lastLiveFrameAt && !health.pending && lastSeen
          && upstreamSlot !== null && upstreamSlot > lastSeen + PROBE_SLOT_GRACE) {
          console.warn('solana_stream_quiet_with_confirmed_activity', { connectionIndex });
          socket.terminate();
        }
      } catch {
        // A failed probe is inconclusive, not proof the live socket is broken.
      } finally { probing = false; }
    };

    const enqueue = (task: () => Promise<void>) => {
      if (!health.pending) health.lastProgressAt = Date.now();
      health.pending += 1;
      processing = processing.then(async () => {
        if (!current()) return;
        await task();
      }).catch((error) => {
        console.error(`Parsed Streams processing failed for connection ${connectionIndex}`, { reason: error instanceof Error ? error.name : 'UnknownError' });
        if (current()) {
          processingFailed = true;
          socket.terminate();
        }
      }).finally(() => {
        health.pending -= 1;
        health.lastProgressAt = Date.now();
      });
    };

    const anchorLiveStream = async (slot: number, source: 'stream_ping' | 'confirmed_rpc') => {
      if (anchored || !current() || subscriptionIds.size !== 0) return;
      anchored = true;
      clearTimeout(slotFallbackTimer);
      // Set the post-pause boundary once. Never fetch history, even after a disconnect.
      await resumeAccountsAtSlot(addresses, slot);
      console.info('solana_stream_live_anchor', { connectionIndex, slot, source });
      latestLiveSlot = Math.max(latestLiveSlot, slot);
    };

    const lookupLiveSlot = async () => {
      if (anchored || !current()) return;
      try {
        const slot = await confirmedRpcSlot(controller.signal);
        // Order the database resume with live frames and ignore stale sockets or a winning ping.
        enqueue(() => anchorLiveStream(slot, 'confirmed_rpc'));
      } catch (error) {
        if (anchored || !current()) return;
        // Keep the socket live and do not log transport errors that can contain the API key.
        console.warn('solana_stream_live_anchor_retry', { connectionIndex, reason: error instanceof Error ? error.name : 'UnknownError' });
        slotFallbackTimer = setTimeout(() => { void lookupLiveSlot(); }, SLOT_RETRY_MS);
      }
    };

    const sendPing = () => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const id = 100_000 + pingSequence++;
      // Some gateways don't implement JSON-RPC ping. Keep at most the two
      // newest requests and use protocol-level frames for actual liveness.
      while (pingIds.size >= 2) pingIds.delete(pingIds.values().next().value!);
      pingIds.add(id);
      socket.send(JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }));
    };

    this.sockets.add(socket);
    subscriptionTimer = setTimeout(() => {
      if (!current() || health.acknowledged) return;
      console.warn('solana_stream_subscription_timeout', { connectionIndex });
      socket.terminate();
    }, SUBSCRIPTION_TIMEOUT_MS);
    socket.on('ping', received);
    socket.on('pong', received);
    transportTimer = setInterval(() => {
      if (!current()) return;
      if (Date.now() - health.lastTransportAt >= TRANSPORT_TIMEOUT_MS
        || (health.pending && Date.now() - health.lastProgressAt >= PROCESSING_TIMEOUT_MS)) {
        console.warn('solana_stream_watchdog_reconnect', { connectionIndex });
        socket.terminate();
        return;
      }
      if (socket.readyState === WebSocket.OPEN) socket.ping();
      void probeQuietStream();
    }, TRANSPORT_PING_MS);
    socket.addEventListener('open', () => {
      if (!current()) return;
      received();
      for (const subscription of streamSubscriptions(addresses, true)) {
        socket.send(JSON.stringify(subscription));
      }
      sendPing();
      pingTimer = setInterval(sendPing, PING_MS);
      console.log(`Parsed Streams connection ${connectionIndex} opened; awaiting subscription acknowledgements`);
    });

    socket.addEventListener('message', async (event) => {
      if (!current()) return;
      received();
      const streamReceivedAt = Date.now();
      let message: RpcResponse | StreamNotification;
      try {
        message = JSON.parse(await messageText(event.data));
        if (!current()) return;
        if ('method' in message && message.method === 'parsedTransactionNotification') {
          // Meter the socket before the serial ingestion queue or any account filters.
          const matches = solanaAdapter.extractAddresses(streamTransaction(message)).filter(a => subscribed.has(a));
          const hot = matches.filter(a => this.traffic.record(a, streamReceivedAt));
          if (hot.length) {
            console.warn('watch_guard_live_pause', { count: hot.length });
            void quarantineHotAddresses(hot).catch(() => console.warn('watch_guard_persist_failed'));
            void this.refreshSubscriptions().catch(() => console.warn('watch_guard_refresh_failed'));
          }
          if (matches.length && matches.every(a => this.traffic.blocked(a))) return;
        }
      } catch {
        if (current()) socket.terminate();
        return;
      }
      enqueue(async () => {
        const streamProcessingStartedAt = Date.now();
        if ('error' in message && message.error) {
          if (message.id != null && subscriptionIds.has(message.id)) {
            console.warn('solana_stream_subscription_rejected', { connectionIndex, code: message.error.code });
            throw new Error('Parsed Streams subscription rejected');
          }
          if (message.id != null && pingIds.delete(message.id)) return;
          console.error('Parsed Streams RPC error', { connectionIndex, code: message.error.code });
          return;
        }
        if ('id' in message && message.id != null && subscriptionIds.delete(message.id)) {
          if (typeof message.result !== 'number' || !Number.isSafeInteger(message.result) || message.result < 0) {
            throw new Error('Parsed Streams returned an invalid subscription ID');
          }
          if (subscriptionIds.size === 0) {
            health.acknowledged = true;
            clearTimeout(subscriptionTimer);
            console.info('solana_stream_subscriptions_ready', { connectionIndex });
            sendPing();
            // Some Parsed Streams gateways return a keepalive acknowledgement, not a slot.
            // The timer also covers a missing response and does not block live processing.
            slotFallbackTimer = setTimeout(() => { void lookupLiveSlot(); }, SLOT_PING_GRACE_MS);
          }
          return;
        }
        if ('id' in message && message.id != null && pingIds.delete(message.id)) {
          const slot = pingSlot(message.result);
          if (slot !== null && subscriptionIds.size === 0) {
            if (!anchored) await anchorLiveStream(slot, 'stream_ping');
          }
          return;
        }
        if ('method' in message && message.method === 'parsedTransactionNotification') {
          const transaction = streamTransaction(message);
          lastLiveFrameAt = Date.now();
          this.lastLiveFrameAt = lastLiveFrameAt;
          probeAddress = addresses.find(address => transaction.accountKeys?.includes(address)) ?? probeAddress;
          try {
            await ingestParsedTransaction(transaction, {
              provider: 'helius-parsed-stream',
              streamTiming: { streamReceivedAt, streamProcessingStartedAt },
              onCooldown: () => this.refreshSubscriptions(),
            });
            latestLiveSlot = Math.max(latestLiveSlot, positiveSlot(transaction.slot) ?? 0);
          } finally {
            this.timing.record(connectionIndex, transaction, streamReceivedAt, streamProcessingStartedAt, Date.now());
          }
        }
      });
    });

    socket.addEventListener('error', () => {
      console.error('solana_stream_connection_error', { connectionIndex });
    });

    socket.addEventListener('close', (event) => {
      closed = true;
      controller.abort();
      clearTimeout(slotFallbackTimer);
      if (pingTimer) clearInterval(pingTimer);
      clearInterval(transportTimer);
      clearTimeout(subscriptionTimer);
      this.sockets.delete(socket);
      if (this.connectionHealth.get(connectionIndex) === health) this.connectionHealth.delete(connectionIndex);
      if (this.stopped || generation !== this.generation) return;
      const nextBackoff = Math.min(backoffMs * 2, 30_000);
      console.warn(`Parsed Streams connection ${connectionIndex} closed (${event.code}); retrying in ${backoffMs}ms`);
      setTimeout(() => this.connect(addresses, connectionIndex, generation, nextBackoff), backoffMs);
    });
  }
}
