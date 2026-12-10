import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { CLAIM_SOL_MINT } from './claim-amounts.js';
import { validSolanaAddress } from './solana-address.js';

const ENDPOINT = 'https://api.claim.fund/api/v1/opportunities';
const CANDY_MACHINE_ENDPOINT = 'https://api.claim.fund/api/rent-recovery?scope=candy-machines';
// Claim Fund's shared portfolio limit is 12 requests/minute per IP.
const GAP_MS = 5_200;
const MAX_WAIT_MS = 60_000;
const MAX_RETRIES = 2;
const asset = z.object({
  mint: z.string().min(1).max(64), symbol: z.string().optional(), decimals: z.number().int().min(0).max(255),
  raw: z.string().regex(/^\d{1,40}$/),
});
const page = z.object({
  wallet: z.string(), partial: z.boolean(), warnings: z.array(z.string()), checkedAt: z.string().optional(),
  discoveryAt: z.string().nullish(), nextCursor: z.string().min(1).max(1000).nullish(),
  sources: z.record(z.string(), z.object({ status: z.string() })),
  groups: z.array(z.object({ id: z.string(), name: z.string(), positions: z.array(z.object({
    id: z.string(), name: z.string().nullish(), description: z.string().nullish(),
    assets: z.array(asset), rewardAssets: z.array(asset),
  })) })),
});
const candyMachines = z.object({
  wallet: z.string(), incomplete: z.boolean(),
  positions: z.array(z.object({
    kind: z.literal('candyMachine'), version: z.enum(['v1', 'v2']),
    address: z.string().refine(validSolanaAddress), raw: z.string().regex(/^\d{1,20}$/),
  })),
});

export type ClaimPosition = Omit<z.infer<typeof page>['groups'][number]['positions'][number], 'id'> & {
  protocol: string; kind?: 'candy-machine';
};
export type ClaimLookup = {
  status: 'complete' | 'partial' | 'failed';
  positions: ClaimPosition[];
  warnings: string[];
  sources: Array<[string, string]>;
  checkedAt?: string;
  discoveryAt?: string;
  error?: string;
  resumeAt?: number;
};

function retryAfterMs(value: string | null, now: number) {
  if (!value) return 0;
  if (/^\d+$/.test(value.trim())) return Math.min(Number(value) * 1000, Number.MAX_SAFE_INTEGER);
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : 0;
}

class ClaimLookupError extends Error {}
class ClaimLookupAccessError extends ClaimLookupError {}
class ClaimRateLimited extends Error {
  constructor(readonly resumeAt: number) { super('Claim Fund paused new checks.'); }
}

type LookupOptions = { signal: AbortSignal; stillSaved: () => Promise<boolean>; onRateLimit?: () => void };
type Dependencies = { fetcher?: typeof fetch; now?: () => number; wait?: (ms: number, signal: AbortSignal) => Promise<unknown> };

export function createClaimFundLookup({
  fetcher = (...args) => fetch(...args), now = Date.now, wait = (ms, signal) => sleep(ms, undefined, { signal }),
}: Dependencies = {}) {
  let tail = Promise.resolve();
  let nextRequestAt = 0;
  let limitedUntil = 0;

  function fetchPage(url: string, attempt: number, options: LookupOptions) {
    const task = tail.then(async () => {
      const { signal, stillSaved } = options;
      signal.throwIfAborted();
      const delay = Math.max(nextRequestAt, limitedUntil) - now();
      if (delay > MAX_WAIT_MS) throw new ClaimRateLimited(limitedUntil);
      if (delay > 0) {
        if (limitedUntil > now()) options.onRateLimit?.();
        await wait(delay, signal);
      }
      signal.throwIfAborted();
      // Re-check ownership after queued waits, just before sending this address.
      if (!await stillSaved()) throw new ClaimLookupAccessError('This address is no longer saved in your account.');
      signal.throwIfAborted();
      try {
        const response = await fetcher(url, { method: 'GET', redirect: 'error',
          headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
          signal: AbortSignal.any([signal, AbortSignal.timeout(70_000)]) });
        if (response.status === 429) {
          limitedUntil = Math.min(8.64e15, now() + Math.max(retryAfterMs(response.headers.get('Retry-After'), now()), GAP_MS * 2 ** attempt));
          await response.body?.cancel().catch(() => undefined);
          return null;
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new ClaimLookupError(`Claim Fund could not check this wallet (HTTP ${response.status}).`);
        }
        return { body: await response.json() as unknown };
      } finally {
        nextRequestAt = now() + GAP_MS;
      }
    });
    tail = task.then(() => undefined, () => undefined);
    return task;
  }

  return async function lookup(wallet: string, options: LookupOptions): Promise<ClaimLookup> {
    const distinct = new Map<string, ClaimPosition>(), warnings = new Set<string>(), sources = new Map<string, string>();
    const seen = new Set<string>();
    let cursor: string | undefined, checkedAt: string | undefined, discoveryAt: string | undefined;
    let pages = 0, unaccountedPartial = false;
    let error: string | undefined;
    const current = () => ({ positions: [...distinct.values()], warnings: [...warnings], sources: [...sources], checkedAt, discoveryAt });
    const paused = (reason: ClaimRateLimited): ClaimLookup => ({
      ...current(), status: pages ? 'partial' : 'failed', error: reason.message, resumeAt: reason.resumeAt,
    });
    const read = async (url: string): Promise<unknown> => {
      for (let attempt = 0; ; attempt++) {
        const response = await fetchPage(url, attempt, options);
        if (response) return response.body;
        if (attempt === MAX_RETRIES || limitedUntil - now() > MAX_WAIT_MS) throw new ClaimRateLimited(limitedUntil);
      }
    };
    if (!validSolanaAddress(wallet)) return { ...current(), status: 'failed', error: 'Invalid saved Solana address.' };
    const walletQuery = `wallet=${encodeURIComponent(wallet)}`;
    try {
      do {
        const query = `${walletQuery}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
        const parsed = page.safeParse(await read(`${ENDPOINT}?${query}`));
        if (!parsed.success || parsed.data.wallet !== wallet) throw new ClaimLookupError('Claim Fund returned an invalid response.');
        const response = parsed.data;
        pages++;
        cursor = response.nextCursor ?? undefined;
        if (response.partial && !cursor && !response.warnings.length && !Object.keys(response.sources).length) unaccountedPartial = true;
        for (const warning of response.warnings) warnings.add(warning);
        for (const [source, { status }] of Object.entries(response.sources)) {
          if (!sources.has(source) || sources.get(source) === 'paginated') sources.set(source, status);
        }
        for (const group of response.groups) for (const { id, ...position } of group.positions) {
          distinct.set(JSON.stringify([group.id, id]), { protocol: group.name, ...position });
        }
        checkedAt = response.checkedAt ?? checkedAt;
        discoveryAt = response.discoveryAt ?? discoveryAt;
        if (cursor) {
          if (seen.has(cursor)) throw new ClaimLookupError('Claim Fund repeated a continuation. Some results may be missing.');
          seen.add(cursor);
        }
      } while (cursor);
    } catch (reason) {
      if (reason instanceof ClaimRateLimited) return paused(reason);
      if (reason instanceof ClaimLookupAccessError) return { ...current(), status: pages ? 'partial' : 'failed', error: reason.message };
      sources.set('Claim opportunities', 'unavailable');
      error = reason instanceof ClaimLookupError ? reason.message
        : reason instanceof Error && reason.name === 'TimeoutError' ? 'Claim Fund took too long to respond.'
          : 'Claim Fund could not complete this check.';
    }
    if (!options.signal.aborted) {
      try {
        const parsed = candyMachines.safeParse(await read(`${CANDY_MACHINE_ENDPOINT}&${walletQuery}`));
        if (!parsed.success || parsed.data.wallet !== wallet) throw new ClaimLookupError('Invalid Candy Machine response.');
        const recovery = new Map<string, ClaimPosition>();
        for (const { version, address, raw } of parsed.data.positions) {
          if (address === wallet) throw new ClaimLookupError('Invalid Candy Machine account.');
          if (BigInt(raw) === 0n) continue;
          const key = `candy-machine:${address}`;
          const name = `Candy Machine ${version} · ${address.slice(0, 6)}…${address.slice(-6)}`;
          const existing = recovery.get(key);
          if (existing && (existing.name !== name || existing.assets[0].raw !== raw)) throw new ClaimLookupError('Conflicting Candy Machine data.');
          recovery.set(key, { kind: 'candy-machine', protocol: 'Metaplex', name,
            assets: [{ mint: CLAIM_SOL_MINT, symbol: 'SOL', decimals: 9, raw }], rewardAssets: [] });
        }
        pages++;
        for (const [key, position] of recovery) distinct.set(key, position);
        if (parsed.data.incomplete) sources.set('Candy Machines', 'incomplete');
      } catch (reason) {
        if (reason instanceof ClaimRateLimited) return paused(reason);
        sources.set('Candy Machines', 'unavailable');
      }
    }
    return { ...current(), status: !pages ? 'failed' : warnings.size || sources.size || unaccountedPartial ? 'partial' : 'complete',
      ...(error ? { error } : {}) };
  };
}

export const lookupClaimFund = createClaimFundLookup();
