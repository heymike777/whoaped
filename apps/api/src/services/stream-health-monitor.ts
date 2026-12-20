import { getDatabase } from '../db.js';
import { telegramCall } from './telegram-api.js';

const WORKER_ID = 'parsed-stream';
const MONITOR_ID = 'parsed-stream-monitor';
export const WORKER_HEARTBEAT_MS = 15_000;
const WORKER_STALE_MS = 90_000;
const OUTAGE_GRACE_MS = 90_000;
const RECOVERY_GRACE_MS = 15 * 60_000;
const LIVE_FRAME_STALE_MINUTES = 60;
const LIVE_FRAME_STALE_MS = LIVE_FRAME_STALE_MINUTES * 60_000;
const ALERT_INTERVAL_MS = 60 * 60_000;

type Heartbeat = {
  _id: string;
  updatedAt: Date;
  healthy?: boolean;
  recovering?: boolean;
  watchedAddresses?: number;
  lastLiveFrameAt?: Date;
  unhealthySince?: Date;
  lastAlertAt?: Date;
  alertSent?: boolean;
};

async function healthCollection() {
  return (await getDatabase()).collection<Heartbeat>('stream_health');
}

export async function publishWorkerHeartbeat(healthy: boolean, recovering: boolean, now = new Date(),
  activity?: Pick<Heartbeat, 'watchedAddresses' | 'lastLiveFrameAt'>) {
  const health = await healthCollection();
  await health.updateOne({ _id: WORKER_ID }, { $set: { updatedAt: now, healthy, recovering, ...activity } }, { upsert: true });
}

export function evaluateWorkerHeartbeat(row: Pick<Heartbeat, 'updatedAt' | 'healthy' | 'recovering' | 'watchedAddresses' | 'lastLiveFrameAt'> | null, now = new Date()) {
  if (!row || now.getTime() - row.updatedAt.getTime() >= WORKER_STALE_MS) {
    return { ok: false, state: 'worker_unreachable' as const };
  }
  if (!row.healthy) return { ok: false, state: 'tracking_unavailable' as const };
  if ((row.watchedAddresses ?? 0) >= 10 && row.lastLiveFrameAt
    && now.getTime() - row.lastLiveFrameAt.getTime() >= LIVE_FRAME_STALE_MS) {
    return { ok: false, state: 'no_live_frames' as const };
  }
  return { ok: true, state: row.recovering ? 'recovering' as const : 'healthy' as const };
}

export async function trackingHealth(now = new Date()) {
  return evaluateWorkerHeartbeat(await (await healthCollection()).findOne({ _id: WORKER_ID }), now);
}

async function sendAdminNotice(text: string): Promise<boolean> {
  if (!process.env.TELEGRAM_BOT_TOKEN) return false;
  // Use only the explicitly configured or previously authenticated/pinned admin
  // used by Discovery reports. Never send operational messages to ordinary users.
  const db = await getDatabase();
  const configured = process.env.DISCOVERY_REPORT_TELEGRAM_USER_ID?.trim();
  const state = configured ? null : await db.collection<{ _id: string; reportChatId?: string }>('discovery_sync').findOne({ _id: 'kolscan:solana' });
  const admin = configured || state?.reportChatId;
  if (!admin || !/^\d+$/.test(admin)) return false;
  const chat = await db.collection<{ _id: string; disabledAt?: Date }>('telegram_chats').findOne({ _id: admin, disabledAt: { $exists: false } }, {
    projection: { _id: 1 },
  });
  if (!chat) return false;
  await telegramCall('sendMessage', { chat_id: chat._id, text }, 10_000);
  return true;
}

/** Run in the API, independent of the worker and its notification queues. */
export async function checkTrackingMonitor(now = new Date()) {
  const health = await healthCollection();
  const status = await trackingHealth(now);
  await health.updateOne({ _id: MONITOR_ID }, { $setOnInsert: { updatedAt: now } }, { upsert: true });
  if (status.state === 'healthy') {
    const previous = await health.findOneAndUpdate({ _id: MONITOR_ID, unhealthySince: { $exists: true } }, {
      $set: { updatedAt: now }, $unset: { unhealthySince: '', lastAlertAt: '', alertSent: '' },
    }, { returnDocument: 'before' });
    if (previous?.alertSent) {
      console.info('solana_tracking_monitor_recovered');
      await sendAdminNotice('🟢 WhoAped tracking recovered. Live subscriptions and historical recovery are healthy again.');
    }
    return;
  }
  await health.updateOne({ _id: MONITOR_ID, unhealthySince: { $exists: false } }, { $set: { unhealthySince: now, updatedAt: now } });
  const monitor = await health.findOne({ _id: MONITOR_ID });
  const grace = status.state === 'recovering' ? RECOVERY_GRACE_MS : OUTAGE_GRACE_MS;
  if (!monitor?.unhealthySince || +now - +monitor.unhealthySince < grace) return;
  // Atomic claim prevents duplicate alerts across an API rolling deployment.
  const claim = await health.findOneAndUpdate({
    _id: MONITOR_ID, unhealthySince: monitor.unhealthySince,
    $or: [{ lastAlertAt: { $exists: false } }, { lastAlertAt: { $lte: new Date(+now - ALERT_INTERVAL_MS) } }],
  }, { $set: { lastAlertAt: now, updatedAt: now } }, { returnDocument: 'after' });
  if (!claim) return;
  console.warn('solana_tracking_monitor_unhealthy', { state: status.state });
  const text = status.state === 'recovering'
    ? '🟠 WhoAped incident: historical transaction recovery has been incomplete for more than 15 minutes. Live tracking is connected; history is still retrying.'
    : status.state === 'no_live_frames'
      ? `🟠 WhoAped warning: no live transaction frames arrived for more than ${LIVE_FRAME_STALE_MINUTES} minutes despite active subscriptions. This may indicate an upstream delivery outage. The watchdog is checking confirmed onchain activity.`
      : '🔴 WhoAped incident: wallet tracking is unhealthy or the stream worker is unreachable. The stream watchdog is retrying automatically. Check https://api.whoaped.com/health/tracking.';
  try {
    const sent = await sendAdminNotice(text);
    if (sent) await health.updateOne({ _id: MONITOR_ID, lastAlertAt: now }, { $set: { alertSent: true } });
  } catch {
    // On Telegram transport failure permit retry in five minutes, not every poll.
    await health.updateOne({ _id: MONITOR_ID, lastAlertAt: now }, { $set: { lastAlertAt: new Date(+now - ALERT_INTERVAL_MS + 5 * 60_000) } });
    console.warn('solana_tracking_monitor_admin_notice_failed');
  }
}
