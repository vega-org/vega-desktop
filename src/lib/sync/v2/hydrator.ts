import { isValidFeedCatalog } from '../../feed/feedBackup';
import {
  FEED_CONFIG_KEY,
  FEED_CONFIG_VERSION,
  type FeedCatalog,
  type FeedConfig,
} from '../../feed/feedTypes';
import { cacheStorage, mainStorage, watchListStorage } from '../../storage';
import { WatchHistoryKeys, type WatchHistoryItem } from '../../storage/WatchHistoryStorage';
import {
  WatchListKeys,
  type LibraryCollection,
  type WatchListItem,
} from '../../storage/WatchListStorage';
import useFeedStore from '../../zustand/feedStore';
import useWatchHistoryStore from '../../zustand/watchHistrory';
import useWatchListStore from '../../zustand/watchListStore';
import type { SyncCategory } from './lanSettings';
import type { HistoryRecord, ProgressRecord, SyncLibraryRepository } from './types';

export interface SkippedProviderItem {
  author: string;
  value: string;
  reason: string;
}

export interface HydrationReport {
  hydratedCategories: SyncCategory[];
  installedProviders: string[];
  uninstalledProviders: string[];
  providerMetadata?: Array<{sourceAuthor: string; providerValue: string; installed: boolean}>;
  skippedProviders: SkippedProviderItem[];
}

const PROGRESS_CLEARED_KEY = 'vega-sync-progress-cleared-at';

function historyRecordToDesktopItem(
  row: HistoryRecord,
  progressByKey: Map<string, ProgressRecord>,
  locators: Record<string, string>,
): WatchHistoryItem {
  const prog = progressByKey.get(row.playableKey);
  const posMs = prog?.positionMs ?? row.positionMs ?? null;
  const durMs = prog?.durationMs ?? row.durationMs ?? null;
  const resolvedLink = locators[row.link] || row.link;
  let episode: WatchHistoryItem['episode'];
  if (row.episodeJson) {
    try {
      const parsed = JSON.parse(row.episodeJson) as WatchHistoryItem['episode'];
      if (parsed) {
        episode = {
          ...parsed,
          link: parsed.link ? locators[parsed.link] || parsed.link : parsed.link,
        };
      }
    } catch {
      episode = undefined;
    }
  }
  const hasProgress = posMs !== null && Number.isFinite(posMs) && posMs >= 0;
  return {
    id: row.entryKey.startsWith(`${row.provider}:`)
      ? row.entryKey.slice(row.provider.length + 1)
      : row.entryKey,
    title: row.title,
    link: resolvedLink,
    provider: row.provider,
    poster: row.poster ?? undefined,
    background: row.background ?? undefined,
    episodeTitle: row.episodeTitle ?? undefined,
    seasonTitle: row.seasonTitle ?? undefined,
    episode,
    type: row.mediaType ?? (row.isSeries ? 'series' : 'movie'),
    isSeries: row.isSeries,
    playbackRate: row.playbackRate ?? undefined,
    progress: hasProgress ? posMs / 1000 : undefined,
    currentTime: hasProgress ? posMs / 1000 : undefined,
    duration: durMs !== null && durMs > 0 ? durMs / 1000 : undefined,
    lastPlayed: row.lastPlayedMs,
    timestamp: row.lastPlayedMs,
  };
}

async function hydrateHistory(
  repo: SyncLibraryRepository,
  syncApply: <T>(fn: () => T) => T = (fn) => fn(),
): Promise<void> {
  const [recent, markers] = await Promise.all([
    repo.readContinueWatching(100),
    repo.readClearMarkers ? repo.readClearMarkers() : Promise.resolve([]),
  ]);
  const clearMarker = markers.find((m) => m.scope === 'progress' || m.scope === 'all');
  const localClearedAt = mainStorage.getNumber(PROGRESS_CLEARED_KEY) || 0;
  const clearedAtMs = clearMarker ? clearMarker.clearedAtMs : 0;

  const progressByKey = new Map<string, ProgressRecord>();
  // Read committed progress via keyset paging so delayed offline records, rewinds,
  // and clock offsets are never skipped by event-time windows.
  let afterKey: string | undefined;
  while (true) {
    const page = await repo.readProgressPage(afterKey, 250);
    for (const p of page.items) {
      progressByKey.set(p.playableKey, p);
    }
    if (!page.hasMore || page.items.length === 0) break;
    afterKey = page.items[page.items.length - 1].playableKey;
  }
  const locatorKeys = [...new Set([...recent.flatMap((r) => [r.link, r.playableKey]), ...progressByKey.keys()])];
  const locators = repo.getLocalLocators ? await repo.getLocalLocators(locatorKeys) : {};
  const items = recent.map((row) => historyRecordToDesktopItem(row, progressByKey, locators));

  syncApply(() => {
    if (clearedAtMs > localClearedAt) {
      mainStorage.setNumber(PROGRESS_CLEARED_KEY, clearedAtMs);
      for (const key of mainStorage.getKeys()) {
        if (key.startsWith('watch_history_progress_')) {
          mainStorage.delete(key);
        }
      }
      for (const key of cacheStorage.getKeys()) {
        if (key.startsWith('resume_') || key.startsWith('portable:')) {
          cacheStorage.delete(key);
        }
      }
    }
    for (const p of progressByKey.values()) {
      if (clearedAtMs > 0 && p.lastPlayedMs <= clearedAtMs) continue;
      if (p.durationMs !== null && p.durationMs > 1000) {
        const entry = JSON.stringify({
          position: p.positionMs / 1000,
          duration: p.durationMs / 1000,
          updatedAt: p.lastPlayedMs,
        });
        cacheStorage.setString(p.playableKey, entry);
        const localEp = locators[p.playableKey];
        if (localEp && localEp !== p.playableKey) {
          cacheStorage.setString(localEp, entry);
        }
      }
    }
    mainStorage.setArray(WatchHistoryKeys.WATCH_HISTORY, items);
    useWatchHistoryStore.setState({ history: items });
  });
}

async function hydrateWatchlist(
  repo: SyncLibraryRepository,
  syncApply: <T>(fn: () => T) => T = (fn) => fn(),
): Promise<void> {
  const colRows = await repo.readCollections();
  const collections: LibraryCollection[] = colRows.map((c) => ({
    id: c.id,
    name: c.name,
    icon: c.icon,
    ...(c.color ? { color: c.color } : {}),
    createdAt: c.createdAtMs,
    updatedAt: c.updatedAtMs,
  }));
  const watchlist: WatchListItem[] = [];
  let cursor: { updatedAtMs: number; link: string } | undefined;
  while (true) {
    const page = await repo.readWatchlistPage(cursor, 250);
    for (const w of page.items) {
      watchlist.push({
        link: w.link,
        title: w.title,
        poster: w.poster,
        provider: w.provider,
        collections: w.collectionIds,
        updatedAt: w.updatedAtMs,
      });
    }
    if (!page.hasMore || page.items.length === 0) break;
    const last = page.items[page.items.length - 1];
    cursor = { updatedAtMs: last.updatedAtMs, link: last.link };
  }
  const rawLinks = watchlist.map((w) => w.link);
  const locators =
    repo.getLocalLocators && rawLinks.length > 0
      ? await repo.getLocalLocators([...new Set(rawLinks)])
      : {};
  const resolvedWatchlist = watchlist.map((w) => ({
    ...w,
    link: locators[w.link] || w.link,
  }));
  syncApply(() => {
    watchListStorage.saveCollections(collections);
    mainStorage.setArray(WatchListKeys.WATCH_LIST, resolvedWatchlist);
    useWatchListStore.setState({ collections, watchList: resolvedWatchlist });
  });
}

async function hydrateFeed(
  repo: SyncLibraryRepository,
  syncApply: <T>(fn: () => T) => T = (fn) => fn(),
): Promise<void> {
  const [rows, settings] = await Promise.all([
    repo.readFeedCatalogs(),
    repo.readFeedSettings(),
  ]);
  const catalogs: FeedCatalog[] = [];
  for (const row of rows) {
    try {
      const candidate: unknown = {
        id: row.id,
        name: row.name,
        service: row.service,
        source: JSON.parse(row.sourceJson),
        ...(row.filtersJson ? { filters: JSON.parse(row.filtersJson) } : {}),
        hidden: row.hidden,
        createdAt: row.createdAtMs,
        updatedAt: row.updatedAtMs,
      };
      if (isValidFeedCatalog(candidate)) {
        catalogs.push(candidate);
      }
    } catch {
      // Skip malformed feed catalog rows.
    }
  }
  const existing = mainStorage.getObject<Partial<FeedConfig>>(FEED_CONFIG_KEY);
  const nextConfig: FeedConfig = {
    version: FEED_CONFIG_VERSION,
    catalogs,
    showHero: settings ? settings.showHero : existing?.showHero === true,
    showSearch: settings ? settings.showSearch : existing?.showSearch === true,
  };
  syncApply(() => {
    mainStorage.setObject(FEED_CONFIG_KEY, nextConfig);
    useFeedStore.getState().reloadFromStorage();
  });
}

export async function hydrateDesktopFromSyncV2(
  repo: SyncLibraryRepository,
  categories: SyncCategory[],
  options?: { allowProviderSync?: boolean; syncApply?: <T>(fn: () => T) => T },
): Promise<HydrationReport> {
  const syncApply = options?.syncApply ?? ((fn) => fn());
  const report: HydrationReport = {
    hydratedCategories: [],
    installedProviders: [],
    uninstalledProviders: [],
    skippedProviders: [],
  };
  for (const category of categories) {
    if (category === 'history') {
      await hydrateHistory(repo, syncApply);
      report.hydratedCategories.push('history');
    } else if (category === 'watchlist') {
      await hydrateWatchlist(repo, syncApply);
      report.hydratedCategories.push('watchlist');
    } else if (category === 'feed') {
      await hydrateFeed(repo, syncApply);
      report.hydratedCategories.push('feed');
    } else if (category === 'providers' && options?.allowProviderSync === true) {
      report.providerMetadata = (await repo.readProviderStates()).map(
        ({sourceAuthor, providerValue, installed}) => ({sourceAuthor, providerValue, installed}),
      );
      report.hydratedCategories.push('providers');
    }
  }
  return report;
}
