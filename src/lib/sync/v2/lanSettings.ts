import { mainStorage } from '../../storage/StorageService';

export type SyncCategory = 'history' | 'watchlist' | 'assets' | 'feed' | 'providers';

export interface SyncCategoryMeta {
  id: SyncCategory;
  label: string;
  description: string;
  defaultEnabled: boolean;
}

export const SYNC_CATEGORY_META: readonly SyncCategoryMeta[] = [
  {
    id: 'history',
    label: 'Continue Watching & Watch History',
    description: 'Sync watched episodes, playback positions, and clear markers.',
    defaultEnabled: true,
  },
  {
    id: 'watchlist',
    label: 'Library',
    description: 'Sync watchlist items, custom collections, and collection memberships.',
    defaultEnabled: true,
  },
  {
    id: 'feed',
    label: 'Feed',
    description: 'Sync custom feed rows, display order, visibility, hero, and search toggles.',
    defaultEnabled: true,
  },
  {
    id: 'assets',
    label: 'Downloaded Media & Transfers',
    description: 'Sync download metadata and allow resumable encrypted LAN video/subtitle transfers.',
    defaultEnabled: true,
  },
  {
    id: 'providers',
    label: 'Providers (opt-in)',
    description:
      'Share author, provider ID and installation status for reference only. Sync never adds sources or installs or removes providers.',
    defaultEnabled: false,
  },
];

export type SyncWriterMode = 'legacy_folder' | 'builtin_lan';
export type RelayPolicy = 'off' | 'library_only';

export interface DesktopInternetSyncSettings {
  enabled: boolean;
  signalingUrl: string;
  stunUrls: string[];
  relayPolicy: RelayPolicy;
}

export const DEFAULT_DESKTOP_INTERNET_SETTINGS: DesktopInternetSyncSettings = {
  enabled: false,
  signalingUrl: '',
  stunUrls: [],
  relayPolicy: 'library_only',
};

export interface DesktopLanSyncSettings {
  autoStart: boolean;
  displayName: string;
  port: number;
  syncWriterMode: SyncWriterMode;
  categories: Record<SyncCategory, boolean>;
  internet?: DesktopInternetSyncSettings;
}

const DESKTOP_LAN_SETTINGS_KEY = 'vega-sync-v2-desktop-settings';
export const DEFAULT_DESKTOP_LAN_PORT = 47832;

export const DEFAULT_DESKTOP_LAN_SYNC_SETTINGS: DesktopLanSyncSettings = {
  autoStart: false,
  displayName: '',
  port: DEFAULT_DESKTOP_LAN_PORT,
  syncWriterMode: 'legacy_folder',
  categories: {
    history: true,
    watchlist: true,
    assets: true,
    feed: true,
    providers: false,
  },
  internet: { ...DEFAULT_DESKTOP_INTERNET_SETTINGS },
};

export function resolveDesktopInternetSettings(
  settings?: Partial<DesktopInternetSyncSettings> | null,
): DesktopInternetSyncSettings {
  return {
    enabled: settings?.enabled === true,
    signalingUrl: typeof settings?.signalingUrl === 'string' ? settings.signalingUrl.trim() : '',
    stunUrls: Array.isArray(settings?.stunUrls)
      ? settings.stunUrls
          .filter((u): u is string => typeof u === 'string')
          .map(u => u.trim())
          .filter(u => /^stuns?:/i.test(u))
      : [],
    relayPolicy: settings?.relayPolicy === 'off' ? 'off' : 'library_only',
  };
}

export function readDesktopLanSyncSettings(): DesktopLanSyncSettings {
  const raw = mainStorage.getString(DESKTOP_LAN_SETTINGS_KEY);
  if (!raw) {
    return {
      autoStart: DEFAULT_DESKTOP_LAN_SYNC_SETTINGS.autoStart,
      displayName: DEFAULT_DESKTOP_LAN_SYNC_SETTINGS.displayName,
      port: DEFAULT_DESKTOP_LAN_SYNC_SETTINGS.port,
      syncWriterMode: DEFAULT_DESKTOP_LAN_SYNC_SETTINGS.syncWriterMode,
      categories: { ...DEFAULT_DESKTOP_LAN_SYNC_SETTINGS.categories },
      internet: { ...DEFAULT_DESKTOP_INTERNET_SETTINGS },
    };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<DesktopLanSyncSettings>;
    const port =
      typeof parsed.port === 'number' && Number.isInteger(parsed.port) && parsed.port >= 1024 && parsed.port <= 65535
        ? parsed.port
        : DEFAULT_DESKTOP_LAN_PORT;
    const syncWriterMode: SyncWriterMode =
      parsed.syncWriterMode === 'builtin_lan'
        ? 'builtin_lan'
        : parsed.syncWriterMode === 'legacy_folder'
          ? 'legacy_folder'
          : parsed.autoStart === true
            ? 'builtin_lan'
            : 'legacy_folder';
    return {
      autoStart: parsed.autoStart === true,
      displayName: typeof parsed.displayName === 'string' ? parsed.displayName : '',
      port,
      syncWriterMode,
      categories: {
        history: parsed.categories?.history !== false,
        watchlist: parsed.categories?.watchlist !== false,
        assets: parsed.categories?.assets !== false,
        feed: parsed.categories?.feed !== false,
        providers: parsed.categories?.providers === true,
      },
      internet: resolveDesktopInternetSettings(parsed.internet),
    };
  } catch {
    return {
      autoStart: DEFAULT_DESKTOP_LAN_SYNC_SETTINGS.autoStart,
      displayName: DEFAULT_DESKTOP_LAN_SYNC_SETTINGS.displayName,
      port: DEFAULT_DESKTOP_LAN_SYNC_SETTINGS.port,
      syncWriterMode: DEFAULT_DESKTOP_LAN_SYNC_SETTINGS.syncWriterMode,
      categories: { ...DEFAULT_DESKTOP_LAN_SYNC_SETTINGS.categories },
      internet: { ...DEFAULT_DESKTOP_INTERNET_SETTINGS },
    };
  }
}

export function writeDesktopLanSyncSettings(next: DesktopLanSyncSettings): void {
  mainStorage.setString(DESKTOP_LAN_SETTINGS_KEY, JSON.stringify(next));
}

export function getEnabledDesktopCategories(settings: DesktopLanSyncSettings): SyncCategory[] {
  const out: SyncCategory[] = [];
  if (settings.categories.history) out.push('history');
  if (settings.categories.watchlist) out.push('watchlist');
  if (settings.categories.feed) out.push('feed');
  if (settings.categories.assets) out.push('assets');
  if (settings.categories.providers) out.push('providers');
  return out;
}
