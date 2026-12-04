import type { EpisodeLink } from "../providers/types";
import { settingsStorage } from "../storage/SettingsStorage";
import type { WatchHistoryItem } from "../storage/WatchHistoryStorage";
import { getEpisodeIdentity } from "../utils/episodeIdentity";

export const WATCHED_FRACTION = 0.85;

/** The user's "Mark as watched at" setting, as a fraction. */
export const getWatchedFraction = (): number => {
  try {
    return settingsStorage.getWatchedFraction();
  } catch {
    return WATCHED_FRACTION;
  }
};

export const isWatched = (position = 0, duration = 0): boolean =>
  Number.isFinite(position) &&
  Number.isFinite(duration) &&
  duration > 0 &&
  position / duration > getWatchedFraction();

/** The episode after [current] in [episodes], if there is one. */
export const getNextEpisode = <T extends EpisodeLink>(
  episodes: T[] | undefined,
  current: EpisodeLink | undefined,
): T | undefined => {
  if (!episodes || !current) {
    return undefined;
  }
  const identity = getEpisodeIdentity(current);
  const index = episodes.findIndex(
    (episode) =>
      episode === current ||
      (identity !== "" && getEpisodeIdentity(episode) === identity),
  );
  return index < 0 ? undefined : episodes[index + 1];
};

const sameEpisode = (a?: EpisodeLink, b?: EpisodeLink): boolean => {
  if (!a || !b) {
    return false;
  }
  const idA = getEpisodeIdentity(a);
  const idB = getEpisodeIdentity(b);
  if (idA && idB && idA === idB) {
    return true;
  }
  const linkA = a.sourceLink || a.link;
  const linkB = b.sourceLink || b.link;
  return Boolean(linkA && linkB && linkA === linkB);
};

export interface ManualWatchHistoryContext {
  title: string;
  poster?: string;
  background?: string;
  providerValue: string;
  infoUrl: string;
  type: string;
  seasonTitle?: string;
  /** All episodes of the active season in chronological order (ascending). */
  seasonEpisodes: EpisodeLink[];
  /** Episodes that were manually marked watched or unwatched. */
  markedEpisodes: EpisodeLink[];
  watched: boolean;
  readProgress: (
    episode: EpisodeLink,
  ) => { position: number; duration: number } | null | undefined;
  now?: number;
}

/**
 * Computes the updated WatchHistoryItem after episodes are manually marked
 * watched or unwatched from MetaPage. Returns [existing] itself when no
 * change is needed.
 */
export const getWatchHistoryAfterMark = (
  existing: WatchHistoryItem | undefined,
  context: ManualWatchHistoryContext,
): WatchHistoryItem | undefined => {
  const {
    title,
    poster,
    background,
    providerValue,
    infoUrl,
    type,
    seasonTitle,
    seasonEpisodes,
    markedEpisodes,
    watched,
    readProgress,
    now = Date.now(),
  } = context;

  if (markedEpisodes.length === 0) {
    return existing;
  }

  const episodes = seasonEpisodes.length > 0 ? seasonEpisodes : markedEpisodes;
  let firstMarkedIndex = -1;
  let lastMarkedIndex = -1;
  for (let i = 0; i < episodes.length; i++) {
    if (markedEpisodes.some((marked) => sameEpisode(marked, episodes[i]))) {
      if (firstMarkedIndex < 0) {
        firstMarkedIndex = i;
      }
      lastMarkedIndex = i;
    }
  }
  if (lastMarkedIndex < 0) {
    return existing;
  }

  const isMovie = (existing?.type || type) === "movie";

  if (isMovie) {
    if (!existing) {
      return existing;
    }
    const touchesExisting =
      markedEpisodes.some((marked) => sameEpisode(marked, existing.episode)) ||
      episodes.length <= 1;
    if (!touchesExisting) {
      return existing;
    }
    const existingPos = existing.progress ?? existing.currentTime ?? 0;
    const existingDur = existing.duration ?? 0;
    if (watched) {
      if (isWatched(existingPos, existingDur)) {
        return existing;
      }
      const duration = existingDur > 1 ? existingDur : 1;
      const nextTime = Math.max(now, (existing.timestamp || 0) + 1);
      return {
        ...existing,
        progress: duration,
        currentTime: duration,
        duration,
        timestamp: nextTime,
        lastPlayed: nextTime,
      };
    }
    if (existingPos === 0 && existingDur === 0) {
      return existing;
    }
    const nextTime = Math.max(now, (existing.timestamp || 0) + 1);
    return {
      ...existing,
      progress: 0,
      currentTime: 0,
      duration: 0,
      timestamp: nextTime,
      lastPlayed: nextTime,
    };
  }

  const currentIndex = existing?.episode
    ? episodes.findIndex((episode) => sameEpisode(episode, existing.episode))
    : -1;

  if (!watched) {
    if (!existing) {
      return existing;
    }
    const firstMarked = episodes[firstMarkedIndex];
    const isCurrentMarked = markedEpisodes.some((marked) =>
      sameEpisode(marked, existing.episode),
    );
    const existingPos = existing.progress ?? existing.currentTime ?? 0;
    const existingDur = existing.duration ?? 0;
    const shouldRewindToEarlier =
      !isCurrentMarked &&
      currentIndex >= 0 &&
      firstMarkedIndex < currentIndex &&
      (existingPos <= 0 || isWatched(existingPos, existingDur));

    if (!isCurrentMarked && !shouldRewindToEarlier) {
      return existing;
    }
    if (
      sameEpisode(firstMarked, existing.episode) &&
      existingPos === 0 &&
      existingDur === 0
    ) {
      return existing;
    }
    const nextTime = Math.max(now, (existing.timestamp || 0) + 1);
    return {
      ...existing,
      id: getEpisodeIdentity(firstMarked) || existing.id,
      episode: firstMarked,
      episodeTitle: firstMarked.title || seasonTitle || existing.seasonTitle,
      seasonTitle: seasonTitle ?? existing.seasonTitle,
      progress: 0,
      currentTime: 0,
      duration: 0,
      timestamp: nextTime,
      lastPlayed: nextTime,
    };
  }

  // Series + watched === true
  const isEpisodeWatched = (episode: EpisodeLink): boolean => {
    if (markedEpisodes.some((marked) => sameEpisode(marked, episode))) {
      return true;
    }
    const progress = readProgress(episode);
    return isWatched(progress?.position, progress?.duration);
  };

  let nextUnwatched: EpisodeLink | undefined;
  for (let i = lastMarkedIndex + 1; i < episodes.length; i++) {
    if (!isEpisodeWatched(episodes[i])) {
      nextUnwatched = episodes[i];
      break;
    }
  }

  if (!existing) {
    if (!nextUnwatched || !infoUrl || !providerValue) {
      return existing;
    }
    const nextProgress = readProgress(nextUnwatched);
    const resume =
      nextProgress && nextProgress.position > 0 && nextProgress.duration > 0;
    return {
      id: getEpisodeIdentity(nextUnwatched) || infoUrl,
      title,
      episodeTitle: nextUnwatched.title || seasonTitle,
      seasonTitle,
      episode: nextUnwatched,
      type,
      isSeries: type === "series",
      poster,
      background,
      provider: providerValue,
      link: infoUrl,
      progress: resume ? nextProgress.position : 0,
      currentTime: resume ? nextProgress.position : 0,
      duration: resume ? nextProgress.duration : 0,
      timestamp: now,
      lastPlayed: now,
    };
  }

  if (currentIndex >= 0 && lastMarkedIndex < currentIndex) {
    return existing;
  }

  const existingPos = existing.progress ?? existing.currentTime ?? 0;
  const existingDur = existing.duration ?? 0;
  if (
    currentIndex < 0 &&
    !nextUnwatched &&
    !isWatched(existingPos, existingDur)
  ) {
    return existing;
  }

  if (nextUnwatched) {
    const nextProgress = readProgress(nextUnwatched);
    const resume =
      nextProgress && nextProgress.position > 0 && nextProgress.duration > 0;
    const nextTime = Math.max(now, (existing.timestamp || 0) + 1);
    return {
      ...existing,
      id: getEpisodeIdentity(nextUnwatched) || existing.id,
      episode: nextUnwatched,
      episodeTitle: nextUnwatched.title || seasonTitle || existing.seasonTitle,
      seasonTitle: seasonTitle ?? existing.seasonTitle,
      progress: resume ? nextProgress.position : 0,
      currentTime: resume ? nextProgress.position : 0,
      duration: resume ? nextProgress.duration : 0,
      timestamp: nextTime,
      lastPlayed: nextTime,
    };
  }

  const lastMarked = episodes[lastMarkedIndex];
  if (sameEpisode(lastMarked, existing.episode)) {
    if (isWatched(existingPos, existingDur)) {
      return existing;
    }
    const duration = existingDur > 1 ? existingDur : 1;
    const nextTime = Math.max(now, (existing.timestamp || 0) + 1);
    return {
      ...existing,
      progress: duration,
      currentTime: duration,
      duration,
      timestamp: nextTime,
      lastPlayed: nextTime,
    };
  }

  const nextTime = Math.max(now, (existing.timestamp || 0) + 1);
  return {
    ...existing,
    id: getEpisodeIdentity(lastMarked) || existing.id,
    episode: lastMarked,
    episodeTitle: lastMarked.title || seasonTitle || existing.seasonTitle,
    seasonTitle: seasonTitle ?? existing.seasonTitle,
    progress: 1,
    currentTime: 1,
    duration: 1,
    timestamp: nextTime,
    lastPlayed: nextTime,
  };
};
