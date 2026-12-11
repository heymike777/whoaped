import type { DiscoveryProfile } from './kolscan-source.js';

export function searchDiscoveryProfiles(profiles: readonly DiscoveryProfile[], search: string) {
  const query = search.trim().slice(0, 80).replace(/^@/, '').toLowerCase();
  if (!query) return profiles;
  return profiles.filter(profile =>
    [profile.name, profile.address, profile.twitter, profile.telegram].some(value => value?.toLowerCase().includes(query)));
}
