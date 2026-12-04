import {
  isSubtitleDownloadItem,
  type DownloadItem,
} from "./zustand/downloadStore";
import { extractEpisodeNumberFromName, hashDownloadId } from "./downloadId";

const getSeasonNumber = (item: DownloadItem): number => {
  const match = item.seasonTitle?.match(/\d+/);
  return match ? Number(match[0]) : 0;
};

const getEpisodeNumber = (item: DownloadItem): number => {
  const parsedNumber = extractEpisodeNumberFromName(
    item.episodeName,
    item.seasonTitle,
  );
  if (parsedNumber !== undefined) {
    return parsedNumber;
  }
  const idMatch = item.id.match(/_E(\d+)$/i);
  if (idMatch) {
    return Number(idMatch[1]);
  }
  const source = item.episodeName || item.title;
  const titleMatch = source.match(/(?:episode|episodes|ep|e)[\s_.-]*(\d+)/i);
  return titleMatch ? Number(titleMatch[1]) : Number.MAX_SAFE_INTEGER;
};

export const sortDownloadedEpisodes = (
  items: DownloadItem[],
): DownloadItem[] =>
  [...items].sort((a, b) => {
    const seasonDifference = getSeasonNumber(a) - getSeasonNumber(b);
    if (seasonDifference !== 0) {
      return seasonDifference;
    }
    if (a.episodeIndex !== undefined && b.episodeIndex !== undefined) {
      return a.episodeIndex - b.episodeIndex;
    }
    const episodeDifference = getEpisodeNumber(a) - getEpisodeNumber(b);
    if (episodeDifference !== 0) {
      return episodeDifference;
    }
    return (
      (a.createdAt || a.completedAt || 0) -
        (b.createdAt || b.completedAt || 0) || a.id.localeCompare(b.id)
    );
  });

export interface FindEpisodeDownloadTarget {
  downloadId: string;
  infoUrl?: string;
  link?: string;
  seasonTitle?: string;
  episodeName?: string;
}

const normalizeEpisodeLabel = (value?: string): string =>
  (value || "").trim().toLowerCase().replace(/\s+/g, " ");

const episodeNamesMatch = (
  a?: string,
  b?: string,
  seasonTitle?: string,
): boolean => {
  const normalizedA = normalizeEpisodeLabel(a);
  const normalizedB = normalizeEpisodeLabel(b);
  if (normalizedA && normalizedB && normalizedA === normalizedB) {
    return true;
  }
  const numA = extractEpisodeNumberFromName(a, seasonTitle);
  const numB = extractEpisodeNumberFromName(b, seasonTitle);
  return numA !== undefined && numB !== undefined && numA === numB;
};

export const isConflictingEpisodeDownload = (
  item: DownloadItem,
  target: FindEpisodeDownloadTarget,
): boolean => {
  if (target.infoUrl && item.infoUrl && item.infoUrl !== target.infoUrl) {
    return true;
  }
  if (
    target.seasonTitle &&
    item.seasonTitle &&
    item.seasonTitle !== target.seasonTitle
  ) {
    return true;
  }
  if (target.episodeName && item.episodeName) {
    return !episodeNamesMatch(
      item.episodeName,
      target.episodeName,
      target.seasonTitle || item.seasonTitle,
    );
  }
  if (
    target.link &&
    item.sourceLink &&
    item.sourceLink !== target.link &&
    target.episodeName &&
    !item.episodeName
  ) {
    return true;
  }
  return false;
};

export const findEpisodeDownload = (
  downloads: DownloadItem[],
  target: FindEpisodeDownloadTarget,
): DownloadItem | undefined => {
  const items = downloads.filter((item) => !isSubtitleDownloadItem(item));

  if (target.infoUrl && target.link) {
    const linkMatches = items.filter(
      (item) =>
        item.infoUrl === target.infoUrl && item.sourceLink === target.link,
    );
    if (linkMatches.length > 0) {
      return (
        linkMatches.find(
          (item) =>
            (!target.seasonTitle || item.seasonTitle === target.seasonTitle) &&
            (!target.episodeName ||
              episodeNamesMatch(
                item.episodeName,
                target.episodeName,
                target.seasonTitle,
              )),
        ) ||
        linkMatches.find(
          (item) =>
            !target.seasonTitle || item.seasonTitle === target.seasonTitle,
        ) ||
        linkMatches[0]
      );
    }
  }

  if (target.infoUrl && target.seasonTitle && target.episodeName) {
    const normalizedTargetName = normalizeEpisodeLabel(target.episodeName);
    const matchBySeasonEpisode = items.find(
      (item) =>
        item.infoUrl === target.infoUrl &&
        item.seasonTitle === target.seasonTitle &&
        normalizeEpisodeLabel(item.episodeName) === normalizedTargetName,
    );
    if (matchBySeasonEpisode) {
      return matchBySeasonEpisode;
    }
  }

  if (target.downloadId) {
    const matchById = items.find(
      (item) =>
        item.id === target.downloadId &&
        !isConflictingEpisodeDownload(item, target),
    );
    if (matchById) {
      return matchById;
    }
  }

  if (target.link) {
    const matchBySourceLink = items.find(
      (item) =>
        item.sourceLink === target.link &&
        (!target.infoUrl || !item.infoUrl || item.infoUrl === target.infoUrl),
    );
    if (matchBySourceLink) {
      return matchBySourceLink;
    }
  }

  return undefined;
};

export const findEpisodeSubtitleDownloads = (
  downloads: DownloadItem[],
  target: FindEpisodeDownloadTarget & { videoDownloadId?: string },
): DownloadItem[] =>
  downloads.filter((item) => {
    if (!isSubtitleDownloadItem(item)) {
      return false;
    }
    if (
      target.infoUrl &&
      target.link &&
      item.infoUrl === target.infoUrl &&
      item.sourceLink === target.link
    ) {
      return true;
    }
    if (
      target.videoDownloadId &&
      item.id.startsWith(`${target.videoDownloadId}_subtitle_`)
    ) {
      return true;
    }
    return Boolean(
      target.downloadId &&
        item.id.startsWith(`${target.downloadId}_subtitle_`) &&
        !isConflictingEpisodeDownload(item, target),
    );
  });

export const resolveEpisodeDownloadId = (
  baseId: string,
  downloads: Record<string, DownloadItem>,
  target: FindEpisodeDownloadTarget,
): string => {
  const existing = downloads[baseId];
  if (!existing || !isConflictingEpisodeDownload(existing, target)) {
    return baseId;
  }
  return `${baseId}_${hashDownloadId(target.link || target.episodeName || baseId)}`;
};
