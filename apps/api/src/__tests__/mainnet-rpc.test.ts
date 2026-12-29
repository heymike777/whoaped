import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mainnetRpc, mainnetRpcAvailable } from '../services/mainnet-rpc.js';

const request = vi.fn();
beforeEach(() => {
  vi.stubGlobal('fetch', request.mockReset().mockResolvedValue(new Response('{}')));
  vi.stubEnv('HELIUS_API_KEY', 'stream-key');
  vi.stubEnv('ORBITFLARE_API_KEY', 'orbit-key');
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it('routes reads to OrbitFlare without putting either key in its URL', async () => {
  const body = JSON.stringify({ method: 'getSlot' });
  await mainnetRpc({ method: 'POST', body, headers: { 'Content-Type': 'application/json' } });
  expect(request).toHaveBeenCalledWith('https://fra.rpc.orbitflare.com', expect.objectContaining({ body, redirect: 'error' }));
  expect(request.mock.calls[0][1].headers.get('x-api-key')).toBe('orbit-key');
  expect(request.mock.calls[0][1].headers.get('content-type')).toBe('application/json');
});

it('preserves legacy reads until configured, but never sends the placeholder', async () => {
  vi.stubEnv('ORBITFLARE_API_KEY', 'SET_IN_DIGITALOCEAN');
  await mainnetRpc({});
  expect(request).toHaveBeenCalledWith('https://mainnet.helius-rpc.com/?api-key=stream-key', {});
  vi.stubEnv('HELIUS_API_KEY', '');
  expect(mainnetRpcAvailable()).toBe(false);
  await expect(mainnetRpc({})).rejects.toThrow('not configured');
});

it('does not spend Helius credits on a 429, and permits cancellation while throttled', async () => {
  request.mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': '1' } }));
  expect((await mainnetRpc({})).status).toBe(429);
  await expect(mainnetRpc({ signal: AbortSignal.timeout(30) })).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(1);
});
