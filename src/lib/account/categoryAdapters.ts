import {resumeCard, type ResumeCard} from './resumeCard';
import {
  extensionStorage,
  settingsStorage,
  watchHistoryStorage,
  watchListStorage,
  type WatchHistoryItem,
  type WatchListItem,
} from '../storage';
import { sourceTokenStorage } from '../storage/sourceTokenStorage';
import { joinProgress } from './progressRecords';
import { mainStorage } from '../storage/StorageService';
import {
  DEFAULT_COLLECTION_ID,
  type LibraryCollection,
} from '../storage/WatchListStorage';
import useThemeStore from '../zustand/themeStore';
import useWatchHistoryStore from '../zustand/watchHistrory';
import useWatchListStore from '../zustand/watchListStore';
import useFeedStore from '../zustand/feedStore';
import useExternalListStore from '../zustand/externalListStore';
import { getTrackerConnection, supportsTrackerAccounts } from '../tracking/trackerAccounts';
import {
  FEED_CONFIG_KEY,
  FEED_CONFIG_VERSION,
  unwrapFeedCatalogSource,
  type FeedCatalog,
  type FeedConfig,
} from '../feed/feedTypes';
import type { ImportedListConfig } from '../library/externalListTypes';
import {
  getEpisodeById, rememberProviderLink,
  getProviderLinkForTitle,
  getTitleById,
  resolveOrCreateTitle,
  upsertLocalEpisode,
} from './mediaRegistry';
import { useAccountSyncStore } from './syncStateStore';
import {
  PORTABLE_SETTING_KEYS,
  type PendingProviderRef,
  type PendingSourceRef,
  type PortableSettingKey,
  type ResolvedFeedCatalog,
  type SyncCategory,
  type SyncRecord,
} from './types';

export interface ExportedRecordInput {
  kind: string;
  recordId: string;
  titleId?: string | null;
  episodeId?: string | null;
  payload: Record<string, unknown>;
}

const MAX_CONTINUE_WATCHING_EXPORT = 30;

function isDevicePlayback(item: WatchHistoryItem): boolean {
  return item.provider !== 'local' && !/^(vega-sync|vega-local|local|file|content):/i.test(item.link) &&
    (item.syncedAt === undefined || item.syncedAt !== item.timestamp);
}

function encodeCatalogSource(source: FeedCatalog['source']) {
  const { kind, ...options } = source;
  const direct: Record<string, unknown> = { kind };
  const params: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options)) {
    if (['providerValue', 'sourceRef', 'accountHint', 'collectionId', 'importedListId', 'customListId'].includes(key)) direct[key] = value;
    else params[key] = value;
  }
  return { ...direct, params };
}

export function getLocalPortableSettings(): Partial<Record<PortableSettingKey, unknown>> {
  return {
    accentColor: settingsStorage.getPrimaryColor(),
    isCustomTheme: settingsStorage.isCustomTheme(),
    showContinueWatching: settingsStorage.showContinueWatching(),
    hideAdultProviders: settingsStorage.hideAdultProviders(),
    hideAdultFromContinueWatching: settingsStorage.hideAdultFromContinueWatching(),
    infoPageDynamicTheme: settingsStorage.isInfoPageDynamicThemeEnabled(),
    subtitleTextColor: settingsStorage.getSubtitleTextColor(),
    subtitleFontFamily: settingsStorage.getSubtitleFontFamily(),
    subtitleBottomPadding: settingsStorage.getSubtitleBottomPadding(),
    subtitleSize: settingsStorage.getSubtitleFontSize(),
    watchedThresholdPercent: settingsStorage.getWatchedPercent(),
    hapticsEnabled: settingsStorage.isHapticFeedbackEnabled(),
    ambientVideo: settingsStorage.isAmbientVideoEnabled(),
    showTabBarLabels: settingsStorage.showTabBarLabels(),
  };
}

function applyPortableSetting(key: string, value: unknown): void {
  if (!(PORTABLE_SETTING_KEYS as readonly string[]).includes(key)) return;
  switch (key as PortableSettingKey) {
    case 'accentColor':
      if (typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value)) {
        settingsStorage.setPrimaryColor(value);
        useThemeStore.getState().setPrimary(value);
      }
      break;
    case 'isCustomTheme':
      if (typeof value === 'boolean') settingsStorage.setCustomTheme(value);
      break;
    case 'showContinueWatching':
      if (typeof value === 'boolean') settingsStorage.setShowContinueWatching(value);
      break;
    case 'hideAdultProviders':
      if (typeof value === 'boolean') settingsStorage.setHideAdultProviders(value);
      break;
    case 'hideAdultFromContinueWatching':
      if (typeof value === 'boolean') settingsStorage.setHideAdultFromContinueWatching(value);
      break;
    case 'infoPageDynamicTheme':
      if (typeof value === 'boolean') settingsStorage.setInfoPageDynamicThemeEnabled(value);
      break;
    case 'subtitleTextColor':
      if (typeof value === 'string') settingsStorage.setSubtitleTextColor(value);
      break;
    case 'subtitleFontFamily':
      if (typeof value === 'string') settingsStorage.setSubtitleFontFamily(value);
      break;
    case 'subtitleBottomPadding':
      if (typeof value === 'number' && Number.isFinite(value)) {
        settingsStorage.setSubtitleBottomPadding(value);
      }
      break;
    case 'subtitleSize':
      if (typeof value === 'number' && Number.isFinite(value)) {
        settingsStorage.setSubtitleFontSize(value);
      }
      break;
    case 'watchedThresholdPercent':
      if (typeof value === 'number' && Number.isFinite(value)) {
        settingsStorage.setWatchedPercent(value);
      }
      break;
    case 'hapticsEnabled':
      if (typeof value === 'boolean') settingsStorage.setHapticFeedbackEnabled(value);
      break;
    case 'ambientVideo':
      if (typeof value === 'boolean') settingsStorage.setAmbientVideoEnabled(value);
      break;
    case 'showTabBarLabels':
      if (typeof value === 'boolean') settingsStorage.setShowTabBarLabels(value);
      break;
    default:
      break;
  }
}

export function exportLocalCategoryRecords(category: SyncCategory): ExportedRecordInput[] {
  switch (category) {
    case 'settings': {
      const settings = getLocalPortableSettings();
      return Object.entries(settings)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => ({
          kind: 'preference',
          recordId: key,
          payload: { key, value },
        }));
    }

    case 'history': {
      const items = watchHistoryStorage.getWatchHistory();
      return items.filter(isDevicePlayback).slice(0, 200).map((item) => {
        const isSeries = Boolean(item.isSeries || item.type === 'series' || item.episode);
        const media = resolveOrCreateTitle({
          title: item.title,
          kind: isSeries ? 'series' : 'movie',
          poster: item.poster,
          provider: item.provider,
          link: item.link,
        });
        let episodeId: string | null = null;
        if (isSeries && item.episode) {
          const ep = upsertLocalEpisode({
            seriesId: media.id,
            seasonNumber: item.episode.seasonNumber ?? null,
            episodeNumber: item.episode.episodeNumber ?? null,
            label: item.episode.title || item.episodeTitle || null,
          });
          episodeId = ep.id;
        }
        return {
          kind: 'viewing',
          recordId: episodeId ? `view_${media.id}_${episodeId}` : `view_${media.id}`,
          titleId: media.id,
          episodeId,
          payload: {
            title: item.title,
            poster: item.poster || undefined,
            atMs: item.timestamp || item.lastPlayed || Date.now(),
            kind: media.kind,
            episodeName: item.episode?.title || item.episodeTitle || undefined,
          },
        };
      });
    }

    case 'progress': {
      const items = watchHistoryStorage.getWatchHistory().filter(isDevicePlayback).slice(0, MAX_CONTINUE_WATCHING_EXPORT);
      const out: ExportedRecordInput[] = [];
      for (const item of items) {
        const positionSec = item.progress ?? item.currentTime ?? 0;
        const durationSec = item.duration ?? 0;
        if (positionSec <= 0 && durationSec <= 0) continue;
        const isSeries = Boolean(item.isSeries || item.type === 'series' || item.episode);
        const media = resolveOrCreateTitle({
          title: item.title,
          kind: isSeries ? 'series' : 'movie',
          poster: item.poster,
          provider: item.provider,
          link: item.link,
        });
        let episodeId: string | null = null;
        if (isSeries && item.episode) {
          const ep = upsertLocalEpisode({
            seriesId: media.id,
            seasonNumber: item.episode.seasonNumber ?? null,
            episodeNumber: item.episode.episodeNumber ?? null,
            label: item.episode.title || item.episodeTitle || null,
          });
          episodeId = ep.id;
        }
        const checkpointId = 'cp_' + (episodeId || media.id);
        const updatedAtMs = item.timestamp || item.lastPlayed || Date.now();
        out.push({
          kind: 'checkpoint', recordId: checkpointId, titleId: media.id, episodeId,
          payload: {
            positionMs: Math.max(0, Math.round(positionSec * 1000)),
            durationMs: Math.max(0, Math.round(durationSec * 1000)),
            updatedAtMs,
          },
        }, {
          kind: 'resume', recordId: media.id, titleId: media.id, episodeId,
          payload: { card: resumeCard(item.title, item.provider, item.link, item.poster,
            item.episode?.seasonNumber, item.episode?.episodeNumber, item.seasonTitle, item.episode?.title || item.episodeTitle),
            checkpointId, episodeId: episodeId ?? undefined, updatedAtMs },
        });
      }
      return out;
    }

    case 'library': {
      const out: ExportedRecordInput[] = [];
      const collections = watchListStorage.getCollections();
      const historyTitles = new Set(
        watchHistoryStorage
          .getWatchHistory()
          .filter((h) => h.isSeries || h.type === 'series' || h.episode)
          .map((h) => h.title.toLowerCase()),
      );

      for (const col of collections) {
        out.push({
          kind: 'collection',
          recordId: col.id,
          payload: {
            name: col.name,
            icon: col.icon,
            color: col.color || undefined,
            createdAtMs: col.createdAt,
          },
        });
      }

      const items = watchListStorage.getWatchList();
      for (const item of items) {
        if (item.provider === 'local' || /^(vega-sync|vega-local|local|file|content):/i.test(item.link)) continue;
        const inferredKind = historyTitles.has(item.title.toLowerCase()) ? 'series' : 'movie';
        const media = resolveOrCreateTitle({
          title: item.title,
          kind: inferredKind,
          poster: item.poster,
          provider: item.provider,
          link: item.link,
        });
        out.push({
          kind: 'item',
          recordId: media.id,
          titleId: media.id,
          payload: {
            title: item.title,
            poster: item.poster || undefined,
            kind: media.kind,
            addedAtMs: item.updatedAt || Date.now(),
          },
        });
        for (const containerId of item.collections ?? []) {
          out.push({
            kind: 'membership', recordId: containerId + '::' + media.id,
            titleId: media.id, payload: { containerId, addedAtMs: item.updatedAt || Date.now() },
          });
        }
      }
      return out;
    }

    case 'imports': {
      const lists = useExternalListStore.getState().importedLists;
      return lists.map((list) => ({
        kind: 'external_list',
        recordId: list.id,
        payload: {
          service: list.service,
          name: list.name,
          subtitle: list.subtitle ?? undefined,
          target: list.target,
        },
      }));
    }

    case 'sources': {
      const sources = extensionStorage.getProviderSources();
      return sources.filter(s => !sourceTokenStorage.has(s.author) && /^https:\/\//i.test(s.manifestUrl || s.url)).map((source) => ({
        kind: 'source_ref',
        recordId: source.author,
        payload: {
          sourceId: source.author,
          author: source.author,
          displayName: source.name || source.author,
          manifestUrl: source.manifestUrl || `${source.url}/manifest.json`,
        },
      }));
    }

    case 'providers': {
      const installed = extensionStorage.getInstalledProviders();
      return installed.filter(p => p.source?.author && !sourceTokenStorage.has(p.source.author)).map((provider) => {
        const sourceAuthor = provider.source?.author || 'unknown';
        return {
          kind: 'provider_ref',
          recordId: sourceAuthor + '::' + provider.value,
          payload: {
            sourceRef: sourceAuthor,
            providerValue: provider.value,
            displayName: provider.display_name,
            versionHint: provider.version == null ? undefined : String(provider.version),
            enabled: !provider.disabled,
          },
        };
      });
    }

    case 'feed': {
      const state = useFeedStore.getState();
      const out: ExportedRecordInput[] = [
        {
          kind: 'display',
          recordId: 'feed_display',
          payload: {
            showHero: state.showHero,
            showSearch: state.showSearch,
          },
        },
        {
          kind: 'order',
          recordId: 'feed_order',
          payload: {
            catalogIds: state.catalogs.map((c) => c.id),
          },
        },
      ];
      for (const catalog of state.catalogs) {
        out.push({
          kind: 'catalog',
          recordId: catalog.id,
          payload: {
            name: catalog.name,
            service: catalog.service,
            source: encodeCatalogSource(catalog.source),
            filters: catalog.filters ?? undefined,
            hidden: Boolean(catalog.hidden),
            catalogVersion: 1,
          },
        });
      }
      return out;
    }

    default:
      return [];
  }
}

export function applyRemoteCategoryRecords(
  category: SyncCategory,
  records: SyncRecord[],
): void {
  if (records.length === 0 && category !== 'progress') return;

  switch (category) {
    case 'settings': {
      for (const record of records) {
        if (record.deleted || !record.payload) continue;
        const key =
          typeof record.payload.key === 'string' ? record.payload.key : record.recordId;
        applyPortableSetting(key, record.payload.value);
      }
      return;
    }

    case 'history':
    case 'progress': {
      let changed = false;
      const history = watchHistoryStorage.getWatchHistory();
      const incoming = category === 'progress' ? joinProgress(records) : records.filter(r => r.kind === 'viewing');
      if (category === 'progress') {
        const active = new Set(incoming.map(r => r.titleId));
        for (const item of history) {
          if (item.syncedTitleId && item.syncedAt === item.timestamp && !active.has(item.syncedTitleId) && item.duration) {
            item.duration = item.progress = item.currentTime = 0;
            if (item.link.startsWith('vega-sync:')) item.episode = undefined;
            changed = true;
          }
        }
      }
      const library = watchListStorage.getWatchList();
      for (const record of incoming) {
        if (record.deleted || !record.payload) continue;
        const titleId = record.titleId;
        const card = record.payload.card as ResumeCard | undefined;
        const media = titleId ? getTitleById(titleId) : null;
        const title = card?.title ||
          (typeof record.payload.title === 'string' && record.payload.title) ||
          media?.title ||
          '';
        if (!title) continue;
        const providerLink = titleId ? getProviderLinkForTitle(titleId) : null;
        const positionMs =
          typeof record.payload.positionMs === 'number' ? record.payload.positionMs : 0;
        const durationMs =
          typeof record.payload.durationMs === 'number' ? record.payload.durationMs : 0;
        const updatedAtMs =
          typeof record.payload.updatedAtMs === 'number'
            ? record.payload.updatedAtMs
            : typeof record.payload.atMs === 'number'
              ? record.payload.atMs
              : record.updatedAt;
        const ep = record.episodeId ? getEpisodeById(record.episodeId) : null;
        const link = card?.link || providerLink?.link || `vega-sync://${titleId || record.recordId}`;
        const provider = card?.provider || providerLink?.provider || '';
        const existing = history.find(h => h.link === link && (!h.provider || h.provider === provider))
          ?? (card && titleId ? history.find(h => h.syncedTitleId === titleId && h.syncedAt === h.timestamp) : undefined);
        if (existing && category === 'history' && (existing.duration || (existing.timestamp ?? 0) >= updatedAtMs)) continue;
        if (existing && category === 'progress' && existing.syncedAt !== existing.timestamp &&
            existing.duration && (existing.timestamp ?? 0) > updatedAtMs) continue;
        if (card && titleId) rememberProviderLink(titleId, provider, link);
        const poster = card?.poster ||
          (typeof record.payload.poster === 'string' && record.payload.poster) ||
          existing?.poster || library.find(i => i.link === link)?.poster || providerLink?.poster ||
          media?.poster ||
          undefined;

        const item: WatchHistoryItem = {
          id: link,
          title,
          poster,
          provider,
          link,
          timestamp: updatedAtMs,
          syncedAt: updatedAtMs,
          syncedTitleId: category === 'progress' ? titleId ?? undefined : undefined,
          lastPlayed: updatedAtMs,
          progress: positionMs / 1000,
          currentTime: positionMs / 1000,
          duration: durationMs / 1000,
          isSeries: Boolean(media?.kind === 'series' || ep),
          type: media?.kind === 'series' || ep ? 'series' : 'movie',
          episodeTitle: card?.episodeName ?? (
            typeof record.payload.episodeName === 'string'
              ? record.payload.episodeName
              : ep?.label || undefined),
          seasonTitle: card?.seasonTitle ?? (
            typeof record.payload.seasonTitle === 'string'
              ? record.payload.seasonTitle
              : undefined),
        };
        if (category === 'progress' && ep) {
          item.episode = { id: ep.id, title: card?.episodeName || ep.label || title, link: 'vega-sync://' + ep.id,
            seasonNumber: card?.seasonNumber ?? ep.seasonNumber ?? undefined, episodeNumber: card?.episodeNumber ?? ep.episodeNumber ?? undefined };
        }
        if (existing && (existing.syncedTitleId || existing.id === link || existing.link.startsWith('vega-sync:'))) {
          Object.assign(existing, item);
        } else {
          history.push(item);
        }
        changed = true;
      }
      if (changed) {
        history.sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
        mainStorage.setArray('watchHistory', history);
        const refreshed = history.map((item) => ({
          ...item,
          lastPlayed: item.timestamp,
          currentTime: item.progress || 0,
        }));
        useWatchHistoryStore.setState({ history: refreshed });
      }
      return;
    }

    case 'library': {
      const currentCollections = watchListStorage.getCollections();
      const collectionMap = new Map<string, LibraryCollection>(
        currentCollections.map((c) => [c.id, c]),
      );
      let collectionsChanged = false;
      let itemsChanged = false;

      for (const record of records) {
        if (record.kind === 'collection') {
          const colId =
            (record.payload && typeof record.payload.id === 'string'
              ? record.payload.id
              : record.recordId);
          if (record.deleted) {
            if (collectionMap.has(colId) && colId !== DEFAULT_COLLECTION_ID) {
              collectionMap.delete(colId);
              collectionsChanged = true;
            }
            continue;
          }
          if (!record.payload) continue;
          collectionMap.set(colId, {
            id: colId,
            name: String(record.payload.name || 'Collection'),
            icon: String(record.payload.icon || 'bookmark'),
            color:
              typeof record.payload.color === 'string' ? record.payload.color : undefined,
            createdAt:
              typeof record.payload.createdAt === 'number'
                ? record.payload.createdAt
                : record.updatedAt,
            updatedAt:
              typeof record.payload.updatedAt === 'number'
                ? record.payload.updatedAt
                : record.updatedAt,
          });
          collectionsChanged = true;
        }
      }

      if (collectionsChanged) {
        const merged = Array.from(collectionMap.values());
        mainStorage.setArray('library-collections', merged);
      }

      for (const record of records) {
        if (record.kind !== 'item') continue;
        const titleId = record.titleId;
        const providerLink = titleId ? getProviderLinkForTitle(titleId) : null;
        const fallbackLink = `vega-sync://${titleId || record.recordId}`;
        if (record.deleted) {
          if (providerLink) {
            watchListStorage.removeFromWatchList(providerLink.link);
          }
          watchListStorage.removeFromWatchList(fallbackLink);
          itemsChanged = true;
          continue;
        }
        if (!record.payload) continue;
        const media = titleId ? getTitleById(titleId) : null;
        const title =
          (typeof record.payload.title === 'string' && record.payload.title) ||
          media?.title ||
          '';
        if (!title) continue;
        const item: WatchListItem = {
          title,
          poster:
            (typeof record.payload.poster === 'string' && record.payload.poster) ||
            providerLink?.poster ||
            media?.poster ||
            '',
          link: providerLink?.link || fallbackLink,
          provider: providerLink?.provider || '',
          updatedAt:
            typeof record.payload.updatedAt === 'number'
              ? record.payload.updatedAt
              : record.updatedAt,
          collections: Array.isArray(record.payload.collections)
            ? record.payload.collections.filter((c): c is string => typeof c === 'string')
            : [DEFAULT_COLLECTION_ID],
        };
        watchListStorage.addToWatchList(item);
        itemsChanged = true;
      }

      if (collectionsChanged || itemsChanged) {
        useWatchListStore.setState({
          watchList: watchListStorage.getWatchList(),
          collections: watchListStorage.getCollections(),
        });
      }
      return;
    }

    case 'imports': {
      const current = [...useExternalListStore.getState().importedLists];
      const byId = new Map<string, ImportedListConfig>(current.map((l) => [l.id, l]));
      let changed = false;
      for (const record of records) {
        if (record.kind !== 'external_list') continue;
        const id =
          (record.payload && typeof record.payload.id === 'string'
            ? record.payload.id
            : record.recordId);
        if (record.deleted) {
          if (byId.delete(id)) changed = true;
          continue;
        }
        if (!record.payload || !record.payload.target) continue;
        byId.set(id, {
          id,
          service: record.payload.service as ImportedListConfig['service'],
          name: String(record.payload.name || 'Imported list'),
          subtitle:
            typeof record.payload.subtitle === 'string'
              ? record.payload.subtitle
              : undefined,
          target: record.payload.target as ImportedListConfig['target'],
          createdAt:
            typeof record.payload.createdAt === 'number'
              ? record.payload.createdAt
              : record.updatedAt,
        });
        changed = true;
      }
      if (changed) {
        mainStorage.setArray('library-imported-lists', Array.from(byId.values()));
        useExternalListStore.getState().reloadFromStorage();
      }
      return;
    }

    case 'sources': {
      // NEVER auto-add sources! Stage them in pendingProviderInventory for explicit user review.
      const existingSources = extensionStorage.getProviderSources();
      const configuredAuthors = new Set(existingSources.map((s) => s.author.toLowerCase()));
      const currentPending = useAccountSyncStore.getState().pendingProviderInventory;
      const byId = new Map<string, PendingSourceRef>(
        currentPending.sources.map((s) => [s.recordId, s]),
      );

      for (const record of records) {
        if (record.deleted || !record.payload) {
          byId.delete(record.recordId);
          continue;
        }
        const author = String(record.payload.author || record.payload.sourceId || '').trim();
        const manifestUrl = String(
          record.payload.manifestUrl || record.payload.url || '',
        ).trim();
        if (!author || !manifestUrl) continue;
        byId.set(record.recordId, {
          recordId: record.recordId,
          sourceId: String(record.payload.sourceId || author),
          author,
          displayName: String(record.payload.displayName || author),
          manifestUrl,
          revision: record.revision,
          alreadyConfigured: configuredAuthors.has(author.toLowerCase()),
        });
      }

      useAccountSyncStore.getState().replacePendingProviderInventory({
        sources: Array.from(byId.values()),
        providers: currentPending.providers,
      });
      return;
    }

    case 'providers': {
      // NEVER auto-install providers! Stage them in pendingProviderInventory for explicit user review.
      const installed = extensionStorage.getInstalledProviders();
      const installedKeys = new Set(
        installed.map(
          (p) => `${(p.source?.author || '').toLowerCase()}::${p.value.toLowerCase()}`,
        ),
      );
      const currentPending = useAccountSyncStore.getState().pendingProviderInventory;
      const byId = new Map<string, PendingProviderRef>(
        currentPending.providers.map((p) => [p.recordId, p]),
      );

      for (const record of records) {
        if (record.deleted || !record.payload) {
          byId.delete(record.recordId);
          continue;
        }
        const sourceRef = String(record.payload.sourceRef || '').trim();
        const providerValue = String(record.payload.providerValue || '').trim();
        if (!providerValue) continue;
        byId.set(record.recordId, {
          recordId: record.recordId,
          sourceRef,
          providerValue,
          displayName:
            typeof record.payload.displayName === 'string'
              ? record.payload.displayName
              : providerValue,
          versionHint:
            typeof record.payload.versionHint === 'string'
              ? record.payload.versionHint
              : undefined,
          enabled: record.payload.enabled !== false,
          revision: record.revision,
          alreadyInstalled: installedKeys.has(
            `${sourceRef.toLowerCase()}::${providerValue.toLowerCase()}`,
          ),
        });
      }

      useAccountSyncStore.getState().replacePendingProviderInventory({
        sources: currentPending.sources,
        providers: Array.from(byId.values()),
      });
      return;
    }

    case 'feed': {
      const currentState = useFeedStore.getState();
      const catalogMap = new Map<string, FeedCatalog>(
        currentState.catalogs.map((c) => [c.id, c]),
      );
      let showHero = currentState.showHero;
      let showSearch = currentState.showSearch;
      let orderedIds: string[] | null = null;
      let changed = false;

      for (const record of records) {
        if (record.kind === 'display' && !record.deleted && record.payload) {
          if (typeof record.payload.showHero === 'boolean') {
            showHero = record.payload.showHero;
            changed = true;
          }
          if (typeof record.payload.showSearch === 'boolean') {
            showSearch = record.payload.showSearch;
            changed = true;
          }
        } else if (record.kind === 'order' && !record.deleted && record.payload) {
          const rawOrder = Array.isArray(record.payload.catalogIds)
            ? record.payload.catalogIds
            : Array.isArray(record.payload.orderedIds)
              ? record.payload.orderedIds
              : null;
          if (rawOrder) {
            orderedIds = rawOrder.filter(
              (id): id is string => typeof id === 'string',
            );
            changed = true;
          }
        } else if (record.kind === 'catalog') {
          const id =
            (record.payload && typeof record.payload.id === 'string'
              ? record.payload.id
              : record.recordId);
          if (record.deleted) {
            if (catalogMap.delete(id)) changed = true;
            continue;
          }
          if (!record.payload || !record.payload.source) continue;
          const unwrappedSource = unwrapFeedCatalogSource(record.payload.source);
          if (!unwrappedSource) continue;
          catalogMap.set(id, {
            id,
            name: String(record.payload.name || 'Catalog'),
            service: record.payload.service as FeedCatalog['service'],
            source: unwrappedSource,
            filters:
              (record.payload.filters as FeedCatalog['filters'] | undefined) || undefined,
            hidden: Boolean(record.payload.hidden),
            createdAt:
              typeof record.payload.createdAt === 'number'
                ? record.payload.createdAt
                : record.updatedAt,
            updatedAt:
              typeof record.payload.updatedAt === 'number'
                ? record.payload.updatedAt
                : record.updatedAt,
          });
          changed = true;
        }
      }

      if (changed) {
        let catalogs = Array.from(catalogMap.values());
        if (orderedIds) {
          const orderIndex = new Map(orderedIds.map((id, idx) => [id, idx]));
          catalogs = [...catalogs].sort(
            (a, b) =>
              (orderIndex.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
              (orderIndex.get(b.id) ?? Number.MAX_SAFE_INTEGER),
          );
        }
        const config: FeedConfig = {
          version: FEED_CONFIG_VERSION,
          catalogs,
          showHero,
          showSearch,
        };
        mainStorage.setObject(FEED_CONFIG_KEY, config);
        useFeedStore.getState().reloadFromStorage();
      }
      return;
    }

    default:
      return;
  }
}

export function resolveLocalFeedDependencies(
  catalogs: readonly FeedCatalog[],
): ResolvedFeedCatalog<FeedCatalog>[] {
  const installed = extensionStorage.getInstalledProviders();
  const providerByValue = new Map(installed.map((p) => [p.value, p]));
  const collections = new Set(watchListStorage.getCollections().map((c) => c.id));
  const importedLists = new Set(
    useExternalListStore.getState().importedLists.map((l) => l.id),
  );
  const trackerSupported = supportsTrackerAccounts();

  return catalogs.map((catalog, position) => {
    const source = catalog.source;
    if (source.kind === 'provider-catalog') {
      const provider = providerByValue.get(source.providerValue);
      if (!provider) {
        return {
          catalog,
          position,
          status: 'provider_missing',
          recoveryAction: 'install_provider',
        };
      }
      if (provider.disabled) {
        return {
          catalog,
          position,
          status: 'provider_disabled',
          recoveryAction: 'enable_provider',
        };
      }
    } else if (
      source.kind === 'trakt-personal' ||
      source.kind === 'anilist-personal' ||
      source.kind === 'anilist-sequels' ||
      source.kind === 'mal-personal'
    ) {
      if (!trackerSupported) {
        return {
          catalog,
          position,
          status: 'ready',
          recoveryAction: null,
        };
      }
      const service =
        source.kind === 'trakt-personal'
          ? 'trakt'
          : source.kind === 'anilist-personal' || source.kind === 'anilist-sequels'
            ? 'anilist'
            : 'myanimelist';
      const connected = Boolean(getTrackerConnection(service));
      if (!connected) {
        return {
          catalog,
          position,
          status: 'account_disconnected',
          recoveryAction: 'connect_account',
        };
      }
    } else if (source.kind === 'library-local') {
      if (!collections.has(source.collectionId)) {
        return {
          catalog,
          position,
          status: 'collection_missing',
          recoveryAction: 'enable_library_or_relink',
        };
      }
    } else if (source.kind === 'library-imported') {
      if (!importedLists.has(source.importedListId)) {
        return {
          catalog,
          position,
          status: 'list_missing',
          recoveryAction: 'import_or_relink_list',
        };
      }
    }

    return {
      catalog,
      position,
      status: 'ready',
      recoveryAction: null,
    };
  });
}

export function getLocalCategoryCounts(): Partial<Record<SyncCategory, number>> {
  return {
    settings: Object.keys(getLocalPortableSettings()).length,
    history: watchHistoryStorage.getWatchHistory().filter(isDevicePlayback).length,
    progress: watchHistoryStorage
      .getWatchHistory()
      .filter(isDevicePlayback)
      .filter((i) => (i.progress ?? i.currentTime ?? 0) > 0).length,
    library:
      watchListStorage.getWatchList().length + watchListStorage.getCollections().length,
    imports: useExternalListStore.getState().importedLists.length,
    sources: extensionStorage.getProviderSources().length,
    providers: extensionStorage.getInstalledProviders().length,
    feed: useFeedStore.getState().catalogs.length,
    follows: 0,
  };
}
