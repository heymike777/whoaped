// Keep this module in sync with its counterpart in the other app: mobile and
// the worker are built independently. Amounts are comparable only by mint.
export const CLAIM_SOL_MINT = 'So11111111111111111111111111111111111111112';
export type ClaimAmount = { mint: string; symbol?: string; decimals: number; raw: string };
type Position = { assets: readonly ClaimAmount[]; rewardAssets: readonly ClaimAmount[]; kind?: 'candy-machine' };
type Balance = Omit<ClaimAmount, 'raw'> & { raw: bigint };

function units(balance: Balance, decimals: number) {
  return balance.raw * 10n ** BigInt(decimals - balance.decimals);
}

function add(balances: Map<string, Balance>, amount: Balance) {
  const prior = balances.get(amount.mint);
  if (!prior) {
    balances.set(amount.mint, { ...amount, symbol: amount.mint === CLAIM_SOL_MINT ? 'SOL' : amount.symbol });
    return;
  }
  const decimals = Math.max(prior.decimals, amount.decimals);
  balances.set(amount.mint, { ...prior, symbol: prior.symbol || amount.symbol, decimals,
    raw: units(prior, decimals) + units(amount, decimals) });
}

export function claimAmounts(positions: readonly Position[]) {
  const amounts = new Map<string, Balance>();
  let found = 0;
  let unknown = false;
  let candyMachineLamports = 0n;
  for (const { assets, rewardAssets, kind } of positions) {
    const payouts = [...assets, ...rewardAssets];
    if (!payouts.length) unknown = true;
    let positive = false;
    for (const asset of payouts) {
      const raw = BigInt(asset.raw);
      if (raw <= 0n) continue;
      positive = true;
      if (kind === 'candy-machine' && asset.mint === CLAIM_SOL_MINT && asset.decimals === 9) candyMachineLamports += raw;
      add(amounts, { ...asset, raw });
    }
    if (positive) found++;
  }
  return { amounts, found, unknown, candyMachineLamports };
}

export function candyMachineAmount(lamports: bigint) {
  return { mint: CLAIM_SOL_MINT, symbol: 'SOL', decimals: 9, raw: lamports.toString() };
}

export function claimSummary(wallets: readonly ReturnType<typeof claimAmounts>[]) {
  const amounts = new Map<string, Balance>();
  let positions = 0;
  let fundedWallets = 0;
  let candyMachineLamports = 0n;
  for (const wallet of wallets) {
    if (wallet.found) fundedWallets++;
    positions += wallet.found;
    candyMachineLamports += wallet.candyMachineLamports;
    for (const amount of wallet.amounts.values()) add(amounts, amount);
  }
  const totals = [...amounts.values()].sort((a, b) => a.mint === CLAIM_SOL_MINT ? -1 : b.mint === CLAIM_SOL_MINT ? 1
    : (a.symbol || a.mint).localeCompare(b.symbol || b.mint) || a.mint.localeCompare(b.mint));
  const symbolCounts = new Map<string, number>();
  for (const asset of totals) {
    const symbol = asset.symbol?.trim();
    if (symbol) symbolCounts.set(symbol.toUpperCase(), (symbolCounts.get(symbol.toUpperCase()) ?? 0) + 1);
  }
  return { positions, fundedWallets, candyMachineLamports, totals: totals.map(asset => {
    const short = shortMint(asset.mint);
    const symbol = asset.symbol?.trim();
    return { ...asset, raw: asset.raw.toString(), label: !symbol ? short
      : (symbolCounts.get(symbol.toUpperCase()) ?? 0) > 1 ? `${symbol} · ${short}` : symbol };
  }) };
}

export function claimAmountAt(wallet: ReturnType<typeof claimAmounts>, mint: string): ClaimAmount | undefined {
  const amount = wallet.amounts.get(mint);
  return amount && { ...amount, raw: amount.raw.toString() };
}

export function sortClaimWallets<T extends { balance: ReturnType<typeof claimAmounts> }>(
  wallets: readonly T[], mint?: string,
): readonly T[] {
  if (!mint) return wallets;
  return [...wallets].sort((a, b) => {
    const left = a.balance.amounts.get(mint);
    const right = b.balance.amounts.get(mint);
    if (!left || !right) return left ? -1 : right ? 1 : 0;
    const decimals = Math.max(left.decimals, right.decimals);
    const x = units(left, decimals), y = units(right, decimals);
    return x > y ? -1 : x < y ? 1 : 0;
  });
}

function shortMint(mint: string) {
  return mint.length > 12 ? `${mint.slice(0, 5)}…${mint.slice(-5)}` : mint;
}
