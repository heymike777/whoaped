import type { Collections } from '../db.js';

/** Match both keys of the ingestion deduplication index before sorting the small result set. */
export function findSolanaIngestionEvents(events: Collections['ingestionEvents'], signatures: string[]) {
  if (!signatures.length) return Promise.resolve([]);
  return events.find({
    provider: { $in: ['helius-parsed-stream', 'helius-parsed-events'] },
    externalId: { $in: [...new Set(signatures)] },
  }, { hint: { provider: 1, externalId: 1 } }).sort({ receivedAt: -1 }).toArray();
}
