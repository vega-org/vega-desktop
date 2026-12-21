import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../../platform/host";
import { cacheStorage, mainStorage } from "../storage";
import { getTmdbApiKey } from "../hooks/useTmdbStory";
import { requestTrackerJson, type TrackerId } from "./trackerAuth";
import { validTrackerId, type TrackingEpisode, type TrackingMatch, type TrackingTitle } from "./types";

export type MappingStatus = { rows: number; checkedAt: number };
export type MappingRow = {
  season: number;
  service: "anilist" | "mal";
  target: number;
  input: string;
  output: string;
};
export type MappedEpisode = { id: string; episode: number; review: boolean };
type EpisodeMapping = { id: string; episode?: number; review?: boolean };

const enabledKey = "tracking:mapping-enabled";
const updatesKey = "tracking:mapping-auto-update";
let refreshTask: { forced: boolean; result: Promise<MappingStatus> } | undefined;
let lastAttempt: number | undefined;

const invokeMapping = async <T>(command: string, args?: object): Promise<T> => {
  try {
    return await invoke<T>(command, args as Record<string, unknown> | undefined);
  } catch (error) {
    throw new Error(typeof error === "string" ? error : "Could not access anime mappings.");
  }
};

export const mappingEnabled = () => mainStorage.getBool(enabledKey, true);
export const mappingUpdates = () => mainStorage.getBool(updatesKey, true);
export const setMappingEnabled = (value: boolean) => mainStorage.setBool(enabledKey, value);
export const setMappingUpdates = (value: boolean) => mainStorage.setBool(updatesKey, value);
export const mappingStatus = () => invokeMapping<MappingStatus | null>("anime_mapping_status");

export async function refreshMappings(force = false): Promise<MappingStatus | null> {
  if (!mappingEnabled() || (!force && !mappingUpdates())) return mappingStatus();
  if (refreshTask) {
    if (!force || refreshTask.forced) return refreshTask.result;
    await refreshTask.result.catch(() => {});
    return refreshMappings(true);
  }
  if (!force && lastAttempt !== undefined && Date.now() - lastAttempt < 3_600_000) return mappingStatus();
  lastAttempt = Date.now();
  const pending = invokeMapping<MappingStatus>("refresh_anime_mapping", { force })
    .finally(() => { if (refreshTask?.result === pending) refreshTask = undefined; });
  refreshTask = { forced: force, result: pending };
  return pending;
}

export async function clearMappings(): Promise<void> {
  lastAttempt = Date.now();
  await invokeMapping("clear_anime_mapping");
}

export async function loadMappingRows(title: TrackingTitle, signal?: AbortSignal): Promise<MappingRow[]> {
  const imdb = /^tt\d{1,16}$/.test(title.imdbId || "") ? title.imdbId : undefined;
  const tmdb = validTrackerId(title.tmdbId);
  if (!mappingEnabled() || (!imdb && !tmdb)) return [];
  const args = { tmdb, imdb, movie: title.kind === "movie" };
  const rows = await invokeMapping<MappingRow[]>("anime_mapping_rows", args);
  signal?.throwIfAborted();
  if (rows.length || tmdb || !imdb || args.movie || !await mappingStatus()) return rows;

  // The index uses TMDB numbering for series. Resolve an IMDb-only show when
  // the user or the build has configured TMDB access.
  const key = getTmdbApiKey();
  if (!key) return rows;
  const cacheKey = `tracking:tmdb-series:${imdb}`;
  let resolved = validTrackerId(cacheStorage.getString(cacheKey));
  if (!resolved) {
    try {
      const query = new URLSearchParams({ api_key: key, external_source: "imdb_id" });
      const result = await requestTrackerJson<{ tv_results?: { id: number }[] }>(
        `https://api.themoviedb.org/3/find/${imdb}?${query}`, {}, signal,
      );
      if (result.tv_results?.length === 1) resolved = validTrackerId(result.tv_results[0].id);
      if (resolved) cacheStorage.setString(cacheKey, resolved);
    } catch {
      signal?.throwIfAborted();
      return rows;
    }
  }
  return resolved ? invokeMapping<MappingRow[]>("anime_mapping_rows", { ...args, tmdb: resolved }) : rows;
}

function interval(range: string): [number, number] | undefined {
  const match = /^(\d{1,8})(?:-(\d{0,8}))?$/.exec(range);
  if (!match) return;
  const start = Number(match[1]);
  const end = match[2] === undefined ? start : match[2] === "" ? Infinity : Number(match[2]);
  if (start <= end) return [start, end];
}

export function convertEpisode(rows: readonly MappingRow[], number: number): EpisodeMapping | undefined {
  if (!Number.isSafeInteger(number) || number < 1) return;
  const results: EpisodeMapping[] = [];
  for (const row of rows) {
    const input = interval(row.input);
    const id = validTrackerId(row.target);
    if (!id || !input || number < input[0] || number > input[1]) continue;
    const [ranges, ratioText] = row.output.split("|");
    const ratio = Number(ratioText ?? 1);
    if (!Number.isSafeInteger(ratio) || !ratio) continue;
    let offset = ratio > 0 ? (number - input[0] + 1) * ratio - 1 : Math.floor((number - input[0]) / -ratio);
    for (const segment of ranges.split(",")) {
      const target = interval(segment);
      if (!target || !Number.isSafeInteger(offset)) break;
      if (target[0] + offset <= target[1]) {
        const episode = target[0] + offset;
        if (episode > 0 && Number.isSafeInteger(episode)) {
          results.push({ id, episode, review: ratio !== 1 || row.season === 0 });
        }
        break;
      }
      offset -= target[1] - target[0] + 1;
    }
  }
  // Overlapping source ranges require a manual match.
  return results.length === 1 ? results[0] : undefined;
}

export async function mappedTmdbId(
  service: "myanimelist" | "anilist",
  remoteId: string,
  kind: "movie" | "series",
): Promise<number | undefined> {
  if (!isTauriRuntime() || !mappingEnabled() || !/^\d+$/.test(remoteId)) return undefined;
  const target = Number(remoteId);
  if (!Number.isSafeInteger(target) || target <= 0) return undefined;
  try {
    const id = await invoke<number | null>("anime_mapping_tmdb_id", {
      service,
      target,
      movie: kind === "movie",
    });
    return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

export function mappedEntry(
  rows: readonly MappingRow[],
  service: TrackerId,
  kind: TrackingTitle["kind"],
  source?: TrackingEpisode,
): EpisodeMapping | undefined {
  if (service === "trakt") return;
  const dbService = service === "myanimelist" ? "mal" : service;
  const candidates = rows.filter(row => row.service === dbService);
  if (kind === "movie") return convertEpisode(candidates.filter(row => row.season === -1), 1);
  if (source) return convertEpisode(candidates.filter(row => row.season === source.season), source.episode);
  const ids = new Set(candidates.map(row => validTrackerId(row.target)).filter(Boolean));
  const [id] = ids;
  if (ids.size === 1 && id) return { id };
}

export function belongsToShow(
  rows: readonly MappingRow[],
  service: TrackerId,
  remoteId: string,
): boolean {
  if (service === "trakt") return false;
  const dbService = service === "myanimelist" ? "mal" : service;
  return rows.some(row => row.service === dbService && validTrackerId(row.target) === remoteId);
}

export function mappedEpisodes(
  rows: readonly MappingRow[],
  kind: TrackingTitle["kind"],
  episode?: TrackingEpisode,
): Partial<Record<"anilist" | "myanimelist", MappedEpisode>> | undefined {
  if (!rows.length || (kind !== "movie" && !episode)) return undefined;
  const result: Partial<Record<"anilist" | "myanimelist", MappedEpisode>> = {};
  for (const service of ["anilist", "myanimelist"] as const) {
    const entry = mappedEntry(rows, service, kind, episode);
    if (entry && entry.episode !== undefined) {
      result[service] = { id: entry.id, episode: entry.episode, review: Boolean(entry.review) };
    }
  }
  return result.anilist || result.myanimelist ? result : undefined;
}

export function mappedMatch(
  title: TrackingTitle,
  service: "anilist" | "myanimelist",
  mapped: MappedEpisode,
): TrackingMatch {
  return {
    id: mapped.id,
    kind: title.kind,
    title: title.title,
    url: service === "anilist"
      ? `https://anilist.co/anime/${mapped.id}`
      : `https://myanimelist.net/anime/${mapped.id}`,
  };
}
