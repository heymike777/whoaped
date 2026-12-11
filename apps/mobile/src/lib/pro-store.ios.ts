import Purchases, { type PurchasesPackage } from 'react-native-purchases';
import { getIosProCheckout, syncIosPro, type PremiumPlanId } from '../api/client';
import type { ProStore } from './pro-purchase-types';

let configuredKey: string | null = null;

function wasCancelled(error: unknown) {
  return typeof error === 'object' && error !== null && 'userCancelled' in error && error.userCancelled === true;
}

export async function loadProStore(): Promise<ProStore | null> {
  const config = await getIosProCheckout();
  if (!config.available) return null;
  const { appUserId } = config;
  if (!configuredKey) {
    Purchases.configure({ apiKey: config.sdkKey, appUserID: config.appUserId });
    configuredKey = config.sdkKey;
  } else {
    if (configuredKey !== config.sdkKey) throw new Error('Reopen WhoAped to refresh the App Store connection.');
    if (await Purchases.getAppUserID() !== config.appUserId) await Purchases.logIn(config.appUserId);
  }
  // Keep restore available even if StoreKit offerings are temporarily unavailable.
  const offering = config.salesEnabled ? (await Purchases.getOfferings().catch(() => null))?.current : null;
  const packages = new Map<PremiumPlanId, PurchasesPackage>();
  for (const id of ['month', 'year'] as const) {
    const item = offering?.availablePackages.find(entry => entry.product.identifier === config.products[id]
      && entry.product.subscriptionPeriod === (id === 'month' ? 'P1M' : 'P1Y'));
    if (item) packages.set(id, item);
  }
  async function ensureSameCustomer(buying = false) {
    const current = await getIosProCheckout();
    if (!current.available || current.appUserId !== appUserId || await Purchases.getAppUserID() !== appUserId) {
      throw new Error('Your WhoAped account changed. Reopen Settings and try again.');
    }
    if (buying && !current.salesEnabled) throw new Error('New App Store subscriptions are currently unavailable.');
  }
  async function checkAccess() {
    return (await syncIosPro(appUserId)).appleActive;
  }
  return {
    method: 'app-store',
    plans: [...packages].map(([id, item]) => ({
      id, title: id === 'month' ? 'Monthly' : 'Yearly',
      price: `${item.product.priceString} / ${id === 'month' ? 'month' : 'year'}`,
    })),
    async purchase(id) {
      const item = packages.get(id);
      if (!item) throw new Error('This subscription is unavailable from the App Store.');
      await ensureSameCustomer(true);
      try { await Purchases.purchasePackage(item); }
      catch (error) { if (wasCancelled(error)) return 'cancelled'; throw error; }
      return await checkAccess().catch(() => false) ? 'confirmed' : 'pending';
    },
    async restore() {
      await ensureSameCustomer();
      await Purchases.restorePurchases();
      return checkAccess();
    },
    async check() { return await checkAccess() ? 'confirmed' : 'none'; },
  };
}
