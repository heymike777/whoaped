import { describe, expect, it, vi } from 'vitest';
import { createClaimFundLookup } from '../services/claim-fund-live.js';

const one = '11111111111111111111111111111111';
const two = '7V4Qz8VvTtKrpWLDPKyPYxMcBoQvfHBkHjx1hq4hGQPe';
const result = (wallet: string, extra: Record<string, unknown> = {}) => Response.json({
  wallet, partial: false, warnings: [], sources: {}, groups: [], ...extra,
});
const limited = (seconds: string) => new Response(null, { status: 429, headers: { 'Retry-After': seconds } });
const groups = [{ id: 'pool', name: 'Pump.fun', positions: [
  { id: 'position', name: 'Creator fees', assets: [{ mint: one, symbol: 'SOL', decimals: 9, raw: '1234567890123456789' }], rewardAssets: [] },
] }];

function fixture() {
  let time = 0;
  const fetcher = vi.fn<typeof fetch>();
  const wait = vi.fn(async (ms: number) => { time += ms; });
  const lookup = createClaimFundLookup({ fetcher, now: () => time, wait });
  const options = { signal: new AbortController().signal, stillSaved: vi.fn().mockResolvedValue(true) };
  return { lookup, fetcher, wait, options };
}

describe('Claim Fund live opportunities', () => {
  it('follows cursors for the same wallet, deduplicates positions and retains first-page gaps', async () => {
    const { lookup, fetcher, wait, options } = fixture();
    fetcher.mockResolvedValueOnce(result(one, { groups, partial: true, warnings: ['Fresh vault unavailable'],
      sources: { Orca: { status: 'paginated' } }, nextCursor: 'page+!=', discoveryAt: '2026-12-10T00:00:00Z' }))
      .mockResolvedValueOnce(result(one, { groups }));
    await expect(lookup(one, options)).resolves.toMatchObject({ status: 'partial',
      warnings: ['Fresh vault unavailable'], sources: [['Orca', 'paginated']], positions: [{ protocol: 'Pump.fun' }],
      discoveryAt: '2026-12-10T00:00:00Z' });
    expect(fetcher.mock.calls.map(([url]) => {
      const request = new URL(String(url));
      return [request.origin + request.pathname, ...request.searchParams.entries()];
    })).toEqual([
      ['https://api.claim.fund/api/v1/opportunities', ['wallet', one]],
      ['https://api.claim.fund/api/v1/opportunities', ['wallet', one], ['cursor', 'page+!=']],
    ]);
    expect(wait.mock.calls).toEqual([[5200, options.signal]]);
  });

  it('clears cursor-only partial after the last page, but keeps previous positions if a page fails', async () => {
    const { lookup, fetcher, options } = fixture();
    fetcher.mockResolvedValueOnce(result(one, { partial: true, nextCursor: 'next' }))
      .mockResolvedValueOnce(result(one))
      .mockResolvedValueOnce(result(two, { partial: true, groups, nextCursor: 'next' }))
      .mockResolvedValueOnce(new Response(null, { status: 502 }));
    await expect(lookup(one, options)).resolves.toMatchObject({ status: 'complete', positions: [] });
    await expect(lookup(two, options)).resolves.toMatchObject({ status: 'partial', positions: [{ protocol: 'Pump.fun' }], error: expect.stringContaining('502') });
  });

  it('retries 429 with exponential pauses, then lets the next wallet continue under the same limit', async () => {
    const { lookup, fetcher, wait, options } = fixture();
    fetcher.mockResolvedValueOnce(limited('8')).mockResolvedValueOnce(limited('2'))
      .mockResolvedValueOnce(limited('26')).mockResolvedValueOnce(result(two));
    await expect(lookup(one, options)).resolves.toMatchObject({ status: 'failed' });
    await expect(lookup(two, options)).resolves.toMatchObject({ status: 'complete' });
    expect(wait.mock.calls.map(([ms]) => ms)).toEqual([8000, 10400, 26000]);
  });

  it('serializes multiple chats behind one request budget and rechecks authorization after waiting', async () => {
    const { lookup, fetcher, wait, options } = fixture();
    let finish!: (response: Response) => void;
    fetcher.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const first = lookup(one, options);
    const otherOptions = { ...options, stillSaved: vi.fn().mockResolvedValue(false) };
    const next = lookup(two, otherOptions);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    expect(otherOptions.stillSaved).not.toHaveBeenCalled();
    finish(result(one));
    await expect(first).resolves.toMatchObject({ status: 'complete' });
    await expect(next).resolves.toMatchObject({ status: 'failed', error: expect.stringContaining('no longer saved') });
    expect(wait.mock.calls).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('never sends another request during a long Retry-After or for an invalid address', async () => {
    const { lookup, fetcher, wait, options } = fixture();
    fetcher.mockResolvedValueOnce(limited('3600'));
    await expect(lookup(one, options)).resolves.toMatchObject({ status: 'failed' });
    await expect(lookup(two, options)).resolves.toMatchObject({ status: 'failed' });
    await expect(lookup('invalid', options)).resolves.toMatchObject({ status: 'failed' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });
});
