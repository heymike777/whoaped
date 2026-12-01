import { describe, expect, it, vi } from 'vitest';
import type { Collections } from '../db.js';
import { findSolanaIngestionEvents } from '../services/solana-ingestion-events.js';

describe('Solana ingestion event lookup', () => {
  it('uses the existing provider/signature index and returns the newest event first', async () => {
    const rows = [
      { externalId: 'one', provider: 'helius-parsed-events', receivedAt: new Date(2) },
      { externalId: 'one', provider: 'helius-parsed-stream', receivedAt: new Date(1) },
    ];
    const toArray = vi.fn().mockResolvedValue(rows);
    const sort = vi.fn().mockReturnValue({ toArray });
    const find = vi.fn().mockReturnValue({ sort });
    const events = { find } as unknown as Collections['ingestionEvents'];

    await expect(findSolanaIngestionEvents(events, ['one', 'two', 'one'])).resolves.toEqual(rows);
    expect(find).toHaveBeenCalledWith({
      provider: { $in: ['helius-parsed-stream', 'helius-parsed-events'] },
      externalId: { $in: ['one', 'two'] },
    }, { hint: { provider: 1, externalId: 1 } });
    expect(sort).toHaveBeenCalledWith({ receivedAt: -1 });
    await expect(findSolanaIngestionEvents(events, [])).resolves.toEqual([]);
    expect(find).toHaveBeenCalledTimes(1);
  });
});
