export type TorrentFileInfo = {
  index: number;
  name: string;
  path?: string;
  size: number;
};

export type EpisodeTarget = { season?: number; episode: number };

const VIDEO_EXTENSIONS = /\.(mp4|mkv|avi|webm|mov|ts|flv|wmv|m4v)$/i;
const NOT_EPISODE = /(^|[^a-z])(sample|trailer|featurette|extras?)([^a-z]|$)/i;

const SEASON_EPISODE = [
  /s(\d{1,2})[ ._-]*e(\d{1,3})(?!\d)/i,
  /(?<!\d)(\d{1,2})x(\d{2,3})(?!\d)/i,
];
const EPISODE_ONLY = [
  /(?:^|[^a-z])(?:e|ep|episode)[ ._-]*(\d{1,3})(?!\d)/i,
  /(?:серия|серии|эпизод)[ ._-]*(\d{1,3})(?!\d)/i,
  /(\d{1,3})[ ._-]*(?:серия|эпизод)/i,
];
const SEASON_FOLDER =
  /(?:season|сезон)[ ._-]*(\d{1,2})|(?:^|\/)s(\d{1,2})(?:\/|$)/i;

const STRIP_NON_EPISODE_TOKENS =
  /\b(?:2160p|1440p|1080p|720p|480p|360p|4k|8k|hdr10\+?|h\.?264|h\.?265|x264|x265|av1|10bit|8bit|aac|ddp?5\.1|(?:19|20)\d{2})\b/gi;

/** Season and episode from a Torrentio JSON link or episode/season titles. */
export const episodeTargetFromMetadata = (
  link?: string,
  episodeTitle?: string,
  seasonTitle?: string,
): EpisodeTarget | undefined => {
  if (link?.startsWith("{")) {
    try {
      const payload = JSON.parse(link);
      const episode = Number(payload?.episode);
      if (Number.isInteger(episode) && episode > 0) {
        const season = Number(payload?.season);
        return Number.isInteger(season) && season > 0
          ? { season, episode }
          : { episode };
      }
    } catch {
      // Ignore malformed JSON links.
    }
  }
  if (!episodeTitle) return undefined;
  const cleanedTitle = episodeTitle.replace(STRIP_NON_EPISODE_TOKENS, " ").trim();
  if (!cleanedTitle) return undefined;
  const parsed = parseEpisode({ index: 0, name: cleanedTitle, path: seasonTitle, size: 0 });
  if (parsed) return parsed;
  if (!seasonTitle && !/^\d{1,3}\.?$/.test(cleanedTitle)) return undefined;
  const seasonMatch = seasonTitle?.match(/(\d{1,2})/);
  // A standalone 1-3 digit number, optionally followed by punctuation as in
  // "1. Pilot", "10." or "Chapter 3: X". Digits glued to letters or more
  // digits (720p, x264, 2049) and decimals (5.1) do not count.
  const epMatch = cleanedTitle.match(/(?:^|\s)(\d{1,3})(?=[\s.:)\-]|$)(?!\.\d)/);
  if (!epMatch) return undefined;
  return {
    season: seasonMatch ? Number(seasonMatch[1]) : undefined,
    episode: Number(epMatch[1]),
  };
};

const parseEpisode = (
  file: TorrentFileInfo,
): { season?: number; episode: number } | undefined => {
  for (const pattern of SEASON_EPISODE) {
    const match = file.name.match(pattern);
    if (match) return { season: Number(match[1]), episode: Number(match[2]) };
  }
  const folder = (file.path ?? "").match(SEASON_FOLDER);
  const season = folder ? Number(folder[1] ?? folder[2]) : undefined;
  for (const pattern of EPISODE_ONLY) {
    const match = file.name.match(pattern);
    if (match) return { season, episode: Number(match[1]) };
  }
  return undefined;
};

const largest = (files: TorrentFileInfo[]) =>
  files.reduce((best, file) => (file.size > best.size ? file : best)).index;

/**
 * Picks the video file to stream from a torrent. Movies take the largest
 * video; series episodes match the target season/episode inside season packs.
 */
export const pickVideoFileIndex = (
  files: TorrentFileInfo[],
  target?: EpisodeTarget,
): number => {
  const videos = files.filter((file) => VIDEO_EXTENSIONS.test(file.name));
  if (videos.length === 0) return files[0]?.index ?? 0;
  const episodes = videos.filter((file) => !NOT_EPISODE.test(file.name));
  const candidates = episodes.length > 0 ? episodes : videos;
  if (!target || candidates.length === 1) return largest(candidates);

  const matching = candidates.filter((file) => {
    const parsed = parseEpisode(file);
    return (
      parsed?.episode === target.episode &&
      (parsed.season === undefined ||
        target.season === undefined ||
        parsed.season === target.season)
    );
  });
  if (matching.length > 0) return largest(matching);

  if (candidates.some((file) => parseEpisode(file))) return largest(candidates);
  const ordered = [...candidates].sort((a, b) =>
    (a.path ?? a.name).localeCompare(b.path ?? b.name, undefined, {
      numeric: true,
    }),
  );
  return ordered[target.episode - 1]?.index ?? largest(candidates);
};
