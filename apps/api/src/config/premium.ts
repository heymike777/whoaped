import { mainnetRpcAvailable } from '../services/mainnet-rpc.js';
import { address } from '@solana/kit';

export const PREMIUM_PLANS = {
  month: { id: 'month', label: '30 days', days: 30, usdcAtomic: 9_000_000 },
  year: { id: 'year', label: '365 days', days: 365, usdcAtomic: 90_000_000 },
} as const;
export type PremiumPlan = keyof typeof PREMIUM_PLANS;
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export class BillingError extends Error {}
export function premiumPlan(value: string): PremiumPlan {
  if (value !== 'month' && value !== 'year') throw new BillingError('Unknown Premium plan.');
  return value;
}
export function usdcCheckoutAvailable() {
  if (process.env.PRO_SEEKER_USDC_ENABLED !== 'true' || !mainnetRpcAvailable()) return false;
  try { return Boolean(address(process.env.USDC_TREASURY_ADDRESS ?? '')); }
  catch { return false; }
}

export function starsPrices() {
  if (process.env.PRO_TELEGRAM_STARS_ENABLED !== 'true') return null;
  const month = Number(process.env.PRO_STARS_MONTH);
  const year = Number(process.env.PRO_STARS_YEAR);
  return [month, year].every(value => Number.isSafeInteger(value) && value > 0) ? { month, year } : null;
}
