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
const limited = (retryAfter: string | null) => ({
  ok: false, status: 429, headers: { get: (name: string) => name === 'Retry-After' ? retryAfter : null },
}) as Response;

function setup() {
  let time = Date.parse('2026-12-10T11:00:00Z');
  const fetcher: jest.MockedFunction<typeof fetch> = jest.fn();
  const wait = jest.fn(async (ms: number) => { time += ms; });
  const callbacks = { onProgress: jest.fn(), onWallet: jest.fn() };
  const scan = createClaimFundScanner({ fetcher, now: () => time, wait });
  return { scan, fetcher, wait, callbacks };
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
    .mockResolvedValueOnce(reply(body(second)));
  await scan(claimFundWallets([wallet(first, 'One'), wallet(second, 'Two')]), new AbortController().signal, callbacks);
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    `https://api.claim.fund/api/v1/opportunities?wallet=${first}`,
    `https://api.claim.fund/api/v1/opportunities?wallet=${first}&cursor=page%20%3D%20%2B`,
    `https://api.claim.fund/api/v1/opportunities?wallet=${second}`,
  ]);
  expect(fetcher.mock.calls[0][1]).toMatchObject({ method: 'GET', credentials: 'omit', headers: { 'Cache-Control': 'no-cache' } });
  expect(wait.mock.calls).toEqual([[CLAIM_FUND_REQUEST_GAP_MS, expect.anything()], [CLAIM_FUND_REQUEST_GAP_MS, expect.anything()]]);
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
    .mockResolvedValueOnce(reply(body(first)))
    .mockResolvedValueOnce(reply(body(second, { groups, partial: true, nextCursor: 'next' })))
    .mockResolvedValueOnce({ status: 502, ok: false } as Response);
  await scan(claimFundWallets([wallet(first, 'One'), wallet(second, 'Two')]), new AbortController().signal, callbacks);
  expect(callbacks.onWallet.mock.calls.map(([result]) => [result.status, result.positions.length])).toEqual([
    ['checking', 0], ['complete', 0], ['checking', 1], ['partial', 1],
  ]);
});

it('honours Retry-After, backs off, then continues with the next wallet after bounded retries', async () => {
  const { scan, fetcher, wait, callbacks } = setup();
  fetcher.mockResolvedValueOnce(limited('8')).mockResolvedValueOnce(limited(null))
    .mockResolvedValueOnce(limited('27')).mockResolvedValueOnce(reply(body(second)));
  await scan(claimFundWallets([wallet(first, 'One'), wallet(second, 'Two')]), new AbortController().signal, callbacks);
  expect(wait.mock.calls.map(([ms]) => ms)).toEqual([8_000, 10_400, 27_000]);
  expect(fetcher.mock.calls.slice(0, 3).every(([url]) => String(url).endsWith(first))).toBe(true);
  expect(fetcher.mock.calls[3][0]).toBe(`https://api.claim.fund/api/v1/opportunities?wallet=${second}`);
  expect(callbacks.onWallet.mock.calls.map(([result]) => result.status)).toEqual(['failed', 'complete']);
});

it('does not send further requests before a long Retry-After deadline', async () => {
  const { scan, fetcher, wait, callbacks } = setup();
  fetcher.mockResolvedValueOnce(limited('Wed, 10 Dec 2026 12:00:00 GMT'));
  await scan(claimFundWallets([wallet(first, 'One'), wallet(second, 'Two')]), new AbortController().signal, callbacks);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(wait).not.toHaveBeenCalled();
  expect(callbacks.onWallet.mock.calls.map(([result]) => result.status)).toEqual(['failed', 'failed']);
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
