import { useEffect, useRef, useState } from 'react';
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';
import { getBillingCatalog, type BillingCatalog } from '../api/client';
import type { ProStore } from '../lib/pro-purchase-types';
import { loadProStore } from '../lib/pro-store';
import { type ThemeColors, typography } from '../theme';
import { useThemedStyles } from '../themeContext';

export function PremiumCard() {
  const { styles } = useThemedStyles(createStyles);
  const [store, setStore] = useState<ProStore | null>(null);
  const [premium, setPremium] = useState<BillingCatalog['premium'] | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const action = useRef(false);

  useEffect(() => {
    let active = true;
    loadProStore().then(async next => {
      if (!active || !next) return;
      if (next.method === 'usdc') {
        const status = await next.check().catch(() => 'pending');
        if (active) setPending(status === 'pending');
      }
      if (active) setStore(next);
      const catalog = await getBillingCatalog();
      if (active) setPremium(catalog.premium);
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  if (!store) return null;
  const isApple = store.method === 'app-store';

  const run = async (fn: () => Promise<void>) => {
    if (action.current) return;
    action.current = true;
    setBusy(true);
    setMessage(null);
    try { await fn(); }
    catch (error) { setMessage(error instanceof Error ? error.message : 'Could not verify access. Try again shortly.'); }
    finally { action.current = false; setBusy(false); }
  };
  const refreshAccess = async () => {
    const catalog = await getBillingCatalog();
    setPremium(catalog.premium);
  };
  const open = (url: string) => {
    Linking.openURL(url).catch(() => setMessage('Could not open this link.'));
  };

  return (
    <View style={styles.section}>
      <Text style={styles.label}>PRO</Text>
      <View style={styles.card}>
        <Text style={styles.title}>{premium?.active ? 'WhoAped PRO is active' : 'WhoAped PRO'}</Text>
        <Text style={styles.body}>Track up to 60 transactions per minute, 1,000 per hour, and 3,000 per day.</Text>
        {premium?.active && premium.expiresAt && (
          <Text style={styles.body}>Access through {new Date(premium.expiresAt).toLocaleDateString()}.</Text>
        )}
        <Text style={styles.body}>{isApple
          ? 'Subscriptions renew automatically unless canceled in your App Store settings.'
          : 'Pay once in USDC on Solana. No auto-renewal. Your wallet shows the network fee before you approve.'}</Text>
        {!store.plans.length && !pending && <Text style={styles.body}>Plans are temporarily unavailable.</Text>}
        {store.plans.map(plan => (
          <Pressable key={plan.id} accessibilityRole="button" disabled={busy || pending}
            accessibilityState={{ disabled: busy || pending }}
            style={({ pressed }) => [styles.plan, (pressed || busy || pending) && styles.dimmed]}
            onPress={() => void run(async () => {
              try {
                const result = await store.purchase(plan.id);
                if (result === 'cancelled') return;
                setPending(result === 'pending');
                setMessage(result === 'pending'
                  ? 'Payment submitted. Check access again after verification.'
                  : 'Payment confirmed. PRO is active.');
                await refreshAccess();
              } catch (error) {
                if (!isApple) setPending(await store.check().then(status => status === 'pending').catch(() => true));
                throw error;
              }
            })}>
            <Text style={styles.planTitle}>{plan.title}</Text>
            <Text style={styles.price}>{plan.price}</Text>
          </Pressable>
        ))}
        {(pending || isApple) && <Pressable accessibilityRole="button" disabled={busy} style={styles.link}
          onPress={() => void run(async () => {
            const result = await store.check();
            setPending(result === 'pending');
            setMessage(result === 'pending' ? 'Payment verification is still pending.' : result === 'confirmed'
              ? 'PRO is active.' : result === 'expired' ? 'This payment is no longer pending.' : 'No active subscription was found.');
            await refreshAccess();
          })}>
          <Text style={styles.linkText}>Check PRO access</Text>
        </Pressable>}
        {store.restore && <Pressable accessibilityRole="button" disabled={busy} style={styles.link}
          onPress={() => void run(async () => {
            const restored = await store.restore?.();
            setPending(false);
            setMessage(restored ? 'PRO access restored.' : 'No active subscription was found.');
            await refreshAccess();
          })}>
          <Text style={styles.linkText}>Restore purchases</Text>
        </Pressable>}
        {isApple && <>
          <Pressable accessibilityRole="link" style={styles.link} onPress={() => open('https://apps.apple.com/account/subscriptions')}>
            <Text style={styles.linkText}>Manage subscription</Text>
          </Pressable>
          <View style={styles.legal}>
            <Pressable accessibilityRole="link" style={styles.link} onPress={() => open('https://www.apple.com/legal/internet-services/itunes/dev/stdeula/')}>
              <Text style={styles.linkText}>Terms of Use</Text>
            </Pressable>
            <Pressable accessibilityRole="link" style={styles.link} onPress={() => open('https://whoaped.com/privacy/')}>
              <Text style={styles.linkText}>Privacy Policy</Text>
            </Pressable>
          </View>
        </>}
        {busy && <Text accessibilityLiveRegion="polite" style={styles.body}>Checking payment…</Text>}
        {message && <Text accessibilityLiveRegion="polite" style={styles.body}>{message}</Text>}
      </View>
    </View>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  section: { marginTop: 30, gap: 10 },
  label: { marginLeft: 3, color: colors.textFaint, fontFamily: typography.mono, fontSize: 9, letterSpacing: 1.25 },
  card: { padding: 16, borderRadius: 22, backgroundColor: colors.glass, borderWidth: 1, borderColor: colors.border },
  title: { color: colors.text, fontSize: 17, fontFamily: typography.semibold },
  body: { marginTop: 8, color: colors.textMuted, fontFamily: typography.regular, fontSize: 13, lineHeight: 19 },
  plan: { minHeight: 50, marginTop: 10, paddingHorizontal: 13, paddingVertical: 8, borderRadius: 14, gap: 10,
    flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', backgroundColor: colors.primarySoft },
  planTitle: { color: colors.text, fontFamily: typography.semibold, fontSize: 14 },
  price: { color: colors.primary, fontFamily: typography.semibold, fontSize: 14 },
  link: { minHeight: 44, justifyContent: 'center' },
  linkText: { color: colors.primary, fontFamily: typography.semibold, fontSize: 13 },
  legal: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 16 },
  dimmed: { opacity: 0.6 },
});
