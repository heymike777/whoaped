import AsyncStorage from '@react-native-async-storage/async-storage';
import Config from 'react-native-config';
import { confirmUsdcPayment, getBillingCatalog, getPaymentStatus } from '../api/client';
import { loadProStore } from './pro-store.android';
import { purchaseUsdc } from './usdc-wallet.android';

jest.mock('react-native-config', () => ({}));
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(), setItem: jest.fn(), removeItem: jest.fn(),
}));
jest.mock('@solana-mobile/mobile-wallet-adapter-protocol', () => ({
  SolanaMobileWalletAdapterProtocolErrorCode: { ERROR_NOT_SIGNED: -3 },
}));
jest.mock('../api/client', () => ({
  getBillingCatalog: jest.fn(), getPaymentStatus: jest.fn(), confirmUsdcPayment: jest.fn(),
  PENDING_PREMIUM_PAYMENT_KEY: 'pending',
}));
jest.mock('./usdc-wallet.android', () => ({ purchaseUsdc: jest.fn() }));

const checkout = { id: 'order', amount: 90, mint: 'usdc', recipient: 'merchant', reference: 'ref', transaction: 'wire', expiresAt: '2027-01-01' };

beforeEach(() => {
  jest.clearAllMocks();
  Config.WHOAPED_DAPP_STORE = 'true';
  jest.mocked(AsyncStorage.getItem).mockResolvedValue(null);
  jest.mocked(getBillingCatalog).mockResolvedValue({
    plans: [{ id: 'year', label: '365 days', days: 365, usdc: 90 }], usdcAvailable: true,
    premium: { active: false, expiresAt: null }, terms: '', termsVersion: '',
  });
});

it('does not expose checkout outside the dApp Store configuration', async () => {
  Config.WHOAPED_DAPP_STORE = 'false';
  await expect(loadProStore()).resolves.toBeNull();
  expect(getBillingCatalog).not.toHaveBeenCalled();
});

it('preserves the pending order before calling the wallet and blocks repeat payment', async () => {
  const store = (await loadProStore())!;
  jest.mocked(purchaseUsdc).mockImplementationOnce(async (plan, amount, onOrder) => {
    expect([plan, amount]).toEqual(['year', 90]);
    await onOrder(checkout);
    expect(AsyncStorage.setItem).toHaveBeenCalledWith('pending', 'order');
    return { orderId: 'order', signature: 'sig' };
  });
  jest.mocked(confirmUsdcPayment).mockResolvedValue({ id: 'order', status: 'pending', premiumUntil: null });
  await expect(store.purchase('year')).resolves.toBe('pending');
  jest.mocked(AsyncStorage.getItem).mockResolvedValue('order');
  await expect(store.purchase('year')).rejects.toThrow('existing payment');
  jest.mocked(getPaymentStatus).mockResolvedValue({ id: 'order', status: 'paid', premiumUntil: null });
  await expect(store.check()).resolves.toBe('confirmed');
  expect(AsyncStorage.removeItem).toHaveBeenCalledWith('pending');
});

it('only clears a rejected wallet attempt when it was explicitly not signed', async () => {
  const store = (await loadProStore())!;
  jest.mocked(purchaseUsdc).mockRejectedValueOnce(new Error('Connection closed'));
  await expect(store.purchase('year')).rejects.toThrow('Connection closed');
  expect(AsyncStorage.removeItem).not.toHaveBeenCalled();
  jest.mocked(purchaseUsdc).mockRejectedValueOnce({ code: -3 });
  await expect(store.purchase('year')).resolves.toBe('cancelled');
  expect(AsyncStorage.removeItem).toHaveBeenCalledWith('pending');
});
