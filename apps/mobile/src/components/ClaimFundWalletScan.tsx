import { RotateCw, ScanSearch, X } from 'lucide-react-native';
import { useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { candyMachineAmount, claimAmountAt, claimAmounts, claimSummary, sortClaimWallets, type ClaimAmount } from '../lib/claimAmounts';
import {
  claimFundWallets, formatClaimFundAsset, scanClaimFund, type ClaimScanProgress, type ClaimWalletResult, type ScanWallet,
} from '../lib/claimFundScan';
import { typography, type ThemeColors } from '../theme';
import { useThemedStyles } from '../themeContext';
import type { Wallet } from '../types';

const buttonLabel = 'Check all wallets on claim.fund';
const sourceStatus = { unavailable: 'Unavailable', incomplete: 'Incomplete', unsupported: 'Unsupported', paginated: 'More pages on Claim Fund' };
const shortAddress = (address: string) => `${address.slice(0, 6)}…${address.slice(-6)}`;
const localDate = (iso: string) => new Date(iso).toLocaleString();
type ScanMode = 'scan' | 'retry' | 'resume';

export function ClaimFundWalletScan({ wallets }: { wallets: readonly Wallet[] }) {
  const { colors, styles } = useThemedStyles(createStyles);
  const insets = useSafeAreaInsets();
  const eligible = useMemo(() => claimFundWallets(wallets), [wallets]);
  const request = useRef<AbortController | null>(null);
  const [results, setResults] = useState<ClaimWalletResult[]>([]);
  const [progress, setProgress] = useState<ClaimScanProgress>();
  const [open, setOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [attempt, setAttempt] = useState<{ mode: ScanMode; total: number; finished: number }>({ mode: 'scan', total: 0, finished: 0 });
  const [pause, setPause] = useState<{ addresses: Set<string>; resumeAt: number }>();
  const [clock, setClock] = useState(Date.now);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [sortMint, setSortMint] = useState<string>();
  const [hideEmpty, setHideEmpty] = useState(false);
  const [assetLimit, setAssetLimit] = useState(4);
  const unresolved = useMemo(() => results.filter(result => result.status === 'partial' || result.status === 'failed'), [results]);
  const retryWallets = useMemo(() => {
    const addresses = new Set(unresolved.map(result => result.wallet.address));
    return eligible.filter(wallet => addresses.has(wallet.address));
  }, [eligible, unresolved]);
  const pendingWallets = useMemo(() => pause ? eligible.filter(wallet => pause.addresses.has(wallet.address)) : [], [eligible, pause]);
  const resumeReady = !!pause && clock >= pause.resumeAt;
  const ranked = useMemo(() => results.map(result => ({ result, balance: claimAmounts(result.positions) })), [results]);
  const summary = useMemo(() => claimSummary(ranked.map(item => item.balance)), [ranked]);
  const filtered = useMemo(() => {
    const visible = hideEmpty ? ranked.filter(({ result, balance }) =>
      result.status !== 'complete' || balance.found > 0 || balance.unknown) : ranked;
    return sortClaimWallets(visible, sortMint);
  }, [ranked, hideEmpty, sortMint]);
  const hidden = ranked.length - filtered.length;
  const sortedAsset = summary.totals.find(asset => asset.mint === sortMint);
  const assetsShown = summary.totals.slice(0, assetLimit);
  if (sortedAsset && !assetsShown.some(asset => asset.mint === sortMint)) assetsShown.push(sortedAsset);

  useEffect(() => () => {
    const active = request.current;
    request.current = null;
    active?.abort();
  }, []);
  useEffect(() => {
    if (!pause) return;
    let timer: ReturnType<typeof setTimeout>;
    const update = () => {
      const now = Date.now();
      setClock(now);
      if (pause.resumeAt > now) timer = setTimeout(update, Math.min(2_147_483_647, pause.resumeAt - now));
    };
    update();
    return () => clearTimeout(timer);
  }, [pause]);

  const run = (targets: readonly ScanWallet[], mode: ScanMode = 'scan') => {
    if (request.current || !targets.length || (pause && Date.now() < pause.resumeAt)) return;
    const controller = new AbortController();
    const finishedWallets = new Set<string>();
    request.current = controller;
    if (mode === 'scan') {
      setResults([]);
      setExpanded(new Set());
      setSortMint(undefined);
      setAssetLimit(4);
    }
    setAttempt({ mode, total: targets.length, finished: 0 });
    setPause(undefined);
    setProgress(undefined);
    setStopped(false);
    setRunning(true);
    setOpen(true);
    void scanClaimFund(targets, controller.signal, {
      onProgress: item => { if (!controller.signal.aborted) setProgress(item); },
      onWallet: result => {
        if (controller.signal.aborted || (mode !== 'scan' && result.status === 'checking')) return;
        if (result.status !== 'checking') {
          finishedWallets.add(result.wallet.address);
          setAttempt({ mode, total: targets.length, finished: finishedWallets.size });
        }
        setResults(current => {
          const index = current.findIndex(item => item.wallet.address === result.wallet.address);
          if (index < 0) return [...current, result];
          const previous = current[index];
          // A failed retry tells us nothing about amounts already found by a
          // previous partial check. Keep those amounts and their original timestamp.
          const updated = mode !== 'scan' && result.status === 'failed' && previous.status === 'partial' && previous.positions.length
            ? { ...previous, error: 'Retry failed. Showing the previous partial result.' }
            : result;
          return current.map((item, i) => i === index ? updated : item);
        });
      },
    }).then(outcome => {
      if (outcome && !controller.signal.aborted) {
        setAttempt({ mode, total: targets.length, finished: outcome.nextIndex });
        setPause({ addresses: new Set(targets.slice(outcome.nextIndex).map(wallet => wallet.address)), resumeAt: outcome.resumeAt });
      }
    }).finally(() => {
      if (request.current === controller) {
        request.current = null;
        setRunning(false);
      }
    });
  };
  const cancel = () => {
    if (!request.current) return;
    request.current.abort();
    setStopped(true);
    setResults(current => current.map(item => item.status === 'checking'
      ? { ...item, status: 'partial', error: 'Stopped before all pages were checked.' } : item));
  };
  const close = () => { cancel(); setOpen(false); };
  const gaps = unresolved.length;
  const { mode, total: attemptTotal, finished: attemptFinished } = attempt;
  const scanStatus = pause ? 'Scan paused' : mode === 'retry'
    ? stopped ? 'Retry stopped' : running ? 'Retrying wallets' : gaps ? 'Retry finished with gaps' : 'Retry finished'
    : stopped ? 'Scan stopped' : running ? (mode === 'resume' ? 'Resuming scan' : 'Checking wallets')
      : gaps ? 'Finished with gaps' : 'Scan finished';
  const verified = results.some(result => result.status === 'complete' || result.positions.length > 0);
  const currentPhase = progress?.phase === 'rate-limited' ? 'Waiting for Claim Fund’s rate limit'
    : progress?.phase === 'waiting' ? 'Waiting between requests' : 'Checking';

  if (!eligible.length && !open) return null;
  return (
    <>
      <View style={styles.entry}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: running, busy: running }}
          disabled={running}
          onPress={() => pause ? setOpen(true) : run(eligible)}
          style={({ pressed }) => [styles.scanButton, pressed && styles.pressed]}
        >
          <ScanSearch size={18} color={colors.text} />
          <Text style={styles.buttonText}>{buttonLabel}</Text>
        </Pressable>
        <Text style={styles.note}>Sends only your saved public Solana addresses to Claim Fund. No wallet connection or signing.</Text>
      </View>
      {open && (
        <Modal animationType="slide" onRequestClose={close} presentationStyle="fullScreen">
          <View style={[styles.screen, { paddingTop: insets.top, paddingBottom: insets.bottom,
            paddingLeft: insets.left, paddingRight: insets.right }]}>
            <View style={styles.content}>
              <View style={styles.headingRow}>
                <Text accessibilityRole="header" style={styles.heading}>Claim Fund scan</Text>
                <Pressable accessibilityRole="button" accessibilityLabel="Close claim scan" onPress={close} style={styles.close}>
                  <X size={22} color={colors.text} />
                </Pressable>
              </View>
              <FlatList
                data={filtered}
                keyExtractor={({ result }) => result.wallet.address}
                contentContainerStyle={styles.results}
                ListHeaderComponent={<View style={styles.listHeader}>
                  <View style={styles.progressCard}>
                    <Text accessibilityLiveRegion="polite" style={styles.progressLabel}>{scanStatus} · {attemptFinished} of {attemptTotal}</Text>
                    <View accessibilityRole="progressbar" accessibilityLabel="Wallet scan progress"
                      accessibilityValue={{ min: 0, max: Math.max(1, attemptTotal), now: attemptFinished }} style={styles.track}>
                      <View style={[styles.fill, { width: `${attemptTotal ? 100 * attemptFinished / attemptTotal : 0}%` }]} />
                    </View>
                    {running && !stopped && progress && <Text style={styles.note}>{currentPhase} · {progress.index + 1}/{attemptTotal} · {progress.current.name}</Text>}
                    {!running && gaps > 0 && <Text style={styles.warning}>{gaps} {gaps === 1 ? 'wallet has' : 'wallets have'} an incomplete or failed check.</Text>}
                    {pause && <>
                      <Text accessibilityLiveRegion="polite" style={styles.warning}>
                        {pendingWallets.length} {pendingWallets.length === 1 ? 'wallet is' : 'wallets are'} still waiting. Claim Fund paused new checks.
                      </Text>
                      {!resumeReady && <Text style={styles.note}>Try again after {new Date(pause.resumeAt).toLocaleString()}.</Text>}
                      {(pendingWallets.length > 0 || retryWallets.length > 0) && (
                        <Pressable accessibilityRole="button" disabled={!resumeReady || running}
                          accessibilityState={{ disabled: !resumeReady || running }}
                          onPress={() => pendingWallets.length ? run(pendingWallets, 'resume') : run(retryWallets, 'retry')}
                          style={({ pressed }) => [styles.retry, (!resumeReady || pressed) && styles.pressed]}>
                          <RotateCw size={16} color={colors.text} />
                          <Text style={styles.buttonText}>{pendingWallets.length ? 'Resume scan' : 'Retry failed wallets'}</Text>
                        </Pressable>
                      )}
                    </>}
                    {!pause && !running && retryWallets.length > 0 && (
                      <Pressable accessibilityRole="button"
                        accessibilityHint={`Rechecks ${retryWallets.length} wallets without repeating successful checks`}
                        onPress={() => run(retryWallets, 'retry')}
                        style={({ pressed }) => [styles.retry, pressed && styles.pressed]}>
                        <RotateCw size={16} color={colors.text} />
                        <Text style={styles.buttonText}>Retry failed wallets</Text>
                      </Pressable>
                    )}
                    <Text style={styles.note}>Amounts are checked live. Discovery of new sources can lag the Claim Fund index, and some protocol pages or recovery options are only available on claim.fund.</Text>
                    {running && !stopped && <Pressable accessibilityRole="button" onPress={cancel} style={styles.stop}>
                      <Text style={styles.buttonText}>{mode === 'retry' ? 'Stop retry' : 'Stop scan'}</Text>
                    </Pressable>}
                  </View>
                  {!!results.length && <View style={styles.summaryCard}>
                    <Text accessibilityRole="header" style={styles.walletName}>Total unclaimed found</Text>
                    <Text style={styles.note}>{verified
                      ? `${summary.positions} ${summary.positions === 1 ? 'position' : 'positions'} across ${summary.fundedWallets} ${summary.fundedWallets === 1 ? 'wallet' : 'wallets'}${pause || gaps || running ? ' so far' : ''}`
                      : 'No balances verified yet.'}</Text>
                    {summary.candyMachineLamports > 0n && <Text style={styles.note}>
                      Includes {formatClaimFundAsset(candyMachineAmount(summary.candyMachineLamports))} recoverable from Candy Machines before fees.
                    </Text>}
                    {!!summary.totals.length && <>
                      <Text style={styles.note}>{sortedAsset ? `Sorted by ${sortedAsset.label} · highest first` : 'Tap a token to sort wallets by amount.'}</Text>
                      {assetsShown.map(({ mint, label, ...amount }) => (
                        <Pressable key={mint} accessibilityRole="button" accessibilityLabel={`Sort by ${label}`}
                          accessibilityState={{ selected: sortMint === mint }}
                          onPress={() => setSortMint(current => current === mint ? undefined : mint)}
                          style={({ pressed }) => [styles.asset, sortMint === mint && styles.assetSelected, pressed && styles.pressed]}>
                          <Text style={styles.assetAmount}>{formatClaimFundAsset({ ...amount, mint, symbol: label })}</Text>
                          <Text style={styles.note}>{sortMint === mint ? '↓' : '↕'}</Text>
                        </Pressable>
                      ))}
                      {assetsShown.length < summary.totals.length && <Pressable accessibilityRole="button"
                        onPress={() => setAssetLimit(value => value + 8)} style={styles.stop}>
                        <Text style={styles.buttonText}>Show more tokens ({summary.totals.length - assetsShown.length})</Text>
                      </Pressable>}
                    </>}
                    <Pressable accessibilityRole="switch" accessibilityLabel="Hide empty wallets"
                      accessibilityState={{ checked: hideEmpty }} onPress={() => setHideEmpty(value => !value)}
                      style={styles.filter}>
                      <View style={styles.filterLabel}>
                        <Text style={styles.buttonText}>Hide empty wallets</Text>
                        {hidden > 0 && <Text style={styles.note}>{hidden} {hidden === 1 ? 'wallet' : 'wallets'} hidden</Text>}
                      </View>
                      <View style={[styles.switchTrack, hideEmpty && styles.switchTrackOn]}>
                        <View style={styles.switchThumb} />
                      </View>
                    </Pressable>
                  </View>}
                </View>}
                ListEmptyComponent={hidden > 0 ? <Text style={styles.note}>No wallets match this filter. Turn it off to see empty wallets.</Text> : null}
                renderItem={({ item: { result, balance } }) => <ResultCard result={result}
                  candyMachineLamports={balance.candyMachineLamports}
                  sortedAmount={sortedAsset ? claimAmountAt(balance, sortedAsset.mint) : undefined}
                  expanded={expanded.has(result.wallet.address)}
                  toggle={() => setExpanded(current => {
                    const next = new Set(current);
                    if (next.has(result.wallet.address)) next.delete(result.wallet.address);
                    else next.add(result.wallet.address);
                    return next;
                  })} />}
              />
            </View>
          </View>
        </Modal>
      )}
    </>
  );
}

function ResultCard({ result, candyMachineLamports, sortedAmount, expanded, toggle }: {
  result: ClaimWalletResult; candyMachineLamports: bigint; sortedAmount?: ClaimAmount; expanded: boolean; toggle: () => void;
}) {
  const { styles } = useThemedStyles(createStyles);
  const { wallet, status, positions, checkedAt, discoveryAt, warnings, sources, error } = result;
  const statusLabel = status === 'checking' ? 'Checking more pages' : status === 'partial' ? 'Partial result'
    : status === 'failed' ? 'Could not check' : positions.length ? 'Found' : 'Nothing found';
  return (
    <View style={styles.card}>
      <Text style={styles.walletName}>{wallet.name}</Text>
      <Text style={styles.address} accessibilityLabel={wallet.address}>{shortAddress(wallet.address)}</Text>
      <Text style={[styles.status, (status === 'partial' || status === 'failed') && styles.warning]}>{statusLabel}
        {positions.length > 0 ? ` · ${positions.length} ${positions.length === 1 ? 'position' : 'positions'}` : ''}</Text>
      {sortedAmount && <Text style={styles.amount}>
        {status === 'complete' ? 'Unclaimed: ' : 'Found so far: '}
        {formatClaimFundAsset({ ...sortedAmount, symbol: sortedAmount.symbol || sortedAmount.mint })}
      </Text>}
      {candyMachineLamports > 0n && <View style={styles.recovery}>
        <Text style={styles.buttonText}>Candy Machines · SOL to recover</Text>
        <Text style={styles.amount}>{formatClaimFundAsset(candyMachineAmount(candyMachineLamports))}</Text>
      </View>}
      {error && <Text style={styles.note}>{error}</Text>}
      {status === 'partial' && !positions.length && <Text style={styles.note}>No positions returned yet. This does not mean there are no claims.</Text>}
      {checkedAt && <Text style={styles.note}>Balance check: {localDate(checkedAt)}</Text>}
      {discoveryAt && <Text style={styles.note}>Discovery index: {localDate(discoveryAt)}</Text>}
      {warnings.map(warning => <Text key={warning} style={styles.warning}>{warning}</Text>)}
      {sources.map(source => <Text key={source.name} style={styles.note}>{source.name}: {sourceStatus[source.status]}</Text>)}
      {(expanded ? positions : positions.slice(0, 2)).map(position => (
        <View key={position.key} style={styles.position}>
          <Text style={styles.positionTitle}>{position.protocol} · {position.title}</Text>
          {position.assets.map((asset, index) => <Text key={`asset:${asset.mint}:${index}`} style={styles.amount}>{formatClaimFundAsset(asset)}</Text>)}
          {position.rewardAssets.map((asset, index) => <Text key={`reward:${asset.mint}:${index}`} style={styles.amount}>Reward: {formatClaimFundAsset(asset)}</Text>)}
        </View>
      ))}
      {positions.length > 2 && <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={toggle} style={styles.stop}>
        <Text style={styles.buttonText}>{expanded ? 'Show fewer positions' : `Show ${positions.length - 2} more`}</Text>
      </Pressable>}
    </View>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  entry: { gap: 8, marginBottom: 16 },
  scanButton: { minHeight: 48, paddingHorizontal: 12, paddingVertical: 8, flexDirection: 'row', alignItems: 'center',
    gap: 8, backgroundColor: colors.surface, borderRadius: 12, borderWidth: 1, borderColor: colors.borderStrong },
  buttonText: { flexShrink: 1, color: colors.text, fontSize: 14, fontFamily: typography.semibold },
  pressed: { opacity: 0.72 },
  screen: { flex: 1, backgroundColor: colors.background },
  content: { flex: 1, alignSelf: 'center', width: '100%', maxWidth: 620, paddingHorizontal: 16, paddingTop: 8 },
  headingRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 12 },
  heading: { flexShrink: 1, color: colors.text, fontFamily: typography.bold, fontSize: 24 },
  close: { width: 44, height: 44, borderRadius: 12, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surfaceRaised },
  progressCard: { gap: 8, padding: 16, borderRadius: 16, backgroundColor: colors.surfaceRaised },
  progressLabel: { color: colors.text, fontFamily: typography.semibold, fontSize: 16 },
  retry: { minHeight: 44, alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, borderWidth: 1, borderColor: colors.borderStrong, backgroundColor: colors.surface },
  track: { height: 4, borderRadius: 4, backgroundColor: colors.borderStrong, overflow: 'hidden' },
  fill: { height: '100%', backgroundColor: colors.primary },
  results: { paddingBottom: 16, gap: 8 },
  listHeader: { gap: 12, marginBottom: 4 },
  summaryCard: { gap: 8, padding: 16, borderRadius: 16, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  asset: { minHeight: 44, paddingHorizontal: 12, paddingVertical: 8, flexDirection: 'row', alignItems: 'center',
    justifyContent: 'space-between', gap: 8, borderRadius: 8, borderWidth: 1, borderColor: colors.border },
  assetSelected: { backgroundColor: colors.surfaceRaised, borderColor: colors.borderStrong },
  assetAmount: { flexShrink: 1, color: colors.text, fontSize: 14, fontFamily: typography.mono },
  filter: { minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, paddingVertical: 4 },
  filterLabel: { flexShrink: 1, gap: 4 },
  switchTrack: { width: 44, height: 24, padding: 4, borderRadius: 12, justifyContent: 'center',
    alignItems: 'flex-start', backgroundColor: colors.borderStrong },
  switchTrackOn: { backgroundColor: colors.primary, alignItems: 'flex-end' },
  switchThumb: { width: 16, height: 16, borderRadius: 8, backgroundColor: colors.surface },
  card: { gap: 4, padding: 16, borderRadius: 16, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  walletName: { color: colors.text, fontFamily: typography.semibold, fontSize: 16 },
  address: { color: colors.textMuted, fontFamily: typography.mono, fontSize: 12 },
  status: { color: colors.text, fontFamily: typography.semibold, fontSize: 14 },
  note: { color: colors.textMuted, fontFamily: typography.regular, fontSize: 12 },
  warning: { color: colors.gold, fontSize: 12 },
  position: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, paddingTop: 8, marginTop: 4, gap: 4 },
  positionTitle: { color: colors.text, fontFamily: typography.semibold, fontSize: 14 },
  amount: { color: colors.text, fontFamily: typography.mono, fontSize: 12 },
  recovery: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center',
    gap: 8, padding: 8, marginVertical: 4, borderRadius: 8, backgroundColor: colors.surfaceRaised },
  stop: { minHeight: 44, alignSelf: 'flex-start', justifyContent: 'center', paddingHorizontal: 8 },
});
