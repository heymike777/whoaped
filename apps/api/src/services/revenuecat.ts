import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { collections } from '../db.js';
import { withAccountMutation } from './accounts.js';
import { refreshPaidTrackingPolicy } from './rate-limits.js';

const provider = 'revenuecat-ios';
const rcId = /^wa_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const rowId = (id: string) => `${provider}:${id}`;

export function revenueCatConfig() {
  const sdkKey = process.env.REVENUECAT_IOS_PUBLIC_KEY?.trim();
  const secret = process.env.REVENUECAT_SECRET_KEY?.trim();
  const webhook = process.env.REVENUECAT_WEBHOOK_SECRET?.trim();
  const month = process.env.REVENUECAT_IOS_MONTH_PRODUCT?.trim();
  const year = process.env.REVENUECAT_IOS_YEAR_PRODUCT?.trim();
  if (!sdkKey?.startsWith('appl_') || !secret?.startsWith('sk_')
    || !webhook || webhook.length < 24 || !month || !year || month === year || !process.env.REVENUECAT_IOS_APP_ID) return null;
  return { sdkKey, secret, webhook, products: { month, year },
    entitlement: process.env.REVENUECAT_PRO_ENTITLEMENT?.trim() || 'pro',
    appId: process.env.REVENUECAT_IOS_APP_ID,
    sandboxOnly: process.env.REVENUECAT_SANDBOX_ONLY === 'true',
    salesEnabled: process.env.PRO_IOS_ENABLED === 'true',
  };
}
type Config = NonNullable<ReturnType<typeof revenueCatConfig>>;

export async function revenueCatCustomer(userId: string, config: Config) {
  return withAccountMutation(userId, async (db, session, canonical) => {
    let row = await db.accountEntitlements.findOne({ userId: canonical, provider }, { session, sort: { createdAt: 1, _id: 1 } });
    if (!row) {
      const externalId = `wa_${randomUUID()}`;
      const createdAt = new Date();
      row = { _id: rowId(externalId), provider, externalId, userId: canonical, feature: 'premium', revokedAt: createdAt, createdAt };
      await db.accountEntitlements.insertOne(row, { session });
    }
    return { appUserId: row.externalId, sdkKey: config.sdkKey, products: config.products, salesEnabled: config.salesEnabled };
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

export function verifiedAppleExpiry(input: unknown, config: Pick<Config, 'products' | 'entitlement' | 'sandboxOnly'>) {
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
  const db = await collections();
  const row = await db.accountEntitlements.findOne({ _id: rowId(appUserId), provider });
  if (!row) return null;
  const response = await fetch(`https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(appUserId)}`, {
    headers: { Authorization: `Bearer ${config.secret}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error('RevenueCat customer lookup failed');
  const { checkedAt, expiresAt } = verifiedAppleExpiry(await response.json(), config);
  return withAccountMutation(row.userId, async (database, session, canonical) => {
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

export function webhookCustomerIds(event: z.infer<typeof revenueCatWebhookSchema>['event'], config: Config) {
  if (event.app_id !== config.appId || event.type === 'TEST'
    || (event.environment && event.environment !== (config.sandboxOnly ? 'SANDBOX' : 'PRODUCTION'))) return [];
  return [...new Set([event.app_user_id, event.original_app_user_id, ...event.aliases, ...event.transferred_from, ...event.transferred_to])]
    .filter((id): id is string => Boolean(id && rcId.test(id)));
}
