import { expect, it, vi } from 'vitest';
import type { Collections } from '../db.js';
import type { ClaimLookup, lookupClaimFund } from '../services/claim-fund-live.js';
import { claimResultPages, createTelegramClaimScans } from '../services/telegram-claim-fund.js';
import type { telegramCall } from '../services/telegram-api.js';

const one = { address: '11111111111111111111111111111111', name: 'Wallet One' };
const two = { address: '7V4Qz8VvTtKrpWLDPKyPYxMcBoQvfHBkHjx1hq4hGQPe', name: 'Wallet Two' };
const partial: ClaimLookup = { status: 'partial', positions: [], warnings: ['Source was slow'], sources: [['orca', 'paginated']] };
const complete: ClaimLookup = { status: 'complete', positions: [], warnings: [], sources: [] };

it('includes Candy Machine SOL exactly once, shows its subtotal and pauses the remainder on a shared limit', async () => {
  const db = { wallets: { find: () => ({ toArray: async () => [one, two] }) },
    telegramChats: { findOne: async () => ({ userId: 'owner' }) } } as unknown as Collections;
  const call = vi.fn().mockResolvedValue({ message_id: 12 });
  const sol = { mint: 'So11111111111111111111111111111111111111112', symbol: 'SOL', decimals: 9 };
  const lookup = vi.fn<typeof lookupClaimFund>()
    .mockResolvedValueOnce({ ...complete, positions: [
      { protocol: 'Pump.fun', assets: [{ ...sol, raw: '1000000000' }], rewardAssets: [] },
      { protocol: 'Metaplex', kind: 'candy-machine', name: 'Candy Machine v1', assets: [{ ...sol, raw: '500000000' }], rewardAssets: [] },
    ] })
    .mockResolvedValueOnce({ ...complete, status: 'failed', resumeAt: Date.parse('2026-12-11T00:00:00Z') });
  const app = createTelegramClaimScans({ call: call as typeof telegramCall, lookup, resolveAccount: async id => id });
  await app.start(db, '1', 'owner', vi.fn());
  await vi.waitFor(() => expect(call.mock.calls.at(-1)?.[1].text).toContain('Scan paused (1/2)'));
  const payload = call.mock.calls.at(-1)?.[1];
  expect(payload.text).toContain('1 wallet is still waiting');
  expect(payload.text).toContain('Total unclaimed found: 2 positions across 1 wallet');
  expect(payload.text).toContain('Includes 0.5 SOL recoverable from Candy Machines before fees.');
  expect(payload.text).toContain('Candy Machines · SOL to recover: 0.5 SOL');
  expect(payload.text).toContain('\n1.5 SOL\n');
  expect(payload.text).not.toContain('empty wallet');
});

it('keeps pages below Telegram limits without repeating source errors or showing unchecked wallets as empty', () => {
  const zero = { mint: 'SOL', symbol: 'SOL', decimals: 9, raw: '0' };
  const found = { ...partial, positions: [
    { protocol: 'Pump.fun', assets: [{ ...zero, raw: '1' }], rewardAssets: [] },
  ] };
  const pages = claimResultPages([
    { wallet: one, lookup: found }, { wallet: { ...two, name: 'Confirmed Empty' }, lookup: complete },
    { wallet: { ...two, name: 'Unchecked Wallet' }, lookup: {
      ...partial, status: 'failed', error: 'Could not reach Claim Fund.',
    } },
    { wallet: { ...two, name: 'Partial With No Claims' }, lookup: partial },
    { wallet: { ...two, name: 'Zero Rewards' }, lookup: { ...complete, positions: [
      { protocol: 'Pump.fun', assets: [], rewardAssets: [zero] },
    ] } },
    { wallet: { ...two, name: 'Unknown Amount' }, lookup: { ...complete, positions: [
      { protocol: 'Pump.fun', assets: [], rewardAssets: [] },
    ] } },
    ...Array.from({ length: 200 }, () => ({ wallet: two, lookup: found })),
  ]);
  expect(pages.length).toBeGreaterThan(1);
  expect(pages.every(text => text.length <= 2800)).toBe(true);
  expect(pages[0]).toContain('Partial result · some sources weren’t fully checked');
  expect(pages.join('\n')).not.toMatch(/Confirmed Empty|Zero Rewards|Nothing found|Unchecked Wallet|Partial With No Claims|orca:|Source was slow/);
  expect(pages[0]).toContain('Claim amount unavailable');
});

it('keeps a large scan in one message, navigates result pages and reports the empty count as a footer', async () => {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const empties = Array.from({ length: 116 }, (_, i) => ({
    address: `${'1'.repeat(31)}${alphabet[1 + Math.floor(i / 58)]}${alphabet[i % 58]}`, name: `Empty address ${i + 1}`,
  }));
  const rows = [one, ...empties, two];
  const db = { wallets: { find: () => ({ toArray: async () => rows }) },
    telegramChats: { findOne: async () => ({ userId: 'owner' }) } } as unknown as Collections;
  const call = vi.fn().mockResolvedValue({ message_id: 12 });
  const sol = { mint: 'So11111111111111111111111111111111111111112', symbol: 'SOL', decimals: 9, raw: '1000000000' };
  const funded = { ...complete, positions: Array.from({ length: 50 }, (_, i) => ({
    protocol: 'Pump.fun', name: `Creator fees ${i + 1} ${'x'.repeat(109)}`, assets: [sol], rewardAssets: [],
  })) };
  const lookup = vi.fn<typeof lookupClaimFund>().mockImplementation(async address =>
    address === one.address ? funded : address === two.address ? partial : complete);
  const app = createTelegramClaimScans({ call: call as typeof telegramCall, lookup, resolveAccount: async id => id });
  const latest = () => call.mock.calls.at(-1)?.[1];
  const button = (label: string) => latest().reply_markup.inline_keyboard.flat()
    .find((button: { text: string }) => button.text === label).callback_data as string;
  await app.start(db, '1', 'owner', vi.fn());
  await vi.waitFor(() => expect(latest().text).toContain('Scan finished (118/118)'));
  expect(latest().text).toMatch(/Results 1\/[2-9]/);
  expect(latest().text).toContain('Total unclaimed found: 50 positions across 1 wallet');
  expect(latest().text).toContain('Claim Fund couldn’t fully check 1 wallet. These checks aren’t counted as empty.');
  expect(latest().text.endsWith('And 116 empty wallets.')).toBe(true);
  expect(app.action(db, '1', 'owner', button('Next →'))).toBe(true);
  await vi.waitFor(() => expect(latest().text).toMatch(/Results 2\/[2-9]/));
  expect(latest().text.endsWith('And 116 empty wallets.')).toBe(true);
  expect(app.action(db, '1', 'owner', button('← Previous'))).toBe(true);
  await vi.waitFor(() => expect(latest().text).toMatch(/Results 1\/[2-9]/));
  const messages = call.mock.calls;
  expect(messages.filter(([method]) => method === 'sendMessage')).toHaveLength(1);
  expect(messages.every(([method, payload]) => method === 'sendMessage' || payload.message_id === 12)).toBe(true);
  expect(messages.every(([, payload]) => payload.text.length <= 4096)).toBe(true);
  expect(messages.filter(([, payload]) => payload.text.includes('Results ')).every(([, payload]) =>
    !payload.text.slice(payload.text.indexOf('Results ')).includes('Empty address'))).toBe(true);
  expect(lookup).toHaveBeenCalledTimes(118);
});

it('shows a single coverage notice when many sources cannot be checked and no claims are returned', async () => {
  const db = { wallets: { find: () => ({ toArray: async () => [one, two] }) },
    telegramChats: { findOne: async () => ({ userId: 'owner' }) } } as unknown as Collections;
  const call = vi.fn().mockResolvedValue({ message_id: 12 });
  const lookup = vi.fn<typeof lookupClaimFund>()
    .mockResolvedValueOnce({ ...partial, sources: Array.from({ length: 30 }, (_, i) => [`test-source-${i}`, 'unavailable']) })
    .mockResolvedValueOnce({ ...complete, status: 'failed', error: 'Claim Fund could not check this wallet (HTTP 503).' });
  const app = createTelegramClaimScans({ call: call as typeof telegramCall, lookup, resolveAccount: async id => id });
  await app.start(db, '1', 'owner', vi.fn());
  await vi.waitFor(() => expect(call.mock.calls.at(-1)?.[1].text).toContain('Scan finished (2/2)'));
  const payload = call.mock.calls.at(-1)?.[1];
  expect(payload.text).toContain('Claim Fund couldn’t fully check 2 wallets.');
  expect(payload.text).toContain('No unclaimed balances were returned by the available sources.');
  expect(payload.text).not.toMatch(/test-source|unavailable|And \d+ empty|Wallet One|Wallet Two|Total unclaimed found: 0/);
  expect(payload.reply_markup.inline_keyboard).toEqual([]);
});

it('shows only a summary for a fully empty scan, without a results page or wallet names', async () => {
  const db = { wallets: { find: () => ({ toArray: async () => [one, two] }) },
    telegramChats: { findOne: async () => ({ userId: 'owner' }) } } as unknown as Collections;
  const call = vi.fn().mockResolvedValue({ message_id: 12 });
  const lookup = vi.fn<typeof lookupClaimFund>().mockResolvedValue(complete);
  const app = createTelegramClaimScans({ call: call as typeof telegramCall, lookup, resolveAccount: async id => id });
  await app.start(db, '1', 'owner', vi.fn());
  await vi.waitFor(() => expect(call.mock.calls.at(-1)?.[1].text).toContain('Scan finished (2/2)'));
  const payload = call.mock.calls.at(-1)?.[1];
  expect(payload.text).toContain('No unclaimed balances found.');
  expect(payload.text.endsWith('And 2 empty wallets.')).toBe(true);
  expect(payload.text).not.toMatch(/Results |Wallet One|Wallet Two/);
  expect(payload.reply_markup.inline_keyboard).toEqual([]);
});

it('totals fees and rewards by mint and sorts wallet results via Telegram without a new scan', async () => {
  const sol = { mint: 'So11111111111111111111111111111111111111112', symbol: 'WSOL', decimals: 9 };
  const bonk = { mint: 'bonk', symbol: 'BONK', decimals: 0 };
  const db = { wallets: { find: () => ({ toArray: async () => [one, two] }) },
    telegramChats: { findOne: async () => ({ userId: 'owner' }) } } as unknown as Collections;
  const call = vi.fn().mockResolvedValue({ message_id: 12 });
  const lookup = vi.fn<typeof lookupClaimFund>()
    .mockResolvedValueOnce({ ...complete, positions: [{ protocol: 'Pump.fun',
      assets: [{ ...sol, raw: '1000000000' }], rewardAssets: [{ ...bonk, raw: '9007199254740993' }] }] })
    .mockResolvedValueOnce({ ...partial, positions: [{ protocol: 'Pump.fun',
      assets: [{ ...sol, raw: '2000000001' }], rewardAssets: [{ ...bonk, raw: '3' }] }] });
  const app = createTelegramClaimScans({ call: call as typeof telegramCall, lookup, resolveAccount: async id => id });
  const payload = () => call.mock.calls.at(-1)?.[1];
  const button = (label: string) => payload().reply_markup.inline_keyboard.flat()
    .find((button: { text: string }) => button.text === label).callback_data as string;
  await app.start(db, '1', 'owner', vi.fn());
  await vi.waitFor(() => expect(payload().text).toContain('Scan finished (2/2)'));
  expect(payload().text).toContain('Total unclaimed found: 2 positions across 2 wallets');
  expect(payload().text).toContain('3.000000001 SOL');
  expect(payload().text).toContain('9,007,199,254,740,996 BONK');
  expect(app.action(db, '1', 'owner', button('Token totals & sort'))).toBe(true);
  await vi.waitFor(() => expect(payload().text).toContain('Token totals 1/1'));
  const sortSol = button('SOL');
  expect(Buffer.byteLength(sortSol)).toBeLessThanOrEqual(64);
  expect(app.action(db, '1', 'wrong-owner', sortSol)).toBe(false);
  expect(app.action(db, '1', 'owner', sortSol)).toBe(true);
  await vi.waitFor(() => expect(payload().text).toContain('Sorted by SOL · highest first'));
  expect(payload().text.indexOf('Wallet Two')).toBeLessThan(payload().text.indexOf('Wallet One'));
  expect(payload().text).toContain('Found so far: 2.000000001 SOL');
  expect(app.action(db, '1', 'owner', button('Token totals & sort'))).toBe(true);
  await vi.waitFor(() => expect(payload().text).toContain('Token totals 1/1'));
  expect(app.action(db, '1', 'owner', button('Scan order'))).toBe(true);
  await vi.waitFor(() => expect(payload().text).toContain('Results 1/1'));
  expect(payload().text.indexOf('Wallet One')).toBeLessThan(payload().text.indexOf('Wallet Two'));
  expect(lookup).toHaveBeenCalledTimes(2);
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
      && payload.message_id === 12 && payload.text.includes('Checking wallets (1/2)') && payload.text.includes('couldn’t fully check 1 wallet'))).toBe(true);
    expect(call.mock.calls.at(-1)?.[1].text).toContain('Scan finished (2/2)');
  });
  expect(call.mock.calls.at(-1)?.[1].text).toMatch(/And 1 empty wallet\.$/);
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
