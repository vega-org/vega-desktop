import type {PostExternalIds} from './providers/types';

export interface ImportedIdSource {
  service?: string;
  remoteId: string;
  anilistId?: number;
  malId?: number;
}

/**
 * Merges IDs from an imported list entry into the provider's IDs.
 * When the imported title conflicts with the provider's title, every provider
 * ID describes the wrong title, so none of them are kept.
 */
export function mergeImportedIds(
  providerIds: PostExternalIds | undefined,
  source: ImportedIdSource,
  imported: {imdb?: string; tmdb?: number},
  conflictingIds: boolean,
): PostExternalIds {
  return {
    ...(conflictingIds ? {} : providerIds),
    ...(imported.imdb ? {imdb: imported.imdb} : {}),
    ...(imported.tmdb ? {tmdb: imported.tmdb} : {}),
    ...(source.service === 'anilist' && /^\d+$/.test(source.remoteId)
      ? {anilist: Number(source.remoteId)}
      : source.anilistId
        ? {anilist: source.anilistId}
        : {}),
    ...(source.service === 'myanimelist' && /^\d+$/.test(source.remoteId)
      ? {mal: Number(source.remoteId)}
      : source.malId
        ? {mal: source.malId}
        : {}),
  };
}
