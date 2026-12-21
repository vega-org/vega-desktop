import { mainStorage } from "../storage/StorageService";
import useFeedStore from "../zustand/feedStore";
import {
  DEFAULT_FEED_SETTINGS,
  FEED_CONFIG_KEY,
  FEED_CONFIG_VERSION,
  type FeedCatalog,
  type FeedConfig,
  type FeedDisplaySettings,
  type FeedService,
} from "./feedTypes";

export interface FeedBackup {
  catalogs: FeedCatalog[];
  defaultsSeeded?: boolean;
  settings?: FeedDisplaySettings;
  showHero?: boolean;
  showSearch?: boolean;
}

const VALID_SERVICES = new Set<FeedService>([
  "tmdb",
  "trakt",
  "anilist",
  "myanimelist",
  "library",
  "provider",
]);

const isFiniteNonNegative = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const hasText = (value: unknown) => typeof value === "string" && Boolean(value.trim());
const validOptions = (options: unknown) => options === undefined ||
  (Array.isArray(options) && options.every(option => hasText(option?.label) && typeof option?.value === "string"));

function validSource({ source, service }: FeedCatalog): boolean {
  // Personal catalogs use service to select their account and cache scope.
  const prefix = source.kind.split("-")[0];
  if (source.kind !== "library-imported" && service !== (prefix === "mal" ? "myanimelist" : prefix)) return false;
  switch (source.kind) {
    case "tmdb-preset":
    case "trakt-preset":
    case "anilist-preset":
    case "mal-preset":
      return hasText(source.preset);
    case "tmdb-list":
      return hasText(source.listId);
    case "trakt-personal":
    case "anilist-personal":
    case "mal-personal":
      return hasText(source.tabId);
    case "anilist-sequels":
      return true;
    case "anilist-public-list":
    case "mal-public-list":
      return hasText(source.username);
    case "trakt-public-list": {
      const target = source.target;
      if (target?.type === "trakt-list-id") return hasText(target.listId);
      return hasText(target?.username) && (target.type === "trakt-user" ||
        (target.type === "trakt-user-list" && hasText(target.listSlug)));
    }
    case "library-local":
      return hasText(source.collectionId);
    case "library-imported":
      return hasText(source.importedListId);
    case "provider-catalog":
      return hasText(source.providerValue) && hasText(source.providerName) &&
        typeof source.filter === "string" &&
        (source.categoryType === "catalog" || source.categoryType === "genre") &&
        [source.filterConfig?.genre, source.filterConfig?.language, source.filterConfig?.sortBy].every(validOptions) &&
        (source.customFilters === undefined || (Array.isArray(source.customFilters) &&
          source.customFilters.every(field => hasText(field?.key) && hasText(field.label) &&
            (field.type === "toggle" || field.type === "select") && validOptions(field.options))));
    default:
      return false;
  }
}

export function isValidFeedCatalog(value: unknown): value is FeedCatalog {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const catalog = value as FeedCatalog;
  return (
    typeof catalog.id === "string" &&
    catalog.id.length > 0 &&
    typeof catalog.name === "string" &&
    catalog.name.trim().length > 0 &&
    typeof catalog.service === "string" &&
    VALID_SERVICES.has(catalog.service) &&
    Boolean(
      catalog.source &&
        typeof catalog.source === "object" &&
        !Array.isArray(catalog.source) &&
        typeof catalog.source.kind === "string" &&
        validSource(catalog),
    ) &&
    isFiniteNonNegative(catalog.createdAt) &&
    isFiniteNonNegative(catalog.updatedAt) &&
    (catalog.hidden === undefined || typeof catalog.hidden === "boolean") &&
    (catalog.filters === undefined ||
      (catalog.filters !== null &&
        typeof catalog.filters === "object" &&
        !Array.isArray(catalog.filters) &&
        [catalog.filters.genre, catalog.filters.language, catalog.filters.sortBy].every(
          field => field === undefined || typeof field === "string")))
  );
}

function readStoredConfig(): FeedConfig | undefined {
  const stored = mainStorage.getObject<Partial<FeedConfig>>(FEED_CONFIG_KEY);
  if (!stored || typeof stored !== "object" || !Array.isArray(stored.catalogs)) {
    return undefined;
  }
  return {
    version: FEED_CONFIG_VERSION,
    catalogs: stored.catalogs.filter(isValidFeedCatalog),
    showHero: stored.showHero === true,
    showSearch: stored.showSearch === true,
  };
}

export function getExistingFeedCatalogCount(): number {
  return readStoredConfig()?.catalogs.length ?? 0;
}

export function hasExistingFeedCustomization(): boolean {
  const config = readStoredConfig();
  return Boolean(config && config.catalogs.length > 0);
}

export function createFeedBackup(): FeedBackup {
  const config = readStoredConfig();
  const catalogs = config?.catalogs ?? [];
  return {
    catalogs: catalogs.map(item => ({
      ...item,
      ...(item.filters ? { filters: { ...item.filters } } : {}),
    })),
    defaultsSeeded: Boolean(config),
    settings: {
      showHero: config?.showHero === true,
      showSearch: config?.showSearch === true,
    },
  };
}

export function validateFeedBackup(value: unknown): void {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("This backup contains invalid feed catalogs");
  }
  const backup = value as FeedBackup;
  if (
    !Array.isArray(backup.catalogs) ||
    !backup.catalogs.every(isValidFeedCatalog) ||
    new Set(backup.catalogs.map(item => item.id)).size !== backup.catalogs.length
  ) {
    throw new Error("This backup contains invalid feed catalogs");
  }
  if (
    backup.defaultsSeeded !== undefined &&
    typeof backup.defaultsSeeded !== "boolean"
  ) {
    throw new Error("This backup contains invalid feed catalogs");
  }
  if (backup.settings !== undefined) {
    if (
      !backup.settings ||
      typeof backup.settings !== "object" ||
      Array.isArray(backup.settings) ||
      (backup.settings.showHero !== undefined &&
        typeof backup.settings.showHero !== "boolean") ||
      (backup.settings.showSearch !== undefined &&
        typeof backup.settings.showSearch !== "boolean")
    ) {
      throw new Error("This backup contains invalid feed catalogs");
    }
  }
  if (backup.showHero !== undefined && typeof backup.showHero !== "boolean") {
    throw new Error("This backup contains invalid feed catalogs");
  }
  if (backup.showSearch !== undefined && typeof backup.showSearch !== "boolean") {
    throw new Error("This backup contains invalid feed catalogs");
  }
}

export function restoreFeedBackup(
  backup?: FeedBackup,
  mode: "merge" | "replace" = "replace",
  listIds?: ReadonlyMap<string, string>,
): void {
  if (backup === undefined) return;
  validateFeedBackup(backup);

  const incomingSettings: FeedDisplaySettings | undefined = backup.settings
    ? {
        showHero: backup.settings.showHero === true,
        showSearch: backup.settings.showSearch === true,
      }
    : backup.showHero !== undefined || backup.showSearch !== undefined
      ? {
          showHero: backup.showHero === true,
          showSearch: backup.showSearch === true,
        }
      : undefined;

  const clonedCatalogs = backup.catalogs.map(item => ({
    ...item,
    source: item.source.kind === "library-imported"
      ? { ...item.source, importedListId: listIds?.get(item.source.importedListId) ?? item.source.importedListId }
      : item.source,
    ...(item.filters ? { filters: { ...item.filters } } : {}),
  }));

  if (mode === "replace") {
    const nextConfig: FeedConfig = {
      version: FEED_CONFIG_VERSION,
      catalogs: clonedCatalogs,
      showHero: incomingSettings?.showHero ?? DEFAULT_FEED_SETTINGS.showHero,
      showSearch: incomingSettings?.showSearch ?? DEFAULT_FEED_SETTINGS.showSearch,
    };
    mainStorage.setObject(FEED_CONFIG_KEY, nextConfig);
    useFeedStore.getState().reloadFromStorage();
    return;
  }

  const existing = readStoredConfig();
  const localCatalogs = existing?.catalogs ?? [];
  const existingIds = new Set(localCatalogs.map(item => item.id));
  const merged = [
    ...localCatalogs,
    ...clonedCatalogs.filter(item => !existingIds.has(item.id)),
  ];
  const nextConfig: FeedConfig = {
    version: FEED_CONFIG_VERSION,
    catalogs: merged,
    showHero: existing ? existing.showHero : (incomingSettings?.showHero ?? DEFAULT_FEED_SETTINGS.showHero),
    showSearch: existing ? existing.showSearch : (incomingSettings?.showSearch ?? DEFAULT_FEED_SETTINGS.showSearch),
  };
  mainStorage.setObject(FEED_CONFIG_KEY, nextConfig);
  useFeedStore.getState().reloadFromStorage();
}
