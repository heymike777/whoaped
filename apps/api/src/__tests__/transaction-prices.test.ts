import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTransactionPriceLookup } from '../services/transaction-prices.js';

const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const NOW = new Date('2026-11-25T10:00:00Z').getTime();
const at = (delay = 0) => (NOW + delay) / 1000;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('transaction price snapshots', () => {
  it('batches real mint IDs, coalesces concurrent SOL quotes and caches missing prices', async () => {
    vi.useFakeTimers({ now: NOW });
    vi.stubEnv('JUPITER_API_KEY', 'test-key');
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      [SOL]: { usdPrice: 125.5 }, [USDC]: { usdPrice: -1 }, unrequested: { usdPrice: 5 },
    })));
    vi.stubGlobal('fetch', fetchMock);
    const quote = createTransactionPriceLookup();
    const [all, sol] = await Promise.all([quote([SOL, SOL, USDC, 'fake-mint'], at()), quote([SOL], at())]);
    expect(all).toEqual({ [SOL]: 125.5 });
    expect(sol).toEqual(all);
    vi.setSystemTime(NOW + 5_000);
    expect(await quote([SOL, USDC], at(5000))).toEqual(all);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, options] = fetchMock.mock.calls[0];
    expect(new URL(url).searchParams.get('ids')).toBe(`${SOL},${USDC}`);
    expect(options.headers).toEqual({ 'x-api-key': 'test-key' });
  });

  it('does not reprice old or undated transactions', async () => {
    vi.useFakeTimers({ now: NOW });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const quote = createTransactionPriceLookup();
    expect(await quote([SOL], at(-6 * 60_000))).toEqual({});
    expect(await quote([SOL], undefined)).toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails open on rate limits or unavailable prices without retrying on the alert path', async () => {
    vi.useFakeTimers({ now: NOW });
    vi.stubEnv('JUPITER_API_KEY', 'SET_IN_DIGITALOCEAN');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'x-ratelimit-reset': String(at(8_000)) } }))
      .mockRejectedValueOnce(new Error('offline'));
    vi.stubGlobal('fetch', fetchMock);
    const quote = createTransactionPriceLookup();
    expect(await quote([SOL], at())).toEqual({});
    vi.setSystemTime(NOW + 7_000);
    expect(await quote([USDC], at(7_000))).toEqual({});
    expect(fetchMock).toHaveBeenCalledOnce();
    vi.setSystemTime(NOW + 8_100);
    expect(await quote([USDC], at(8_100))).toEqual({});
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1].headers).toBeUndefined();
  });
});
