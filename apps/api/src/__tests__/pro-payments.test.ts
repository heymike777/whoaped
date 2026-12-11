import { afterEach, describe, expect, it, vi } from 'vitest';
import { PREMIUM_PLANS, TOKEN_PROGRAM, USDC_MINT, starsPrices, usdcCheckoutAvailable } from '../config/premium.js';
import type { PaymentOrderDocument } from '../db.js';
import { revenueCatConfig, revenueCatWebhookSchema, verifiedAppleExpiry, webhookCustomerIds } from '../services/revenuecat.js';
import { validateUsdcPayment, type PaymentTransaction } from '../services/usdc-payments.js';

const now = new Date('2026-12-11T09:30:00Z');
const expiry = '2027-01-11T09:30:00Z';
const products = { month: 'whoaped_pro_monthly', year: 'whoaped_pro_yearly' };
const config = { entitlement: 'pro', products, sandboxOnly: false };
function appleReceipt(override: Record<string, unknown> = {}) {
  return {
    request_date_ms: now.getTime(),
    subscriber: {
      entitlements: { pro: { product_identifier: products.month, expires_date: expiry } },
      subscriptions: { [products.month]: { expires_date: expiry, store: 'app_store', is_sandbox: false, ...override } },
    },
  };
}
afterEach(() => vi.unstubAllEnvs());

describe('WhoAped PRO prices and rollout', () => {
  it('uses exact atomic USDC amounts, but no default Stars conversion or active merchants', () => {
    vi.stubEnv('PRO_SEEKER_USDC_ENABLED', 'false');
    vi.stubEnv('PRO_TELEGRAM_STARS_ENABLED', 'false');
    expect(PREMIUM_PLANS.month.usdcAtomic).toBe(9_000_000);
    expect(PREMIUM_PLANS.year.usdcAtomic).toBe(90_000_000);
    expect(usdcCheckoutAvailable()).toBe(false);
    expect(starsPrices()).toBeNull();
    vi.stubEnv('PRO_TELEGRAM_STARS_ENABLED', 'true');
    vi.stubEnv('PRO_STARS_MONTH', '120');
    vi.stubEnv('PRO_STARS_YEAR', '');
    expect(starsPrices()).toBeNull();
    vi.stubEnv('PRO_STARS_YEAR', '1000');
    expect(starsPrices()).toEqual({ month: 120, year: 1000 });
  });
});

describe('RevenueCat iOS receipts', () => {
  it('only accepts configured App Store subscriptions in the configured environment', () => {
    expect(verifiedAppleExpiry(appleReceipt(), config).expiresAt?.toISOString()).toBe(new Date(expiry).toISOString());
    expect(verifiedAppleExpiry(appleReceipt({ is_sandbox: true }), config).expiresAt).toBeNull();
    expect(verifiedAppleExpiry(appleReceipt(), { ...config, sandboxOnly: true }).expiresAt).toBeNull();
    expect(verifiedAppleExpiry(appleReceipt({ is_sandbox: true }), { ...config, sandboxOnly: true }).expiresAt).not.toBeNull();
    expect(verifiedAppleExpiry(appleReceipt({ store: 'promotional' }), config).expiresAt).toBeNull();
    expect(verifiedAppleExpiry(appleReceipt(), { ...config, products: { month: 'wrong', year: 'wrong-year' } }).expiresAt).toBeNull();
    expect(() => verifiedAppleExpiry({}, config)).toThrow();
  });

  it('ends access on a refund or expiry, honors a future grace period, and does not treat cancellation as expiry', () => {
    expect(verifiedAppleExpiry(appleReceipt({ refunded_at: now.toISOString() }), config).expiresAt).toBeNull();
    expect(verifiedAppleExpiry(appleReceipt({ expires_date: now.toISOString() }), config).expiresAt).toBeNull();
    expect(verifiedAppleExpiry(appleReceipt({ expires_date: now.toISOString(), grace_period_expires_date: expiry }), config).expiresAt).not.toBeNull();
    expect(verifiedAppleExpiry(appleReceipt({ unsubscribe_detected_at: now.toISOString() }), config).expiresAt).not.toBeNull();
  });

  it('filters webhook events by app and environment, and refreshes both sides of transfers', () => {
    const from = 'wa_8ffeed0a-970c-455b-9255-b68c00000001';
    const to = 'wa_8ffeed0a-970c-455b-9255-b68c00000002';
    const rc = { appId: 'app_pro', sandboxEnabled: false };
    const { event } = revenueCatWebhookSchema.parse({ event: {
      type: 'TRANSFER', environment: 'PRODUCTION', app_id: rc.appId,
      transferred_from: [from, '$RCAnonymousID:abc'], transferred_to: [to, to],
    } });
    expect(webhookCustomerIds(event, rc)).toEqual([from, to]);
    expect(webhookCustomerIds({ ...event, environment: 'SANDBOX' }, rc)).toEqual([]);
    const sandbox = 'wa_sb_8ffeed0a-970c-455b-9255-b68c00000003';
    const beta = { ...rc, sandboxEnabled: true };
    expect(webhookCustomerIds({ ...event, environment: 'SANDBOX', aliases: [sandbox, to] }, beta)).toEqual([sandbox]);
    expect(webhookCustomerIds({ ...event, aliases: [sandbox] }, beta)).toEqual([from, to]);
    expect(webhookCustomerIds({ ...event, app_id: 'other' }, rc)).toEqual([]);
    vi.stubEnv('REVENUECAT_IOS_PUBLIC_KEY', '');
    expect(revenueCatConfig()).toBeNull();
  });
});

describe('USDC transfer validation', () => {
  const amount = PREMIUM_PLANS.year.usdcAtomic;
  const order: PaymentOrderDocument = {
    _id: 'order', userId: 'account', provider: 'usdc', currency: 'USDC', status: 'pending', plan: 'year',
    amount, createdAt: now, expiresAt: new Date(now.getTime() + 900_000), payer: 'payer', recipient: 'merchant',
    reference: 'reference', memo: 'whoaped:order', sourceTokenAccount: 'payer-usdc', destinationTokenAccount: 'merchant-usdc',
  };
  const tx: PaymentTransaction = {
    blockTime: (now.getTime() + 1000) / 1000,
    transaction: { signatures: ['sig'], message: {
      accountKeys: [{ pubkey: 'payer', signer: true }, { pubkey: 'merchant-usdc', signer: false }, { pubkey: 'reference', signer: false }],
      instructions: [
        { programId: TOKEN_PROGRAM, parsed: { type: 'transferChecked', info: {
          mint: USDC_MINT, source: 'payer-usdc', destination: 'merchant-usdc', authority: 'payer', tokenAmount: { amount: String(amount), decimals: 6 },
        } } },
        { programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', parsed: 'whoaped:order' },
      ],
    } },
    meta: { err: null, postTokenBalances: [{ accountIndex: 1, mint: USDC_MINT, owner: 'merchant', uiTokenAmount: { amount: String(amount), decimals: 6 } }] },
  };
  it('accepts the exact payment and rejects differences in amount, owner, reference, or time', () => {
    expect(validateUsdcPayment(order, 'sig', tx)).toBe(true);
    expect(validateUsdcPayment({ ...order, amount: amount + 1 }, 'sig', tx)).toBe(false);
    expect(validateUsdcPayment({ ...order, recipient: 'other' }, 'sig', tx)).toBe(false);
    expect(validateUsdcPayment({ ...order, reference: 'other' }, 'sig', tx)).toBe(false);
    expect(validateUsdcPayment(order, 'sig', { ...tx, blockTime: order.expiresAt.getTime() / 1000 + 1 })).toBe(false);
    expect(validateUsdcPayment(order, 'other-sig', tx)).toBe(false);
  });
});
