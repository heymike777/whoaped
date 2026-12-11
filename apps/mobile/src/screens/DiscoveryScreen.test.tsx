import TestRenderer, { act } from 'react-test-renderer';
import { FlatList, TextInput, type FlatListProps } from 'react-native';

import * as api from '../api/client';
import type { Wallet } from '../types';
import { DiscoveryScreen } from './DiscoveryScreen';

jest.mock('../api/client', () => ({ getDiscoveryProfiles: jest.fn(), getWallets: jest.fn(), addWallet: jest.fn() }));
jest.mock('../components/Shimmer', () => ({ ShimmerBlock: () => null, ShimmerGroup: ({ children }: { children: React.ReactNode }) => children }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
jest.mock('../themeContext', () => ({ useThemedStyles: (factory: any) => ({ colors: require('../theme').lightColors, styles: factory(require('../theme').lightColors) }) }));
jest.mock('lucide-react-native', () => ({ ArrowUpRight: () => null, Search: () => null, X: () => null }));
jest.mock('react-native/Libraries/Lists/FlatList', () => {
  const React = require('react') as typeof import('react');
  return { __esModule: true, default: function MockFlatList({ data, keyExtractor, renderItem, ListHeaderComponent }: FlatListProps<api.DiscoveryProfile>) {
    return <>{React.isValidElement(ListHeaderComponent) ? ListHeaderComponent : null}{Array.from(data ?? []).map((item, index) =>
      <React.Fragment key={keyExtractor?.(item, index)}>{renderItem?.({ item, index, separators: { highlight() {}, unhighlight() {}, updateProps() {} } })}</React.Fragment>,
    )}</>;
  } };
});

const mock = api as jest.Mocked<typeof api>;
const profile = { address: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusV3if', name: 'Trader One', twitter: 'https://x.com/traderone', telegram: null };
const other = { address: 'So11111111111111111111111111111111111111112', name: 'Trader Two', twitter: null, telegram: null };
const page = (data: api.DiscoveryProfile[], nextOffset: number | null = null): api.DiscoveryPage => ({ data, nextOffset, total: data.length + (nextOffset === null ? 0 : 1), source: 'Kolscan', importedAt: '' });

describe('DiscoveryScreen', () => {
  let root: TestRenderer.ReactTestRenderer | undefined;
  const advance = async (ms: number) => { await act(async () => { jest.advanceTimersByTime(ms); }); };
  const mount = async () => { await act(async () => { root = TestRenderer.create(<DiscoveryScreen />); }); await advance(0); };
  const button = (label: string) => root!.root.findAll(node => node.props.accessibilityLabel === label && typeof node.props.onPress === 'function')[0];

  beforeEach(() => {
    mock.getDiscoveryProfiles.mockReset();
    mock.getWallets.mockReset();
    mock.addWallet.mockReset();
    jest.useFakeTimers();
    mock.getWallets.mockResolvedValue([]);
  });
  afterEach(() => { act(() => root?.unmount()); root = undefined; jest.useRealTimers(); });

  it('does not track a listed profile until the user taps Track', async () => {
    mock.getDiscoveryProfiles.mockResolvedValue(page([profile]));
    mock.addWallet.mockResolvedValue({ address: profile.address } as Wallet);
    await mount();
    expect(root!.root.findByType(FlatList).props.data).toEqual([profile]);
    expect(mock.addWallet).not.toHaveBeenCalled();
    await act(async () => { await button('Track Trader One').props.onPress(); });
    expect(mock.addWallet).toHaveBeenCalledWith({ name: profile.name, address: profile.address, chain: 'solana' });
    expect(button('Trader One already tracked')?.props.disabled).toBe(true);
  });

  it('ignores a page from the old search after a newer query is entered', async () => {
    let resolveOldPage!: (result: api.DiscoveryPage) => void;
    mock.getDiscoveryProfiles.mockResolvedValueOnce(page([profile], 1))
      .mockReturnValueOnce(new Promise(resolve => { resolveOldPage = resolve; }))
      .mockResolvedValueOnce(page([other]));
    await mount();
    await act(async () => { root!.root.findByType(FlatList).props.onEndReached(); });
    expect(mock.getDiscoveryProfiles).toHaveBeenLastCalledWith('', 1);
    await act(async () => { root!.root.findByType(TextInput).props.onChangeText('@tradertwo'); });
    await advance(250);
    expect(mock.getDiscoveryProfiles).toHaveBeenLastCalledWith('@tradertwo');
    await act(async () => { resolveOldPage(page([profile])); });
    expect(root!.root.findByType(FlatList).props.data).toEqual([other]);
  });
});
