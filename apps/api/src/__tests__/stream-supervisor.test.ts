import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ plan: vi.fn(), resume: vi.fn(), backfill: vi.fn(), ingest: vi.fn(), checkpoint: vi.fn(), save: vi.fn(), bulkSave: vi.fn() }));
vi.mock('../db.js', () => ({ collections: async () => ({ pipelineCheckpoints: { findOne: mocks.checkpoint, updateOne: mocks.save, bulkWrite: mocks.bulkSave } }) }));
vi.mock('../services/rate-limits.js', () => ({ eligibleSubscriptionPlan: mocks.plan, resumeAccountsAtSlot: mocks.resume }));
vi.mock('../services/parsed-events.js', () => ({ backfillParsedEvents: mocks.backfill }));
vi.mock('../services/parsed-transactions.js', () => ({ ingestParsedTransaction: mocks.ingest }));
vi.mock('../services/push.js', () => ({ drainNotificationJobs: vi.fn() }));
vi.mock('../services/telegram.js', () => ({ drainTelegramJobs: vi.fn() }));
vi.mock('../services/usdc-payments.js', () => ({ drainUsdcPayments: vi.fn() }));
vi.mock('../services/telegram-ga4.js', () => ({ drainTelegramGa4Events: vi.fn() }));
import { drainNotificationJobs } from '../services/push.js';
import { drainTelegramJobs } from '../services/telegram.js';
import { ParsedStreamSupervisor, addressCheckpointId, backfillTrackedAddresses, parsedStreamUrl } from '../services/stream-supervisor.js';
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
  mocks.plan.mockResolvedValue(plan(['A', 'B'])); mocks.checkpoint.mockResolvedValue(null);
  mocks.backfill.mockResolvedValue({ pages: 0, processed: 0 }); mocks.resume.mockResolvedValue(undefined);
  supervisor = new ParsedStreamSupervisor(url => new Socket(url) as never);
});
afterEach(() => { supervisor.stop(); vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
describe('live and recovery isolation', () => {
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

  it('saves durable live progress with an overlap when JSON-RPC ping provides no slot', async () => {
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
    expect(mocks.bulkSave).toHaveBeenCalledWith([{
      updateOne: { filter: { _id: addressCheckpointId('A') }, update: { $max: { lastSlot: 250 }, $set: { updatedAt: expect.any(Date) } }, upsert: true },
    }], { ordered: false });
  });

  it('processes live frames during a blocked backfill without advancing past the gap', async () => {
    mocks.plan.mockResolvedValue(plan(['A']));
    mocks.checkpoint.mockResolvedValue({ lastSlot: 100 });
    let complete!: () => void;
    mocks.backfill.mockImplementationOnce(() => new Promise<void>(resolve => { complete = resolve; }));
    await supervisor.start();
    const socket = Socket.instances[0];
    acknowledge(socket, 200);
    await flush();
    expect(mocks.backfill).toHaveBeenCalledWith('A', 100, 200, 20, expect.anything());
    const receivedAt = Date.now();
    socket.emit('message', tx('newer', 220));
    vi.setSystemTime(receivedAt + 1_250);
    answerPing(socket, 230);
    await flush();
    expect(mocks.ingest).toHaveBeenCalledWith(expect.objectContaining({ signature: 'newer' }), expect.objectContaining({
      streamTiming: { streamReceivedAt: receivedAt, streamProcessingStartedAt: receivedAt + 1_250 },
    }));
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.bulkSave).not.toHaveBeenCalled();
    complete();
    await flush();
    expect(mocks.save.mock.calls.map(([, update]) => update.$max.lastSlot)).toEqual([200]);
    await vi.advanceTimersByTimeAsync(540_000);
    answerPing(socket, 300);
    await flush();
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.bulkSave).toHaveBeenCalledWith([{
      updateOne: { filter: { _id: addressCheckpointId('A') }, update: { $max: { lastSlot: 300 }, $set: { updatedAt: expect.any(Date) } }, upsert: true },
    }], { ordered: false });
  });

  it('retries failed backfill on the same healthy socket from the durable checkpoint', async () => {
    mocks.plan.mockResolvedValue(plan(['A']));
    mocks.checkpoint.mockResolvedValue({ lastSlot: 100 });
    mocks.backfill.mockRejectedValueOnce(new Error('history temporarily unavailable'));
    await supervisor.start();
    const socket = Socket.instances[0];
    acknowledge(socket, 200);
    await flush();
    socket.emit('message', tx('still-live', 220));
    await flush();
    expect(mocks.ingest).toHaveBeenCalledTimes(1);
    expect(socket.closed).toBe(false);
    expect(mocks.save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.backfill).toHaveBeenCalledTimes(2);
    expect(mocks.backfill).toHaveBeenLastCalledWith('A', 100, 200, 20, expect.anything());
    expect(mocks.save).toHaveBeenCalledTimes(1);
  });

  it('cancels in-flight history when the socket closes without saving its checkpoint', async () => {
    mocks.plan.mockResolvedValue(plan(['A']));
    mocks.checkpoint.mockResolvedValue({ lastSlot: 100 });
    let signal: AbortSignal | undefined;
    mocks.backfill.mockImplementationOnce(async (_address, _from, _to, _limit, options) => {
      signal = options.signal;
      await new Promise<void>((resolve) => signal!.addEventListener('abort', () => resolve(), { once: true }));
    });
    await supervisor.start();
    const socket = Socket.instances[0];
    acknowledge(socket, 200);
    await flush();
    expect(signal?.aborted).toBe(false);
    socket.close();
    await flush();
    expect(signal?.aborted).toBe(true);
    expect(mocks.save).not.toHaveBeenCalled();
  });
});
describe('upstream quota enforcement', () => {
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
  it('uses a fresh provider ping to initialize resumption before backfill', async () => {
    mocks.plan.mockResolvedValue(plan(['A'], ['user']));
    await supervisor.start(); const socket = Socket.instances[0]; socket.emit('open');
    socket.emit('message', { data: JSON.stringify({ id: 1, result: 999 }) });
    socket.emit('message', { data: JSON.stringify({ id: 100000, result: 500 }) });
    await flush();
    expect(mocks.resume).toHaveBeenCalledWith(['A'], 500);
    expect(mocks.save).toHaveBeenCalledWith({ _id: addressCheckpointId('A') }, expect.objectContaining({ $max: { lastSlot: 500 } }), { upsert: true });
    expect(mocks.backfill).not.toHaveBeenCalled();
  });
  it('accepts the observed Helius { slot } ping response for resumption and checkpoints', async () => {
    mocks.plan.mockResolvedValue(plan(['A'], ['user']));
    await supervisor.start();
    const socket = Socket.instances[0];
    acknowledge(socket, { slot: 500 });
    await flush();
    expect(mocks.resume).toHaveBeenCalledExactlyOnceWith(['A'], 500);
    expect(mocks.save).toHaveBeenCalledWith({ _id: addressCheckpointId('A') }, expect.objectContaining({ $max: { lastSlot: 500 } }), { upsert: true });
    answerPing(socket, { slot: 510 });
    await flush();
    expect(mocks.bulkSave).toHaveBeenCalledWith([{
      updateOne: { filter: { _id: addressCheckpointId('A') }, update: { $max: { lastSlot: 510 }, $set: { updatedAt: expect.any(Date) } }, upsert: true },
    }], { ordered: false });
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
    expect(mocks.bulkSave).not.toHaveBeenCalled();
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
  it('keeps checkpoints attached to addresses when connection groups change', async () => {
    mocks.checkpoint.mockImplementation(async ({ _id }) => ({ lastSlot: _id.endsWith(':A') ? 10 : 20 }));
    await backfillTrackedAddresses(['B', 'A'], 100);
    expect(mocks.backfill).toHaveBeenCalledWith('A', 10, 100, 20, expect.anything());
    expect(mocks.backfill).toHaveBeenCalledWith('B', 20, 100, 20, expect.anything());
  });
  it('never advances a checkpoint when generation changes during history recovery', async () => {
    let current = true;
    mocks.checkpoint.mockResolvedValue({ lastSlot: 10 });
    mocks.backfill.mockImplementation(async () => { current = false; return { pages: 1, processed: 0 }; });
    await backfillTrackedAddresses(['A'], 100, undefined, () => current);
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it('does not start paid history work for stale generations', async () => {
    await backfillTrackedAddresses(['A'], 100, undefined, () => false);
    expect(mocks.backfill).not.toHaveBeenCalled(); expect(mocks.save).not.toHaveBeenCalled();
  });
});
