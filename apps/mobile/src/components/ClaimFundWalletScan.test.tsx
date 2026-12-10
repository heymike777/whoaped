/** @jest-environment-options {"customExportConditions":["node","node-addons"]} */
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { Text } from 'react-native';

import { claimFundWallets, scanClaimFund, type ClaimWalletResult } from '../lib/claimFundScan';
import type { Wallet } from '../types';
import { ClaimFundWalletScan } from './ClaimFundWalletScan';

jest.mock('@react-native-async-storage/async-storage', () => require('@react-native-async-storage/async-storage/jest/async-storage-mock'));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('lucide-react-native', () => ({ RotateCw: () => null, ScanSearch: () => null, X: () => null }));
jest.mock('../lib/claimFundScan', () => ({
  ...jest.requireActual('../lib/claimFundScan'), claimFundWallets: jest.fn(), scanClaimFund: jest.fn(),
}));

const wallet: Wallet = {
  id: 'one', address: 'Bow1CGKGDB9mNxeWdw85E2aCthQ1oZX4oFEe7fYT17ew', name: 'Main',
  status: 'active', chain: 'solana', createdAt: '', transactionCount24h: 0,
};
const other = { ...wallet, id: 'two', name: 'Second', address: '11111111111111111111111111111111' };

beforeEach(() => {
  jest.mocked(claimFundWallets).mockReset();
  jest.mocked(scanClaimFund).mockReset();
});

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

function fixtureResult(wallet: Wallet, status: ClaimWalletResult['status'], raw?: string): ClaimWalletResult {
  return { wallet, status, warnings: [], sources: [], positions: raw ? [{
    key: 'fee', protocol: 'Pump.fun', title: 'Creator fee', rewardAssets: [],
    assets: [{ mint: 'So11111111111111111111111111111111111111112', symbol: 'SOL', decimals: 9, raw }],
  }] : [] };
}

it('shows recoverable Candy Machine SOL separately and includes it exactly once in the total', async () => {
  jest.mocked(claimFundWallets).mockReturnValue([wallet]);
  jest.mocked(scanClaimFund).mockImplementationOnce(async (_wallets, _signal, { onWallet }) => {
    const result = fixtureResult(wallet, 'complete', '1000000000');
    onWallet({ ...result, positions: [...result.positions, {
      ...result.positions[0], key: 'candy-machine:example', kind: 'candy-machine', protocol: 'Metaplex', title: 'Candy Machine v2',
      assets: [{ ...result.positions[0].assets[0], raw: '500000000' }],
    }] });
  });
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => { renderer = TestRenderer.create(<ClaimFundWalletScan wallets={[wallet]} />); });
  try {
    const button = renderer.root.findAll(node => typeof node.props.onPress === 'function' && text(node).trim() === 'Check all wallets on claim.fund')[0];
    await act(async () => button.props.onPress());
    expect(text(renderer.root)).toContain('2 positions across 1 wallet');
    expect(text(renderer.root)).toContain('Includes 0.5 SOL recoverable from Candy Machines before fees.');
    expect(text(renderer.root)).toContain('Candy Machines · SOL to recover 0.5 SOL');
    expect(text(renderer.root)).toContain('1.5 SOL');
  } finally {
    act(() => renderer.unmount());
  }
});

it('retries only currently saved failed and partial checks, retains earlier findings, and replaces recovered amounts', async () => {
  const unavailable = { ...wallet, name: 'Unreachable', address: 'unreachable' };
  const removed = { ...wallet, name: 'Removed', address: 'removed' };
  const empty = { ...wallet, name: 'Confirmed empty', address: 'confirmed-empty' };
  const initial = [wallet, other, unavailable, removed, empty];
  const saved = [wallet, other, unavailable, empty];
  jest.mocked(claimFundWallets).mockImplementation(wallets => [...wallets]);
  const scanner = jest.mocked(scanClaimFund);
  let release!: () => void;
  scanner.mockImplementationOnce(async (_wallets, _signal, { onWallet }) => {
    onWallet(fixtureResult(wallet, 'complete', '1000000000'));
    onWallet(fixtureResult(other, 'partial', '1000000000'));
    onWallet(fixtureResult(unavailable, 'failed'));
    onWallet(fixtureResult(removed, 'failed'));
    onWallet(fixtureResult(empty, 'complete'));
  }).mockImplementationOnce((_wallets, _signal, callbacks) => new Promise(resolve => {
    callbacks.onProgress({ index: 0, current: other, phase: 'checking' });
    callbacks.onWallet(fixtureResult(other, 'checking', '9000000000'));
    release = () => {
      callbacks.onWallet(fixtureResult(other, 'failed'));
      callbacks.onWallet(fixtureResult(unavailable, 'complete', '3000000000'));
      resolve();
    };
  })).mockImplementationOnce(async (_wallets, _signal, { onWallet }) => onWallet(fixtureResult(other, 'complete', '2000000000')));
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => { renderer = TestRenderer.create(<ClaimFundWalletScan wallets={initial} />); });
  const button = (label: string) => renderer.root.findAll(node => typeof node.props.onPress === 'function' &&
    (node.props.accessibilityLabel === label || text(node).trim() === label))[0];
  try {
    await act(async () => button('Check all wallets on claim.fund').props.onPress());
    act(() => renderer.update(<ClaimFundWalletScan wallets={saved} />));
    const retry = button('Retry failed wallets');
    expect(text(renderer.root)).toContain('2 SOL');
    act(() => { retry.props.onPress(); retry.props.onPress(); });
    expect(scanner.mock.calls[1][0]).toEqual([other, unavailable]);
    expect(scanner).toHaveBeenCalledTimes(2);
    expect(button('Retry failed wallets')).toBeUndefined();
    expect(text(renderer.root)).toContain('Retrying wallets · 0 of 2');
    expect(text(renderer.root)).not.toContain('9 SOL');
    await act(async () => release());
    expect(text(renderer.root)).toContain('Retry finished with gaps · 2 of 2');
    expect(text(renderer.root)).toContain('5 SOL');
    expect(text(renderer.root)).toContain('Showing the previous partial result.');
    await act(async () => button('Retry failed wallets').props.onPress());
    expect(scanner.mock.calls[2][0]).toEqual([other]);
    expect(text(renderer.root)).toContain('6 SOL');
    expect(button('Retry failed wallets')).toBeUndefined();
  } finally {
    act(() => renderer.unmount());
  }
});

it('lets the user stop a retry, ignores late results, and leaves the failed wallet retryable', async () => {
  jest.mocked(claimFundWallets).mockReturnValue([wallet]);
  let release!: () => void;
  const scanner = jest.mocked(scanClaimFund);
  scanner.mockImplementationOnce(async (_wallets, _signal, { onWallet }) => onWallet(fixtureResult(wallet, 'failed')))
    .mockImplementationOnce((_wallets, _signal, { onWallet }) => new Promise(resolve => {
      release = () => { onWallet(fixtureResult(wallet, 'complete', '2000000000')); resolve(); };
    }));
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => { renderer = TestRenderer.create(<ClaimFundWalletScan wallets={[wallet]} />); });
  const button = (label: string) => renderer.root.findAll(node => typeof node.props.onPress === 'function' && text(node).trim() === label)[0];
  try {
    await act(async () => button('Check all wallets on claim.fund').props.onPress());
    act(() => button('Retry failed wallets').props.onPress());
    act(() => button('Stop retry').props.onPress());
    expect(scanner.mock.calls[1][1].aborted).toBe(true);
    await act(async () => release());
    expect(text(renderer.root)).toContain('Retry stopped · 0 of 1');
    expect(text(renderer.root)).toContain('Could not check');
    expect(text(renderer.root)).not.toContain('2 SOL');
    expect(button('Retry failed wallets')).toBeDefined();
  } finally {
    act(() => renderer.unmount());
  }
});

it('pauses after a shared rate limit and resumes only unchecked wallets after the deadline', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-12-10T19:35:00Z'));
  const resumeAt = Date.now() + 120_000;
  jest.mocked(claimFundWallets).mockReturnValue([wallet, other]);
  const scanner = jest.mocked(scanClaimFund);
  scanner.mockImplementationOnce(async (_wallets, _signal, { onWallet }) => {
    onWallet(fixtureResult(wallet, 'complete', '1000000000'));
    return { nextIndex: 1, resumeAt };
  }).mockImplementationOnce(async (_wallets, _signal, { onWallet }) =>
    onWallet(fixtureResult(other, 'complete', '2000000000')));
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => { renderer = TestRenderer.create(<ClaimFundWalletScan wallets={[wallet, other]} />); });
  const button = (label: string) => renderer.root.findAll(node => typeof node.props.onPress === 'function' &&
    (node.props.accessibilityLabel === label || text(node).trim() === label))[0];
  try {
    await act(async () => button('Check all wallets on claim.fund').props.onPress());
    expect(text(renderer.root)).toContain('Scan paused · 1 of 2');
    expect(text(renderer.root)).toContain('1 wallet is still waiting');
    expect(text(renderer.root)).toContain('1 SOL');
    expect(text(renderer.root)).not.toContain('Could not check');
    expect(button('Resume scan').props.disabled).toBe(true);
    act(() => button('Resume scan').props.onPress());
    expect(scanner).toHaveBeenCalledTimes(1);
    act(() => button('Close claim scan').props.onPress());
    act(() => button('Check all wallets on claim.fund').props.onPress());
    expect(scanner).toHaveBeenCalledTimes(1);
    act(() => jest.advanceTimersByTime(120_000));
    expect(button('Resume scan').props.disabled).toBe(false);
    await act(async () => button('Resume scan').props.onPress());
    expect(scanner.mock.calls[1][0]).toEqual([other]);
    expect(text(renderer.root)).toContain('3 SOL');
    expect(button('Resume scan')).toBeUndefined();
  } finally {
    act(() => renderer.unmount());
    jest.useRealTimers();
  }
});
