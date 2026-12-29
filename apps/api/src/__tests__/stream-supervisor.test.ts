import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../services/watch-guard.js', async (original) => ({
  ...await original<typeof import('../services/watch-guard.js')>(),
  screenWalletBatch: async () => {}, quarantineHotAddresses: vi.fn(async () => {}),
}));
import { quarantineHotAddresses } from '../services/watch-guard.js';
const mocks = vi.hoisted(() => ({ plan: vi.fn(), resume: vi.fn(), ingest: vi.fn() }));
vi.mock('../services/rate-limits.js', () => ({ eligibleSubscriptionPlan: mocks.plan, resumeAccountsAtSlot: mocks.resume }));
vi.mock('../services/parsed-transactions.js', () => ({ ingestParsedTransaction: mocks.ingest }));
vi.mock('../services/push.js', () => ({ drainNotificationJobs: vi.fn() }));
vi.mock('../services/telegram.js', () => ({ drainTelegramJobs: vi.fn() }));
vi.mock('../services/usdc-payments.js', () => ({ drainUsdcPayments: vi.fn() }));
vi.mock('../services/telegram-ga4.js', () => ({ drainTelegramGa4Events: vi.fn() }));
import { drainNotificationJobs } from '../services/push.js';
import { drainTelegramJobs } from '../services/telegram.js';
import { ParsedStreamSupervisor, parsedStreamUrl } from '../services/stream-supervisor.js';
class Socket {
  static OPEN = 1;
  static instances: Socket[] = [];
  readyState = 1;
  sent: any[] = [];
  closed = false;
  respondsToWirePing = true;
  handlers = new Map<string, Function[]>();
  constructor(public url: string) { Socket.instances.push(this); }
  addEventListener(name: string, handler: Function) { this.handlers.set(name, [...this.handlers.get(name) ?? [], handler]); }
  on(name: string, handler: Function) { this.addEventListener(name, handler); }
  emit(name: string, event: unknown = {}) { for (const handler of this.handlers.get(name) ?? []) handler(event); }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  ping() { if (this.respondsToWirePing) this.emit('pong'); }
  terminate() { this.close(); }
  close() { this.closed = true; this.readyState = 3; this.emit('close', { code: 1000 }); }
}
let supervisor: ParsedStreamSupervisor;
const plan = (addresses: string[], resuming: string[] = []) => ({ addresses, resuming, fingerprint: JSON.stringify([addresses, resuming]) });
const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };
const tx = (signature: string, slot = 101) => ({ data: JSON.stringify({ method: 'parsedTransactionNotification', params: { result: { context: { slot }, value: { transaction: { signature, slot, accountKeys: ['A'], blockTime: Date.now() / 1000 } } } } }) });
function answerPing(socket: Socket, result: unknown) {
  const ping = socket.sent.findLast(message => message.method === 'ping');
  socket.emit('message', { data: JSON.stringify({ id: ping.id, result }) });
}
function acknowledge(socket: Socket, result: unknown) {
  socket.emit('open');
  socket.emit('message', { data: JSON.stringify({ id: 1, result: 999 }) });
  socket.emit('message', { data: JSON.stringify({ id: 100000, result }) });
}
beforeEach(() => {
  vi.useFakeTimers(); vi.resetAllMocks(); Socket.instances = [];
  vi.stubEnv('HELIUS_API_KEY', 'test-key'); vi.stubGlobal('WebSocket', Socket);
  mocks.plan.mockResolvedValue(plan(['A', 'B']));
  mocks.resume.mockResolvedValue(undefined);
  supervisor = new ParsedStreamSupervisor(url => new Socket(url) as never);
});
afterEach(() => { supervisor.stop(); vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
describe('live-only stream', () => {
  it('migrates the retired production URL even when configured explicitly', async () => {
    vi.stubEnv('HELIUS_PARSED_STREAM_URL', 'wss://fs-beta.helius-rpc.com/');
    await supervisor.start();
    expect(Socket.instances[0].url).toBe('wss://beta.helius-rpc.com/?api-key=test-key');
    expect(parsedStreamUrl('wss://proxy.example/')).toBe('wss://proxy.example');
  });

  it('does not report healthy until every subscription is acknowledged', async () => {
    mocks.plan.mockResolvedValue(plan(Array.from({ length: 101 }, (_, index) => `wallet-${index}`)));
    expect(supervisor.isReadyForDeployment()).toBe(false);
    await supervisor.start();
    const socket = Socket.instances[0];
    expect(supervisor.isReadyForDeployment()).toBe(true);
    expect(supervisor.isHealthy()).toBe(false);
    socket.emit('open');
    socket.emit('message', { data: JSON.stringify({ id: 1, result: 101 }) });
    await flush();
    expect(supervisor.isHealthy()).toBe(false);
    socket.emit('message', { data: JSON.stringify({ id: 2, result: 102 }) });
    await flush();
    expect(supervisor.isHealthy()).toBe(true);
    socket.close();
    expect(supervisor.isHealthy()).toBe(false);
    expect(supervisor.isReadyForDeployment()).toBe(true);
    supervisor.stop();
    expect(supervisor.isReadyForDeployment()).toBe(false);
  });

  it('terminates and reconnects when the subscription acknowledgement never arrives', async () => {
    await supervisor.start();
    const socket = Socket.instances[0];
    socket.emit('open');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(socket.closed).toBe(true);
    expect(supervisor.isHealthy()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(Socket.instances).toHaveLength(2);
  });

  it('keeps deployment readiness during prolonged upstream rejection but not a stale database plan', async () => {
    await supervisor.start();
    // The old instance can occupy the upstream slot for an entire rollout.
    await vi.advanceTimersByTimeAsync(12 * 60_000);
    expect(Socket.instances.length).toBeGreaterThan(1);
    expect(supervisor.isReadyForDeployment()).toBe(true);
    expect(supervisor.isHealthy()).toBe(false);
    mocks.plan.mockImplementation(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(supervisor.isReadyForDeployment()).toBe(false);
    expect(supervisor.isHealthy()).toBe(false);
  });

  it('reconnects a half-open connection even though MongoDB refreshes succeed', async () => {
    await supervisor.start();
    const socket = Socket.instances[0];
    acknowledge(socket, 200);
    await flush();
    expect(supervisor.isHealthy()).toBe(true);
    socket.respondsToWirePing = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socket.closed).toBe(true);
    expect(supervisor.isHealthy()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(Socket.instances).toHaveLength(2);
    acknowledge(Socket.instances[1], 350);
    await flush();
    expect(supervisor.isHealthy()).toBe(true);
  });

  it('keeps quiet connected wallets healthy using actual WebSocket pongs', async () => {
    await supervisor.start();
    const socket = Socket.instances[0];
    acknowledge(socket, 200);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(Socket.instances).toHaveLength(1);
    expect(supervisor.isHealthy()).toBe(true);
  });

  it('reconnects a silent but ping-responsive stream when REST confirms newer activity', async () => {
    const rpc = vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: [{ slot: 900 }] })));
    vi.stubGlobal('fetch', rpc);
    await supervisor.start();
    const socket = Socket.instances[0];
    acknowledge(socket, 200);
    await flush();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(rpc).toHaveBeenCalledWith(expect.stringContaining('mainnet.helius-rpc.com'), expect.objectContaining({
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSignaturesForAddress', params: ['A', { limit: 1, commitment: 'confirmed' }] }),
    }));
    expect(socket.closed).toBe(true);
    expect(supervisor.isHealthy()).toBe(false);
  });

  it('processes live frames with a fallback slot when JSON-RPC ping provides no slot', async () => {
    mocks.plan.mockResolvedValue(plan(['A']));
    const rpc = vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: 100 })));
    vi.stubGlobal('fetch', rpc);
    await supervisor.start();
    const socket = Socket.instances[0];
    acknowledge(socket, null);
    await vi.advanceTimersByTimeAsync(1_500);
    await flush();
    expect(mocks.resume).toHaveBeenCalledWith(['A'], 100);
    socket.emit('message', tx('fresh', 400));
    await flush();
    expect(mocks.ingest).toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('only ingests new frames on startup, reconnect and wallet changes without fetching history', async () => {
    const rpc = vi.fn();
    vi.stubGlobal('fetch', rpc);
    vi.stubEnv('ORBITFLARE_API_KEY', 'orbit-key');
    vi.stubEnv('HELIUS_BACKFILL_MAX_PAGES', '20'); // leftover deployment configuration
    await supervisor.start();
    const first = Socket.instances[0];
    acknowledge(first, 200);
    await flush();
    const receivedAt = Date.now();
    first.emit('message', tx('fresh', 220));
    vi.setSystemTime(receivedAt + 1_250);
    await flush();
    expect(mocks.ingest).toHaveBeenCalledWith(expect.objectContaining({ signature: 'fresh' }), expect.objectContaining({
      streamTiming: { streamReceivedAt: receivedAt, streamProcessingStartedAt: receivedAt + 1_250 },
    }));
    first.close();
    await vi.advanceTimersByTimeAsync(1_000);
    acknowledge(Socket.instances[1], 500);
    await flush();
    mocks.plan.mockResolvedValue(plan(['A', 'B', 'C']));
    await supervisor.refreshSubscriptions();
    const current = Socket.instances[2];
    acknowledge(current, { slot: 800 });
    current.emit('message', tx('next', 801));
    await vi.advanceTimersByTimeAsync(31_000);
    expect(current.url).toBe('wss://beta.helius-rpc.com/?api-key=test-key');
    expect(mocks.ingest.mock.calls.map(([event]) => event.signature)).toEqual(['fresh', 'next']);
    expect(mocks.resume).toHaveBeenLastCalledWith(['A', 'B', 'C'], 800);
    expect(rpc).not.toHaveBeenCalled();
    expect(supervisor.isHealthy()).toBe(true);
  });
});
describe('upstream quota enforcement', () => {
  it('cuts a failed-frame flood before slow ingestion and keeps unrelated wallets subscribed', async () => {
    await supervisor.start();
    const socket = Socket.instances[0];
    mocks.ingest.mockImplementation(() => new Promise(() => {}));
    for (let n = 0; n < 20; n++) {
      socket.emit('message', { data: JSON.stringify({ method: 'parsedTransactionNotification', params: {
        result: { context: { slot: n }, value: { transaction: { signature: String(n), status: 'error', accountKeys: ['A', 'A'] } } },
      } }) });
    }
    await flush();
    expect(quarantineHotAddresses).toHaveBeenCalledExactlyOnceWith(['A']);
    expect(socket.closed).toBe(true);
    Socket.instances[1].emit('open');
    expect(Socket.instances[1].sent[0].params[0].accounts.include).toEqual(['B']);
  });
  it('keeps draining mobile pushes while a portfolio Telegram command is slow', async () => {
    vi.mocked(drainTelegramJobs).mockReturnValue(new Promise(() => {}));
    await supervisor.start();
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(drainTelegramJobs).toHaveBeenCalledTimes(1);
    expect(drainNotificationJobs).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(drainTelegramJobs).toHaveBeenCalledTimes(1);
    expect(drainNotificationJobs).toHaveBeenCalledTimes(2);
  });
  it('physically removes paused addresses from Helius subscriptions', async () => {
    await supervisor.start(); Socket.instances[0].emit('open');
    expect(Socket.instances[0].sent[0].params[0].accounts.include).toEqual(['A', 'B']);
    mocks.plan.mockResolvedValue(plan(['B'])); await supervisor.refreshSubscriptions();
    expect(Socket.instances[0].closed).toBe(true);
    Socket.instances[1].emit('open');
    expect(Socket.instances[1].sent[0].params[0].accounts.include).toEqual(['B']);
  });
  it('refreshes immediately after cooldown and discards queued frames from closed sockets', async () => {
    await supervisor.start(); const socket = Socket.instances[0];
    mocks.ingest.mockImplementationOnce(async (_tx, options) => { mocks.plan.mockResolvedValue(plan([])); await options.onCooldown(); });
    socket.emit('message', tx('first')); socket.emit('message', tx('already-queued'));
    await flush();
    expect(mocks.ingest).toHaveBeenCalledTimes(1); expect(socket.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(Socket.instances).toHaveLength(1);
  });
  it('uses a fresh provider ping to initialize resumption after a pause', async () => {
    mocks.plan.mockResolvedValue(plan(['A'], ['user']));
    await supervisor.start(); const socket = Socket.instances[0]; socket.emit('open');
    socket.emit('message', { data: JSON.stringify({ id: 1, result: 999 }) });
    socket.emit('message', { data: JSON.stringify({ id: 100000, result: 500 }) });
    await flush();
    expect(mocks.resume).toHaveBeenCalledWith(['A'], 500);
  });
  it('accepts the observed Helius { slot } ping response for resumption only', async () => {
    mocks.plan.mockResolvedValue(plan(['A'], ['user']));
    await supervisor.start();
    const socket = Socket.instances[0];
    acknowledge(socket, { slot: 500 });
    await flush();
    expect(mocks.resume).toHaveBeenCalledExactlyOnceWith(['A'], 500);
    answerPing(socket, { slot: 510 });
    await flush();
    expect(mocks.resume).toHaveBeenCalledTimes(1);
  });
  it('uses a confirmed RPC slot if the stream ping has no usable slot', async () => {
    mocks.plan.mockResolvedValue(plan(['A'], ['user']));
    const rpc = vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: 600 })));
    vi.stubGlobal('fetch', rpc);
    await supervisor.start();
    const socket = Socket.instances[0];
    acknowledge(socket, true); // Boolean acknowledgements are not slot 1.
    await flush();
    expect(mocks.resume).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(rpc).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('mainnet.helius-rpc.com'), expect.objectContaining({
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSlot', params: [{ commitment: 'confirmed' }] }),
    }));
    expect(mocks.resume).toHaveBeenCalledExactlyOnceWith(['A'], 600);
  });
  it('retries a missing anchor without blocking live frames or resuming on a closed socket', async () => {
    mocks.plan.mockResolvedValue(plan(['A'], ['user']));
    let reply!: (response: Response) => void;
    const rpc = vi.fn().mockRejectedValueOnce(new Error('RPC not available'))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { reply = resolve; }));
    vi.stubGlobal('fetch', rpc);
    await supervisor.start();
    const socket = Socket.instances[0];
    acknowledge(socket, null);
    await vi.advanceTimersByTimeAsync(1_500);
    socket.emit('message', tx('still-live'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(mocks.ingest).toHaveBeenCalledTimes(1);
    expect(mocks.resume).not.toHaveBeenCalled();
    supervisor.stop();
    reply(new Response(JSON.stringify({ result: 600 })));
    await flush();
    expect(mocks.resume).not.toHaveBeenCalled();
  });
});
