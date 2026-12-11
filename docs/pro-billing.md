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
4. Verify purchase, cancellation, renewal, restore, grace period, refund and expiration with sandbox receipts against an **isolated** backend and database with `REVENUECAT_SANDBOX_ONLY=true`. Production intentionally rejects sandbox receipts. Set `PRO_IOS_ENABLED=true` only after the configuration and sandbox checks are complete.
5. Before enabling production checkout, update the public privacy policy and terms to cover RevenueCat and the new billing flows, and verify Apple review metadata includes the privacy and Terms of Use links. The first App Store subscriptions can require review with a new app version.

No signing key, mobile wallet seed phrase, or RevenueCat secret belongs in Git or a mobile config. An out-of-service checkout switch stops new purchases without clearing existing entitlement records.
