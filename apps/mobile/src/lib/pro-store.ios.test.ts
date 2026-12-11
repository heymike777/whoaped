import Purchases from 'react-native-purchases';
import { getIosProCheckout, syncIosPro } from '../api/client';
import { loadProStore } from './pro-store.ios';

jest.mock('react-native-purchases', () => ({
  configure: jest.fn(), getAppUserID: jest.fn(), logIn: jest.fn(), getOfferings: jest.fn(),
  purchasePackage: jest.fn(), restorePurchases: jest.fn(),
}));
jest.mock('../api/client', () => ({ getIosProCheckout: jest.fn(), syncIosPro: jest.fn() }));

const config = {
  available: true as const, sdkKey: 'appl_test', salesEnabled: true, appUserId: 'wa_account',
  products: { month: 'pro.month', year: 'pro.year' },
};
const moon = { product: { identifier: 'pro.month', priceString: '$9.00', subscriptionPeriod: 'P1M' } };
const year = { product: { identifier: 'pro.year', priceString: 'PLN 399.99', subscriptionPeriod: 'P1Y' } };
const other = { product: { identifier: 'unrelated', priceString: '$199.00', subscriptionPeriod: 'P1M' } };
const mock = Purchases as jest.Mocked<typeof Purchases>;

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(getIosProCheckout).mockResolvedValue(config);
  jest.mocked(syncIosPro).mockResolvedValue({ appleActive: false });
  mock.getAppUserID.mockResolvedValue(config.appUserId);
  mock.getOfferings.mockResolvedValue({ current: { availablePackages: [moon, year, other] }, all: {} } as unknown as Awaited<ReturnType<typeof Purchases.getOfferings>>);
});

it('lists only the configured subscriptions at localized StoreKit prices', async () => {
  expect((await loadProStore())?.plans).toEqual([
    { id: 'month', title: 'Monthly', price: '$9.00 / month' },
    { id: 'year', title: 'Yearly', price: 'PLN 399.99 / year' },
  ]);
});

it('waits for the server to confirm access and treats a user cancellation quietly', async () => {
  const store = (await loadProStore())!;
  mock.purchasePackage.mockRejectedValueOnce({ userCancelled: true });
  await expect(store.purchase('month')).resolves.toBe('cancelled');
  expect(syncIosPro).not.toHaveBeenCalled();
  await expect(store.purchase('month')).resolves.toBe('pending');
  expect(syncIosPro).toHaveBeenLastCalledWith(config.appUserId);
  jest.mocked(syncIosPro).mockResolvedValue({ appleActive: true });
  await expect(store.restore?.()).resolves.toBe(true);
});

it('keeps restore available when sales are paused and blocks purchases on an account change', async () => {
  jest.mocked(getIosProCheckout).mockResolvedValue({ ...config, salesEnabled: false });
  const paused = (await loadProStore())!;
  expect(paused.plans).toHaveLength(0);
  expect(paused.restore).toBeDefined();
  jest.mocked(getIosProCheckout).mockResolvedValue(config);
  const store = (await loadProStore())!;
  jest.mocked(getIosProCheckout).mockResolvedValue({ ...config, appUserId: 'new_account' });
  await expect(store.purchase('year')).rejects.toThrow('account changed');
  expect(mock.purchasePackage).not.toHaveBeenCalled();
});
