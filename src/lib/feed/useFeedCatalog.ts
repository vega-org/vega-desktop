import { useCallback, useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { settingsStorage } from "../storage";
import {
  getTrackerConnection,
  subscribeTrackerAccounts,
  supportsTrackerAccounts,
} from "../tracking/trackerAccounts";
import type { TrackerId } from "../tracking/trackerAuth";
import {
  FEED_CACHE_FRESH_MS,
  feedCacheKey,
  feedQueryPrefix,
  readFeedCache,
  writeFeedCache,
} from "./feedCache";
import {
  fetchFeedCatalogPage,
  getLibraryLocalFeedItems,
} from "./feedCatalogApi";
import {
  isPersonalFeedCatalog,
  type FeedCatalog,
  type FeedItem,
} from "./feedTypes";
import useLocalContentStore from "../zustand/localContentStore";
import useWatchListStore from "../zustand/watchListStore";
import useContentStore from "../zustand/contentStore";
import useExternalListStore from "../zustand/externalListStore";
import { providerCatalogError } from "./providerFeedApi";

export interface FeedAccountContext {
  accounts: Partial<Record<TrackerId, string>>;
  accountsLoaded: boolean;
  tmdbRev: number;
  hideAdult: boolean;
  scopeRevision: string;
  sourceError: (catalog: FeedCatalog) => string | undefined;
}

type FeedPageParam = { page: number; cursor?: number };

export function resolveCatalogAccountScope(
  catalog: Pick<FeedCatalog, "service" | "source">,
  accounts: Partial<Record<TrackerId, string>>,
): string {
  if (!isPersonalFeedCatalog(catalog)) return "public";
  const service =
    catalog.source.kind === "anilist-sequels"
      ? "anilist"
      : (catalog.service as TrackerId);
  const name = accounts[service];
  return name ? `@${name}` : "disconnected";
}

export function useFeedAccountContext(): FeedAccountContext {
  const queryClient = useQueryClient();
  const [trackerRev, setTrackerRev] = useState(0);
  const [tmdbRev, setTmdbRev] = useState(() => settingsStorage.getTmdbApiKeyRevision());
  const [hideAdult, setHideAdult] = useState(() => settingsStorage.hideAdultProviders());
  const providers = useContentStore(state => state.installedProviders);
  const lists = useExternalListStore(state => state.importedLists);
  // A fresh cache can bypass the fetcher's availability and privacy checks.
  const sourceError = useCallback(({ source }: FeedCatalog) => {
    if (source.kind === "provider-catalog") {
      return providerCatalogError(source, providers.find(p => p.value === source.providerValue), hideAdult);
    }
    if (source.kind === "library-imported" && !lists.some(list => list.id === source.importedListId)) {
      return "This imported list was removed from Library.";
    }
  }, [providers, lists, hideAdult]);

  useEffect(() => {
    const unsubAccounts = subscribeTrackerAccounts(() => {
      setTrackerRev((r) => r + 1);
      queryClient.invalidateQueries({ queryKey: ["feed-account-scopes"] }).catch(() => {});
      queryClient.invalidateQueries({ queryKey: ["feed-catalog", "personal"] }).catch(() => {});
    });
    const onTmdbChange = () => setTmdbRev(settingsStorage.getTmdbApiKeyRevision());
    const onAdultChange = () => setHideAdult(settingsStorage.hideAdultProviders());
    const onStorage = () => {
      onTmdbChange();
      onAdultChange();
    };
    window.addEventListener("vega-tmdb-key-change", onTmdbChange);
    window.addEventListener("vega-adult-providers-change", onAdultChange);
    window.addEventListener("storage", onStorage);
    return () => {
      unsubAccounts();
      window.removeEventListener("vega-tmdb-key-change", onTmdbChange);
      window.removeEventListener("vega-adult-providers-change", onAdultChange);
      window.removeEventListener("storage", onStorage);
    };
  }, [queryClient]);

  const accountsQuery = useQuery({
    queryKey: ["feed-account-scopes", trackerRev],
    networkMode: "always",
    gcTime: 0,
    queryFn: async () => {
      if (!supportsTrackerAccounts()) {
        return {} as Partial<Record<TrackerId, string>>;
      }
      const [trakt, anilist, mal] = await Promise.all([
        getTrackerConnection("trakt").catch(() => undefined),
        getTrackerConnection("anilist").catch(() => undefined),
        getTrackerConnection("myanimelist").catch(() => undefined),
      ]);
      const result: Partial<Record<TrackerId, string>> = {};
      if (trakt?.name) result.trakt = trakt.name;
      if (anilist?.name) result.anilist = anilist.name;
      if (mal?.name) result.myanimelist = mal.name;
      return result;
    },
    staleTime: 60 * 1000,
  });

  const accounts = accountsQuery.data ?? {};
  const accountsLoaded = !supportsTrackerAccounts() || !accountsQuery.isPending;
  const scopeRevision = useMemo(
    () =>
      `${accounts.trakt ?? ""}|${accounts.anilist ?? ""}|${accounts.myanimelist ?? ""}|t${tmdbRev}|a${hideAdult ? 1 : 0}`,
    [accounts.trakt, accounts.anilist, accounts.myanimelist, tmdbRev, hideAdult],
  );

  return { accounts, accountsLoaded, tmdbRev, hideAdult, scopeRevision, sourceError };
}

function useLocalLibraryFeedItems(collectionId: string | undefined, hideAdult: boolean): FeedItem[] {
  const watchList = useWatchListStore((state) => state.watchList);
  const collections = useWatchListStore((state) => state.collections);
  const localTitles = useLocalContentStore((state) => state.titles);

  return useMemo(() => {
    if (!collectionId) return [];
    const _deps = [watchList, collections, localTitles, hideAdult];
    return _deps.length ? getLibraryLocalFeedItems(collectionId) : [];
  }, [collectionId, watchList, collections, localTitles, hideAdult]);
}

function buildFeedQueryKey(
  catalog: FeedCatalog,
  accountScope: string,
  mode: "preview" | "infinite",
  tmdbRev: number,
) {
  const tmdbTag = catalog.service === "tmdb" ? `tmdb:${tmdbRev}` : "ext";
  return [...feedQueryPrefix(catalog, accountScope), mode, tmdbTag] as const;
}

export function useFeedCatalogPreview(
  catalog: FeedCatalog,
  enabled: boolean,
  accountCtx: FeedAccountContext,
) {
  const blocked = accountCtx.sourceError(catalog);
  const localCollectionId =
    catalog.source.kind === "library-local"
      ? catalog.source.collectionId
      : undefined;
  const isLocal = Boolean(localCollectionId);
  const localItems = useLocalLibraryFeedItems(localCollectionId, accountCtx.hideAdult);

  const accountScope = useMemo(
    () => resolveCatalogAccountScope(catalog, accountCtx.accounts),
    [catalog, accountCtx.accounts],
  );

  const cacheKey = useMemo(
    () => (blocked || isLocal ? "" : feedCacheKey(catalog, accountScope, 1)),
    [blocked, isLocal, catalog, accountScope],
  );

  const cached = useMemo(
    () => (isLocal || !cacheKey ? undefined : readFeedCache(cacheKey)),
    [isLocal, cacheKey],
  );

  const queryKey = useMemo(
    () => buildFeedQueryKey(catalog, accountScope, "preview", accountCtx.tmdbRev),
    [catalog, accountScope, accountCtx.tmdbRev],
  );

  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const result = await fetchFeedCatalogPage(catalog, 1, signal, accountScope);
      signal.throwIfAborted();
      if (cacheKey) {
        writeFeedCache(cacheKey, result, catalog.source.kind === "anilist-sequels");
      }
      return {
        updatedAt: Date.now(),
        items: result.items,
        hasNextPage: result.hasNextPage,
        nextPage: result.nextPage,
      };
    },
    enabled:
      enabled &&
      !blocked &&
      !catalog.hidden &&
      !isLocal &&
      (!isPersonalFeedCatalog(catalog) || accountCtx.accountsLoaded),
    initialData: cached,
    initialDataUpdatedAt: cached?.updatedAt,
    staleTime: FEED_CACHE_FRESH_MS,
    retry: false,
  });

  if (isLocal || blocked) {
    return {
      items: localItems,
      isLoading: false,
      isFetching: false,
      error: blocked ? new Error(blocked) : null,
      hasCachedData: localItems.length > 0,
      refetch: undefined,
    };
  }

  const items = query.data?.items ?? cached?.items ?? [];
  return {
    items,
    isLoading: items.length === 0 && (query.isLoading || query.isFetching),
    isFetching: query.isFetching,
    error: (query.error as Error | null) ?? null,
    hasCachedData: items.length > 0,
    refetch: async () => {
      await query.refetch();
    },
  };
}

export function useFeedCatalogInfinite(
  catalog: FeedCatalog | undefined,
  accountCtx: FeedAccountContext,
) {
  const blocked = catalog && accountCtx.sourceError(catalog);
  const localCollectionId =
    catalog?.source.kind === "library-local"
      ? catalog.source.collectionId
      : undefined;
  const isLocal = Boolean(localCollectionId);
  const localItems = useLocalLibraryFeedItems(localCollectionId, accountCtx.hideAdult);

  const accountScope = useMemo(
    () => (catalog ? resolveCatalogAccountScope(catalog, accountCtx.accounts) : "public"),
    [catalog, accountCtx.accounts],
  );

  const cacheKey = useMemo(
    () => (catalog && !blocked && !isLocal ? feedCacheKey(catalog, accountScope, 1) : ""),
    [catalog, blocked, isLocal, accountScope],
  );

  const cached = useMemo(
    () => (cacheKey ? readFeedCache(cacheKey) : undefined),
    [cacheKey],
  );

  const queryKey = useMemo(
    () =>
      catalog
        ? buildFeedQueryKey(catalog, accountScope, "infinite", accountCtx.tmdbRev)
        : (["feed-catalog", "none"] as const),
    [catalog, accountScope, accountCtx.tmdbRev],
  );

  const infinite = useInfiniteQuery({
    queryKey,
    initialPageParam: { page: 1 } as FeedPageParam,
    queryFn: async ({ pageParam, signal }) => {
      if (!catalog) return { items: [], page: 1, hasNextPage: false };
      const targetPage = pageParam.cursor ?? pageParam.page;
      const result = await fetchFeedCatalogPage(catalog, targetPage, signal, accountScope);
      signal.throwIfAborted();
      if (pageParam.page === 1 && cacheKey) {
        writeFeedCache(cacheKey, result, catalog.source.kind === "anilist-sequels");
      }
      return result;
    },
    getNextPageParam: (lastPage, allPages): FeedPageParam | undefined => {
      if (!lastPage.hasNextPage || lastPage.items.length === 0) {
        return undefined;
      }
      if (catalog?.source.kind === "provider-catalog" && allPages.length > 1) {
        const seen = new Set<string>();
        for (let i = 0; i < allPages.length - 1; i += 1) {
          for (const item of allPages[i].items) {
            seen.add(item.key);
          }
        }
        if (!lastPage.items.some((item) => !seen.has(item.key))) {
          return undefined;
        }
      }
      const nextNum = lastPage.nextPage ?? lastPage.page + 1;
      return { page: allPages.length + 1, cursor: nextNum };
    },
    enabled:
      Boolean(catalog) &&
      !blocked &&
      !isLocal &&
      (!catalog || !isPersonalFeedCatalog(catalog) || accountCtx.accountsLoaded),
    initialData: cached
      ? {
          pages: [
            {
              items: cached.items,
              page: 1,
              hasNextPage: cached.hasNextPage,
              nextPage: cached.nextPage,
            },
          ],
          pageParams: [{ page: 1 }],
        }
      : undefined,
    initialDataUpdatedAt: cached?.updatedAt,
    staleTime: FEED_CACHE_FRESH_MS,
    retry: false,
  });

  const remoteItems = useMemo(() => {
    if (!infinite.data?.pages) return [];
    const seen = new Set<string>();
    const combined: FeedItem[] = [];
    for (const page of infinite.data.pages) {
      for (const item of page.items) {
        if (!seen.has(item.key)) {
          seen.add(item.key);
          combined.push(item);
        }
      }
    }
    return combined;
  }, [infinite.data]);

  if (isLocal || blocked) {
    return {
      items: localItems,
      isLoading: false,
      isRefetching: false,
      isFetchingNextPage: false,
      hasNextPage: false,
      error: blocked ? new Error(blocked) : null,
      fetchNextPage: async () => {},
      refetch: undefined,
    };
  }

  return {
    items: remoteItems,
    isLoading: remoteItems.length === 0 && (infinite.isLoading || infinite.isFetching),
    isRefetching: infinite.isRefetching && !infinite.isFetchingNextPage,
    isFetchingNextPage: infinite.isFetchingNextPage,
    hasNextPage: Boolean(infinite.hasNextPage),
    error: (infinite.error as Error | null) ?? null,
    fetchNextPage: async () => {
      if (infinite.hasNextPage && !infinite.isFetchingNextPage) {
        await infinite.fetchNextPage();
      }
    },
    refetch: async () => {
      await infinite.refetch();
    },
  };
}
