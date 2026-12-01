import type { NormalizedActivity } from '../chains/types.js';

type WalletImpact = { wallet: { name: string }; kind: NormalizedActivity['kind']; title: string; balanceChanges: string[] };
const MAX_BODY_LENGTH = 240;

/** Preserve whole balance lines (including valuations) within a compact push preview. */
export function transactionPushBody(wallets: WalletImpact[]) {
  const grouped = wallets.length > 1;
  const primary = wallets[0];
  if (!primary) return '';
  let body = grouped || primary.kind === 'balance' || primary.kind === 'transfer' ? '' : primary.title.slice(0, MAX_BODY_LENGTH - 2);
  for (const { wallet, balanceChanges, title } of wallets) {
    const balances = balanceChanges.filter(line => /^[+−-]\d/.test(line));
    if (!balances.length && grouped) balances.push(title);
    for (const [index, balance] of balances.entries()) {
      const separator = !body ? '' : index > 0 ? ', ' : grouped ? ' · ' : '\n';
      const label = index === 0 && grouped ? `${wallet.name}: ` : '';
      const part = separator + label + balance;
      if (body.length + part.length > MAX_BODY_LENGTH - 2) return body ? `${body} …` : title.slice(0, MAX_BODY_LENGTH);
      body += part;
    }
  }
  return body || primary.title.slice(0, MAX_BODY_LENGTH);
}
