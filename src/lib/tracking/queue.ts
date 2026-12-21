import { mainStorage } from "../storage";
import { toast as showAppToast } from "../zustand/toastStore";
import {
  registerLocalTrackingCleanup,
  resolveManualMatch,
  shortServiceName,
  trackerFor,
} from "./manualTracking";
import { loadMappingRows, type MappingRow } from "./mappings";
import { autoUpdateToast, manualCorrectionAt, markEarlier, recordManualCorrection } from "./preferences";
import { getTrackerConnection, type TrackerConnection } from "./trackerAccounts";
import { TRACKER_SERVICES, TrackerHttpError, type TrackerId } from "./trackerAuth";
import {
  InvalidTrackingUpdate,
  sameTrackingEpisode,
  type ManualTracker,
  type TrackingAction,
  type TrackingEpisode,
  type TrackingMatch,
  type TrackingTitle,
} from "./types";

export interface QueuedPlaybackUpdate {
  service: TrackerId;
  accountName: string;
  title: TrackingTitle;
  match?: TrackingMatch;
  episode?: TrackingEpisode;
  action: "start" | "pause" | "watched";
  percent: number;
  at: string;
  createdAt: number;
  confirmed?: boolean;
}

export type SubmitPlaybackUpdate = Omit<QueuedPlaybackUpdate, "service" | "accountName" | "createdAt"> & {
  createdAt?: number;
};

type QueueRuntime = {
  getConnection: (service: TrackerId) => Promise<TrackerConnection | undefined>;
  getTracker: (service: TrackerId) => ManualTracker;
  loadRows: (title: TrackingTitle) => Promise<MappingRow[]>;
  resolveMatch: typeof resolveManualMatch;
  showToast: (message: string) => void;
  now: () => number;
};

const defaultRuntime: QueueRuntime = {
  getConnection: getTrackerConnection,
  getTracker: trackerFor,
  loadRows: title => loadMappingRows(title),
  resolveMatch: resolveManualMatch,
  showToast: message => showAppToast({ type: "success", message }),
  now: () => Date.now(),
};

let runtime: QueueRuntime = defaultRuntime;

export function configureQueueRuntime(overrides?: Partial<QueueRuntime>): void {
  runtime = overrides ? { ...defaultRuntime, ...overrides } : defaultRuntime;
  for (const key of rateLimits.keys()) clearRateLimit(key);
  cancelVersions.clear();
}

const PENDING_PREFIX = "tracking:pending-v1:";
const START_STALE_MS = 60_000;
const MIN_RATE_LIMIT_MS = 5_000;
const DEFAULT_RATE_LIMIT_MS = 30_000;
const MAX_RATE_LIMIT_MS = 300_000;

type UpdateFailure = (service: TrackerId, willRetry: boolean) => void;
const failureListeners = new Set<UpdateFailure>();
const queueListeners = new Set<() => void>();
const running = new Map<TrackerId, Promise<void>>();
const runningByKey = new Map<string, Promise<void>>();
const rateLimits = new Map<string, { until: number; timer: ReturnType<typeof setTimeout> }>();
const cancelVersions = new Map<string, number>();

function clearRateLimit(key: string) {
  const limit = rateLimits.get(key);
  if (limit) clearTimeout(limit.timer);
  rateLimits.delete(key);
}

function retryAfterRateLimit(service: TrackerId, key: string, delay: number) {
  clearRateLimit(key);
  const timer = setTimeout(() => {
    rateLimits.delete(key);
    if (!readQueue(key).length) return;
    void runtime.getConnection(service).then(live => {
      if (live && queueKey(service, live.name) === key) return drain(service);
    }).catch(() => {});
  }, delay);
  rateLimits.set(key, { until: runtime.now() + delay, timer });
}

export function subscribePendingQueue(listener: () => void): () => void {
  queueListeners.add(listener);
  return () => { queueListeners.delete(listener); };
}

export function onWatchedUpdateFailure(listener: UpdateFailure): () => void {
  failureListeners.add(listener);
  return () => { failureListeners.delete(listener); };
}

function notifyQueue() {
  for (const listener of queueListeners) {
    try { listener(); } catch { /* Ignore subscriber errors. */ }
  }
}

function notifyFailure(service: TrackerId, willRetry: boolean) {
  for (const listener of failureListeners) {
    try { listener(service, willRetry); } catch { /* Ignore subscriber errors. */ }
  }
}

const queueKey = (service: TrackerId, accountName: string) =>
  PENDING_PREFIX + JSON.stringify([service, accountName]);

const readQueue = (key: string): QueuedPlaybackUpdate[] => {
  const value = mainStorage.getObject<QueuedPlaybackUpdate[]>(key);
  return Array.isArray(value) ? value : [];
};

const writeQueue = (key: string, items: QueuedPlaybackUpdate[]) => {
  if (items.length) mainStorage.setObject(key, items);
  else mainStorage.delete(key);
  notifyQueue();
};

const itemIdentity = (item: QueuedPlaybackUpdate) =>
  JSON.stringify([
    item.action,
    item.title.scope,
    item.title.kind,
    item.match?.id ?? null,
    item.episode?.season ?? null,
    item.episode?.episode ?? null,
    item.at,
    item.createdAt,
  ]);

function baseScope(scopeValue: string): string | undefined {
  try {
    const parsed = JSON.parse(scopeValue);
    if (Array.isArray(parsed) && parsed[0] === "mapping-override" && typeof parsed[1] === "string") {
      return parsed[1];
    }
  } catch { /* Non-JSON or simple scope. */ }
  return undefined;
}

function matchesTitleScope(itemScope: string, targetScope: string): boolean {
  if (itemScope === targetScope) return true;
  return baseScope(itemScope) === targetScope;
}

function isSupersededByManualEdit(service: TrackerId, accountName: string, item: QueuedPlaybackUpdate): boolean {
  if (item.confirmed) return false;
  const directAt = manualCorrectionAt(service, accountName, item.title);
  if (directAt && item.createdAt <= directAt) return true;
  const root = baseScope(item.title.scope);
  if (root) {
    const rootAt = manualCorrectionAt(service, accountName, { ...item.title, scope: root });
    if (rootAt && item.createdAt <= rootAt) return true;
  }
  return false;
}

function isLocalScopeString(scopeValue: string, localIds: ReadonlySet<string>): boolean {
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
    return isLocalScopeString(scope[1], localIds);
  }
  return false;
}

function sameEpisode(a?: TrackingEpisode, b?: TrackingEpisode): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return sameTrackingEpisode(a, b);
}

export const pendingCount = (service: TrackerId, accountName: string): number =>
  readQueue(queueKey(service, accountName)).length;

export function cancelPending(
  service: TrackerId,
  accountName: string,
  title: TrackingTitle,
  matchId?: string,
): Promise<void> | undefined {
  const key = queueKey(service, accountName);
  cancelVersions.set(key, (cancelVersions.get(key) ?? 0) + 1);
  const current = readQueue(key);
  const kept = current.filter(item => {
    if (item.title.kind !== title.kind) return true;
    if (matchId && item.match?.id === matchId) return false;
    return !matchesTitleScope(item.title.scope, title.scope);
  });
  if (kept.length === current.length) return;
  writeQueue(key, kept);
  return runningByKey.get(key);
}

export async function prepareManualCorrection(
  connection: TrackerConnection,
  title: TrackingTitle,
  match: TrackingMatch,
  action: TrackingAction,
): Promise<void> {
  if (action.type === "rating") return;
  recordManualCorrection(connection.service, connection.name, title);
  // A request already sent to the service must settle before the correction.
  await cancelPending(connection.service, connection.name, title, match.id);
}

export function forgetLocalPending(localIds: ReadonlySet<string>): void {
  if (!localIds.size) return;
  for (const key of mainStorage.getKeys()) {
    if (!key.startsWith(PENDING_PREFIX)) continue;
    const current = readQueue(key);
    const kept = current.filter(item => !isLocalScopeString(item.title.scope, localIds));
    if (kept.length !== current.length) {
      cancelVersions.set(key, (cancelVersions.get(key) ?? 0) + 1);
      writeQueue(key, kept);
    }
  }
}

export function submit(connection: TrackerConnection, update: SubmitPlaybackUpdate): void {
  const key = queueKey(connection.service, connection.name);
  const entry: QueuedPlaybackUpdate = {
    ...update,
    service: connection.service,
    accountName: connection.name,
    createdAt: update.createdAt ?? runtime.now(),
  };
  const current = readQueue(key);
  let next: QueuedPlaybackUpdate[];
  if (entry.action === "watched") {
    const existingIndex = current.findIndex(item =>
      item.action === "watched" &&
      item.title.kind === entry.title.kind &&
      item.title.scope === entry.title.scope &&
      (item.match?.id ?? null) === (entry.match?.id ?? null) &&
      sameEpisode(item.episode, entry.episode),
    );
    if (existingIndex >= 0) {
      if (entry.confirmed && !current[existingIndex].confirmed) {
        next = current.map((item, idx) =>
          idx === existingIndex ? { ...item, confirmed: true } : item,
        );
        writeQueue(key, next);
      }
      void drain(connection.service).catch(() => {});
      return;
    }
    next = [...current, entry];
  } else {
    const filtered = current.filter(item =>
      item.action === "watched" ||
      item.title.scope !== entry.title.scope ||
      !sameEpisode(item.episode, entry.episode),
    );
    next = [...filtered, entry];
  }
  writeQueue(key, next);
  void drain(connection.service).catch(() => {});
}

async function earlierBatchForTrakt(
  connection: TrackerConnection,
  match: TrackingMatch,
  episode: TrackingEpisode | undefined,
): Promise<TrackingEpisode[] | undefined> {
  if (!episode || match.kind !== "series" || connection.service !== "trakt") return undefined;
  if (episode.season < 1 || !markEarlier("trakt", connection.name)) return undefined;
  try {
    const progress = await runtime.getTracker("trakt").progress(connection, match);
    const seen = new Set(progress.watched.map(item => `${item.season}:${item.episode}`));
    const batch = (progress.available ?? []).filter(item =>
      item.season > 0 &&
      (item.season < episode.season || (item.season === episode.season && item.episode < episode.episode)) &&
      !seen.has(`${item.season}:${item.episode}`),
    );
    return batch.length ? [...batch, episode] : undefined;
  } catch {
    return undefined;
  }
}

function formatToastMessage(service: TrackerId, item: QueuedPlaybackUpdate): string {
  const name = shortServiceName(service);
  if (item.title.kind === "movie" || !item.episode) {
    return `${name} updated: ${item.title.title}`;
  }
  const label = service === "trakt"
    ? `S${item.episode.season}E${item.episode.episode}`
    : `Episode ${item.episode.episode}`;
  return `${name} updated: ${item.title.title} · ${label}`;
}

function removeItem(key: string, identity: string) {
  const current = readQueue(key);
  const kept = current.filter(item => itemIdentity(item) !== identity);
  if (kept.length !== current.length) writeQueue(key, kept);
}

function hasItem(key: string, identity: string): boolean {
  return readQueue(key).some(item => itemIdentity(item) === identity);
}

async function processUpdates(service: TrackerId, ignoreBackoff: boolean): Promise<void> {
  const initial = await runtime.getConnection(service);
  if (!initial) return;
  const key = queueKey(service, initial.name);
  const waitUntil = rateLimits.get(key)?.until ?? 0;
  if (!ignoreBackoff && runtime.now() < waitUntil) return;
  clearRateLimit(key);

  const job = (async () => {
    const attempted = new Set<string>();
    while (true) {
      const live = await runtime.getConnection(service);
      if (!live || live.name !== initial.name || live.revision !== initial.revision) return;

      const items = readQueue(key);
      const next = items.find(item => !attempted.has(itemIdentity(item)));
      if (!next) return;
      const identity = itemIdentity(next);
      attempted.add(identity);

      if (isSupersededByManualEdit(service, live.name, next)) {
        removeItem(key, identity);
        continue;
      }

      if (next.action === "start" && runtime.now() - Date.parse(next.at) >= START_STALE_MS) {
        removeItem(key, identity);
        continue;
      }

      const startCancelVersion = cancelVersions.get(key) ?? 0;

      try {
        let match = next.match;
        if (!match) {
          const rows = next.title.imdbId || next.title.tmdbId
            ? await runtime.loadRows(next.title).catch(() => [])
            : [];
          match = await runtime.resolveMatch(live, next.title, rows, next.episode);
        }

        const afterLookup = await runtime.getConnection(service);
        if (!afterLookup || afterLookup.name !== initial.name || afterLookup.revision !== initial.revision) {
          return;
        }
        if ((cancelVersions.get(key) ?? 0) !== startCancelVersion && !hasItem(key, identity)) {
          continue;
        }
        if (!hasItem(key, identity)) continue;
        if (isSupersededByManualEdit(service, afterLookup.name, next)) {
          removeItem(key, identity);
          continue;
        }
        if (!match) {
          removeItem(key, identity);
          continue;
        }

        const tracker = runtime.getTracker(service);
        if (next.action === "watched") {
          let result: void | "unchanged";
          if (service === "trakt") {
            if (next.title.kind === "movie") {
              result = await tracker.update(afterLookup, match, {
                type: "movie",
                watched: true,
                at: next.at,
                automatic: !next.confirmed,
              });
            } else if (next.episode) {
              const batch = await earlierBatchForTrakt(afterLookup, match, next.episode);
              if (!hasItem(key, identity)) continue;
              result = await tracker.update(afterLookup, match, {
                type: "episodes",
                episodes: batch ?? [next.episode],
                watched: true,
                at: next.at,
              });
            } else {
              removeItem(key, identity);
              continue;
            }
          } else if (next.title.kind === "movie") {
            result = await tracker.update(afterLookup, match, {
              type: "movie",
              watched: true,
              automatic: !next.confirmed,
            });
          } else if (next.episode) {
            result = await tracker.update(afterLookup, match, {
              type: "progress",
              count: next.episode.episode,
              automatic: !next.confirmed,
            });
          } else {
            removeItem(key, identity);
            continue;
          }

          if (!hasItem(key, identity)) continue;
          removeItem(key, identity);
          if (result !== "unchanged" && !next.confirmed && autoUpdateToast()) {
            runtime.showToast(formatToastMessage(service, next));
          }
        } else {
          await tracker.scrobble?.(afterLookup, match, next.episode, next.action, next.percent);
          removeItem(key, identity);
        }
      } catch (error) {
        if (!hasItem(key, identity)) continue;
        const isHttp = error instanceof TrackerHttpError;
        const status = isHttp ? error.status : undefined;
        if (error instanceof InvalidTrackingUpdate || status === 400 || status === 404 || status === 422) {
          removeItem(key, identity);
          if (next.action === "watched") notifyFailure(service, false);
          continue;
        }
        if (isHttp && status === 429) {
          const delay = Math.min(
            MAX_RATE_LIMIT_MS,
            Math.max(MIN_RATE_LIMIT_MS, error.retryAfterMs ?? DEFAULT_RATE_LIMIT_MS),
          );
          retryAfterRateLimit(service, key, delay);
        }
        if (next.action === "watched") notifyFailure(service, true);
        break;
      }
    }
  })().finally(() => {
    if (runningByKey.get(key) === job) runningByKey.delete(key);
  });

  runningByKey.set(key, job);
  await job;
}

export function drain(service: TrackerId, opts?: { ignoreBackoff?: boolean }): Promise<void> {
  const active = running.get(service);
  if (active) return active;
  const job = processUpdates(service, Boolean(opts?.ignoreBackoff)).finally(() => {
    if (running.get(service) === job) running.delete(service);
  });
  running.set(service, job);
  return job;
}

export async function drainAll(opts?: { ignoreBackoff?: boolean }): Promise<void> {
  await Promise.allSettled(TRACKER_SERVICES.map(({ id }) => drain(id, opts)));
}

registerLocalTrackingCleanup(forgetLocalPending);
