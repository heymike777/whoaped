/** @jest-environment-options {"customExportConditions":["node","node-addons"]} */
import { CLAIM_FUND_REQUEST_GAP_MS, claimFundWallets, createClaimFundScanner, formatClaimFundAsset } from './claimFundScan';
import type { Wallet } from '../types';

const first = '11111111111111111111111111111111';
const second = 'Bow1CGKGDB9mNxeWdw85E2aCthQ1oZX4oFEe7fYT17ew';
const wallet = (address: string, name: string, chain: Wallet['chain'] = 'solana'): Wallet => ({
  id: name, address, name, chain, status: 'active', transactionCount24h: 0, createdAt: '',
});
const row = { id: 'position', name: 'Creator fees', assets: [{
  mint: 'SOL', symbol: 'SOL', decimals: 9, raw: '1234567890123456789',
}], rewardAssets: [] };
const groups = [{ id: 'pumpfun', name: 'Pump.fun', positions: [row] }];
const body = (address: string, extra: Record<string, unknown> = {}) => ({
  wallet: address, partial: false, warnings: [], sources: {}, groups: [], ...extra,
});
const reply = (value: unknown) => ({ ok: true, status: 200, json: async () => value }) as Response;
const recovery = (address: string, positions: unknown[] = [], incomplete = false) => reply({ wallet: address, positions, incomplete });
const limited = (retryAfter: string | null) => ({
  ok: false, status: 429, headers: { get: (name: string) => name === 'Retry-After' ? retryAfter : null },
}) as Response;

function setup() {
  let time = Date.parse('2026-12-10T11:00:00Z');
  const fetcher: jest.MockedFunction<typeof fetch> = jest.fn();
  const wait = jest.fn(async (ms: number) => { time += ms; });
  const callbacks = { onProgress: jest.fn(), onWallet: jest.fn() };
  const scan = createClaimFundScanner({ fetcher, now: () => time, wait });
  return { scan, fetcher, wait, callbacks, advance: (ms: number) => { time += ms; } };
}

it('keeps only unique valid saved Solana addresses in the original order', () => {
  expect(claimFundWallets([
    wallet(first, 'One'), wallet(` ${first} `, 'Duplicate'), wallet(second, 'EVM', 'base'),
    wallet('zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz', 'Too large'),
    wallet('0x123', 'Invalid'), wallet(second, 'Two'),
  ])).toEqual([{ name: 'One', address: first }, { name: 'Two', address: second }]);
});

it('checks every page before the next wallet and emits partial pages without losing source warnings', async () => {
  const { scan, fetcher, wait, callbacks } = setup();
  fetcher.mockResolvedValueOnce(reply(body(first, {
    groups, partial: true, nextCursor: 'page = +', sources: { orca: { status: 'paginated' } }, warnings: ['One source is still syncing.'],
    discoveryAt: '2026-12-09T10:00:00Z',
  }))).mockResolvedValueOnce(reply(body(first, { groups, checkedAt: '2026-12-10T11:00:00Z' })))
    .mockResolvedValueOnce(recovery(first)).mockResolvedValueOnce(reply(body(second))).mockResolvedValueOnce(recovery(second));
  await scan(claimFundWallets([wallet(first, 'One'), wallet(second, 'Two')]), new AbortController().signal, callbacks);
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    `https://api.claim.fund/api/v1/opportunities?wallet=${first}`,
    `https://api.claim.fund/api/v1/opportunities?wallet=${first}&cursor=page%20%3D%20%2B`,
    `https://api.claim.fund/api/rent-recovery?scope=candy-machines&wallet=${first}`,
    `https://api.claim.fund/api/v1/opportunities?wallet=${second}`,
    `https://api.claim.fund/api/rent-recovery?scope=candy-machines&wallet=${second}`,
  ]);
  expect(fetcher.mock.calls[0][1]).toMatchObject({ method: 'GET', credentials: 'omit', headers: { 'Cache-Control': 'no-cache' } });
  expect(wait.mock.calls.map(([ms]) => ms)).toEqual(Array(4).fill(CLAIM_FUND_REQUEST_GAP_MS));
  const [preview, one, two] = callbacks.onWallet.mock.calls.map(([result]) => result);
  expect(preview).toMatchObject({ status: 'checking', positions: [{ protocol: 'Pump.fun' }] });
  expect(one).toMatchObject({ status: 'partial', positions: [{ protocol: 'Pump.fun' }],
    sources: [{ name: 'orca', status: 'paginated' }], warnings: ['One source is still syncing.'],
    checkedAt: '2026-12-10T11:00:00Z', discoveryAt: '2026-12-09T10:00:00Z' });
  expect(formatClaimFundAsset(one.positions[0].assets[0])).toBe('1,234,567,890.123456789 SOL');
  expect(two).toMatchObject({ status: 'complete', positions: [] });
});

it('finishes an ordinary cursor chain and distinguishes a later page error from empty', async () => {
  const { scan, fetcher, callbacks } = setup();
  fetcher.mockResolvedValueOnce(reply(body(first, { partial: true, nextCursor: 'next' })))
    .mockResolvedValueOnce(reply(body(first))).mockResolvedValueOnce(recovery(first))
    .mockResolvedValueOnce(reply(body(second, { groups, partial: true, nextCursor: 'next' })))
    .mockResolvedValueOnce({ status: 502, ok: false } as Response).mockResolvedValueOnce(recovery(second));
  await scan(claimFundWallets([wallet(first, 'One'), wallet(second, 'Two')]), new AbortController().signal, callbacks);
  expect(callbacks.onWallet.mock.calls.map(([result]) => [result.status, result.positions.length])).toEqual([
    ['checking', 0], ['complete', 0], ['checking', 1], ['partial', 1],
  ]);
});

it('honours short Retry-After and pauses the whole queue after bounded retries', async () => {
  const { scan, fetcher, wait, callbacks } = setup();
  fetcher.mockResolvedValueOnce(limited('8')).mockResolvedValueOnce(limited(null))
    .mockResolvedValueOnce(limited('27'));
  const result = await scan(claimFundWallets([wallet(first, 'One'), wallet(second, 'Two')]), new AbortController().signal, callbacks);
  expect(result).toEqual({ nextIndex: 0, resumeAt: Date.parse('2026-12-10T11:00:45.400Z') });
  expect(wait.mock.calls.map(([ms]) => ms)).toEqual([8_000, 10_400]);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(fetcher.mock.calls.every(([url]) => String(url).endsWith(first))).toBe(true);
  expect(callbacks.onWallet).not.toHaveBeenCalled();
});

it('pauses 118 wallets with no failed results and honours the cooldown across scan attempts', async () => {
  const { scan, fetcher, wait, callbacks, advance } = setup();
  const wallets = [wallet(first, 'One'), ...Array.from({ length: 117 }, (_, i) => wallet(second, `Wallet ${i + 2}`))];
  fetcher.mockResolvedValueOnce(limited('Wed, 10 Dec 2026 12:00:00 GMT'));
  const pending = { nextIndex: 0, resumeAt: Date.parse('2026-12-10T12:00:00Z') };
  expect(await scan(wallets, new AbortController().signal, callbacks)).toEqual(pending);
  expect(await scan(wallets, new AbortController().signal, callbacks)).toEqual(pending);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(wait).not.toHaveBeenCalled();
  expect(callbacks.onWallet).not.toHaveBeenCalled();
  advance(3_600_000);
  fetcher.mockResolvedValueOnce(reply(body(first))).mockResolvedValueOnce(recovery(first));
  expect(await scan(wallets.slice(0, 1), new AbortController().signal, callbacks)).toBeUndefined();
  expect(callbacks.onWallet).toHaveBeenCalledWith(expect.objectContaining({ status: 'complete' }));
});

it('keeps checked wallets and published pages when a later page is rate limited', async () => {
  const { scan, fetcher, callbacks } = setup();
  fetcher.mockResolvedValueOnce(reply(body(first))).mockResolvedValueOnce(recovery(first))
    .mockResolvedValueOnce(reply(body(second, { groups, partial: true, nextCursor: 'next' })))
    .mockResolvedValueOnce(limited('15894'));
  expect(await scan(claimFundWallets([wallet(first, 'One'), wallet(second, 'Two')]), new AbortController().signal, callbacks))
    .toMatchObject({ nextIndex: 1 });
  expect(callbacks.onWallet.mock.calls.map(([result]) => [result.status, result.positions.length])).toEqual([
    ['complete', 0], ['checking', 1], ['partial', 1],
  ]);
});

it('reads v1/v2 Candy Machines once per account and reports incomplete recovery coverage', async () => {
  const { scan, fetcher, callbacks } = setup();
  const v1 = { kind: 'candyMachine', address: second, version: 'v1', raw: '1500000000' };
  const v2 = { kind: 'candyMachine', address: '7V4Qz8VvTtKrpWLDPKyPYxMcBoQvfHBkHjx1hq4hGQPe', version: 'v2', raw: '300000000' };
  fetcher.mockResolvedValueOnce(reply(body(first, { groups }))).mockResolvedValueOnce(recovery(first, [v1, v1, v2], true));
  await scan([wallet(first, 'One')], new AbortController().signal, callbacks);
  expect(callbacks.onWallet).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'partial',
    positions: [
      expect.objectContaining({ protocol: 'Pump.fun' }),
      expect.objectContaining({ kind: 'candy-machine', title: expect.stringContaining('v1'), assets: [expect.objectContaining({ raw: v1.raw })] }),
      expect.objectContaining({ kind: 'candy-machine', title: expect.stringContaining('v2'), assets: [expect.objectContaining({ raw: v2.raw })] }),
    ],
    sources: [{ name: 'Candy Machines', status: 'incomplete' }],
  }));
});

it('pauses on a Candy Machine rate limit without discarding ordinary claims', async () => {
  const { scan, fetcher, callbacks } = setup();
  fetcher.mockResolvedValueOnce(reply(body(first, { groups }))).mockResolvedValueOnce(limited('15894'));
  expect(await scan([wallet(first, 'One'), wallet(second, 'Two')], new AbortController().signal, callbacks))
    .toMatchObject({ nextIndex: 0 });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(callbacks.onWallet).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'partial',
    positions: [expect.objectContaining({ protocol: 'Pump.fun' })] }));
});

it('rejects concurrent scans and stops without requesting the next wallet after cancel', async () => {
  const { scan, fetcher, callbacks } = setup();
  const controller = new AbortController();
  let finish: (value: Response) => void = () => undefined;
  fetcher.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const wallets = claimFundWallets([wallet(first, 'One'), wallet(second, 'Two')]);
  const running = scan(wallets, controller.signal, callbacks);
  await scan(wallets, new AbortController().signal, callbacks);
  controller.abort();
  finish(reply(body(first)));
  await running;
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(callbacks.onWallet).not.toHaveBeenCalled();
});
