import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { APPLE_PRODUCTION_PROVIDER, APPLE_SANDBOX_PROVIDER, appleSandboxAllowed, appleSandboxConfigured } from '../config/revenuecat.js';
import { collections } from '../db.js';
import { withAccountMutation } from './accounts.js';
import { refreshPaidTrackingPolicy } from './rate-limits.js';

const rcId = /^wa_(sb_)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const isSandboxId = (id: string) => id.startsWith('wa_sb_');
const providerFor = (sandbox: boolean) => sandbox ? APPLE_SANDBOX_PROVIDER : APPLE_PRODUCTION_PROVIDER;
const rowId = (provider: string, id: string) => `${provider}:${id}`;

export function revenueCatConfig() {
  const sdkKey = process.env.REVENUECAT_IOS_PUBLIC_KEY?.trim();
  const rawSecret = process.env.REVENUECAT_SECRET_KEY?.trim();
  const rawWebhook = process.env.REVENUECAT_WEBHOOK_SECRET?.trim();
  const secret = rawSecret?.startsWith('sk_') ? rawSecret : null;
  const webhook = rawWebhook && rawWebhook.length >= 24 ? rawWebhook : null;
  const sandboxEnabled = appleSandboxConfigured();
  const month = process.env.REVENUECAT_IOS_MONTH_PRODUCT?.trim();
  const year = process.env.REVENUECAT_IOS_YEAR_PRODUCT?.trim();
  if (!sdkKey?.startsWith('appl_') || (!sandboxEnabled && (!secret || !webhook))
    || !month || !year || month === year || !process.env.REVENUECAT_IOS_APP_ID) return null;
  return { sdkKey, secret, webhook, products: { month, year },
    entitlement: process.env.REVENUECAT_PRO_ENTITLEMENT?.trim() || 'pro',
    appId: process.env.REVENUECAT_IOS_APP_ID,
    sandboxEnabled,
    salesEnabled: Boolean(secret && webhook && process.env.PRO_IOS_ENABLED === 'true'),
  };
}
type Config = NonNullable<ReturnType<typeof revenueCatConfig>>;

export async function revenueCatCustomer(userId: string, config: Config) {
  // The HTTP session already resolved its canonical owner. During a closed beta, other users
  // bypass even the account lock and no customer or entitlement records are written for them.
  if (!appleSandboxAllowed(userId) && !config.salesEnabled) {
    if (!config.secret || !config.webhook) return null;
    const db = await collections();
    if (!await db.accountEntitlements.findOne({ userId, provider: APPLE_PRODUCTION_PROVIDER }, { projection: { _id: 1 } })) return null;
  }
  return withAccountMutation(userId, async (db, session, canonical) => {
    const sandbox = appleSandboxAllowed(canonical);
    const provider = providerFor(sandbox);
    let row = await db.accountEntitlements.findOne({ userId: canonical, provider }, { session, sort: { createdAt: 1, _id: 1 } });
    const salesEnabled = sandbox || config.salesEnabled;
    if (!salesEnabled && (!row || !config.secret || !config.webhook)) return null;
    if (!row) {
      const externalId = `wa_${sandbox ? 'sb_' : ''}${randomUUID()}`;
      const createdAt = new Date();
      row = { _id: rowId(provider, externalId), provider, externalId, userId: canonical, feature: 'premium', revokedAt: createdAt, createdAt };
      await db.accountEntitlements.insertOne(row, { session });
    }
    return { appUserId: row.externalId, sdkKey: config.sdkKey, products: config.products, salesEnabled };
  });
}

const date = z.iso.datetime({ offset: true });
const customerInfo = z.object({
  request_date_ms: z.number().int().positive(),
  subscriber: z.object({
    entitlements: z.record(z.string(), z.object({ product_identifier: z.string(), expires_date: date.nullable() })),
    subscriptions: z.record(z.string(), z.object({
      expires_date: date.nullable(),
      grace_period_expires_date: date.nullable().optional(),
      refunded_at: date.nullable().optional(),
      is_sandbox: z.boolean(),
      store: z.string(),
    })),
  }),
});

export function verifiedAppleExpiry(input: unknown, config: Pick<Config, 'products' | 'entitlement'> & { sandboxOnly: boolean }) {
  const result = customerInfo.parse(input);
  const checkedAt = new Date(result.request_date_ms);
  if (!Number.isFinite(checkedAt.getTime())) throw new Error('Invalid RevenueCat response timestamp');
  const grant = result.subscriber.entitlements[config.entitlement];
  if (!grant?.expires_date || !Object.values(config.products).includes(grant.product_identifier)) return { checkedAt, expiresAt: null };
  const subscription = result.subscriber.subscriptions[grant.product_identifier];
  if (!subscription?.expires_date || subscription.store !== 'app_store' || subscription.is_sandbox !== config.sandboxOnly || subscription.refunded_at) {
    return { checkedAt, expiresAt: null };
  }
  const expiry = Math.min(Date.parse(grant.expires_date), Date.parse(subscription.expires_date));
  const usableUntil = Math.max(expiry, subscription.grace_period_expires_date ? Date.parse(subscription.grace_period_expires_date) : 0);
  return { checkedAt, expiresAt: usableUntil > checkedAt.getTime() ? new Date(usableUntil) : null };
}

export async function syncRevenueCatCustomer(appUserId: string, config: Config) {
  if (!rcId.test(appUserId)) return null;
  const sandbox = isSandboxId(appUserId);
  const provider = providerFor(sandbox);
  // This read-only v1 lookup supports the app-specific SDK key. Use it only for the closed sandbox;
  // the production subscription path continues to require the server-side secret.
  const key = sandbox ? config.sdkKey : config.secret;
  if (!key || (sandbox && !config.sandboxEnabled)) return null;
  const db = await collections();
  const row = await db.accountEntitlements.findOne({ _id: rowId(provider, appUserId), provider });
  if (!row || (sandbox && !appleSandboxAllowed(row.userId))) return null;
  const response = await fetch(`https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(appUserId)}`, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error('RevenueCat customer lookup failed');
  const { checkedAt, expiresAt } = verifiedAppleExpiry(await response.json(), { ...config, sandboxOnly: sandbox });
  return withAccountMutation(row.userId, async (database, session, canonical) => {
    if (sandbox && (canonical !== row.userId || !appleSandboxAllowed(canonical))) return null;
    const now = new Date();
    const write = await database.accountEntitlements.updateOne({
      _id: row._id, userId: canonical, provider,
      $or: [{ providerCheckedAt: { $exists: false } }, { providerCheckedAt: { $lt: checkedAt } }],
    }, expiresAt ? {
      $set: { expiresAt, providerCheckedAt: checkedAt }, $unset: { revokedAt: '' },
    } : {
      $set: { revokedAt: now, providerCheckedAt: checkedAt }, $unset: { expiresAt: '' },
    }, { session });
    if (write.modifiedCount) await refreshPaidTrackingPolicy(database, session, canonical, now);
    const active = await database.accountEntitlements.findOne({
      _id: row._id, userId: canonical, provider, revokedAt: { $exists: false }, expiresAt: { $gt: now },
    }, { session, projection: { _id: 1 } });
    return { appleActive: active !== null };
  }, () => null);
}

export const revenueCatWebhookSchema = z.object({ event: z.object({
  app_id: z.string().optional(), type: z.string(), environment: z.string().optional(),
  app_user_id: z.string().optional(), original_app_user_id: z.string().optional(),
  aliases: z.array(z.string()).max(100).default([]),
  transferred_from: z.array(z.string()).max(100).default([]), transferred_to: z.array(z.string()).max(100).default([]),
}) });

export function webhookCustomerIds(event: z.infer<typeof revenueCatWebhookSchema>['event'], config: Pick<Config, 'appId' | 'sandboxEnabled'>) {
  if (event.app_id !== config.appId || event.type === 'TEST'
    || (event.environment && event.environment !== 'SANDBOX' && event.environment !== 'PRODUCTION')) return [];
  return [...new Set([event.app_user_id, event.original_app_user_id, ...event.aliases, ...event.transferred_from, ...event.transferred_to])]
    .filter((id): id is string => {
      if (!id || !rcId.test(id)) return false;
      if (isSandboxId(id)) return config.sandboxEnabled && event.environment !== 'PRODUCTION';
      return event.environment !== 'SANDBOX';
    });
}
