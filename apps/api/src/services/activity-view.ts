import type { TransactionDocument, WalletDocument } from '../db.js';
import { formatBalanceChangesUsd } from './transaction-balances.js';

export function activityView(transaction: TransactionDocument, wallet?: WalletDocument) {
  const { balanceChangeMints, ...metadata } = transaction.metadata;
  if (Array.isArray(balanceChangeMints) && Array.isArray(metadata.balanceChanges)) {
    metadata.balanceChanges = formatBalanceChangesUsd(metadata.balanceChanges, balanceChangeMints, transaction.balancePrices);
  }
  return {
    id: transaction._id,
    walletId: transaction.walletId,
    walletName: wallet?.name ?? 'Wallet',
    walletAddress: wallet?.address ?? '',
    chain: transaction.chain,
    kind: transaction.kind,
    title: transaction.title,
    detail: transaction.detail,
    source: transaction.source,
    valueUsd: transaction.valueUsd,
    signature: transaction.txHash,
    occurredAt: transaction.occurredAt,
    metadata,
  };
}
