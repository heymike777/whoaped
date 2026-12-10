import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Collections } from '../db.js';
import { canonicalAccountId } from './accounts.js';
import { candyMachineAmount, claimAmountAt, claimAmounts, claimSummary, sortClaimWallets, type ClaimAmount } from './claim-amounts.js';
import { lookupClaimFund, type ClaimLookup } from './claim-fund-live.js';
import { validSolanaAddress } from './solana-address.js';
import { telegramCall, TelegramError } from './telegram-api.js';

export const CLAIM_FUND_BUTTON = { text: 'Check all wallets on claim.fund', callback_data: 'claims' };
const MAX_ACTIVE = 6;
const MAX_RECENT = 30;
const RESULT_TTL_MS = 15 * 60_000;
const MAX_RESULT_PAGE = 2_800;
const ASSETS_PER_PAGE = 6;
const COVERAGE = 'Claim Fund checks balances live. Discovery of new sources can lag its index, and some protocol pages or recovery options are only available on claim.fund.';
type Wallet = { address: string; name: string };
type Result = { wallet: Wallet; lookup: ClaimLookup };
const withBalance = (result: Result) => ({ ...result, balance: claimAmounts(result.lookup.positions) });
const emptyResult = ({ lookup, balance }: ReturnType<typeof withBalance>) =>
  lookup.status === 'complete' && !lookup.error && !lookup.warnings.length && !lookup.sources.length
  && balance.found === 0 && !balance.unknown;
type Job = {
  id: string; chatId: string; accountId: string; controller: AbortController;
  status: 'running' | 'stopped' | 'finished' | 'failed' | 'paused';
  total: number; results: Result[]; current?: Wallet; rateLimited?: boolean;
  pause?: { resumeAt: number; remaining: number };
  view?: number; assetsPage?: number; sortMint?: string; expiresAt?: number; messageId?: number; edit?: Promise<void>;
};
type Button = { text: string; callback_data: string };

function line(value: string | null | undefined, length = 120) {
  return value?.replace(/\s+/gu, ' ').trim().slice(0, length) ?? '';
}

function atomicAmount({ raw, decimals, mint, symbol }: ClaimAmount) {
  const digits = raw.replace(/^0+(?=\d)/, '').padStart(decimals + 1, '0');
  const whole = (decimals ? digits.slice(0, -decimals) : digits).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const fraction = decimals ? digits.slice(-decimals).replace(/0+$/, '') : '';
  return `${whole}${fraction ? `.${fraction}` : ''} ${line(symbol, 24) || `${mint.slice(0, 5)}…${mint.slice(-5)}`}`;
}

function time(value: string | undefined) {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC` : undefined;
}

export function claimResultPages(results: readonly Result[], sortMint?: string, ranked = results.map(withBalance)) {
  const pages: string[] = [];
  let text = '';
  for (const result of sortClaimWallets(ranked, sortMint)) {
    const { wallet, lookup, balance } = result;
    // Checks that returned no positions are represented by the empty/coverage
    // counters. Listing every unchecked source for each wallet buries the claims.
    if (emptyResult(result) || !lookup.positions.length) continue;
    const heading = `${line(wallet.name, 50) || 'Wallet'} · ${wallet.address.slice(0, 6)}…${wallet.address.slice(-6)}`;
    const status = lookup.status === 'failed' ? 'Could not check'
      : lookup.status === 'partial' ? 'Partial result · some sources weren’t fully checked'
        : balance.found ? 'Claims found' : 'Claim amount unavailable';
    const entries = [status];
    const sortedAmount = sortMint ? claimAmountAt(balance, sortMint) : undefined;
    if (sortedAmount) entries.push(`${lookup.status === 'complete' ? 'Unclaimed' : 'Found so far'}: ${atomicAmount(sortedAmount)}`);
    if (balance.candyMachineLamports > 0n) {
      entries.push(`Candy Machines · SOL to recover: ${atomicAmount(candyMachineAmount(balance.candyMachineLamports))}`);
    }
    if (lookup.error) entries.push(line(lookup.error));
    const checkedAt = time(lookup.checkedAt), discoveryAt = time(lookup.discoveryAt);
    if (checkedAt) entries.push(`Balances checked: ${checkedAt}`);
    if (discoveryAt) entries.push(`Discovery index: ${discoveryAt}`);
    for (const position of lookup.positions) {
      entries.push(`• ${line(position.protocol, 50)} · ${line(position.name || position.description || 'Claim opportunity')}`);
      for (const token of position.assets) entries.push(`  ${atomicAmount(token)}`);
      for (const token of position.rewardAssets) entries.push(`  Reward: ${atomicAmount(token)}`);
    }

    if (text && text.length + heading.length + entries[0].length + 4 > MAX_RESULT_PAGE) {
      pages.push(text);
      text = '';
    }
    text += `${text ? '\n\n' : ''}${heading}`;
    for (const entry of entries) {
      if (text.length + 1 + entry.length > MAX_RESULT_PAGE) {
        pages.push(text);
        text = `${heading} (continued)`;
      }
      text += `\n${entry}`;
    }
  }
  if (text) pages.push(text);
  return pages;
}

// A mint plus the scan ID may exceed Telegram's 64-byte callback limit.
const assetKey = (mint: string) => createHash('sha256').update(mint).digest('base64url').slice(0, 16);

function scanMessage(job: Job) {
  const ranked = job.results.map(withBalance);
  const summary = claimSummary(ranked.map(result => result.balance));
  const pickingAsset = job.assetsPage !== undefined && summary.totals.length > 0;
  const pages = pickingAsset ? [] : claimResultPages(job.results, job.sortMint, ranked);
  const view = Math.max(0, Math.min(job.view ?? (job.status === 'running' ? pages.length - 1 : 0), pages.length - 1));
  const empty = ranked.filter(emptyResult).length;
  const label = job.status === 'paused' ? 'Scan paused' : job.status === 'running' ? 'Checking wallets' : job.status === 'stopped' ? 'Scan stopped'
    : job.status === 'failed' ? 'Scan interrupted' : 'Scan finished';
  const gaps = job.results.filter(result => result.lookup.status !== 'complete').length;
  const sortedAsset = summary.totals.find(asset => asset.mint === job.sortMint);
  const keyboard: Button[][] = [];
  const lines = [
    `Claim Fund · ${label} (${job.pause ? job.total - job.pause.remaining : job.results.length}/${job.total})`,
    ...(job.status === 'running' && job.current ? [
      `${job.rateLimited ? 'Waiting for Claim Fund’s rate limit' : 'Checking'} · ${line(job.current.name, 50)}`,
    ] : []),
    ...(job.pause ? [`Claim Fund paused new checks. ${job.pause.remaining} ${job.pause.remaining === 1 ? 'wallet is' : 'wallets are'} still waiting.`,
      `Try /claims again after ${time(new Date(job.pause.resumeAt).toISOString())}.`] : []),
    ...(gaps ? [`Claim Fund couldn’t fully check ${gaps} ${gaps === 1 ? 'wallet' : 'wallets'}. `
      + 'These checks aren’t counted as empty.'] : []),
    ...(job.results.length && (summary.positions || !gaps) ? ['', `Total unclaimed found: ${summary.positions} ${summary.positions === 1 ? 'position' : 'positions'} across ${summary.fundedWallets} ${summary.fundedWallets === 1 ? 'wallet' : 'wallets'}${job.status === 'running' || gaps || job.pause ? ' so far' : ''}`] : []),
    ...(summary.candyMachineLamports > 0n ? [`Includes ${atomicAmount(candyMachineAmount(summary.candyMachineLamports))} recoverable from Candy Machines before fees.`] : []),
  ];
  if (pickingAsset) {
    const size = Math.ceil(summary.totals.length / ASSETS_PER_PAGE);
    const index = Math.min(job.assetsPage!, size - 1);
    const assets = summary.totals.slice(index * ASSETS_PER_PAGE, (index + 1) * ASSETS_PER_PAGE);
    lines.push('', `Token totals ${index + 1}/${size} · choose an asset to sort, highest first`);
    const picker: Button[] = [];
    for (const asset of assets) {
      lines.push(atomicAmount(asset));
      picker.push({ text: `${asset.mint === job.sortMint ? '✓ ' : ''}${line(asset.label, 42)}`,
        callback_data: `claims:${job.id}:sort:${assetKey(asset.mint)}` });
    }
    for (let i = 0; i < picker.length; i += 2) keyboard.push(picker.slice(i, i + 2));
    const nav: Button[] = [];
    if (index > 0) nav.push({ text: '← Tokens', callback_data: `claims:${job.id}:assets:${index - 1}` });
    if (index + 1 < size) nav.push({ text: 'More tokens →', callback_data: `claims:${job.id}:assets:${index + 1}` });
    if (nav.length) keyboard.push(nav);
    keyboard.push([
      { text: '← Results', callback_data: `claims:${job.id}:results` },
      ...(sortedAsset ? [{ text: 'Scan order', callback_data: `claims:${job.id}:sort:original` }] : []),
    ]);
  } else {
    for (const amount of summary.totals.slice(0, 2)) lines.push(atomicAmount(amount));
    if (summary.totals.length > 2) lines.push(`+${summary.totals.length - 2} more token totals`);
    if (sortedAsset) lines.push(`Sorted by ${line(sortedAsset.label, 42)} · highest first`);
    lines.push('', 'Only saved public Solana addresses are sent. No signing or transactions.', COVERAGE);
    if (pages.length) {
      lines.push('', `Results ${view + 1}/${pages.length}`, pages[view]);
    } else if (job.results.length) {
      lines.push('', gaps ? 'No unclaimed balances were returned by the available sources.'
        : job.status === 'running' ? 'No unclaimed balances found so far.' : 'No unclaimed balances found.');
    }
    if (empty) lines.push('', `And ${empty} empty ${empty === 1 ? 'wallet' : 'wallets'}.`);
    const nav: Button[] = [];
    if (view > 0) nav.push({ text: '← Previous', callback_data: `claims:${job.id}:page:${view - 1}` });
    if (view + 1 < pages.length) nav.push({ text: 'Next →', callback_data: `claims:${job.id}:page:${view + 1}` });
    if (nav.length) keyboard.push(nav);
    if (summary.totals.length) keyboard.push([{ text: 'Token totals & sort', callback_data: `claims:${job.id}:assets:0` }]);
  }
  if (job.status === 'running') keyboard.push([{ text: 'Stop scan', callback_data: `claims:${job.id}:stop` }]);
  return { text: lines.join('\n'), link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: keyboard } };
}

export function createTelegramClaimScans({ lookup = lookupClaimFund, call = telegramCall,
  resolveAccount = canonicalAccountId, now = Date.now, wait = sleep } = {}) {
  const jobs = new Map<string, Job>();
  const cleanup = () => {
    for (const [chat, job] of jobs) if (job.expiresAt !== undefined && job.expiresAt <= now()) jobs.delete(chat);
    const recent = [...jobs.entries()].filter(([, job]) => job.expiresAt !== undefined).sort((a, b) => a[1].expiresAt! - b[1].expiresAt!);
    for (const [chat] of recent.slice(0, Math.max(0, recent.length - MAX_RECENT))) jobs.delete(chat);
  };
  async function sameAccount(db: Collections, job: Job) {
    const chat = await db.telegramChats.findOne({ _id: job.chatId }, { projection: { userId: 1, disabledAt: 1 } });
    return !!chat && !chat.disabledAt && await resolveAccount(chat.userId ?? `telegram:${job.chatId}`, db) === job.accountId;
  }
  function edit(db: Collections, job: Job) {
    // Queue edits to the same Telegram message; always render the latest state.
    const pending = (job.edit ?? Promise.resolve()).then(async () => {
      if (!job.messageId || !await sameAccount(db, job)) return;
      const payload = scanMessage(job);
      try {
        await call('editMessageText', { chat_id: job.chatId, message_id: job.messageId, ...payload });
      } catch (error) {
        if (error instanceof TelegramError && error.code === 429 && error.retryAfter > 0 && error.retryAfter <= 30) {
          await wait(error.retryAfter * 1000);
          if (await sameAccount(db, job)) await call('editMessageText', { chat_id: job.chatId, message_id: job.messageId, ...scanMessage(job) });
        } else if (error instanceof TelegramError && error.code === 403) job.controller.abort();
      }
    }).catch(() => undefined);
    job.edit = pending;
    return pending;
  }
  async function run(db: Collections, job: Job, wallets: Wallet[]) {
    try {
      for (const [index, wallet] of wallets.entries()) {
        if (job.controller.signal.aborted) break;
        job.current = wallet;
        const result = await lookup(wallet.address, {
          signal: job.controller.signal,
          stillSaved: async () => {
            if (!await sameAccount(db, job)) { job.controller.abort(); return false; }
            return Boolean(await db.wallets.findOne({
              userId: job.accountId, chain: 'solana', address: wallet.address, deletedAt: null,
            }, { projection: { _id: 1 } }));
          },
          onRateLimit: () => { if (!job.rateLimited) { job.rateLimited = true; void edit(db, job); } },
        });
        if (job.controller.signal.aborted) break;
        if (result.resumeAt !== undefined) {
          job.pause = { resumeAt: result.resumeAt, remaining: wallets.length - index };
          if (result.status === 'partial') job.results.push({ wallet, lookup: result });
          break;
        }
        job.rateLimited = false;
        job.results.push({ wallet, lookup: result });
        job.current = wallets[job.results.length];
        if (job.current) await edit(db, job);
      }
      job.status = job.controller.signal.aborted ? 'stopped' : job.pause ? 'paused' : 'finished';
    } catch {
      job.status = 'failed';
    } finally {
      job.current = undefined;
      await edit(db, job);
      job.expiresAt = now() + RESULT_TTL_MS;
      cleanup();
    }
  }
  async function start(db: Collections, chatId: string, accountId: string, reply: (text: string) => Promise<void>) {
    cleanup();
    const existing = jobs.get(chatId);
    if (existing && existing.expiresAt === undefined) return reply('A Claim Fund scan is already running.');
    if ([...jobs.values()].filter(job => job.expiresAt === undefined).length >= MAX_ACTIVE) {
      return reply('Claim Fund scans are busy right now. Please try again shortly.');
    }
    const job: Job = { id: randomBytes(6).toString('hex'), chatId, accountId, controller: new AbortController(),
      status: 'running', total: 0, results: [] };
    jobs.set(chatId, job);
    try {
      const rows = await db.wallets.find({ userId: accountId, chain: 'solana', deletedAt: null },
        { projection: { _id: 0, name: 1, address: 1 } }).toArray();
      const seen = new Set<string>();
      const wallets = rows.flatMap(wallet => {
        if (!validSolanaAddress(wallet.address) || seen.has(wallet.address)) return [];
        seen.add(wallet.address);
        return [{ address: wallet.address, name: wallet.name }];
      });
      if (!wallets.length) {
        jobs.delete(chatId);
        return reply('No saved Solana wallets to check. Use /wallets to manage your list.');
      }
      job.total = wallets.length;
      job.current = wallets[0];
      const message = await call<{ message_id: number }>('sendMessage', { chat_id: chatId, ...scanMessage(job) });
      job.messageId = message.message_id;
      void run(db, job, wallets);
    } catch (error) {
      jobs.delete(chatId);
      throw error;
    }
  }
  function action(db: Collections, chatId: string, accountId: string, command: string) {
    cleanup();
    const job = jobs.get(chatId);
    const [, id, operation, page] = command.split(':');
    if (!job || job.id !== id || job.accountId !== accountId) return false;
    if (operation === 'stop' && job.status === 'running') {
      job.controller.abort();
      job.status = 'stopped';
    } else if (operation === 'page' && page && /^\d{1,5}$/.test(page)) {
      job.view = Number(page);
      job.assetsPage = undefined;
    } else if (operation === 'assets' && page && /^\d{1,5}$/.test(page)) {
      job.assetsPage = Number(page);
    } else if (operation === 'results') {
      job.assetsPage = undefined;
    } else if (operation === 'sort') {
      const selected = page === 'original' ? undefined : claimSummary(job.results.map(result => withBalance(result).balance))
        .totals.find(asset => assetKey(asset.mint) === page);
      if (!selected && page !== 'original') return false;
      job.sortMint = selected?.mint;
      job.assetsPage = undefined;
      job.view = selected ? 0 : undefined;
    } else return false;
    void edit(db, job);
    return true;
  }
  return { start, action };
}

export const telegramClaimScans = createTelegramClaimScans();
