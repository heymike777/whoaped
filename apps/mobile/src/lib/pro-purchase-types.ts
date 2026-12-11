import type { PremiumPlanId } from '../api/client';

export type ProPlan = { id: PremiumPlanId; title: string; price: string };
export type ProPurchase = 'confirmed' | 'pending' | 'cancelled';
export type ProStore = {
  method: 'app-store' | 'usdc';
  plans: ProPlan[];
  purchase: (id: PremiumPlanId) => Promise<ProPurchase>;
  restore?: () => Promise<boolean>;
  check: () => Promise<'pending' | 'confirmed' | 'expired' | 'none'>;
};
