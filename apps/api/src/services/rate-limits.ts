import { randomUUID } from 'node:crypto';
import type { ClientSession } from 'mongodb';
import { collections, type Collections, type TrackingStateDocument, type WalletDocument } from '../db.js';
import { premiumAccess } from './premium-access.js';
import { canonicalAccountId, withAccountMutation } from './accounts.js';
import { telegramChatOwnerFilter } from './telegram-chat-owner.js';
import { lockTrackingMaintenance, maintenanceBlocks, trackingMaintenance } from './tracking-maintenance.js';

// Policies are selected exclusively from server-verified, time-limited paid access.
export const FREE_TRANSACTION_LIMITS = [
  { name: 'minute', limit: 20, durationMs: 60_000 },
  { name: 'hour', limit: 100, durationMs: 60 * 60_000 },
  { name: 'day', limit: 300, durationMs: 24 * 60 * 60_000 },
] as const;

export const PREMIUM_TRANSACTION_LIMITS = [
  { name: 'minute', limit: 60, durationMs: 60_000 },
  { name: 'hour', limit: 1000, durationMs: 60 * 60_000 },
  { name: 'day', limit: 3000, durationMs: 24 * 60 * 60_000 },
] as const;
export async function accountPolicy(userId: string, db?: Collections, session?: ClientSession, now = new Date()) {
  return (await premiumAccess(userId, db, session, now)).active ? PREMIUM_TRANSACTION_LIMITS : FREE_TRANSACTION_LIMITS;
}

type SubscriptionState = Pick<TrackingStateDocument, 'paused' | 'resumePending' | 'cooldownUntil'>;
type BackfillState = SubscriptionState & Pick<TrackingStateDocument, 'ignoreThroughSlot'>;
const subscriptionStateFields = { paused: 1, resumePending: 1, cooldownUntil: 1 } as const;

export function trackingBlocked(state: SubscriptionState | null | undefined, now = new Date()) {
  return Boolean(state?.paused || state?.resumePending || (state?.cooldownUntil && state.cooldownUntil > now));
}
export function subscriptionBlocked(state: SubscriptionState | null | undefined, now = new Date()) {
  // Expired cooldowns subscribe only to establish a fresh live slot, never to replay the pause.
  return Boolean(state?.paused || (state?.cooldownUntil && state.cooldownUntil > now));
}

export async function quotaDeadline(db: Collections, userId: string, now: Date, session?: ClientSession, merging = false) {
  const policies = await accountPolicy(userId, db, session, now);
  const nowMs = now.getTime();
  const extra = merging ? 1 : 0;
  const widestWindow = Math.max(...policies.map(policy => policy.durationMs));
  const maxLimit = Math.max(...policies.map(policy => policy.limit));
  type Boundaries = Partial<Record<(typeof policies)[number]['name'], { observedAt: Date }[]>>;
  // The limit-th newest timestamp gives the same release time as the old count + ascending skip.
  // A merge pauses only when it is strictly over quota, so it also needs the next timestamp.
  const [boundaries] = await db.rateEvents.aggregate<Boundaries>([
    { $match: { userId, observedAt: { $gt: new Date(nowMs - widestWindow) } } },
    { $sort: { observedAt: -1 } },
    { $limit: maxLimit + extra },
    { $project: { _id: 0, observedAt: 1 } },
    { $facet: Object.fromEntries(policies.map(policy => [
      policy.name, [{ $skip: policy.limit - 1 }, { $limit: 1 + extra }],
    ])) },
  ], { session }).toArray();
  const exceeded: string[] = [];
  let until = 0;
  for (const policy of policies) {
    const release = boundaries?.[policy.name]?.[0];
    const trigger = boundaries?.[policy.name]?.[extra];
    if (!release || !trigger || trigger.observedAt.getTime() <= nowMs - policy.durationMs) continue;
    until = Math.max(until, release.observedAt.getTime() + policy.durationMs);
    exceeded.push(`${policy.limit}/${policy.name}`);
  }
  return until ? { until: new Date(until), reason: exceeded.join(', ') } : null;
}

async function queueTrackingNotice(db: Collections, session: ClientSession, userId: string, text: string, until: Date | null, now: Date) {
  const id = `tracking:${randomUUID()}`;
  const chat = await db.telegramChats.findOne(userId.startsWith('telegram:') ? { _id: userId.slice(9) } : telegramChatOwnerFilter(userId), { session });
  if (chat && !chat.disabledAt) await db.telegramJobs.insertOne({
    _id: randomUUID(), kind: 'account', userId, chatId: chat._id, walletId: `account:${userId}`,
    txHash: id, slot: 0, text, buttons: [], priority: 1,
    status: 'pending', attempts: 0, availableAt: now, createdAt: now,
  }, { session });
  const devices = await db.deviceTokens.find({ userId, disabledAt: { $exists: false } }, { session }).toArray();
  for (const device of devices) await db.notificationJobs.insertOne({
    _id: randomUUID(), userId, deviceTokenId: device._id, transactionId: id,
    title: 'WhoAped · Tracking paused', body: text,
    data: { type: 'tracking_cooldown', cooldownUntil: until?.toISOString() ?? '', reason: text },
    status: 'pending', attempts: 0, availableAt: now, createdAt: now,
  }, { session });
}

export async function startCooldown(db: Collections, session: ClientSession, userId: string, until: Date, reason: string, now: Date) {
  await db.trackingStates.updateOne({ _id: userId }, { $set: {
    cooldownUntil: until, cooldownStartedAt: now, reason, resumePending: true, updatedAt: now,
  } }, { session, upsert: true });
  await queueTrackingNotice(db, session, userId,
    `You're in cooldown: transaction limit ${reason} reached. All your wallets are paused until ${until.toISOString()} (UTC). Tracking will resume automatically. Transactions during this pause will not be collected or backfilled.`, until, now);
}

export async function admitAccountTransaction(userId: string, txHash: string, slot: number, now = new Date()) {
  return withAccountMutation(userId, async (db, session, accountId) => {
    if (maintenanceBlocks(await trackingMaintenance(db, session), accountId)) return { allowed: false, cooldownStarted: false, accountId };
    const state = await db.trackingStates.findOne({ _id: accountId }, { session });
    if (trackingBlocked(state, now) || slot <= (state?.ignoreThroughSlot ?? -1)) return { allowed: false, cooldownStarted: false, accountId };
    if (await db.rateEvents.findOne({ userId: accountId, chain: 'solana', txHash }, { session })) return { allowed: true, cooldownStarted: false, accountId };
    const deadline = await quotaDeadline(db, accountId, now, session);
    if (deadline) {
      await startCooldown(db, session, accountId, deadline.until, deadline.reason, now);
      return { allowed: false, cooldownStarted: true, accountId };
    }
    await db.rateEvents.insertOne({ _id: randomUUID(), userId: accountId, chain: 'solana', txHash, slot, observedAt: now }, { session });
    return { allowed: true, cooldownStarted: false, accountId };
  }, () => ({ allowed: false, cooldownStarted: false, accountId: userId }));
}

export async function getTrackingStatus(userId: string, hasPremium?: boolean) {
  const db = await collections();
  const globallyPaused = maintenanceBlocks(await trackingMaintenance(db), userId);
  const state = await db.trackingStates.findOne({ _id: userId });
  const premium = hasPremium ?? (await premiumAccess(userId, db)).active;
  const limits = premium ? PREMIUM_TRANSACTION_LIMITS : FREE_TRANSACTION_LIMITS;
  return {
    paused: globallyPaused || Boolean(state?.paused), cooldownUntil: state?.cooldownUntil ?? null,
    resuming: Boolean(!globallyPaused && state?.resumePending && !subscriptionBlocked(state)), reason: globallyPaused ? 'Tracking is temporarily paused.' : state?.reason ?? null,
    tier: premium ? 'premium' : 'free',
    limits: Object.fromEntries(limits.map(p => [p.name, p.limit])),
  };
}

export async function setAccountTrackingPaused(userId: string, paused: boolean, now = new Date()) {
  return withAccountMutation(userId, async (db, session, accountId) => {
    const previous = await db.trackingStates.findOne({ _id: accountId }, { session });
    // An explicit account-level override is independent of maintenance mode.
    await db.trackingStates.updateOne({ _id: accountId }, { $set: { paused, resumePending: true, updatedAt: now }, $unset: { creditConservationPause: '' } }, { session, upsert: true });
    if (paused && !previous?.paused) await queueTrackingNotice(db, session, accountId,
      'Tracking has been paused for your account. Your wallets are no longer monitored. Transactions during this pause will not be collected or backfilled.', null, now);
    return { accountId, paused };
  });
}

export async function eligibleSubscriptionPlan(now = new Date()) {
  const db = await collections();
  const mode = await trackingMaintenance(db);
  const wallets = await db.wallets.find<Pick<WalletDocument, 'userId' | 'address'>>(
    { chain: 'solana', deletedAt: null, status: { $ne: 'error' }, ...(mode ? { userId: mode.allowedAccountId } : {}) },
    { projection: { _id: 0, userId: 1, address: 1 } },
  ).toArray();
  const owners = [...new Set(wallets.map(w => w.userId))];
  const states = new Map((owners.length
    ? await db.trackingStates.find<SubscriptionState & { _id: string }>({ _id: { $in: owners } }, { projection: subscriptionStateFields }).toArray()
    : []).map(s => [s._id, s]));
  const eligibleAddresses = new Set<string>();
  const resumingOwners = new Set<string>();
  for (const wallet of wallets) {
    const state = states.get(wallet.userId);
    if (subscriptionBlocked(state, now)) continue;
    eligibleAddresses.add(wallet.address);
    if (state?.resumePending) resumingOwners.add(wallet.userId);
  }
  const addresses = [...eligibleAddresses].sort();
  const resuming = [...resumingOwners].sort();
  return { addresses, resuming, fingerprint: JSON.stringify([addresses, resuming]) };
}

/** A fresh ping gives a reliable Solana slot at the end of a pause, without an extra RPC request. */
export async function resumeAccountsAtSlot(addresses: string[], slot: number, now = new Date()) {
  const db = await collections();
  const mode = await trackingMaintenance(db);
  const userIds = await db.wallets.distinct('userId', { address: { $in: addresses }, deletedAt: null, chain: 'solana' });
  const resuming = await db.trackingStates.find({ _id: { $in: userIds }, resumePending: true }).toArray();
  for (const { _id: userId } of resuming) await withAccountMutation(userId, async (database, session, accountId) => {
    if (maintenanceBlocks(mode, accountId) || maintenanceBlocks(await trackingMaintenance(database, session), accountId)) return;
    const state = await database.trackingStates.findOne({ _id: accountId }, { session });
    if (!state?.resumePending || subscriptionBlocked(state, now)) return;
    // A merge may combine more usage than any one pre-merge account had.
    const deadline = await quotaDeadline(database, accountId, now, session);
    if (deadline) {
      await startCooldown(database, session, accountId, deadline.until, deadline.reason, now);
      return;
    }
    await database.trackingStates.updateOne({ _id: accountId }, {
      $set: { resumePending: false, updatedAt: now }, $max: { ignoreThroughSlot: slot },
    }, { session });
  }, () => undefined);
}

/** Re-evaluated before every paid history request, including each pagination page. */
export async function backfillStartSlot(address: string, requestedFrom: number, toSlot: number, now = new Date()) {
  const db = await collections();
  const mode = await trackingMaintenance(db);
  // Match by the wallet address index, then resolve each owner's state by _id
  // inside the same command. An owner with no state still permits backfill.
  const wallets = await db.wallets.aggregate<{ tracking: BackfillState[] }>([
    { $match: { address, chain: 'solana', deletedAt: null, status: { $ne: 'error' }, ...(mode ? { userId: mode.allowedAccountId } : {}) } },
    { $lookup: {
      from: db.trackingStates.collectionName, localField: 'userId', foreignField: '_id', as: 'tracking',
    } },
    { $project: { _id: 0, 'tracking.paused': 1, 'tracking.resumePending': 1, 'tracking.cooldownUntil': 1, 'tracking.ignoreThroughSlot': 1 } },
  ]).toArray();
  let earliest = Infinity;
  for (const { tracking: [state] } of wallets) {
    if (trackingBlocked(state, now)) continue;
    earliest = Math.min(earliest, Math.max(requestedFrom, (state?.ignoreThroughSlot ?? -1) + 1));
  }
  return earliest <= toSlot ? earliest : null;
}

export async function walletTrackingEligible(wallet: WalletDocument, slot: number, blockTime?: number | null) {
  // Do not charge a newly added wallet for old history fetched for another subscriber.
  if (blockTime && blockTime * 1000 < wallet.createdAt.getTime() - 1000) return false;
  const db = await collections();
  const userId = await canonicalAccountId(wallet.userId, db);
  if (maintenanceBlocks(await trackingMaintenance(db), userId)) return false;
  const state = await db.trackingStates.findOne({ _id: userId });
  return !trackingBlocked(state) && slot > (state?.ignoreThroughSlot ?? -1);
}

/** Called inside the account merge transaction: linking/reinstallation cannot reset limits. */
export async function mergeAccountRateLimits(db: Collections, session: ClientSession, sourceId: string, targetId: string, now: Date) {
  const options = { session };
  for (const event of await db.rateEvents.find({ userId: sourceId }, options).toArray()) {
    const existing = await db.rateEvents.findOne({ userId: targetId, chain: event.chain, txHash: event.txHash }, options);
    if (existing) {
      await db.rateEvents.updateOne({ _id: existing._id }, { $min: { observedAt: event.observedAt } }, options);
      await db.rateEvents.deleteOne({ _id: event._id }, options);
    } else await db.rateEvents.updateOne({ _id: event._id }, { $set: { userId: targetId } }, options);
  }
  const source = await db.trackingStates.findOne({ _id: sourceId }, options);
  const target = await db.trackingStates.findOne({ _id: targetId }, options);
  let mode = await lockTrackingMaintenance(db, session);
  if (mode?.allowedAccountId === sourceId) {
    await db.trackingMaintenance.updateOne({ _id: 'global' }, { $set: { allowedAccountId: targetId, updatedAt: now } }, options);
    mode = { ...mode, allowedAccountId: targetId };
  }
  const manuallyPaused = Boolean((source?.paused && !source.creditConservationPause) || (target?.paused && !target.creditConservationPause));
  const marker = !manuallyPaused && (mode ? maintenanceBlocks(mode, targetId) ? { batch: mode.batch, pausedAt: now } : undefined
    : target?.creditConservationPause ?? source?.creditConservationPause);
  if (source || target || marker) await db.trackingStates.updateOne({ _id: targetId }, { $set: {
    paused: manuallyPaused || Boolean(marker), resumePending: Boolean(source?.resumePending || target?.resumePending || marker),
    ignoreThroughSlot: Math.max(source?.ignoreThroughSlot ?? -1, target?.ignoreThroughSlot ?? -1), updatedAt: now,
    ...(marker ? { creditConservationPause: marker } : {}),
  }, ...(marker ? {} : { $unset: { creditConservationPause: '' } }), $max: { cooldownUntil: source?.cooldownUntil ?? new Date(0) } }, { ...options, upsert: true });
  const existingUntil = Math.max(source?.cooldownUntil?.getTime() ?? 0, target?.cooldownUntil?.getTime() ?? 0);
  const deadline = await quotaDeadline(db, targetId, now, session, true);
  if (deadline && deadline.until.getTime() > existingUntil) await startCooldown(db, session, targetId, deadline.until, deadline.reason, now);
  if (source) await db.trackingStates.deleteOne({ _id: sourceId }, options);
}


export async function refreshPaidTrackingPolicy(db: Collections, session: ClientSession, userId: string, now: Date) {
  const state = await db.trackingStates.findOne({ _id: userId }, { session });
  const deadline = await quotaDeadline(db, userId, now, session);
  if (deadline) {
    if (!state?.cooldownUntil || deadline.until > state.cooldownUntil) await startCooldown(db, session, userId, deadline.until, deadline.reason, now);
    else await db.trackingStates.updateOne({ _id: userId }, { $set: { cooldownUntil: deadline.until, reason: deadline.reason, resumePending: true, updatedAt: now } }, { session });
  } else if (state?.resumePending || state?.cooldownUntil && state.cooldownUntil > now) {
    await db.trackingStates.updateOne({ _id: userId }, { $set: { cooldownUntil: now, resumePending: true, updatedAt: now } }, { session });
  }
}
