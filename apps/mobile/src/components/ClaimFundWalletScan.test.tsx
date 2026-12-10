/** @jest-environment-options {"customExportConditions":["node","node-addons"]} */
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { Text } from 'react-native';

import { claimFundWallets, scanClaimFund } from '../lib/claimFundScan';
import type { Wallet } from '../types';
import { ClaimFundWalletScan } from './ClaimFundWalletScan';

jest.mock('@react-native-async-storage/async-storage', () => require('@react-native-async-storage/async-storage/jest/async-storage-mock'));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('lucide-react-native', () => ({ ScanSearch: () => null, X: () => null }));
jest.mock('../lib/claimFundScan', () => ({
  ...jest.requireActual('../lib/claimFundScan'), claimFundWallets: jest.fn(), scanClaimFund: jest.fn(),
}));

const wallet: Wallet = {
  id: 'one', address: 'Bow1CGKGDB9mNxeWdw85E2aCthQ1oZX4oFEe7fYT17ew', name: 'Main',
  status: 'active', chain: 'solana', createdAt: '', transactionCount24h: 0,
};
const other = { ...wallet, id: 'two', name: 'Second', address: '11111111111111111111111111111111' };

function text(node: ReactTestInstance) {
  return node.findAllByType(Text).flatMap(item => [item.props.children].flat()).join(' ').replace(/\s+/g, ' ');
}

it('guards the start button and shows each wallet result before the entire scan ends', async () => {
  let renderer!: TestRenderer.ReactTestRenderer;
  let release!: () => void;
  jest.mocked(claimFundWallets).mockReturnValue([wallet, other]);
  jest.mocked(scanClaimFund).mockImplementation((_wallets, signal, callbacks) => new Promise(resolve => {
    release = () => resolve();
    expect(signal.aborted).toBe(false);
    callbacks.onWallet({ wallet, status: 'partial', positions: [],
      warnings: [], sources: [{ name: 'orca', status: 'unavailable' }] });
    callbacks.onProgress({ current: other, index: 1, phase: 'rate-limited' });
  }));
  act(() => { renderer = TestRenderer.create(<ClaimFundWalletScan wallets={[wallet, other]} />); });
  const control = (label: string) => renderer.root.findAll(node => typeof node.props.onPress === 'function'
    && (node.props.accessibilityLabel === label || text(node).trim() === label))[0];
  try {
    const start = control('Check all wallets on claim.fund');
    act(() => { start.props.onPress(); start.props.onPress(); });
    expect(scanClaimFund).toHaveBeenCalledTimes(1);
    expect(control('Check all wallets on claim.fund').props.disabled).toBe(true);
    expect(text(renderer.root)).toContain('Partial result');
    expect(text(renderer.root)).toContain('This does not mean there are no claims.');
    expect(text(renderer.root)).toContain('Waiting for Claim Fund’s rate limit');
    act(() => control('Stop scan').props.onPress());
    expect(jest.mocked(scanClaimFund).mock.calls[0][1].aborted).toBe(true);
    await act(async () => release());
    expect(text(renderer.root)).toContain('Scan stopped');
  } finally {
    act(() => renderer.unmount());
  }
});

it('shows per-token totals, ranks wallets by the selected token and hides only confirmed empty wallets', async () => {
  const empty = { ...wallet, name: 'Empty wallet', address: 'empty' };
  const failed = { ...wallet, name: 'Unavailable wallet', address: 'failed' };
  const partial = { ...wallet, name: 'Incomplete wallet', address: 'partial' };
  const sol = { mint: 'So11111111111111111111111111111111111111112', symbol: 'SOL', decimals: 9 };
  const bonk = { mint: 'bonk', symbol: 'BONK', decimals: 0 };
  jest.mocked(claimFundWallets).mockReturnValue([wallet, other, empty, failed, partial]);
  jest.mocked(scanClaimFund).mockImplementation(async (_wallets, _signal, { onWallet }) => {
    const meta = { warnings: [], sources: [] };
    const position = { key: 'id', protocol: 'Pump.fun', title: 'Fees' };
    onWallet({ ...meta, wallet, status: 'complete', positions: [
      { ...position, assets: [{ ...sol, raw: '1000000000' }], rewardAssets: [{ ...bonk, raw: '30' }] },
    ] });
    onWallet({ ...meta, wallet: other, status: 'complete', positions: [
      { ...position, assets: [{ ...sol, raw: '2000000000' }], rewardAssets: [{ ...bonk, raw: '10' }] },
    ] });
    onWallet({ ...meta, wallet: empty, status: 'complete', positions: [] });
    onWallet({ ...meta, wallet: failed, status: 'failed', positions: [] });
    onWallet({ ...meta, wallet: partial, status: 'partial', positions: [] });
  });
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => { renderer = TestRenderer.create(<ClaimFundWalletScan wallets={[wallet, other, empty, failed, partial]} />); });
  const button = (label: string) => renderer.root.findAll(node => typeof node.props.onPress === 'function' &&
    (node.props.accessibilityLabel === label || text(node).trim() === label))[0];
  try {
    await act(async () => button('Check all wallets on claim.fund').props.onPress());
    expect(text(renderer.root)).toContain('Total unclaimed found');
    expect(text(renderer.root)).toContain('2 positions across 2 wallets');
    expect(text(renderer.root)).toContain('3 SOL');
    expect(text(renderer.root)).toContain('40 BONK');
    expect(text(renderer.root)).toContain('Empty wallet');
    act(() => button('Sort by SOL').props.onPress());
    expect(text(renderer.root).indexOf('Second')).toBeLessThan(text(renderer.root).indexOf('Main'));
    act(() => button('Sort by BONK').props.onPress());
    expect(text(renderer.root).indexOf('Main')).toBeLessThan(text(renderer.root).indexOf('Second'));
    act(() => button('Hide empty wallets').props.onPress());
    expect(text(renderer.root)).not.toContain('Empty wallet');
    expect(text(renderer.root)).toContain('Unavailable wallet');
    expect(text(renderer.root)).toContain('Incomplete wallet');
    expect(text(renderer.root)).toContain('1 wallet hidden');
    expect(text(renderer.root)).toContain('40 BONK');
  } finally {
    act(() => renderer.unmount());
  }
});
