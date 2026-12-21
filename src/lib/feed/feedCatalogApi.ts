import { client } from "../client";
import {
  fetchConnectedList,
  fetchImportedList,
  fetchLazyExternalTab,
  mapTraktMediaItem,
  type TraktMediaRaw,
} from "../library/externalListApi";
import {
  externalItemKey,
  type ExternalListData,
  type ExternalListItem,
  type ExternalListTab,
} from "../library/externalListTypes";
import { localLibraryItem } from "../localContent/library";
import { settingsStorage } from "../storage";
import { getItemCollectionIds } from "../storage/WatchListStorage";
import {
  getTrackerPublicClientId,
  supportsTrackerAccounts,
} from "../tracking/trackerAccounts";
import useContentStore from "../zustand/contentStore";
import useExternalListStore from "../zustand/externalListStore";
import useLocalContentStore from "../zustand/localContentStore";
import useWatchListStore from "../zustand/watchListStore";
import {
  fetchAniListMySequelsPage,
  fetchAniListPresetPage,
  fetchMySequelsPage,
} from "./aniListCatalogApi";
import {
  getCurrentAnimeSeason,
  getNextAnimeSeason,
  isTraktPeriodChart,
} from "./feedFilterOptions";
import { feedRequestJson } from "./feedHttp";
import type {
  FeedCatalog,
  FeedCatalogFilters,
  FeedItem,
  FeedPageResult,
  MalPresetId,
  TraktPresetId,
} from "./feedTypes";
import { fetchProviderCatalogPage } from "./providerFeedApi";
import { fetchTmdbCatalogPage } from "./tmdbCatalogApi";

export const FEED_PAGE_SIZE = 24;
const TRAKT_API_BASE = "https://api.trakt.tv/";

function dedupeFeedItems(items: FeedItem[]): FeedItem[] {
  const seen = new Set<string>();
  const result: FeedItem[] = [];
  for (const item of items) {
    if (!seen.has(item.key)) {
      seen.add(item.key);
      result.push(item);
    }
  }
  return result;
}

function toExternalFeedItems(items: ExternalListItem[]): FeedItem[] {
  return dedupeFeedItems(items.map((item) => ({ kind: "external", key: item.key, item })));
}

function paginateItems<T>(
  items: readonly T[],
  page: number,
  pageSize = FEED_PAGE_SIZE,
): { slice: T[]; hasNextPage: boolean } {
  const start = (page - 1) * pageSize;
  return {
    slice: items.slice(start, start + pageSize),
    hasNextPage: start + pageSize < items.length,
  };
}

async function resolveTabFeedPage(
  data: ExternalListData,
  desiredTabId: string | undefined,
  page: number,
  signal?: AbortSignal,
): Promise<FeedPageResult> {
  const tab: ExternalListTab | undefined =
    (desiredTabId ? data.tabs.find((t) => t.id === desiredTabId) : undefined) ??
    data.tabs.find((t) => t.id === data.defaultTabId) ??
    data.tabs[0];
  if (!tab) return { items: [], page, hasNextPage: false };
  const items =
    tab.items ??
    (tab.lazyLoader ? await fetchLazyExternalTab(tab.lazyLoader, signal) : []);
  const { slice, hasNextPage } = paginateItems(items, page);
  return {
    items: toExternalFeedItems(slice),
    page,
    hasNextPage,
  };
}

type TraktDiscoveryEntry = TraktMediaRaw & {
  movie?: TraktMediaRaw;
  show?: TraktMediaRaw;
};

async function fetchTraktPresetSide(
  clientId: string,
  media: "movies" | "shows",
  preset: TraktPresetId,
  filters: FeedCatalogFilters | undefined,
  page: number,
  limit: number,
  signal?: AbortSignal,
): Promise<ExternalListItem[]> {
  const periods = {
    day: "daily",
    week: "weekly",
    month: "monthly",
    year: "yearly",
    all: "all",
  };
  const endpoint = isTraktPeriodChart(preset)
    ? `${media}/${preset}/${periods[filters?.timePeriod ?? "week"]}`
    : `${media}/${preset}`;
  const params: string[] = [
    "extended=full,images",
    `page=${page}`,
    `limit=${limit}`,
  ];
  if (filters?.genre) params.push(`genres=${encodeURIComponent(filters.genre)}`);
  if (filters?.year) params.push(`years=${filters.year}`);

  const response = await feedRequestJson<TraktDiscoveryEntry[]>(
    `${TRAKT_API_BASE}${endpoint}?${params.join("&")}`,
    {
      headers: {
        "Content-Type": "application/json",
        "trakt-api-key": clientId,
        "trakt-api-version": "2",
      },
    },
    signal,
  );
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error(
        supportsTrackerAccounts()
          ? "Check your Trakt client ID in Settings → Social & Tracking."
          : "Unable to authorize with Trakt.",
      );
    }
    throw new Error(`Trakt request failed (${response.status}).`);
  }
  const rows = Array.isArray(response.data) ? response.data : [];
  const kind: "movie" | "series" = media === "movies" ? "movie" : "series";
  return rows
    .map((entry) => {
      const target = media === "movies" ? entry.movie ?? entry : entry.show ?? entry;
      if (!target?.ids?.trakt) return null;
      return mapTraktMediaItem(kind, target);
    })
    .filter((item): item is ExternalListItem => Boolean(item));
}

async function fetchTraktPresetPage(
  preset: TraktPresetId,
  filters: FeedCatalogFilters | undefined,
  page: number,
  signal?: AbortSignal,
): Promise<FeedPageResult> {
  const clientId = await getTrackerPublicClientId("trakt");
  if (!clientId) {
    throw new Error(
      supportsTrackerAccounts()
        ? "Add a Trakt client ID in Settings → Social & Tracking to load Trakt catalogs."
        : "Trakt catalogs are unavailable in this web build.",
    );
  }
  if (preset === "boxoffice") {
    const movies = await fetchTraktPresetSide(
      clientId,
      "movies",
      preset,
      undefined,
      1,
      FEED_PAGE_SIZE,
      signal,
    );
    return { items: toExternalFeedItems(movies), page, hasNextPage: false };
  }
  const contentType = filters?.contentType ?? "all";
  if (contentType === "movie" || contentType === "series") {
    const media = contentType === "movie" ? "movies" : "shows";
    const items = await fetchTraktPresetSide(
      clientId,
      media,
      preset,
      filters,
      page,
      FEED_PAGE_SIZE,
      signal,
    );
    return {
      items: toExternalFeedItems(items),
      page,
      hasNextPage: items.length >= FEED_PAGE_SIZE,
    };
  }

  const half = FEED_PAGE_SIZE / 2;
  const [movies, shows] = await Promise.all([
    fetchTraktPresetSide(clientId, "movies", preset, filters, page, half, signal),
    fetchTraktPresetSide(clientId, "shows", preset, filters, page, half, signal),
  ]);
  const combined: ExternalListItem[] = [];
  const seen = new Set<string>();
  const max = Math.max(movies.length, shows.length);
  for (let i = 0; i < max; i += 1) {
    for (const candidate of [movies[i], shows[i]]) {
      if (candidate && !seen.has(candidate.key)) {
        seen.add(candidate.key);
        combined.push(candidate);
      }
    }
  }
  return {
    items: toExternalFeedItems(combined),
    page,
    hasNextPage: movies.length >= half || shows.length >= half,
  };
}

interface MalListResponseRaw {
  data?: Array<{
    node: {
      id: number;
      title: string;
      media_type?: string;
      start_date?: string;
      mean?: number;
      num_episodes?: number;
      main_picture?: { large?: string; medium?: string };
    };
  }>;
  paging?: { next?: string };
}

async function fetchMalPresetPage(
  preset: MalPresetId,
  filters: FeedCatalogFilters | undefined,
  page: number,
  signal?: AbortSignal,
): Promise<FeedPageResult> {
  const clientId = await getTrackerPublicClientId("myanimelist");
  if (!clientId) {
    throw new Error(
      supportsTrackerAccounts()
        ? "Add a MyAnimeList client ID in Settings → Social & Tracking to load MAL catalogs."
        : "MyAnimeList catalogs are unavailable in this web build.",
    );
  }
  const offset = (page - 1) * FEED_PAGE_SIZE;
  const fields = "media_type,start_date,mean,num_episodes";
  let url: string;
  if (preset === "seasonal" || preset === "next_season") {
    const current =
      preset === "next_season" ? getNextAnimeSeason() : getCurrentAnimeSeason();
    const season = (filters?.season || current.season).toLowerCase();
    const year = filters?.seasonYear || filters?.year || current.seasonYear;
    url = `https://api.myanimelist.net/v2/anime/season/${year}/${season}?sort=anime_num_list_users&limit=${FEED_PAGE_SIZE}&offset=${offset}&fields=${fields}`;
  } else {
    url = `https://api.myanimelist.net/v2/anime/ranking?ranking_type=${encodeURIComponent(preset)}&limit=${FEED_PAGE_SIZE}&offset=${offset}&fields=${fields}`;
  }
  const response = await feedRequestJson<MalListResponseRaw>(
    url,
    { headers: { "X-MAL-CLIENT-ID": clientId } },
    signal,
  );
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error(
        supportsTrackerAccounts()
          ? "Check your MyAnimeList client ID in Settings → Social & Tracking."
          : "Unable to authorize with MyAnimeList.",
      );
    }
    throw new Error(`MyAnimeList request failed (${response.status}).`);
  }
  const items: ExternalListItem[] = (response.data?.data ?? []).map(({ node }) => {
    const kind: "movie" | "series" = node.media_type === "movie" ? "movie" : "series";
    const remoteId = String(node.id);
    const parsedYear = Number(node.start_date?.slice(0, 4));
    return {
      key: externalItemKey("myanimelist", kind, remoteId),
      service: "myanimelist",
      remoteId,
      kind,
      title: node.title,
      poster: node.main_picture?.large || node.main_picture?.medium,
      year: Number.isFinite(parsedYear) && parsedYear > 0 ? parsedYear : undefined,
      rating: typeof node.mean === "number" ? Number(node.mean.toFixed(1)) : undefined,
      totalEpisodes: node.num_episodes || undefined,
      url: `https://myanimelist.net/anime/${remoteId}`,
    };
  });
  return {
    items: toExternalFeedItems(items),
    page,
    hasNextPage: Boolean(response.data?.paging?.next),
  };
}

export function getLibraryLocalFeedItems(collectionId: string): FeedItem[] {
  const { watchList, collections } = useWatchListStore.getState();
  const localTitles = useLocalContentStore.getState().titles;
  const hideAdult = settingsStorage.hideAdultProviders();
  const adultProviders = new Set(
    hideAdult
      ? useContentStore
          .getState()
          .installedProviders.filter((p) => p.adult === true)
          .map((p) => p.value)
      : [],
  );
  const all = [
    ...watchList.filter((item) => !adultProviders.has(item.provider)),
    ...localTitles
      .filter((title) => title.inLibrary !== false)
      .map(localLibraryItem),
  ];
  const existingIds = new Set(collections.map((c) => c.id));
  const filtered =
    collectionId === "__all__"
      ? all
      : all.filter((item) => getItemCollectionIds(item, existingIds).includes(collectionId));
  return dedupeFeedItems(
    [...filtered].reverse().map((item) => ({
      kind: "library" as const,
      key: `library:${item.provider}:${item.link}`,
      title: item.title,
      poster: item.poster || undefined,
      link: item.link,
      provider: item.provider,
    })),
  );
}

export async function fetchFeedCatalogPage(
  catalog: FeedCatalog,
  page: number,
  signal?: AbortSignal,
  accountScope = "public",
): Promise<FeedPageResult> {
  const { source, filters } = catalog;

  switch (source.kind) {
    case "tmdb-preset":
    case "tmdb-list":
      return fetchTmdbCatalogPage(source, filters, page, signal);

    case "trakt-preset":
      return fetchTraktPresetPage(source.preset, filters, page, signal);

    case "trakt-personal": {
      if (source.listId) {
        const items = await fetchLazyExternalTab(
          {
            kind: source.tabId.startsWith("liked:")
              ? "trakt-user-list"
              : "trakt-my-list",
            username: source.username,
            listId: source.listId,
            authenticated: true,
          },
          signal,
        );
        const { slice, hasNextPage } = paginateItems(items, page);
        return { items: toExternalFeedItems(slice), page, hasNextPage };
      }
      const data = await fetchConnectedList("trakt", signal);
      return resolveTabFeedPage(data, source.tabId, page, signal);
    }

    case "trakt-public-list": {
      const data = await fetchImportedList(
        {
          id: catalog.id,
          service: "trakt",
          name: catalog.name,
          target: source.target,
          createdAt: catalog.createdAt,
        },
        signal,
      );
      return resolveTabFeedPage(data, source.tabId, page, signal);
    }

    case "anilist-preset":
      return fetchAniListPresetPage(source.preset, filters, page, signal);

    case "anilist-sequels": {
      if (accountScope === "disconnected") {
        return fetchAniListMySequelsPage(page, signal);
      }
      const list = await client.fetchQuery({
        queryKey: ["feed-catalog", "personal", "anilist", "sequel-parents", accountScope],
        queryFn: ({ signal: querySignal }) =>
          fetchConnectedList("anilist", querySignal),
        staleTime: page === 1 ? 0 : Infinity,
        retry: false,
      });
      return fetchMySequelsPage(list, page, signal);
    }

    case "anilist-personal": {
      const data = await fetchConnectedList("anilist", signal);
      return resolveTabFeedPage(data, source.tabId, page, signal);
    }

    case "anilist-public-list": {
      const data = await fetchImportedList(
        {
          id: catalog.id,
          service: "anilist",
          name: catalog.name,
          target: {
            type: "anilist-user",
            username: source.username,
            listFilter: source.listFilter,
          },
          createdAt: catalog.createdAt,
        },
        signal,
      );
      return resolveTabFeedPage(data, source.tabId, page, signal);
    }

    case "mal-preset":
      return fetchMalPresetPage(source.preset, filters, page, signal);

    case "mal-personal": {
      const data = await fetchConnectedList("myanimelist", signal);
      return resolveTabFeedPage(data, source.tabId, page, signal);
    }

    case "mal-public-list": {
      const data = await fetchImportedList(
        {
          id: catalog.id,
          service: "myanimelist",
          name: catalog.name,
          target: { type: "mal-user", username: source.username },
          createdAt: catalog.createdAt,
        },
        signal,
      );
      return resolveTabFeedPage(data, source.tabId, page, signal);
    }

    case "library-local": {
      const all = getLibraryLocalFeedItems(source.collectionId);
      const { slice, hasNextPage } = paginateItems(all, page);
      return {
        items: slice,
        page,
        hasNextPage,
      };
    }

    case "library-imported": {
      const config = useExternalListStore
        .getState()
        .importedLists.find((item) => item.id === source.importedListId);
      if (!config) {
        throw new Error("This imported list was removed from Library.");
      }
      const data = await fetchImportedList(config, signal);
      return resolveTabFeedPage(data, source.tabId, page, signal);
    }

    case "provider-catalog":
      return fetchProviderCatalogPage(source, page, signal, filters);
  }
}
