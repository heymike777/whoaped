import { randomUUID } from 'node:crypto';
import type { ClientSession } from 'mongodb';
import { withDatabaseTransaction, type Collections, type TrackingMaintenanceDocument } from '../db.js';
import { canonicalAccountId } from './accounts.js';

export class TrackingMaintenanceError extends Error {}

export async function trackingMaintenance(db: Collections, session?: ClientSession) {
  return db.trackingMaintenance.findOne({ _id: 'global', enabled: true }, { session });
}

export const maintenanceBlocks = (mode: TrackingMaintenanceDocument | null, accountId: string) =>
  Boolean(mode && mode.allowedAccountId !== accountId);

// Serialize new account creation/merges with a maintenance toggle. A late
// onboarding transaction must not reinsert a pause after it has been lifted.
export async function lockTrackingMaintenance(db: Collections, session: ClientSession) {
  const mode = await db.trackingMaintenance.findOneAndUpdate({ _id: 'global' }, {
    $inc: { version: 1 }, $setOnInsert: { enabled: false, allowedAccountId: '', batch: '', updatedAt: new Date() },
  }, { session, upsert: true, returnDocument: 'after' });
  return mode?.enabled ? mode : null;
}

export async function pauseNewAccountForMaintenance(db: Collections, session: ClientSession, accountId: string, now: Date) {
  const mode = await lockTrackingMaintenance(db, session);
  if (!mode || !maintenanceBlocks(mode, accountId)) return;
  const previous = await db.trackingStates.findOne({ _id: accountId }, { session });
  if (previous?.paused) return; // Do not turn a separate/manual pause into a temporary one.
  await db.trackingStates.updateOne({ _id: accountId }, { $set: {
    paused: true, resumePending: true, updatedAt: now,
    creditConservationPause: { batch: mode.batch, pausedAt: now },
  } }, { session, upsert: true });
}

/** Administrative operation. No messages and no deletion of wallets/history. */
export async function setTrackingMaintenance(enabled: boolean, allowedAccountId?: string, now = new Date()) {
  return withDatabaseTransaction(async (db, session) => {
    const options = { session };
    const previous = await db.trackingMaintenance.findOne({ _id: 'global' }, options);
    if (!enabled) {
      if (!previous?.enabled) return { enabled: false, changedAccounts: 0 };
      await db.trackingMaintenance.updateOne({ _id: 'global' }, { $set: { enabled: false, updatedAt: now }, $inc: { version: 1 } }, options);
      const resumed = await db.trackingStates.updateMany({ 'creditConservationPause.batch': previous.batch }, {
        $set: { paused: false, resumePending: true, updatedAt: now }, $unset: { creditConservationPause: '' },
      }, options);
      return { enabled: false, changedAccounts: resumed.modifiedCount };
    }
    if (!allowedAccountId) throw new TrackingMaintenanceError('An allowed account is required.');
    const allowed = await canonicalAccountId(allowedAccountId, db, session);
    if (!await db.users.findOne({ _id: allowed }, options)) throw new TrackingMaintenanceError('Allowed account does not exist.');
    if (previous?.enabled && previous.allowedAccountId !== allowed) throw new TrackingMaintenanceError('Disable the existing mode before changing its allowed account.');
    const batch = previous?.enabled ? previous.batch : randomUUID();
    await db.trackingMaintenance.updateOne({ _id: 'global' }, { $set: {
      enabled: true, allowedAccountId: allowed, batch, updatedAt: now,
    }, $inc: { version: 1 } }, { ...options, upsert: true });
    const users = await db.users.find({ mergedInto: { $exists: false } }, { ...options, projection: { _id: 1 } }).toArray();
    const chats = await db.telegramChats.find({}, { ...options, projection: { _id: 1, userId: 1 } }).toArray();
    const ids = new Set(users.map(u => u._id));
    for (const chat of chats) ids.add(await canonicalAccountId(chat.userId ?? `telegram:${chat._id}`, db, session));
    ids.delete(allowed);
    const targets = [...ids];
    const paused = await db.trackingStates.find({ _id: { $in: targets }, paused: true }, { ...options, projection: { _id: 1 } }).toArray();
    const already = new Set(paused.map(s => s._id));
    const changed = targets.filter(id => !already.has(id));
    if (changed.length) {
      await db.users.updateMany({ _id: { $in: changed } }, { $inc: { writeVersion: 1 } }, options);
      await db.trackingStates.bulkWrite(changed.map(id => ({ updateOne: { filter: { _id: id }, update: { $set: {
        paused: true, resumePending: true, updatedAt: now, creditConservationPause: { batch, pausedAt: now },
      } }, upsert: true } })), options);
    }
    return { enabled: true, changedAccounts: changed.length };
  });
}
