import { parseEpisodeName } from "../localContent/model";
import type { EpisodeLink } from "../providers/types";
import type { EpisodeSuggestion, TrackingEpisode, TrackingProgress } from "./types";

const valid = (value: unknown, minimum: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;

export function suggestEpisode(item: EpisodeLink, group = ""): EpisodeSuggestion {
  const season = valid(item.seasonNumber, 0) ? item.seasonNumber : undefined;
  const episode = valid(item.episodeNumber, 1) ? item.episodeNumber : undefined;
  if (season !== undefined && episode !== undefined) {
    return { season, episode, automatic: true };
  }
  const title = item.title.trim();
  const parsed = parseEpisodeName(title, group);
  const seasonMatch = title.match(/\bseason[ ._-]*(\d{1,3})\b/i) ||
    group.match(/^\s*(\d{1,3})\s*$/);
  const explicit = title.match(/(?:^|[^a-z0-9])(?:episode|ep|e)[ ._#-]*(\d{1,4})(?!\d)/i);
  const hasEpisodePattern = Boolean(explicit) ||
    /(?:^|[^a-z0-9])(?:s\d{1,3}[ ._-]*e\d{1,4}|\d{1,3}x\d{1,4})(?!\d)/i.test(title);
  const bare = title.match(/^(\d{1,4})(?:$|[ .:_-])/);
  const number = parsed.episode ?? Number(explicit?.[1] ?? bare?.[1]);
  const fractional =
    /(?:^|[^a-z0-9])(?:s\d{1,3}[ ._-]*e|episode[ ._#-]*|ep[ ._#-]*|e[ ._#-]*)\d{1,4}\.\d{1,2}(?!\d)/i.test(title) ||
    /^\s*\d{1,4}\.\d{1,2}(?:$|\s|[.:_-])/.test(title);
  const multiEpisode =
    /(?:^|[^a-z0-9])s\d{1,3}[ ._-]*e\d{1,4}[ ._-]*(?:[-&+][ ._-]*)?e\d{1,4}(?!\d)/i.test(title) ||
    /(?:^|[^a-z0-9])(?:episode|ep|e)[ ._#-]*\d{1,4}(?:\s*(?:[-&+]|to)\s*(?:episode|ep|e)[ ._#-]*\d{1,4}|\s*(?:[&+]|to)\s*\d{1,4}|-\d{1,4}|\s+-\s+\d{1,4}\s*$)(?!\d)/i.test(title) ||
    /^\s*\d{1,4}(?:[-&+]\d{1,4}|\s*[-&+]\s*\d{1,4}\s*$|\s*[&+]\s*\d{1,4}(?:$|\s|[.:_-]))/.test(title);
  const bareAmbiguous =
    !hasEpisodePattern &&
    valid(number, 1) &&
    ((number >= 1900 && number <= 2100) || /^(480|720|1080|2160)\b/.test(title));
  const ambiguous = fractional || multiEpisode || bareAmbiguous;
  return {
    automatic: false,
    season: season ?? parsed.season ?? (seasonMatch ? Number(seasonMatch[1]) : undefined),
    episode: episode ?? (!ambiguous && valid(number, 1) ? number : undefined),
  };
}

export function completeEpisode(value: Partial<TrackingEpisode>): TrackingEpisode | undefined {
  if (valid(value.season, 0) && valid(value.episode, 1)) {
    return { season: value.season, episode: value.episode };
  }
}

export function isLastEpisode(
  episode: TrackingEpisode | undefined,
  progress: TrackingProgress | undefined,
  cumulative?: boolean,
): boolean {
  if (!episode) return false;
  if (cumulative) {
    const total = progress?.total ?? progress?.available?.length;
    return Boolean(total && total > 0 && episode.episode === total);
  }
  const list = progress?.available ?? [];
  const regular = list.filter(item => item.season > 0);
  const pool = regular.length ? regular : list;
  if (pool.length) {
    let last = pool[0];
    for (const item of pool) {
      if (item.season > last.season || (item.season === last.season && item.episode > last.episode)) {
        last = item;
      }
    }
    return episode.season === last.season && episode.episode === last.episode;
  }
  return Boolean(progress?.total && progress.total > 0 && episode.episode === progress.total);
}
