import { describe, expect, it } from 'vitest';

import { isDustInboundTransfer, solanaAdapter, walletHasDirectActivity, type ParsedSolanaTransaction } from '../chains/solana.js';

const wallet = '7V4Qz8VvTtKrpWLDPKyPYxMcBoQvfHBkHjx1hq4hGQPe';
const sol = 'So11111111111111111111111111111111111111112';
const usdc = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const usdt = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

describe('wallet participation', () => {
  it('does not confuse a read-only Pump AMM account with the trader', () => {
    const creator = '9Xt9Zj9HoAh13MpoB6hmY9UZz37L4Jabtyn8zE7AAsL';
    const trader = '41g6ZszUMGqw5dDokJLDtGiyzpCoXYMR4BUscxaQeAtK';
    const payload = parsedTransaction({
      signature: '2wcGijtz5XZ8dVAJBtqD3d79FpGMxrUR5d9fPXuEjZcKcmBr7SvSdZtRgdkvrPwUZgwqrvNRP8QuQv2eoMprg3UQ',
      slot: 468_073_539,
      feePayer: trader,
      accountKeys: [trader, creator],
      summary: { type: 'swap', parsedData: { protocol: 'pump_fun_amm',
        input_mint: '8Uajau44UoTrk9tWYao8Ev8CWxq99w2h868BKav3bonk', output_mint: sol,
        in_amount: '255083648', actual_out_amount: '167903529' } },
      tokenTransfers: [{ fromUserAccount: trader, toUserAccount: 'pool',
        mint: '8Uajau44UoTrk9tWYao8Ev8CWxq99w2h868BKav3bonk', rawTokenAmount: 255_083_648, decimals: 6 }],
      instructions: [{ programName: 'pump_amm', instructionName: 'buy_exact_quote_in',
        rawAccounts: [trader, creator], decoded: { accounts: [
          { name: 'user', pubkey: trader, isSigner: true },
          { name: 'coin_creator', pubkey: creator, isSigner: false },
        ] } }],
    });
    expect(solanaAdapter.extractAddresses(payload)).toContain(creator);
    expect(walletHasDirectActivity(payload, creator)).toBe(false);
    expect(walletHasDirectActivity(payload, trader)).toBe(true);
  });

  it('keeps real balance movements and signed zero-balance actions', () => {
    expect(walletHasDirectActivity(parsedTransaction({ nativeBalanceChanges: { [wallet]: 522_145_000 } }), wallet)).toBe(true);
    expect(walletHasDirectActivity(parsedTransaction({ instructions: [{ instructionName: 'proposal_approve',
      decoded: { accounts: [{ name: 'member', pubkey: wallet, isSigner: true }] } }] }), wallet)).toBe(true);
  });
});

function parsedTransaction(overrides: Partial<ParsedSolanaTransaction>): ParsedSolanaTransaction {
  return {
    signature: 'signature',
    slot: 433_950_192,
    blockTime: 1_700_000_000,
    accountKeys: [wallet],
    nativeTransfers: [],
    tokenTransfers: [],
    accountData: [],
    instructions: [],
    ...overrides,
  };
}

describe('Meteora DBC', () => {
  const programId = 'dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN';
  const creator = 'FixtureWallet1';
  const feePayer = 'FixtureWallet2';
  const quoteVault = 'BGDJhuw6pefFeW6tAGVDLNEceM25L7SNWkQQJSn55Z9h';
  const baseMint = 'EmW1111111111111111111111111111111111111111';
  const baseVault = 'Gptm111111111111111111111111111111111111111';
  const claimAccounts = [
    { name: 'creator', pubkey: creator, isSigner: true },
    { name: 'quote_vault', pubkey: quoteVault }, { name: 'quote_mint', pubkey: sol },
    { name: 'base_vault', pubkey: baseVault }, { name: 'base_mint', pubkey: baseMint },
  ];

  it('recognizes a DBC pool launch by program ID without a helpful summary', () => {
    const transaction = parsedTransaction({ feePayer: wallet, summary: { type: 'create_token_account' },
      instructions: [{ programId, instructionName: 'initialize_virtual_pool_with_spl_token',
        decoded: { accounts: [{ name: 'creator', pubkey: wallet, isSigner: true },
          { name: 'base_mint', pubkey: baseMint }] } }],
    });
    expect(solanaAdapter.normalize(transaction, wallet)[0]).toMatchObject({ kind: 'launch',
      source: 'Meteora DBC', metadata: { launch: { platform: 'meteora-dbc', token: { mint: baseMint } } } });
  });

  it('identifies a DBC swap from a real-style swap2 payload', () => {
    const transaction = parsedTransaction({ feePayer: wallet,
      summary: { type: 'swap', parsedData: { protocol: 'meteora_dbc', input_mint: baseMint,
        output_mint: sol, in_amount: '601490862441', actual_out_amount: '174239619' } },
      instructions: [{ programId, instructionName: 'swap2' }],
      tokenTransfers: [
        { fromUserAccount: wallet, toUserAccount: 'DbcVault', mint: baseMint,
          rawTokenAmount: '601490862441', decimals: 6 },
        { fromUserAccount: 'DbcVault', toUserAccount: wallet, mint: sol,
          rawTokenAmount: '174239619', decimals: 9 },
      ] });
    expect(solanaAdapter.normalize(transaction, wallet)[0]).toMatchObject({ kind: 'swap',
      source: 'Meteora DBC', metadata: { swap: { dex: 'meteora-dbc',
        input: { mint: baseMint, amount: 601490.862441 },
        output: { mint: sol, amount: 0.174239619 } } } });
  });

  it.each(['transfer', 'create_token_account'])('recognizes a fee claim despite a %s summary and different fee payer', (summaryType) => {
    const transaction = parsedTransaction({ feePayer, summary: { type: summaryType },
      instructions: [{ programId, instructionName: 'claim_creator_trading_fee',
        decoded: { accounts: claimAccounts } }],
      tokenTransfers: [{ fromUserAccount: 'DbcVaultAuthority', toUserAccount: creator,
        fromTokenAccount: quoteVault, mint: sol, rawTokenAmount: '19724422', decimals: 9 }],
    });
    expect(solanaAdapter.normalize(transaction, creator)).toMatchObject([{ kind: 'claim',
      source: 'Meteora DBC', title: 'Claimed 0.019724422 SOL in creator fees',
      metadata: { claim: { protocol: 'meteora-dbc', type: 'creator_fee',
        assets: [{ mint: sol, symbol: 'SOL', amount: 0.019724422 }] } } }]);
    expect(solanaAdapter.normalize(transaction, feePayer)).toEqual([]);
  });

  it('counts only the actual DBC vault payout, not unrelated transfers or gross event amounts', () => {
    const transaction = parsedTransaction({ feePayer: creator, summary: { type: 'transfer' },
      instructions: [{ programId, instructionName: 'claim_creator_trading_fee2',
        decoded: { accounts: claimAccounts } },
      { programId, instructionName: 'EvtClaimCreatorTradingFee', decoded: { args: {
        pool: 'Pool', token_quote_amount: '999999999',
      } } }],
      tokenTransfers: [
        { toUserAccount: creator, fromTokenAccount: quoteVault, mint: sol,
          rawTokenAmount: '19724422', decimals: 9 },
        { toUserAccount: creator, fromTokenAccount: 'OtherVault', mint: sol,
          rawTokenAmount: '500000000', decimals: 9 },
      ] });
    expect(solanaAdapter.normalize(transaction, creator)[0]).toMatchObject({ kind: 'claim',
      metadata: { claim: { amountSol: 0.019724422 } } });
    expect(solanaAdapter.normalize({ ...transaction, tokenTransfers: transaction.tokenTransfers?.slice(1) }, creator)[0]?.kind)
      .not.toBe('claim');
    expect(solanaAdapter.normalize({ ...transaction, status: 'error' }, creator)[0]?.kind).not.toBe('claim');
  });
});

describe('Lifinity v2 swaps', () => {
  const programId = '2wT8Yq49kHgDzXuPxZSaeLaH1qbmGXtEyPy64bL7aD3c';
  const outputMint = 'hntyVP6YFm1Hg25TN9WGLqM12b8TQmcknKrdu1oxWux';

  it('recognizes a direct swap by program ID when Helius leaves the protocol blank', () => {
    const transaction = parsedTransaction({ feePayer: wallet,
      summary: { type: 'swap', parsedData: { input_mint: usdc, output_mint: sol,
        in_amount: '100257626', actual_out_amount: '747857059' } },
      instructions: [{ programId, instructionName: 'swap', decoded: { accounts: [
        { name: 'user_transfer_authority', pubkey: wallet, isSigner: true },
        { name: 'amm', pubkey: 'LifinityPool' },
      ], args: { amount_in: '100257626', minimum_amount_out: '0' } } }],
      tokenTransfers: [
        { fromUserAccount: wallet, toUserAccount: 'LifinityPool', mint: usdc,
          rawTokenAmount: '100257626', decimals: 6 },
        { fromUserAccount: 'LifinityPool', toUserAccount: wallet, mint: sol,
          rawTokenAmount: '747857059', decimals: 9 },
      ] });
    expect(solanaAdapter.normalize(transaction, wallet)[0]).toMatchObject({ kind: 'swap',
      source: 'Lifinity', metadata: { swap: { dex: 'lifinity',
        input: { mint: usdc, amount: 100.257626 }, output: { mint: sol, amount: 0.747857059 } } } });
  });

  it('labels unnamed SolFi and Lifinity route legs without mislabeling the Jupiter transaction', () => {
    const transaction = parsedTransaction({ feePayer: wallet,
      summary: { type: 'swap', parsedData: { protocol: 'jupiter', input_mint: usdt,
        output_mint: outputMint, in_amount: '100341391', actual_out_amount: '4949406863',
        inner_swaps: [
          { amm_program_id: 'SV2EYYJyRz2YhfXwXnhNAevDEui5Q6yrfyo13WtupPF', amm_program_name: null,
            input_mint: usdt, output_mint: usdc,
            input_amount: '100341391', output_amount: '100257626' },
          { amm_program_id: programId, amm_program_name: null, input_mint: usdc,
            output_mint: sol, input_amount: '100257626', output_amount: '747857059' },
          { amm_program_id: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc', amm_program_name: null,
            input_mint: sol, output_mint: outputMint,
            input_amount: '747857059', output_amount: '4949406863' },
        ] } },
      instructions: [{ programId, instructionName: 'swap' }],
      tokenTransfers: [
        { fromUserAccount: wallet, mint: usdt, rawTokenAmount: '100341391', decimals: 6 },
        { fromUserAccount: 'SolFiPool', toUserAccount: 'Router', mint: usdc,
          rawTokenAmount: '100257626', decimals: 6 },
        { toUserAccount: wallet, mint: outputMint, rawTokenAmount: '4949406863', decimals: 8 },
      ] });
    transaction.instructions?.unshift({ programId: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
      programName: 'Jupiter', instructionName: 'route', summary: transaction.summary });
    expect(solanaAdapter.normalize(transaction, wallet)[0]).toMatchObject({ kind: 'swap',
      source: 'Jupiter', metadata: { swap: { dex: 'jupiter', steps: [
        { dex: 'solfi', dexName: 'SolFi', input: { symbol: 'USDT', amount: 100.341391 },
          output: { symbol: 'USDC', amount: 100.257626 } },
        { dex: 'lifinity', dexName: 'Lifinity', input: { amount: 100.257626 }, output: { amount: 0.747857059 } },
        { dex: 'orca', dexName: 'Orca' },
      ] } } });
  });

  it('does not treat a non-swap pool interaction as a trade', () => {
    const transaction = parsedTransaction({ feePayer: wallet,
      instructions: [{ programId, instructionName: 'update_oracle' }] });
    expect(solanaAdapter.normalize(transaction, wallet).some((activity) => activity.kind === 'swap')).toBe(false);
  });
});

describe('Raydium LaunchLab', () => {
  const programId = 'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj';
  const tokenMint = 'GZoA2ELMvmYdNc6a8HJvktrL1yCXCA699YtP1GE2w5tG';

  it('labels a direct buy as LaunchLab rather than generic Raydium', () => {
    const transaction = parsedTransaction({ feePayer: wallet,
      summary: { type: 'swap', parsedData: { protocol: 'raydium_launchlab', input_mint: sol,
        output_mint: tokenMint, in_amount: '1000000000', actual_out_amount: '5516034272549' } },
      instructions: [{ programId, instructionName: 'buy_exact_in', decoded: { accounts: [
        { name: 'payer', pubkey: wallet, isSigner: true },
      ], args: { amount_in: '1000000000' } } }],
      tokenTransfers: [
        { fromUserAccount: wallet, mint: sol, rawTokenAmount: '1000000000', decimals: 9 },
        { toUserAccount: wallet, mint: tokenMint, rawTokenAmount: '5516034272549', decimals: 6 },
      ] });
    expect(solanaAdapter.normalize(transaction, wallet)[0]).toMatchObject({ kind: 'swap',
      source: 'Raydium LaunchLab', metadata: { swap: { dex: 'raydium-launchlab',
        input: { mint: sol, amount: 1 }, output: { mint: tokenMint, amount: 5516034.272549 } } } });
  });

  it('prefers an actual token launch over a buy in the same transaction', () => {
    const transaction = parsedTransaction({ feePayer: wallet,
      summary: { type: 'swap', parsedData: { protocol: 'raydium_launchlab', input_mint: sol,
        output_mint: tokenMint, in_amount: '1000000000', actual_out_amount: '5516034272549' } },
      instructions: [
        { programId, instructionName: 'initialize_with_token_2022', decoded: {
          accounts: [{ name: 'payer', pubkey: wallet, isSigner: true },
            { name: 'base_mint', pubkey: tokenMint }],
          args: { base_mint_param: { name: 'Launch Coin', symbol: 'LCH', decimals: 6 } },
        } },
        { programId, instructionName: 'buy_exact_in', decoded: { accounts: [
          { name: 'payer', pubkey: wallet, isSigner: true },
        ] } },
      ],
      tokenTransfers: [
        { fromUserAccount: wallet, mint: sol, rawTokenAmount: '1000000000', decimals: 9 },
        { toUserAccount: wallet, mint: tokenMint, rawTokenAmount: '5516034272549', decimals: 6 },
      ] });
    expect(solanaAdapter.normalize(transaction, wallet)[0]).toMatchObject({ kind: 'launch',
      title: 'Launched Launch Coin (LCH)', source: 'Raydium LaunchLab',
      metadata: { launch: { platform: 'raydium-launchlab', token: {
        mint: tokenMint, name: 'Launch Coin', symbol: 'LCH',
      } } } });
    expect(solanaAdapter.normalize(transaction, 'UnrelatedWallet').some((activity) => activity.kind === 'launch')).toBe(false);
    expect(walletHasDirectActivity(transaction, 'UnrelatedWallet')).toBe(false);
  });

  it('preserves DFlow as the router while naming the LaunchLab sell leg', () => {
    const transaction = parsedTransaction({ feePayer: wallet,
      summary: { type: 'swap', parsedData: { protocol: 'dflow', input_mint: tokenMint,
        output_mint: usdc, in_amount: '4290752789788', actual_out_amount: '12685049',
        inner_swaps: [
          { amm_program_id: programId, amm_program_name: 'raydium_launchpad',
            input_mint: tokenMint, output_mint: sol,
            input_amount: '4290752789788', output_amount: '175130803' },
          { amm_program_id: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo',
            amm_program_name: 'lb_clmm', input_mint: sol, output_mint: usdc,
            input_amount: '175130803', output_amount: '12685049' },
        ] } },
      instructions: [{ programId, instructionName: 'sell_exact_in' }],
      tokenTransfers: [
        { fromUserAccount: wallet, mint: tokenMint, rawTokenAmount: '4290752789788', decimals: 6 },
        { fromUserAccount: 'Pool', toUserAccount: 'Router', mint: sol, rawTokenAmount: '175130803', decimals: 9 },
        { toUserAccount: wallet, mint: usdc, rawTokenAmount: '12685049', decimals: 6 },
      ] });
    expect(solanaAdapter.normalize(transaction, wallet)[0]).toMatchObject({ kind: 'swap',
      source: 'DFlow', metadata: { swap: { dex: 'dflow', steps: [
        { dex: 'raydium-launchlab', dexName: 'Raydium LaunchLab' },
        { dex: 'meteora', dexName: 'Meteora' },
      ] } } });
  });
});

describe('Meteora DAMM v1', () => {
  const programId = 'Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB';
  const lpMint = 'PoolLpMint';
  const userLp = 'UserPoolLp';
  const accounts = [
    { name: 'pool', pubkey: 'Pool' }, { name: 'lp_mint', pubkey: lpMint },
    { name: 'user_pool_lp', pubkey: userLp }, { name: 'user', pubkey: wallet, isSigner: true },
    { name: 'owner', pubkey: wallet, isSigner: true },
    { name: 'user_a_token', pubkey: 'UserA' }, { name: 'a_token_vault', pubkey: 'VaultA' },
    { name: 'user_b_token', pubkey: 'UserB' }, { name: 'b_token_vault', pubkey: 'VaultB' },
  ];

  it('shows actual deposit amounts, not maximum inputs, LP mint or vault-share transfers', () => {
    const transaction = parsedTransaction({ feePayer: wallet, summary: { type: 'add_liquidity', parsedData: {
      protocol: 'meteora_pools', token_a_mint: sol, token_a_amount: '999999999',
    } }, instructions: [{ programId, instructionName: 'add_balance_liquidity', decoded: { accounts,
      args: { maximum_token_a_amount: '999999999' } } }], tokenTransfers: [
      { fromUserAccount: wallet, toUserAccount: 'Vault', fromTokenAccount: 'UserA', toTokenAccount: 'VaultA',
        mint: sol, rawTokenAmount: 27_543_556, decimals: 9 },
      { fromUserAccount: wallet, toUserAccount: 'Vault', fromTokenAccount: 'UserB', toTokenAccount: 'VaultB',
        mint: usdc, rawTokenAmount: 10_000_000, decimals: 6 },
      { fromUserAccount: null, toUserAccount: wallet, toTokenAccount: userLp,
        mint: lpMint, rawTokenAmount: 2_498_039_812, decimals: 9 },
      { fromUserAccount: null, toUserAccount: 'Vault', mint: 'VaultShare',
        rawTokenAmount: 2_498_039_812, decimals: 9 },
    ] });
    expect(solanaAdapter.normalize(transaction, wallet)[0]).toMatchObject({ kind: 'yield', source: 'Meteora DAMM v1',
      metadata: { yield: { action: 'deposit', protocol: 'meteora-damm-v1', assets: expect.arrayContaining([
        { mint: sol, symbol: 'SOL', amount: 0.027543556 },
        { mint: usdc, symbol: 'USDC', amount: 10 },
      ]) } } });
    expect((solanaAdapter.normalize(transaction, wallet)[0].metadata.tokenCandidates as Array<{ mint: string }>)
      .some(({ mint }) => mint === lpMint)).toBe(false);
  });

  it('shows only vault-to-user receipts on a withdrawal', () => {
    const transaction = parsedTransaction({ feePayer: wallet,
      instructions: [{ programId, instructionName: 'remove_balance_liquidity', decoded: { accounts } }],
      tokenTransfers: [
        { fromUserAccount: 'Vault', toUserAccount: wallet, fromTokenAccount: 'VaultA', toTokenAccount: 'UserA',
          mint: usdc, rawTokenAmount: 1_250_000, decimals: 6 },
        { fromUserAccount: 'Vault', toUserAccount: wallet, fromTokenAccount: 'VaultB', toTokenAccount: 'UserB',
          mint: sol, rawTokenAmount: 20_000_000, decimals: 9 },
        { fromUserAccount: wallet, toUserAccount: null, fromTokenAccount: userLp,
          mint: lpMint, rawTokenAmount: 450_000_000, decimals: 9 },
        { fromUserAccount: 'Swap', toUserAccount: wallet, toTokenAccount: 'OtherUserToken',
          mint: 'OtherToken', rawTokenAmount: 99_000_000, decimals: 6 },
      ] });
    expect(solanaAdapter.normalize(transaction, wallet)[0]).toMatchObject({ kind: 'yield',
      metadata: { yield: { action: 'withdraw', protocol: 'meteora-damm-v1', assets: expect.arrayContaining([
        { mint: usdc, symbol: 'USDC', amount: 1.25 }, { mint: sol, symbol: 'SOL', amount: 0.02 },
      ]) } } });
  });

  it('attributes a locked-LP fee claim to the named owner with a real payout', () => {
    const transaction = parsedTransaction({ feePayer: wallet, summary: { type: 'transfer' },
      instructions: [{ programId, instructionName: 'claim_fee', decoded: { accounts } }],
      tokenTransfers: [{ fromUserAccount: 'Vault', toUserAccount: wallet,
        fromTokenAccount: 'VaultB', toTokenAccount: 'UserB', mint: usdc, rawTokenAmount: 1_250_000, decimals: 6 }] });
    expect(solanaAdapter.normalize(transaction, wallet)[0]).toMatchObject({ kind: 'claim',
      title: 'Claimed LP fees · 1.25 USDC', source: 'Meteora DAMM v1',
      metadata: { claim: { type: 'lp_fee', protocol: 'meteora-damm-v1',
        assets: [{ mint: usdc, symbol: 'USDC', amount: 1.25 }] } } });
    const otherOwner = accounts.map((account) => account.name === 'owner' ? { ...account, pubkey: 'Other' } : account);
    expect(solanaAdapter.normalize({ ...transaction,
      instructions: [{ programId, instructionName: 'claim_fee', decoded: { accounts: otherOwner } }],
    }, wallet).some((item) => item.kind === 'claim')).toBe(false);
  });

  it('does not classify a swap or a read-only pool mention as liquidity', () => {
    const transaction = parsedTransaction({ feePayer: wallet, summary: { type: 'swap', parsedData: {
      protocol: 'meteora', input_mint: sol, output_mint: usdc,
      in_amount: '1000000000', actual_out_amount: '100000000',
    } }, instructions: [{ programId, instructionName: 'swap' }], tokenTransfers: [
      { fromUserAccount: wallet, toUserAccount: 'Vault', mint: sol, rawTokenAmount: 1_000_000_000, decimals: 9 },
      { fromUserAccount: 'Vault', toUserAccount: wallet, mint: usdc, rawTokenAmount: 100_000_000, decimals: 6 },
    ] });
    expect(solanaAdapter.normalize(transaction, wallet)[0].kind).toBe('swap');
    expect(solanaAdapter.normalize({ ...transaction, instructions: [{ programId,
      instructionName: 'add_balance_liquidity', decoded: { accounts: accounts.map((account) =>
        account.name === 'user' ? { ...account, pubkey: 'Other' } : account) } }],
    }, wallet).some((item) => item.kind === 'yield')).toBe(false);
  });
});

describe('Meteora DLMM', () => {
  const programId = 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo';
  const pair = 'DlmmPair';
  const position = 'DlmmPosition';
  const reserveX = 'ReserveX';
  const reserveY = 'ReserveY';
  const accounts = [
    { name: 'sender', pubkey: wallet, isSigner: true }, { name: 'lb_pair', pubkey: pair },
    { name: 'position', pubkey: position }, { name: 'reserve_x', pubkey: reserveX },
    { name: 'reserve_y', pubkey: reserveY }, { name: 'token_x_mint', pubkey: usdc },
    { name: 'token_y_mint', pubkey: sol },
  ];

  it('uses the AddLiquidity event instead of the requested amount or native rent delta', () => {
    const transaction = parsedTransaction({ feePayer: wallet, nativeBalanceChanges: { [wallet]: -1_500_000_000 },
      summary: { type: 'swap' }, instructions: [
        { programId, instructionName: 'add_liquidity_by_strategy2', decoded: { accounts } },
        { programId, instructionName: 'AddLiquidity', decoded: { args: {
          lb_pair: pair, position, from: wallet, amounts: ['10000000', '29367690'],
        } } },
      ], tokenTransfers: [
        { fromUserAccount: wallet, toUserAccount: pair, toTokenAccount: reserveX,
          mint: usdc, rawTokenAmount: 10_000_000, decimals: 6 },
        { fromUserAccount: wallet, toUserAccount: pair, toTokenAccount: reserveY,
          mint: sol, rawTokenAmount: 29_367_690, decimals: 9 },
      ] });
    expect(solanaAdapter.normalize(transaction, wallet)[0]).toMatchObject({ kind: 'yield', source: 'Meteora DLMM',
      metadata: { yield: { action: 'deposit', protocol: 'meteora-dlmm', assets: expect.arrayContaining([
        { mint: usdc, symbol: 'USDC', amount: 10 }, { mint: sol, symbol: 'SOL', amount: 0.02936769 },
      ]) } } });
  });

  it('keeps principal separate from a bundled LP fee claim and unrelated swap', () => {
    const transaction = parsedTransaction({ feePayer: wallet, summary: { type: 'swap' }, instructions: [
      { programId, instructionName: 'remove_liquidity_by_range2', decoded: { accounts } },
      { programId, instructionName: 'RemoveLiquidity', decoded: { args: {
        lb_pair: pair, position, from: wallet, amounts: ['2579289531', '0'],
      } } },
      { programId, instructionName: 'claim_fee2', decoded: { accounts } },
      { programId, instructionName: 'ClaimFee2', decoded: { args: {
        lb_pair: pair, position, owner: wallet, fee_x: '37509543', fee_y: '264384',
      } } },
    ], tokenTransfers: [
      { fromUserAccount: pair, toUserAccount: wallet, fromTokenAccount: reserveX,
        mint: usdc, rawTokenAmount: 2_579_289_531, decimals: 6 },
      { fromUserAccount: pair, toUserAccount: wallet, fromTokenAccount: reserveX,
        mint: usdc, rawTokenAmount: 37_509_543, decimals: 6 },
      { fromUserAccount: pair, toUserAccount: wallet, fromTokenAccount: reserveY,
        mint: sol, rawTokenAmount: 264_384, decimals: 9 },
      { fromUserAccount: 'swap', toUserAccount: wallet,
        mint: 'OtherMint', rawTokenAmount: 99_000_000, decimals: 6 },
    ] });
    expect(solanaAdapter.normalize(transaction, wallet)[0]).toMatchObject({ kind: 'yield', source: 'Meteora DLMM',
      metadata: { yield: { action: 'withdraw', claimedFees: true,
        assets: [{ mint: usdc, symbol: 'USDC', amount: 2579.289531 }] } } });
  });

  it('recognizes a fee-only claim once despite duplicate ClaimFee and ClaimFee2 events', () => {
    const transaction = parsedTransaction({ feePayer: wallet, summary: { type: 'transfer' }, instructions: [
      { programId, instructionName: 'claim_fee2', decoded: { accounts } },
      ...['ClaimFee', 'ClaimFee2'].map((instructionName) => ({ programId, instructionName,
        decoded: { args: { lb_pair: pair, position, owner: wallet, fee_x: '1250000', fee_y: '1000000' } } })),
    ], tokenTransfers: [
      { fromUserAccount: pair, toUserAccount: wallet, fromTokenAccount: reserveX,
        mint: usdc, rawTokenAmount: 1_250_000, decimals: 6 },
      { fromUserAccount: pair, toUserAccount: wallet, fromTokenAccount: reserveY,
        mint: sol, rawTokenAmount: 1_000_000, decimals: 9 },
    ] });
    expect(solanaAdapter.normalize(transaction, wallet)[0]).toMatchObject({ kind: 'claim', source: 'Meteora DLMM',
      metadata: { claim: { protocol: 'meteora-dlmm', assets: expect.arrayContaining([
        { mint: usdc, symbol: 'USDC', amount: 1.25 }, { mint: sol, symbol: 'SOL', amount: 0.001 },
      ]) } } });
  });

  it('does not attribute a different owner’s claim to the watched fee payer', () => {
    const otherAccounts = accounts.map((account) => account.name === 'sender'
      ? { ...account, pubkey: 'OtherOwner' } : account);
    const transaction = parsedTransaction({ feePayer: wallet, instructions: [
      { programId, instructionName: 'claim_fee2', decoded: { accounts: otherAccounts } },
    ] });
    expect(solanaAdapter.normalize(transaction, wallet).some((activity) => activity.kind === 'claim')).toBe(false);
  });
});

describe('Meteora DAMM v2', () => {
  const programId = 'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG';

  it('recognizes adding liquidity even if the transaction summary says swap', () => {
    const transaction = parsedTransaction({ feePayer: wallet,
      summary: { type: 'swap', parsedData: { protocol: 'meteora_damm_v2' } },
      instructions: [{ programId, instructionName: 'add_liquidity', decoded: { accounts: [
        { name: 'owner', pubkey: wallet, isSigner: true },
      ] } }, { programId, instructionName: 'swap2' }],
      accountData: [{ account: wallet, tokenBalanceChanges: [{ userAccount: wallet, mint: usdc,
        rawTokenAmount: { tokenAmount: '-10000000', decimals: 6 } }] }],
    });
    expect(solanaAdapter.normalize(transaction, wallet)[0]).toMatchObject({ kind: 'yield',
      source: 'Meteora DAMM v2', metadata: { yield: { action: 'deposit', positionType: 'liquidity',
        protocol: 'meteora-damm-v2', assets: [{ mint: usdc, amount: 10 }] } } });
  });

  it('recognizes LP fee claims and their received token amounts', () => {
    const transaction = parsedTransaction({ feePayer: wallet,
      instructions: [{ programId, instructionName: 'claim_position_fee', decoded: { accounts: [
        { name: 'owner', pubkey: wallet, isSigner: true },
      ] } }],
      accountData: [{ account: wallet, tokenBalanceChanges: [{ userAccount: wallet, mint: usdc,
        rawTokenAmount: { tokenAmount: '1250000', decimals: 6 } }] }],
    });
    expect(solanaAdapter.normalize(transaction, wallet)[0]).toMatchObject({ kind: 'claim',
      title: 'Claimed LP fees · 1.25 USDC', source: 'Meteora DAMM v2',
      metadata: { claim: { protocol: 'meteora-damm-v2', assets: [{ mint: usdc, amount: 1.25 }] } } });
  });

  it('aggregates two removed positions and fee claims instead of trusting the first-position summary', () => {
    const firstMint = 'FirstPoolToken11111111111111111111111111111';
    const secondMint = 'SecondPoolToken1111111111111111111111111111';
    const unrelatedMint = 'UnrelatedSwapToken111111111111111111111111';
    const nftMint = 'PositionNft1111111111111111111111111111111';
    const instruction = (name: string, position: string) => ({ programId, instructionName: name,
      decoded: { accounts: [
        { name: 'position_nft_owner', pubkey: wallet },
        { name: 'position', pubkey: position },
        { name: 'position_nft_mint', pubkey: nftMint },
        { name: 'token_a_mint', pubkey: position === 'first-position' ? firstMint : secondMint },
        { name: 'token_b_mint', pubkey: sol },
      ] } });
    const transaction = parsedTransaction({ feePayer: wallet,
      nativeBalanceChanges: { [wallet]: 40_000_000 },
      accountData: [{ account: wallet, nativeBalanceChange: 40_000_000 }],
      summary: { type: 'remove_liquidity', parsedData: { protocol: 'meteora_damm_v2',
        token_a_mint: firstMint, token_a_amount: '20000000' } },
      instructions: [instruction('claim_position_fee', 'first-position'),
        instruction('remove_all_liquidity', 'first-position'),
        instruction('claim_position_fee', 'second-position'),
        instruction('remove_all_liquidity', 'second-position')],
      tokenTransfers: [
        { fromUserAccount: 'pool', toUserAccount: wallet, mint: firstMint, rawTokenAmount: 21_000_000, decimals: 6 },
        { fromUserAccount: 'pool', toUserAccount: wallet, mint: secondMint, rawTokenAmount: 7_000_000, decimals: 6 },
        { fromUserAccount: 'pool', toUserAccount: wallet, mint: sol, rawTokenAmount: 20_000_000, decimals: 9 },
        { fromUserAccount: 'pool', toUserAccount: wallet, mint: nftMint, rawTokenAmount: 1, decimals: 0 },
        { fromUserAccount: 'swap', toUserAccount: wallet, mint: unrelatedMint, rawTokenAmount: 5_000_000, decimals: 6 },
      ],
    });
    expect(solanaAdapter.normalize(transaction, wallet)[0]).toMatchObject({ kind: 'yield',
      title: expect.stringContaining('2 positions · claimed LP fees'), source: 'Meteora DAMM v2',
      metadata: { yield: { action: 'withdraw', positionType: 'liquidity', positionCount: 2, claimedFees: true,
        assets: expect.arrayContaining([expect.objectContaining({ mint: firstMint, amount: 21 }),
          expect.objectContaining({ mint: secondMint, amount: 7 }),
          expect.objectContaining({ mint: sol, amount: 0.02 })]) } } });
    const activity = solanaAdapter.normalize(transaction, wallet)[0];
    expect((activity.metadata.yield as { assets: Array<{ mint: string }> }).assets.some((asset) => asset.mint === nftMint)).toBe(false);
    expect((activity.metadata.yield as { assets: Array<{ mint: string }> }).assets.some((asset) => asset.mint === unrelatedMint)).toBe(false);
  });

  it('still treats a DAMM v2 swap as a swap, not a liquidity action', () => {
    const transaction = parsedTransaction({ feePayer: wallet,
      summary: { type: 'swap', parsedData: { input_mint: sol, output_mint: usdc,
        in_amount: '1000000000', actual_out_amount: '100000000' } },
      instructions: [{ programId, instructionName: 'swap2' }],
      tokenTransfers: [{ fromUserAccount: wallet, toUserAccount: 'pool', mint: sol,
        rawTokenAmount: 1_000_000_000, decimals: 9 },
      { fromUserAccount: 'pool', toUserAccount: wallet, mint: usdc, rawTokenAmount: 100_000_000, decimals: 6 }],
    });
    expect(solanaAdapter.normalize(transaction, wallet)[0]).toMatchObject({ kind: 'swap',
      metadata: { swap: { dex: 'meteora' } } });
  });

  it('does not assign a delegate-only LP fee claim to the delegate wallet', () => {
    const transaction = parsedTransaction({ feePayer: wallet,
      instructions: [{ programId, instructionName: 'claim_position_fee', decoded: { accounts: [
        { name: 'signer', pubkey: wallet, isSigner: true },
        { name: 'position_nft_owner', pubkey: 'Owner111111111111111111111111111111111', isSigner: false },
      ] } }],
    });
    expect(solanaAdapter.normalize(transaction, wallet).some((activity) => activity.kind === 'claim')).toBe(false);
  });
});

describe('Orca Whirlpools liquidity', () => {
  const programId = 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc';
  const positionMint = 'PositionNft1111111111111111111111111111111';
  const pool = 'PoolToken111111111111111111111111111111111';
  const accounts = [
    { name: 'position_authority', pubkey: wallet, isSigner: true },
    { name: 'position', pubkey: 'Position11111111111111111111111111111111' },
    { name: 'token_mint_a', pubkey: usdc },
    { name: 'token_mint_b', pubkey: pool },
  ];

  it('recognizes a v2 deposit and excludes its position NFT and rent', () => {
    const transaction = parsedTransaction({
      signature: 'dex-fixture-1',
      feePayer: wallet, nativeBalanceChanges: { [wallet]: -10_000_000 },
      summary: { type: 'add_liquidity', parsedData: { protocol: 'orca_whirlpools',
        token_a_mint: usdc, token_a_amount: '0', token_b_mint: pool, token_b_amount: '22000000000000000' } },
      instructions: [{ programId, instructionName: 'open_position_with_token_extensions', decoded: { accounts: [
        { name: 'position_mint', pubkey: positionMint },
      ] } }, { programId, instructionName: 'increase_liquidity_v2', decoded: { accounts } }],
      tokenTransfers: [
        { toUserAccount: wallet, mint: positionMint, rawTokenAmount: 1, decimals: 0 },
        { fromUserAccount: wallet, toUserAccount: 'pool', mint: pool, rawTokenAmount: 22_000_000_000_000_000, decimals: 9 },
      ],
    });
    const activity = solanaAdapter.normalize(transaction, wallet)[0];
    expect(activity).toMatchObject({ kind: 'yield', source: 'Orca Whirlpools',
      metadata: { yield: { action: 'deposit', protocol: 'orca-whirlpools', positionType: 'liquidity',
        assets: [{ mint: pool, amount: 22_000_000 }] } } });
    expect(activity.title).not.toContain('SOL');
    expect(solanaAdapter.normalize(transaction, 'ReadOnly1111111111111111111111111111111')
      .some((candidate) => candidate.kind === 'yield')).toBe(false);
  });

  it('combines v2 withdrawal and LP fee collection, excluding unrelated transfers', () => {
    const transaction = parsedTransaction({ feePayer: wallet,
      summary: { type: 'swap' },
      instructions: [{ programId, instructionName: 'decrease_liquidity_v2', decoded: { accounts } },
        { programId, instructionName: 'collect_fees_v2', decoded: { accounts } }],
      tokenTransfers: [
        { fromUserAccount: 'pool', toUserAccount: wallet, mint: usdc, rawTokenAmount: 2_500_000, decimals: 6 },
        { fromUserAccount: 'pool', toUserAccount: wallet, mint: pool, rawTokenAmount: 10_000_000, decimals: 6 },
        { fromUserAccount: 'swap', toUserAccount: wallet, mint: 'Unrelated111111111111111111111111111111', rawTokenAmount: 50_000_000, decimals: 6 },
      ],
    });
    const activity = solanaAdapter.normalize(transaction, wallet)[0];
    expect(activity).toMatchObject({ kind: 'yield', source: 'Orca Whirlpools',
      title: expect.stringContaining('claimed LP fees'), metadata: { yield: { action: 'withdraw', claimedFees: true,
        assets: expect.arrayContaining([expect.objectContaining({ mint: usdc, amount: 2.5 }),
          expect.objectContaining({ mint: pool, amount: 10 })]) } } });
    expect((activity.metadata.yield as { assets: Array<{ mint: string }> }).assets).toHaveLength(2);
  });

  it('recognizes an LP fee claim without a liquidity change', () => {
    const transaction = parsedTransaction({ feePayer: wallet,
      instructions: [{ programId, instructionName: 'collect_fees_v2', decoded: { accounts } }],
      tokenTransfers: [{ fromUserAccount: 'pool', toUserAccount: wallet, mint: usdc,
        rawTokenAmount: 1_250_000, decimals: 6 }],
    });
    expect(solanaAdapter.normalize(transaction, wallet)[0]).toMatchObject({ kind: 'claim',
      title: 'Claimed LP fees · 1.25 USDC', metadata: { claim: { protocol: 'orca-whirlpools',
        assets: [{ mint: usdc, amount: 1.25 }] } } });
  });

  it('does not show a delegated position action without wallet-side token movement', () => {
    const transaction = parsedTransaction({ feePayer: wallet,
      summary: { type: 'add_liquidity', parsedData: { protocol: 'orca_whirlpools',
        token_a_mint: usdc, token_a_amount: '1000000' } },
      instructions: [{ programId, instructionName: 'increase_liquidity_v2', decoded: { accounts } }],
      tokenTransfers: [{ fromUserAccount: 'ActualOwner', toUserAccount: 'pool', mint: usdc,
        rawTokenAmount: 1_000_000, decimals: 6 }],
    });
    expect(solanaAdapter.normalize(transaction, wallet).some((candidate) => candidate.kind === 'yield')).toBe(false);
  });
});

describe('Raydium CLMM liquidity', () => {
  const programId = 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK';
  const bonk = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
  const pool = 'RaydiumPool11111111111111111111111111111';
  const accounts = (position: string, poolState = pool) => [
    { name: 'nft_owner', pubkey: wallet, isSigner: true },
    { name: 'personal_position', pubkey: position },
    { name: 'pool_state', pubkey: poolState },
    { name: 'vault_0_mint', pubkey: sol },
    { name: 'vault_1_mint', pubkey: bonk },
  ];

  it('uses pool transfers for a deposit, excluding wrapped-SOL rent and unrelated transfers', () => {
    const transaction = parsedTransaction({ feePayer: wallet,
      signature: 'dex-fixture-2',
      nativeBalanceChanges: { [wallet]: -42_831_012 },
      summary: { type: 'add_liquidity', parsedData: { protocol: 'raydium_clmm',
        token_a_mint: sol, token_a_amount: '42811012', token_b_mint: bonk, token_b_amount: '168310852799' } },
      instructions: [{ programId, instructionName: 'increase_liquidity_v2', decoded: { accounts: accounts('position') } }],
      tokenTransfers: [
        { fromUserAccount: wallet, toUserAccount: pool, mint: sol, rawTokenAmount: 42_811_012, decimals: 9 },
        { fromUserAccount: wallet, toUserAccount: pool, mint: bonk, rawTokenAmount: 168_310_852_799, decimals: 5 },
        { fromUserAccount: wallet, toUserAccount: 'unrelated', mint: usdc, rawTokenAmount: 10_000_000, decimals: 6 },
      ],
    });
    const activity = solanaAdapter.normalize(transaction, wallet)[0];
    expect(activity).toMatchObject({ kind: 'yield', source: 'Raydium CLMM',
      metadata: { yield: { action: 'deposit', protocol: 'raydium-clmm', positionType: 'liquidity',
        assets: expect.arrayContaining([expect.objectContaining({ mint: sol, amount: 0.042811012 }),
          expect.objectContaining({ mint: bonk, amount: 1_683_108.52799 })]) } } });
    expect((activity.metadata.yield as { assets: unknown[] }).assets).toHaveLength(2);
  });

  it('recognizes a real-style withdrawal and ignores the closed position NFT', () => {
    const transaction = parsedTransaction({ feePayer: wallet,
      signature: 'dex-fixture-3',
      summary: { type: 'remove_liquidity', parsedData: { protocol: 'raydium_clmm' } },
      instructions: [{ programId, instructionName: 'decrease_liquidity_v2',
        decoded: { args: { liquidity: '3899770804683' }, accounts: accounts('position') } },
      { programId, instructionName: 'close_position', decoded: { accounts: [
        { name: 'nft_owner', pubkey: wallet }, { name: 'position_nft_mint', pubkey: 'position-nft' },
      ] } }],
      tokenTransfers: [
        { fromUserAccount: pool, toUserAccount: wallet, mint: bonk, rawTokenAmount: 6_829_351_142_238, decimals: 5 },
        { fromUserAccount: wallet, mint: 'position-nft', rawTokenAmount: 1, decimals: 0 },
      ],
    });
    expect(solanaAdapter.normalize(transaction, wallet)[0]).toMatchObject({ kind: 'yield',
      source: 'Raydium CLMM', metadata: { yield: { action: 'withdraw',
        assets: [expect.objectContaining({ mint: bonk, amount: 68_293_511.42238 })] } } });
  });

  it('classifies zero-liquidity decreases across two positions as one fees/rewards claim', () => {
    const otherPool = 'OtherRaydiumPool1111111111111111111111111';
    const transaction = parsedTransaction({ feePayer: wallet,
      signature: 'dex-fixture-4',
      summary: { type: 'remove_liquidity', parsedData: { protocol: 'raydium_clmm' } },
      instructions: [{ programId, instructionName: 'decrease_liquidity_v2',
        decoded: { args: { liquidity: '0' }, accounts: accounts('first-position') } },
      { programId, instructionName: 'decrease_liquidity_v2',
        decoded: { args: { liquidity: '0' }, accounts: accounts('second-position', otherPool) } }],
      tokenTransfers: [
        { fromUserAccount: pool, toUserAccount: wallet, mint: sol, rawTokenAmount: 5_607_655, decimals: 9 },
        { fromUserAccount: pool, toUserAccount: wallet, mint: bonk, rawTokenAmount: 10_727_358_415, decimals: 5 },
        { fromUserAccount: otherPool, toUserAccount: wallet, mint: sol, rawTokenAmount: 6_418_118, decimals: 9 },
        { fromUserAccount: otherPool, toUserAccount: wallet, mint: usdc, rawTokenAmount: 894_420, decimals: 6 },
        { fromUserAccount: 'unrelated', toUserAccount: wallet, mint: usdc, rawTokenAmount: 100_000_000, decimals: 6 },
      ],
    });
    const activity = solanaAdapter.normalize(transaction, wallet)[0];
    expect(activity).toMatchObject({ kind: 'claim', source: 'Raydium CLMM',
      title: expect.stringContaining('2 positions'), metadata: { claim: { type: 'fee_reward',
        protocol: 'raydium-clmm', positionCount: 2, assets: expect.arrayContaining([
          expect.objectContaining({ mint: sol, amount: 0.012025773 }),
          expect.objectContaining({ mint: bonk, amount: 107_273.58415 }),
          expect.objectContaining({ mint: usdc, amount: 0.89442 }),
        ]) } } });
    expect((activity.metadata.claim as { assets: unknown[] }).assets).toHaveLength(3);
  });

  it('does not attribute another LP owner\'s position to a watched pool account', () => {
    const transaction = parsedTransaction({ feePayer: 'AnotherWallet', accountKeys: [wallet],
      instructions: [{ programId, instructionName: 'decrease_liquidity_v2', decoded: { accounts: [
        { name: 'nft_owner', pubkey: 'AnotherWallet', isSigner: true },
        { name: 'pool_state', pubkey: wallet },
      ] } }],
    });
    expect(solanaAdapter.normalize(transaction, wallet).some((activity) => activity.kind === 'yield' || activity.kind === 'claim')).toBe(false);
  });
});

describe('Raydium CPMM liquidity', () => {
  const programId = 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C';
  const authority = 'GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL';
  const pool = 'Dw4uLKPb3tvRfuUYNvaiNMZyCk85c4zLffaieVXUDUxF';
  const token = '4fFS8haXMKTWfcSWjve5dxN1TX5bM1qTaxbKREhhxLa3';
  const lpMint = 'CwMA1e8KN1UYKhaoZ3GyYyejUzLmU88rXDszwCVrR7pi';
  const realOwner = 'FixtureWallet3';
  const accounts = (owner = wallet) => [
    { name: 'owner', pubkey: owner, isSigner: true },
    { name: 'authority', pubkey: authority },
    { name: 'pool_state', pubkey: pool },
    { name: 'token_0_vault', pubkey: '4gc8LotGoQuCEYuCeNWvdhRCVmA88BQm3BptfP78pDSi' },
    { name: 'token_1_vault', pubkey: 'AoFuGQ1gxQYmKkiWxpMMzGB5o33iYaBiFbmqWk4Rdjsa' },
    { name: 'vault_0_mint', pubkey: sol },
    { name: 'vault_1_mint', pubkey: token },
    { name: 'lp_mint', pubkey: lpMint },
  ];

  it('parses a real CPMM withdrawal from underlying receipts, not the LP burn or SOL account delta', () => {
    const transaction = parsedTransaction({
      signature: 'dex-fixture-5',
      feePayer: realOwner, accountKeys: [realOwner], nativeBalanceChanges: { [realOwner]: 40_000_000 },
      summary: { type: 'remove_liquidity', parsedData: { protocol: 'raydium_cpmm' } },
      instructions: [{ programId, instructionName: 'withdraw', decoded: {
        args: { lp_token_amount: '513674183' }, accounts: accounts(realOwner) } }],
      tokenTransfers: [
        { fromUserAccount: realOwner, mint: lpMint, rawTokenAmount: 513_674_183, decimals: 9 },
        { fromUserAccount: authority, fromTokenAccount: '4gc8LotGoQuCEYuCeNWvdhRCVmA88BQm3BptfP78pDSi', toUserAccount: realOwner,
          mint: sol, rawTokenAmount: 32_444_459, decimals: 9 },
        { fromUserAccount: authority, fromTokenAccount: 'AoFuGQ1gxQYmKkiWxpMMzGB5o33iYaBiFbmqWk4Rdjsa', toUserAccount: realOwner,
          mint: token, rawTokenAmount: 8_676_643_397, decimals: 4 },
        { fromUserAccount: 'Unrelated', toUserAccount: realOwner, mint: sol,
          rawTokenAmount: 50_000_000, decimals: 9 },
        { fromUserAccount: authority, fromTokenAccount: 'another-pool-vault', toUserAccount: realOwner,
          mint: sol, rawTokenAmount: 80_000_000, decimals: 9 },
      ],
    });
    const activity = solanaAdapter.normalize(transaction, realOwner)[0];
    expect(activity).toMatchObject({ kind: 'yield', source: 'Raydium CPMM',
      metadata: { yield: { action: 'withdraw', protocol: 'raydium-cpmm', positionType: 'liquidity',
        assets: expect.arrayContaining([
          expect.objectContaining({ mint: sol, amount: 0.032444459 }),
          expect.objectContaining({ mint: token, amount: 867_664.3397 }),
        ]) } } });
    expect((activity.metadata.yield as { assets: unknown[] }).assets).toHaveLength(2);
    expect((activity.metadata.tokenCandidates as Array<{ mint: string }>).some((token) => token.mint === lpMint)).toBe(false);
  });

  it('parses deposits and ignores minted LP tokens and unrelated wallet transfers', () => {
    const transaction = parsedTransaction({ feePayer: wallet,
      summary: { type: 'swap', parsedData: { protocol: 'raydium_cpmm' } },
      instructions: [{ programId, instructionName: 'deposit', decoded: { accounts: accounts() } }],
      tokenTransfers: [
        { fromUserAccount: wallet, toUserAccount: authority, toTokenAccount: '4gc8LotGoQuCEYuCeNWvdhRCVmA88BQm3BptfP78pDSi',
          mint: sol, rawTokenAmount: 100_000_000, decimals: 9 },
        { fromUserAccount: wallet, toUserAccount: authority, toTokenAccount: 'AoFuGQ1gxQYmKkiWxpMMzGB5o33iYaBiFbmqWk4Rdjsa',
          mint: token, rawTokenAmount: 2_500_000, decimals: 4 },
        { toUserAccount: wallet, mint: lpMint, rawTokenAmount: 10_000_000, decimals: 9 },
        { fromUserAccount: wallet, toUserAccount: 'Other', mint: sol,
          rawTokenAmount: 500_000_000, decimals: 9 },
      ],
    });
    const activity = solanaAdapter.normalize(transaction, wallet)[0];
    expect(activity).toMatchObject({ kind: 'yield', source: 'Raydium CPMM',
      metadata: { yield: { action: 'deposit', assets: expect.arrayContaining([
        expect.objectContaining({ mint: sol, amount: 0.1 }),
        expect.objectContaining({ mint: token, amount: 250 }),
      ]) } } });
    expect((activity.metadata.yield as { assets: unknown[] }).assets).toHaveLength(2);
  });

  it('does not label pool initialization or a different owner\'s LP action as our deposit', () => {
    const initialization = parsedTransaction({ feePayer: wallet,
      instructions: [{ programId, instructionName: 'initialize', decoded: { accounts: accounts() } }],
      tokenTransfers: [{ fromUserAccount: wallet, toUserAccount: authority,
        mint: sol, rawTokenAmount: 100_000_000, decimals: 9 }],
    });
    expect(solanaAdapter.normalize(initialization, wallet).some((activity) => activity.kind === 'yield')).toBe(false);

    const otherOwner = parsedTransaction({ feePayer: 'OtherWallet', accountKeys: [wallet],
      instructions: [{ programId, instructionName: 'withdraw', decoded: { accounts: accounts('OtherWallet') } }],
      tokenTransfers: [{ fromUserAccount: authority, toUserAccount: 'OtherWallet',
        mint: sol, rawTokenAmount: 100_000_000, decimals: 9 }],
    });
    expect(solanaAdapter.normalize(otherOwner, wallet).some((activity) => activity.kind === 'yield')).toBe(false);
  });
});

describe('Raydium AMM v4 liquidity', () => {
  const programId = '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8';
  const owner = 'FixtureWallet4';
  const pool = '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2';
  const authority = '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1';
  const lpMint = '8HoQnePLqPj4M7PUDzfw8e3Ymdwgc7NLGnaTUapubyvu';
  const solVault = 'DQyrAcCrDXQ7NeoqGgDCZwBvWDcYmFCjSb9JtteuvPpz';
  const usdcVault = 'HLmqeL62xR1QoZ1HKKbXRrdN1p3phKpxRMb2VVopvBBz';
  const accounts = (action: 'deposit' | 'withdraw', signer = owner) => {
    const result = Array<string>(action === 'deposit' ? 14 : 22).fill('unrelated-account');
    result[0] = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
    result[1] = pool;
    result[2] = authority;
    result[5] = lpMint;
    result[6] = solVault;
    result[7] = usdcVault;
    result[action === 'deposit' ? 12 : 18] = signer;
    return result;
  };

  it('decodes a real deposit that Helius summarized as a transfer', () => {
    const transaction = parsedTransaction({
      signature: 'dex-fixture-6',
      feePayer: owner, accountKeys: [owner], summary: { type: 'transfer' },
      instructions: [{ programId, instructionName: null, rawData: 'tjZqvYTxhjrkuTFKAY5V6GVp3i4DWKgd16GXYxKPuHHZ',
        rawAccounts: accounts('deposit') }],
      tokenTransfers: [
        { fromUserAccount: owner, toUserAccount: authority, toTokenAccount: solVault,
          mint: sol, rawTokenAmount: 1_100_000_000, decimals: 9 },
        { fromUserAccount: owner, toUserAccount: authority, toTokenAccount: usdcVault,
          mint: usdc, rawTokenAmount: 81_000_493, decimals: 6 },
        { fromUserAccount: null, toUserAccount: owner, mint: lpMint,
          rawTokenAmount: 773_720_093, decimals: 9 },
        { fromUserAccount: owner, toUserAccount: 'unrelated', mint: usdc,
          rawTokenAmount: 50_000_000, decimals: 6 },
      ],
    });
    const activity = solanaAdapter.normalize(transaction, owner)[0];
    expect(activity).toMatchObject({ kind: 'yield', source: 'Raydium AMM v4',
      metadata: { yield: { action: 'deposit', protocol: 'raydium-amm-v4', positionType: 'liquidity',
        assets: expect.arrayContaining([
          expect.objectContaining({ mint: sol, amount: 1.1 }),
          expect.objectContaining({ mint: usdc, amount: 81.000493 }),
        ]) } } });
    expect((activity.metadata.yield as { assets: unknown[] }).assets).toHaveLength(2);
    expect((activity.metadata.tokenCandidates as Array<{ mint: string }>).some((token) => token.mint === lpMint)).toBe(false);
  });

  it('decodes a real withdrawal, excluding the LP burn and unrelated vault transfers', () => {
    const transaction = parsedTransaction({
      signature: 'dex-fixture-7',
      feePayer: owner, accountKeys: [owner], summary: { type: 'transfer' },
      instructions: [{ programId, instructionName: null, rawData: '2utzUYrZYrZ9PcXVwcq9LhumWmxo1PYPS7',
        rawAccounts: accounts('withdraw') }],
      tokenTransfers: [
        { fromUserAccount: authority, fromTokenAccount: solVault, toUserAccount: owner,
          mint: sol, rawTokenAmount: 980_726_489, decimals: 9 },
        { fromUserAccount: authority, fromTokenAccount: usdcVault, toUserAccount: owner,
          mint: usdc, rawTokenAmount: 71_904_879, decimals: 6 },
        { fromUserAccount: owner, toUserAccount: null, mint: lpMint,
          rawTokenAmount: 688_354_240, decimals: 9 },
        { fromUserAccount: authority, fromTokenAccount: 'other-vault', toUserAccount: owner,
          mint: usdc, rawTokenAmount: 100_000_000, decimals: 6 },
      ],
    });
    const activity = solanaAdapter.normalize(transaction, owner)[0];
    expect(activity).toMatchObject({ kind: 'yield', source: 'Raydium AMM v4',
      metadata: { yield: { action: 'withdraw', assets: expect.arrayContaining([
        expect.objectContaining({ mint: sol, amount: 0.980726489 }),
        expect.objectContaining({ mint: usdc, amount: 71.904879 }),
      ]) } } });
    expect((activity.metadata.yield as { assets: unknown[] }).assets).toHaveLength(2);
  });

  it('requires an LP mint or burn and never treats a swap or read-only account as liquidity', () => {
    const transfer = { fromUserAccount: owner, toUserAccount: authority, toTokenAccount: solVault,
      mint: sol, rawTokenAmount: 1_000_000_000, decimals: 9 };
    const noLp = parsedTransaction({ feePayer: owner, accountKeys: [owner],
      instructions: [{ programId, rawData: 'tjZqvYTxhjrkuTFKAY5V6GVp3i4DWKgd16GXYxKPuHHZ',
        rawAccounts: accounts('deposit') }], tokenTransfers: [transfer] });
    expect(solanaAdapter.normalize(noLp, owner).some((activity) => activity.kind === 'yield')).toBe(false);
    const swap = parsedTransaction({ ...noLp,
      instructions: [{ programId, rawData: '1', rawAccounts: accounts('deposit') }],
      tokenTransfers: [transfer, { fromUserAccount: null, toUserAccount: owner, mint: lpMint,
        rawTokenAmount: 1_000_000, decimals: 9 }] });
    expect(solanaAdapter.normalize(swap, owner).some((activity) => activity.kind === 'yield')).toBe(false);
    expect(solanaAdapter.normalize({ ...swap, accountKeys: [wallet] }, wallet)
      .some((activity) => activity.kind === 'yield')).toBe(false);
  });
});

describe('PumpSwap liquidity', () => {
  const programId = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
  const owner = 'FixtureWallet5';
  const pool = '4wPzDmvJyxbRPQ4GxquFryC41QYwXSGaXg6h2zWLrYgw';
  const token = 'Fa619SVdsDiF1jNS38dEdqvX7TbxbLrxBoy2QSZKVCAf';
  const lpMint = 'EuL9uA4yfPgqyN7dKhzHz27fmm3Aa4XTjhJ3nvRL7JvH';
  const baseVault = 'EUhCYJwgne5tR5ZsZ4bMBsoFSqZrmKad52n1MjKPBeez';
  const quoteVault = 'ASvVKK3SJsKvZ7dLJjvMBmRSMM8CDYoth5NuwhUPMkDF';
  const accounts = (user = owner) => [
    { name: 'pool', pubkey: pool }, { name: 'user', pubkey: user, isSigner: true },
    { name: 'base_mint', pubkey: sol }, { name: 'quote_mint', pubkey: token },
    { name: 'lp_mint', pubkey: lpMint },
    { name: 'pool_base_token_account', pubkey: baseVault },
    { name: 'pool_quote_token_account', pubkey: quoteVault },
  ];

  it('parses a real withdrawal using only its two pool-vault receipts', () => {
    const transaction = parsedTransaction({
      signature: 'dex-fixture-8',
      feePayer: owner, accountKeys: [owner],
      summary: { type: 'remove_liquidity', parsedData: { protocol: 'pump_fun_amm',
        token_a_mint: sol, token_a_amount: '105205027604', token_b_mint: token,
        token_b_amount: '160438215760090', lp_mint: lpMint } },
      instructions: [{ programId, instructionName: 'withdraw', decoded: { accounts: accounts(),
        args: { lp_token_amount_in: '4107295603323' } } }],
      nativeTransfers: [{ fromUserAccount: 'closed-wsol-account', toUserAccount: owner,
        amount: 105_206_517_043 }],
      tokenTransfers: [
        { fromUserAccount: pool, fromTokenAccount: baseVault, toUserAccount: owner,
          mint: sol, rawTokenAmount: 105_205_027_604, decimals: 9 },
        { fromUserAccount: pool, fromTokenAccount: quoteVault, toUserAccount: owner,
          mint: token, rawTokenAmount: 160_438_215_760_090, decimals: 6 },
        { fromUserAccount: owner, toUserAccount: null, mint: lpMint,
          rawTokenAmount: 4_107_295_603_323, decimals: 9 },
        { fromUserAccount: pool, fromTokenAccount: 'unrelated-vault', toUserAccount: owner,
          mint: token, rawTokenAmount: 50_000_000, decimals: 6 },
      ],
    });
    const activity = solanaAdapter.normalize(transaction, owner)[0];
    expect(activity).toMatchObject({ kind: 'yield', source: 'PumpSwap',
      metadata: { yield: { action: 'withdraw', protocol: 'pumpswap', positionType: 'liquidity',
        assets: expect.arrayContaining([
          expect.objectContaining({ mint: sol, amount: 105.205027604 }),
          expect.objectContaining({ mint: token, amount: 160_438_215.76009 }),
        ]) } } });
    expect((activity.metadata.yield as { assets: unknown[] }).assets).toHaveLength(2);
    expect((activity.metadata.tokenCandidates as Array<{ mint: string }>).some((token) => token.mint === lpMint)).toBe(false);
  });

  it('recognizes deposits without including minted LP tokens or a separate transfer', () => {
    const transaction = parsedTransaction({ feePayer: owner, accountKeys: [owner],
      summary: { type: 'transfer' },
      instructions: [{ programId, instructionName: 'deposit', decoded: { accounts: accounts() } }],
      tokenTransfers: [
        { fromUserAccount: owner, toUserAccount: pool, toTokenAccount: baseVault,
          mint: sol, rawTokenAmount: 500_000_000, decimals: 9 },
        { fromUserAccount: owner, toUserAccount: pool, toTokenAccount: quoteVault,
          mint: token, rawTokenAmount: 250_000_000, decimals: 6 },
        { fromUserAccount: null, toUserAccount: owner, mint: lpMint,
          rawTokenAmount: 100_000_000, decimals: 9 },
        { fromUserAccount: owner, toUserAccount: 'OtherWallet', mint: token,
          rawTokenAmount: 100_000_000, decimals: 6 },
      ],
    });
    const activity = solanaAdapter.normalize(transaction, owner)[0];
    expect(activity).toMatchObject({ kind: 'yield', source: 'PumpSwap',
      metadata: { yield: { action: 'deposit', assets: expect.arrayContaining([
        expect.objectContaining({ mint: sol, amount: 0.5 }),
        expect.objectContaining({ mint: token, amount: 250 }),
      ]) } } });
    expect((activity.metadata.yield as { assets: unknown[] }).assets).toHaveLength(2);
  });

  it('does not turn pool creation, a swap, or another user\'s withdrawal into our liquidity action', () => {
    const lpBurn = { fromUserAccount: owner, toUserAccount: null, mint: lpMint,
      rawTokenAmount: 100_000_000, decimals: 9 };
    const receipt = { fromUserAccount: pool, fromTokenAccount: baseVault, toUserAccount: owner,
      mint: sol, rawTokenAmount: 50_000_000, decimals: 9 };
    const base = parsedTransaction({ feePayer: owner, accountKeys: [owner],
      tokenTransfers: [lpBurn, receipt] });
    for (const instructionName of ['create_pool', 'sell']) {
      const transaction = { ...base, instructions: [{ programId, instructionName,
        decoded: { accounts: accounts() } }] };
      expect(solanaAdapter.normalize(transaction, owner).some((activity) => activity.kind === 'yield')).toBe(false);
    }
    const otherOwner = { ...base, instructions: [{ programId, instructionName: 'withdraw',
      decoded: { accounts: accounts('OtherWallet') } }] };
    expect(solanaAdapter.normalize(otherOwner, owner).some((activity) => activity.kind === 'yield')).toBe(false);
    const noLpBurn = { ...base, tokenTransfers: [receipt], instructions: [{ programId,
      instructionName: 'withdraw', decoded: { accounts: accounts() } }] };
    expect(solanaAdapter.normalize(noLpBurn, owner).some((activity) => activity.kind === 'yield')).toBe(false);
  });
});

describe('additional DEX program IDs', () => {
  it.each([
    ['Jupiter', 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4', 'jupiter'],
    ['DFlow', 'DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH', 'dflow'],
    ['Phoenix', 'PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY', 'phoenix'],
    ['Meteora DAMM v1', 'Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB', 'meteora'],
    ['Meteora DLMM', 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo', 'meteora'],
    ['Pump.fun bonding curve', '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', 'pumpfun'],
    ['PumpSwap AMM', 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA', 'pumpfun'],
    ['OpenBook v2', 'opnb2LAfJYbRMAHHvqjCwQxanZn7ReEHp1k81EohpZb', 'openbook'],
    ['Orca Whirlpool', 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc', 'orca'],
    ['Raydium AMM v4', '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8', 'raydium'],
    ['Raydium CPMM', 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C', 'raydium'],
    ['Raydium CLMM', 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK', 'raydium'],
    ['Raydium router', 'routeUGWgWzqBWFcrCfv8tritsqukccJPu3q5GPP3xS', 'raydium'],
  ])('%s is recognized without a protocol name in the summary', (_label, programId, dex) => {
    const transaction = parsedTransaction({ feePayer: wallet,
      summary: { type: 'swap', parsedData: { input_mint: sol, output_mint: usdc,
        in_amount: '1000000000', actual_out_amount: '100000000' } },
      instructions: [{ programId, instructionName: 'swap' }],
      tokenTransfers: [{ fromUserAccount: wallet, toUserAccount: 'pool', mint: sol,
        rawTokenAmount: 1_000_000_000, decimals: 9 },
      { fromUserAccount: 'pool', toUserAccount: wallet, mint: usdc, rawTokenAmount: 100_000_000, decimals: 6 }],
    });
    expect(solanaAdapter.normalize(transaction, wallet)[0]).toMatchObject({ kind: 'swap', metadata: { swap: { dex } } });
  });
});

describe('Pump.fun creator-fee claims', () => {
  const creator = '9Xt9Zj9HoAh13MpoB6hmY9UZz37L4Jabtyn8zE7AAsL';
  const otherWallet = 'Other111111111111111111111111111111111111';
  const pumpFun = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
  const pumpSwap = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
  const claim = parsedTransaction({
    signature: 't4Gxo9SsxLDpQmkw7Xb212G91rNzz9GiU5aYubGsbuVebNkjKn4WW3LaZve2SPHTXuD87QmwejqLsxDuHjooA2z',
    slot: 466_547_268,
    feePayer: creator,
    summary: { type: 'transfer', description: 'Creator vault transferred SOL to wallet' },
    nativeTransfers: [{ fromUserAccount: 'PumpVault', toUserAccount: creator, amount: 240_640 }],
    tokenTransfers: [{ fromUserAccount: 'PumpSwapVault', toUserAccount: creator, mint: sol, rawTokenAmount: 19_346_043, decimals: 9 }],
    instructions: [
      { programId: pumpFun, instructionName: 'collect_creator_fee_v2', decoded: { accounts: [
        { name: 'creator', pubkey: creator }, { name: 'quote_mint', pubkey: sol },
      ] } },
      { programId: pumpFun, instructionName: 'CollectCreatorFeeEvent', decoded: {
        args: { creator, creator_fee: '240640', quote_mint: '11111111111111111111111111111111' },
      } },
      { programId: pumpSwap, instructionName: 'collect_coin_creator_fee', decoded: { accounts: [
        { name: 'coin_creator', pubkey: creator }, { name: 'quote_mint', pubkey: sol },
      ] } },
      { programId: pumpSwap, instructionName: 'CollectCoinCreatorFeeEvent', decoded: {
        args: { coin_creator: creator, coin_creator_fee: '19346043' },
      } },
    ],
  });

  it('classifies the reported transaction as one creator-fee claim, not a transfer', () => {
    expect(solanaAdapter.normalize(claim, creator)).toMatchObject([{
      kind: 'claim', title: 'Claimed 0.019586683 SOL in creator fees',
      source: 'Pump.fun + PumpSwap', metadata: { claim: { amountSol: 0.019586683, venues: ['Pump.fun', 'PumpSwap'] } },
    }]);
  });

  it('requires the watched wallet to be the named creator on a real claim instruction', () => {
    expect(solanaAdapter.normalize(claim, otherWallet)).toEqual([]);
    expect(solanaAdapter.normalize({ ...claim, instructions: claim.instructions?.map((instruction) =>
      instruction.instructionName === 'collect_creator_fee_v2' || instruction.instructionName === 'collect_coin_creator_fee'
        ? { ...instruction, programId: 'UnrelatedProgram' } : instruction) }, creator)[0]?.kind).toBe('balance');
    expect(solanaAdapter.normalize({ ...claim, status: 'error' }, creator)[0]?.kind).not.toBe('claim');
  });

  it('still identifies the claim when Helius omits decoded event amounts', () => {
    expect(solanaAdapter.normalize({ ...claim, instructions: claim.instructions?.filter((instruction) =>
      !instruction.instructionName?.endsWith('Event')) }, creator)).toMatchObject([{
      kind: 'claim', title: 'Claimed creator fees', metadata: { claim: { venues: ['Pump.fun', 'PumpSwap'] } },
    }]);
  });
});

describe('inbound dust suppression', () => {
  const sender = 'Sender111111111111111111111111111111111111';
  const tinySol = parsedTransaction({
    feePayer: sender,
    summary: { type: 'transfer' },
    instructions: [{ programName: 'system', instructionName: 'transfer', decoded: {
      accounts: [
        { name: 'from', pubkey: sender, isSigner: true },
        { name: 'to', pubkey: wallet, isSigner: false },
      ],
    } }],
    nativeTransfers: [{ fromUserAccount: sender, toUserAccount: wallet, amount: 1_000 }],
  });

  it('suppresses a pure tiny inbound SOL transfer', () => {
    expect(isDustInboundTransfer(tinySol, wallet)).toBe(true);
    expect(solanaAdapter.normalize(tinySol, wallet)).toEqual([]);
  });

  it('suppresses a pure tiny inbound USDC transfer', () => {
    const payload = parsedTransaction({
      feePayer: sender,
      summary: { type: 'token_transfer' },
      instructions: [
        { programName: 'associated_token_account', instructionName: 'create_idempotent', decoded: {
          accounts: [
            { name: 'wallet_owner', pubkey: wallet, isSigner: false },
            { name: 'token_mint', pubkey: usdc, isSigner: false },
          ],
        } },
        { programName: 'token', instructionName: 'transfer_checked' },
      ],
      tokenTransfers: [{
        fromUserAccount: sender, toUserAccount: wallet, mint: usdc,
        rawTokenAmount: 100, decimals: 6,
      }],
    });
    expect(isDustInboundTransfer(payload, wallet)).toBe(true);
    expect(solanaAdapter.normalize(payload, wallet)).toEqual([]);
    expect(isDustInboundTransfer({ ...payload, instructions: [{
      programName: 'associated_token_account', instructionName: 'create_idempotent', decoded: {
        accounts: [
          { name: 'wallet_owner', pubkey: wallet, isSigner: false },
          { name: 'token_mint', pubkey: 'OtherMint', isSigner: false },
        ],
      },
    }, ...(payload.instructions?.slice(1) ?? [])] }, wallet)).toBe(false);
    expect(isDustInboundTransfer({ ...payload, tokenTransfers: [{
      fromUserAccount: sender, toUserAccount: wallet, mint: usdc, rawTokenAmount: 1_111, decimals: 6,
    }] }, wallet)).toBe(true);
    expect(solanaAdapter.normalize({ ...payload, tokenTransfers: [{
      fromUserAccount: sender, toUserAccount: wallet, mint: usdc, rawTokenAmount: 1_111, decimals: 6,
    }] }, wallet)).toEqual([]);
    expect(isDustInboundTransfer({ ...payload, tokenTransfers: [{
      fromUserAccount: sender, toUserAccount: wallet, mint: usdc, rawTokenAmount: 9_999, decimals: 6,
    }] }, wallet)).toBe(true);
    expect(isDustInboundTransfer({ ...payload, tokenTransfers: [{
      fromUserAccount: sender, toUserAccount: wallet, mint: usdc, rawTokenAmount: 10_000, decimals: 6,
    }] }, wallet)).toBe(false);
    expect(isDustInboundTransfer({ ...payload, nativeTransfers: [{
      fromUserAccount: sender, toUserAccount: wallet, amount: 1_000,
    }], tokenTransfers: [{ fromUserAccount: sender, toUserAccount: wallet,
      mint: usdc, rawTokenAmount: 1_111, decimals: 6 }] }, wallet)).toBe(false);
    expect(isDustInboundTransfer({ ...payload, tokenTransfers: [{
      fromUserAccount: sender, toUserAccount: wallet, mint: usdc, rawTokenAmount: 6_000, decimals: 6,
    }, { fromUserAccount: sender, toUserAccount: wallet, mint: usdc, rawTokenAmount: 5_000, decimals: 6 }] }, wallet)).toBe(false);
    expect(isDustInboundTransfer({ ...payload, tokenTransfers: [{
      fromUserAccount: sender, toUserAccount: wallet, mint: usdc, rawTokenAmount: 1_111, decimals: 9,
    }] }, wallet)).toBe(false);
    expect(isDustInboundTransfer({ ...payload, feePayer: wallet, tokenTransfers: [{
      fromUserAccount: sender, toUserAccount: wallet, mint: usdc, rawTokenAmount: 1_111, decimals: 6,
    }] }, wallet)).toBe(false);
    expect(isDustInboundTransfer({ ...payload, summary: { type: 'mint_nft' }, tokenTransfers: [{
      fromUserAccount: sender, toUserAccount: wallet, mint: usdc, rawTokenAmount: 1_111, decimals: 6,
    }] }, wallet)).toBe(false);
  });

  it('keeps a tiny transfer signed by the tracked wallet', () => {
    expect(solanaAdapter.normalize({ ...tinySol, feePayer: wallet }, wallet)[0]).toMatchObject({ kind: 'balance' });
    const signed = { ...tinySol, instructions: [{ programName: 'system', instructionName: 'transfer', decoded: {
      accounts: [{ name: 'recipient', pubkey: wallet, isSigner: true }],
    } }] };
    expect(isDustInboundTransfer(signed, wallet)).toBe(false);
    expect(isDustInboundTransfer({ ...tinySol, instructions: [{
      programName: 'system', instructionName: 'transfer', rawAccounts: [wallet],
    }] }, wallet)).toBe(false);
  });

  it('keeps larger, unknown-token, and outgoing transfers', () => {
    expect(isDustInboundTransfer({ ...tinySol, nativeTransfers: [{
      fromUserAccount: sender, toUserAccount: wallet, amount: 10_001,
    }] }, wallet)).toBe(false);
    expect(isDustInboundTransfer({ ...tinySol, nativeTransfers: [{
      fromUserAccount: wallet, toUserAccount: sender, amount: 1_000,
    }] }, wallet)).toBe(false);
    expect(isDustInboundTransfer({ ...tinySol, nativeTransfers: [], tokenTransfers: [{
      fromUserAccount: sender, toUserAccount: wallet, mint: 'UnknownMint',
      rawTokenAmount: 1, decimals: 9,
    }] }, wallet)).toBe(false);
    expect(isDustInboundTransfer({ ...tinySol, nativeTransfers: [
      { fromUserAccount: sender, toUserAccount: wallet, amount: 6_000 },
      { fromUserAccount: sender, toUserAccount: wallet, amount: 6_000 },
    ] }, wallet)).toBe(false);
  });

  it('keeps tiny receipts when the transaction also mints or invokes another program', () => {
    expect(isDustInboundTransfer({ ...tinySol, summary: { type: 'mint_nft' } }, wallet)).toBe(false);
    expect(isDustInboundTransfer({ ...tinySol, instructions: [
      ...(tinySol.instructions ?? []),
      { programName: 'metaplex_core', instructionName: 'create_v1' },
    ] }, wallet)).toBe(false);
    expect(isDustInboundTransfer({ ...tinySol, instructions: [] }, wallet)).toBe(false);
  });
});

describe('NFT marketplace instructions', () => {
  const magicEden = 'M2mx93ekt1fmXSVkTrUL9xVFHkmME8HTUi5Cyc5aF7K';
  const tensor = 'TCMPhJdwDryooaGtiocG1u3xcYbRpiJzb283XfCZsDp';
  const mint = 'DgdFTE9MJd7TcoeUy9cHWJ9ye84k6tiQMU4bQdbC6VTC';
  const instruction = (programId: string, instructionName: string, args: Record<string, unknown> = {}) => ({
    programId, instructionName, innerInstructionIndex: null,
    decoded: { args, accounts: [{ name: 'wallet', pubkey: wallet, isSigner: true },
      { name: 'owner', pubkey: wallet, isSigner: true }, { name: 'token_mint', pubkey: mint }, { name: 'mint', pubkey: mint }] },
  });

  it('recognizes the supplied Magic Eden M2 pNFT listing despite Helius classifying it as a transfer', () => {
    const transaction = parsedTransaction({ feePayer: wallet, summary: { type: 'transfer' },
      instructions: [instruction(magicEden, 'mip1_sell', { args: { expiry: '-1', price: '2617000000' } })],
      tokenTransfers: [{ fromUserAccount: wallet, toUserAccount: 'escrow', mint, rawTokenAmount: 1, decimals: 0 }],
      nativeTransfers: [{ fromUserAccount: wallet, toUserAccount: 'rent', amount: 2_600_960 }],
    });
    expect(solanaAdapter.normalize(transaction, wallet)[0]).toMatchObject({
      kind: 'nft', title: 'Listed NFT for 2.617 SOL', source: 'Magic Eden',
      metadata: { nft: { marketplace: 'magic-eden', action: 'list', mint, priceSol: 2.617 } },
    });
    expect(solanaAdapter.normalize(transaction, 'escrow')[0]?.kind).not.toBe('nft');
  });

  it('recognizes Tensor Marketplace listing and delisting without mislabelling rent as sale price', () => {
    const listed = parsedTransaction({ feePayer: wallet, instructions: [instruction(tensor, 'listLegacy', { amount: '1500000000', currency: null })] });
    expect(solanaAdapter.normalize(listed, wallet)[0]).toMatchObject({ kind: 'nft', title: 'Listed NFT for 1.5 SOL', source: 'Tensor' });
    const spl = parsedTransaction({ feePayer: wallet, instructions: [instruction(tensor, 'listLegacy', { amount: '1500000000', currency: usdc })] });
    expect(solanaAdapter.normalize(spl, wallet)[0]).toMatchObject({ kind: 'nft', title: 'Listed NFT' });
    const delisted = parsedTransaction({ feePayer: wallet, instructions: [instruction(tensor, 'delistLegacy')] });
    expect(solanaAdapter.normalize(delisted, wallet)[0]).toMatchObject({ kind: 'nft', title: 'Delisted NFT' });
  });

  it('does not classify unrelated programs or unsigned mentioned wallets as marketplace listings', () => {
    expect(solanaAdapter.normalize(parsedTransaction({ feePayer: wallet,
      instructions: [instruction('other-program', 'mip1_sell', { args: { price: '2617000000' } })],
    }), wallet)[0]?.kind).not.toBe('nft');
    expect(solanaAdapter.normalize(parsedTransaction({ feePayer: 'another-wallet', instructions: [{
      ...instruction(magicEden, 'mip1_sell'), decoded: { args: {}, accounts: [{ name: 'wallet', pubkey: wallet, isSigner: false }] },
    }] }), wallet)).toEqual([]);
  });
});

describe('solanaAdapter balance changes', () => {
  it.each([
    ['pump_fun', 'create_v2', 'pumpfun', 'Pump.fun'],
    ['raydium_launchlab', 'create_token', 'raydium-launchlab', 'Raydium LaunchLab'],
    ['meteora_dynamic_bonding_curve', 'initialize_virtual_pool', 'meteora-dbc', 'Meteora DBC'],
    ['jupiter_studio', 'launch_token', 'jupiter-studio', 'Jupiter Studio'],
    ['moonit', 'create_pool', 'moonit', 'Moonit'],
    ['boop_fun', 'create', 'boop', 'Boop.fun'],
    ['bags_fm', 'launch_coin', 'bags', 'Bags'],
    ['believe_app', 'launch_coin', 'believe', 'Believe'],
    ['lets_bonk_fun', 'create_token', 'letsbonk', 'LetsBONK.fun'],
    ['orca_wavebreak', 'create_pool', 'wavebreak', 'Orca Wavebreak'],
  ])('recognizes a token launch on %s', (programName, instructionName, platform, platformName) => {
    const mint = 'LaunchMint1111111111111111111111111111111111';
    const payload = parsedTransaction({
      feePayer: wallet,
      instructions: [{
        programName,
        instructionName,
        decoded: {
          args: { name: 'Who Token', symbol: 'WHO' },
          accounts: [
            { name: 'creator', pubkey: wallet },
            { name: 'mint', pubkey: mint },
          ],
        },
      }],
    });

    expect(solanaAdapter.normalize(payload, wallet)[0]).toMatchObject({
      kind: 'launch',
      title: 'Launched Who Token (WHO)',
      detail: platformName,
      source: platformName,
      metadata: {
        launch: {
          platform,
          platformName,
          token: { mint, symbol: 'WHO', name: 'Who Token' },
          buyUrl: `https://jup.ag/swap/${sol}-${mint}`,
        },
      },
    });
  });

  it('uses Pump.fun program id and only attributes the launch to its creator', () => {
    const otherWallet = 'OtherWallet111111111111111111111111111111111';
    const payload = parsedTransaction({
      feePayer: otherWallet,
      instructions: [{
        programId: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
        instructionName: 'create',
        decoded: {
          args: { name: 'Not Mine', symbol: 'NOPE' },
          accounts: [
            { name: 'user', pubkey: otherWallet },
            { name: 'mint', pubkey: 'OtherMint11111111111111111111111111111111111' },
          ],
        },
      }],
    });

    expect(solanaAdapter.normalize(payload, wallet)).toEqual([]);
  });

  it('does not attribute a sponsored launch to the fee payer when another creator is decoded', () => {
    const mint = 'SponsoredMint11111111111111111111111111111111';
    const payload = parsedTransaction({
      feePayer: wallet,
      instructions: [{
        programName: 'pump_fun',
        instructionName: 'create',
        decoded: {
          args: { name: 'Sponsored', symbol: 'SPON' },
          accounts: [
            { name: 'creator', pubkey: 'ActualCreator11111111111111111111111111111111' },
            { name: 'mint', pubkey: mint },
          ],
        },
      }],
    });

    expect(solanaAdapter.normalize(payload, wallet)).toEqual([]);
  });

  it('does not mistake a generic SPL initialize mint for a token launch', () => {
    const payload = parsedTransaction({
      feePayer: wallet,
      instructions: [{
        programName: 'spl_token_2022',
        instructionName: 'initialize_mint_2',
        decoded: { accounts: [{ name: 'mint', pubkey: 'Mint11111111111111111111111111111111111111' }] },
      }],
    });

    expect(solanaAdapter.normalize(payload, wallet)).toEqual([]);
  });

  it.each([
    ['kamino_lending', 'kamino', 'Kamino'],
    ['jupiter_lend_amm', 'jupiter-lend', 'Jupiter Lend'],
    ['perena_numeraire', 'perena', 'Perena'],
    ['solend', 'save', 'Save'],
    ['marginfi', 'marginfi', 'marginfi'],
    ['drift_earn', 'drift', 'Drift Earn'],
    ['loopscale', 'loopscale', 'Loopscale'],
    ['exponent', 'exponent', 'Exponent'],
    ['rate_x', 'ratex', 'RateX'],
    ['sanctum_infinity_pool', 'sanctum', 'Sanctum'],
    ['jito_staking', 'jito', 'Jito'],
    ['marinade_finance', 'marinade', 'Marinade'],
    ['solayer', 'solayer', 'Solayer'],
    ['fragmetric', 'fragmetric', 'Fragmetric'],
    ['hylo', 'hylo', 'Hylo'],
    ['carrot', 'carrot', 'Carrot'],
    ['lulo_flexlend', 'lulo', 'Lulo'],
    ['meteora_dynamic_vault', 'meteora-vault', 'Meteora Vaults'],
    ['tulip', 'tulip', 'Tulip'],
    ['francium', 'francium', 'Francium'],
    ['port_finance', 'port', 'Port Finance'],
    ['larix', 'larix', 'Larix'],
    ['texture', 'texture', 'Texture'],
    ['jpool', 'jpool', 'JPool'],
    ['blaze_stake', 'blaze', 'BlazeStake'],
  ])('creates structured yield deposit metadata for %s', (programName, protocol, protocolName) => {
    const payload = parsedTransaction({
      feePayer: wallet,
      accountData: [{ account: wallet, nativeBalanceChange: -2_000_000_000 }],
      instructions: [{
        programName,
        instructionName: 'deposit',
        decoded: { accounts: [{ name: 'user', pubkey: wallet }] },
      }],
    });

    expect(solanaAdapter.normalize(payload, wallet)[0]).toMatchObject({
      kind: 'yield',
      title: 'Deposited 2 SOL',
      detail: protocolName,
      metadata: {
        yield: {
          action: 'deposit',
          protocol,
          protocolName,
          assets: [{ mint: sol, symbol: 'SOL', amount: 2 }],
        },
      },
    });
  });

  it('creates a structured withdrawal and keeps up to two received assets', () => {
    const secondMint = 'SecondMint111111111111111111111111111111111';
    const payload = parsedTransaction({
      feePayer: wallet,
      accountData: [
        { account: wallet, nativeBalanceChange: 1_500_000_000 },
        { account: 'usdc-account', tokenBalanceChanges: [{
          userAccount: wallet,
          mint: usdc,
          rawTokenAmount: { tokenAmount: 25_000_000, decimals: 6 },
        }] },
        { account: 'other-account', tokenBalanceChanges: [{
          userAccount: wallet,
          mint: secondMint,
          rawTokenAmount: { tokenAmount: 3, decimals: 0 },
        }] },
      ],
      instructions: [{
        programName: 'kamino_lending',
        instructionName: 'withdraw_obligation_collateral_and_redeem_reserve_collateral',
        decoded: { accounts: [{ name: 'owner', pubkey: wallet }] },
      }],
    });

    expect(solanaAdapter.normalize(payload, wallet)[0]).toMatchObject({
      kind: 'yield',
      title: 'Withdrew 25 USDC + 3 Seco…1111',
      metadata: { yield: { action: 'withdraw', assets: [
        expect.objectContaining({ mint: usdc, amount: 25 }),
        expect.objectContaining({ mint: secondMint, amount: 3 }),
      ] } },
    });
  });

  it('recognizes a Meteora DLMM add-liquidity transaction and uses the parsed liquidity amounts', () => {
    const met = 'METvsvVRapdj9cFLzq4Tr43xK4tAjQfwX76z3n6mWQL';
    const payload = parsedTransaction({
      signature: '5gd69toC169WBCN9Nq2ygKDYP1Wxfb8g2T8Xer6kLVPLj4Yk7P6Ard967rSt3P9eK6MNikUG71nyvV4ebh9GxFC3',
      feePayer: wallet,
      summary: {
        type: 'add_liquidity',
        description: `${wallet} added liquidity to Meteora DLMM`,
        parsedData: {
          type: 'liquidity',
          protocol: 'meteora_dlmm',
          kind: 'add_liquidity_by_strategy2',
          operation: 'add',
          token_a_mint: met,
          token_a_amount: '17121298',
          token_b_mint: sol,
          token_b_amount: '49850605',
        },
      },
      tokenTransfers: [
        { fromUserAccount: wallet, mint: met, rawTokenAmount: 17_121_298, decimals: 6 },
        { fromUserAccount: wallet, mint: sol, rawTokenAmount: 49_850_605, decimals: 9 },
      ],
      instructions: [{
        programId: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo',
        programName: 'lb_clmm',
        instructionName: 'add_liquidity_by_strategy2',
        decoded: { accounts: [{ name: 'sender', pubkey: wallet }] },
      }],
    });

    expect(solanaAdapter.normalize(payload, wallet)[0]).toMatchObject({
      kind: 'yield',
      title: 'Added liquidity 17.12 METv…mWQL + 0.049850605 SOL',
      detail: 'Meteora DLMM',
      source: 'Meteora DLMM',
      metadata: { yield: {
        action: 'deposit',
        positionType: 'liquidity',
        protocol: 'meteora-dlmm',
        protocolName: 'Meteora DLMM',
        assets: [
          { mint: met, symbol: 'METv…mWQL', amount: 17.121298 },
          { mint: sol, symbol: 'SOL', amount: 0.049850605 },
        ],
      } },
    });
  });

  it.each([
    ['Jupiter', 'jupiter', 'Jupiter'],
    ['PumpSwap', 'pumpfun', 'Pump.fun'],
    ['Meteora DLMM', 'meteora', 'Meteora'],
    ['Orca Whirlpool', 'orca', 'Orca'],
    ['Titan', 'titan', 'Titan'],
    ['Raydium CPMM', 'raydium', 'Raydium'],
    ['Phoenix', 'phoenix', 'Phoenix'],
    ['OpenBook v2', 'openbook', 'OpenBook'],
    ['Manifest', 'manifest', 'Manifest'],
    ['Lifinity', 'lifinity', 'Lifinity'],
    ['Saber', 'saber', 'Saber'],
    ['Saros', 'saros', 'Saros'],
    ['Aldrin', 'aldrin', 'Aldrin'],
    ['Crema', 'crema', 'Crema'],
    ['Invariant', 'invariant', 'Invariant'],
    ['FluxBeam', 'fluxbeam', 'FluxBeam'],
    ['Cropper', 'cropper', 'Cropper'],
    ['Mercurial', 'mercurial', 'Mercurial'],
    ['Obric', 'obric', 'Obric'],
    ['GooseFX', 'goosefx', 'GooseFX'],
    ['DFlow', 'dflow', 'DFlow'],
    ['OKX DEX Router', 'okx', 'OKX DEX'],
    ['Byreal', 'byreal', 'Byreal'],
    ['HumidiFi', 'humidifi', 'HumidiFi'],
    ['Tessera', 'tessera', 'Tessera'],
    ['GoonFi', 'goonfi', 'GoonFi'],
    ['SolFi', 'solfi', 'SolFi'],
    ['ZeroFi', 'zerofi', 'ZeroFi'],
    ['BisonFi', 'bisonfi', 'BisonFi'],
    ['Heaven', 'heaven', 'Heaven'],
    ['Moonit', 'moonit', 'Moonit'],
    ['Boop', 'boop', 'Boop'],
    ['BONKswap', 'bonkswap', 'BONKswap'],
    ['Dexlab', 'dexlab', 'Dexlab'],
    ['Balansol', 'balansol', 'Balansol'],
    ['Sanctum Router', 'sanctum', 'Sanctum'],
    ['Cykura', 'cykura', 'Cykura'],
    ['Dradex', 'dradex', 'Dradex'],
    ['Penguin Finance', 'penguin', 'Penguin'],
    ['1DEX', 'onedex', '1DEX'],
    ['AlphaQ', 'alphaq', 'AlphaQ'],
    ['Aquifer', 'aquifer', 'Aquifer'],
    ['Archer', 'archer', 'Archer'],
    ['BinaryFi', 'binaryfi', 'BinaryFi'],
    ['Carrot', 'carrot', 'Carrot'],
    ['DefiTuna', 'defituna', 'DefiTuna'],
    ['Denali', 'denali', 'Denali'],
    ['Deriverse', 'deriverse', 'Deriverse'],
    ['Flint', 'flint', 'Flint'],
    ['Flux', 'flux', 'Flux'],
    ['GatorSwap', 'gatorswap', 'GatorSwap'],
    ['Gavel', 'gavel', 'Gavel'],
    ['Guacswap', 'guacswap', 'Guacswap'],
    ['Hadron', 'hadron', 'Hadron'],
    ['Helium Network', 'helium', 'Helium Network'],
    ['Huma', 'huma', 'Huma'],
    ['Hylo Exchange', 'hylo', 'Hylo Exchange'],
    ['Kipseli', 'kipseli', 'Kipseli'],
    ['LemmingsFi', 'lemmingsfi', 'LemmingsFi'],
    ['M Swap', 'mswap', 'M Swap'],
    ['MemeFun', 'memefun', 'MemeFun'],
    ['MetaDAO', 'metadao', 'MetaDAO'],
    ['Metric', 'metric', 'Metric'],
    ['Obsidian', 'obsidian', 'Obsidian'],
    ['Omnipair', 'omnipair', 'Omnipair'],
    ['PancakeSwap', 'pancakeswap', 'PancakeSwap'],
    ['Perena Star V2', 'perena', 'Perena'],
    ['Quantum', 'quantum', 'Quantum'],
    ['Quay', 'quay', 'Quay'],
    ['Riptide', 'riptide', 'Riptide'],
    ['RunnerRodeo', 'runnerrodeo', 'RunnerRodeo'],
    ['Scale AMM', 'scale', 'Scale'],
    ['Scorch', 'scorch', 'Scorch'],
    ['Solayer', 'solayer', 'Solayer'],
    ['Stabble CLMM', 'stabble', 'Stabble'],
    ['Stableswap', 'stableswap', 'Stableswap'],
    ['StepN', 'stepn', 'StepN'],
    ['TaurusFi', 'taurusfi', 'TaurusFi'],
    ['The Fantastical Finance Factory', 'fantastical', 'Fantastical Finance'],
    ['Token Swap', 'tokenswap', 'Token Swap'],
    ['Trench', 'trench', 'Trench'],
    ['Trends', 'trends', 'Trends'],
    ['Virtuals', 'virtuals', 'Virtuals'],
    ['Voltr', 'voltr', 'Voltr'],
    ['WhaleStreet', 'whalestreet', 'WhaleStreet'],
    ['Woofi', 'woofi', 'Woofi'],
    ['VaultLiquidUnstake', 'vault-unstake', 'Vault Liquid Unstake'],
  ])('creates structured swap metadata for %s', (protocol, dex, dexName) => {
    const payload = parsedTransaction({
      summary: {
        type: 'SWAP',
        description: `Swap routed by ${protocol}`,
        parsedData: {
          protocol,
          input_mint: sol,
          output_mint: usdc,
          in_amount: '1250000000',
          actual_out_amount: '25000000',
        },
      },
      tokenTransfers: [
        { mint: sol, decimals: 9 },
        { mint: usdc, decimals: 6 },
      ],
    });

    expect(solanaAdapter.normalize(payload, wallet)[0]).toMatchObject({
      kind: 'swap',
      title: 'Swapped 1.25 SOL → 25 USDC',
      detail: dexName,
      metadata: {
        swap: {
          dex,
          dexName,
          input: { mint: sol, symbol: 'SOL', amount: 1.25 },
          output: { mint: usdc, symbol: 'USDC', amount: 25 },
        },
      },
    });
  });

  it('uses the parsed Meteora venue even when a Pump AMM cleanup instruction is present', () => {
    const payload = parsedTransaction({
      summary: {
        type: 'swap',
        parsedData: {
          protocol: 'meteora_damm_v2',
          input_mint: sol,
          output_mint: usdc,
          in_amount: '1000000000',
          actual_out_amount: '20000000',
        },
      },
      instructions: [{ programName: 'pump_amm', instructionName: 'close_user_volume_accumulator' }],
      tokenTransfers: [{ mint: sol, decimals: 9 }, { mint: usdc, decimals: 6 }],
    });

    expect(solanaAdapter.normalize(payload, wallet)[0]).toMatchObject({
      kind: 'swap', source: 'Meteora', metadata: { swap: { dex: 'meteora' } },
    });
  });

  it('does not mistake a PUMP token swap on Phoenix for Pump.fun', () => {
    const payload = parsedTransaction({
      summary: {
        type: 'swap',
        description: `${wallet} swapped SOL for PUMP via Phoenix`,
        parsedData: {
          protocol: 'phoenix',
          input_mint: sol,
          output_mint: usdc,
          in_amount: '100000000',
          actual_out_amount: '5000000',
        },
      },
      tokenTransfers: [{ mint: sol, decimals: 9 }, { mint: usdc, decimals: 6 }],
    });

    expect(solanaAdapter.normalize(payload, wallet)[0]).toMatchObject({
      kind: 'swap',
      source: 'Phoenix',
      metadata: { swap: { dex: 'phoenix' } },
    });
  });

  it('recognizes an Orca Whirlpool swap from decoded instructions without a transaction summary', () => {
    const payload = parsedTransaction({
      feePayer: wallet,
      accountData: [
        { account: wallet, nativeBalanceChange: -250_000_000 },
        { account: 'usdc-account', tokenBalanceChanges: [{
          userAccount: wallet,
          mint: usdc,
          rawTokenAmount: { tokenAmount: 6_000_000, decimals: 6 },
        }] },
      ],
      instructions: [{
        programName: 'orca_whirlpool',
        instructionName: 'swap_v2',
        decoded: { accounts: [{ name: 'token_authority', pubkey: wallet }] },
      }],
    });

    expect(solanaAdapter.normalize(payload, wallet)[0]).toMatchObject({
      kind: 'swap',
      title: 'Swapped 0.25 SOL → 6 USDC',
      detail: 'Orca',
      metadata: { swap: { dex: 'orca' } },
    });
  });

  it('recognizes a Jupiter Z order-engine fill for both sides of the swap', () => {
    const taker = '9Xt9Zj9HoAh13MpoB6hmY9UZz37L4Jabtyn8zE7AAsL';
    const payload = parsedTransaction({
      feePayer: wallet,
      accountData: undefined,
      summary: {
        type: 'transfer',
        description: `${taker} transferred 20 USDC to ${wallet}`,
        parsedData: null,
      },
      tokenTransfers: [
        {
          fromUserAccount: taker,
          toUserAccount: wallet,
          mint: usdc,
          rawTokenAmount: 20_000_000,
          decimals: 6,
        },
        {
          fromUserAccount: wallet,
          toUserAccount: wallet,
          mint: sol,
          rawTokenAmount: 207_447_926,
          decimals: 9,
        },
      ],
      instructions: [{
        programId: '61DFfeTKM7trxYcPQCM78bJ794ddZprZpAwAnLiwTpYH',
        programName: 'order_engine',
        instructionName: 'fill',
        decoded: {
          args: { input_amount: '20000000', output_amount: '207447926' },
          accounts: [
            { name: 'taker', pubkey: taker },
            { name: 'maker', pubkey: wallet },
            { name: 'input_mint', pubkey: usdc },
            { name: 'output_mint', pubkey: sol },
          ],
        },
      }],
    });

    expect(solanaAdapter.normalize(payload, wallet)[0]).toMatchObject({
      kind: 'swap',
      title: 'Swapped 0.207447926 SOL → 20 USDC',
      detail: 'Jupiter',
      metadata: {
        swap: {
          dex: 'jupiter',
          input: { mint: sol, amount: 0.207447926 },
          output: { mint: usdc, amount: 20 },
        },
      },
    });
    expect(solanaAdapter.normalize(payload, taker)[0]).toMatchObject({
      kind: 'swap',
      title: 'Swapped 20 USDC → 0.207447926 SOL',
      detail: 'Jupiter',
    });
  });

  it('keeps all DEX hops and derives arbitrage profit from the watched wallet net delta', () => {
    const bonk = 'DezXAZ8z7PnrnRJjz3wXBoRgixCaKGpPB2637iu72W7';
    const route = [
      { amm_program_name: 'raydium', input_mint: sol, output_mint: bonk, input_amount: '1000000000', output_amount: '100000000' },
      { amm_program_name: 'meteora', input_mint: bonk, output_mint: usdc, input_amount: '100000000', output_amount: '100000000' },
      { amm_program_name: 'orca_whirlpool', input_mint: usdc, output_mint: sol, input_amount: '100000000', output_amount: '1050000000' },
    ];
    const payload = parsedTransaction({
      feePayer: wallet,
      nativeBalanceChanges: { [wallet]: 49_995_000 },
      summary: { type: 'swap', parsedData: { protocol: 'jupiter', input_mint: sol, output_mint: sol, in_amount: '1000000000', actual_out_amount: '1050000000', inner_swaps: route } },
      tokenTransfers: [{ mint: bonk, decimals: 5 }, { mint: usdc, decimals: 6 }],
      instructions: [{ programName: 'jupiter', instructionName: 'route', summary: { type: 'swap', parsedData: { inner_swaps: route } } }],
    });
    const activity = solanaAdapter.normalize(payload, wallet)[0];
    expect(activity).toMatchObject({ kind: 'swap', title: '3-swap arbitrage · +0.049995 SOL', metadata: { swap: {
      input: { mint: sol, amount: 1 }, output: { mint: sol, amount: 1.05 },
      steps: [
        { dex: 'raydium', input: { amount: 1 }, output: { amount: 1000 } },
        { dex: 'meteora', input: { amount: 1000 }, output: { amount: 100 } },
        { dex: 'orca', input: { amount: 100 }, output: { amount: 1.05 } },
      ],
      arbitrage: { profit: 0.049995, symbol: 'SOL', includesNetworkFee: true },
    } } });
  });

  it('keeps split Jupiter route hops without calling an ordinary swap arbitrage', () => {
    const route = [
      { amm_program_name: 'meteora', input_mint: sol, output_mint: usdc, input_amount: '500000000', output_amount: '50000000' },
      { amm_program_name: 'raydium', input_mint: sol, output_mint: usdc, input_amount: '500000000', output_amount: '51000000' },
    ];
    const payload = parsedTransaction({
      summary: { type: 'swap', parsedData: { protocol: 'jupiter', input_mint: sol, output_mint: usdc, in_amount: '1000000000', actual_out_amount: '101000000', inner_swaps: route } },
      tokenTransfers: [{ mint: sol, decimals: 9 }, { mint: usdc, decimals: 6 }],
    });
    const swap = solanaAdapter.normalize(payload, wallet)[0].metadata.swap as { steps?: unknown[]; arbitrage?: unknown };
    expect(swap.steps).toHaveLength(2);
    expect(swap.arbitrage).toBeUndefined();
  });

  it('prefers the watched wallet balance deltas for exact swap amounts', () => {
    const payload = parsedTransaction({
      summary: {
        type: 'swap',
        description: 'Jupiter swap',
        parsedData: { protocol: 'Jupiter', input_mint: sol, output_mint: usdc },
      },
      accountData: [
        { account: wallet, nativeBalanceChange: -500_000_000 },
        { account: 'token-account', tokenBalanceChanges: [{
          userAccount: wallet,
          mint: usdc,
          rawTokenAmount: { tokenAmount: 12_345_678, decimals: 6 },
        }] },
      ],
    });

    expect(solanaAdapter.normalize(payload, wallet)[0]?.metadata.swap).toEqual(expect.objectContaining({
      input: expect.objectContaining({ amount: 0.5 }),
      output: expect.objectContaining({ amount: 12.345678 }),
    }));
  });

  it('treats a Pump.fun buy summary as a structured swap', () => {
    const payload = parsedTransaction({
      summary: {
        type: 'buy',
        description: `${wallet} bought a token via pump_fun`,
        parsedData: {
          protocol: 'pump_fun',
          input_mint: sol,
          output_mint: usdc,
          in_amount: '100000000',
          actual_out_amount: '2000000',
        },
      },
      tokenTransfers: [{ mint: sol, decimals: 9 }, { mint: usdc, decimals: 6 }],
    });

    expect(solanaAdapter.normalize(payload, wallet)[0]).toMatchObject({
      kind: 'swap',
      source: 'Pump.fun',
    });
  });

  it('aggregates actual native and token balance changes for the watched wallet', () => {
    const payload = parsedTransaction({
      accountData: [
        { account: wallet, nativeBalanceChange: -100_005_000_000 },
        {
          account: 'associated-token-account',
          tokenBalanceChanges: [{
            userAccount: wallet,
            mint: usdc,
            rawTokenAmount: { tokenAmount: '10000000000', decimals: 6 },
          }],
        },
      ],
    });

    expect(solanaAdapter.normalize(payload, wallet)[0]).toMatchObject({
      kind: 'balance',
      title: '−100.01 SOL  ·  +10,000 USDC',
      detail: 'Balance change',
      metadata: { slot: 433_950_192 },
    });
  });

  it('falls back to transfer amounts when account deltas are unavailable', () => {
    const payload = parsedTransaction({
      accountData: undefined,
      nativeTransfers: [{ fromUserAccount: wallet, toUserAccount: 'receiver', amount: 80_000_000 }],
      tokenTransfers: [{
        fromUserAccount: 'sender',
        toUserAccount: wallet,
        mint: usdc,
        rawTokenAmount: 1_250_000_000,
        decimals: 6,
      }],
    });

    expect(solanaAdapter.normalize(payload, wallet)[0]).toMatchObject({
      kind: 'balance',
      title: '−0.08 SOL  ·  +1,250 USDC',
    });
  });

  it('does not create noisy activity when the watched balance did not change', () => {
    const payload = parsedTransaction({
      summary: { description: `${wallet} created account with 0.00069596 SOL` },
      instructions: [{ programName: 'Compute Budget' }],
    });

    expect(solanaAdapter.normalize(payload, wallet)).toEqual([]);
  });

  it('keeps a Metaplex Core mint semantic and appends its balance change', () => {
    const payload = parsedTransaction({
      feePayer: wallet,
      accountData: [{ account: wallet, nativeBalanceChange: -6_959_600 }],
      instructions: [{
        programId: 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d',
        programName: 'mpl_core',
        instructionName: 'create_v1',
        decoded: { accounts: [{ name: 'owner', pubkey: wallet }, { name: 'asset', pubkey: 'CoreAsset111111111111111111111111111111111' }] },
      }],
    });

    expect(solanaAdapter.normalize(payload, wallet)[0]).toMatchObject({
      kind: 'nft',
      title: 'Minted Core NFT  ·  −0.0069596 SOL',
      detail: 'Metaplex Core',
      metadata: { nft: { mint: 'CoreAsset111111111111111111111111111111111', action: 'mint' } },
    });
  });

  it('keeps a Squads proposal approval even without a balance change', () => {
    const payload = parsedTransaction({
      instructions: [{
        programId: 'SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf',
        programName: 'squads_multisig_program',
        instructionName: 'proposal_approve',
        decoded: {
          args: { transactionIndex: 42 },
          accounts: [
            { name: 'member', pubkey: wallet },
            { name: 'multisig', pubkey: 'multisig-address' },
          ],
        },
      }],
    });

    expect(solanaAdapter.normalize(payload, wallet)[0]).toMatchObject({
      kind: 'multisig',
      title: 'Approved Squads proposal #42',
      detail: 'Squads multisig',
    });
  });

  it('shows the direction of a Core NFT transfer for the watched owner', () => {
    const payload = parsedTransaction({
      instructions: [{
        programName: 'metaplex_core',
        instructionName: 'transfer_v1',
        decoded: { accounts: [
          { name: 'authority', pubkey: 'previous-owner' },
          { name: 'new_owner', pubkey: wallet },
        ] },
      }],
    });

    expect(solanaAdapter.normalize(payload, wallet)[0]).toMatchObject({
      kind: 'nft',
      title: 'Received Core NFT',
    });
  });

  it('collects balance, transfer, raw, and decoded accounts once', () => {
    const addresses = solanaAdapter.extractAddresses(parsedTransaction({
      feePayer: wallet,
      accountKeys: [wallet, 'program'],
      accountData: [{
        account: wallet,
        tokenBalanceChanges: [{ userAccount: 'token-owner', mint: sol }],
      }],
      nativeTransfers: [{ fromUserAccount: wallet, toUserAccount: 'receiver' }],
      instructions: [{
        rawAccounts: ['program', 'raw-account'],
        decoded: { accounts: [{ name: 'authority', pubkey: 'decoded-account' }] },
      }],
    }));
    expect(addresses).toEqual([
      wallet,
      'program',
      'token-owner',
      'receiver',
      'raw-account',
      'decoded-account',
    ]);
  });
});
