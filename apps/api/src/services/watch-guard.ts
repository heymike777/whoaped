import { collections, type WalletDocument } from '../db.js';
import { mainnetRpc, mainnetRpcAvailable } from './mainnet-rpc.js';
import { validSolanaAddress } from './solana-address.js';

const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const HOUR = 3_600_000;
const MINUTE_LIMIT = 100;
type Block = NonNullable<WalletDocument['watchGuard']>;
type Verdict = Block | 'ok' | 'pending';
export const guardText = {
  mint: 'Token mints cannot be tracked. Add a wallet address instead.',
  program: 'Programs cannot be tracked. Add a wallet address instead.',
  invalid: 'Invalid Solana address.',
  busy: 'High activity. Tracking paused for this address. Automatic recheck in an hour.',
  pending: 'Address verification pending.',
} as const;

type Account = { owner: string; executable: boolean; data: [string, string]; space?: number };

// Only inspect the token layout under its owning program. The extended
// Token-2022 mint discriminator is after 165 bytes of padded base data.
export function classifyAccount(account: Account | null): Verdict {
  if (account === null) return 'ok'; // unfunded wallet
  if (!account?.owner || typeof account.executable !== 'boolean') return 'pending';
  if (account.executable) return 'program';
  if (account.owner !== TOKEN && account.owner !== TOKEN_2022) return 'ok';
  if (account.data?.[1] !== 'base64' || typeof account.data[0] !== 'string') return 'pending';
  const data = Buffer.from(account.data[0], 'base64');
  if (account.space != null && Math.min(166, account.space) !== data.length) return 'pending';
  if (data.length === 82) return 'mint';
  if (account.owner === TOKEN_2022 && data[165] === 1) return 'mint';
  return data.length >= 165 ? 'ok' : 'pending';
}

async function rpc(method: string, params: unknown[]) {
  const response = await mainnetRpc({
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error('RPC unavailable');
  const body = await response.json() as { result?: unknown; error?: unknown };
  if (body.error) throw new Error('RPC error');
  return body.result;
}

// Bounded rate sample only. No transaction bodies, history ingestion or backfill.
async function recentActivity(address: string): Promise<Verdict> {
  const rows = await rpc('getSignaturesForAddress', [address, { limit: MINUTE_LIMIT, commitment: 'confirmed' }]);
  if (!Array.isArray(rows)) return 'pending';
  for (const [limit, seconds] of [[20, 5], [MINUTE_LIMIT, 60]]) {
    if (rows.length < limit) continue;
    const time = rows[limit - 1]?.blockTime;
    if (!Number.isFinite(time)) return 'pending';
    if (time >= Math.floor(Date.now() / 1000) - seconds) return 'busy';
  }
  return 'ok';
}

// One account read for up to 100 Telegram rows. Larger activity checks
// run on the worker, never inside a Mongo transaction or webhook deadline.
export async function inspectAddresses(input: string[], checkActivity = input.length === 1) {
  const addresses = [...new Set(input)].filter(validSolanaAddress);
  const results = new Map<string, Verdict>(input.map(a => [a, validSolanaAddress(a) ? 'pending' : 'invalid']));
  if (!addresses.length || !mainnetRpcAvailable()) return results;
  try {
    const reply = await rpc('getMultipleAccounts', [addresses, {
      encoding: 'base64', commitment: 'confirmed', dataSlice: { offset: 0, length: 166 },
    }]) as { value?: (Account | null)[] };
    const accounts = reply?.value;
    if (!Array.isArray(accounts) || accounts.length !== addresses.length) return results;
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(4, addresses.length) }, async () => {
      while (cursor < addresses.length) {
        const index = cursor++, address = addresses[index];
        const verdict = classifyAccount(accounts[index]);
        if (verdict !== 'ok') results.set(address, verdict);
        else if (checkActivity) results.set(address, await recentActivity(address).catch(() => 'pending' as const));
      }
    }));
  } catch {
    console.warn('watch_guard_rpc_unavailable', { count: addresses.length });
  }
  return results;
}

export function newWatch(verdict: Verdict) {
  return verdict === 'ok' ? { status: 'active' as const, watchCheckedAt: new Date() } : { status: 'syncing' as const };
}

export async function inspectNewWatches(addresses: string[]) {
  const checks = await inspectAddresses(addresses);
  if (!addresses.length || !mainnetRpcAvailable()) return checks;
  // A second subscriber must not restart a quarantined address.
  const db = await collections();
  const cooling = await db.wallets.distinct('address', {
    chain: 'solana', address: { $in: addresses }, watchGuard: 'busy', watchRetryAt: { $gt: new Date() },
  });
  for (const address of cooling) checks.set(address, 'busy');
  return checks;
}

function blocked(reason: Block, now: Date) {
  return { status: 'error' as const, watchGuard: reason, syncError: guardText[reason],
    watchCheckedAt: now, ...(reason === 'busy' ? { watchRetryAt: new Date(+now + HOUR) } : {}) };
}

export async function quarantineHotAddresses(addresses: string[]) {
  const db = await collections();
  await db.wallets.updateMany({ chain: 'solana', address: { $in: addresses }, deletedAt: null, status: { $ne: 'error' } },
    { $set: blocked('busy', new Date()) });
}

// Count deliveries, including failed and otherwise filtered transactions.
// Keep counters across socket reconnects and account-level cooldowns.
export class AddressTraffic {
  private readonly arrivals = new Map<string, number[]>();
  private readonly blockedUntil = new Map<string, number>();

  blocked(address: string, now = Date.now()) {
    return (this.blockedUntil.get(address) ?? 0) > now;
  }

  prune(now = Date.now()) {
    for (const [key, times] of this.arrivals) if (times.at(-1)! <= now - HOUR) this.arrivals.delete(key);
    for (const [key, until] of this.blockedUntil) if (until <= now) this.blockedUntil.delete(key);
  }

  record(address: string, now: number) {
    if (this.blocked(address, now)) return false;
    const times = this.arrivals.get(address) ?? [];
    while (times.length && times[0] <= now - HOUR) times.shift();
    times.push(now);
    if (times.length >= 600 || times.at(-MINUTE_LIMIT)! > now - 60_000 || times.at(-20)! > now - 5000) {
      this.arrivals.delete(address);
      this.blockedUntil.set(address, now + HOUR);
      return true;
    }
    this.arrivals.set(address, times);
    return false;
  }
}

export async function screenWalletBatch(now = new Date()) {
  const db = await collections();
  const due = { chain: 'solana' as const, deletedAt: null,
    $and: [
      { $or: [{ status: { $ne: 'error' as const } }, { watchGuard: 'busy' as const }] },
      { $or: [{ watchRetryAt: { $lte: now } }, { watchRetryAt: { $exists: false },
        $or: [{ watchCheckedAt: { $exists: false } }, { watchCheckedAt: { $lte: new Date(+now - 6 * HOUR) } }] }] },
    ] };
  const rows = await db.wallets.find(due, { projection: { address: 1 } }).limit(20).toArray();
  if (!rows.length) return;
  const checks = await inspectAddresses(rows.map(w => w.address), true);
  const finished = new Date();
  for (const [address, verdict] of checks) {
    // Re-check the due condition so a live trip during an RPC cannot be undone.
    const filter = { ...due, address };
    if (verdict === 'pending') {
      await db.wallets.updateMany(filter, { $set: { watchRetryAt: new Date(+finished + 60_000) } });
    } else if (verdict === 'ok') {
      await db.wallets.updateMany(filter, { $set: { status: 'active', watchCheckedAt: finished },
        $unset: { watchGuard: '', syncError: '', watchRetryAt: '' } });
    } else {
      await db.wallets.updateMany(filter, { $set: blocked(verdict, finished) });
    }
  }
  console.info('watch_guard_checked', { count: checks.size,
    blocked: [...checks.values()].filter(v => v !== 'ok' && v !== 'pending').length,
    pending: [...checks.values()].filter(v => v === 'pending').length });
}
