import { describe, expect, it, vi } from 'vitest';
import { getBase58Decoder } from '@solana/kit';

import { solanaAdapter, type ParsedSolanaTransaction } from '../chains/solana.js';
import type { WalletDocument } from '../db.js';
import { formatTelegramActivity } from '../services/telegram-activity-format.js';
import { enrichActivityMetadata } from '../services/token-metadata.js';

const [buyer, seller, pool, referral, escrow, cosigner, unpaid, recipient, mint] =
  Array.from({ length: 9 }, (_, i) => getBase58Decoder().decode(new Uint8Array(32).fill(i + 1)));

function payment(to: string, lamports: number, innerInstructionIndex: number) {
  return {
    instructionIndex: 2, innerInstructionIndex, stackHeight: 2,
    programId: '11111111111111111111111111111111', instructionName: 'transfer',
    decoded: { args: { lamports: String(lamports) }, accounts: [
      { name: 'funding_account', pubkey: buyer }, { name: 'recipient_account', pubkey: to },
    ] },
  };
}

// Reduced, anonymized shape of the Helius payload for the sale.
const sale: ParsedSolanaTransaction = {
  signature: 'mmm-sale-fixture', slot: 100, blockTime: 1_700_000_000, feePayer: buyer,
  summary: { type: 'transfer', parsedData: null },
  instructions: [{
    instructionIndex: 2, innerInstructionIndex: null, stackHeight: 1,
    programId: 'mmm3XBJg5gk8XJxEKBvdgptZz6SgK4tXvn36sodowMc', programName: 'mmm',
    instructionName: 'sol_mip1_fulfill_sell',
    decoded: { args: { args: { max_payment_amount: '14395750' } }, accounts: [
      { name: 'payer', pubkey: buyer, isSigner: true }, { name: 'owner', pubkey: seller },
      { name: 'cosigner', pubkey: cosigner, isSigner: true }, { name: 'referral', pubkey: referral },
      { name: 'pool', pubkey: pool }, { name: 'buyside_sol_escrow_account', pubkey: escrow },
      { name: 'asset_mint', pubkey: mint }, { name: 'remainingAccount1', pubkey: unpaid },
      { name: 'remainingAccount2', pubkey: recipient },
    ] },
  }, payment(escrow, 12_853_348, 5), payment(seller, 642_667, 15),
  payment(referral, 257_066, 16), payment(recipient, 642_667, 17)],
  tokenTransfers: [{ fromUserAccount: pool, toUserAccount: buyer, mint, rawTokenAmount: 1, decimals: 0 }],
  nativeTransfers: [
    { fromUserAccount: buyer, toUserAccount: escrow, amount: 12_853_348 },
    { fromUserAccount: buyer, toUserAccount: seller, amount: 642_667 },
    { fromUserAccount: buyer, toUserAccount: referral, amount: 257_066 },
    { fromUserAccount: buyer, toUserAccount: recipient, amount: 642_667 },
  ],
};

describe('Magic Eden MMM pNFT fills', () => {
  it('classifies both trade sides without mistaking the max payment limit for sale price', () => {
    for (const [wallet, actor, verb] of [[buyer, 'buyer', 'Bought'], [seller, 'seller', 'Sold']]) {
      const [activity] = solanaAdapter.normalize(sale, wallet);
      expect(activity).toMatchObject({ kind: 'nft', title: `${verb} NFT`, source: 'Magic Eden',
        metadata: { nft: { mint, action: 'sale', actor } } });
      expect(activity.metadata.nft).not.toHaveProperty('priceSol');
    }
  });

  it('shows a royalty receipt as NFT activity, not a sale by the receiving wallet', () => {
    const activities = solanaAdapter.normalize(sale, recipient);
    expect(activities[0]).toMatchObject({ kind: 'nft', title: 'Received NFT royalties', source: 'Magic Eden',
      metadata: { nft: { mint, action: 'royalty', actor: 'royalty-recipient', royaltySol: 0.000642667 } } });
    const wallet: WalletDocument = { _id: 'wallet', userId: 'user', name: 'Royalty wallet', address: recipient,
      chain: 'solana', createdAt: new Date(0), deletedAt: null, status: 'active' };
    const text = formatTelegramActivity(wallet, sale, activities);
    expect(text).toContain('🖼 <b>NFT</b> · Magic Eden');
    expect(text).toContain('Received royalties for');
    expect(text).toContain('+0.000642667 SOL');
    expect(text).not.toContain('Sold');
  });

  it('keeps the royalty wording when the NFT name and image are loaded', async () => {
    vi.stubEnv('HELIUS_API_KEY', 'test-helius-key');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ result: [{
      id: mint, content: { metadata: { name: 'Example NFT #7' }, links: { image: 'https://example.com/nft.png' } },
    }] }) }));
    try {
      const [activity] = solanaAdapter.normalize(sale, recipient);
      expect(await enrichActivityMetadata(activity)).toMatchObject({
        title: 'Received royalties for Example NFT #7',
        metadata: { nft: { mint, action: 'royalty', imageUrl: 'https://example.com/nft.png' } },
      });
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it('does not treat a referral fee, a mention, or an unrelated transfer as royalties', () => {
    for (const address of [pool, escrow, referral, cosigner, unpaid]) {
      expect(solanaAdapter.normalize(sale, address)[0]?.kind).not.toBe('nft');
    }
    const unrelated = { ...sale, instructions: sale.instructions!.map(i => i.innerInstructionIndex === 17
      ? { ...i, instructionIndex: 3 } : i) };
    expect(solanaAdapter.normalize(unrelated, recipient)[0]?.kind).not.toBe('nft');
    const failed = { ...sale, status: 'error' as const };
    expect(solanaAdapter.normalize(failed, recipient)[0]?.kind).not.toBe('nft');
  });
});
