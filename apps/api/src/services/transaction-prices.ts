import type { BalancePrices } from './transaction-balances.js';

const MAX_TX_AGE_MS = 5 * 60_000;
const MAX_REQUEST_MINTS = 50;
const MAX_CACHE_MINTS = 5_000;
const PRICE_TTL_MS = 60_000;
const MISSING_TTL_MS = 30_000;
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Best-effort market quotes for live alerts. Never queue a transaction behind the API quota. */
export function createTransactionPriceLookup() {
  const cache = new Map<string, { usdPrice?: number; expiresAt: number }>();
  const pending = new Map<string, Promise<void>>();
  let nextRequestAt = 0;

  async function fetchPrices(mints: string[], key?: string) {
    try {
      const response = await fetch(`https://api.jup.ag/price/v3?ids=${encodeURIComponent(mints.join(','))}`, {
        headers: key ? { 'x-api-key': key } : undefined,
        signal: AbortSignal.timeout(700),
      });
      if (response.status === 429) {
        const resetAt = Number(response.headers.get('x-ratelimit-reset')) * 1000;
        const now = Date.now();
        nextRequestAt = Math.max(nextRequestAt, now + 5_000, Math.min(now + 60_000, resetAt || 0));
      }
      if (!response.ok) return;
      const result = await response.json() as Record<string, { usdPrice?: unknown } | null> | null;
      if (!result || typeof result !== 'object' || Array.isArray(result)) return;
      const now = Date.now();
      for (const mint of mints) {
        const price = result[mint]?.usdPrice;
        const usdPrice = typeof price === 'number' && Number.isFinite(price) && price > 0 ? price : undefined;
        cache.delete(mint);
        cache.set(mint, { usdPrice, expiresAt: now + (usdPrice ? PRICE_TTL_MS : MISSING_TTL_MS) });
      }
      while (cache.size > MAX_CACHE_MINTS) cache.delete(cache.keys().next().value!);
    } catch {
      // Pricing must never fail or retry the transaction ingestion.
    } finally {
      for (const mint of mints) pending.delete(mint);
    }
  }

  return async (mints: string[], blockTime: number | null | undefined): Promise<BalancePrices> => {
    const now = Date.now();
    // Jupiter V3 is a current quote, not an archive; don't value old or undated transactions with it.
    if (typeof blockTime !== 'number' || !Number.isFinite(blockTime) || now - blockTime * 1000 > MAX_TX_AGE_MS || blockTime * 1000 - now > 30_000) return {};
    const unique = [...new Set(mints.filter(mint => MINT.test(mint)))];
    const fresh = (mint: string) => (cache.get(mint)?.expiresAt ?? 0) > Date.now();
    const waits = new Set(unique.flatMap(mint => pending.get(mint) ?? []));
    if (now >= nextRequestAt) {
      const requestMints = unique.filter(mint => !fresh(mint) && !pending.has(mint)).slice(0, MAX_REQUEST_MINTS);
      if (requestMints.length) {
        const configuredKey = process.env.JUPITER_API_KEY?.trim();
        const key = configuredKey === 'SET_IN_DIGITALOCEAN' ? undefined : configuredKey;
        // Stay within the documented free tier even if a production key isn't configured.
        nextRequestAt = now + (key ? 1_050 : 2_100);
        const request = Promise.resolve().then(() => fetchPrices(requestMints, key));
        for (const mint of requestMints) pending.set(mint, request);
        waits.add(request);
      }
    }
    await Promise.all(waits);
    return Object.fromEntries(unique.flatMap(mint => {
      const price = fresh(mint) ? cache.get(mint)?.usdPrice : undefined;
      return price == null ? [] : [[mint, price]];
    }));
  };
}

export const transactionPrices = createTransactionPriceLookup();
