import { setTimeout as sleep } from 'node:timers/promises';

const ORBITFLARE_ENDPOINT = 'https://fra.rpc.orbitflare.com';
// Free: 10 requests/second shared by one API process and one worker.
const REQUEST_SPACING_MS = 210;
let nextRequestAt = 0;

function orbitKey() {
  const key = process.env.ORBITFLARE_API_KEY?.trim();
  return key && key !== 'SET_IN_DIGITALOCEAN' ? key : undefined;
}

export function portfolioOptions() {
  const options = { showFungible: true, showNativeBalance: true };
  return orbitKey() ? { options } : { displayOptions: options };
}

export function mainnetRpcAvailable() {
  return Boolean(orbitKey() || process.env.HELIUS_API_KEY);
}

// One queue per process for all read RPC and DAS calls. A cancelled request
// must not block later calls. Recheck after sleep in case of 429 or timer lag.
async function waitForSlot(signal?: AbortSignal | null) {
  while (true) {
    signal?.throwIfAborted();
    const now = Date.now();
    if (now >= nextRequestAt) {
      nextRequestAt = now + REQUEST_SPACING_MS;
      return;
    }
    await sleep(nextRequestAt - now, undefined, { signal: signal ?? undefined });
  }
}

export async function mainnetRpc(init: RequestInit) {
  const key = orbitKey();
  if (!key) {
    const helius = process.env.HELIUS_API_KEY;
    if (!helius) throw new Error('Solana RPC not configured');
    return fetch(`https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(helius)}`, init);
  }
  await waitForSlot(init.signal);
  const headers = new Headers(init.headers);
  headers.set('x-api-key', key);
  const response = await fetch(ORBITFLARE_ENDPOINT, { ...init, headers, redirect: 'error' });
  if (response.status === 429) {
    const retry = response.headers.get('retry-after')?.trim() || '1';
    const delay = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
    nextRequestAt = Math.max(nextRequestAt, Date.now() + (Number.isFinite(delay) && delay > 0 ? delay : 1000));
  }
  return response;
}
