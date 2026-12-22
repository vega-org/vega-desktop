import {cacheStorage, mainStorage} from './storage/StorageService';
import {SettingsKeys, settingsStorage} from './storage/SettingsStorage';
import {ProvidersKeys} from './storage/ProvidersStorage';
import {findProviderHistory} from './providers/linkIdentity';
import {
  ExtensionKeys,
  type ProviderExtension,
  type ProviderModule,
  type ProviderSource,
} from './storage/extensionStorage';
import {
  WatchHistoryKeys,
  watchHistoryStorage,
  type WatchHistoryItem,
} from './storage/WatchHistoryStorage';
import useContentStore from './zustand/contentStore';
import useThemeStore from './zustand/themeStore';
import useWatchHistoryStore from './zustand/watchHistrory';
import {
  createLibraryBackup,
  getExistingLibraryItemCount,
  hasExistingLibraryData,
  restoreLibraryBackup,
  validateLibraryBackup,
  type LibraryBackup,
  type LibraryRestoreMode,
} from './libraryBackup';
import {
  createFeedBackup,
  getExistingFeedCatalogCount,
  hasExistingFeedCustomization,
  restoreFeedBackup,
  validateFeedBackup,
  type FeedBackup,
} from './feed/feedBackup';
import {
  createExternalListsBackup,
  getExistingExternalListsCount,
  hasExistingExternalListsData,
  restoreExternalListsBackup,
  validateExternalListsBackup,
  type ExternalListsBackup,
} from './library/externalListsBackup';

// Bump only when older apps would misread the file. New optional sections
// (history, progress) keep version 2 so older apps still import the rest.
export const BACKUP_VERSION = 2;

export type BackupSelection = {
  settings: boolean;
  library: boolean;
  providers: boolean;
  history: boolean;
  progress: boolean;
  feed: boolean;
  externalLists: boolean;
};

export type BackupRestoreMode = LibraryRestoreMode;

export type BackupConflictSection =
  | 'library'
  | 'providers'
  | 'history'
  | 'progress'
  | 'feed'
  | 'externalLists';

export type BackupImportModes = Partial<Record<BackupConflictSection, BackupRestoreMode>>;

export interface BackupImportSectionInfo {
  key: BackupConflictSection;
  title: string;
  description: string;
  hasExisting: boolean;
  existingCount: number;
  backupCount: number;
  existingLabel?: string;
  backupLabel?: string;
}

export interface BackupUnsupportedSection {
  key: string;
  title: string;
  reason: string;
}

export interface BackupImportInspection {
  hasSettings: boolean;
  sections: BackupImportSectionInfo[];
  unsupportedSections: BackupUnsupportedSection[];
  hasAnyConflict: boolean;
}

export const ALL_BACKUP_SECTIONS: BackupSelection = {
  settings: true,
  library: true,
  providers: true,
  history: true,
  progress: true,
  feed: true,
  externalLists: true,
};

export interface BackupHistoryItem {
  id: string;
  title: string;
  episodeTitle?: string;
  seasonTitle?: string;
  episode: {
    id?: string;
    title: string;
    link: string;
    sourceLink?: string;
    seasonNumber?: number;
    episodeNumber?: number;
    description?: string;
    image?: string;
  };
  type: string;
  poster?: string;
  background?: string;
  providerValue: string;
  infoUrl: string;
  position: number;
  duration: number;
  updatedAt: number;
}

export interface WatchProgress {
  position: number;
  duration: number;
}

type SettingType = 'bool' | 'string' | 'number' | 'array';

// Download location and launcher icon are left out because they point to
// device state (a folder permission and an activity alias) that a restore
// cannot bring back. Buffer sizes (forwardBufferMB, backBufferMB) are also
// left out because their safe limits depend on the device's physical RAM and heap.
const BACKUP_SETTINGS: Record<string, SettingType> = {
  [SettingsKeys.PRIMARY_COLOR]: 'string',
  [SettingsKeys.IS_CUSTOM_THEME]: 'bool',
  [SettingsKeys.SHOW_TAB_BAR_LABELS]: 'bool',
  [SettingsKeys.SHOW_CONTINUE_WATCHING]: 'bool',
  [SettingsKeys.HIDE_ADULT_PROVIDERS]: 'bool',
  [SettingsKeys.HIDE_ADULT_FROM_CONTINUE_WATCHING]: 'bool',
  [SettingsKeys.CUSTOM_COLOR]: 'string',
  [SettingsKeys.UI_SCALE]: 'number',
  [SettingsKeys.VERIFICATION_WINDOWS]: 'string',
  [SettingsKeys.AUTO_UPDATE_PROVIDERS]: 'bool',
  [SettingsKeys.HAPTIC_FEEDBACK]: 'bool',
  [SettingsKeys.NOTIFICATIONS_ENABLED]: 'bool',
  [SettingsKeys.AUTO_CHECK_UPDATE]: 'bool',
  [SettingsKeys.AUTO_DOWNLOAD]: 'bool',
  [SettingsKeys.UPDATE_CHANNEL]: 'string',
  [SettingsKeys.SHOW_MEDIA_CONTROLS]: 'bool',
  [SettingsKeys.SHOW_HAMBURGER_MENU]: 'bool',
  [SettingsKeys.HIDE_SEEK_BUTTONS]: 'bool',
  [SettingsKeys.SHOW_PLAYER_EPISODE_SIDEBAR]: 'bool',
  [SettingsKeys.ENABLE_2X_GESTURE]: 'bool',
  [SettingsKeys.ENABLE_SWIPE_GESTURE]: 'bool',
  [SettingsKeys.WATCHED_PERCENT]: 'number',
  [SettingsKeys.PLAYER_CONTROL_STYLE]: 'string',
  [SettingsKeys.EXCLUDED_QUALITIES]: 'array',
  [SettingsKeys.DOWNLOAD_CONCURRENCY]: 'number',
  [SettingsKeys.DOWNLOAD_CONNECTIONS]: 'number',
  [SettingsKeys.SUBTITLE_FONT_SIZE]: 'number',
  [SettingsKeys.SUBTITLE_BOTTOM_PADDING]: 'number',
  [SettingsKeys.SUBTITLE_TEXT_COLOR]: 'string',
  [SettingsKeys.SUBTITLE_FONT_FAMILY]: 'string',
  [SettingsKeys.LIST_VIEW_TYPE]: 'string',
  [SettingsKeys.TELEMETRY_OPT_IN]: 'bool',
  [SettingsKeys.TMDB_API_KEY]: 'string',
  [SettingsKeys.TMDB_API_KEY_REVISION]: 'number',
  [SettingsKeys.WARP_ENABLED]: 'bool',
  [SettingsKeys.BYEDPI_ENABLED]: 'bool',
  [SettingsKeys.BYEDPI_CMD_ARGS]: 'string',
  // Saved by the Preferences screen without a SettingsKeys entry.
  disableDrawer: 'bool',
  showRecentlyWatched: 'bool',
  useExternalPlayer: 'bool',
  alwaysExternalDownloader: 'bool',
  [SettingsKeys.TV_MODE_ENABLED]: 'bool',
  [SettingsKeys.INFO_PAGE_DYNAMIC_THEME]: 'bool',
  [SettingsKeys.SUBTITLE_FONT_WEIGHT]: 'number',
  [SettingsKeys.SUBTITLE_OUTLINE_SIZE]: 'number',
  [SettingsKeys.SUBTITLE_OUTLINE_COLOR]: 'string',
  [SettingsKeys.SUBTITLE_SHADOW_COLOR]: 'string',
  [SettingsKeys.SUBTITLE_SHADOW_SIZE]: 'number',
  [SettingsKeys.SUBTITLE_SHADOW_STYLE]: 'string',
  [SettingsKeys.SUBTITLE_ENCODING]: 'string',
  [SettingsKeys.HARDWARE_ACCELERATION]: 'bool',
  [SettingsKeys.DEVTOOLS_SHORTCUTS_ENABLED]: 'bool',
  [SettingsKeys.EXTERNAL_PLAYER_ENABLED]: 'bool',
  [SettingsKeys.VLC_ENABLED]: 'bool',
  [SettingsKeys.PLAYER_ZOOM]: 'number',
  [SettingsKeys.PLAYER_ENGINE]: 'string',
  [SettingsKeys.TORRENT_ENABLED]: 'bool',
  [SettingsKeys.TORRENT_SEEDING_ENABLED]: 'bool',
  [SettingsKeys.AMBIENT_VIDEO]: 'bool',
  [SettingsKeys.AMBIENT_INTENSITY]: 'number',
  [SettingsKeys.AMBIENT_SPREAD]: 'number',
  [SettingsKeys.AMBIENT_RESPONSE]: 'number',
  [SettingsKeys.DISCORD_PRESENCE_ENABLED]: 'bool',
  [SettingsKeys.DISCORD_PRESENCE_DETAILS]: 'bool',
  'tracking:anime-only:anilist': 'bool',
  'tracking:anime-only:myanimelist': 'bool',
  'tracking:mapping-enabled': 'bool',
  'tracking:mapping-auto-update': 'bool',
  'tracking:auto-update-toast-v1': 'bool',
};
type SettingValue = boolean | string | number | string[];

export interface VegaBackup {
  durableLibrary?: import('./sync/v2/types').BackupRows;
  library?: LibraryBackup;
  app: 'vega';
  version: number;
  createdAt: string;
  settings?: Record<string, SettingValue>;
  providers?: {
    installed: ProviderExtension[];
    sources: ProviderSource[];
    modules: ProviderModule[];
    disabled?: string[];
    selected?: ProviderExtension;
  };
  history?: BackupHistoryItem[];
  progress?: Record<string, WatchProgress>;
  feed?: FeedBackup;
  externalLists?: ExternalListsBackup;
  followedShows?: unknown;
}

const KNOWN_BACKUP_KEYS = new Set<string>([
  'app',
  'version',
  'createdAt',
  'durableLibrary',
  'settings',
  'library',
  'providers',
  'history',
  'progress',
  'feed',
  'externalLists',
  'followedShows',
]);

const readSetting = (key: string, type: SettingType) => {
  switch (type) {
    case 'bool':
      return mainStorage.getBool(key);
    case 'string':
      return mainStorage.getString(key);
    case 'number':
      return mainStorage.getNumber(key);
    case 'array':
      return mainStorage.getArray<string>(key);
  }
};

const isValidSetting = (value: unknown, type: SettingType) => {
  switch (type) {
    case 'bool':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'array':
      return isStringArray(value);
  }
};

const writeSetting = (key: string, type: SettingType, value: SettingValue) => {
  switch (type) {
    case 'bool':
      mainStorage.setBool(key, value as boolean);
      break;
    case 'string':
      mainStorage.setString(key, value as string);
      break;
    case 'number':
      mainStorage.setNumber(key, value as number);
      break;
    case 'array':
      mainStorage.setArray(key, value as string[]);
      break;
  }
};

const isProvider = (value: unknown): value is ProviderExtension => {
  const provider = value as ProviderExtension;
  return (
    typeof provider?.value === 'string' &&
    typeof provider.display_name === 'string' &&
    typeof provider.type === 'string' &&
    typeof provider.version === 'string' &&
    typeof provider.source?.author === 'string' &&
    typeof provider.source?.url === 'string'
  );
};

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(item => typeof item === 'string');

const isProviderModule = (value: unknown): value is ProviderModule =>
  typeof (value as ProviderModule)?.value === 'string' &&
  !!(value as ProviderModule).modules &&
  typeof (value as ProviderModule).modules === 'object' &&
  !Array.isArray((value as ProviderModule).modules);

const isProviderSource = (value: unknown): value is ProviderSource => {
  const source = value as ProviderSource;
  return (
    typeof source?.author === 'string' &&
    typeof source?.url === 'string' &&
    (source.name === undefined || typeof source.name === 'string')
  );
};

const validateProvidersBackup = (data: VegaBackup['providers']): void => {
  if (data === undefined) return;
  if (
    !data || !Array.isArray(data.installed) || !data.installed.every(isProvider) ||
    !Array.isArray(data.sources) || !data.sources.every(isProviderSource) ||
    !Array.isArray(data.modules) || !data.modules.every(isProviderModule) ||
    (data.disabled !== undefined && !isStringArray(data.disabled))
  ) {
    throw new Error('This backup contains invalid provider data');
  }
};

const parseWatchProgress = (raw?: string): WatchProgress | null => {
  if (!raw || !raw.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof parsed.position === 'number' &&
      typeof parsed.duration === 'number' &&
      Number.isFinite(parsed.position) &&
      Number.isFinite(parsed.duration) &&
      Object.keys(parsed).length === 2
    ) {
      return {position: parsed.position, duration: parsed.duration};
    }
  } catch {
    return null;
  }
  return null;
};

const isDeviceLocalKey = (key: string): boolean =>
  /^(?:file:|[a-z]:[\\/]|[\\/])/i.test(key);

const progressRatio = (progress: WatchProgress): number =>
  progress.duration > 0 ? progress.position / progress.duration : 0;

const toBackupHistoryItem = (item: WatchHistoryItem): BackupHistoryItem => {
  const position =
    typeof item.progress === 'number' && Number.isFinite(item.progress)
      ? item.progress
      : typeof item.currentTime === 'number' && Number.isFinite(item.currentTime)
        ? item.currentTime
        : 0;
  const duration =
    typeof item.duration === 'number' && Number.isFinite(item.duration)
      ? item.duration
      : 0;
  const rawUpdatedAt = item.timestamp ?? item.lastPlayed ?? 0;
  const updatedAt = Number.isFinite(rawUpdatedAt) ? rawUpdatedAt : 0;
  const episodeLink =
    (typeof item.episode?.sourceLink === 'string' && item.episode.sourceLink) ||
    (typeof item.episode?.link === 'string' && item.episode.link) ||
    item.id ||
    item.link;
  const episodeTitleVal =
    (typeof item.episode?.title === 'string' && item.episode.title) ||
    (typeof item.episodeTitle === 'string' && item.episodeTitle) ||
    item.title;
  const episode: BackupHistoryItem['episode'] = {
    title: episodeTitleVal,
    link: episodeLink,
  };
  if (typeof item.episode?.id === 'string') episode.id = item.episode.id;
  if (item.episode?.seasonNumber !== undefined) episode.seasonNumber = item.episode.seasonNumber;
  if (item.episode?.episodeNumber !== undefined) episode.episodeNumber = item.episode.episodeNumber;
  if (typeof item.episode?.sourceLink === 'string') {
    episode.sourceLink = item.episode.sourceLink;
  }
  if (typeof item.episode?.description === 'string') {
    episode.description = item.episode.description;
  }
  if (typeof item.episode?.image === 'string') {
    episode.image = item.episode.image;
  }

  return {
    id: item.link,
    title: typeof item.title === 'string' ? item.title : '',
    ...(typeof item.episodeTitle === 'string' ? {episodeTitle: item.episodeTitle} : {}),
    ...(typeof item.seasonTitle === 'string' ? {seasonTitle: item.seasonTitle} : {}),
    episode,
    type: typeof item.type === 'string' ? item.type : item.isSeries ? 'series' : 'movie',
    ...(typeof item.poster === 'string' ? {poster: item.poster} : {}),
    ...(typeof item.background === 'string' ? {background: item.background} : {}),
    providerValue: typeof item.provider === 'string' ? item.provider : '',
    infoUrl: item.link,
    position,
    duration,
    updatedAt,
  };
};

const createHistoryBackup = (): BackupHistoryItem[] => {
  const latestByLink = new Map<string, BackupHistoryItem>();
  for (const item of watchHistoryStorage.getWatchHistory()) {
    if (item.provider === 'local' || item.duration === 1 || !item.link) {
      continue;
    }
    const candidate = toBackupHistoryItem(item);
    const key = JSON.stringify([candidate.providerValue, candidate.infoUrl]);
    const existing = latestByLink.get(key);
    if (!existing || candidate.updatedAt > existing.updatedAt) {
      latestByLink.set(key, candidate);
    }
  }
  return Array.from(latestByLink.values())
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 30);
};

const createProgressBackup = (): Record<string, WatchProgress> => {
  const result: Record<string, WatchProgress> = {};
  for (const key of cacheStorage.getKeys()) {
    if (!key || isDeviceLocalKey(key)) continue;
    const progress = parseWatchProgress(cacheStorage.getString(key));
    if (progress) {
      result[key] = progress;
    }
  }
  for (const item of watchHistoryStorage.getWatchHistory()) {
    if (item.provider === 'local' || !item.episode) continue;
    const duration = item.duration ?? 0;
    const position = item.progress ?? item.currentTime ?? 0;
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position)) {
      continue;
    }
    const key = item.episode.sourceLink || item.episode.link;
    if (!key || isDeviceLocalKey(key)) continue;
    const candidate: WatchProgress = {position, duration};
    const existing = result[key];
    if (!existing || progressRatio(candidate) > progressRatio(existing)) {
      result[key] = candidate;
    }
  }
  return result;
};

export const validateHistoryBackup = (value: unknown): void => {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    throw new Error('This backup contains an invalid watch history');
  }
  for (const item of value) {
    if (
      !item ||
      typeof item !== 'object' ||
      typeof (item as BackupHistoryItem).id !== 'string' ||
      typeof (item as BackupHistoryItem).title !== 'string' ||
      ((item as BackupHistoryItem).episodeTitle !== undefined &&
        typeof (item as BackupHistoryItem).episodeTitle !== 'string') ||
      ((item as BackupHistoryItem).seasonTitle !== undefined &&
        typeof (item as BackupHistoryItem).seasonTitle !== 'string') ||
      !(item as BackupHistoryItem).episode ||
      typeof (item as BackupHistoryItem).episode !== 'object' ||
      typeof (item as BackupHistoryItem).episode.title !== 'string' ||
      typeof (item as BackupHistoryItem).episode.link !== 'string' ||
      typeof (item as BackupHistoryItem).type !== 'string' ||
      ((item as BackupHistoryItem).poster !== undefined &&
        typeof (item as BackupHistoryItem).poster !== 'string') ||
      ((item as BackupHistoryItem).background !== undefined &&
        typeof (item as BackupHistoryItem).background !== 'string') ||
      typeof (item as BackupHistoryItem).providerValue !== 'string' ||
      typeof (item as BackupHistoryItem).infoUrl !== 'string' ||
      typeof (item as BackupHistoryItem).position !== 'number' ||
      !Number.isFinite((item as BackupHistoryItem).position) ||
      typeof (item as BackupHistoryItem).duration !== 'number' ||
      !Number.isFinite((item as BackupHistoryItem).duration) ||
      typeof (item as BackupHistoryItem).updatedAt !== 'number' ||
      !Number.isFinite((item as BackupHistoryItem).updatedAt)
    ) {
      throw new Error('This backup contains an invalid watch history');
    }
  }
};

export const validateProgressBackup = (value: unknown): void => {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('This backup contains an invalid watch progress');
  }
  for (const [key, entry] of Object.entries(value)) {
    if (
      typeof key !== 'string' ||
      key.length === 0 ||
      !entry ||
      typeof entry !== 'object' ||
      Array.isArray(entry) ||
      typeof (entry as WatchProgress).position !== 'number' ||
      !Number.isFinite((entry as WatchProgress).position) ||
      typeof (entry as WatchProgress).duration !== 'number' ||
      !Number.isFinite((entry as WatchProgress).duration)
    ) {
      throw new Error('This backup contains an invalid watch progress');
    }
  }
};

const mergeCacheProgress = (key: string, imported: WatchProgress): void => {
  if (!key || isDeviceLocalKey(key)) return;
  const local = parseWatchProgress(cacheStorage.getString(key));
  if (!local || progressRatio(imported) > progressRatio(local)) {
    cacheStorage.setString(
      key,
      JSON.stringify({position: imported.position, duration: imported.duration}),
    );
  }
};

const clearStoredWatchProgress = (): void => {
  for (const key of cacheStorage.getKeys()) {
    if (!key || isDeviceLocalKey(key)) continue;
    if (parseWatchProgress(cacheStorage.getString(key)) !== null) {
      cacheStorage.delete(key);
    }
  }
};

const countStoredWatchProgress = (): number => {
  let count = 0;
  for (const key of cacheStorage.getKeys()) {
    if (key && !isDeviceLocalKey(key) && parseWatchProgress(cacheStorage.getString(key)) !== null) {
      count += 1;
    }
  }
  return count;
};

const toWatchHistoryItem = (item: BackupHistoryItem): WatchHistoryItem => {
  const convertedId =
    item.episode.sourceLink || item.episode.id || item.episode.link || item.id;
  return {
    id: convertedId,
    title: item.title,
    link: item.infoUrl,
    provider: item.providerValue,
    timestamp: item.updatedAt,
    lastPlayed: item.updatedAt,
    progress: item.position,
    currentTime: item.position,
    duration: item.duration,
    type: item.type,
    isSeries: item.type === 'series',
    episode: {
      ...item.episode,
      id: item.episode.id || item.episode.link,
    },
    ...(item.episodeTitle !== undefined ? {episodeTitle: item.episodeTitle} : {}),
    ...(item.seasonTitle !== undefined ? {seasonTitle: item.seasonTitle} : {}),
    ...(item.poster !== undefined ? {poster: item.poster} : {}),
    ...(item.background !== undefined ? {background: item.background} : {}),
  };
};

export const restoreHistoryBackup = (
  history?: BackupHistoryItem[],
  mode: BackupRestoreMode = 'merge',
  syncProgress = true,
): void => {
  if (history === undefined) return;
  validateHistoryBackup(history);
  const merged = mode === 'merge' ? watchHistoryStorage.getWatchHistory() : [];
  for (const item of history) {
    const converted = toWatchHistoryItem(item);
    const existing = findProviderHistory(merged, converted) ??
      merged.find(entry => !entry.episode && entry.id === item.id && entry.link === item.infoUrl &&
        (!entry.provider || entry.provider === item.providerValue));
    const existingTime = existing ? existing.timestamp ?? existing.lastPlayed ?? 0 : -1;
    if (!existing) merged.push(converted);
    else if (item.updatedAt > existingTime) merged[merged.indexOf(existing)] = converted;
    if (syncProgress && item.duration > 0) {
      const progress: WatchProgress = {position: item.position, duration: item.duration};
      const keys = [item.episode.id, item.episode.sourceLink, item.episode.link].filter(
        (key): key is string => Boolean(key),
      );
      for (const key of keys) {
        mergeCacheProgress(key, progress);
      }
    }
  }
  const nextHistory = merged
    .sort((a, b) => (b.timestamp ?? b.lastPlayed ?? 0) - (a.timestamp ?? a.lastPlayed ?? 0))
    .slice(0, 100);
  mainStorage.setArray(WatchHistoryKeys.WATCH_HISTORY, nextHistory);
  useWatchHistoryStore.setState({
    history: nextHistory.map(item => ({
      ...item,
      lastPlayed: item.timestamp,
      currentTime: item.progress || 0,
    })),
  });
};

export const restoreProgressBackup = (
  progress?: Record<string, WatchProgress>,
  mode: BackupRestoreMode = 'merge',
): void => {
  if (progress === undefined) return;
  validateProgressBackup(progress);
  if (mode === 'replace') {
    clearStoredWatchProgress();
    for (const [key, imported] of Object.entries(progress)) {
      if (isDeviceLocalKey(key)) continue;
      cacheStorage.setString(
        key,
        JSON.stringify({position: imported.position, duration: imported.duration}),
      );
    }
    return;
  }
  for (const [key, imported] of Object.entries(progress)) {
    mergeCacheProgress(key, imported);
  }
};

export function createBackup(): VegaBackup & {settings: Record<string, SettingValue>};
export function createBackup(selection: Partial<BackupSelection>): VegaBackup;
export function createBackup(selection: Partial<BackupSelection> = ALL_BACKUP_SECTIONS): VegaBackup {
  if (
    !selection.settings &&
    !selection.library &&
    !selection.providers &&
    !selection.history &&
    !selection.progress &&
    !selection.feed &&
    !selection.externalLists
  ) {
    throw new Error('Select at least one section to back up');
  }
  const settings: Record<string, SettingValue> = {};
  if (selection.settings) {
    for (const [key, type] of Object.entries(BACKUP_SETTINGS)) {
      // Only saved values are included so defaults stay defaults after restore.
      if (!mainStorage.contains(key)) {
        continue;
      }
      const value = readSetting(key, type);
      if (value !== undefined) {
        settings[key] = value;
      }
    }
    if (typeof settings[SettingsKeys.INFO_PAGE_DYNAMIC_THEME] === 'boolean') {
      settings.dynamicInfoAccent = settings[SettingsKeys.INFO_PAGE_DYNAMIC_THEME];
    }
  }

  const selected = selection.providers ? useContentStore.getState().provider : undefined;

  return {
    ...(selection.library ? {library: createLibraryBackup()} : {}),
    app: 'vega',
    version: BACKUP_VERSION,
    createdAt: new Date().toISOString(),
    ...(selection.settings ? {settings} : {}),
    ...(selection.providers
      ? {
          providers: {
            installed:
              mainStorage.getArray<ProviderExtension>(
                ExtensionKeys.INSTALLED_PROVIDERS,
              ) || [],
            sources:
              mainStorage.getArray<ProviderSource>(ExtensionKeys.PROVIDER_SOURCES) ||
              [],
            modules:
              mainStorage.getArray<ProviderModule>(ExtensionKeys.PROVIDER_MODULES) ||
              [],
            disabled: mainStorage.getArray<string>(ProvidersKeys.DISABLED_PROVIDERS),
            selected: selected?.value ? selected : undefined,
          },
        }
      : {}),
    ...(selection.history ? {history: createHistoryBackup()} : {}),
    ...(selection.progress ? {progress: createProgressBackup()} : {}),
    ...(selection.feed ? {feed: createFeedBackup()} : {}),
    ...(selection.externalLists ? {externalLists: createExternalListsBackup()} : {}),
  };
}

export const parseBackup = (text: string): VegaBackup => {
  let data: VegaBackup;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('This file is not a Vega backup');
  }
  if (data?.app !== 'vega' || typeof data.version !== 'number') {
    throw new Error('This file is not a Vega backup');
  }
  if (data.version > BACKUP_VERSION) {
    throw new Error('This backup was made by a newer version of Vega');
  }
  const {settings, providers, library, history, progress, feed, externalLists} = data;
  const settingsValid =
    settings !== undefined &&
    settings !== null &&
    typeof settings === 'object' &&
    !Array.isArray(settings);
  validateProvidersBackup(providers);
  if (
    (settings !== undefined && !settingsValid) ||
    (data.version < 2 && (!settingsValid || providers === undefined)) ||
    (settings === undefined &&
      providers === undefined &&
      library === undefined &&
      history === undefined &&
      progress === undefined &&
      feed === undefined &&
      externalLists === undefined &&
      data.followedShows === undefined)
  ) {
    throw new Error('This backup file is incomplete');
  }
  if (data.durableLibrary !== undefined) {
    const tables = backupTables(data);
    const rows = data.durableLibrary;
    if (!tables.length || !rows || typeof rows !== 'object' ||
        Object.keys(rows).length !== tables.length ||
        tables.some(table => !Array.isArray(rows[table]))) {
      throw new Error('Invalid durable library backup');
    }
  }
  validateLibraryBackup(data.library);
  validateHistoryBackup(data.history);
  validateProgressBackup(data.progress);
  validateFeedBackup(data.feed);
  validateExternalListsBackup(data.externalLists);
  return data;
};

const EMPTY_PROVIDER: ProviderExtension = {
  value: '',
  display_name: '',
  type: 'global',
  installed: false,
  disabled: false,
  version: '0.0.1',
  icon: '',
  source: {author: '', url: ''},
};

const restoreProvidersBackup = (
  providersData?: VegaBackup['providers'],
  mode: BackupRestoreMode = 'replace',
): void => {
  if (providersData === undefined) return;
  const {installed, sources, modules, disabled, selected} = providersData;
  const providerKey = (item: ProviderExtension) => JSON.stringify([item.source.author, item.value]);
  const selectedFrom = (providers: ProviderExtension[]) => isProvider(selected)
    ? providers.find(item => providerKey(item) === providerKey(selected))
    : undefined;

  if (mode === 'replace') {
    mainStorage.setArray(ExtensionKeys.INSTALLED_PROVIDERS, installed);
    mainStorage.setArray(ExtensionKeys.PROVIDER_SOURCES, sources);
    mainStorage.setArray(ExtensionKeys.PROVIDER_MODULES, modules);
    mainStorage.setArray(ProvidersKeys.DISABLED_PROVIDERS, disabled ?? []);
    // The content store sorts its input in place. Keep the backup unchanged.
    useContentStore.getState().setInstalledProviders([...installed]);
    useContentStore.getState().setProvider(selectedFrom(installed) ?? installed[0] ?? EMPTY_PROVIDER);
    return;
  }

  // Merge adds missing entries. Existing provider code, source URLs and
  // enabled states belong to this installation, even for a newer backup.
  const localProviders = mainStorage.getArray<ProviderExtension>(ExtensionKeys.INSTALLED_PROVIDERS) || [];
  const localValues = new Set(localProviders.map(item => item.value));
  const merged = [...localProviders];
  const providerKeys = new Set(localProviders.filter(isProvider).map(providerKey));
  for (const item of installed) {
    const key = providerKey(item);
    if (providerKeys.has(key)) continue;
    providerKeys.add(key);
    merged.push(item);
  }

  const mergedSources = mainStorage.getArray<ProviderSource>(ExtensionKeys.PROVIDER_SOURCES) || [];
  const authors = new Set(mergedSources.map(source => source.author.trim()));
  let hasDefault = mergedSources.some(source => source.isDefault);
  for (const item of sources) {
    const author = item.author.trim();
    if (!author || authors.has(author)) continue;
    authors.add(author);
    const isDefault = Boolean(item.isDefault && !hasDefault);
    if (isDefault) hasDefault = true;
    mergedSources.push({...item, author, isDefault});
  }

  const mergedModules = mainStorage.getArray<ProviderModule>(ExtensionKeys.PROVIDER_MODULES) || [];
  const moduleKey = (item: ProviderModule) => JSON.stringify([item.sourceAuthor || '', item.value]);
  const moduleKeys = new Set(mergedModules.map(moduleKey));
  for (const item of modules) {
    const key = moduleKey(item);
    if (moduleKeys.has(key)) continue;
    moduleKeys.add(key);
    mergedModules.push(item);
  }

  mainStorage.setArray(ExtensionKeys.INSTALLED_PROVIDERS, merged);
  mainStorage.setArray(ExtensionKeys.PROVIDER_SOURCES, mergedSources);
  mainStorage.setArray(ExtensionKeys.PROVIDER_MODULES, mergedModules);
  if (disabled) {
    const mergedDisabled = new Set(mainStorage.getArray<string>(ProvidersKeys.DISABLED_PROVIDERS) || []);
    for (const value of disabled) {
      if (!localValues.has(value)) mergedDisabled.add(value);
    }
    mainStorage.setArray(ProvidersKeys.DISABLED_PROVIDERS, [...mergedDisabled]);
  }
  useContentStore.getState().setInstalledProviders(merged);
  if (!useContentStore.getState().provider?.value) {
    const active = selectedFrom(merged);
    if (active) useContentStore.getState().setProvider(active);
  }
};

export const inspectBackupImport = (backup: VegaBackup): BackupImportInspection => {
  const sections: BackupImportSectionInfo[] = [];

  if (backup.library !== undefined) {
    sections.push({
      key: 'library',
      title: 'Library',
      description: 'Saved watchlist titles, categories and assignments',
      hasExisting: hasExistingLibraryData(),
      existingCount: getExistingLibraryItemCount(),
      backupCount: backup.library.items.length,
    });
  }

  if (backup.history !== undefined) {
    const existingCount = watchHistoryStorage.getWatchHistory().length;
    sections.push({
      key: 'history',
      title: 'Continue watching & history',
      description: 'Continue watching titles and resume positions',
      hasExisting: existingCount > 0,
      existingCount,
      backupCount: backup.history.length,
    });
  }

  if (backup.progress !== undefined) {
    const existingCount = countStoredWatchProgress();
    sections.push({
      key: 'progress',
      title: 'Watch progress',
      description: 'Watched and partly watched episodes',
      hasExisting: existingCount > 0,
      existingCount,
      backupCount: Object.keys(backup.progress).filter(key => !isDeviceLocalKey(key)).length,
    });
  }

  if (backup.providers !== undefined) {
    const existingProviders =
      mainStorage.getArray<ProviderExtension>(ExtensionKeys.INSTALLED_PROVIDERS) || [];
    const existingSources =
      mainStorage.getArray<ProviderSource>(ExtensionKeys.PROVIDER_SOURCES) || [];
    const existingLabel =
      existingProviders.length === 0 && existingSources.length > 0
        ? `${existingSources.length} ${existingSources.length === 1 ? 'source' : 'sources'} existing`
        : undefined;
    const backupLabel = existingLabel
      ? `${backup.providers.installed.length} providers in backup`
      : undefined;
    sections.push({
      key: 'providers',
      title: 'Providers',
      description: 'Installed providers and sources',
      hasExisting: existingProviders.length > 0 || existingSources.length > 0,
      existingCount: existingProviders.length,
      backupCount: backup.providers.installed.length,
      ...(existingLabel ? {existingLabel} : {}),
      ...(backupLabel ? {backupLabel} : {}),
    });
  }

  if (backup.feed !== undefined) {
    sections.push({
      key: 'feed',
      title: 'Feed',
      description: 'Feed catalogs, ordering, filters and display settings',
      hasExisting: hasExistingFeedCustomization(),
      existingCount: getExistingFeedCatalogCount(),
      backupCount: backup.feed.catalogs.length,
    });
  }

  if (backup.externalLists !== undefined) {
    const backupLinks = Object.keys(backup.externalLists.attachments ?? {}).length;
    sections.push({
      key: 'externalLists',
      title: 'External lists & links',
      description: 'Imported list URLs and provider links (no accounts or caches)',
      hasExisting: hasExistingExternalListsData(),
      existingCount: getExistingExternalListsCount(),
      backupCount: backup.externalLists.importedLists.length,
      ...(backup.externalLists.importedLists.length === 0 && backupLinks > 0
        ? {backupLabel: `${backupLinks} ${backupLinks === 1 ? 'link' : 'links'} in backup`}
        : {}),
    });
  }

  const unsupportedSections: BackupUnsupportedSection[] = [];
  if (backup.followedShows !== undefined) {
    unsupportedSections.push({
      key: 'followedShows',
      title: 'Followed shows',
      reason: 'Not supported on Vega Desktop — will be skipped',
    });
  }
  for (const key of Object.keys(backup)) {
    if (!KNOWN_BACKUP_KEYS.has(key)) {
      unsupportedSections.push({
        key,
        title: key,
        reason: 'Unsupported backup section — will be skipped',
      });
    }
  }

  return {
    hasSettings: backup.settings !== undefined,
    sections,
    unsupportedSections,
    hasAnyConflict: sections.some(section => section.hasExisting),
  };
};

export const restoreBackup = (
  backup: VegaBackup,
  options?: {modes?: BackupImportModes},
): void => {
  validateProvidersBackup(backup.providers);
  validateLibraryBackup(backup.library);
  validateHistoryBackup(backup.history);
  validateProgressBackup(backup.progress);
  validateFeedBackup(backup.feed);
  validateExternalListsBackup(backup.externalLists);

  const libraryMode = options?.modes?.library ?? 'replace';
  const providersMode = options?.modes?.providers ?? 'replace';
  const historyMode = options?.modes?.history ?? 'merge';
  const progressMode = options?.modes?.progress ?? 'merge';
  const feedMode = options?.modes?.feed ?? 'replace';
  const externalListsMode = options?.modes?.externalLists ?? 'merge';

  restoreLibraryBackup(backup.library, libraryMode);
  const syncHistoryProgress =
    backup.progress === undefined || progressMode !== 'replace';
  restoreHistoryBackup(backup.history, historyMode, syncHistoryProgress);
  restoreProgressBackup(backup.progress, progressMode);
  const listIds = restoreExternalListsBackup(backup.externalLists, externalListsMode);
  restoreFeedBackup(backup.feed, feedMode, listIds);

  if (backup.settings !== undefined) {
    const settings = backup.settings || {};
    for (const [key, type] of Object.entries(BACKUP_SETTINGS)) {
      const value = settings[key];
      if (isValidSetting(value, type)) {
        writeSetting(key, type, value);
      }
    }
    if (
      !isValidSetting(settings[SettingsKeys.INFO_PAGE_DYNAMIC_THEME], 'bool') &&
      typeof settings.dynamicInfoAccent === 'boolean'
    ) {
      writeSetting(SettingsKeys.INFO_PAGE_DYNAMIC_THEME, 'bool', settings.dynamicInfoAccent);
    }

    // The theme store keeps its own persisted copy, so update it too. Do this
    // before selecting the provider so it cannot overwrite it (see #526).
    useThemeStore.setState({
      primary: settingsStorage.getPrimaryColor(),
      isCustom: settingsStorage.isCustomTheme(),
    });
  }

  restoreProvidersBackup(backup.providers, providersMode);
};

export const describeBackupSections = (backup: VegaBackup): string =>
  [
    backup.settings !== undefined && 'settings',
    backup.library !== undefined && 'library',
    backup.providers !== undefined && 'providers',
    backup.history !== undefined && 'watch history',
    backup.progress !== undefined && 'watch progress',
    backup.feed !== undefined && 'feed',
    backup.externalLists !== undefined && 'external lists',
  ]
    .filter(Boolean)
    .join(', ');

export function backupTables(backup: VegaBackup): string[] {
  return [
    ...(backup.library !== undefined ? ['watchlist', 'collections', 'memberships'] : []),
    ...(backup.history !== undefined ? ['history'] : []),
    ...(backup.progress !== undefined ? ['progress'] : []),
    ...(backup.feed !== undefined ? ['feed_catalogs', 'feed_settings'] : []),
    ...(backup.providers !== undefined ? ['provider_states'] : []),
    ...(backup.library !== undefined && backup.history !== undefined && backup.progress !== undefined
      ? ['titles', 'title_aliases', 'episodes', 'assets', 'deletions', 'clear_markers']
      : []),
  ];
}

export function resolveBackupReplaceTables(
  backup: VegaBackup,
  modes?: Partial<BackupImportModes>,
): string[] {
  const libraryMode = modes?.library ?? 'replace';
  const historyMode = modes?.history ?? 'merge';
  const progressMode = modes?.progress ?? 'merge';
  const feedMode = modes?.feed ?? 'replace';
  const providersMode = modes?.providers ?? 'replace';
  const coreReplace =
    backup.library !== undefined &&
    backup.history !== undefined &&
    backup.progress !== undefined &&
    libraryMode === 'replace' &&
    historyMode === 'replace' &&
    progressMode === 'replace';
  const candidates = [
    ...(backup.library !== undefined && libraryMode === 'replace' ? ['watchlist', 'collections', 'memberships'] : []),
    ...(backup.history !== undefined && historyMode === 'replace' ? ['history'] : []),
    ...(backup.progress !== undefined && progressMode === 'replace' ? ['progress'] : []),
    ...(backup.feed !== undefined && feedMode === 'replace' ? ['feed_catalogs', 'feed_settings'] : []),
    ...(backup.providers !== undefined && providersMode === 'replace' ? ['provider_states'] : []),
    ...(coreReplace ? ['titles', 'title_aliases', 'episodes', 'assets', 'deletions', 'clear_markers'] : []),
  ];
  if (!backup.durableLibrary) return candidates;
  return candidates.filter(table =>
    Object.prototype.hasOwnProperty.call(backup.durableLibrary, table) &&
    Array.isArray(backup.durableLibrary![table]),
  );
}

async function createPortableBackup(selection: Partial<BackupSelection>): Promise<VegaBackup> {
  const backup = createBackup(selection);
  const tables = backupTables(backup);
  if (tables.length) {
    const {exportSyncV2Backup} = await import('./sync/syncService');
    backup.durableLibrary = await exportSyncV2Backup(tables);
  }
  return backup;
}

export const exportBackup = async (
  selection: BackupSelection = ALL_BACKUP_SECTIONS,
): Promise<boolean> => {
  const {save} = await import('@tauri-apps/plugin-dialog');
  const {writeTextFile} = await import('@tauri-apps/plugin-fs');
  const path = await save({
    defaultPath: `vega-backup-${new Date().toISOString().slice(0, 10)}.json`,
    filters: [{name: 'Vega backup', extensions: ['json']}],
  });
  if (!path) return false;
  await writeTextFile(path, JSON.stringify(await createPortableBackup(selection), null, 2));
  return true;
};

export const pickBackup = async (): Promise<VegaBackup | undefined> => {
  const {open} = await import('@tauri-apps/plugin-dialog');
  const {readTextFile} = await import('@tauri-apps/plugin-fs');
  const path = await open({
    multiple: false,
    filters: [{name: 'Vega backup', extensions: ['json']}],
  });
  if (!path) return undefined;
  return parseBackup(await readTextFile(path));
};
