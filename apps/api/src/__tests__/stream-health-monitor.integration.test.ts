import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const notices = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../services/telegram-api.js', () => ({ telegramCall: notices.send }));
let mongo: MongoMemoryReplSet;
let dbModule: typeof import('../db.js');
let monitor: typeof import('../services/stream-health-monitor.js');
const start = new Date('2026-12-01T00:00:00Z');
const time = (ms: number) => new Date(+start + ms);

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  vi.stubEnv('MONGODB_URI', mongo.getUri());
  vi.stubEnv('MONGODB_DATABASE', 'stream-health-monitor-test');
  vi.stubEnv('TELEGRAM_BOT_TOKEN', 'mock-token');
  vi.stubEnv('DISCOVERY_REPORT_TELEGRAM_USER_ID', '');
  dbModule = await import('../db.js');
  monitor = await import('../services/stream-health-monitor.js');
}, 120_000);

beforeEach(async () => {
  notices.send.mockReset().mockResolvedValue({});
  const db = await dbModule.getDatabase();
  await db.collection('stream_health').deleteMany({});
  await db.collection('discovery_sync').deleteMany({});
  await db.collection('telegram_chats').deleteMany({});
  await db.collection<{ _id: string }>('telegram_chats').insertOne({ _id: '123' });
  await db.collection<{ _id: string; reportChatId: string }>('discovery_sync').insertOne({ _id: 'kolscan:solana', reportChatId: '123' });
});

afterAll(async () => {
  await dbModule?.closeDatabase();
  await mongo?.stop();
  vi.unstubAllEnvs();
});

describe('independent tracking health monitor', () => {
  it('distinguishes fresh healthy, recovering and stale worker heartbeats', async () => {
    expect(await monitor.trackingHealth(start)).toEqual({ ok: false, state: 'worker_unreachable' });
    await monitor.publishWorkerHeartbeat(true, false, start);
    expect(await monitor.trackingHealth(time(89_000))).toEqual({ ok: true, state: 'healthy' });
    expect(await monitor.trackingHealth(time(90_000))).toEqual({ ok: false, state: 'worker_unreachable' });
    await monitor.publishWorkerHeartbeat(false, false, time(100_000));
    expect(await monitor.trackingHealth(time(100_000))).toEqual({ ok: false, state: 'tracking_unavailable' });
    await monitor.publishWorkerHeartbeat(true, true, time(101_000));
    expect(await monitor.trackingHealth(time(101_000))).toEqual({ ok: true, state: 'recovering' });
  });

  it('alerts only the pinned admin once per interval, and sends recovery only once', async () => {
    await monitor.checkTrackingMonitor(start);
    await monitor.checkTrackingMonitor(time(89_000));
    expect(notices.send).not.toHaveBeenCalled();
    await monitor.checkTrackingMonitor(time(90_000));
    expect(notices.send).toHaveBeenCalledExactlyOnceWith('sendMessage', {
      chat_id: '123', text: expect.stringContaining('WhoAped incident'),
    }, 10_000);
    await monitor.checkTrackingMonitor(time(91_000));
    expect(notices.send).toHaveBeenCalledTimes(1);
    await monitor.publishWorkerHeartbeat(true, false, time(92_000));
    await monitor.checkTrackingMonitor(time(92_000));
    await monitor.checkTrackingMonitor(time(93_000));
    expect(notices.send).toHaveBeenCalledTimes(2);
    expect(notices.send.mock.lastCall?.[1].text).toContain('tracking recovered');
  });

  it('gives live backfill time to recover and warns if historical recovery stalls', async () => {
    await monitor.publishWorkerHeartbeat(true, true, start);
    await monitor.checkTrackingMonitor(start);
    await monitor.publishWorkerHeartbeat(true, true, time(14 * 60_000));
    await monitor.checkTrackingMonitor(time(14 * 60_000));
    expect(notices.send).not.toHaveBeenCalled();
    await monitor.publishWorkerHeartbeat(true, true, time(15 * 60_000));
    await monitor.checkTrackingMonitor(time(15 * 60_000));
    expect(notices.send).toHaveBeenCalledTimes(1);
    expect(notices.send.mock.lastCall?.[1].text).toContain('historical transaction recovery');
  });

  it('allows a full hour of live stream inactivity before warning on a large watchlist', async () => {
    const hour = 60 * 60_000;
    for (const ms of [15 * 60_000, 30 * 60_000, hour - 1]) {
      await monitor.publishWorkerHeartbeat(true, false, time(ms), { watchedAddresses: 100, lastLiveFrameAt: start });
      expect(await monitor.trackingHealth(time(ms))).toEqual({ ok: true, state: 'healthy' });
      await monitor.checkTrackingMonitor(time(ms));
    }
    expect(notices.send).not.toHaveBeenCalled();
    await monitor.publishWorkerHeartbeat(true, false, time(hour), { watchedAddresses: 100, lastLiveFrameAt: start });
    expect(await monitor.trackingHealth(time(hour))).toEqual({ ok: false, state: 'no_live_frames' });
    await monitor.checkTrackingMonitor(time(hour));
    await monitor.publishWorkerHeartbeat(true, false, time(hour + 90_000), { watchedAddresses: 100, lastLiveFrameAt: start });
    await monitor.checkTrackingMonitor(time(hour + 90_000));
    expect(notices.send).toHaveBeenCalledTimes(1);
    expect(notices.send.mock.lastCall?.[1].text).toContain('more than 60 minutes');
    await monitor.publishWorkerHeartbeat(true, false, time(hour + 91_000), { watchedAddresses: 1, lastLiveFrameAt: start });
    expect(await monitor.trackingHealth(time(hour + 91_000))).toEqual({ ok: true, state: 'healthy' });
  });

  it('uses no ordinary Telegram user as an alert recipient when admin is absent', async () => {
    const db = await dbModule.getDatabase();
    await db.collection('discovery_sync').deleteMany({});
    await monitor.checkTrackingMonitor(start);
    await monitor.checkTrackingMonitor(time(100_000));
    expect(notices.send).not.toHaveBeenCalled();
  });
});
