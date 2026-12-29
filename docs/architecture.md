# WhoAped architecture

## Recommendation

Use MongoDB as the primary store. Collections match the product boundaries: users, sessions, wallets, normalized transactions, short-lived ingestion events, device tokens, and notification jobs.

MongoDB is not inherently better than Postgres for this workload, but it is now the chosen operational standard. Correctness is preserved with compound unique indexes for ingestion events, normalized transactions, active wallets, and notification jobs. Raw ingestion payloads expire after seven days through a TTL index. The API performs the small wallet-to-activity lookup in application code; cursor pagination should be added before feed volume grows.

## Data flow

```mermaid
flowchart LR
  M["Native React Native app"] -->|"wallet + FCM token"| A["Hono API"]
  A --> P[("MongoDB")]
  P -->|"active address set"| W["Parsed Streams worker"]
  S["Solana"] --> H["Helius Parsed Streams"]
  H -->|"decoded confirmed transaction"| W
  W -->|"RPC and DAS reads"| B["OrbitFlare or Helius"]
  W --> D["Idempotency + chain adapter"]
  D --> P
  P -->|"transaction change stream"| A
  A -->|"authenticated activity WebSocket"| M
  P --> J["Notification jobs"]
  J --> E["Firebase Cloud Messaging"]
  E --> M
```

The mobile contract only knows `Wallet`, `Activity`, and `Chain`. Provider payloads never leak into the app. The backend's `ChainAdapter` extracts watched addresses and maps decoded provider events into the shared activity vocabulary. An EVM adapter can therefore consume Alchemy, QuickNode, or another provider later without changing the feed UI or transaction tables.

The foreground Activity feed is event-driven rather than polled. Each API instance watches new transaction inserts and fans an activity only to WebSocket clients authenticated for that transaction's user. The app reconciles once after connecting or returning to the foreground to cover disconnect gaps. FCM handles background notification delivery and also triggers a silent reconciliation when a notification is received or opened. Only an explicit user pull displays the native refresh indicator.

## Per-address protection

Only active, screened addresses enter Parsed Streams. Solana RPC checks the owning program and mint layout (including Token-2022 extensions), rejects executable programs, and samples up to 100 recent signatures for burst detection. No historical transactions are imported. New watches that cannot be verified remain syncing; Telegram bulk adds finish screening asynchronously. The worker screens legacy rows in batches of 20, retries inconclusive checks after one minute and periodically checks previously cleared watches after six hours.

The worker counts deliveries before queueing, spam filtering or dropping failed transactions. At 20 deliveries in five seconds, 100 in one minute or 600 in one hour, all watches of that address are excluded for one hour. Re-admission requires another successful RPC check. Counters survive socket changes in memory; the pause is stored on the wallet documents across restarts. Other wallets are subject only to their own checks and the existing per-account limits. No global credit ceiling is implied.

## Public tracking count

`GET /public/stats` needs no session and returns only `uniqueWalletsTracked` and `asOf` (an ISO 8601 UTC timestamp). The count deduplicates by Solana wallet address across the mobile app and Telegram. An address counts if at least one non-deleted, active watch belongs to an account that is not paused, in cooldown, or waiting to resume. Discovery profiles and protocol position addresses are not counted unless the address was explicitly added as an eligible wallet watch.

Each API replica caches its result for five minutes and shares one refresh across concurrent requests. Clients should treat a `503` as unavailable, not as a zero count.

## Idempotency and ordering

- Short-lived ingestion events are unique on `(provider, externalId)`.
- Feed events are unique on `(walletId, chain, txHash, eventIndex)`.
- Notification jobs are unique on `(deviceTokenId, transactionId)`.
- Every new Solana transaction stores its slot.
- Feed reads use `(user_id, occurred_at desc)` and should move from offset to cursor pagination before public launch.

MongoDB upserts make duplicate stream deliveries harmless. `findOneAndUpdate` atomically leases pending push jobs so concurrent drain calls cannot claim the same job. A transfer between two watched wallets intentionally creates one feed event per watched wallet because the user-facing direction differs.

## Scaling the transaction store

The initial collections use access-pattern indexes for user feed, wallet history, chain slot, and notification leases. Before the hot working set outgrows memory:

1. Move to a managed MongoDB replica set if the MVP starts on the single DigitalOcean server.
2. Retain normalized activity according to product tier; archive cold history to object storage if indefinite history is required.
3. Shard `transactions` only after measured volume requires it; a likely key begins with `userId` or a stable user bucket.
4. Put push jobs on a dedicated queue when database polling becomes a bottleneck.
5. Add read capacity only after query metrics show it is needed.

Do not introduce Redis initially. MongoDB provides the required uniqueness constraints and atomic job leasing for this MVP.

## Helius Parsed Streams strategy

The worker polls the distinct active Solana address set every five seconds. It creates one subscription per 100 addresses, up to 25 subscriptions (2,500 addresses) on each WebSocket connection, matching Helius's beta limits. Address changes rebuild the connection set. MongoDB remains the source of truth, so API instances never need to coordinate socket state.

Parsed Streams delivers at most once and has no replay. Each connection sends JSON-RPC `ping` messages to survive the ten-minute idle timeout. On reconnect the worker resumes live delivery only. The first ping or confirmed slot RPC sets the boundary for accounts leaving a pause; it does not initiate a history read. Transactions missed during outages or subscription changes are not recovered. Stored transactions and queued deliveries are retained.

The worker's `solana_stream_timing_sample` and `solana_stream_timing_slow` logs distinguish block-to-WebSocket time, local queue wait, and transaction processing time. Block-to-WebSocket time is approximate; if the frame has no block timestamp, a rate-limited RPC sample looks it up off the delivery path. A saved live ingestion event also records its exact `streamReceivedAt` and `streamProcessingStartedAt` timestamps for signature-level diagnosis.

Run one worker replica initially. Multiple replicas are data-safe but waste Helius connections and database writes. At higher scale, assign stable address shards to workers with MongoDB lease documents rather than relying on process-local connection indexes.

## Cost progression

- MVP: DigitalOcean App Platform with one HTTP service, exactly one persistent stream worker, DigitalOcean Managed MongoDB, the existing Helius plan, and Firebase Cloud Messaging.
- Growing: larger App Platform components, MongoDB standby/read capacity, worker shard leases, and a durable push queue when needed.
- High volume: managed MongoDB scaling or sharding, object-storage archive, stable address sharding, and separate ingest/read deployments.

The first dollars should go to reliable ingestion, backups, and database observability. Parsed Streams avoids raw transaction decoding and gRPC infrastructure, but its persistent socket means the worker cannot scale to zero.

## Security

- Only public wallet addresses are accepted. No wallet connection or key custody exists.
- Anonymous sessions store only a SHA-256 token hash server-side.
- Secrets remain server-side; `HELIUS_API_KEY`, optional `ORBITFLARE_API_KEY`, optional `JUPITER_API_KEY`, and Firebase Admin credentials are never shipped in the mobile binary.
- Solana token metadata resolves from Jupiter's verified token data first, falls back to DAS metadata, and is cached per mint in MongoDB.
- Before launch: add rate limits, device attestation, secret rotation, webhook IP/auth validation where supported, and account recovery.
