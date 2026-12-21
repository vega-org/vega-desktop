import type { TrackerConnection } from "./trackerAccounts";
import type { TrackerId } from "./trackerAuth";

export type TrackingEpisode = { season: number; episode: number };
export type EpisodeSuggestion = { season?: number; episode?: number; automatic: boolean };
export type ScrobbleEvent = "start" | "pause";

export interface TrackingTitle {
  /** Identifies this title in its provider, local, or external library. */
  scope: string;
  title: string;
  kind: "movie" | "series";
  isAnime?: boolean;
  imdbId?: string;
  tmdbId?: number | string;
  ids?: Partial<Record<TrackerId, string | number>>;
  episode?: TrackingEpisode;
}

export interface TrackingMatch {
  id: string;
  title: string;
  kind: TrackingTitle["kind"];
  year?: number;
  overview?: string;
  /** Cover art URL when the tracker supplies one. */
  poster?: string;
  url: string;
  malId?: string;
}

export const LIST_STATUSES = [
  "Watching", "Completed", "On hold", "Dropped", "Plan to watch", "Rewatching",
] as const;
export type ListStatus = (typeof LIST_STATUSES)[number];

export interface TrackingProgress {
  total?: number;
  count: number;
  watched: TrackingEpisode[];
  available?: TrackingEpisode[];
  next?: TrackingEpisode;
  movieWatched: boolean;
  hasEntry: boolean;
  status?: ListStatus;
  score?: number;
}

export type TrackingAction =
  | { type: "movie"; watched: boolean; at?: string; automatic?: boolean }
  | { type: "episodes"; episodes: TrackingEpisode[]; watched: boolean; at?: string }
  | { type: "progress"; count: number; automatic?: boolean }
  | { type: "status"; status: ListStatus }
  | { type: "rating"; score?: number }
  | { type: "delete" };

/** A permanent rejection of the requested edit, independent of network access. */
export class InvalidTrackingUpdate extends Error {}

export interface ManualTracker {
  lookup(connection: TrackerConnection, title: TrackingTitle, signal?: AbortSignal): Promise<TrackingMatch | undefined>;
  byId(connection: TrackerConnection, id: string, kind: TrackingTitle["kind"], signal?: AbortSignal): Promise<TrackingMatch | undefined>;
  search(connection: TrackerConnection, title: TrackingTitle, query: string, page: number, signal?: AbortSignal): Promise<TrackingMatch[]>;
  progress(connection: TrackerConnection, match: TrackingMatch, signal?: AbortSignal): Promise<TrackingProgress>;
  /** "unchanged" means the tracker already had this progress or a later episode. */
  update(connection: TrackerConnection, match: TrackingMatch, action: TrackingAction): Promise<void | "unchanged">;
  scrobble?(
    connection: TrackerConnection,
    match: TrackingMatch,
    episode: TrackingEpisode | undefined,
    event: ScrobbleEvent,
    percent: number,
    signal?: AbortSignal,
  ): Promise<void>;
  episodeTitle?(
    connection: TrackerConnection,
    match: TrackingMatch,
    episode: TrackingEpisode,
    signal?: AbortSignal,
  ): Promise<string | undefined>;
}

export function validTrackerId(value: unknown): string | undefined {
  if (typeof value !== "number" && typeof value !== "string") return;
  const id = String(value).trim();
  if (/^[1-9]\d{0,14}$/.test(id)) return id;
}

export function sameTrackingEpisode(a: TrackingEpisode, b: TrackingEpisode): boolean {
  return a.season === b.season && a.episode === b.episode;
}
