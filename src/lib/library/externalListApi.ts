import { isTauriRuntime } from "../../platform/host";
import { platformFetch } from "../../platform/network";
import {
  getTrackerConnection,
  getTrackerPublicClientId,
  supportsTrackerAccounts,
  withTrackerConnection,
  type TrackerConnection,
} from "../tracking/trackerAccounts";
import { TrackerHttpError, TrackerReconnectError } from "../tracking/trackerAuth";
import { parseExternalListInput } from "./externalListParser";
import {
  externalItemKey,
  type ExternalListData,
  type ExternalListItem,
  type ExternalListLazyLoader,
  type ExternalListService,
  type ExternalListTab,
  type ImportedListConfig,
  type ImportedListTarget,
} from "./externalListTypes";

const ALL_TAB_ID = "__all__";
const MAX_CHUNKS = 10;
const REQUEST_TIMEOUT = 20_000;
const TRAKT_API_BASE = "https://api.trakt.tv/";
const MAL_API_ORIGIN = "https://api.myanimelist.net";

const ANILIST_STATUS_LABELS: Record<string, string> = {
  CURRENT: "Watching",
  COMPLETED: "Completed",
  PAUSED: "On hold",
  DROPPED: "Dropped",
  PLANNING: "Plan to watch",
  REPEATING: "Rewatching",
};

const MAL_STATUS_ORDER = [
  "Watching",
  "Rewatching",
  "Plan to watch",
  "On hold",
  "Completed",
  "Dropped",
] as const;

const MAL_STATUS_LABELS: Record<string, string> = {
  watching: "Watching",
  completed: "Completed",
  on_hold: "On hold",
  dropped: "Dropped",
  plan_to_watch: "Plan to watch",
};

const ANILIST_CANONICAL_ORDER = [
  "Watching",
  "Rewatching",
  "Planning",
  "Plan to watch",
  "Paused",
  "On hold",
  "Completed",
  "Dropped",
];

export class ExternalListHttpError extends Error {
  constructor(
    readonly status: number,
    readonly payload?: unknown,
  ) {
    super(
      status === 429
        ? "The service is busy. Try again shortly."
        : `External list request failed (${status}).`,
    );
  }
}

async function requestExternalJson<T>(
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<{ data: T; headers: Headers }> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
  try {
    const requestInit: RequestInit = {
      ...init,
      signal: controller.signal,
      credentials: "omit",
      redirect: "error",
    };
    const response = isTauriRuntime()
      ? await (await import("@tauri-apps/plugin-http")).fetch(url, {
          ...requestInit,
          maxRedirections: 0,
        })
      : await platformFetch(url, requestInit);

    const text = await response.text();
    let payload: unknown;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = undefined;
      }
    }
    if (!response.ok) {
      throw new ExternalListHttpError(response.status, payload);
    }
    return { data: payload as T, headers: response.headers };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ExternalListHttpError) throw error;
    if (controller.signal.aborted) throw new Error("Request timed out. Try again.");
    throw new Error("Unable to reach the list service. Try again.");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

function asTrackerAuthError(error: unknown): never {
  if (error instanceof ExternalListHttpError) {
    throw new TrackerHttpError(error.status);
  }
  throw error;
}

function iconForListName(name: string, status?: string): string {
  const key = (status || name).toLowerCase();
  if (key.includes("watch") || key === "current") return "tv";
  if (key.includes("repeat") || key.includes("rewatch")) return "fire";
  if (key.includes("plan")) return "clock";
  if (key.includes("pause") || key.includes("hold")) return "hourglass";
  if (key.includes("complete")) return "check";
  if (key.includes("drop")) return "heartbreak";
  if (key.includes("fav")) return "heart";
  return "bookmark";
}

function deduplicateItems(items: ExternalListItem[]): ExternalListItem[] {
  const seen = new Set<string>();
  const result: ExternalListItem[] = [];
  for (const item of items) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    result.push(item);
  }
  return result;
}

function isAllowedMalNextUrl(candidate: string | undefined): candidate is string {
  if (!candidate) return false;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === "https:" && parsed.origin === MAL_API_ORIGIN;
  } catch {
    return false;
  }
}

async function requireConnectedAccount(service: ExternalListService): Promise<TrackerConnection> {
  if (!supportsTrackerAccounts()) {
    throw new Error("Connected tracker lists require the installed desktop app.");
  }
  const connection = await getTrackerConnection(service);
  if (!connection) {
    const label =
      service === "trakt" ? "Trakt" : service === "myanimelist" ? "MyAnimeList" : "AniList";
    throw new Error(`Connect ${label} in Social & Tracking first.`);
  }
  return connection;
}

type AniListEntryRaw = {
  progress?: number;
  score?: number;
  status?: string;
  updatedAt?: number;
  media?: {
    id: number;
    format?: string;
    episodes?: number;
    seasonYear?: number;
    averageScore?: number;
    title?: { english?: string; romaji?: string; userPreferred?: string };
    coverImage?: { large?: string };
  };
};

type AniListCollectionResponse = {
  data?: {
    User?: {
      name?: string;
      mediaListOptions?: { animeList?: { sectionOrder?: string[] } };
    };
    MediaListCollection?: {
      hasNextChunk?: boolean;
      lists?: Array<{
        name: string;
        status?: string;
        entries?: AniListEntryRaw[];
      }>;
    };
  };
  errors?: Array<{ message?: string; status?: number }>;
};

const ANILIST_QUERY = `query($userName:String!,$chunk:Int!){
  User(name:$userName){
    name
    mediaListOptions{animeList{sectionOrder}}
  }
  MediaListCollection(userName:$userName,type:ANIME,chunk:$chunk,perChunk:500){
    hasNextChunk
    lists{
      name
      status
      entries{
        progress
        score(format:POINT_10_DECIMAL)
        status
        updatedAt
        media{
          id
          format
          episodes
          seasonYear
          averageScore
          title{english romaji userPreferred}
          coverImage{large}
        }
      }
    }
  }
}`;

function mapAniListEntry(entry: AniListEntryRaw): ExternalListItem | undefined {
  const media = entry.media;
  if (!media?.id) return undefined;
  const kind = media.format === "MOVIE" ? "movie" : "series";
  const primaryTitle =
    media.title?.english || media.title?.romaji || media.title?.userPreferred || "Untitled";
  const romaji = media.title?.romaji;
  const altTitle = romaji && romaji !== primaryTitle ? romaji : undefined;
  const remoteId = String(media.id);
  return {
    key: externalItemKey("anilist", kind, remoteId),
    service: "anilist",
    remoteId,
    kind,
    title: primaryTitle,
    altTitle,
    poster: media.coverImage?.large,
    year: media.seasonYear,
    rating: media.averageScore ? media.averageScore / 10 : undefined,
    userScore: entry.score || undefined,
    status: entry.status ? ANILIST_STATUS_LABELS[entry.status] : undefined,
    progress: entry.progress || undefined,
    totalEpisodes: media.episodes || undefined,
    url: `https://anilist.co/anime/${remoteId}`,
    updatedAt: entry.updatedAt ? entry.updatedAt * 1000 : undefined,
  };
}

function mapAniListError(status: number | undefined, message?: string): Error {
  if (status === 401) {
    return new Error("Please disconnect and reconnect your AniList account.");
  }
  if (status === 404 || /not found/i.test(message || "")) {
    return new Error("AniList user not found.");
  }
  if (status === 403 || /private/i.test(message || "")) {
    return new Error("This AniList list is private.");
  }
  if (status === 429) {
    return new Error("AniList is busy. Try again shortly.");
  }
  return new Error(message || `AniList request failed (${status ?? "unknown"}).`);
}

async function fetchAniListCollection(
  username: string,
  connection?: TrackerConnection,
  listFilter?: string,
  signal?: AbortSignal,
): Promise<ExternalListData> {
  const merged = new Map<string, { status?: string; items: ExternalListItem[] }>();
  const encounteredOrder: string[] = [];
  let sectionOrder: string[] = [];
  let resolvedUser = username;

  for (let chunk = 1; chunk <= MAX_CHUNKS; chunk++) {
    let payload: AniListCollectionResponse;
    try {
      const execute = async (token?: string, reqSignal?: AbortSignal) => {
        const res = await requestExternalJson<AniListCollectionResponse>(
          "https://graphql.anilist.co",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify({
              query: ANILIST_QUERY,
              variables: { userName: username, chunk },
            }),
          },
          reqSignal,
        );
        return res.data;
      };
      payload = connection
        ? await withTrackerConnection(
            connection,
            (auth) => execute(auth.token, auth.signal).catch(asTrackerAuthError),
            signal,
          )
        : await execute(undefined, signal);
    } catch (error) {
      if (error instanceof TrackerReconnectError) {
        throw new Error("Please disconnect and reconnect your AniList account.");
      }
      if (error instanceof ExternalListHttpError) {
        const firstError = (error.payload as AniListCollectionResponse | undefined)?.errors?.[0];
        throw mapAniListError(error.status, firstError?.message);
      }
      if (error instanceof TrackerHttpError) {
        throw mapAniListError(error.status);
      }
      throw error;
    }

    if (payload?.errors?.length) {
      const firstError = payload.errors[0];
      throw mapAniListError(firstError?.status, firstError?.message);
    }

    if (chunk === 1) {
      resolvedUser = payload.data?.User?.name || username;
      sectionOrder = payload.data?.User?.mediaListOptions?.animeList?.sectionOrder ?? [];
    }

    const collection = payload.data?.MediaListCollection;
    for (const list of collection?.lists ?? []) {
      const items = (list.entries ?? []).flatMap((entry) => {
        const mapped = mapAniListEntry(entry);
        return mapped ? [mapped] : [];
      });
      const existing = merged.get(list.name);
      if (existing) {
        existing.items.push(...items);
      } else {
        encounteredOrder.push(list.name);
        merged.set(list.name, { status: list.status, items });
      }
    }
    if (!collection?.hasNextChunk) break;
  }

  const orderedNames = [...encounteredOrder].sort((a, b) => {
    const orderA = sectionOrder.indexOf(a);
    const orderB = sectionOrder.indexOf(b);
    if (orderA !== -1 || orderB !== -1) {
      if (orderA === -1) return 1;
      if (orderB === -1) return -1;
      return orderA - orderB;
    }
    const canonA = ANILIST_CANONICAL_ORDER.indexOf(a);
    const canonB = ANILIST_CANONICAL_ORDER.indexOf(b);
    if (canonA !== -1 || canonB !== -1) {
      if (canonA === -1) return 1;
      if (canonB === -1) return -1;
      return canonA - canonB;
    }
    return encounteredOrder.indexOf(a) - encounteredOrder.indexOf(b);
  });

  const matchingNames = listFilter
    ? orderedNames.filter((name) => name.toLowerCase() === listFilter.toLowerCase())
    : orderedNames;

  if (listFilter && matchingNames.length === 0) {
    throw new Error(`List "${listFilter}" was not found for @${resolvedUser}.`);
  }

  const listTabs: ExternalListTab[] = matchingNames.map((name) => {
    const group = merged.get(name)!;
    const items = deduplicateItems(group.items);
    return {
      id: name,
      name,
      icon: iconForListName(name, group.status),
      count: items.length,
      items,
    };
  });

  if (listTabs.length === 0) {
    return {
      tabs: [{ id: ALL_TAB_ID, name: "All", icon: "list", count: 0, items: [] }],
      defaultTabId: ALL_TAB_ID,
    };
  }

  if (listTabs.length === 1) {
    return { tabs: listTabs, defaultTabId: listTabs[0].id };
  }

  const allItems = deduplicateItems(listTabs.flatMap((tab) => tab.items ?? []));
  return {
    tabs: [
      { id: ALL_TAB_ID, name: "All", icon: "list", count: allItems.length, items: allItems },
      ...listTabs,
    ],
    defaultTabId: ALL_TAB_ID,
  };
}

type MalListEntryRaw = {
  node: {
    id: number;
    title: string;
    main_picture?: { large?: string; medium?: string };
    alternative_titles?: { en?: string };
    start_date?: string;
    mean?: number;
    num_episodes?: number;
    media_type?: string;
  };
  list_status?: {
    status?: string;
    score?: number;
    num_episodes_watched?: number;
    is_rewatching?: boolean;
    updated_at?: string;
  };
};

type MalListResponse = {
  data?: MalListEntryRaw[];
  paging?: { next?: string };
};

function mapMalStatusError(status: number): Error {
  if (status === 401) {
    return new Error("Please disconnect and reconnect your MyAnimeList account.");
  }
  if (status === 403) {
    return new Error("This MyAnimeList list is private.");
  }
  if (status === 404) {
    return new Error("MyAnimeList user not found.");
  }
  if (status === 429) {
    return new Error("MyAnimeList is busy. Try again shortly.");
  }
  return new Error(`MyAnimeList request failed (${status}).`);
}

async function fetchMalAnimeList(
  usernameOrMe: string,
  connection?: TrackerConnection,
  signal?: AbortSignal,
): Promise<ExternalListData> {
  const publicClientId = connection
    ? undefined
    : await getTrackerPublicClientId("myanimelist");
  if (!connection && !publicClientId) {
    throw new Error(
      "A MyAnimeList client ID is required to load public lists. Add one in Settings → Social & Tracking.",
    );
  }

  const userSegment = usernameOrMe === "@me" ? "@me" : encodeURIComponent(usernameOrMe);
  let nextUrl: string | undefined =
    `${MAL_API_ORIGIN}/v2/users/${userSegment}/animelist?fields=list_status,media_type,start_date,mean,num_episodes,alternative_titles&limit=1000&sort=list_updated_at`;
  const entries: MalListEntryRaw[] = [];

  for (let page = 0; page < MAX_CHUNKS && nextUrl; page++) {
    const pageUrl = nextUrl;
    let pageData: MalListResponse;
    try {
      pageData = connection
        ? await withTrackerConnection(
            connection,
            (auth) =>
              requestExternalJson<MalListResponse>(
                pageUrl,
                { headers: { Authorization: `Bearer ${auth.token}` } },
                auth.signal,
              )
                .then((res) => res.data)
                .catch(asTrackerAuthError),
            signal,
          )
        : (
            await requestExternalJson<MalListResponse>(
              pageUrl,
              { headers: { "X-MAL-CLIENT-ID": publicClientId! } },
              signal,
            )
          ).data;
    } catch (error) {
      if (error instanceof TrackerReconnectError) {
        throw new Error("Please disconnect and reconnect your MyAnimeList account.");
      }
      if (error instanceof ExternalListHttpError || error instanceof TrackerHttpError) {
        throw mapMalStatusError(error.status);
      }
      throw error;
    }

    entries.push(...(pageData.data ?? []));
    const candidate = pageData.paging?.next;
    nextUrl = isAllowedMalNextUrl(candidate) ? candidate : undefined;
  }

  const grouped = new Map<string, ExternalListItem[]>();
  const allItems: ExternalListItem[] = [];

  for (const raw of entries) {
    const node = raw.node;
    if (!node?.id) continue;
    const remoteId = String(node.id);
    const kind = node.media_type === "movie" ? "movie" : "series";
    const statusLabel = raw.list_status?.is_rewatching
      ? "Rewatching"
      : (raw.list_status?.status && MAL_STATUS_LABELS[raw.list_status.status]) || "Plan to watch";
    const alt = node.alternative_titles?.en?.trim();
    const item: ExternalListItem = {
      key: externalItemKey("myanimelist", kind, remoteId),
      service: "myanimelist",
      remoteId,
      kind,
      title: node.title,
      altTitle: alt && alt !== node.title ? alt : undefined,
      poster: node.main_picture?.large || node.main_picture?.medium,
      year: Number(node.start_date?.slice(0, 4)) || undefined,
      rating: node.mean,
      userScore: raw.list_status?.score || undefined,
      status: statusLabel,
      progress: raw.list_status?.num_episodes_watched || undefined,
      totalEpisodes: node.num_episodes || undefined,
      url: `https://myanimelist.net/anime/${remoteId}`,
      updatedAt: raw.list_status?.updated_at
        ? Date.parse(raw.list_status.updated_at) || undefined
        : undefined,
    };
    allItems.push(item);
    const bucket = grouped.get(statusLabel) ?? [];
    bucket.push(item);
    grouped.set(statusLabel, bucket);
  }

  const uniqueAll = deduplicateItems(allItems);
  const statusTabs: ExternalListTab[] = [];
  for (const status of MAL_STATUS_ORDER) {
    const items = grouped.get(status);
    if (!items?.length) continue;
    statusTabs.push({
      id: status,
      name: status,
      icon: iconForListName(status),
      count: items.length,
      items: deduplicateItems(items),
    });
  }

  return {
    tabs: [
      { id: ALL_TAB_ID, name: "All", icon: "list", count: uniqueAll.length, items: uniqueAll },
      ...statusTabs,
    ],
    defaultTabId: ALL_TAB_ID,
  };
}

export type TraktMediaRaw = {
  ids: { trakt: number; slug?: string; imdb?: string; tmdb?: number };
  title: string;
  year?: number;
  rating?: number;
  status?: string;
  aired_episodes?: number;
  images?: { poster?: string[] };
};

type TraktEntryRaw = {
  type?: string;
  listed_at?: string;
  last_watched_at?: string;
  last_updated_at?: string;
  movie?: TraktMediaRaw;
  show?: TraktMediaRaw;
};

type TraktListSummary = {
  name: string;
  item_count?: number;
  ids: { trakt: number; slug?: string };
  user?: { username?: string; ids?: { slug?: string } };
};

type TraktLikedListRaw = {
  list?: TraktListSummary;
};

export function traktPoster(media: TraktMediaRaw): string | undefined {
  const poster = media.images?.poster?.[0]?.trim();
  if (poster) {
    const candidate = `https://${poster.replace(/^https?:\/\//i, "")}`;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "https:") return parsed.href;
    } catch {
      // Fall through to metahub poster.
    }
  }
  if (media.ids.imdb && /^tt\d+$/.test(media.ids.imdb)) {
    return `https://images.metahub.space/poster/small/${media.ids.imdb}/img`;
  }
  return undefined;
}

export function traktWebUrl(kind: "movie" | "series", id: number, slug?: string): string {
  if (slug) return `https://trakt.tv/${kind === "movie" ? "movies" : "shows"}/${encodeURIComponent(slug)}`;
  return `https://trakt.tv/search/trakt/${id}?id_type=${kind === "movie" ? "movie" : "show"}`;
}

export function mapTraktMediaItem(
  kind: "movie" | "series",
  media: TraktMediaRaw,
  updatedAt?: number,
): ExternalListItem {
  const remoteId = String(media.ids.trakt);
  return {
    key: externalItemKey("trakt", kind, remoteId),
    service: "trakt",
    remoteId,
    kind,
    title: media.title,
    poster: traktPoster(media),
    year: media.year,
    rating: media.rating,
    status: media.status,
    totalEpisodes: media.aired_episodes,
    url: traktWebUrl(kind, media.ids.trakt, media.ids.slug),
    imdbId: media.ids.imdb,
    tmdbId: media.ids.tmdb,
    updatedAt,
  };
}

function mapTraktEntries(entries: TraktEntryRaw[]): ExternalListItem[] {
  const seen = new Set<string>();
  const items: ExternalListItem[] = [];
  for (const entry of entries) {
    if (entry.type === "person") continue;
    const isMovie = Boolean(entry.movie) && (!entry.show || entry.type === "movie");
    const kind: "movie" | "series" = isMovie ? "movie" : "series";
    const media = isMovie ? entry.movie : entry.show;
    if (!media?.ids?.trakt) continue;
    const stamp = entry.listed_at || entry.last_watched_at || entry.last_updated_at;
    const mapped = mapTraktMediaItem(
      kind,
      media,
      stamp ? Date.parse(stamp) || undefined : undefined,
    );
    if (seen.has(mapped.key)) continue;
    seen.add(mapped.key);
    items.push(mapped);
  }
  return items;
}

function mapTraktError(error: unknown, notFoundMessage: string, privateMessage: string): Error {
  if (error instanceof ExternalListHttpError || error instanceof TrackerHttpError) {
    if (error.status === 404) return new Error(notFoundMessage);
    if (error.status === 403 || error.status === 401) return new Error(privateMessage);
  }
  return error instanceof Error ? error : new Error(String(error));
}

async function traktPublicRequest<T>(
  path: string,
  signal?: AbortSignal,
): Promise<{ data: T; headers: Headers }> {
  const clientId = await getTrackerPublicClientId("trakt");
  if (!clientId) {
    throw new Error(
      "A Trakt client ID is required to load public lists. Add one in Settings → Social & Tracking.",
    );
  }
  return requestExternalJson<T>(
    TRAKT_API_BASE + path,
    {
      headers: {
        "Content-Type": "application/json",
        "trakt-api-key": clientId,
        "trakt-api-version": "2",
      },
    },
    signal,
  );
}

function traktAuthRequest<T>(
  connection: TrackerConnection,
  path: string,
  signal?: AbortSignal,
): Promise<{ data: T; headers: Headers }> {
  return withTrackerConnection(
    connection,
    (auth) =>
      requestExternalJson<T>(
        TRAKT_API_BASE + path,
        {
          headers: {
            "Content-Type": "application/json",
            "trakt-api-key": auth.clientId,
            "trakt-api-version": "2",
            Authorization: `Bearer ${auth.token}`,
          },
        },
        auth.signal,
      ).catch(asTrackerAuthError),
    signal,
  );
}

async function fetchTraktPaginatedEntries(
  path: string,
  connection?: TrackerConnection,
  signal?: AbortSignal,
): Promise<ExternalListItem[]> {
  const fetchPage = (pagePath: string) =>
    connection
      ? traktAuthRequest<TraktEntryRaw[]>(connection, pagePath, signal)
      : traktPublicRequest<TraktEntryRaw[]>(pagePath, signal);

  const first = await fetchPage(path);
  const entries = [...(Array.isArray(first.data) ? first.data : [])];
  const rawPageCount = Number.parseInt(first.headers.get("x-pagination-page-count") || "1", 10);
  const pageCount = Number.isFinite(rawPageCount) ? Math.min(rawPageCount, MAX_CHUNKS) : 1;
  const separator = path.includes("?") ? "&" : "?";
  for (let page = 2; page <= pageCount; page++) {
    const next = await fetchPage(`${path}${separator}page=${page}`);
    if (Array.isArray(next.data)) entries.push(...next.data);
  }
  return mapTraktEntries(entries);
}

function buildTraktCustomTab(
  prefix: string,
  list: TraktListSummary,
  loader: ExternalListLazyLoader,
  icon: string,
): ExternalListTab {
  const id = list.ids.slug || String(list.ids.trakt);
  return {
    id: `${prefix}:${id}`,
    name: list.name,
    icon,
    count: list.item_count,
    lazyLoader: loader,
  };
}

async function fetchConnectedTraktLists(
  connection: TrackerConnection,
  signal?: AbortSignal,
): Promise<ExternalListData> {
  const settled = await Promise.allSettled([
    fetchTraktPaginatedEntries("users/me/watchlist?extended=full,images", connection, signal),
    fetchTraktPaginatedEntries("users/me/favorites?extended=full,images", connection, signal),
    traktAuthRequest<TraktEntryRaw[]>(connection, "sync/watched/shows?extended=full,images", signal).then(
      (res) => res.data,
    ),
    traktAuthRequest<TraktEntryRaw[]>(connection, "sync/watched/movies?extended=full,images", signal).then(
      (res) => res.data,
    ),
    traktAuthRequest<TraktListSummary[]>(connection, "users/me/lists", signal).then((res) => res.data),
    traktAuthRequest<TraktLikedListRaw[]>(connection, "users/likes/lists?limit=25", signal).then(
      (res) => res.data,
    ),
  ]);

  for (const result of settled) {
    if (
      result.status === "rejected" &&
      (result.reason instanceof TrackerReconnectError ||
        (result.reason instanceof TrackerHttpError && result.reason.status === 401))
    ) {
      throw new Error("Please disconnect and reconnect your Trakt account.");
    }
  }
  if (settled.every((result) => result.status === "rejected")) {
    const first = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
    throw first?.reason instanceof Error ? first.reason : new Error("Could not load Trakt lists.");
  }

  const valueOf = <T,>(index: number, fallback: T): T => {
    const item = settled[index];
    return item.status === "fulfilled" ? (item.value as T) : fallback;
  };

  const watchlistItems = valueOf<ExternalListItem[]>(0, []);
  const favoritesItems = valueOf<ExternalListItem[]>(1, []);
  const watchedItems = mapTraktEntries([
    ...valueOf<TraktEntryRaw[]>(2, []),
    ...valueOf<TraktEntryRaw[]>(3, []),
  ]).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  const personalLists = valueOf<TraktListSummary[]>(4, []);
  const likedLists = valueOf<TraktLikedListRaw[]>(5, []);

  const tabs: ExternalListTab[] = [
    {
      id: "watchlist",
      name: "Watchlist",
      icon: "bookmark",
      count: watchlistItems.length,
      items: watchlistItems,
    },
  ];
  if (favoritesItems.length > 0) {
    tabs.push({
      id: "favorites",
      name: "Favorites",
      icon: "heart",
      count: favoritesItems.length,
      items: favoritesItems,
    });
  }
  if (watchedItems.length > 0) {
    tabs.push({
      id: "watched",
      name: "Watched",
      icon: "check",
      count: watchedItems.length,
      items: watchedItems,
    });
  }

  const seenTraktIds = new Set<number>();
  for (const list of personalLists) {
    if (!list?.ids?.trakt) continue;
    seenTraktIds.add(list.ids.trakt);
    const listId = list.ids.slug || String(list.ids.trakt);
    tabs.push(
      buildTraktCustomTab("list", list, { kind: "trakt-my-list", listId, authenticated: true }, "list"),
    );
  }

  for (const entry of likedLists) {
    const list = entry?.list;
    if (!list?.ids?.trakt || seenTraktIds.has(list.ids.trakt)) continue;
    seenTraktIds.add(list.ids.trakt);
    const owner = list.user?.ids?.slug || list.user?.username;
    const loader: ExternalListLazyLoader = owner
      ? {
          kind: "trakt-user-list",
          username: owner,
          listId: list.ids.slug || String(list.ids.trakt),
          authenticated: true,
        }
      : { kind: "trakt-public-list", listId: String(list.ids.trakt), authenticated: true };
    tabs.push(buildTraktCustomTab("liked", list, loader, "thumbsup"));
  }

  return { tabs, defaultTabId: "watchlist" };
}

function buildTraktSingleListTabs(items: ExternalListItem[]): ExternalListData {
  const movies = items.filter((item) => item.kind === "movie");
  const shows = items.filter((item) => item.kind === "series");
  const tabs: ExternalListTab[] = [
    { id: ALL_TAB_ID, name: "All", icon: "list", count: items.length, items },
  ];
  if (movies.length > 0 && shows.length > 0) {
    tabs.push({ id: "movies", name: "Movies", icon: "film", count: movies.length, items: movies });
    tabs.push({ id: "shows", name: "Shows", icon: "tv", count: shows.length, items: shows });
  }
  return { tabs, defaultTabId: ALL_TAB_ID };
}

async function fetchImportedTraktTarget(
  target: Extract<ImportedListTarget, { type: "trakt-user" | "trakt-user-list" | "trakt-list-id" }>,
  signal?: AbortSignal,
): Promise<{ data: ExternalListData; resolvedName?: string }> {
  if (target.type === "trakt-user") {
    const user = encodeURIComponent(target.username);
    const [watchlistRes, listsRes] = await Promise.allSettled([
      fetchTraktPaginatedEntries(`users/${user}/watchlist?extended=full,images`, undefined, signal),
      traktPublicRequest<TraktListSummary[]>(`users/${user}/lists`, signal).then((res) => res.data),
    ]);
    if (watchlistRes.status === "rejected" && listsRes.status === "rejected") {
      throw mapTraktError(
        watchlistRes.reason,
        "Trakt user not found.",
        "This Trakt profile is private.",
      );
    }
    const watchlistItems = watchlistRes.status === "fulfilled" ? watchlistRes.value : [];
    const customLists = listsRes.status === "fulfilled" ? listsRes.value : [];
    const tabs: ExternalListTab[] = [
      {
        id: "watchlist",
        name: "Watchlist",
        icon: "bookmark",
        count: watchlistItems.length,
        items: watchlistItems,
      },
      ...customLists
        .filter((list) => Boolean(list?.ids?.trakt))
        .map((list) =>
          buildTraktCustomTab(
            "list",
            list,
            {
              kind: "trakt-user-list",
              username: target.username,
              listId: list.ids.slug || String(list.ids.trakt),
              authenticated: false,
            },
            "list",
          ),
        ),
    ];
    return { data: { tabs, defaultTabId: "watchlist" } };
  }

  const basePath =
    target.type === "trakt-user-list"
      ? `users/${encodeURIComponent(target.username)}/lists/${encodeURIComponent(target.listSlug)}`
      : `lists/${encodeURIComponent(target.listId)}`;

  try {
    const [meta, items] = await Promise.all([
      traktPublicRequest<TraktListSummary>(basePath, signal)
        .then((res) => res.data)
        .catch(() => undefined),
      fetchTraktPaginatedEntries(`${basePath}/items?extended=full,images`, undefined, signal),
    ]);
    return {
      data: buildTraktSingleListTabs(items),
      resolvedName: meta?.name?.trim() || undefined,
    };
  } catch (error) {
    throw mapTraktError(error, "Trakt list not found.", "This Trakt list is private.");
  }
}

export async function fetchLazyExternalTab(
  loader: ExternalListLazyLoader,
  signal?: AbortSignal,
): Promise<ExternalListItem[]> {
  const connection = loader.authenticated ? await requireConnectedAccount("trakt") : undefined;
  if (loader.kind === "trakt-my-list") {
    return fetchTraktPaginatedEntries(
      `users/me/lists/${encodeURIComponent(loader.listId)}/items?extended=full,images`,
      connection,
      signal,
    );
  }
  if (loader.kind === "trakt-user-list") {
    return fetchTraktPaginatedEntries(
      `users/${encodeURIComponent(loader.username || "")}/lists/${encodeURIComponent(loader.listId)}/items?extended=full,images`,
      connection,
      signal,
    );
  }
  return fetchTraktPaginatedEntries(
    `lists/${encodeURIComponent(loader.listId)}/items?extended=full,images`,
    connection,
    signal,
  );
}

export async function fetchConnectedList(
  service: ExternalListService,
  signal?: AbortSignal,
): Promise<ExternalListData> {
  const connection = await requireConnectedAccount(service);
  if (service === "trakt") {
    return fetchConnectedTraktLists(connection, signal);
  }
  if (service === "myanimelist") {
    return fetchMalAnimeList("@me", connection, signal);
  }
  return fetchAniListCollection(connection.name, connection, undefined, signal);
}

async function fetchImportedTarget(
  target: ImportedListTarget,
  signal?: AbortSignal,
): Promise<{ data: ExternalListData; resolvedName?: string }> {
  if (target.type === "anilist-user") {
    return {
      data: await fetchAniListCollection(target.username, undefined, target.listFilter, signal),
    };
  }
  if (target.type === "mal-user") {
    return { data: await fetchMalAnimeList(target.username, undefined, signal) };
  }
  return fetchImportedTraktTarget(target, signal);
}

export async function fetchImportedList(
  config: ImportedListConfig,
  signal?: AbortSignal,
): Promise<ExternalListData> {
  const result = await fetchImportedTarget(config.target, signal);
  return result.data;
}

export async function previewAndResolveImport(
  service: ExternalListService,
  rawInput: string,
  customName?: string,
  signal?: AbortSignal,
): Promise<{
  configDraft: Omit<ImportedListConfig, "id" | "createdAt">;
  initialData: ExternalListData;
}> {
  const parsed = parseExternalListInput(service, rawInput);
  const { data, resolvedName } = await fetchImportedTarget(parsed.target, signal);
  const trimmedName = customName?.trim();
  return {
    configDraft: {
      service: parsed.service,
      name: trimmedName || resolvedName || parsed.defaultName,
      subtitle: parsed.subtitle,
      target: parsed.target,
    },
    initialData: data,
  };
}
