import { useCallback, useEffect, useMemo, useState } from "react";
import { QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ExternalListItem } from "../library/externalListTypes";
import { providerManager } from "../services/ProviderManager";
import { cacheStorage } from "../storage";
import { mappedTmdbId } from "../tracking/mappings";
import type { TrackerId } from "../tracking/trackerAuth";
import { feedCacheKey, feedQueryPrefix, readFeedCache } from "./feedCache";
import { feedRequestJson } from "./feedHttp";
import {
  isPersonalFeedCatalog,
  type FeedCatalog,
  type FeedItem,
} from "./feedTypes";
import { fetchTmdbCatalogPage, getOptionalTmdbApiKey } from "./tmdbCatalogApi";

const TMDB_BASE = "https://api.themoviedb.org/3";
const TMDB_BACKDROP_BASE = "https://image.tmdb.org/t/p/w1280";
const TMDB_LOGO_BASE = "https://image.tmdb.org/t/p/w500";
const TMDB_POSTER_BASE = "https://image.tmdb.org/t/p/w500";

export const FEED_HERO_COUNT = 8;
const FEED_HERO_ROTATE_MS = 8000;
const FEED_HERO_IDLE_TIMEOUT_MS = 3000;
const FEED_HERO_STALE_MS = 10 * 60 * 1000;

export interface FeedHeroMetadata {
  key: string;
  title: string;
  description?: string;
  year?: number;
  rating?: number;
  background?: string;
  poster?: string;
  logo?: string;
  genres: string[];
  imdbId?: string;
  tmdbId?: number;
}

interface TmdbImageAsset {
  file_path?: string;
  iso_639_1?: string | null;
}

interface TmdbDetailResponse {
  overview?: string;
  first_air_date?: string;
  release_date?: string;
  vote_average?: number;
  title?: string;
  name?: string;
  backdrop_path?: string | null;
  poster_path?: string | null;
  genres?: Array<{ name?: string }>;
  external_ids?: { imdb_id?: string | null };
  images?: {
    backdrops?: TmdbImageAsset[];
    logos?: TmdbImageAsset[];
  };
}

let heroSelectionCache = new Map<string, string[]>();
const heroMetaMemoryCache = new Map<string, FeedHeroMetadata>();

const shuffle = <T,>(items: T[]): T[] => {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
};

export function clearFeedHeroCache(): void {
  heroSelectionCache.clear();
  heroMetaMemoryCache.clear();
}

export function heroCanonicalKey(item: ExternalListItem): string {
  if (typeof item.tmdbId === "number" && Number.isFinite(item.tmdbId) && item.tmdbId > 0) {
    return `tmdb:${item.kind}:${item.tmdbId}`;
  }
  if (item.imdbId && /^tt\d+$/i.test(item.imdbId)) {
    return `imdb:${item.imdbId.toLowerCase()}`;
  }
  return item.key;
}

function resolveAccountScopeForCatalog(
  catalog: FeedCatalog,
  accounts: Partial<Record<TrackerId, string>>,
): string {
  if (!isPersonalFeedCatalog(catalog)) return "public";
  const service =
    catalog.source.kind === "anilist-sequels" ? "anilist" : (catalog.service as TrackerId);
  const name = accounts[service];
  return name ? `@${name}` : "disconnected";
}

function readCachedItemsForCatalog(
  catalog: FeedCatalog,
  accounts: Partial<Record<TrackerId, string>>,
  queryClient: QueryClient,
): FeedItem[] {
  const accountScope = resolveAccountScopeForCatalog(catalog, accounts);
  const matches = queryClient.getQueriesData<{ items?: FeedItem[] }>({
    queryKey: [...feedQueryPrefix(catalog, accountScope), "preview"],
  });
  for (const [, data] of matches) {
    if (Array.isArray(data?.items) && data.items.length > 0) {
      return data.items;
    }
  }
  return readFeedCache(feedCacheKey(catalog, accountScope, 1))?.items ?? [];
}

export function pickFeedHeroItems(
  catalogs: readonly FeedCatalog[],
  queryClient: QueryClient,
  accounts: Partial<Record<TrackerId, string>> = {},
  selectionKey = "default",
): ExternalListItem[] {
  const eligible = catalogs.filter(
    (catalog) =>
      !(catalog.source.kind === "provider-catalog" && catalog.source.hero === false),
  );
  const explicitHero = eligible.filter(
    (catalog) => catalog.source.kind === "provider-catalog" && catalog.source.hero === true,
  );
  const tmdbDefaults = eligible.filter(
    (catalog) =>
      catalog.source.kind === "tmdb-preset" &&
      (catalog.source.preset === "trending" || catalog.source.preset === "popular"),
  );
  const orderedGroups = [explicitHero, tmdbDefaults, eligible];

  const pool = new Map<string, ExternalListItem>();
  for (const group of orderedGroups) {
    for (const catalog of group) {
      const items = readCachedItemsForCatalog(catalog, accounts, queryClient);
      for (const entry of items) {
        const candidate =
          entry.kind === "external"
            ? entry.item
            : entry.kind === "provider"
              ? entry.heroItem
              : undefined;
        if (!candidate) continue;
        const canonical = heroCanonicalKey(candidate);
        if (!pool.has(canonical)) {
          pool.set(canonical, candidate);
        }
      }
      if (pool.size >= FEED_HERO_COUNT) break;
    }
    if (pool.size > 0) break;
  }

  if (pool.size === 0) return [];

  const cachedKeys = heroSelectionCache.get(selectionKey) ?? [];
  const cachedItems = cachedKeys
    .map((key) => pool.get(key))
    .filter((item): item is ExternalListItem => Boolean(item));
  if (cachedItems.length > 0) {
    return cachedItems;
  }

  const chosenEntries = shuffle(Array.from(pool.entries())).slice(0, FEED_HERO_COUNT);
  heroSelectionCache.set(
    selectionKey,
    chosenEntries.map(([key]) => key),
  );
  return chosenEntries.map(([, item]) => item);
}

export async function fetchFeedHeroFallbackItems(
  signal?: AbortSignal,
): Promise<ExternalListItem[]> {
  if (!getOptionalTmdbApiKey()) return [];
  try {
    const page = await fetchTmdbCatalogPage(
      { kind: "tmdb-preset", preset: "trending" },
      { contentType: "all", timePeriod: "week" },
      1,
      signal,
    );
    const items = page.items
      .filter(
        (entry): entry is Extract<FeedItem, { kind: "external" }> =>
          entry.kind === "external",
      )
      .map((entry) => entry.item);
    return shuffle(items).slice(0, FEED_HERO_COUNT);
  } catch {
    return [];
  }
}

function pickTmdbLogoUrl(logos?: TmdbImageAsset[]): string | undefined {
  if (!Array.isArray(logos) || logos.length === 0) return undefined;
  const usable = logos.filter(
    (item) => item.file_path && !item.file_path.toLowerCase().endsWith(".svg"),
  );
  const preferred =
    usable.find((item) => item.iso_639_1 === "en") ??
    usable.find((item) => !item.iso_639_1) ??
    usable[0];
  return preferred?.file_path ? `${TMDB_LOGO_BASE}${preferred.file_path}` : undefined;
}

async function resolveTmdbId(
  item: ExternalListItem,
  apiKey: string,
  signal?: AbortSignal,
): Promise<number | undefined> {
  if (typeof item.tmdbId === "number" && Number.isFinite(item.tmdbId)) {
    return item.tmdbId;
  }
  if (item.service === "tmdb" && /^\d+$/.test(item.remoteId)) {
    return Number(item.remoteId);
  }
  if (item.service === "myanimelist" || item.service === "anilist") {
    const id = await mappedTmdbId(item.service, item.remoteId, item.kind).catch(
      () => undefined,
    );
    if (id) return id;
  }
  if (item.anilistId) {
    const id = await mappedTmdbId("anilist", String(item.anilistId), item.kind).catch(
      () => undefined,
    );
    if (id) return id;
  }
  if (item.malId) {
    const id = await mappedTmdbId("myanimelist", String(item.malId), item.kind).catch(
      () => undefined,
    );
    if (id) return id;
  }
  if (item.imdbId && /^tt\d+$/i.test(item.imdbId)) {
    const response = await feedRequestJson<{
      tv_results?: Array<{ id?: number }>;
      movie_results?: Array<{ id?: number }>;
    }>(
      `${TMDB_BASE}/find/${encodeURIComponent(item.imdbId)}?external_source=imdb_id&api_key=${encodeURIComponent(apiKey)}`,
      {},
      signal,
    );
    if (!response.ok) return undefined;
    const matches =
      item.kind === "series"
        ? response.data?.tv_results
        : response.data?.movie_results;
    return matches?.length === 1 ? matches[0].id : undefined;
  }
  return undefined;
}

const feedHeroStorageKey = (itemKey: string) => `feedHeroMeta:${itemKey}`;

export function readStoredFeedHeroMetadata(
  itemKey: string,
): FeedHeroMetadata | undefined {
  const memory = heroMetaMemoryCache.get(itemKey);
  if (memory) return memory;
  const cached = cacheStorage.getString(feedHeroStorageKey(itemKey));
  if (!cached) return undefined;
  try {
    const parsed = JSON.parse(cached) as FeedHeroMetadata;
    heroMetaMemoryCache.set(itemKey, parsed);
    return parsed;
  } catch {
    return undefined;
  }
}

export async function fetchFeedHeroMetadata(
  item: ExternalListItem,
  signal?: AbortSignal,
): Promise<FeedHeroMetadata> {
  const fromProvider = Boolean(item.providerValue);
  let description = fromProvider ? item.description || undefined : undefined;
  let year = fromProvider ? item.year : undefined;
  let rating = fromProvider ? item.rating : undefined;
  let title = item.title;
  let background = fromProvider ? item.background || undefined : undefined;
  let poster = item.poster;
  let logo = fromProvider ? item.logo || undefined : undefined;
  let genres: string[] = fromProvider && item.genres?.length ? [...item.genres] : [];
  let imdbId = item.imdbId;
  let tmdbId = item.tmdbId;
  let anilistId = item.anilistId;
  let malId = item.malId;

  if (
    item.directProvider &&
    item.providerValue &&
    item.providerLink &&
    (!background || !logo || !description || genres.length === 0)
  ) {
    try {
      const details = await providerManager.getDetails({
        id: item.providerItemId,
        link: item.providerLink,
        providerValue: item.providerValue,
        signal,
      });
      if (details) {
        description ||= details.description;
        year ||= details.year;
        rating ||= details.rating;
        title = details.title || title;
        background ||= details.background;
        poster ||= details.poster;
        logo ||= details.logo;
        if (genres.length === 0 && details.genres?.length) {
          genres = [...details.genres];
        }
        imdbId ||= details.ids?.imdb;
        tmdbId ||= details.ids?.tmdb;
        anilistId ||= details.ids?.anilist;
        malId ||= details.ids?.mal;
      }
    } catch {
      // Fall back to external enrichment or item fields
    }
  }

  const needsEnrichment = !background || !logo || !description || genres.length === 0;
  const apiKey = getOptionalTmdbApiKey();
  if (apiKey && needsEnrichment) {
    try {
      const resolvedTmdbId = await resolveTmdbId(
        { ...item, imdbId, tmdbId, anilistId, malId },
        apiKey,
        signal,
      );
      if (resolvedTmdbId) {
        tmdbId = resolvedTmdbId;
        const mediaType = item.kind === "series" ? "tv" : "movie";
        const url =
          `${TMDB_BASE}/${mediaType}/${resolvedTmdbId}` +
          `?append_to_response=images,external_ids&include_image_language=en,null&api_key=${encodeURIComponent(apiKey)}`;
        const response = await feedRequestJson<TmdbDetailResponse>(url, {}, signal);
        if (response.ok && response.data) {
          const details = response.data;
          description ||= details.overview || undefined;
          year ||=
            Number((details.first_air_date || details.release_date)?.slice(0, 4)) ||
            undefined;
          rating ||= details.vote_average || undefined;
          if (!item.providerValue) {
            title = details.title || details.name || title;
          }
          if ((!poster || !item.providerValue) && details.poster_path) {
            poster = `${TMDB_POSTER_BASE}${details.poster_path}`;
          }
          const backdropPath =
            details.backdrop_path || details.images?.backdrops?.[0]?.file_path;
          if (!background && backdropPath) {
            background = `${TMDB_BACKDROP_BASE}${backdropPath}`;
          }
          logo ||= pickTmdbLogoUrl(details.images?.logos);
          if (genres.length === 0) {
            genres = (details.genres ?? [])
              .map((g) => g.name?.trim())
              .filter((name): name is string => Boolean(name));
          }
          if (!imdbId && details.external_ids?.imdb_id) {
            imdbId = details.external_ids.imdb_id;
          }
        }
      }
    } catch {
      signal?.throwIfAborted();
    }
  }

  signal?.throwIfAborted();
  const result: FeedHeroMetadata = {
    key: item.key,
    title,
    description,
    year,
    rating,
    background,
    poster,
    logo,
    genres,
    imdbId,
    tmdbId,
  };
  heroMetaMemoryCache.set(item.key, result);
  cacheStorage.setString(feedHeroStorageKey(item.key), JSON.stringify(result));
  return result;
}

const feedHeroMetaQueryKey = (itemKey: string) =>
  ["feedHeroMetadata", itemKey] as const;

export function useFeedHeroMetadata(item: ExternalListItem | undefined) {
  return useQuery({
    queryKey: feedHeroMetaQueryKey(item?.key || ""),
    queryFn: ({ signal }) => fetchFeedHeroMetadata(item!, signal),
    enabled: Boolean(item?.key),
    staleTime: FEED_HERO_STALE_MS,
    gcTime: 60 * 60 * 1000,
    retry: 1,
    initialData: () =>
      item?.key ? readStoredFeedHeroMetadata(item.key) : undefined,
    initialDataUpdatedAt: 0,
    refetchOnMount: true,
  });
}

async function prefetchFeedHeroMetadata(
  queryClient: QueryClient,
  item: ExternalListItem,
): Promise<boolean> {
  const queryKey = feedHeroMetaQueryKey(item.key);
  const stored = readStoredFeedHeroMetadata(item.key);
  if (stored !== undefined && queryClient.getQueryData(queryKey) === undefined) {
    queryClient.setQueryData(queryKey, stored, { updatedAt: 0 });
  }
  try {
    await queryClient.fetchQuery({
      queryKey,
      queryFn: ({ signal }) => fetchFeedHeroMetadata(item, signal),
      staleTime: FEED_HERO_STALE_MS,
      retry: 1,
    });
    return true;
  } catch {
    return queryClient.getQueryData(queryKey) !== undefined;
  }
}

export function useFeedHeroRotation(
  items: readonly ExternalListItem[],
  paused: boolean,
) {
  const queryClient = useQueryClient();
  const keysSignature = items.map((item) => item.key).join("\n");
  const firstItem = items[0];
  const firstKey = firstItem?.key || "";
  const [index, setIndex] = useState(0);
  const [readyKeys, setReadyKeys] = useState<string[]>([]);

  const firstQuery = useFeedHeroMetadata(firstItem);
  const firstDone =
    Boolean(firstKey) &&
    !firstQuery.isFetching &&
    (firstQuery.data !== undefined || firstQuery.isError);

  useEffect(() => {
    setIndex(0);
    setReadyKeys(firstKey ? [firstKey] : []);
  }, [keysSignature, firstKey]);

  useEffect(() => {
    if (paused || !firstDone || items.length < 2) return;
    let cancelled = false;
    const rest = items.slice(1);
    const loadRest = async () => {
      for (const item of rest) {
        if (cancelled) return;
        const ready = await prefetchFeedHeroMetadata(queryClient, item);
        if (!cancelled && ready) {
          setReadyKeys((current) =>
            current.includes(item.key) ? current : [...current, item.key],
          );
        }
      }
    };
    if (typeof window.requestIdleCallback === "function") {
      const handle = window.requestIdleCallback(() => void loadRest(), {
        timeout: FEED_HERO_IDLE_TIMEOUT_MS,
      });
      return () => {
        cancelled = true;
        window.cancelIdleCallback(handle);
      };
    }
    const timer = window.setTimeout(() => void loadRest(), 1000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [firstDone, keysSignature, items, queryClient, paused]);

  const step = useCallback(
    (direction: 1 | -1) => {
      if (items.length === 0) return;
      setIndex((current) => {
        for (let offset = 1; offset <= items.length; offset += 1) {
          const next = (current + direction * offset + items.length * offset) % items.length;
          if (readyKeys.includes(items[next].key)) {
            return next;
          }
        }
        return current;
      });
    },
    [items, readyKeys],
  );

  const selectIndex = useCallback(
    (nextIndex: number) => {
      if (nextIndex >= 0 && nextIndex < items.length) {
        setIndex(nextIndex);
      }
    },
    [items.length],
  );

  useEffect(() => {
    if (paused || readyKeys.length < 2) return;
    const timer = window.setTimeout(() => step(1), FEED_HERO_ROTATE_MS);
    return () => window.clearTimeout(timer);
  }, [paused, readyKeys.length, step, index]);

  const activeIndex = index < items.length ? index : 0;
  return {
    item: items[activeIndex],
    activeIndex,
    readyKeys,
    step,
    selectIndex,
  };
}

export function useFeedHeroItems(
  enabled: boolean,
  visibleCatalogs: readonly FeedCatalog[],
  accounts: Partial<Record<TrackerId, string>>,
  accountKey: string,
  refreshCount: number,
) {
  const queryClient = useQueryClient();
  const [catalogTick, setCatalogTick] = useState(0);
  const [fallbackItems, setFallbackItems] = useState<ExternalListItem[]>([]);
  const [loadingFallback, setLoadingFallback] = useState(false);

  const hasExternalCatalog = useMemo(
    () =>
      visibleCatalogs.some(
        (c) =>
          (c.service !== "library" && c.service !== "provider") ||
          (c.source.kind === "provider-catalog" &&
            (c.source.catalogOnly === true || c.source.hero === true)),
      ),
    [visibleCatalogs],
  );

  const selectionKey = `${accountKey}:${refreshCount}`;
  const pickedItems = useMemo(() => {
    if (!enabled) return [];
    const _rev = `${catalogTick}:${selectionKey}`;
    return _rev ? pickFeedHeroItems(visibleCatalogs, queryClient, accounts, selectionKey) : [];
  }, [enabled, visibleCatalogs, queryClient, accounts, selectionKey, catalogTick]);

  useEffect(() => {
    if (!enabled || pickedItems.length > 0) return;
    return queryClient.getQueryCache().subscribe((event) => {
      if (
        event?.type === "updated" &&
        event.query?.queryKey?.[0] === "feed-catalog"
      ) {
        setCatalogTick((t) => t + 1);
      }
    });
  }, [enabled, pickedItems.length, queryClient]);

  useEffect(() => {
    if (!enabled || pickedItems.length > 0) {
      setLoadingFallback(false);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    const delay = hasExternalCatalog ? 1500 : 0;
    const timer = window.setTimeout(() => {
      setLoadingFallback(true);
      fetchFeedHeroFallbackItems(controller.signal)
        .then((items) => {
          if (!cancelled) setFallbackItems(items);
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) setLoadingFallback(false);
        });
    }, delay);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [enabled, pickedItems.length, hasExternalCatalog, refreshCount]);

  return {
    items: pickedItems.length > 0 ? pickedItems : fallbackItems,
    loading:
      enabled &&
      pickedItems.length === 0 &&
      fallbackItems.length === 0 &&
      loadingFallback,
  };
}
