import { create } from "zustand";
import { clearFeedCacheForCatalog } from "../feed/feedCache";
import {
  DEFAULT_FEED_CATALOG_IDS,
  createDefaultFeedCatalogs,
  createDefaultFeedConfig,
} from "../feed/feedDefaults";
import {
  DEFAULT_FEED_SETTINGS,
  FEED_CONFIG_KEY,
  FEED_CONFIG_VERSION,
  normalizeFeedFilters,
  unwrapFeedCatalogSource,
  type FeedCatalog,
  type FeedCatalogDraft,
  type FeedConfig,
} from "../feed/feedTypes";
import { mainStorage } from "../storage/StorageService";

export { DEFAULT_FEED_SETTINGS, FEED_CONFIG_KEY, FEED_CONFIG_VERSION };

const DEFAULT_ID_SET = new Set<string>(DEFAULT_FEED_CATALOG_IDS);

function isValidFeedCatalog(value: unknown): value is FeedCatalog {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const catalog = value as Partial<FeedCatalog>;
  return (
    typeof catalog.id === "string" &&
    catalog.id.length > 0 &&
    typeof catalog.name === "string" &&
    catalog.name.trim().length > 0 &&
    typeof catalog.service === "string" &&
    Boolean(
      catalog.source &&
        typeof catalog.source === "object" &&
        typeof catalog.source.kind === "string",
    )
  );
}

function readInitialConfig(): FeedConfig {
  const stored = mainStorage.getObject<Partial<FeedConfig>>(FEED_CONFIG_KEY);
  if (
    stored &&
    typeof stored === "object" &&
    stored.version === FEED_CONFIG_VERSION &&
    Array.isArray(stored.catalogs)
  ) {
    const catalogs = stored.catalogs
      .filter(isValidFeedCatalog)
      .map((catalog) => {
        const unwrapped = unwrapFeedCatalogSource(catalog.source);
        return unwrapped && unwrapped !== catalog.source
          ? { ...catalog, source: unwrapped }
          : catalog;
      });
    return {
      version: FEED_CONFIG_VERSION,
      catalogs,
      showHero: stored.showHero === true,
      showSearch: stored.showSearch === true,
    };
  }
  const initial = createDefaultFeedConfig();
  mainStorage.setObject(FEED_CONFIG_KEY, initial);
  return initial;
}

function persistConfig(config: FeedConfig): void {
  mainStorage.setObject(FEED_CONFIG_KEY, config);
}

function createCatalogId(prefix = "cat"): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

function copyName(name: string, existingNames: Set<string>): string {
  const base = `${name.trim()} Copy`;
  if (!existingNames.has(base.toLowerCase())) return base;
  let index = 2;
  while (existingNames.has(`${base} ${index}`.toLowerCase())) {
    index += 1;
  }
  return `${base} ${index}`;
}

export interface FeedStore {
  catalogs: FeedCatalog[];
  showHero: boolean;
  showSearch: boolean;
  setShowHero: (value: boolean) => void;
  setShowSearch: (value: boolean) => void;
  addCatalog: (draft: FeedCatalogDraft) => FeedCatalog;
  updateCatalog: (
    id: string,
    patch: Partial<Pick<FeedCatalog, "name" | "source" | "filters" | "hidden">>,
  ) => void;
  renameCatalog: (id: string, name: string) => void;
  duplicateCatalog: (id: string) => FeedCatalog | undefined;
  toggleCatalogHidden: (id: string) => void;
  removeCatalog: (id: string) => void;
  reorderCatalogs: (orderedIds: string[]) => void;
  moveCatalog: (fromIndex: number, toIndex: number) => void;
  restoreDefaults: () => void;
  reloadFromStorage: () => void;
}

const initialConfig = readInitialConfig();

function snapshot(state: Pick<FeedStore, "catalogs" | "showHero" | "showSearch">): FeedConfig {
  return {
    version: FEED_CONFIG_VERSION,
    catalogs: state.catalogs,
    showHero: state.showHero,
    showSearch: state.showSearch,
  };
}

const useFeedStore = create<FeedStore>()((set, get) => ({
  catalogs: initialConfig.catalogs,
  showHero: initialConfig.showHero,
  showSearch: initialConfig.showSearch,

  setShowHero: (value) => {
    const next = {
      ...snapshot(get()),
      showHero: Boolean(value),
    };
    persistConfig(next);
    set({ showHero: next.showHero });
  },

  setShowSearch: (value) => {
    const next = {
      ...snapshot(get()),
      showSearch: Boolean(value),
    };
    persistConfig(next);
    set({ showSearch: next.showSearch });
  },

  addCatalog: (draft) => {
    const now = Date.now();
    const created: FeedCatalog = {
      ...draft,
      id: createCatalogId(draft.service),
      name: draft.name.trim(),
      filters: normalizeFeedFilters(draft.filters),
      createdAt: now,
      updatedAt: now,
    };
    const next = {
      ...snapshot(get()),
      catalogs: [...get().catalogs, created],
    };
    persistConfig(next);
    set({ catalogs: next.catalogs });
    return created;
  },

  updateCatalog: (id, patch) => {
    const now = Date.now();
    const nextCatalogs = get().catalogs.map((catalog) => {
      if (catalog.id !== id) return catalog;
      const nextName =
        patch.name !== undefined && patch.name.trim() ? patch.name.trim() : catalog.name;
      const nextFilters =
        "filters" in patch ? normalizeFeedFilters(patch.filters) : catalog.filters;
      return {
        ...catalog,
        name: nextName,
        source: patch.source ?? catalog.source,
        filters: nextFilters,
        hidden: patch.hidden ?? catalog.hidden,
        updatedAt: now,
      };
    });
    if ("filters" in patch || "source" in patch) {
      clearFeedCacheForCatalog(id);
    }
    const next = { ...snapshot(get()), catalogs: nextCatalogs };
    persistConfig(next);
    set({ catalogs: nextCatalogs });
  },

  renameCatalog: (id, name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    get().updateCatalog(id, { name: trimmed });
  },

  duplicateCatalog: (id) => {
    const source = get().catalogs.find((item) => item.id === id);
    if (!source) return undefined;
    const names = new Set(get().catalogs.map((item) => item.name.toLowerCase()));
    const now = Date.now();
    const clone: FeedCatalog = {
      ...source,
      id: createCatalogId(source.service),
      name: copyName(source.name, names),
      filters: source.filters ? { ...source.filters } : undefined,
      hidden: false,
      createdAt: now,
      updatedAt: now,
    };
    const index = get().catalogs.findIndex((item) => item.id === id);
    const nextCatalogs = [...get().catalogs];
    nextCatalogs.splice(index + 1, 0, clone);
    const next = { ...snapshot(get()), catalogs: nextCatalogs };
    persistConfig(next);
    set({ catalogs: nextCatalogs });
    return clone;
  },

  toggleCatalogHidden: (id) => {
    const nextCatalogs = get().catalogs.map((item) =>
      item.id === id ? { ...item, hidden: !item.hidden, updatedAt: Date.now() } : item,
    );
    const next = { ...snapshot(get()), catalogs: nextCatalogs };
    persistConfig(next);
    set({ catalogs: nextCatalogs });
  },

  removeCatalog: (id) => {
    const nextCatalogs = get().catalogs.filter((item) => item.id !== id);
    clearFeedCacheForCatalog(id);
    const next = { ...snapshot(get()), catalogs: nextCatalogs };
    persistConfig(next);
    set({ catalogs: nextCatalogs });
  },

  reorderCatalogs: (orderedIds) => {
    const byId = new Map(get().catalogs.map((item) => [item.id, item]));
    const reordered: FeedCatalog[] = [];
    for (const id of orderedIds) {
      const found = byId.get(id);
      if (found) {
        reordered.push(found);
        byId.delete(id);
      }
    }
    for (const leftover of byId.values()) {
      reordered.push(leftover);
    }
    const next = { ...snapshot(get()), catalogs: reordered };
    persistConfig(next);
    set({ catalogs: reordered });
  },

  moveCatalog: (fromIndex, toIndex) => {
    const current = get().catalogs;
    if (
      fromIndex < 0 ||
      fromIndex >= current.length ||
      toIndex < 0 ||
      toIndex >= current.length ||
      fromIndex === toIndex
    ) {
      return;
    }
    const nextCatalogs = [...current];
    const [moved] = nextCatalogs.splice(fromIndex, 1);
    nextCatalogs.splice(toIndex, 0, moved);
    const next = { ...snapshot(get()), catalogs: nextCatalogs };
    persistConfig(next);
    set({ catalogs: nextCatalogs });
  },

  restoreDefaults: () => {
    const defaults = createDefaultFeedCatalogs();
    const existing = get().catalogs;
    const byId = new Map(existing.map((item) => [item.id, item]));
    const missingDefaults = defaults.filter((item) => !byId.has(item.id));
    const updatedExisting = existing.map((item) =>
      DEFAULT_ID_SET.has(item.id) && item.hidden
        ? { ...item, hidden: false, updatedAt: Date.now() }
        : item,
    );
    const nextCatalogs = [...missingDefaults, ...updatedExisting];
    const next = { ...snapshot(get()), catalogs: nextCatalogs };
    persistConfig(next);
    set({ catalogs: nextCatalogs });
  },

  reloadFromStorage: () => {
    const loaded = readInitialConfig();
    set({
      catalogs: loaded.catalogs,
      showHero: loaded.showHero,
      showSearch: loaded.showSearch,
    });
  },
}));

export default useFeedStore;
