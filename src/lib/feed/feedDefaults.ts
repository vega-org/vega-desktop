import {
  DEFAULT_FEED_SETTINGS,
  FEED_CONFIG_VERSION,
  type FeedCatalog,
  type FeedConfig,
} from "./feedTypes";

export const DEFAULT_FEED_CATALOGS: ReadonlyArray<Omit<FeedCatalog, "createdAt" | "updatedAt">> = [
  {
    id: "default-tmdb-trending",
    name: "Trending This Week",
    service: "tmdb",
    source: { kind: "tmdb-preset", preset: "trending" },
    filters: { contentType: "all", timePeriod: "week" },
  },
  {
    id: "default-tmdb-popular-movies",
    name: "Popular Movies",
    service: "tmdb",
    source: { kind: "tmdb-preset", preset: "popular" },
    filters: { contentType: "movie" },
  },
  {
    id: "default-tmdb-popular-tv",
    name: "Popular TV Shows",
    service: "tmdb",
    source: { kind: "tmdb-preset", preset: "popular" },
    filters: { contentType: "series" },
  },
  {
    id: "default-tmdb-top-movies",
    name: "Top Rated Movies",
    service: "tmdb",
    source: { kind: "tmdb-preset", preset: "top_rated" },
    filters: { contentType: "movie" },
  },
  {
    id: "default-tmdb-top-tv",
    name: "Top Rated TV Shows",
    service: "tmdb",
    source: { kind: "tmdb-preset", preset: "top_rated" },
    filters: { contentType: "series" },
  },
];

export const DEFAULT_FEED_CATALOG_IDS = DEFAULT_FEED_CATALOGS.map((item) => item.id);

export function createDefaultFeedCatalogs(now = Date.now()): FeedCatalog[] {
  return DEFAULT_FEED_CATALOGS.map((item, index) => ({
    ...item,
    source: { ...item.source },
    filters: item.filters ? { ...item.filters } : undefined,
    createdAt: now + index,
    updatedAt: now + index,
  }));
}

export function createDefaultFeedConfig(now = Date.now()): FeedConfig {
  return {
    version: FEED_CONFIG_VERSION,
    catalogs: createDefaultFeedCatalogs(now),
    showHero: DEFAULT_FEED_SETTINGS.showHero,
    showSearch: DEFAULT_FEED_SETTINGS.showSearch,
  };
}
