import { describe, expect, it } from 'vitest';
import { transactionPushBody } from '../services/transaction-push-format.js';

describe('transaction push preview', () => {
  it('keeps the action and each priced or unpriced net balance in a single-wallet preview', () => {
    expect(transactionPushBody([{
      wallet: { name: 'Main' }, title: 'Swap on Jupiter', kind: 'swap',
      balanceChanges: ['−1 SOL ($125.50)', '+120 USDC ($120.00)', '+3 TEST'],
    }])).toBe('Swap on Jupiter\n−1 SOL ($125.50), +120 USDC ($120.00), +3 TEST');
  });

  it('keeps valuations together with the right wallet and never truncates an individual balance line', () => {
    const balanceChanges = ['−1 SOL ($125.50)', '+120 USDC ($120.00)', '+3 TEST'];
    const wallets = Array.from({ length: 10 }, (_, index) => ({
      wallet: { name: `Wallet ${index + 1}` }, title: 'Balance change', kind: 'balance' as const, balanceChanges,
    }));
    const body = transactionPushBody(wallets);
    expect(body).toContain('Wallet 1: −1 SOL ($125.50), +120 USDC ($120.00), +3 TEST');
    expect(body.length).toBeLessThanOrEqual(240);
    expect(body.endsWith(' …')).toBe(true);
    expect(body.split('(')).toHaveLength(body.split(')').length);
  });
});
