import { mainStorage } from "../storage";
import { animeTracker } from "./anime";
import { mappedEntry, type MappingRow } from "./mappings";
import { traktTracker } from "./trakt";
import { getTrackerConnection, type TrackerConnection } from "./trackerAccounts";
import { TRACKER_SERVICES, type TrackerId } from "./trackerAuth";
import {
  sameTrackingEpisode,
  validTrackerId,
  type TrackingAction,
  type TrackingEpisode,
  type TrackingMatch,
  type TrackingProgress,
  type TrackingTitle,
} from "./types";

export type Connections = Partial<Record<TrackerId, TrackerConnection>>;
export type ManualChoice = TrackerId | "combined";
export const animeServices = ["myanimelist", "anilist"] as const;
export const trackerFor = (id: TrackerId) => id === "trakt" ? traktTracker : animeTracker;
export const serviceName = (id: TrackerId) => TRACKER_SERVICES.find(service => service.id === id)!.name;
export const shortServiceName = (id: TrackerId) =>
  id === "myanimelist" ? "MAL" : id === "anilist" ? "AniList" : "Trakt";

export async function trackingConnections(): Promise<Connections> {
  const settled = await Promise.allSettled(TRACKER_SERVICES.map(({ id }) => getTrackerConnection(id)));
  if (settled.every(result => result.status === "rejected")) {
    const error = settled[0];
    if (error.status === "rejected") throw error.reason;
  }
  return Object.fromEntries(settled.flatMap(result =>
    result.status === "fulfilled" && result.value ? [[result.value.service, result.value]] : [],
  ));
}

function pairKey(accounts: Connections) {
  const mal = accounts.myanimelist?.name;
  const ani = accounts.anilist?.name;
  return mal && ani ? JSON.stringify([mal, ani]) : undefined;
}

const combineKey = "tracking:combine-anime";
export function animeCombined(accounts: Connections): boolean {
  const key = pairKey(accounts);
  return Boolean(key && mainStorage.getString(combineKey) === key);
}

export function setAnimeCombined(accounts: Connections, enable: boolean) {
  const key = pairKey(accounts);
  if (enable && key) mainStorage.setString(combineKey, key);
  else mainStorage.delete(combineKey);
}

export const animeOnly = (id: TrackerId) => mainStorage.getBool(`tracking:anime-only:${id}`, true);
export const setAnimeOnly = (id: TrackerId, enabled: boolean) => mainStorage.setBool(`tracking:anime-only:${id}`, enabled);

export function trackerChoices(accounts: Connections, anime: boolean): ManualChoice[] {
  const connected = TRACKER_SERVICES.map(({ id }) => id).filter(id => Boolean(accounts[id]));
  if (!connected.length) return TRACKER_SERVICES.map(({ id }) => id);
  const eligible = connected.filter(id => id === "trakt" || anime || !animeOnly(id));
  if (animeCombined(accounts) && animeServices.every(id => eligible.includes(id))) {
    return eligible.includes("trakt") ? ["trakt", "combined"] : ["combined"];
  }
  return eligible;
}

export const choiceServices = (choice: ManualChoice): readonly TrackerId[] => choice === "combined" ? animeServices : [choice];

const MATCH_KEY_PREFIX = "tracking:match-v1:";

export const buildProviderTrackingScope = (
  sourceAuthor: string | undefined,
  providerValue: string,
  titleIdentity: string | readonly [string, string],
): string => JSON.stringify(["provider", sourceAuthor, providerValue, titleIdentity]);

export const buildLocalTrackingScope = (localId: string): string =>
  JSON.stringify(["local", localId]);

export const buildExternalTrackingScope = (itemKey: string): string =>
  JSON.stringify(["external", itemKey]);

export const withMappingScope = (title: TrackingTitle, mappingScope: string): TrackingTitle => ({
  ...title,
  scope: JSON.stringify(["mapping-override", title.scope, mappingScope]),
});

const localCleanupHooks = new Set<(localIds: ReadonlySet<string>) => void>();

export function registerLocalTrackingCleanup(listener: (localIds: ReadonlySet<string>) => void): () => void {
  localCleanupHooks.add(listener);
  return () => { localCleanupHooks.delete(listener); };
}

function matchKey(connection: TrackerConnection, title: TrackingTitle) {
  return MATCH_KEY_PREFIX + JSON.stringify([connection.service, connection.name, title.kind, title.scope]);
}

function isLocalTrackingScope(scopeValue: string, localIds: ReadonlySet<string>): boolean {
  let scope: unknown;
  try {
    scope = JSON.parse(scopeValue);
  } catch {
    return false;
  }
  if (!Array.isArray(scope)) return false;
  if (scope[0] === "local" && typeof scope[1] === "string") {
    return localIds.has(scope[1]);
  }
  if (scope[0] === "mapping-override" && typeof scope[1] === "string") {
    return isLocalTrackingScope(scope[1], localIds);
  }
  return false;
}

export function forgetLocalTracking(localIds: ReadonlySet<string>): string[] {
  if (!localIds.size) return [];
  const removedScopes = new Set<string>();
  for (const key of mainStorage.getKeys()) {
    if (!key.startsWith(MATCH_KEY_PREFIX)) continue;
    let parts: unknown;
    try {
      parts = JSON.parse(key.slice(MATCH_KEY_PREFIX.length));
    } catch {
      continue;
    }
    if (!Array.isArray(parts) || typeof parts[3] !== "string") continue;
    if (isLocalTrackingScope(parts[3], localIds)) {
      mainStorage.delete(key);
      removedScopes.add(parts[3]);
    }
  }
  for (const cleanup of localCleanupHooks) {
    try { cleanup(localIds); } catch { /* Ignore cleanup hook errors. */ }
  }
  return Array.from(removedScopes);
}

export function savedMatch(connection: TrackerConnection, title: TrackingTitle): TrackingMatch | null | undefined {
  return mainStorage.getObject<TrackingMatch | null>(matchKey(connection, title));
}

export function saveMatch(connection: TrackerConnection, title: TrackingTitle, match: TrackingMatch | null | undefined): void {
  const key = matchKey(connection, title);
  if (match === undefined) mainStorage.delete(key);
  else mainStorage.setObject(key, match);
}

export async function resolveManualMatch(
  connection: TrackerConnection,
  title: TrackingTitle,
  rows: readonly MappingRow[],
  source: TrackingEpisode | undefined,
  signal?: AbortSignal,
) {
  const manual = savedMatch(connection, title);
  if (manual !== undefined) return manual || undefined;
  const tracker = trackerFor(connection.service);
  const direct = validTrackerId(title.ids?.[connection.service]);
  const mapped = mappedEntry(rows, connection.service, title.kind, source);
  if (source && mapped && mapped.id !== direct) {
    const match = await tracker.byId(connection, mapped.id, title.kind, signal);
    if (match) return match;
  }
  if (direct) {
    const match = await tracker.byId(connection, direct, title.kind, signal);
    if (match) return match;
  }
  if (mapped && mapped.id !== direct && !source) {
    const match = await tracker.byId(connection, mapped.id, title.kind, signal);
    if (match) return match;
  }
  return direct ? undefined : tracker.lookup(connection, title, signal);
}

export function earlierUnwatched(progress: TrackingProgress, selected: TrackingEpisode): TrackingEpisode[] {
  const eligible = (progress.available ?? []).filter(item => selected.season === 0
    ? item.season === 0 && item.episode <= selected.episode
    : item.season > 0 && (item.season < selected.season ||
      (item.season === selected.season && item.episode <= selected.episode)));
  if (!eligible.some(item => sameTrackingEpisode(item, selected))) eligible.push(selected);
  return eligible.filter(item => !progress.watched.some(watched => sameTrackingEpisode(item, watched)));
}

export interface TrackingWrite {
  connection: TrackerConnection;
  match: TrackingMatch;
  action: TrackingAction;
}

export async function applyTrackingWrites(writes: readonly TrackingWrite[]) {
  const outcomes = await Promise.allSettled(writes.map(({ connection, match, action }) =>
    trackerFor(connection.service).update(connection, match, action)));
  return outcomes.map((outcome, index) => ({ write: writes[index], outcome }));
}
