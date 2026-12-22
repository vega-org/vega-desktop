import { cacheStorage, mainStorage, watchHistoryStorage, watchListStorage } from "../storage";
import {isTauriRuntime} from "../../platform/host";
import type { WatchHistoryItem } from "../storage/WatchHistoryStorage";
import { WatchHistoryKeys } from "../storage/WatchHistoryStorage";
import {
  WatchListKeys,
  type LibraryCollection,
  type WatchListItem,
} from "../storage/WatchListStorage";
import { extensionStorage, type ProviderExtension, type ProviderSource } from "../storage/extensionStorage";
import type { FeedCatalog } from "../feed/feedTypes";
import useContentStore from "../zustand/contentStore";
import useFeedStore from "../zustand/feedStore";
import { useDownloadStore, type DownloadItem } from "../zustand/downloadStore";
import useWatchHistoryStore from "../zustand/watchHistrory";
import useWatchListStore from "../zustand/watchListStore";
import { projectHistoryBaseline, replaceHistoryBaseline } from "./historyBaseline";
import {
  buildDesktopV1ImportPlan,
  bytesToHex,
  captureLocalFeedToV2,
  captureLocalProvidersToV2,
  createDesktopSyncBridge,
  createDesktopSyncRepository,
  DEFAULT_MIGRATION_ID,
  hydrateDesktopFromSyncV2,
  isCapacityEviction,
  readDesktopLanSyncSettings,
  runV1Migration,
  sha256,
  startLanSyncHost,
  stopDesktopP2pHost,
  syncDesktopP2pHosts,
  utf8ToBytes,
  DESKTOP_HISTORY_CAPACITY,
  type DesktopStandaloneProgress,
  type DesktopSyncBridge,
  type FeedDisplaySnapshot,
  type HydrationReport,
  type LibraryCounts,
  type MigrationStateRecord,
  type StoreMeta,
  type SyncCategory,
  type V1MigrationReport,
} from "./v2";
import { portable } from "./v2/wirePrivacy";
import {
  getTombstoneKey,
  getDownloadMediaKey,
  MAX_SYNC_HISTORY_ITEMS,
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
const PRECUTOVER_BACKUP_KEY = "vega-sync-v1-precutover-backup";
const PUBLISH_DELAY_MS = 3000;

export const isLegacySharedFolderActive = (): boolean => {
  try {
    return readDesktopLanSyncSettings().syncWriterMode !== "builtin_lan";
  } catch {
    return true;
  }
};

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
let previousFeedCatalogs: FeedCatalog[] = [];
let previousFeedSettings: FeedDisplaySnapshot = { showHero: false, showSearch: false };
let previousProviderSources: ProviderSource[] = [];
let previousInstalledProviders: ProviderExtension[] = [];
let desktopSyncBridge: DesktopSyncBridge | null = null;
let v2InitPromise: Promise<void> | undefined;
let lastV2ValidationError: string | null = null;
let hydrationInFlight: Promise<void> | null = null;
let hydrationPending = false;
let remoteEventUnlisten: (() => void) | undefined;
let fileReceivedUnlisten: (() => void) | undefined;

export const getSyncV2InitError = (): string | null => lastV2ValidationError;

const snapshotDesktopHeads = (): void => {
  previousDownloads = useDownloadStore.getState().downloads;
  previousHistory = watchHistoryStorage.getWatchHistory();
  previousWatchList = watchListStorage.getWatchList();
  previousCollections = watchListStorage.getCollections();
  const feed = useFeedStore.getState();
  previousFeedCatalogs = feed.catalogs;
  previousFeedSettings = { showHero: feed.showHero, showSearch: feed.showSearch };
  previousProviderSources = extensionStorage.getProviderSources();
  previousInstalledProviders = extensionStorage.getInstalledProviders();
};

export const runWithoutSyncV2EchoSync = <T>(fn: () => T): T => {
  const wasApplying = applyingRemoteState;
  applyingRemoteState = true;
  try {
    return fn();
  } finally {
    snapshotDesktopHeads();
    applyingRemoteState = wasApplying;
  }
};

export const startSyncV2PlaybackSession = (playableKey: string): string => {
  const bridge = getDesktopSyncBridge();
  if (!bridge || !playableKey) return "";
  return bridge.startPlaybackSession(playableKey);
};

export const exportV1CompatibilityManifest = async (): Promise<{
  manifest: VegaSyncManifest;
  truncatedHistoryCount: number;
  totalHistoryCount: number;
  warning: string | null;
}> => {
  const totalHistoryCount = watchHistoryStorage.getWatchHistory().length;
  const manifest = await buildManifest();
  const truncatedHistoryCount = Math.max(
    0,
    totalHistoryCount - Object.keys(manifest.history).length,
  );
  return {
    manifest,
    truncatedHistoryCount,
    totalHistoryCount,
    warning:
      truncatedHistoryCount > 0
        ? `Legacy V1 manifests cap history at ${MAX_SYNC_HISTORY_ITEMS} episodes (${truncatedHistoryCount} older entries omitted; SQLite retains full history).`
        : null,
  };
};

interface ReceivedFilePayload {
  mediaKey: string;
  asset: {
    mediaKey: string;
    assetId: string;
    title: string;
    showName: string | null;
    episodeName: string | null;
    seasonTitle: string | null;
    mediaType: string;
    isSubtitle: boolean;
    imdbId: string | null;
    poster: string | null;
    background: string | null;
    synopsis: string | null;
    provider: string | null;
    infoUrl: string | null;
    sourceLink: string | null;
    skipJson: string | null;
    variant?: string | null;
    subtitleParentKey?: string | null;
    completedAtMs: number;
    updatedAtMs: number;
  };
  filePath: string;
  displayFileName: string;
  totalBytes: number;
  digestSha256: string;
}

const registerReceivedLanFile = async (payload: ReceivedFilePayload): Promise<void> => {
  const baseDir = await getDesktopSyncRoot().catch(() => "");
  const asset = payload.asset;
  let skip: DownloadItem["skip"];
  if (asset.skipJson) {
    try {
      const parsed = JSON.parse(asset.skipJson);
      if (Array.isArray(parsed)) skip = parsed;
    } catch {
      skip = undefined;
    }
  }
  const localHash = bytesToHex(sha256(utf8ToBytes(`${payload.mediaKey}:${payload.filePath}`))).slice(0, 16);
  const id = `sync-v2-${localHash}`;
  const mediaType = asset.mediaType === "series" ? "series" : "movie";
  const newItem: DownloadItem = {
    id,
    title: asset.title || payload.displayFileName,
    showName: asset.showName ?? undefined,
    episodeName: asset.episodeName ?? undefined,
    seasonTitle: asset.seasonTitle ?? undefined,
    type: mediaType,
    imdbId: asset.imdbId ?? undefined,
    poster: asset.poster ?? undefined,
    background: asset.background ?? undefined,
    synopsis: asset.synopsis ?? undefined,
    provider: asset.provider ?? undefined,
    infoUrl: asset.infoUrl ?? undefined,
    sourceLink: asset.sourceLink ?? undefined,
    url: "",
    isSubtitle: Boolean(asset.isSubtitle),
    filePath: payload.filePath,
    baseDir: baseDir || undefined,
    totalBytes: payload.totalBytes,
    downloadedBytes: payload.totalBytes,
    speed: 0,
    status: "completed",
    createdAt: asset.completedAtMs || Date.now(),
    completedAt: asset.completedAtMs || Date.now(),
    updatedAt: asset.updatedAtMs || Date.now(),
    skip,
  };
  runWithoutSyncV2EchoSync(() => {
    useDownloadStore.setState((state) => {
      const next: Record<string, DownloadItem> = {};
      for (const [existingId, existing] of Object.entries(state.downloads)) {
        if (existingId === id) continue;
        // Preserve sibling completed downloads (e.g., subtitles vs videos and distinct variants).
        if (
          existing.status === "completed" &&
          existing.filePath === payload.filePath &&
          Boolean(existing.isSubtitle || existing.id.includes("_subtitle_")) === Boolean(asset.isSubtitle)
        ) {
          continue;
        }
        next[existingId] = existing;
      }
      next[id] = newItem;
      return { downloads: next };
    });
  });
  const { toast } = await import("../zustand/toastStore");
  toast(`Received ${asset.isSubtitle ? "subtitle" : "download"}: ${newItem.title}`);
};

const reconcileFinalizingDesktopTransfers = async (): Promise<void> => {
  const repo = createDesktopSyncRepository();
  if (!repo.listTransfers || !repo.upsertTransfer) return;
  const all = await repo.listTransfers();
  for (const t of all) {
    if (t.state !== "finalizing" || !t.receiptJson) continue;
    try {
      const receipt = JSON.parse(t.receiptJson) as ReceivedFilePayload;
      if (receipt.filePath && receipt.asset && receipt.mediaKey) {
        await registerReceivedLanFile(receipt);
        await repo.upsertTransfer({
          ...t,
          state: "completed",
          pauseReason: null,
          updatedAtMs: Date.now(),
        });
      }
    } catch {
      // Malformed receipt stays paused/finalizing for manual inspection.
    }
  }
};

const getDesktopSyncBridge = (): DesktopSyncBridge | null => {
  if (!isTauriRuntime()) return null;
  if (!desktopSyncBridge) {
    desktopSyncBridge = createDesktopSyncBridge(createDesktopSyncRepository(), {
      providersSyncEnabled: () => readDesktopLanSyncSettings().categories.providers,
    });
  }
  return desktopSyncBridge;
};

export const captureDesktopFeedToV2 = async (): Promise<void> => {
  if (!isTauriRuntime()) return;
  const feed = useFeedStore.getState();
  await captureLocalFeedToV2(createDesktopSyncRepository(), feed.catalogs, {
    showHero: feed.showHero,
    showSearch: feed.showSearch,
  });
};

export const captureDesktopProvidersToV2 = async (): Promise<void> => {
  if (!isTauriRuntime()) return;
  if (!readDesktopLanSyncSettings().categories.providers) return;
  await captureLocalProvidersToV2(
    createDesktopSyncRepository(),
    extensionStorage.getProviderSources(),
    extensionStorage.getInstalledProviders(),
  );
};

export const hydrateDesktopSyncV2Categories = async (
  categories: SyncCategory[],
): Promise<HydrationReport> => {
  if (!isTauriRuntime()) {
    return {
      hydratedCategories: [],
      installedProviders: [],
      uninstalledProviders: [],
      skippedProviders: [],
    };
  }
  const settings = readDesktopLanSyncSettings();
  const allowed = categories.filter((c) => settings.categories[c]);
  if (allowed.length === 0) {
    return {
      hydratedCategories: [],
      installedProviders: [],
      uninstalledProviders: [],
      skippedProviders: [],
    };
  }
  try {
    return await hydrateDesktopFromSyncV2(createDesktopSyncRepository(), allowed, {
      allowProviderSync: settings.categories.providers,
      syncApply: runWithoutSyncV2EchoSync,
    });
  } finally {
    snapshotDesktopHeads();
  }
};

export const scheduleDesktopHydration = (): Promise<void> => {
  if (!isTauriRuntime()) return Promise.resolve();
  hydrationPending = true;
  if (hydrationInFlight) return hydrationInFlight;
  hydrationInFlight = (async () => {
    const repo = createDesktopSyncRepository();
    while (hydrationPending) {
      hydrationPending = false;
      const dirty = repo.readDirtyHydrationCategories
        ? await repo.readDirtyHydrationCategories()
        : [];
      for (const entry of dirty) {
        if (entry.category === "assets") continue;
        await hydrateDesktopSyncV2Categories([entry.category as SyncCategory]);
        await repo.markCategoryHydrated?.(entry.category, entry.viewRevision);
      }
    }
  })()
    .catch((err) => console.warn("[VegaSyncV2] Remote hydration failed:", err))
    .finally(() => {
      hydrationInFlight = null;
    });
  return hydrationInFlight;
};

export const ensureSyncV2Initialized = (): Promise<void> => {
  if (!isTauriRuntime()) return Promise.resolve();
  if (!v2InitPromise) {
    v2InitPromise = (async () => {
      const repo = createDesktopSyncRepository();
      const state = await repo.getMigrationState(DEFAULT_MIGRATION_ID);
      if (state?.status !== "completed") {
        const report = await migrateLocalLibraryToSyncV2({
          includeSharedFolderManifests: isLegacySharedFolderActive(),
          resume: true,
        });
        if (!report.validation.passed) {
          lastV2ValidationError =
            report.validation.mismatches.join("; ") || "Sync V2 migration validation failed";
          throw new Error(lastV2ValidationError);
        }
        lastV2ValidationError = null;
      } else {
        lastV2ValidationError = null;
      }
    })().catch((error) => {
      lastV2ValidationError = error instanceof Error ? error.message : String(error);
      console.warn("[VegaSyncV2] Initial migration blocked:", error);
      v2InitPromise = undefined;
    });
  }
  return v2InitPromise;
};

export const retrySyncV2Migration = async (): Promise<V1MigrationReport | null> => {
  if (!isTauriRuntime()) return null;
  const report = await migrateLocalLibraryToSyncV2({
    includeSharedFolderManifests: isLegacySharedFolderActive(),
    resume: true,
  });
  if (!report.validation.passed) {
    lastV2ValidationError =
      report.validation.mismatches.join("; ") || "Sync V2 migration validation failed";
    throw new Error(lastV2ValidationError);
  }
  lastV2ValidationError = null;
  v2InitPromise = Promise.resolve();
  return report;
};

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

/** Stage local history for migration checks without publishing a manifest. */
export const stageLocalSyncHistory = async (): Promise<number> => {
  if (!isTauriRuntime()) throw new Error("SQLite history staging requires Vega Desktop");
  const history = watchHistoryStorage.getWatchHistory().map(toSyncedHistory);
  return replaceHistoryBaseline(projectHistoryBaseline(history, getProgressClearedAt()));
};

const collectDesktopStandaloneProgress = (): DesktopStandaloneProgress[] => {
  const entries: DesktopStandaloneProgress[] = [];
  for (const key of cacheStorage.getKeys()) {
    const raw = cacheStorage.getString(key);
    if (!isWatchProgressJson(raw)) continue;
    try {
      const parsed = JSON.parse(raw!) as { position: number; duration: number };
      entries.push({
        key,
        positionSeconds: parsed.position,
        durationSeconds: parsed.duration,
      });
    } catch {
      // Skip unreadable entries.
    }
  }
  for (const key of mainStorage.getKeys()) {
    if (!key.startsWith("watch_history_progress_")) continue;
    const raw = mainStorage.getString(key);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as {
        currentTime?: number;
        duration?: number;
        updatedAt?: number;
        infoUrl?: string;
      };
      if (typeof parsed.currentTime !== "number" || typeof parsed.duration !== "number") {
        continue;
      }
      entries.push({
        key,
        positionSeconds: parsed.currentTime,
        durationSeconds: parsed.duration,
        updatedAtMs: typeof parsed.updatedAt === "number" ? parsed.updatedAt : undefined,
        titleKey: typeof parsed.infoUrl === "string" && parsed.infoUrl ? parsed.infoUrl : undefined,
      });
    } catch {
      // Skip unreadable entries.
    }
  }
  return entries;
};

/**
 * Migrate retained desktop V1 stores (and optionally raw V1 folder manifests)
 * into the private SQLite Sync V2 database without altering V1 sync state.
 */
export const migrateLocalLibraryToSyncV2 = async (options?: {
  includeSharedFolderManifests?: boolean;
  resume?: boolean;
}): Promise<V1MigrationReport> => {
  if (!isTauriRuntime()) {
    throw new Error("Sync V2 migration requires Vega Desktop");
  }
  const manifests = options?.includeSharedFolderManifests
    ? await readDesktopSyncManifests(await getDesktopSyncRoot())
    : [];
  const completedDownloads = Object.values(useDownloadStore.getState().downloads).filter(
    (item) => item.status === "completed",
  );
  const repo = createDesktopSyncRepository();
  const watchHistory = watchHistoryStorage.getWatchHistory();
  const watchlist = watchListStorage.getWatchList();
  const collections = watchListStorage.getCollections();
  const existingMig = await repo.getMigrationState(DEFAULT_MIGRATION_ID);
  if (
    (!existingMig || existingMig.status !== "completed") &&
    !mainStorage.getString(PRECUTOVER_BACKUP_KEY)
  ) {
    try {
      mainStorage.setString(
        PRECUTOVER_BACKUP_KEY,
        JSON.stringify({
          savedAt: Date.now(),
          historyCount: watchHistory.length,
          watchlistCount: watchlist.length,
          collectionsCount: collections.length,
          progressClearedAt: getProgressClearedAt(),
          watchHistory,
          watchlist,
          collections,
          tombstones: getTombstones(),
        }),
      );
    } catch {
      // Storage quota error should not block migration.
    }
  }
  const plan = buildDesktopV1ImportPlan({
    sourceDeviceId: getDeviceId(),
    watchHistory,
    standaloneProgress: collectDesktopStandaloneProgress(),
    watchlist,
    collections,
    completedDownloads,
    tombstones: getTombstones(),
    progressClearedAt: getProgressClearedAt(),
    manifests,
  });
  const report = await runV1Migration(repo, plan, {
    resume: options?.resume,
  });
  if (report.validation.passed && repo.upsertLocalLocators) {
    const locators: Array<{ portableKey: string; kind: string; provider: string; localValue: string; updatedAtMs: number }> = [];
    const nowMs = Date.now();
    for (const item of watchHistory) {
      const provider = item.provider || "";
      const rawId = item.id || item.link;
      const rawEntry = provider ? `${provider}:${rawId}` : rawId;
      const pEntry = portable(rawEntry);
      if (pEntry !== rawEntry) {
        locators.push({ portableKey: pEntry, kind: "playable", provider, localValue: rawEntry, updatedAtMs: item.timestamp || nowMs });
      }
      if (item.link) {
        const pLink = portable(item.link);
        if (pLink !== item.link) {
          locators.push({ portableKey: pLink, kind: "link", provider, localValue: item.link, updatedAtMs: item.timestamp || nowMs });
        }
      }
    }
    if (locators.length > 0) {
      await repo.upsertLocalLocators(locators).catch(() => undefined);
    }
  }
  return report;
};

export const getSyncV2Status = async (): Promise<{
  meta: StoreMeta;
  counts: LibraryCounts;
  migration: MigrationStateRecord | null;
}> => {
  if (!isTauriRuntime()) {
    throw new Error("Sync V2 status requires Vega Desktop");
  }
  const repo = createDesktopSyncRepository();
  const [meta, counts, migration] = await Promise.all([
    repo.getMeta(),
    repo.getLibraryCounts(),
    repo.getMigrationState(DEFAULT_MIGRATION_ID),
  ]);
  return { meta, counts, migration };
};

export const exportSyncV2Backup = async (tables: string[]) => {
  const repo = isTauriRuntime() ? createDesktopSyncRepository() : null;
  if (!repo) return undefined;
  await ensureSyncV2Initialized();
  await desktopSyncBridge?.flush();
  return repo.exportBackupRows(tables);
};

const ALL_DURABLE_BACKUP_TABLES = [
  "titles",
  "title_aliases",
  "episodes",
  "collections",
  "watchlist",
  "memberships",
  "history",
  "progress",
  "assets",
  "clear_markers",
  "deletions",
  "feed_catalogs",
  "feed_settings",
  "provider_states",
];

const captureDesktopLegacySnapshot = () => {
  const progressEntries: Record<string, string> = {};
  for (const key of cacheStorage.getKeys()) {
    const raw = cacheStorage.getString(key);
    if (isWatchProgressJson(raw)) progressEntries[key] = raw!;
  }
  return {
    watchHistory: watchHistoryStorage.getWatchHistory(),
    watchlist: watchListStorage.getWatchList(),
    collections: watchListStorage.getCollections(),
    progressEntries,
    tombstones: getTombstones(),
  };
};

const restoreDesktopLegacySnapshot = (
  snap: ReturnType<typeof captureDesktopLegacySnapshot>,
): void => {
  mainStorage.setArray(WatchHistoryKeys.WATCH_HISTORY, snap.watchHistory);
  useWatchHistoryStore.setState({
    history: snap.watchHistory.map((item) => ({
      ...item,
      lastPlayed: item.timestamp,
      currentTime: item.progress || 0,
    })),
  });
  mainStorage.setArray(WatchListKeys.WATCH_LIST, snap.watchlist);
  mainStorage.setArray(WatchListKeys.COLLECTIONS, snap.collections);
  useWatchListStore.setState({
    watchList: snap.watchlist,
    collections: snap.collections,
  });
  for (const [key, raw] of Object.entries(snap.progressEntries)) {
    cacheStorage.setString(key, raw);
  }
  saveTombstones(snap.tombstones);
};

export const reconcileSyncV2AfterBackupRestore = async (
  backup: import('../backup').VegaBackup,
  restoreLegacy: () => void,
  replace: string[] = [],
  modes?: Partial<import('../backup').BackupImportModes>,
): Promise<void> => {
  const libraryMode = modes?.library ?? 'replace';
  const historyMode = modes?.history ?? 'merge';
  const progressMode = modes?.progress ?? 'merge';
  const full = Boolean(
    backup.library !== undefined &&
    backup.history !== undefined &&
    backup.progress !== undefined &&
    libraryMode === 'replace' &&
    historyMode === 'replace' &&
    progressMode === 'replace',
  );
  const partialLegacy =
    !full &&
    !backup.durableLibrary &&
    Boolean(backup.library !== undefined || backup.history !== undefined || backup.progress !== undefined);
  const repo = isTauriRuntime() ? createDesktopSyncRepository() : null;
  if (!repo || (!full && !backup.durableLibrary && !partialLegacy)) {
    restoreLegacy();
    return;
  }
  await v2InitPromise;
  await desktopSyncBridge?.flush();
  if (full) {
    stopDesktopP2pHost();
  }
  if (partialLegacy) {
    const beforeHistory = watchHistoryStorage.getWatchHistory();
    const beforeWl = watchListStorage.getWatchList();
    const beforeCols = watchListStorage.getCollections();
    const legacySnap = captureDesktopLegacySnapshot();
    try {
      restoreLegacy();
      const bridge = getDesktopSyncBridge();
      if (bridge) {
        if (backup.history !== undefined) {
          bridge.onWatchHistoryChanged(beforeHistory, watchHistoryStorage.getWatchHistory());
        }
        if (backup.library !== undefined) {
          bridge.onWatchListChanged(
            beforeWl,
            watchListStorage.getWatchList(),
            beforeCols,
            watchListStorage.getCollections(),
          );
        }
        await bridge.flush();
      }
      if (backup.progress !== undefined) {
        const nowMs = Date.now();
        for (const [rawKey, entry] of Object.entries(backup.progress)) {
          if (!rawKey || !entry || typeof entry.position !== 'number' || typeof entry.duration !== 'number') {
            continue;
          }
          const durationMs = entry.duration > 0 ? Math.round(entry.duration * 1000) : null;
          const positionMs = Math.max(0, Math.round(entry.position * 1000));
          const completed = durationMs !== null && durationMs > 0 && positionMs / durationMs >= 0.9;
          await repo.upsertProgress({
            playableKey: portable(rawKey),
            titleKey: portable(rawKey),
            provider: '',
            positionMs,
            durationMs,
            completed,
            lastPlayedMs: nowMs,
          });
        }
      }
    } catch (error) {
      restoreDesktopLegacySnapshot(legacySnap);
      throw error;
    }
    return;
  }
  // Never mutate SQLite or legacy stores without a readable rollback snapshot.
  const rollbackRows = await repo.exportBackupRows(ALL_DURABLE_BACKUP_TABLES);
  const legacySnap = captureDesktopLegacySnapshot();
  const effectiveReplace = backup.durableLibrary
    ? replace.filter((t) => Object.prototype.hasOwnProperty.call(backup.durableLibrary, t))
    : replace;
  const rowsToApply = backup.durableLibrary
    ? backup.durableLibrary
    : Object.fromEntries(
        effectiveReplace.map((t) => [t, [] as Array<Record<string, string | number | null>>]),
      );
  applyingRemoteState = true;
  try {
    await repo.resetForBackupRestore(rowsToApply, full, effectiveReplace);
    restoreLegacy();
    if (!backup.durableLibrary) {
      const report = await migrateLocalLibraryToSyncV2({
        includeSharedFolderManifests: false,
        resume: false,
      });
      if (!report.validation.passed) {
        throw new Error(
          report.validation.mismatches.join("; ") || "Backup migration validation failed",
        );
      }
    }
  } catch (error) {
    const rollbackErrors: string[] = [];
    try {
      await repo.resetForBackupRestore(rollbackRows, false, ALL_DURABLE_BACKUP_TABLES);
    } catch (rbErr) {
      rollbackErrors.push(`SQLite rollback failed: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
    }
    try {
      restoreDesktopLegacySnapshot(legacySnap);
    } catch (rbErr) {
      rollbackErrors.push(`Legacy store rollback failed: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
    }
    if (rollbackErrors.length > 0) {
      throw new Error(
        `Restore failed (${error instanceof Error ? error.message : String(error)}). Automatic rollback was incomplete (${rollbackErrors.join("; ")}). Repair or re-import the backup before syncing.`,
      );
    }
    throw error;
  } finally {
    snapshotDesktopHeads();
    applyingRemoteState = false;
  }
};

export const eraseSyncV2LocalData = async (): Promise<void> => {
  const repo = isTauriRuntime() ? createDesktopSyncRepository() : null;
  if (!repo) return;
  await v2InitPromise;
  await desktopSyncBridge?.flush();
  await repo.eraseAllData();
  v2InitPromise = undefined;
};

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
      .slice(0, MAX_SYNC_HISTORY_ITEMS)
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
    getDesktopSyncBridge()?.onProgressCleared();
    schedulePublish();
  }
};

const applyRemoteProgressClear = (clearedAt: number): void => {
  if (clearedAt > getProgressClearedAt()) {
    mainStorage.setNumber(PROGRESS_CLEARED_KEY, clearedAt);
    clearLocalWatchProgress();
  }
};

export const publishSyncManifest = async (): Promise<void> => {
  if (!isTauriRuntime() || !isLegacySharedFolderActive()) return;
  const baseDir = await getDesktopSyncRoot();
  await writeDesktopSyncManifest(baseDir, await buildManifest());
};

const schedulePublish = () => {
  if (!isLegacySharedFolderActive() || applyingRemoteState || publishTimer) {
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
    .slice(0, MAX_SYNC_HISTORY_ITEMS)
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
  const beforeDownloads = useDownloadStore.getState().downloads;
  const beforeHistory = watchHistoryStorage.getWatchHistory();
  const beforeWatchList = watchListStorage.getWatchList();
  const beforeCollections = watchListStorage.getCollections();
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
  const repo = createDesktopSyncRepository();
  const migState = await repo.getMigrationState(DEFAULT_MIGRATION_ID);
  if (migState?.status === "completed") {
    const bridge = getDesktopSyncBridge();
    bridge?.onDownloadsChanged(beforeDownloads, previousDownloads);
    bridge?.onWatchHistoryChanged(beforeHistory, previousHistory);
    bridge?.onWatchListChanged(
      beforeWatchList,
      previousWatchList,
      beforeCollections,
      previousCollections,
    );
  } else {
    await ensureSyncV2Initialized();
  }
  await publishSyncManifest();
};

export const syncFromSharedFolder = (): Promise<void> => {
  if (!isTauriRuntime() || !isLegacySharedFolderActive()) return Promise.resolve();
  if (!syncRequest) {
    syncRequest = runSharedFolderSync().finally(() => {
      syncRequest = undefined;
    });
  }
  return syncRequest;
};

export const initializeSyncService = async (): Promise<void> => {
  if (!isTauriRuntime()) return;
  await ensureSyncV2Initialized();
  if (!initialized) {
    initialized = true;
    const bridge = getDesktopSyncBridge();
    await scheduleDesktopHydration();
    await reconcileFinalizingDesktopTransfers().catch((err) =>
      console.warn("[VegaSyncV2] Failed reconciling finalizing transfers:", err),
    );
    previousDownloads = useDownloadStore.getState().downloads;
    previousHistory = watchHistoryStorage.getWatchHistory();
    previousWatchList = watchListStorage.getWatchList();
    previousCollections = watchListStorage.getCollections();
    useDownloadStore.subscribe((state) => {
      if (applyingRemoteState) {
        previousDownloads = state.downloads;
        return;
      }
      const prevSnapshot = previousDownloads;
      for (const [id, item] of Object.entries(prevSnapshot)) {
        if (item.status === "completed" && !state.downloads[id]) {
          addTombstone(
            "download",
            id,
            getDownloadMediaKey(toDownloadIdentity(item)),
          );
        }
      }
      previousDownloads = state.downloads;
      bridge?.onDownloadsChanged(prevSnapshot, state.downloads);
      schedulePublish();
    });
    useWatchHistoryStore.subscribe(() => {
      if (applyingRemoteState) {
        previousHistory = watchHistoryStorage.getWatchHistory();
        return;
      }
      const prevSnapshot = previousHistory;
      const nextHistory = watchHistoryStorage.getWatchHistory();
      const currentIds = new Set(
        nextHistory.map((item) => item.id || item.link),
      );
      const trimmedAtCapacity = isCapacityEviction(
        prevSnapshot,
        nextHistory,
        DESKTOP_HISTORY_CAPACITY,
        (item) => item.id || item.link,
      );
      if (!trimmedAtCapacity) {
        for (const item of prevSnapshot) {
          const id = item.id || item.link;
          if (!currentIds.has(id)) {
            addTombstone("history", id);
          }
        }
      }
      previousHistory = nextHistory;
      bridge?.onWatchHistoryChanged(prevSnapshot, nextHistory);
      schedulePublish();
    });
    useWatchListStore.subscribe((state) => {
      if (applyingRemoteState) {
        previousWatchList = watchListStorage.getWatchList();
        previousCollections = state.collections;
        return;
      }
      const prevWlSnapshot = previousWatchList;
      const prevColSnapshot = previousCollections;
      const nextWl = watchListStorage.getWatchList();
      const currentLinks = new Set(state.watchList.map((item) => item.link));
      for (const item of prevWlSnapshot) {
        if (!currentLinks.has(item.link)) {
          addTombstone("watchlist", item.link);
        }
      }
      const currentCollectionIds = new Set(
        state.collections.map((collection) => collection.id),
      );
      for (const collection of prevColSnapshot) {
        if (!currentCollectionIds.has(collection.id)) {
          addTombstone("collection", collection.id);
        }
      }
      previousWatchList = nextWl;
      previousCollections = state.collections;
      bridge?.onWatchListChanged(prevWlSnapshot, nextWl, prevColSnapshot, state.collections);
      schedulePublish();
    });
    const initialFeed = useFeedStore.getState();
    previousFeedCatalogs = initialFeed.catalogs;
    previousFeedSettings = {
      showHero: initialFeed.showHero,
      showSearch: initialFeed.showSearch,
    };
    useFeedStore.subscribe((state) => {
      const nextSettings: FeedDisplaySnapshot = {
        showHero: state.showHero,
        showSearch: state.showSearch,
      };
      if (applyingRemoteState) {
        previousFeedCatalogs = state.catalogs;
        previousFeedSettings = nextSettings;
        return;
      }
      const prevCat = previousFeedCatalogs;
      const prevSet = previousFeedSettings;
      previousFeedCatalogs = state.catalogs;
      previousFeedSettings = nextSettings;
      if (readDesktopLanSyncSettings().categories.feed) {
        bridge?.onFeedChanged(prevCat, state.catalogs, prevSet, nextSettings);
      }
    });
    previousProviderSources = extensionStorage.getProviderSources();
    previousInstalledProviders = extensionStorage.getInstalledProviders();
    useContentStore.subscribe(() => {
      if (applyingRemoteState) {
        previousProviderSources = extensionStorage.getProviderSources();
        previousInstalledProviders = extensionStorage.getInstalledProviders();
        return;
      }
      const prevSrc = previousProviderSources;
      const prevInst = previousInstalledProviders;
      const nextSrc = extensionStorage.getProviderSources();
      const nextInst = extensionStorage.getInstalledProviders();
      previousProviderSources = nextSrc;
      previousInstalledProviders = nextInst;
      if (readDesktopLanSyncSettings().categories.providers) {
        bridge?.onProvidersChanged(prevSrc, nextSrc, prevInst, nextInst);
      }
    });
    if (!remoteEventUnlisten) {
      import("@tauri-apps/api/event")
        .then(({ listen }) =>
          listen<string>("vega-sync-v2-remote-applied", () => {
            void scheduleDesktopHydration();
          }),
        )
        .then((unlisten) => {
          remoteEventUnlisten = unlisten;
        })
        .catch((err) => console.warn("[VegaSyncV2] Remote listener failed:", err));
    }
    if (!fileReceivedUnlisten) {
      import("@tauri-apps/api/event")
        .then(({ listen }) =>
          listen<ReceivedFilePayload>("vega-sync-v2-file-received", (event) => {
            void registerReceivedLanFile(event.payload).catch((err) =>
              console.warn("[VegaSyncV2] Failed registering received file:", err),
            );
          }),
        )
        .then((unlisten) => {
          fileReceivedUnlisten = unlisten;
        })
        .catch((err) => console.warn("[VegaSyncV2] File received listener failed:", err));
    }
    const desktopLanSettings = readDesktopLanSyncSettings();
    window.addEventListener("beforeunload", () => {
      void desktopSyncBridge?.flush();
    });
    if (desktopLanSettings.autoStart && desktopLanSettings.syncWriterMode === "builtin_lan") {
      void (async () => {
        await ensureSyncV2Initialized();
        if (lastV2ValidationError) {
          console.warn("[VegaSyncV2] Blocking LAN auto-start until migration succeeds:", lastV2ValidationError);
          return;
        }
        if (desktopLanSettings.categories.feed) {
          await captureDesktopFeedToV2().catch(() => {});
        }
        if (desktopLanSettings.categories.providers) {
          await captureDesktopProvidersToV2().catch(() => {});
        }
        const downloadRoot = await getDesktopSyncRoot().catch(() => undefined);
        await startLanSyncHost({
          displayName: desktopLanSettings.displayName || undefined,
          port: desktopLanSettings.port,
          downloadRoot,
        });
        await syncDesktopP2pHosts().catch(() => {});
      })().catch((err) => console.warn("[VegaSyncV2] LAN auto-start failed:", err));
    }
  }
  if (isLegacySharedFolderActive()) {
    await syncFromSharedFolder();
  }
};
