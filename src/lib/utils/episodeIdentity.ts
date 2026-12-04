export interface EpisodeIdentityLike {
  sourceLink?: string;
  id?: string;
  link?: string;
}

export const getEpisodeIdentity = (episode?: EpisodeIdentityLike): string =>
  episode?.sourceLink || episode?.id || episode?.link || "";
