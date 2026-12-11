import AsyncStorage from '@react-native-async-storage/async-storage';
import Config from 'react-native-config';
import { SolanaMobileWalletAdapterProtocolErrorCode } from '@solana-mobile/mobile-wallet-adapter-protocol';
import {
  confirmUsdcPayment, getBillingCatalog, getPaymentStatus, PENDING_PREMIUM_PAYMENT_KEY,
} from '../api/client';
import type { ProStore } from './pro-purchase-types';
import { purchaseUsdc } from './usdc-wallet.android';

export async function loadProStore(): Promise<ProStore | null> {
  if (Config.WHOAPED_DAPP_STORE !== 'true') return null;
  const catalog = await getBillingCatalog();
  const pendingOrder = await AsyncStorage.getItem(PENDING_PREMIUM_PAYMENT_KEY);
  if (!catalog.usdcAvailable && !pendingOrder) return null;
  return {
    method: 'usdc',
    plans: catalog.plans.map(plan => ({ id: plan.id, title: plan.id === 'month' ? '30 days' : '365 days', price: `${plan.usdc} USDC` })),
    async purchase(id) {
      if (await AsyncStorage.getItem(PENDING_PREMIUM_PAYMENT_KEY)) throw new Error('Check the existing payment before buying again.');
      const plan = catalog.plans.find(item => item.id === id);
      if (!plan) throw new Error('This PRO plan is unavailable.');
      const result = await purchaseUsdc(id, plan.usdc, order => AsyncStorage.setItem(PENDING_PREMIUM_PAYMENT_KEY, order.id)).catch(async error => {
        if (typeof error === 'object' && error && 'code' in error
          && error.code === SolanaMobileWalletAdapterProtocolErrorCode.ERROR_NOT_SIGNED) {
          await AsyncStorage.removeItem(PENDING_PREMIUM_PAYMENT_KEY);
          return null;
        }
        throw error;
      });
      if (!result) return 'cancelled';
      const status = await confirmUsdcPayment(result.orderId, result.signature);
      if (status.status !== 'paid') return 'pending';
      await AsyncStorage.removeItem(PENDING_PREMIUM_PAYMENT_KEY);
      return 'confirmed';
    },
    async check() {
      const orderId = await AsyncStorage.getItem(PENDING_PREMIUM_PAYMENT_KEY);
      if (!orderId) return 'none';
      const status = await getPaymentStatus(orderId);
      if (status.status === 'pending') return 'pending';
      await AsyncStorage.removeItem(PENDING_PREMIUM_PAYMENT_KEY);
      return status.status === 'paid' ? 'confirmed' : 'expired';
    },
  };
}
