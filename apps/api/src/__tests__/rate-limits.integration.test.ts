import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { Collections } from '../db.js';
import { activityView } from '../services/activity-view.js';
let replica: MongoMemoryReplSet;
let database: typeof import('../db.js');
let quota: typeof import('../services/rate-limits.js');
let accounts: typeof import('../services/accounts.js');
let ingest: typeof import('../services/parsed-transactions.js')['ingestParsedTransaction'];
let history: typeof import('../services/parsed-events.js')['backfillParsedEvents'];
let db: Collections;
let now: Date;
const user = 'telegram:123', other = 'other-user';
const address = '7V4Qz8VvTtKrpWLDPKyPYxMcBoQvfHBkHjx1hq4hGQPe';
const exclusive = '11111111111111111111111111111111';
beforeAll(async () => {
  replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  vi.stubEnv('MONGODB_URI', replica.getUri()); vi.stubEnv('MONGODB_DATABASE', 'quota-tests');
  vi.stubEnv('TELEGRAM_BOT_TOKEN', 'test-token'); vi.stubEnv('HELIUS_API_KEY', 'test-key');
  database = await import('../db.js'); quota = await import('../services/rate-limits.js');
  accounts = await import('../services/accounts.js');
  ingest = (await import('../services/parsed-transactions.js')).ingestParsedTransaction;
  history = (await import('../services/parsed-events.js')).backfillParsedEvents;
  db = await database.collections();
}, 120_000);
afterAll(async () => { await database?.closeDatabase(); await replica?.stop(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
beforeEach(async () => {
  for (const collection of Object.values(db)) await collection.deleteMany({});
  now = new Date();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, result: {} }) }));
  await db.users.insertMany([{ _id: user, createdAt: now }, { _id: other, createdAt: now }]);
  await db.telegramChats.insertOne({ _id: '123', userId: user, createdAt: now });
  await db.deviceTokens.insertOne({ _id: 'phone', userId: user, token: 'push', platform: 'ios', createdAt: now, lastSeenAt: now });
  await db.wallets.insertMany([
    { _id: 'shared-u', userId: user, address, name: 'Shared', chain: 'solana', status: 'active', createdAt: new Date(0), deletedAt: null },
    { _id: 'exclusive-u', userId: user, address: exclusive, name: 'Exclusive', chain: 'solana', status: 'active', createdAt: new Date(0), deletedAt: null },
  ]);
});
async function seed(count: number, owner = user, age = 0, spacing = 0, prefix = 'tx') {
  await db.rateEvents.insertMany(Array.from({ length: count }, (_, i) => ({
    _id: `${owner}:${prefix}:${i}`, userId: owner, chain: 'solana' as const, txHash: `${prefix}:${i}`, slot: i + 1,
    observedAt: new Date(now.getTime() - age - spacing * i),
  })));
}

describe('per-account transaction limits', () => {
  it('prices a fresh undated live transfer across Activity, push and Telegram without repricing history', async () => {
    const sol = 'So11111111111111111111111111111111111111112';
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ [sol]: { usdPrice: 100 } }), {
      headers: { 'content-type': 'application/json' },
    }));
    const base = { accountKeys: [address], nativeTransfers: [{ fromUserAccount: address, toUserAccount: 'receiver', amount: 1_000_000_000 }] };
    await ingest({ ...base, signature: 'usd-live', slot: 500 }, {
      provider: 'helius-parsed-stream',
      streamTiming: { streamReceivedAt: +now, streamProcessingStartedAt: +now },
    });
    await ingest({ ...base, signature: 'usd-stale', slot: 499 }, {
      provider: 'helius-parsed-stream',
      streamTiming: { streamReceivedAt: +now - 6 * 60_000, streamProcessingStartedAt: +now },
    });
    await ingest({ ...base, signature: 'usd-history', slot: 498 }, { provider: 'helius-parsed-events' });

    const activity = await db.transactions.findOne({ txHash: 'usd-live' });
    expect(activity?.balancePrices).toEqual({ [sol]: 100 });
    expect(activityView(activity!).metadata.balanceChanges).toEqual(['−1 SOL ($100.00)']);
    expect((await db.notificationJobs.findOne({ dedupeKey: 'solana:usd-live' }))?.body).toBe('−1 SOL ($100.00)');
    expect((await db.telegramJobs.findOne({ txHash: 'usd-live' }))?.text).toContain('−1 SOL ($100.00)');
    for (const txHash of ['usd-stale', 'usd-history']) {
      expect(await db.transactions.findOne({ txHash })).not.toHaveProperty('balancePrices');
      expect((await db.telegramJobs.findOne({ txHash }))?.text).not.toContain('($100.00)');
    }
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).startsWith('https://api.jup.ag/price/v3?'))).toHaveLength(1);
  });

  it('allows exactly 20/min, sends one cooldown notice per channel, then stops all owned addresses', async () => {
    for (let i = 0; i < 20; i++) expect((await quota.admitAccountTransaction(user, `sig:${i}`, i + 1, now)).allowed).toBe(true);
    const decision = await quota.admitAccountTransaction(user, 'sig:21', 21, now);
    expect(decision).toMatchObject({ allowed: false, cooldownStarted: true });
    expect((await db.trackingStates.findOne({ _id: user }))?.cooldownUntil).toEqual(new Date(now.getTime() + 60_000));
    expect((await quota.eligibleSubscriptionPlan(now)).addresses).toEqual([]);
    expect(await db.telegramJobs.countDocuments({ kind: 'account' })).toBe(1);
    expect(await db.notificationJobs.countDocuments({ 'data.type': 'tracking_cooldown' })).toBe(1);
    expect((await quota.admitAccountTransaction(user, 'sig:22', 22, now)).cooldownStarted).toBe(false);
    expect(await db.rateEvents.countDocuments({ userId: user })).toBe(20);
    expect(await db.telegramJobs.countDocuments({ kind: 'account' })).toBe(1);
  });
  it('counts duplicate delivery once, even at the boundary', async () => {
    await seed(20);
    expect((await quota.admitAccountTransaction(user, 'tx:0', 1, now)).allowed).toBe(true);
    expect(await db.rateEvents.countDocuments({ userId: user })).toBe(20);
    expect(await db.trackingStates.countDocuments({ _id: user })).toBe(0);
  });
  it('enforces 100/hour independently of the minute limit', async () => {
    await seed(100, user, 30 * 60_000, 1000);
    const decision = await quota.admitAccountTransaction(user, 'extra', 999, now);
    expect(decision.allowed).toBe(false);
    const state = await db.trackingStates.findOne({ _id: user });
    expect(state?.reason).toBe('100/hour');
    expect(state?.cooldownUntil).toEqual(new Date(now.getTime() + 30 * 60_000 - 99_000));
  });
  it('enforces 300/day independently of the hour limit', async () => {
    await seed(300, user, 2 * 60 * 60_000, 60_000);
    expect((await quota.admitAccountTransaction(user, 'extra', 999, now)).allowed).toBe(false);
    const state = await db.trackingStates.findOne({ _id: user });
    expect(state?.reason).toBe('300/day');
    expect(state?.cooldownUntil).toEqual(new Date(now.getTime() + 22 * 60 * 60_000 - 299 * 60_000));
  });
  it('uses the latest release time when multiple windows are exhausted', async () => {
    await seed(20); await seed(80, user, 10 * 60_000, 1000, 'hour'); await seed(200, user, 3 * 60 * 60_000, 1000, 'day');
    await quota.admitAccountTransaction(user, 'extra', 999, now);
    const state = await db.trackingStates.findOne({ _id: user });
    expect(state?.reason).toBe('20/minute, 100/hour, 300/day');
    expect(state!.cooldownUntil!.getTime()).toBeGreaterThan(now.getTime() + 20 * 60 * 60_000);
  });
  it('uses one DB query for all windows, includes tied timestamps, and excludes exact cutoff timestamps', async () => {
    const minute = 60_000, hour = 60 * minute, day = 24 * hour;
    await seed(20, user, 15_000, 0, 'minute');
    await seed(1, user, minute, 0, 'minute-cutoff');
    await seed(79, user, 10 * minute, 0, 'hour');
    await seed(1, user, hour, 0, 'hour-cutoff');
    await seed(199, user, 3 * hour, 0, 'day');
    await seed(1, user, day, 0, 'day-cutoff');
    const aggregate = vi.spyOn(db.rateEvents, 'aggregate');
    const counts = vi.spyOn(db.rateEvents, 'countDocuments');
    try {
      const expected = { until: new Date(now.getTime() + day - 3 * hour), reason: '20/minute, 100/hour, 300/day' };
      await expect(quota.quotaDeadline(db, user, now)).resolves.toEqual(expected);
      expect(aggregate).toHaveBeenCalledOnce();
      expect(counts).not.toHaveBeenCalled();
      await expect(quota.quotaDeadline(db, user, now, undefined, true)).resolves.toBeNull();
      await seed(1, user, 10_000, 0, 'over');
      await expect(quota.quotaDeadline(db, user, now, undefined, true)).resolves.toEqual(expected);
    } finally { aggregate.mockRestore(); counts.mockRestore(); }
  });
  it('serializes concurrent stream deliveries instead of admitting beyond 20', async () => {
    const results = await Promise.all(Array.from({ length: 25 }, (_, i) => quota.admitAccountTransaction(user, `parallel:${i}`, i + 1, now)));
    expect(results.filter(r => r.allowed)).toHaveLength(20);
    expect(results.filter(r => r.cooldownStarted)).toHaveLength(1);
    expect(await db.rateEvents.countDocuments({ userId: user })).toBe(20);
  }, 15_000);
  it('preserves the paid quota at the 3,000-event day boundary', async () => {
    const hour = 60 * 60_000;
    await db.accountEntitlements.insertOne({
      _id: `whoaped-premium:${user}`, userId: user, provider: 'whoaped-billing', externalId: `whoaped-premium:${user}`,
      feature: 'premium', createdAt: now, expiresAt: new Date(now.getTime() + hour),
    });
    await seed(60, user, 15_000, 0, 'paid-minute');
    await seed(940, user, 10 * 60_000, 0, 'paid-hour');
    await seed(2_000, user, 3 * hour, 0, 'paid-day');
    const expected = { until: new Date(now.getTime() + 21 * hour), reason: '60/minute, 1000/hour, 3000/day' };
    await expect(quota.quotaDeadline(db, user, now)).resolves.toEqual(expected);
    await expect(quota.quotaDeadline(db, user, now, undefined, true)).resolves.toBeNull();
    await seed(1, user, 10_000, 0, 'paid-over');
    await expect(quota.quotaDeadline(db, user, now, undefined, true)).resolves.toEqual(expected);
  });
  it('charges one signature across all wallets, including unclassified transactions', async () => {
    await ingest({ signature: 'both-wallets', slot: 500, accountKeys: [address, exclusive],
      instructions: [{ instructionName: 'authorize', decoded: { accounts: [
        { name: 'first_signer', pubkey: address, isSigner: true },
        { name: 'second_signer', pubkey: exclusive, isSigner: true },
      ] } }],
    }, { provider: 'helius-parsed-stream' });
    expect(await db.rateEvents.countDocuments({ userId: user })).toBe(1);
    expect(await db.telegramJobs.countDocuments({ txHash: 'both-wallets' })).toBe(1);
    const message = await db.telegramJobs.findOne({ txHash: 'both-wallets' });
    expect(message?.text).toContain('2 tracked wallets');
    expect(message?.text).toContain('Shared');
    expect(message?.text).toContain('Exclusive');
    expect(await db.notificationJobs.countDocuments({ dedupeKey: 'solana:both-wallets' })).toBe(0);
  });
  it('sends one push and one Telegram message for a transfer between two watched wallets', async () => {
    await ingest({ signature: 'internal-transfer', slot: 501, accountKeys: [address, exclusive],
      feePayer: address, fee: 5000,
      nativeTransfers: [{ fromUserAccount: address, toUserAccount: exclusive, amount: 100_000_000 }],
    }, { provider: 'helius-parsed-stream' });
    expect(await db.transactions.countDocuments({ userId: user, txHash: 'internal-transfer' })).toBe(2);
    expect(await db.telegramJobs.countDocuments({ txHash: 'internal-transfer' })).toBe(1);
    const message = await db.telegramJobs.findOne({ txHash: 'internal-transfer' });
    expect(message?.text).toContain('Shared');
    expect(message?.text).toContain('Exclusive');
    expect(message?.text).toContain('−0.100005 SOL');
    expect(message?.text).toContain('+0.1 SOL');
    expect(message?.text).toContain(`<b>Shared</b>  <a href="https://solscan.io/account/${address}">7V4Qz8…hGQPe</a>`);
    expect(message?.text).toContain(`<b>Exclusive</b>  <a href="https://solscan.io/account/${exclusive}">111111…11111</a>`);
    expect(message?.buttons).toEqual([[{ text: 'View transaction ↗', url: 'https://solscan.io/tx/internal-transfer' }]]);
    const push = await db.notificationJobs.findOne({ dedupeKey: 'solana:internal-transfer' });
    expect(push?.title).toBe('2 wallets in one transaction');
    expect(push?.body).toContain('Shared:');
    expect(push?.body).toContain('Exclusive:');
    expect(await db.notificationJobs.countDocuments({ dedupeKey: 'solana:internal-transfer' })).toBe(1);
  });
  it('does not enqueue a second push when the same transaction is later ingested for another wallet', async () => {
    const tx = {
      signature: 'separate-deliveries', slot: 502, accountKeys: [address, exclusive],
      feePayer: address, fee: 5000,
      nativeTransfers: [{ fromUserAccount: address, toUserAccount: exclusive, amount: 100_000_000 }],
    };
    await ingest(tx, { provider: 'helius-parsed-stream', watchedAddresses: [address] });
    const first = await db.notificationJobs.findOne({ dedupeKey: 'solana:separate-deliveries' });
    expect(first?.deviceTokenId).toBe('phone');
    await ingest(tx, { provider: 'helius-parsed-events', watchedAddresses: [exclusive] });
    expect(await db.transactions.countDocuments({ userId: user, txHash: tx.signature })).toBe(2);
    const pushes = await db.notificationJobs.find({ dedupeKey: 'solana:separate-deliveries' }).toArray();
    expect(pushes.map(job => job._id)).toEqual([first?._id]);
  });
  it('keeps a shared address for another account, but never ingests or backfills the paused account', async () => {
    await db.wallets.insertOne({ _id: 'shared-other', userId: other, address, name: 'Other', chain: 'solana', status: 'active', createdAt: new Date(0), deletedAt: null });
    await seed(20); await quota.admitAccountTransaction(user, 'over-limit', 500, now);
    expect((await quota.eligibleSubscriptionPlan()).addresses).toEqual([address]);
    expect(await quota.backfillStartSlot(exclusive, 1, 1000)).toBeNull();
    expect(await quota.backfillStartSlot(address, 1, 1000)).toBe(1);
    await ingest({ signature: 'shared-new', slot: 501, accountKeys: [address], nativeTransfers: [{ fromUserAccount: address, toUserAccount: 'receiver', amount: 1_000_000_000 }] }, { provider: 'helius-parsed-stream' });
    expect(await db.transactions.countDocuments({ userId: user, txHash: 'shared-new' })).toBe(0);
    expect(await db.transactions.countDocuments({ userId: other, txHash: 'shared-new' })).toBe(1);
    expect(await db.rateEvents.countDocuments({ userId: user })).toBe(20);
  });
  it('finds the earliest eligible shared-wallet slot without replaying a pause or cooldown', async () => {
    const watch = { address, name: 'Shared', chain: 'solana' as const, status: 'active' as const, createdAt: new Date(0), deletedAt: null };
    await db.wallets.insertMany([
      { ...watch, _id: 'shared-other', userId: other, status: 'syncing' },
      { ...watch, _id: 'error-watch', userId: 'error-owner', status: 'error' },
      { ...watch, _id: 'deleted-watch', userId: 'deleted-owner', deletedAt: now },
    ]);
    await db.trackingStates.insertMany([
      { _id: user, ignoreThroughSlot: 500, updatedAt: now },
      { _id: other, ignoreThroughSlot: 300, updatedAt: now },
    ]);
    expect(await quota.backfillStartSlot(address, 1, 1000, now)).toBe(301);
    await db.trackingStates.updateOne({ _id: other }, { $set: { paused: true } });
    expect(await quota.backfillStartSlot(address, 1, 1000, now)).toBe(501);
    await db.trackingStates.updateOne({ _id: user }, { $set: { cooldownUntil: new Date(now.getTime() + 1) } });
    expect(await quota.backfillStartSlot(address, 1, 1000, now)).toBeNull();
    expect(await quota.backfillStartSlot(address, 10, 500, new Date(now.getTime() + 1))).toBeNull();
    expect(await quota.backfillStartSlot(address, 510, 1000, new Date(now.getTime() + 1))).toBe(510);

    await db.trackingStates.updateOne({ _id: user }, { $set: { resumePending: true, cooldownUntil: now } });
    expect(await quota.eligibleSubscriptionPlan(now)).toEqual({
      addresses: [exclusive, address], resuming: [user], fingerprint: JSON.stringify([[exclusive, address], [user]]),
    });
    expect(await quota.backfillStartSlot(address, 1, 1000, now)).toBeNull();
    await db.trackingStates.deleteOne({ _id: other });
    expect(await quota.backfillStartSlot(address, 1, 1000, now)).toBe(1);
    expect(await quota.backfillStartSlot('not-watched', 1, 1000, now)).toBeNull();
  });
  it('makes zero paid history calls for paused wallets and stops pagination at cooldown', async () => {
    await quota.setAccountTrackingPaused(user, true);
    await history(exclusive, 1, 1000);
    expect(fetch).not.toHaveBeenCalled();
    await db.trackingStates.deleteMany({});
    const onCooldown = vi.fn().mockResolvedValue(undefined);
    vi.mocked(fetch).mockResolvedValue({ ok: true, json: async () => ({
      data: Array.from({ length: 100 }, (_, i) => ({ parserStatus: 'OK', signature: `history:${i}`, parsed: { slot: i + 1, accountKeys: [address], feePayer: address } })), paginationToken: 'more',
    }) } as Response);
    const result = await history(address, 1, 1000, 20, { onCooldown });
    expect(result.pages).toBe(1); expect(fetch).toHaveBeenCalledTimes(1);
    expect(onCooldown).toHaveBeenCalledTimes(1);
    expect(await db.rateEvents.countDocuments({ userId: user })).toBe(20);
  });
  it('resumes at a fresh slot, skipping the entire cooldown gap without a history request', async () => {
    await db.trackingStates.insertOne({ _id: user, cooldownUntil: new Date(now.getTime() - 1), resumePending: true, updatedAt: now });
    expect((await quota.admitAccountTransaction(user, 'before-ping', 999, now)).allowed).toBe(false);
    expect((await quota.eligibleSubscriptionPlan()).addresses).toContain(exclusive);
    await quota.resumeAccountsAtSlot([address, exclusive], 1000, now);
    expect((await db.trackingStates.findOne({ _id: user }))?.ignoreThroughSlot).toBe(1000);
    expect(await quota.backfillStartSlot(address, 1, 1000, now)).toBeNull();
    await history(address, 1, 1000);
    expect(fetch).not.toHaveBeenCalled();
    expect((await quota.admitAccountTransaction(user, 'old-slot', 1000, now)).allowed).toBe(false);
    expect((await quota.admitAccountTransaction(user, 'new-slot', 1001, now)).allowed).toBe(true);
  });
  it('keeps usage and cooldown when accounts merge, so linking cannot reset limits', async () => {
    await seed(20, user); await seed(20, other, 0, 0, 'other');
    await database.withDatabaseTransaction((database, session) => accounts.mergeAccountData(database, session, other, user, now));
    expect(await db.rateEvents.countDocuments({ userId: user })).toBe(40);
    expect(await db.rateEvents.countDocuments({ userId: other })).toBe(0);
    expect((await quota.admitAccountTransaction(other, 'bypass', 999, now)).allowed).toBe(false);
    expect((await quota.eligibleSubscriptionPlan()).addresses).toEqual([]);
  });
  it('deduplicates shared signatures and preserves manual pauses during merge', async () => {
    await seed(1, user); await seed(1, other);
    await quota.setAccountTrackingPaused(other, true);
    await database.withDatabaseTransaction((database, session) => accounts.mergeAccountData(database, session, other, user, now));
    expect(await db.rateEvents.countDocuments({ userId: user })).toBe(1);
    expect((await db.trackingStates.findOne({ _id: user }))?.paused).toBe(true);
  });
  it('persists cooldown and counters across a database reconnection', async () => {
    await seed(20); await quota.admitAccountTransaction(user, 'extra', 999, now);
    await database.closeDatabase(); db = await database.collections();
    expect((await quota.eligibleSubscriptionPlan()).addresses).toEqual([]);
    expect(await db.rateEvents.countDocuments({ userId: user })).toBe(20);
    expect((await quota.admitAccountTransaction(user, 'after-restart', 1000)).allowed).toBe(false);
  });
  it('charges opted-in failed transactions but avoids parsing and metadata calls after quota is exhausted', async () => {
    await accounts.setTrackFailedTransactions(user, true);
    await ingest({ signature: 'failed', status: 'error', slot: 700, accountKeys: [address] }, { provider: 'helius-parsed-stream' });
    expect(await db.rateEvents.countDocuments({ userId: user })).toBe(1);
    expect((await db.telegramJobs.findOne({ txHash: 'failed' }))?.text).toContain('FAILED TRANSACTION');
    expect(await db.transactions.countDocuments({ userId: user, txHash: 'failed', kind: 'failed' })).toBe(1);
    await seed(19);
    const adapter = (await import('../chains/solana.js')).solanaAdapter;
    const spy = vi.spyOn(adapter, 'normalize');
    await ingest({ signature: 'over', slot: 701, accountKeys: [address], feePayer: address,
      instructions: [{ instructionName: 'closeAccount' }] }, { provider: 'helius-parsed-stream' });
    expect(spy).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
    spy.mockRestore();
  });
  it('rolls back cooldown activation if durable notification creation fails', async () => {
    const spy = vi.spyOn(db.telegramJobs, 'insertOne').mockRejectedValueOnce(new Error('outbox unavailable'));
    await expect(database.withDatabaseTransaction((_, session) => quota.startCooldown(db, session, user, new Date(now.getTime() + 60_000), '20/minute', now))).rejects.toThrow('outbox unavailable');
    spy.mockRestore();
    expect(await db.trackingStates.findOne({ _id: user })).toBeNull();
  });
  it('does not enable higher limits from a premium entitlement yet', async () => {
    await db.accountEntitlements.insertOne({ _id: 'pro', userId: user, provider: 'test', externalId: 'test', feature: 'premium', createdAt: now });
    await seed(20); expect((await quota.admitAccountTransaction(user, 'extra', 999, now)).allowed).toBe(false);
  });
  it('protects the administrative pause endpoint', async () => {
    const app = (await import('../app.js')).app;
    expect((await app.request(`/internal/accounts/${user}/tracking`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paused: true }) })).status).toBe(401);
    vi.stubEnv('INTERNAL_JOB_SECRET', 'test-internal-secret');
    const response = await app.request(`/internal/accounts/${user}/tracking`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-internal-secret' }, body: JSON.stringify({ paused: true }) });
    expect(response.status).toBe(200); expect((await quota.eligibleSubscriptionPlan()).addresses).toEqual([]);
    const resumed = await app.request(`/internal/accounts/${user}/tracking`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-internal-secret' }, body: JSON.stringify({ paused: false }) });
    expect(resumed.status).toBe(200); expect((await db.trackingStates.findOne({ _id: user }))?.resumePending).toBe(true);
  });

  it('pauses future mobile and Telegram accounts without subscribing or making paid history requests, and resumes only temporary pauses', async () => {
    const maintenance = await import('../services/tracking-maintenance.js');
    const { createAnonymousSession } = await import('../auth.js');
    const manual = 'manual-pause';
    await db.users.insertOne({ _id: manual, createdAt: now });
    await db.trackingStates.insertOne({ _id: manual, paused: true, resumePending: true, updatedAt: now });
    expect(await maintenance.setTrackingMaintenance(true, user, now)).toEqual({ enabled: true, changedAccounts: 1 });
    const mode = await maintenance.trackingMaintenance(db);
    const mobile = await createAnonymousSession();
    const { handleTelegramUpdate } = await import('../services/telegram.js');
    await handleTelegramUpdate({ update_id: 456, message: { chat: { id: 456, type: 'private' }, from: { id: 456 }, text: '/start' } });
    vi.mocked(fetch).mockClear();
    for (const id of [other, mobile.userId, 'telegram:456']) {
      expect(await db.trackingStates.findOne({ _id: id })).toMatchObject({ paused: true, resumePending: true, creditConservationPause: { batch: mode?.batch } });
      expect(await quota.getTrackingStatus(id)).toMatchObject({ paused: true, resuming: false });
      expect((await quota.admitAccountTransaction(id, 'blocked', 301, now)).allowed).toBe(false);
    }
    const newAddress = 'new-only';
    await db.wallets.insertMany([
      { _id: 'new-mobile', userId: mobile.userId, address: newAddress, name: 'New', chain: 'solana', status: 'active', createdAt: now },
      { _id: 'new-telegram', userId: 'telegram:456', address, name: 'Shared', chain: 'solana', status: 'active', createdAt: now },
    ]);
    expect((await quota.eligibleSubscriptionPlan(now)).addresses).toEqual([exclusive, address]);
    expect(await quota.backfillStartSlot(newAddress, 1, 1000, now)).toBeNull();
    await history(newAddress, 1, 1000);
    expect(fetch).not.toHaveBeenCalled();
    expect((await quota.admitAccountTransaction(user, 'owner-allowed', 302, now)).allowed).toBe(true);
    expect(await db.telegramJobs.countDocuments()).toBe(0);
    expect(await db.notificationJobs.countDocuments()).toBe(0);
    expect(await maintenance.setTrackingMaintenance(false, undefined, now)).toEqual({ enabled: false, changedAccounts: 3 });
    expect(await db.trackingStates.findOne({ _id: manual })).toMatchObject({ paused: true });
    expect(await db.trackingStates.findOne({ _id: mobile.userId })).toMatchObject({ paused: false, resumePending: true });
    expect((await quota.eligibleSubscriptionPlan(now)).addresses).toContain(newAddress);
    expect(await quota.backfillStartSlot(newAddress, 1, 1000, now)).toBeNull();
    await quota.resumeAccountsAtSlot([newAddress, address], 500, now);
    expect(await quota.backfillStartSlot(newAddress, 1, 1000, now)).toBe(501);
    expect((await quota.admitAccountTransaction(mobile.userId, 'during-pause', 499, now)).allowed).toBe(false);
    expect((await quota.admitAccountTransaction(mobile.userId, 'after-pause', 501, now)).allowed).toBe(true);
  });

  it('enforces the global guard even if an account pause row was absent or manually cleared', async () => {
    const maintenance = await import('../services/tracking-maintenance.js');
    await maintenance.setTrackingMaintenance(true, user, now);
    await quota.setAccountTrackingPaused(other, false, now);
    await db.trackingStates.deleteOne({ _id: other });
    const wallet = { _id: 'other-exclusive', userId: other, name: 'New', address: 'new-only', chain: 'solana' as const, status: 'active' as const, createdAt: now };
    await db.wallets.insertOne(wallet);
    expect((await quota.eligibleSubscriptionPlan(now)).addresses).not.toContain(wallet.address);
    expect(await quota.walletTrackingEligible(wallet, 123)).toBe(false);
    expect(await quota.backfillStartSlot(wallet.address, 1, 123, now)).toBeNull();
    expect((await quota.admitAccountTransaction(other, 'not-admitted', 123, now)).allowed).toBe(false);
    expect(await quota.getTrackingStatus(other)).toMatchObject({ paused: true });
  });

  it('keeps the allowed account available when a maintenance-paused mobile account is linked', async () => {
    const maintenance = await import('../services/tracking-maintenance.js');
    await maintenance.setTrackingMaintenance(true, user, now);
    await database.withDatabaseTransaction((d, session) => accounts.mergeAccountData(d, session, other, user, now));
    expect(await db.trackingStates.findOne({ _id: user })).toMatchObject({ paused: false });
    expect((await quota.eligibleSubscriptionPlan(now)).addresses).toEqual([exclusive, address]);
    expect(await quota.getTrackingStatus(user)).toMatchObject({ paused: false });
    expect((await maintenance.trackingMaintenance(db))?.allowedAccountId).toBe(user);
  });

  it('protects the global maintenance endpoint and allows an authorized toggle', async () => {
    const { app } = await import('../app.js');
    vi.stubEnv('INTERNAL_JOB_SECRET', 'test-internal-secret');
    const path = '/internal/tracking-maintenance';
    const body = JSON.stringify({ enabled: true, allowedAccountId: user });
    expect((await app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })).status).toBe(401);
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer test-internal-secret' };
    expect((await app.request(path, { method: 'POST', headers, body })).status).toBe(200);
    expect(await quota.getTrackingStatus(other)).toMatchObject({ paused: true });
    expect((await app.request(path, { method: 'POST', headers, body: JSON.stringify({ enabled: false }) })).status).toBe(200);
    expect(await quota.getTrackingStatus(other)).toMatchObject({ paused: false, resuming: true });
  });
});
