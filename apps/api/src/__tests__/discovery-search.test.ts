import { describe, expect, it } from 'vitest';
import { searchDiscoveryProfiles } from '../services/discovery-search.js';

const one = { name: 'Sats Trader', address: 'xyzABC123', twitter: 'https://x.com/onlyonsocial', telegram: null };
const two = { name: 'Another trader', address: 'AAA123', twitter: null, telegram: 'https://t.me/onlyontelegram' };

describe('Discovery catalog search', () => {
  it('matches names, address fragments and social handles case-insensitively', () => {
    expect(searchDiscoveryProfiles([one, two], '  SaTs ')).toEqual([one]);
    expect(searchDiscoveryProfiles([one, two], 'ABC123')).toEqual([one]);
    expect(searchDiscoveryProfiles([one, two], '@onlyonsocial')).toEqual([one]);
    expect(searchDiscoveryProfiles([one, two], 'ONLYONTELEGRAM')).toEqual([two]);
    expect(searchDiscoveryProfiles([one, two], 'no-match')).toEqual([]);
  });

  it('returns the unfiltered catalog for an empty query', () => {
    expect(searchDiscoveryProfiles([one, two], '   ')).toEqual([one, two]);
  });
});
