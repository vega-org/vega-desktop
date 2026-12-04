import { findEpisodeDownload, sortDownloadedEpisodes } from "../downloadLibrary";
import { cacheStorage, type WatchHistoryItem } from "../storage";
import {
  isSubtitleDownloadItem,
  type DownloadItem,
} from "../zustand/downloadStore";

const isCompletedVideoDownload = (item: DownloadItem): boolean =>
  item.status === "completed" &&
  Boolean(item.filePath) &&
  !isSubtitleDownloadItem(item);

export const hasCachedContentInfo = (
  link: string,
  providerValue?: string,
): boolean => {
  if (!link) return false;
  if (providerValue && cacheStorage.getString(`contentInfo:${providerValue}:${link}`)) {
    return true;
  }
  return Boolean(cacheStorage.getString(link));
};

const getSeasonDownloadItems = (
  downloads: Record<string, DownloadItem>,
  target: DownloadItem,
): DownloadItem[] => {
  const siblings = Object.values(downloads).filter((item) => {
    if (!isCompletedVideoDownload(item)) {
      return false;
    }
    const sameShow =
      (target.infoUrl && item.infoUrl === target.infoUrl) ||
      ((target.showName || target.title) &&
        (item.showName || item.title) === (target.showName || target.title));
    if (!sameShow) {
      return false;
    }
    if (target.seasonTitle && item.seasonTitle) {
      return item.seasonTitle === target.seasonTitle;
    }
    return true;
  });

  const sorted = sortDownloadedEpisodes(siblings);
  if (!sorted.some((item) => item.id === target.id)) {
    return [target, ...sorted];
  }
  return sorted;
};

export interface OfflinePlayerState {
  episodeList: Array<{
    id: string;
    title: string;
    link: string;
    localFile: true;
    sourceLink?: string;
    skip?: DownloadItem["skip"];
  }>;
  linkIndex: number;
  type: string;
  directUrl: string;
  primaryTitle: string;
  secondaryTitle?: string;
  poster: {
    poster?: string;
    background?: string;
  };
  providerValue: string;
  infoUrl?: string;
  doNotTrack?: boolean;
}

export const buildOfflinePlayerStateForDownload = (
  target: DownloadItem,
  downloads: Record<string, DownloadItem>,
  options: {
    fallbackTitle?: string;
    fallbackPoster?: string;
    fallbackBackground?: string;
    fallbackProvider?: string;
    fallbackInfoUrl?: string;
    fallbackType?: string;
  } = {},
): OfflinePlayerState => {
  const playableItems = getSeasonDownloadItems(downloads, target);
  const linkIndex = Math.max(
    0,
    playableItems.findIndex((item) => item.id === target.id),
  );
  const metadata = playableItems[0] || target;
  const resolvedInfoUrl =
    target.infoUrl || metadata.infoUrl || options.fallbackInfoUrl;

  return {
    episodeList: playableItems.map((candidate) => ({
      id: candidate.id,
      title: candidate.episodeName || candidate.title,
      link: candidate.filePath,
      localFile: true,
      sourceLink: candidate.sourceLink,
      skip: candidate.skip,
    })),
    linkIndex,
    type:
      target.type ||
      options.fallbackType ||
      (playableItems.length > 1 ? "series" : "movie"),
    directUrl: target.filePath,
    primaryTitle:
      target.showName ||
      metadata.showName ||
      options.fallbackTitle ||
      target.title,
    secondaryTitle: target.seasonTitle,
    poster: {
      poster: metadata.poster || target.poster || options.fallbackPoster,
      background:
        metadata.background || target.background || options.fallbackBackground,
    },
    providerValue:
      target.provider ||
      metadata.provider ||
      options.fallbackProvider ||
      "vega",
    infoUrl: resolvedInfoUrl,
    doNotTrack: !resolvedInfoUrl,
  };
};

export const findCompletedDownloadForInfo = (
  downloads: Record<string, DownloadItem>,
  infoUrl: string,
  providerValue?: string,
): DownloadItem | undefined => {
  if (!infoUrl) return undefined;
  const matching = Object.values(downloads).filter(
    (item) =>
      isCompletedVideoDownload(item) &&
      item.infoUrl === infoUrl &&
      (!providerValue || !item.provider || item.provider === providerValue),
  );
  return sortDownloadedEpisodes(matching)[0];
};

export const resolveHistoryOfflinePlayback = (
  entry: Pick<
    WatchHistoryItem,
    "link" | "title" | "provider" | "poster" | "background" | "seasonTitle" | "episodeTitle" | "episode" | "type" | "isSeries"
  >,
  downloads: Record<string, DownloadItem>,
): OfflinePlayerState | null => {
  if (!entry || entry.provider === "local") {
    return null;
  }
  if (hasCachedContentInfo(entry.link, entry.provider)) {
    return null;
  }
  const completed = Object.values(downloads).filter(isCompletedVideoDownload);
  const matched =
    findEpisodeDownload(completed, {
      downloadId: entry.episode?.id || "",
      infoUrl: entry.link,
      link: entry.episode?.sourceLink || entry.episode?.link,
      seasonTitle: entry.seasonTitle,
      episodeName: entry.episode?.title || entry.episodeTitle,
    }) || findCompletedDownloadForInfo(downloads, entry.link, entry.provider);

  if (!matched) {
    return null;
  }

  return buildOfflinePlayerStateForDownload(matched, downloads, {
    fallbackTitle: entry.title,
    fallbackPoster: entry.poster,
    fallbackBackground: entry.background,
    fallbackProvider: entry.provider,
    fallbackInfoUrl: entry.link,
    fallbackType: entry.type || (entry.isSeries ? "series" : "movie"),
  });
};
