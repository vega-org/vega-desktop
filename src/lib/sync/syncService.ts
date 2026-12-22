import { cacheStorage, mainStorage, watchHistoryStorage, watchListStorage } from "../storage";
import {isTauriRuntime} from "../../platform/host";
import type { WatchHistoryItem } from "../storage/WatchHistoryStorage";
import { WatchHistoryKeys } from "../storage/WatchHistoryStorage";
import {
  WatchListKeys,
  type LibraryCollection,
  type WatchListItem,
} from "../storage/WatchListStorage";
import { useDownloadStore, type DownloadItem } from "../zustand/downloadStore";
import useWatchHistoryStore from "../zustand/watchHistrory";
import useWatchListStore from "../zustand/watchListStore";
import {
  getTombstoneKey,
  getDownloadMediaKey,
  mergeSyncManifests,
  VEGA_SYNC_SCHEMA_VERSION,
  type SyncTombstone,
  type SyncedDownload,
  type SyncedHistory,
  type SyncedLibraryCollection,
  type SyncedWatchListItem,
  type VegaSyncManifest,
} from "./manifest";
import {
  getDesktopRelativePath,
  getDesktopSyncRoot,
  readDesktopSyncManifests,
  resolveDesktopSyncFile,
  writeDesktopSyncManifest,
} from "./desktopManifestStorage";

const DEVICE_ID_KEY = "vega-sync-device-id";
const REVISION_KEY = "vega-sync-revision";
const TOMBSTONES_KEY = "vega-sync-tombstones";
const PROGRESS_CLEARED_KEY = "vega-sync-progress-cleared-at";
const PUBLISH_DELAY_MS = 3000;

export const clearSyncTombstonesForRestore = (): void => {
  mainStorage.delete(TOMBSTONES_KEY);
  mainStorage.delete(PROGRESS_CLEARED_KEY);
};

export const getProgressClearedAt = () =>
  mainStorage.getNumber(PROGRESS_CLEARED_KEY) || 0;

const isWatchProgressJson = (raw?: string): boolean => {
  if (!raw || !raw.startsWith("{")) return false;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return (
      Boolean(parsed) &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as { position?: unknown }).position === "number" &&
      typeof (parsed as { duration?: unknown }).duration === "number" &&
      Object.keys(parsed as object).length === 2
    );
  } catch {
    return false;
  }
};

export const clearLocalWatchProgress = (): void => {
  for (const key of cacheStorage.getKeys()) {
    if (isWatchProgressJson(cacheStorage.getString(key))) {
      cacheStorage.delete(key);
    }
  }
  for (const key of mainStorage.getKeys()) {
    if (key.startsWith("watch_history_progress_")) {
      mainStorage.delete(key);
    }
  }
};

let initialized = false;
let applyingRemoteState = false;
let publishTimer: ReturnType<typeof setTimeout> | undefined;
let syncRequest: Promise<void> | undefined;
let previousDownloads: Record<string, DownloadItem> = {};
let previousHistory: WatchHistoryItem[] = [];
let previousWatchList: WatchListItem[] = [];
let previousCollections: LibraryCollection[] = [];

const getDeviceId = () => {
  const existing = mainStorage.getString(DEVICE_ID_KEY);
  if (existing) {
    return existing;
  }
  const created = crypto.randomUUID();
  mainStorage.setString(DEVICE_ID_KEY, created);
  return created;
};

const getTombstones = (): Record<string, SyncTombstone> =>
  mainStorage.getObject<Record<string, SyncTombstone>>(TOMBSTONES_KEY) || {};

const saveTombstones = (tombstones: Record<string, SyncTombstone>) =>
  mainStorage.setObject(TOMBSTONES_KEY, tombstones);

const addTombstone = (
  kind: SyncTombstone["kind"],
  id: string,
  mediaKey?: string,
) => {
  const tombstones = getTombstones();
  tombstones[getTombstoneKey(kind, id)] = {
    kind,
    id,
    mediaKey,
    deletedAt: Date.now(),
  };
  saveTombstones(tombstones);
};

const toSyncedHistory = (item: WatchHistoryItem): SyncedHistory => ({
  ...item,
  id: item.id || item.link,
  updatedAt: item.timestamp || 0,
});

const toSyncedWatchListItem = (item: WatchListItem): SyncedWatchListItem => ({
  ...item,
  updatedAt: item.updatedAt || 0,
});

const toDownloadIdentity = (item: DownloadItem): SyncedDownload => ({
  id: item.id,
  title: item.title,
  showName: item.showName,
  episodeName: item.episodeName,
  seasonTitle: item.seasonTitle,
  type: item.type,
  isSubtitle: item.id.includes("_subtitle_"),
  imdbId: item.imdbId,
  provider: item.provider,
  infoUrl: item.infoUrl,
  sourceLink: item.sourceLink,
  relativePath: "",
  totalBytes: item.totalBytes,
  completedAt: item.completedAt || item.updatedAt || 0,
  updatedAt: item.updatedAt || 0,
});

const buildManifest = async (): Promise<VegaSyncManifest> => {
  const baseDir = await getDesktopSyncRoot();
  const revision = (mainStorage.getNumber(REVISION_KEY) || 0) + 1;
  mainStorage.setNumber(REVISION_KEY, revision);
  const downloads = Object.fromEntries(
    Object.values(useDownloadStore.getState().downloads)
      .filter((item) => item.status === "completed")
      .flatMap((item) => {
        const relativePath = getDesktopRelativePath(baseDir, item.filePath);
        if (!relativePath) {
          return [];
        }
        const updatedAt = item.updatedAt || item.completedAt || 0;
        const synced: SyncedDownload = {
          id: item.id,
          title: item.title,
          showName: item.showName,
          episodeName: item.episodeName,
          seasonTitle: item.seasonTitle,
          type: item.type,
          isSubtitle: item.id.includes("_subtitle_"),
          imdbId: item.imdbId,
          poster: item.poster,
          background: item.background,
          synopsis: item.synopsis,
          provider: item.provider,
          infoUrl: item.infoUrl,
          sourceLink: item.sourceLink,
          relativePath,
          totalBytes: item.totalBytes,
          completedAt: item.completedAt || updatedAt,
          updatedAt,
          skip: item.skip,
        };
        synced.mediaKey = getDownloadMediaKey(synced);
        return [[item.id, synced]];
      }),
  );
  const history = Object.fromEntries(
    watchHistoryStorage
      .getWatchHistory()
      .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
      .map((item) => [item.id || item.link, toSyncedHistory(item)]),
  );
  const watchlist = Object.fromEntries(
    watchListStorage
      .getWatchList()
      .map((item) => [item.link, toSyncedWatchListItem(item)]),
  );
  const collections = Object.fromEntries(
    watchListStorage
      .getCollections()
      .map((collection) => [collection.id, collection]),
  );
  return {
    schemaVersion: VEGA_SYNC_SCHEMA_VERSION,
    deviceId: getDeviceId(),
    revision,
    generatedAt: Date.now(),
    downloads,
    history,
    watchlist,
    collections,
    tombstones: getTombstones(),
    progressClearedAt: getProgressClearedAt(),
  };
};

/**
 * Clears watch progress on this device and publishes a clear timestamp so
 * synced devices skip restoring progress recorded before the clear.
 */
export const clearSyncedWatchProgress = (): void => {
  const clearedAt = Date.now();
  mainStorage.setNumber(PROGRESS_CLEARED_KEY, clearedAt);
  clearLocalWatchProgress();
  if (isTauriRuntime()) {
    schedulePublish();
  }
};

const applyRemoteProgressClear = (clearedAt: number): void => {
  if (clearedAt > getProgressClearedAt()) {
    mainStorage.setNumber(PROGRESS_CLEARED_KEY, clearedAt);
    clearLocalWatchProgress();
  }
};

let publishQueue = Promise.resolve();

export const publishSyncManifest = async (): Promise<void> => {
  if (!isTauriRuntime()) return;
  const publish = publishQueue.then(async () => {
    const baseDir = await getDesktopSyncRoot();
    await writeDesktopSyncManifest(baseDir, await buildManifest());
  });
  publishQueue = publish.catch(() => undefined);
  return publish;
};

const schedulePublish = () => {
  if (applyingRemoteState || publishTimer) {
    return;
  }
  publishTimer = setTimeout(() => {
    publishTimer = undefined;
    publishSyncManifest().catch((error) =>
      console.warn("[VegaSync] Failed to publish manifest:", error),
    );
  }, PUBLISH_DELAY_MS);
};

const applyRemoteDownloads = async (
  baseDir: string,
  downloads: Record<string, SyncedDownload>,
) => {
  for (const item of Object.values(downloads)) {
    const currentDownloads = useDownloadStore.getState().downloads;
    const isItemSubtitle = Boolean(
      item.isSubtitle || item.id.includes("_subtitle_"),
    );
    const equivalentEntries = Object.entries(currentDownloads).filter(
      ([, candidate]) => {
        if (candidate.status !== "completed") {
          return false;
        }
        const isCandidateSub = Boolean(candidate.id.includes("_subtitle_"));
        return (
          isCandidateSub === isItemSubtitle &&
          getDownloadMediaKey(toDownloadIdentity(candidate)) === item.mediaKey
        );
      },
    );
    const existing = equivalentEntries
      .map(([, candidate]) => candidate)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
    if (
      existing?.status === "completed" &&
      (existing.updatedAt || 0) >= item.updatedAt
    ) {
      if (equivalentEntries.length > 1) {
        useDownloadStore.setState((state) => ({
          downloads: Object.fromEntries(
            Object.entries(state.downloads).filter(
              ([id]) =>
                id === existing.id ||
                !equivalentEntries.some(([duplicateId]) => duplicateId === id),
            ),
          ),
        }));
      }
      continue;
    }
    const filePath = await resolveDesktopSyncFile(baseDir, item.relativePath);
    if (!filePath) {
      continue;
    }
    useDownloadStore.setState((state) => ({
      downloads: {
        ...state.downloads,
        [item.id]: {
          id: item.id,
          title: item.title,
          showName: item.showName,
          episodeName: item.episodeName,
          seasonTitle: item.seasonTitle,
          type: item.type,
          imdbId: item.imdbId,
          poster: item.poster,
          background: item.background,
          synopsis: item.synopsis,
          provider: item.provider,
          infoUrl: item.infoUrl,
          sourceLink: item.sourceLink,
          url: "",
          baseDir,
          isSubtitle: isItemSubtitle,
          filePath,
          totalBytes: item.totalBytes,
          downloadedBytes: item.totalBytes,
          speed: 0,
          status: "completed",
          createdAt: item.completedAt,
          completedAt: item.completedAt,
          updatedAt: item.updatedAt,
          skip: item.skip,
        },
      },
    }));
    if (equivalentEntries.some(([id]) => id !== item.id)) {
      useDownloadStore.setState((state) => ({
        downloads: Object.fromEntries(
          Object.entries(state.downloads).filter(
            ([id]) =>
              id === item.id ||
              !equivalentEntries.some(([duplicateId]) => duplicateId === id),
          ),
        ),
      }));
    }
  }
};

const applyRemoteHistory = (history: Record<string, SyncedHistory>) => {
  const progressClearedAt = getProgressClearedAt();
  const items: WatchHistoryItem[] = Object.values(history)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map(({ updatedAt, ...item }) => ({ ...item, timestamp: updatedAt }));
  items.forEach((item) => {
    const position = item.progress ?? item.currentTime ?? 0;
    const duration = item.duration ?? 0;
    if (!item.episode || duration <= 0 || (item.timestamp || 0) <= progressClearedAt) return;
    const progress = JSON.stringify({ position, duration });
    [item.episode.id, item.episode.sourceLink, item.episode.link]
      .filter((key): key is string => Boolean(key))
      .forEach((key) => cacheStorage.setString(key, progress));
  });
  mainStorage.setArray(WatchHistoryKeys.WATCH_HISTORY, items);
  useWatchHistoryStore.setState({
    history: items.map((item) => ({
      ...item,
      lastPlayed: item.timestamp,
      currentTime: item.progress || 0,
    })),
  });
};

const applyRemoteWatchList = (
  watchlist: Record<string, SyncedWatchListItem>,
) => {
  const items = Object.values(watchlist).sort(
    (a, b) => a.updatedAt - b.updatedAt,
  );
  mainStorage.setArray(WatchListKeys.WATCH_LIST, items);
  useWatchListStore.setState({ watchList: items });
};

const applyRemoteCollections = (
  collections: Record<string, SyncedLibraryCollection>,
) => {
  const items = Object.values(collections).sort(
    (a, b) => a.createdAt - b.createdAt,
  );
  const serialized = JSON.stringify(items);
  if (JSON.stringify(watchListStorage.getCollections()) !== serialized) {
    watchListStorage.saveCollections(items);
  }
  if (JSON.stringify(useWatchListStore.getState().collections) !== serialized) {
    useWatchListStore.setState({ collections: items });
  }
};

const applyTombstones = (tombstones: Record<string, SyncTombstone>) => {
  const downloads = { ...useDownloadStore.getState().downloads };
  let history = watchHistoryStorage.getWatchHistory();
  for (const tombstone of Object.values(tombstones)) {
    if (tombstone.kind === "download") {
      for (const [id, item] of Object.entries(downloads)) {
        const isItemSub = Boolean(item.id.includes("_subtitle_"));
        const matches =
          id === tombstone.id ||
          (tombstone.mediaKey &&
            item.status === "completed" &&
            Boolean(tombstone.mediaKey.includes(":subtitle:")) === isItemSub &&
            getDownloadMediaKey(toDownloadIdentity(item)) ===
              tombstone.mediaKey);
        if (matches && tombstone.deletedAt >= (item.updatedAt || 0)) {
          delete downloads[id];
        }
      }
    } else if (tombstone.kind === "history") {
      history = history.filter(
        (item) =>
          (item.id || item.link) !== tombstone.id ||
          (item.timestamp || 0) > tombstone.deletedAt,
      );
    }
  }
  useDownloadStore.setState({ downloads });
  mainStorage.setArray(WatchHistoryKeys.WATCH_HISTORY, history);
};

const runSharedFolderSync = async (): Promise<void> => {
  if (publishTimer) {
    clearTimeout(publishTimer);
    publishTimer = undefined;
  }
  const baseDir = await getDesktopSyncRoot();
  const manifests = await readDesktopSyncManifests(baseDir);
  const localManifest = await buildManifest();
  const merged = mergeSyncManifests([...manifests, localManifest]);
  applyingRemoteState = true;
  try {
    saveTombstones(merged.tombstones);
    applyTombstones(merged.tombstones);
    await applyRemoteDownloads(baseDir, merged.downloads);
    applyRemoteProgressClear(merged.progressClearedAt);
    applyRemoteHistory(merged.history);
    applyRemoteCollections(merged.collections);
    applyRemoteWatchList(merged.watchlist);
  } finally {
    applyingRemoteState = false;
  }
  previousDownloads = useDownloadStore.getState().downloads;
  previousHistory = watchHistoryStorage.getWatchHistory();
  previousWatchList = watchListStorage.getWatchList();
  previousCollections = watchListStorage.getCollections();
  await publishSyncManifest();
};

export const syncFromSharedFolder = (): Promise<void> => {
  if (!isTauriRuntime()) return Promise.resolve();
  if (!syncRequest) {
    syncRequest = runSharedFolderSync().finally(() => {
      syncRequest = undefined;
    });
  }
  return syncRequest;
};

export const initializeSyncService = async (): Promise<void> => {
  if (!isTauriRuntime()) return;
  if (!initialized) {
    initialized = true;
    previousDownloads = useDownloadStore.getState().downloads;
    previousHistory = watchHistoryStorage.getWatchHistory();
    previousWatchList = watchListStorage.getWatchList();
    previousCollections = watchListStorage.getCollections();
    useDownloadStore.subscribe((state) => {
      if (applyingRemoteState) {
        previousDownloads = state.downloads;
        return;
      }
      for (const [id, item] of Object.entries(previousDownloads)) {
        if (item.status === "completed" && !state.downloads[id]) {
          addTombstone(
            "download",
            id,
            getDownloadMediaKey(toDownloadIdentity(item)),
          );
        }
      }
      previousDownloads = state.downloads;
      schedulePublish();
    });
    useWatchHistoryStore.subscribe((state) => {
      if (applyingRemoteState) {
        previousHistory = watchHistoryStorage.getWatchHistory();
        return;
      }
      const currentIds = new Set(
        state.history.map((item) => item.id || item.link),
      );
      for (const item of previousHistory) {
        const id = item.id || item.link;
        if (!currentIds.has(id)) {
          addTombstone("history", id);
        }
      }
      previousHistory = watchHistoryStorage.getWatchHistory();
      schedulePublish();
    });
    useWatchListStore.subscribe((state) => {
      if (applyingRemoteState) {
        previousWatchList = watchListStorage.getWatchList();
        previousCollections = state.collections;
        return;
      }
      const currentLinks = new Set(state.watchList.map((item) => item.link));
      for (const item of previousWatchList) {
        if (!currentLinks.has(item.link)) {
          addTombstone("watchlist", item.link);
        }
      }
      const currentCollectionIds = new Set(
        state.collections.map((collection) => collection.id),
      );
      for (const collection of previousCollections) {
        if (!currentCollectionIds.has(collection.id)) {
          addTombstone("collection", collection.id);
        }
      }
      previousWatchList = watchListStorage.getWatchList();
      previousCollections = state.collections;
      schedulePublish();
    });
  }
  await syncFromSharedFolder();
};
