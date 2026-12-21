import type { EpisodeLink } from "../providers/types";
import { shouldExcludeAdultHistory } from "../providers/adultProvider";
import { cacheStorage, watchHistoryStorage, type WatchHistoryItem } from "../storage";
import useWatchHistoryStore from "../zustand/watchHistrory";
import { getWatchHistoryAfterMark } from "../player/upNext";

interface EpisodeOrderKey {
  season?: number;
  episode: number;
  explicit: boolean;
}

const MULTI_EPISODE_PATTERN =
  /(?:e|episode\s*|ep\s*)\d+\s*(?:[-–,&/]|\band\b)\s*(?:e|episode\s*|ep\s*)?\d+/i;
const FRACTIONAL_EPISODE_PATTERN =
  /(?:e|episode\s*|ep\s*|^\s*)\d+\.\d{1,2}(?!\d)(?:\D|$)/i;
const EXPLICIT_SEASON_EPISODE_PATTERN =
  /(?:^|[^a-z0-9])s(\d{1,3})[ ._-]*e(\d{1,4})(?!\d)/i;
const CROSS_SEASON_EPISODE_PATTERN =
  /(?:^|[^a-z0-9])(\d{1,3})x(\d{1,4})(?!\d)/i;
const TITLE_SEASON_PATTERN =
  /(?:^|[^a-z0-9])(?:season[ ._-]*|s)(\d{1,3})(?!\d)/i;
const FOLDER_SEASON_PATTERN =
  /(?:^|[/ ._-])(?:season[ ._-]*|s)(\d{1,3})(?!\d)/i;
const EXPLICIT_EPISODE_PATTERN =
  /(?:^|[^a-z0-9])(?:episode|ep|e)[ .:_#-]*(\d{1,4})(?!\d)/i;
const PART_EPISODE_PATTERN =
  /(?:^|[^a-z0-9])(?:part|pt)[ .:_#-]*(\d{1,4})(?!\d)/i;
const PUNCTUATED_LEADING_NUMBER_PATTERN =
  /^\s*(\d{1,4})(?:\s*$|\s*[.:_-](?!\d))/;
const SPACE_LEADING_NUMBER_PATTERN = /^\s*(\d{1,4})\s+\S/;

function parseEpisodeOrderKey(
  title?: string,
  seasonTitle = "",
): EpisodeOrderKey | undefined {
  if (!title?.trim()) {
    return undefined;
  }
  if (
    MULTI_EPISODE_PATTERN.test(title) ||
    FRACTIONAL_EPISODE_PATTERN.test(title)
  ) {
    return undefined;
  }

  const seasonEpisodeMatch =
    title.match(EXPLICIT_SEASON_EPISODE_PATTERN) ||
    title.match(CROSS_SEASON_EPISODE_PATTERN);
  if (seasonEpisodeMatch) {
    const season = Number(seasonEpisodeMatch[1]);
    const episode = Number(seasonEpisodeMatch[2]);
    if (Number.isInteger(episode) && episode >= 0) {
      return { season, episode, explicit: true };
    }
  }

  const seasonMatch =
    title.match(TITLE_SEASON_PATTERN) ||
    seasonTitle.match(FOLDER_SEASON_PATTERN);
  const season = seasonMatch ? Number(seasonMatch[1]) : undefined;

  const explicitEpisodeMatch =
    title.match(EXPLICIT_EPISODE_PATTERN) || title.match(PART_EPISODE_PATTERN);
  if (explicitEpisodeMatch) {
    const episode = Number(explicitEpisodeMatch[1]);
    if (Number.isInteger(episode) && episode >= 0) {
      return { season, episode, explicit: true };
    }
  }

  const punctuatedMatch = title.match(PUNCTUATED_LEADING_NUMBER_PATTERN);
  if (punctuatedMatch) {
    const episode = Number(punctuatedMatch[1]);
    if (Number.isInteger(episode) && episode >= 0) {
      return { season, episode, explicit: true };
    }
  }

  const spaceMatch = title.match(SPACE_LEADING_NUMBER_PATTERN);
  if (spaceMatch) {
    const episode = Number(spaceMatch[1]);
    if (Number.isInteger(episode) && episode >= 0) {
      return { season, episode, explicit: false };
    }
  }

  return undefined;
}

function compareEpisodeOrderKeys(
  a: EpisodeOrderKey,
  b: EpisodeOrderKey,
): number {
  if (a.season !== undefined && b.season !== undefined && a.season !== b.season) {
    return a.season - b.season;
  }
  return a.episode - b.episode;
}

/**
 * Returns true when numbered titles in [episodes] run from higher to lower,
 * as on providers that list newest episodes first.
 */
export function isDescendingEpisodeOrder<T extends { title?: string }>(
  episodes: readonly T[],
  seasonTitle = "",
): boolean {
  if (episodes.length < 2) {
    return false;
  }

  const allKeys: EpisodeOrderKey[] = [];
  const explicitKeys: EpisodeOrderKey[] = [];
  for (const episode of episodes) {
    const key = parseEpisodeOrderKey(episode.title, seasonTitle);
    if (!key) {
      continue;
    }
    allKeys.push(key);
    if (key.explicit) {
      explicitKeys.push(key);
    }
  }

  let keys: EpisodeOrderKey[];
  if (explicitKeys.length >= 2 && explicitKeys.length * 2 >= episodes.length) {
    keys = explicitKeys;
  } else if (
    allKeys.length === episodes.length &&
    allKeys.length >= 2 &&
    (allKeys.length > 2 ||
      compareEpisodeOrderKeys(allKeys[0], allKeys[1]) === 1)
  ) {
    keys = allKeys;
  } else {
    return false;
  }

  let descending = 0;
  let ascending = 0;
  for (let i = 1; i < keys.length; i++) {
    const diff = compareEpisodeOrderKeys(keys[i - 1], keys[i]);
    if (diff > 0) {
      descending++;
    } else if (diff < 0) {
      ascending++;
    }
  }

  return descending > 0 && descending >= ascending * 2;
}

/**
 * Returns [episodes] in chronological (earliest-first) order without mutating
 * the input array. Returns the same reference when already ascending or when
 * episode numbers are absent or ambiguous.
 */
export function toChronologicalEpisodes<T extends { title?: string }>(
  episodes: T[],
  seasonTitle = "",
): T[] {
  return isDescendingEpisodeOrder(episodes, seasonTitle)
    ? [...episodes].reverse()
    : episodes;
}

/**
 * Episodes from the start of [episodes] up to and including the one with
 * [link]. [episodes] must be in chronological episode order.
 */
export function episodesUpTo<T extends { link: string }>(
  episodes: T[],
  link: string,
): T[] {
  const index = episodes.findIndex((episode) => episode.link === link);
  return index === -1 ? [] : episodes.slice(0, index + 1);
}

export function readEpisodeProgress(
  episode: { id?: string; sourceLink?: string; link?: string },
  fallbackKeys: string[] = [],
): { position: number; duration: number } | undefined {
  const keys = [
    episode.id,
    episode.sourceLink,
    episode.link,
    ...fallbackKeys,
  ].filter((key): key is string => Boolean(key));
  for (const key of keys) {
    const raw = cacheStorage.getString(key);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as { position?: number; duration?: number };
      if (
        typeof parsed?.position === "number" &&
        typeof parsed?.duration === "number" &&
        parsed.duration > 0
      ) {
        return { position: parsed.position, duration: parsed.duration };
      }
    } catch {
      // Ignore malformed cache progress.
    }
  }
  return undefined;
}

export function writeEpisodeProgress(
  episode: { id?: string; sourceLink?: string; link?: string },
  position: number,
  duration: number,
  extraKeys: string[] = [],
): void {
  const serialized = JSON.stringify({ position, duration });
  const keys = new Set(
    [episode.id, episode.sourceLink, episode.link, ...extraKeys].filter(
      (key): key is string => Boolean(key),
    ),
  );
  keys.forEach((key) => cacheStorage.setString(key, serialized));
}

export function markEpisodesWatched<T extends EpisodeLink>(
  episodes: T[],
  watched: boolean,
  options: {
    title: string;
    poster?: string;
    background?: string;
    provider: string;
    infoUrl: string;
    type: string;
    seasonTitle?: string;
    seasonEpisodes?: EpisodeLink[];
    getFallbackKeys?: (episode: T) => string[];
  },
): void {
  if (episodes.length === 0) {
    return;
  }
  const position = watched ? 1 : 0;
  const duration = watched ? 1 : 0;
  episodes.forEach((episode) => {
    const extraKeys = options.getFallbackKeys?.(episode) || [];
    if (watched) {
      writeEpisodeProgress(episode, position, duration, extraKeys);
    } else {
      const keys = new Set(
        [episode.id, episode.sourceLink, episode.link, ...extraKeys].filter(
          (key): key is string => Boolean(key),
        ),
      );
      keys.forEach((key) => cacheStorage.delete(key));
    }
  });

  if (shouldExcludeAdultHistory(options.provider)) {
    return;
  }

  const history = watchHistoryStorage.getWatchHistory();
  const existing = history
    .filter(
      (item) =>
        item.link === options.infoUrl &&
        (!item.provider || item.provider === options.provider),
    )
    .reduce<WatchHistoryItem | undefined>((latest, item) => {
      const time = item.timestamp || item.lastPlayed || 0;
      return !latest || time > (latest.timestamp || latest.lastPlayed || 0)
        ? item
        : latest;
    }, undefined);

  const next = getWatchHistoryAfterMark(existing, {
    title: options.title,
    poster: options.poster,
    background: options.background,
    providerValue: options.provider,
    infoUrl: options.infoUrl,
    type: options.type,
    seasonTitle: options.seasonTitle,
    seasonEpisodes: options.seasonEpisodes || episodes,
    markedEpisodes: episodes,
    watched,
    readProgress: (episode) =>
      readEpisodeProgress(
        episode,
        options.getFallbackKeys?.(episode as T) || [],
      ),
  });

  if (next && next !== existing) {
    if (existing && existing.id !== next.id) {
      watchHistoryStorage.removeFromWatchHistory(existing.id, existing);
    }
    watchHistoryStorage.addToWatchHistory(next);
    useWatchHistoryStore.setState({
      history: watchHistoryStorage.getWatchHistory().map((item) => ({
        ...item,
        lastPlayed: item.timestamp,
        currentTime: item.progress || 0,
      })),
    });
  }
}
