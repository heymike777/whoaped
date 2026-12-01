import { MongoServerError } from 'mongodb';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  walletFind: vi.fn(),
  walletInsertOne: vi.fn(),
  walletUpdateOne: vi.fn(),
  transactionAggregate: vi.fn(),
}));

vi.mock('../db.js', () => ({
  hasDatabase: () => true,
  collections: async () => ({
    wallets: {
      find: mocks.walletFind,
      insertOne: mocks.walletInsertOne,
      updateOne: mocks.walletUpdateOne,
    },
    transactions: { aggregate: mocks.transactionAggregate },
  }),
}));

vi.mock('../auth.js', () => ({
  createAnonymousSession: vi.fn(),
  requireSession: async (context: any, next: any) => {
    context.set('userId', 'user-1');
    await next();
  },
}));

vi.mock('../services/push.js', () => ({ drainNotificationJobs: vi.fn() }));

vi.mock('../services/accounts.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/accounts.js')>(),
  canonicalAccountId: async (userId: string) => userId,
  withAccountMutation: async (userId: string, work: Function) => work(await (await import('../db.js')).collections(), undefined, userId),
}));

import { app } from '../app.js';
import { WHOAPED_STAKEFAST_VAULT } from '../config/stakefast.js';

const address = '7V4Qz8VvTtKrpWLDPKyPYxMcBoQvfHBkHjx1hq4hGQPe';

describe('wallet routes', () => {
  beforeEach(() => vi.clearAllMocks());

  it('does not create a new USDC order while purchases are paused', async () => {
    const response = await app.request('/v1/billing/usdc/orders', { method: 'POST', body: '{}' });
    expect(response.status).toBe(410);
  });

  it('exposes the mainnet StakeFast offer for Seeker', async () => {
    const response = await app.request('/v1/staking/offer');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      provider: 'stakefast', status: 'live', cluster: 'mainnet', available: true,
      amount: 1_000_000, cooldownSeconds: 604_800, poolAddress: WHOAPED_STAKEFAST_VAULT.toBase58(),
    });
  });

  it('returns a count for each wallet from one grouped query, defaulting missing counts to zero', async () => {
    const wallet = {
      _id: 'wallet-1', userId: 'user-1', name: 'Main', address, chain: 'solana',
      status: 'active', createdAt: new Date('2026-01-01T00:00:00Z'),
    };
    const cursor = { sort: vi.fn().mockReturnThis(), toArray: vi.fn().mockResolvedValue([wallet, { ...wallet, _id: 'wallet-2' }]) };
    mocks.walletFind.mockReturnValue(cursor);
    mocks.transactionAggregate.mockReturnValue({ toArray: vi.fn().mockResolvedValue([{ _id: 'wallet-1', count: 3 }]) });

    const response = await app.request('/v1/wallets');

    expect(response.status).toBe(200);
    expect(mocks.transactionAggregate).toHaveBeenCalledExactlyOnceWith([
      { $match: { walletId: { $in: ['wallet-1', 'wallet-2'] }, occurredAt: { $gte: expect.any(Date) }, suppressed: { $ne: true } } },
      { $group: { _id: '$walletId', count: { $sum: 1 } } },
    ]);
    await expect(response.json()).resolves.toMatchObject({
      data: [{ id: 'wallet-1', transactionCount24h: 3 }, { id: 'wallet-2', transactionCount24h: 0 }],
    });
  });

  it('skips the aggregation for an empty watchlist', async () => {
    mocks.walletFind.mockReturnValue({ sort: vi.fn().mockReturnThis(), toArray: vi.fn().mockResolvedValue([]) });
    const response = await app.request('/v1/wallets');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ data: [] });
    expect(mocks.transactionAggregate).not.toHaveBeenCalled();
  });

  it('rejects an already tracked wallet instead of renaming it', async () => {
    mocks.walletInsertOne.mockRejectedValue(new MongoServerError({ message: 'duplicate', code: 11000 }));

    const response = await app.request('/v1/wallets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Main wallet', address, chain: 'solana' }),
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: 'This wallet is already being tracked.',
    });
  });

  it('soft-deletes a wallet for the stream worker to remove on refresh', async () => {
    mocks.walletUpdateOne.mockResolvedValue({ matchedCount: 1 });

    const response = await app.request('/v1/wallets/wallet-1', { method: 'DELETE' });

    expect(response.status).toBe(200);
    expect(mocks.walletUpdateOne).toHaveBeenCalledWith(
      { _id: 'wallet-1', userId: 'user-1', deletedAt: null },
      { $set: { deletedAt: expect.any(Date) } },
      { session: undefined },
    );
  });
});
