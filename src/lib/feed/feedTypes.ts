import type { ExternalListItem, ImportedListTarget } from "../library/externalListTypes";
import type { CatalogCustomFilter, CatalogFilterConfig } from "../providers/types";

export const FEED_CONFIG_KEY = "feed-config-v1";
export const FEED_CONFIG_VERSION = 1;

export interface FeedDisplaySettings {
  showHero: boolean;
  showSearch: boolean;
}

export const DEFAULT_FEED_SETTINGS: FeedDisplaySettings = {
  showHero: false,
  showSearch: false,
};

export type FeedService =
  | "tmdb"
  | "trakt"
  | "anilist"
  | "myanimelist"
  | "library"
  | "provider";

export type FeedContentType = "all" | "movie" | "series";

export type FeedTimePeriod = "day" | "week" | "month" | "year" | "all";

export type FeedAnimeSeason = "WINTER" | "SPRING" | "SUMMER" | "FALL";

export interface FeedCatalogFilters {
  contentType?: FeedContentType;
  genre?: string;
  year?: number;
  language?: string;
  sortBy?: string;
  timePeriod?: FeedTimePeriod;
  season?: FeedAnimeSeason;
  seasonYear?: number;
  custom?: Record<string, string | boolean>;
}

export type TmdbPresetId =
  | "trending"
  | "popular"
  | "top_rated"
  | "upcoming"
  | "new_movies"
  | "new_series"
  | "upcoming_series"
  | "now_playing"
  | "airing_today"
  | "on_the_air"
  | "discover";

export type TraktPresetId =
  | "trending"
  | "popular"
  | "watched"
  | "played"
  | "collected"
  | "favorited"
  | "boxoffice"
  | "anticipated";

export type AniListPresetId =
  | "trending"
  | "popular"
  | "top_rated"
  | "seasonal"
  | "seasonal_sequels"
  | "upcoming_sequels"
  | "next_season"
  | "airing"
  | "favorites"
  | "movies"
  | "tv"
  | "finished"
  | "upcoming"
  | "discover";

export type MalPresetId =
  | "all"
  | "bypopularity"
  | "favorite"
  | "airing"
  | "upcoming"
  | "tv"
  | "movie"
  | "ova"
  | "special"
  | "next_season"
  | "seasonal";

export type TraktPublicListTarget = Extract<
  ImportedListTarget,
  { type: "trakt-user" | "trakt-user-list" | "trakt-list-id" }
>;

export type FeedCatalogSource =
  | { kind: "tmdb-preset"; preset: TmdbPresetId }
  | { kind: "tmdb-list"; listId: string }
  | { kind: "trakt-preset"; preset: TraktPresetId }
  | { kind: "trakt-personal"; tabId: string; listId?: string; username?: string }
  | { kind: "trakt-public-list"; target: TraktPublicListTarget; tabId?: string }
  | { kind: "anilist-preset"; preset: AniListPresetId }
  | { kind: "anilist-sequels" }
  | { kind: "anilist-personal"; tabId: string }
  | { kind: "anilist-public-list"; username: string; listFilter?: string; tabId?: string }
  | { kind: "mal-preset"; preset: MalPresetId }
  | { kind: "mal-personal"; tabId: string }
  | { kind: "mal-public-list"; username: string; tabId?: string }
  | { kind: "library-local"; collectionId: string }
  | { kind: "library-imported"; importedListId: string; tabId?: string }
  | {
      kind: "provider-catalog";
      providerValue: string;
      providerName: string;
      providerIcon?: string;
      filter: string;
      categoryType: "catalog" | "genre";
      catalogOnly?: boolean;
      hero?: boolean;
      filterConfig?: CatalogFilterConfig;
      customFilters?: CatalogCustomFilter[];
    };

export interface FeedCatalog {
  id: string;
  name: string;
  service: FeedService;
  source: FeedCatalogSource;
  filters?: FeedCatalogFilters;
  hidden?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface FeedConfig {
  version: number;
  catalogs: FeedCatalog[];
  showHero: boolean;
  showSearch: boolean;
}

export type FeedItem =
  | {
      kind: "external";
      key: string;
      item: ExternalListItem;
    }
  | {
      kind: "library";
      key: string;
      title: string;
      poster?: string;
      link: string;
      provider: string;
      subtitle?: string;
    }
  | {
      kind: "provider";
      heroItem?: ExternalListItem;
      key: string;
      title: string;
      poster?: string;
      link: string;
      provider: string;
      subtitle?: string;
      aspectRatio?: number | string;
      borderRadius?: number;
      cornerTag?: string;
    };

export interface FeedPageResult {
  items: FeedItem[];
  page: number;
  hasNextPage: boolean;
  nextPage?: number;
}

export type FeedCatalogDraft = Omit<FeedCatalog, "id" | "createdAt" | "updatedAt">;

export function feedServiceLabel(service: FeedService): string {
  switch (service) {
    case "tmdb":
      return "TMDB";
    case "trakt":
      return "Trakt";
    case "anilist":
      return "AniList";
    case "myanimelist":
      return "MyAnimeList";
    case "library":
      return "Library";
    case "provider":
      return "Provider";
  }
}

export function feedCatalogSourceLabel(catalog: FeedCatalog): string {
  if (catalog.source.kind === "provider-catalog") {
    return catalog.source.providerName;
  }
  return feedServiceLabel(catalog.service);
}

export function isPersonalFeedCatalog(catalog: Pick<FeedCatalog, "source">): boolean {
  return (
    catalog.source.kind === "trakt-personal" ||
    catalog.source.kind === "anilist-personal" ||
    catalog.source.kind === "anilist-sequels" ||
    catalog.source.kind === "mal-personal"
  );
}

export function unwrapFeedCatalogSource(raw: unknown): FeedCatalogSource | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.kind !== "string") return null;
  const params =
    obj.params && typeof obj.params === "object" && !Array.isArray(obj.params)
      ? (obj.params as Record<string, unknown>)
      : null;
  if (!params) return obj as FeedCatalogSource;
  const { params: _ignored, ...rest } = obj;
  return { ...params, ...rest } as FeedCatalogSource;
}

export function effectiveProviderFilters(
  definitions?: CatalogCustomFilter[],
  filters?: FeedCatalogFilters,
): FeedCatalogFilters | undefined {
  const custom = { ...filters?.custom };
  for (const field of definitions ?? []) {
    if (field.default !== undefined) custom[field.key] ??= field.default;
  }
  return normalizeFeedFilters({ ...filters, custom });
}

export function normalizeFeedFilters(
  filters?: FeedCatalogFilters,
): FeedCatalogFilters | undefined {
  if (!filters) return undefined;
  const cleaned: FeedCatalogFilters = {};
  if (filters.contentType) cleaned.contentType = filters.contentType;
  if (filters.genre?.trim()) cleaned.genre = filters.genre.trim();
  if (
    typeof filters.year === "number" &&
    Number.isInteger(filters.year) &&
    filters.year >= 1900 &&
    filters.year <= 2100
  ) {
    cleaned.year = filters.year;
  }
  if (filters.language?.trim()) cleaned.language = filters.language.trim().toLowerCase();
  if (filters.sortBy?.trim()) cleaned.sortBy = filters.sortBy.trim();
  if (filters.timePeriod) cleaned.timePeriod = filters.timePeriod;
  if (filters.season) cleaned.season = filters.season;
  if (
    typeof filters.seasonYear === "number" &&
    Number.isInteger(filters.seasonYear) &&
    filters.seasonYear >= 1900 &&
    filters.seasonYear <= 2100
  ) {
    cleaned.seasonYear = filters.seasonYear;
  }
  if (filters.custom && typeof filters.custom === "object") {
    const custom: Record<string, string | boolean> = {};
    for (const [key, value] of Object.entries(filters.custom)) {
      if (typeof value === "boolean") {
        custom[key] = value;
      } else if (typeof value === "string" && value.trim()) {
        custom[key] = value.trim();
      }
    }
    if (Object.keys(custom).length > 0) {
      cleaned.custom = custom;
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

export function serializeFeedFilters(filters?: FeedCatalogFilters): string {
  const normalized = normalizeFeedFilters(filters);
  if (!normalized) return "default";
  const ordered: Record<string, unknown> = {};
  for (const key of Object.keys(normalized).sort()) {
    const value = (normalized as Record<string, unknown>)[key];
    if (key === "custom" && value && typeof value === "object") {
      const customOrdered: Record<string, unknown> = {};
      for (const customKey of Object.keys(value).sort()) {
        customOrdered[customKey] = (value as Record<string, unknown>)[customKey];
      }
      ordered[key] = customOrdered;
    } else {
      ordered[key] = value;
    }
  }
  return JSON.stringify(ordered);
}

export function feedSourceSignature(source: FeedCatalogSource): string {
  const ordered: Record<string, unknown> = {};
  for (const key of Object.keys(source).sort()) {
    ordered[key] = (source as Record<string, unknown>)[key];
  }
  return JSON.stringify(ordered);
}
