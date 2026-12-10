import { expect, it, vi } from 'vitest';
import type { Collections } from '../db.js';
import type { ClaimLookup, lookupClaimFund } from '../services/claim-fund-live.js';
import { claimResultPages, createTelegramClaimScans } from '../services/telegram-claim-fund.js';
import type { telegramCall } from '../services/telegram-api.js';

const one = { address: '11111111111111111111111111111111', name: 'Wallet One' };
const two = { address: '7V4Qz8VvTtKrpWLDPKyPYxMcBoQvfHBkHjx1hq4hGQPe', name: 'Wallet Two' };
const partial: ClaimLookup = { status: 'partial', positions: [], warnings: ['Source was slow'], sources: [['orca', 'paginated']] };
const complete: ClaimLookup = { status: 'complete', positions: [], warnings: [], sources: [] };

it('keeps pages below Telegram limits and distinguishes partial, failed and complete empty wallets', () => {
  const pages = claimResultPages([
    { wallet: one, lookup: partial }, { wallet: two, lookup: complete },
    ...Array.from({ length: 200 }, () => ({ wallet: two, lookup: {
      ...complete, status: 'failed' as const, error: 'Could not reach Claim Fund.',
    } })),
  ]);
  expect(pages.length).toBeGreaterThan(1);
  expect(pages.every(text => text.length <= 3000)).toBe(true);
  expect(pages[0]).toContain('Partial result\nNo positions returned; some sources were not fully checked.');
  expect(pages[0]).toContain('orca: more pages on Claim Fund');
  expect(pages[0]).toContain('Nothing found');
  expect(pages[0]).toContain('Could not check');
});

it('returns from the command before scanning finishes, reuses one progress message and guards against duplicates', async () => {
  const find = vi.fn().mockReturnValue({ toArray: async () => [one, { ...one, name: 'Duplicate' }, two] });
  const db = { wallets: { find, findOne: vi.fn().mockResolvedValue({ _id: 'wallet' }) },
    telegramChats: { findOne: vi.fn().mockResolvedValue({ userId: 'owner' }) } } as unknown as Collections;
  const call = vi.fn().mockResolvedValue({ message_id: 12 });
  const lookup = vi.fn<typeof lookupClaimFund>();
  let finish!: (result: ClaimLookup) => void;
  lookup.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(complete);
  const app = createTelegramClaimScans({ call: call as typeof telegramCall, lookup, resolveAccount: async id => id });
  const reply = vi.fn().mockResolvedValue(undefined);
  await app.start(db, '1', 'owner', reply);
  expect(find).toHaveBeenCalledWith({ userId: 'owner', chain: 'solana', deletedAt: null }, expect.anything());
  expect(call.mock.calls[0][0]).toBe('sendMessage');
  const stop = call.mock.calls[0][1].reply_markup.inline_keyboard[0][0].callback_data;
  expect(app.action(db, '2', 'owner', stop)).toBe(false);
  expect(app.action(db, '1', 'different-owner', stop)).toBe(false);
  await app.start(db, '1', 'owner', reply);
  expect(reply).toHaveBeenCalledWith('A Claim Fund scan is already running.');
  finish(partial);
  await vi.waitFor(() => {
    expect(call.mock.calls.some(([method, payload]) => method === 'editMessageText'
      && payload.message_id === 12 && payload.text.includes('Checking wallets (1/2)') && payload.text.includes('Partial result'))).toBe(true);
    expect(call.mock.calls.at(-1)?.[1].text).toContain('Scan finished (2/2)');
  });
  expect(lookup.mock.calls.map(([address]) => address)).toEqual([one.address, two.address]);
});

it('stops an in-flight lookup and never starts the next wallet', async () => {
  const db = { wallets: { find: () => ({ toArray: async () => [one, two] }) },
    telegramChats: { findOne: async () => ({ userId: 'owner' }) } } as unknown as Collections;
  const call = vi.fn().mockResolvedValue({ message_id: 12 });
  const lookup = vi.fn<typeof lookupClaimFund>().mockImplementation((_address, { signal }) => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve(complete), { once: true });
  }));
  const app = createTelegramClaimScans({ call: call as typeof telegramCall, lookup, resolveAccount: async id => id });
  await app.start(db, '1', 'owner', vi.fn());
  const stop = call.mock.calls[0][1].reply_markup.inline_keyboard[0][0].callback_data;
  expect(app.action(db, '1', 'owner', stop)).toBe(true);
  await vi.waitFor(() => expect(call.mock.calls.at(-1)?.[1].text).toContain('Scan stopped (0/2)'));
  expect(lookup).toHaveBeenCalledTimes(1);
});
