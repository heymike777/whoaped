# WhoAped PRO checkout

PRO limits: 60 tracked transactions/minute, 1,000/hour and 3,000/day. All channels use server-verified entitlements for the corresponding WhoAped account. Billing does not add a mobile Telegram login or change account-linking policy. A purchase made on one independent account does not unlock another.

## Seeker (Solana dApp Store)

- Build the dApp Store APK with `WHOAPED_DAPP_STORE=true` in the mobile build config. Do not set it in other Android distributions. Mobile Wallet Adapter opens the user's wallet for approval.
- On the API and worker, configure `HELIUS_API_KEY`; configure `USDC_TREASURY_ADDRESS` as the **public** mainnet receiving wallet on the API. Fund its canonical USDC ATA ahead of launch if you don't want the first buyer to pay its rent.
- Enable `PRO_SEEKER_USDC_ENABLED=true` on the API once the merchant address has been verified independently. The charge is 9 USDC for 30 days or 90 USDC for 365 days. Neither renews automatically. The client stores an order ID before sending; the worker checks finalized transactions for outstanding orders and prevents a signature from granting access twice. The wallet collects network fees separately.

## Telegram

Digital features inside bots must use [Telegram Stars](https://core.telegram.org/bots/payments-stars). Do not offer USDC checkout or point bot users to an external crypto checkout for bot PRO. Set `PRO_STARS_MONTH` and `PRO_STARS_YEAR` to the approved integer Stars amounts for prepaid 30-day and 365-day terms, then set `PRO_TELEGRAM_STARS_ENABLED=true`. These prices are not fixed USD equivalents. `/premium` shows plans, both purchase buttons lead to a Telegram invoice, and `/paysupport` handles support. Existing payment confirmation and refund handling remains independent of the rollout switch.

## iOS

1. In App Store Connect, create one subscription group with auto-renewable 1-month and 1-year subscriptions. Suggested product IDs: `com.whoaped.app.pro.monthly` and `com.whoaped.app.pro.yearly`. Choose the $9/$90 USD price points if available, verify the actual storefront prices, and fulfill Apple's localization, review screenshot, availability and metadata requirements. The app always displays the localized StoreKit prices.
2. Connect the iOS app in RevenueCat using Apple In-App Purchase credentials, import both products, attach them to one entitlement with identifier `pro`, and put both in the current offering. Configure restore behavior and test it with a new anonymous WhoAped account before launch.
3. Configure the revenue webhook for this iOS app, with authorization header `Bearer <REVENUECAT_WEBHOOK_SECRET>` and path `/revenuecat/webhook`. The API reads customer status from RevenueCat, not from claims in the webhook or mobile client. Set the iOS public SDK key, RevenueCat iOS app ID, product IDs, and a RevenueCat v1-compatible secret API key per `apps/api/.env.example`. Only the public iOS SDK key is returned to the mobile app; keep the API key and webhook secret in backend secrets.
4. Verify Apple sandbox purchases with closed TestFlight access (see below). Production purchase verification intentionally rejects sandbox receipts. Set `PRO_IOS_ENABLED=true` only after the configuration, sandbox checks and release review are complete.
5. Before enabling production checkout, update the public privacy policy and terms to cover RevenueCat and the new billing flows, and verify Apple review metadata includes the privacy and Terms of Use links. The first App Store subscriptions can require review with a new app version.

No signing key, mobile wallet seed phrase, or RevenueCat secret belongs in Git or a mobile config. An out-of-service checkout switch stops new purchases without clearing existing entitlement records.

### Closed TestFlight on the existing API

1. Deploy the billing routes with `PRO_IOS_ENABLED=false`, `PRO_SEEKER_USDC_ENABLED=false`, `PRO_TELEGRAM_STARS_ENABLED=false`, and an empty `REVENUECAT_SANDBOX_ACCOUNT_IDS`. Leave current client API URLs as-is. The already-uploaded iOS build 97 loads the checkout settings from the API.
2. Verify a dedicated test user's canonical WhoAped account ID and add only that ID to `REVENUECAT_SANDBOX_ACCOUNT_IDS` (comma/space separated; no wildcard). Use WhoAped's ID, not an Apple ID, public wallet address, RevenueCat ID, or TestFlight build number. Turn off public iOS sales during this rollout.
3. Configure the public RevenueCat App Store SDK key, RevenueCat app ID, entitlement and both complete Apple product IDs. For the closed purchase/restore test, a secret RevenueCat API key and a webhook are not required. The server reads RevenueCat CustomerInfo with the public SDK key for this sandbox path. Configure a separate server-side RevenueCat key and a webhook secret before enabling production sales.
4. Reopen Settings in build 97. With an authorized operator, verify the generated tester-only `wa_sb_…` customer ID if restricting sandbox access in the RevenueCat project. It is separate from the production customer ID. On a physical iPhone, confirm a TestFlight sandbox purchase adds PRO, then check **Restore Purchases** restores it without creating a new transaction. A non-allowlisted account must receive only `{"available":false}`; its tracking limits and checkout stay unchanged.
5. To end the test, remove the canonical account ID. The backend immediately stops recognizing the sandbox grant once the new config is active, even if the cached receipt has not expired. Beta grants never migrate upon account merge. Turn off any sandbox webhook routes you enabled for renewal/refund testing.
