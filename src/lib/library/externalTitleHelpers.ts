import { providerManager } from "../services/ProviderManager";
import { buildExternalTrackingScope } from "../tracking/manualTracking";
import type { TrackerId } from "../tracking/trackerAuth";
import type { TrackingTitle } from "../tracking/types";
import type { ExternalListItem, ExternalListRouteContext } from "./externalListTypes";

const SEASON_SUFFIX =
  /\s*(?:[-:]\s*)?(?:\b(?:season|part|cour)\s*(?:\d+|ii|iii|iv|v|vi)\b|\b\d+(?:st|nd|rd|th)\s+(?:season|part|cour)\b|\bs\d{1,2}\b|\bfinal\s+season\b|\bthe\s+movie\b|\bmovie\b|\bova\b|\bona\b|\bspecials?\b|\b(?:ii|iii|iv|v|vi)\b)\s*$/i;

/** Strip year, season, part and subtitle details, leaving the series name. */
export function baseTitle(title: string): string {
  let base = title
    .replace(/\s*[([]\s*\d{4}\s*[)\]]/g, "")
    .replace(/\s+\b(?:19|20)\d{2}\b\s*$/, "");
  for (let i = 0; i < 4; i++) {
    const next = base.replace(SEASON_SUFFIX, "");
    if (next === base) break;
    base = next;
  }
  base = base.split(/\s*[:：]\s+|\s+[-–—]\s+/)[0];
  return base.replace(/[\s:\-–—,.]+$/, "").trim();
}

export function titleSuggestions(title: string, altTitle?: string): string[] {
  const seen = new Set([title.trim().toLowerCase()]);
  const out: string[] = [];
  for (const candidate of [altTitle, baseTitle(title), altTitle && baseTitle(altTitle)]) {
    const clean = candidate?.trim();
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    out.push(clean);
  }
  return out;
}

export function safeExternalUrl(url?: string): string | undefined {
  const trimmed = url?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

export type PostTestManager = Pick<
  typeof providerManager,
  "getMetaData" | "getEpisodes" | "getStream"
>;

/** Open the post and resolve the first playable link to at least one stream without touching history or trackers. */
export async function testProviderPost(
  providerValue: string,
  link: string,
  signal: AbortSignal,
  manager: PostTestManager = providerManager,
): Promise<string> {
  const info = await manager.getMetaData({ link, provider: providerValue, signal });
  const linkList = info?.linkList ?? [];
  if (linkList.length === 0) throw new Error("No episodes or links found");
  let streamLink: string | undefined;
  for (const entry of linkList) {
    streamLink = entry.directLinks?.find((direct) => direct.link)?.link;
    if (streamLink) break;
    if (entry.episodesLink) {
      const episodes = await manager.getEpisodes({
        url: entry.episodesLink,
        providerValue,
        signal,
      });
      streamLink = episodes.find((episode) => episode.link)?.link;
      if (streamLink) break;
    }
  }
  if (!streamLink) throw new Error("No playable link found");
  const streams = await manager.getStream({
    link: streamLink,
    type: info.type || "movie",
    providerValue,
    signal,
  });
  if (!streams?.length) throw new Error("No streams found");
  return `Works · ${streams.length} stream${streams.length === 1 ? "" : "s"}`;
}

export function buildExternalTrackingTitle(
  item: ExternalListItem | ExternalListRouteContext,
): { title: TrackingTitle; preferredService?: TrackerId } {
  const preferredService: TrackerId | undefined =
    item.service === "trakt" || item.service === "anilist" || item.service === "myanimelist"
      ? item.service
      : undefined;
  const tmdbId =
    item.tmdbId ??
    (item.service === "tmdb" && /^\d+$/.test(item.remoteId) ? Number(item.remoteId) : undefined);

  return {
    title: {
      scope: buildExternalTrackingScope(item.key),
      title: item.title,
      kind: item.kind,
      isAnime:
        item.service === "anilist" ||
        item.service === "myanimelist" ||
        Boolean(item.anilistId || item.malId),
      imdbId: item.imdbId,
      tmdbId,
      ids: {
        trakt: item.service === "trakt" ? item.remoteId : undefined,
        anilist: item.service === "anilist" ? item.remoteId : item.anilistId,
        myanimelist: item.service === "myanimelist" ? item.remoteId : item.malId,
      },
    },
    preferredService,
  };
}
