import { getBase58Encoder } from '@solana/codecs-strings';

import { CLAIM_SOL_MINT } from './claimAmounts';
import type { Wallet } from '../types';

const ENDPOINT = 'https://api.claim.fund/api/v1/opportunities';
const CANDY_MACHINE_ENDPOINT = 'https://api.claim.fund/api/rent-recovery?scope=candy-machines';
// The live endpoint shares the portfolio bucket (12 requests/minute per IP).
export const CLAIM_FUND_REQUEST_GAP_MS = 5_200;
const MAX_RATE_RETRIES = 2;
const MAX_RETRY_WAIT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 70_000;
const PUBLIC_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export type ScanWallet = Pick<Wallet, 'address' | 'name'>;
type Asset = { mint: string; symbol: string; decimals: number; raw: string };
export type ClaimPosition = {
  key: string; protocol: string; title: string; assets: Asset[]; rewardAssets: Asset[]; kind?: 'candy-machine';
};
type SourceStatus = 'unavailable' | 'incomplete' | 'unsupported' | 'paginated';
type Page = {
  positions: ClaimPosition[];
  sources: Map<string, SourceStatus>;
  warnings: string[];
  partial: boolean;
  nextCursor?: string;
  checkedAt?: string;
  discoveryAt?: string;
};
export type ClaimWalletResult = {
  wallet: ScanWallet;
  status: 'checking' | 'complete' | 'partial' | 'failed';
  positions: ClaimPosition[];
  warnings: string[];
  sources: Array<{ name: string; status: SourceStatus }>;
  checkedAt?: string;
  discoveryAt?: string;
  error?: string;
};
export type ClaimScanProgress = { current: ScanWallet; index: number; phase: 'checking' | 'waiting' | 'rate-limited'; resumeAt?: number };
export type ClaimScanPause = { nextIndex: number; resumeAt: number };

export function claimFundWallets(wallets: readonly Wallet[]): ScanWallet[] {
  const unique = new Map<string, ScanWallet>();
  const encoder = getBase58Encoder();
  for (const wallet of wallets) {
    const address = wallet.address.trim();
    if (wallet.chain !== 'solana' || unique.has(address) || !PUBLIC_ADDRESS.test(address)) continue;
    if (encoder.encode(address).length === 32) unique.set(address, { address, name: wallet.name });
  }
  return [...unique.values()];
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Claim Fund returned an invalid response.');
  return value as Record<string, unknown>;
}

function label(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 180) : undefined;
}

function date(value: unknown) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : undefined;
}

function assets(value: unknown): Asset[] {
  if (!Array.isArray(value)) throw new Error('Claim Fund returned invalid asset data.');
  return value.map(item => {
    const { mint, symbol, decimals, raw } = object(item);
    if (typeof mint !== 'string' || !mint || typeof raw !== 'string' || !/^\d{1,40}$/.test(raw)
      || typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
      throw new Error('Claim Fund returned invalid asset data.');
    }
    return { mint, raw, decimals, symbol: label(symbol)?.slice(0, 20) ?? `${mint.slice(0, 4)}…${mint.slice(-4)}` };
  });
}

function readPage(value: unknown, wallet: string): Page {
  const body = object(value);
  if (body.wallet !== wallet || !Array.isArray(body.groups) || typeof body.partial !== 'boolean'
    || !Array.isArray(body.warnings)) throw new Error('Claim Fund returned an invalid response.');
  const warnings = body.warnings.map(value => label(value) ?? 'Claim Fund reported a source warning.');
  const sources = new Map<string, SourceStatus>();
  for (const [source, value] of Object.entries(object(body.sources))) {
    const status = object(value).status;
    sources.set(source, status === 'unavailable' || status === 'unsupported' || status === 'paginated' ? status : 'incomplete');
  }
  const positions = body.groups.flatMap(value => {
    const group = object(value);
    if (typeof group.id !== 'string' || !Array.isArray(group.positions)) throw new Error('Claim Fund returned invalid claim groups.');
    return group.positions.map(value => {
      const position = object(value);
      if (typeof position.id !== 'string') throw new Error('Claim Fund returned an invalid claim position.');
      return {
        key: JSON.stringify([group.id, position.id]), protocol: label(group.name) ?? label(group.id) ?? 'Protocol',
        title: label(position.name) ?? label(position.description) ?? 'Claim opportunity',
        assets: assets(position.assets), rewardAssets: assets(position.rewardAssets),
      };
    });
  });
  const nextCursor = body.nextCursor == null ? undefined : body.nextCursor;
  if (nextCursor !== undefined && (typeof nextCursor !== 'string' || !nextCursor || nextCursor.length > 1000)) {
    throw new Error('Claim Fund returned an invalid continuation.');
  }
  return { positions, sources, warnings, partial: body.partial, nextCursor, checkedAt: date(body.checkedAt), discoveryAt: date(body.discoveryAt) };
}

function readCandyMachines(value: unknown, wallet: string) {
  const body = object(value);
  if (body.wallet !== wallet || typeof body.incomplete !== 'boolean' || !Array.isArray(body.positions)) {
    throw new Error('Claim Fund returned an invalid Candy Machine response.');
  }
  const encoder = getBase58Encoder();
  const positions = new Map<string, ClaimPosition>();
  for (const entry of body.positions) {
    const { kind, version, address, raw } = object(entry);
    if (kind !== 'candyMachine' || (version !== 'v1' && version !== 'v2') || typeof address !== 'string'
      || !PUBLIC_ADDRESS.test(address) || encoder.encode(address).length !== 32 || address === wallet
      || typeof raw !== 'string' || !/^\d{1,20}$/.test(raw)) {
      throw new Error('Claim Fund returned an invalid Candy Machine account.');
    }
    if (BigInt(raw) === 0n) continue;
    const key = `candy-machine:${address}`;
    const existing = positions.get(key);
    if (existing && (existing.assets[0].raw !== raw || !existing.title.startsWith(`Candy Machine ${version} ·`))) {
      throw new Error('Claim Fund returned conflicting Candy Machine data.');
    }
    positions.set(key, { key, kind: 'candy-machine', protocol: 'Metaplex',
      title: `Candy Machine ${version} · ${address.slice(0, 6)}…${address.slice(-6)}`,
      assets: [{ mint: CLAIM_SOL_MINT, symbol: 'SOL', decimals: 9, raw }], rewardAssets: [] });
  }
  return { incomplete: body.incomplete, positions };
}

export function formatClaimFundAsset(asset: Asset) {
  const digits = (asset.raw.replace(/^0+(?=\d)/, '')).padStart(asset.decimals + 1, '0');
  const major = asset.decimals ? digits.slice(0, -asset.decimals) : digits;
  const minor = asset.decimals ? digits.slice(-asset.decimals).replace(/0+$/, '') : '';
  return `${major.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${minor ? `.${minor}` : ''} ${asset.symbol}`;
}

function retryAfterMs(value: string | null, now: number) {
  if (!value) return 0;
  if (/^\d+$/.test(value.trim())) return Math.min(Number(value) * 1000, Number.MAX_SAFE_INTEGER);
  const dateMs = Date.parse(value);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - now) : 0;
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve();
    };
    const abort = () => finish(new Error('Scan cancelled.'));
    const timer = setTimeout(finish, ms);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort);
  });
}

async function requestPage(url: string, fetcher: typeof fetch, signal: AbortSignal, now: () => number) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort);
  const timeout = setTimeout(abort, REQUEST_TIMEOUT_MS);
  try {
    if (signal.aborted) throw new Error('Scan cancelled.');
    const response = await fetcher(url, { method: 'GET', signal: controller.signal, credentials: 'omit',
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' } });
    if (response.status === 429) return { retryMs: retryAfterMs(response.headers.get('Retry-After'), now()) } as const;
    if (!response.ok) throw new Error(`Claim Fund could not check this wallet (HTTP ${response.status}).`);
    return { body: await response.json() as unknown } as const;
  } catch (reason) {
    if (!signal.aborted && controller.signal.aborted) throw new Error('Claim Fund took too long to respond.');
    if (reason instanceof TypeError) throw new Error('Could not reach Claim Fund. Check your connection.');
    if (reason instanceof SyntaxError) throw new Error('Claim Fund returned an invalid response.');
    throw reason;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
  }
}

type ScanCallbacks = { onProgress: (progress: ClaimScanProgress) => void; onWallet: (result: ClaimWalletResult) => void };
type ScanOptions = { fetcher?: typeof fetch; now?: () => number; wait?: typeof sleep };
class ScanRateLimited extends Error {}

export function createClaimFundScanner({ fetcher = (...args) => fetch(...args), now = Date.now, wait = sleep }: ScanOptions = {}) {
  let active = false;
  let nextRequestAt = 0;
  let rateLimitUntil = 0;

  return async (wallets: readonly ScanWallet[], signal: AbortSignal, callbacks: ScanCallbacks): Promise<ClaimScanPause | void> => {
    if (active || signal.aborted) return;
    active = true;
    try {
      for (const [index, wallet] of wallets.entries()) {
        if (signal.aborted) break;
        const positions = new Map<string, ClaimPosition>();
        const warnings = new Set<string>();
        const sources = new Map<string, SourceStatus>();
        const seen = new Set<string>();
        let checkedAt: string | undefined, discoveryAt: string | undefined, cursor: string | undefined;
        let pages = 0, unaccountedPartial = false;
        const errors: string[] = [];
        const publish = (status: ClaimWalletResult['status'], error?: string) => {
          if (!signal.aborted) callbacks.onWallet({
            wallet, status, positions: [...positions.values()], warnings: [...warnings],
            sources: [...sources].map(([name, value]) => ({ name, status: value })), checkedAt, discoveryAt, error,
          });
        };
        const pause = (): ClaimScanPause => {
          if (pages) publish('partial', 'Paused before all sources were checked.');
          return { nextIndex: index, resumeAt: rateLimitUntil };
        };
        const read = async (url: string): Promise<unknown> => {
          for (let attempt = 0; ; attempt++) {
            const resumeAt = Math.max(nextRequestAt, rateLimitUntil);
            const delay = resumeAt - now();
            if (delay > MAX_RETRY_WAIT_MS) throw new ScanRateLimited();
            if (delay > 0) {
              callbacks.onProgress({ current: wallet, index, phase: rateLimitUntil > now() ? 'rate-limited' : 'waiting', resumeAt });
              await wait(delay, signal);
            }
            if (signal.aborted) throw new Error('Scan cancelled.');
            callbacks.onProgress({ current: wallet, index, phase: 'checking' });
            let response;
            try {
              response = await requestPage(url, fetcher, signal, now);
            } finally {
              nextRequestAt = now() + CLAIM_FUND_REQUEST_GAP_MS;
            }
            if (signal.aborted) throw new Error('Scan cancelled.');
            if (response.retryMs === undefined) return response.body;
            rateLimitUntil = Math.min(8.64e15, now() + Math.max(response.retryMs, CLAIM_FUND_REQUEST_GAP_MS * 2 ** attempt));
            if (attempt === MAX_RATE_RETRIES || rateLimitUntil - now() > MAX_RETRY_WAIT_MS) throw new ScanRateLimited();
          }
        };
        const walletQuery = `wallet=${encodeURIComponent(wallet.address)}`;
        try {
          do {
            const query = `${walletQuery}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
            const page = readPage(await read(`${ENDPOINT}?${query}`), wallet.address);
            if (signal.aborted) return;
            pages += 1;
            for (const position of page.positions) positions.set(position.key, position);
            for (const warning of page.warnings) warnings.add(warning);
            for (const [name, status] of page.sources) {
              if (!sources.has(name) || sources.get(name) === 'paginated') sources.set(name, status);
            }
            if (page.partial && !page.nextCursor && !page.warnings.length && !page.sources.size) unaccountedPartial = true;
            checkedAt = page.checkedAt ?? checkedAt;
            discoveryAt = page.discoveryAt ?? discoveryAt;
            cursor = page.nextCursor;
            if (cursor) {
              if (seen.has(cursor)) throw new Error('Claim Fund repeated a continuation. Some results may be missing.');
              seen.add(cursor);
              publish('checking');
            }
          } while (cursor && !signal.aborted);
        } catch (reason) {
          if (signal.aborted) return;
          if (reason instanceof ScanRateLimited) return pause();
          sources.set('Claim opportunities', 'unavailable');
          errors.push(reason instanceof Error ? reason.message : 'Claim Fund could not check this wallet.');
        }
        if (signal.aborted) return;
        try {
          const recovery = readCandyMachines(await read(`${CANDY_MACHINE_ENDPOINT}&${walletQuery}`), wallet.address);
          if (signal.aborted) return;
          pages++;
          for (const [key, position] of recovery.positions) positions.set(key, position);
          if (recovery.incomplete) sources.set('Candy Machines', 'incomplete');
        } catch (reason) {
          if (signal.aborted) return;
          if (reason instanceof ScanRateLimited) return pause();
          sources.set('Candy Machines', 'unavailable');
        }
        publish(!pages ? 'failed' : warnings.size || sources.size || unaccountedPartial ? 'partial' : 'complete',
          errors.length ? errors.join(' ') : undefined);
      }
    } finally {
      active = false;
    }
  };
}

export const scanClaimFund = createClaimFundScanner();
