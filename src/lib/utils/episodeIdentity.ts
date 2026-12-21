export interface EpisodeIdentityLike {
  sourceLink?: string;
  id?: string;
  link?: string;
}

export const getEpisodeIdentity = (episode?: EpisodeIdentityLike): string =>
  episode?.sourceLink || episode?.id || episode?.link || "";

// A provider may reuse a show ID for every episode. Disambiguate the whole
// season before sorting or filtering so the player and Info use the same keys.
export function resolveEpisodeIds<T extends EpisodeIdentityLike>(episodes: T[]): T[] {
  const seen = new Set<string>();
  const reused = new Set<string>();
  for (const { id } of episodes) {
    if (!id) continue;
    if (seen.has(id)) reused.add(id);
    seen.add(id);
  }
  if (!reused.size) return episodes;
  return episodes.map(episode => episode.id && reused.has(episode.id)
    ? { ...episode, id: episode.sourceLink || episode.link }
    : episode);
}
