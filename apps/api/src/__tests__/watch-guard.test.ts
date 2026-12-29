import { afterEach, expect, it, vi } from 'vitest';
import { AddressTraffic, classifyAccount, inspectAddresses, newWatch } from '../services/watch-guard.js';

const wallet = '7V4Qz8VvTtKrpWLDPKyPYxMcBoQvfHBkHjx1hq4hGQPe';
const mint = 'So11111111111111111111111111111111111111112';
const legacy = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const extensions = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
function account(owner: string, space: number, tag = 0) {
  const buffer = Buffer.alloc(Math.min(space, 166));
  if (space > 165) buffer[165] = tag;
  return { owner, space, executable: false, data: [buffer.toString('base64'), 'base64'] as [string, string] };
}
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it('distinguishes mints with or without extensions from token accounts, PDAs and unfunded wallets', () => {
  for (const program of [legacy, extensions]) {
    expect(classifyAccount(account(program, 82))).toBe('mint');
    expect(classifyAccount(account(program, 165))).toBe('ok');
  }
  expect(classifyAccount(account(extensions, 300, 1))).toBe('mint');
  expect(classifyAccount(account(extensions, 300, 2))).toBe('ok');
  expect(classifyAccount(account('other-program', 82))).toBe('ok');
  expect(classifyAccount(null)).toBe('ok');
  expect(classifyAccount({ ...account('loader', 0), executable: true })).toBe('program');
  expect(classifyAccount({ ...account(extensions, 82), space: 300 })).toBe('pending');
});

it('blocks busy wallets on preflight and never requests history for mints', async () => {
  vi.stubEnv('HELIUS_API_KEY', 'test');
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ result: { value: [null, account(legacy, 82)] } }))
    .mockResolvedValueOnce(Response.json({ result: Array(100).fill({ blockTime: Math.floor(Date.now()/1000) - 25 }) }));
  vi.stubGlobal('fetch', fetcher);
  const result = await inspectAddresses([wallet, mint, wallet], true);
  expect(result.get(mint)).toBe('mint');
  expect(result.get(wallet)).toBe('busy');
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(JSON.parse(fetcher.mock.calls[1][1].body).params[0]).toBe(wallet);
});

it('does not activate unchecked addresses on RPC failures', async () => {
  vi.stubEnv('HELIUS_API_KEY', 'test');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 429 })));
  expect(newWatch((await inspectAddresses([wallet])).get(wallet)!)).toEqual({ status: 'syncing' });
});

it.each([[20, 200], [100, 500], [600, 5000]])('quarantines only the noisy address at %i deliveries', (limit, step) => {
  const traffic = new AddressTraffic();
  for (let n = 1; n < limit; n++) expect(traffic.record(wallet, n * step)).toBe(false);
  const now = limit * step;
  expect(traffic.record(wallet, now)).toBe(true);
  expect(traffic.blocked('other', now)).toBe(false);
  expect(traffic.blocked(wallet, now + 3_599_999)).toBe(true);
  traffic.prune(now + 3_600_000);
  expect(traffic.blocked(wallet, now + 3_600_000)).toBe(false);
});
