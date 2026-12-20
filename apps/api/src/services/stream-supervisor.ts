import type { ParsedSolanaTransaction } from '../chains/solana.js';
import { collections } from '../db.js';
import { backfillParsedEvents } from './parsed-events.js';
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
const RECOVERY_RETRY_MS = 30_000;
const SLOT_PING_GRACE_MS = 1_500;
const SLOT_RPC_TIMEOUT_MS = 5_000;
const SUBSCRIPTION_TIMEOUT_MS = 20_000;
const TRANSPORT_PING_MS = 15_000;
const TRANSPORT_TIMEOUT_MS = 60_000;
const PROCESSING_TIMEOUT_MS = 120_000;
const DRAIN_TIMEOUT_MS = 5 * 60_000;
const CHECKPOINT_INTERVAL_MS = 15_000;
const QUIET_STREAM_PROBE_MS = 10 * 60_000;
// Confirmed frames can arrive out of order. Replay the overlapping slots
// inclusively on reconnect; never advance from an unrelated RPC getSlot.
const CHECKPOINT_OVERLAP_SLOTS = 150;

type ConnectionHealth = {
  lastTransportAt: number;
  lastProgressAt: number;
  pending: number;
  acknowledged: boolean;
  recovered: boolean;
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

async function confirmedRpcSlot(apiKey: string, signal: AbortSignal): Promise<number> {
  const response = await fetch(`https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(apiKey)}`, {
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
// one watched account. This is diagnostic only; it must never move checkpoints.
async function newestAddressSlot(apiKey: string, address: string, signal: AbortSignal) {
  const response = await fetch(`https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(apiKey)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSignaturesForAddress',
      params: [address, { limit: 1, commitment: 'confirmed' }] }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(SLOT_RPC_TIMEOUT_MS)]),
  });
  if (!response.ok) return null;
  const payload = await response.json() as { result?: Array<{ slot?: number }> };
  return positiveSlot(payload.result?.[0]?.slot);
}

async function getCheckpoint(id: string) {
  const db = await collections();
  const row = await db.pipelineCheckpoints.findOne({ _id: id });
  return row?.lastSlot ?? null;
}

async function saveCheckpoint(id: string, slot: number) {
  const db = await collections();
  await db.pipelineCheckpoints.updateOne(
    { _id: id },
    { $max: { lastSlot: slot }, $set: { updatedAt: new Date() } },
    { upsert: true },
  );
}

export const addressCheckpointId = (address: string) => `solana-parsed-address:${address}`;

async function saveAddressCheckpoints(addresses: string[], slot: number) {
  const db = await collections();
  const updatedAt = new Date();
  await db.pipelineCheckpoints.bulkWrite(addresses.map(address => ({
    updateOne: {
      filter: { _id: addressCheckpointId(address) },
      update: { $max: { lastSlot: slot }, $set: { updatedAt } },
      upsert: true,
    },
  })), { ordered: false });
}

export async function backfillTrackedAddresses(addresses: string[], currentSlot: number, onCooldown?: () => Promise<void>, shouldContinue: () => boolean = () => true, signal?: AbortSignal) {
  const queue = [...addresses];
  const concurrency = Math.min(positiveInteger(process.env.HELIUS_BACKFILL_CONCURRENCY, 4, 16), queue.length);
  const results = await Promise.allSettled(Array.from({ length: concurrency }, async () => {
    while (queue.length && shouldContinue()) {
      const address = queue.shift();
      if (!address) return;
      const id = addressCheckpointId(address);
      const previousSlot = await getCheckpoint(id);
      if (shouldContinue() && previousSlot != null && currentSlot > previousSlot) {
        await backfillParsedEvents(address, previousSlot, currentSlot, 20, { onCooldown, shouldContinue, signal });
      }
      if (shouldContinue()) await saveCheckpoint(id, currentSlot);
    }
  }));
  // Wait for all lanes to finish before a retry can start new history requests.
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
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

  constructor(private readonly createSocket: (url: string) => WebSocket =
    url => new WebSocket(url, { handshakeTimeout: SUBSCRIPTION_TIMEOUT_MS })) {}

  async start() {
    if (!process.env.HELIUS_API_KEY) throw new Error('HELIUS_API_KEY is not configured');
    await this.migrateLegacyCheckpoints();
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

  isRecovering() {
    return [...this.connectionHealth.values()].some(connection => connection.acknowledged && !connection.recovered);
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

  private async migrateLegacyCheckpoints() {
    const db = await collections();
    if (await db.pipelineCheckpoints.findOne({ _id: { $regex: '^solana-parsed-address:' } })) return;
    const { addresses } = await eligibleSubscriptionPlan();
    const groups = chunks(addresses, ADDRESSES_PER_CONNECTION);
    for (const [index, group] of groups.entries()) {
      const previous = await getCheckpoint(`solana-parsed-stream:${index}`);
      if (previous == null) continue;
      for (const address of group) await saveCheckpoint(addressCheckpointId(address), previous);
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
    const plan = await eligibleSubscriptionPlan();
    const { addresses, fingerprint } = plan;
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
      pending: 0, acknowledged: false, recovered: false,
    };
    this.connectionHealth.set(connectionIndex, health);
    const pingIds = new Set<number>();
    const subscriptionIds = new Set(streamSubscriptions(addresses, true).map((request) => request.id));
    let pingSequence = 0;
    let processing = Promise.resolve();
    let processingFailed = false;
    let pingTimer: NodeJS.Timeout | undefined;
    let transportTimer: NodeJS.Timeout | undefined;
    let subscriptionTimer: NodeJS.Timeout | undefined;
    let recoveryStarted = false;
    let recovered = false;
    let closed = false;
    let recoveryTimer: NodeJS.Timeout | undefined;
    let slotFallbackTimer: NodeJS.Timeout | undefined;
    let latestDurableLiveSlot = 0;
    let checkpointSlot = 0;
    let lastCheckpointAt = 0;
    let lastLiveFrameAt = Date.now();
    let lastProbeAt = Date.now();
    let probeAddress = addresses[0];
    let probing = false;
    const recoveryController = new AbortController();
    const current = () => !closed && !processingFailed && !this.stopped && generation === this.generation;
    const received = () => { health.lastTransportAt = Date.now(); };

    const checkpointLiveProgress = async () => {
      if (!current() || !recovered || Date.now() - lastCheckpointAt < CHECKPOINT_INTERVAL_MS) return;
      const safeSlot = latestDurableLiveSlot - CHECKPOINT_OVERLAP_SLOTS;
      if (safeSlot <= checkpointSlot) return;
      await saveAddressCheckpoints(addresses, safeSlot);
      checkpointSlot = safeSlot;
      lastCheckpointAt = Date.now();
    };

    const probeQuietStream = async () => {
      if (!current() || !recovered || health.pending || probing || !probeAddress) return;
      const now = Date.now();
      if (now - lastLiveFrameAt < QUIET_STREAM_PROBE_MS || now - lastProbeAt < QUIET_STREAM_PROBE_MS) return;
      probing = true;
      lastProbeAt = now;
      const frameAt = lastLiveFrameAt;
      try {
        const upstreamSlot = await newestAddressSlot(apiKey, probeAddress, recoveryController.signal);
        const durableSlot = Math.max(latestDurableLiveSlot, checkpointSlot);
        if (current() && frameAt === lastLiveFrameAt && !health.pending && durableSlot
          && upstreamSlot !== null && upstreamSlot > durableSlot + CHECKPOINT_OVERLAP_SLOTS) {
          console.warn('solana_stream_quiet_with_confirmed_activity', { connectionIndex });
          socket.terminate();
        }
      } catch {
        // A failed probe is inconclusive, not proof the live socket is broken.
      } finally { probing = false; }
    };

    const recover = async (slot: number) => {
      if (!current()) return;
      const startedAt = Date.now();
      try {
        await backfillTrackedAddresses(
          addresses, slot, () => this.refreshSubscriptions(), current, recoveryController.signal,
        );
        if (!current()) return;
        recovered = true;
        health.recovered = true;
        checkpointSlot = slot;
        console.info('solana_stream_recovery_complete', { connectionIndex, slot, durationMs: Date.now() - startedAt });
      } catch (error) {
        if (!current()) return;
        // A slow or unavailable REST endpoint must not tear down a healthy live socket.
        const reason = error instanceof Error
          ? error.message.match(/^Helius Parsed Events failed \(\d{3}\)/)?.[0] ?? error.name : 'UnknownError';
        console.warn('solana_stream_recovery_retry', { connectionIndex, slot, durationMs: Date.now() - startedAt, reason });
        recoveryTimer = setTimeout(() => { void recover(slot); }, RECOVERY_RETRY_MS);
      }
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

    const beginRecovery = async (slot: number, source: 'stream_ping' | 'confirmed_rpc') => {
      if (recoveryStarted || !current() || subscriptionIds.size !== 0) return;
      recoveryStarted = true;
      clearTimeout(slotFallbackTimer);
      // Apply the live slot floor before history runs. Paused transactions must not replay.
      await resumeAccountsAtSlot(addresses, slot);
      console.info('solana_stream_recovery_anchor', { connectionIndex, slot, source });
      void recover(slot);
    };

    const lookupRecoverySlot = async () => {
      if (recoveryStarted || !current()) return;
      try {
        const slot = await confirmedRpcSlot(apiKey, recoveryController.signal);
        // Order the database resume with live frames and ignore stale sockets or a winning ping.
        enqueue(() => beginRecovery(slot, 'confirmed_rpc'));
      } catch (error) {
        if (recoveryStarted || !current()) return;
        // Keep the socket live and do not log transport errors that can contain the API key.
        console.warn('solana_stream_recovery_anchor_retry', { connectionIndex, reason: error instanceof Error ? error.name : 'UnknownError' });
        slotFallbackTimer = setTimeout(() => { void lookupRecoverySlot(); }, RECOVERY_RETRY_MS);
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

    socket.addEventListener('message', (event) => {
      if (!current()) return;
      received();
      const streamReceivedAt = Date.now();
      enqueue(async () => {
        const streamProcessingStartedAt = Date.now();
        const message = JSON.parse(await messageText(event.data)) as RpcResponse | StreamNotification;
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
            slotFallbackTimer = setTimeout(() => { void lookupRecoverySlot(); }, SLOT_PING_GRACE_MS);
          }
          return;
        }
        if ('id' in message && message.id != null && pingIds.delete(message.id)) {
          const slot = pingSlot(message.result);
          if (slot !== null && subscriptionIds.size === 0) {
            if (!recoveryStarted) {
              await beginRecovery(slot, 'stream_ping');
            } else if (recovered) {
              // All live frames before this ping are durable, and its historical
              // range has already been covered. Avoid skipping a recovery gap.
              await saveAddressCheckpoints(addresses, slot);
              checkpointSlot = Math.max(checkpointSlot, slot);
              lastCheckpointAt = Date.now();
            }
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
            latestDurableLiveSlot = Math.max(latestDurableLiveSlot, positiveSlot(transaction.slot) ?? 0);
            await checkpointLiveProgress();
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
      recoveryController.abort();
      if (recoveryTimer) clearTimeout(recoveryTimer);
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
