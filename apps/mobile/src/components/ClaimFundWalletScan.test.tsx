import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { Text } from 'react-native';

import { claimFundWallets, scanClaimFund } from '../lib/claimFundScan';
import type { Wallet } from '../types';
import { ClaimFundWalletScan } from './ClaimFundWalletScan';

jest.mock('@react-native-async-storage/async-storage', () => require('@react-native-async-storage/async-storage/jest/async-storage-mock'));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('lucide-react-native', () => ({ ScanSearch: () => null, X: () => null }));
jest.mock('../lib/claimFundScan', () => ({ claimFundWallets: jest.fn(), scanClaimFund: jest.fn(), formatClaimFundAsset: jest.fn() }));

const wallet: Wallet = {
  id: 'one', address: 'Bow1CGKGDB9mNxeWdw85E2aCthQ1oZX4oFEe7fYT17ew', name: 'Main',
  status: 'active', chain: 'solana', createdAt: '', transactionCount24h: 0,
};
const other = { ...wallet, id: 'two', name: 'Second', address: '11111111111111111111111111111111' };

function text(node: ReactTestInstance) {
  return node.findAllByType(Text).flatMap(item => [item.props.children].flat()).join(' ');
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
