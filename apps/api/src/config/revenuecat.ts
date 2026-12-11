export const APPLE_PRODUCTION_PROVIDER = 'revenuecat-ios';
export const APPLE_SANDBOX_PROVIDER = 'revenuecat-ios-sandbox';

let lastAllowlist: string | undefined;
let sandboxAccounts = new Set<string>();

function appleSandboxAccounts() {
  const raw = process.env.REVENUECAT_SANDBOX_ACCOUNT_IDS ?? '';
  if (raw !== lastAllowlist) {
    lastAllowlist = raw;
    sandboxAccounts = new Set(raw.split(/[\s,]+/).filter(Boolean));
  }
  return sandboxAccounts;
}

/** Match only authenticated canonical WhoAped accounts; never device headers or incoming RevenueCat aliases. */
export function appleSandboxAllowed(userId: string): boolean {
  return appleSandboxAccounts().has(userId);
}

export function appleSandboxConfigured(): boolean {
  return appleSandboxAccounts().size > 0;
}
