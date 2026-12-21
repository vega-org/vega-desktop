import { fetchConnectedList } from "../library/externalListApi";
import {
  externalItemKey,
  type ExternalListData,
  type ExternalListItem,
} from "../library/externalListTypes";
import {
  getTrackerConnection,
  supportsTrackerAccounts,
} from "../tracking/trackerAccounts";
import {
  defaultAniListSort,
  getCurrentAnimeSeason,
  getNextAnimeSeason,
} from "./feedFilterOptions";
import { feedRequestJson } from "./feedHttp";
import type {
  AniListPresetId,
  FeedCatalogFilters,
  FeedPageResult,
} from "./feedTypes";

interface Media {
  id: number;
  idMal?: number;
  type?: string;
  isAdult?: boolean;
  status?: string;
  format?: string;
  episodes?: number;
  seasonYear?: number;
  averageScore?: number;
  title?: { english?: string; romaji?: string };
  coverImage?: { large?: string; medium?: string };
  relations?: { edges?: Array<{ relationType: string; node?: Media }> };
}

interface AniListPagePayload {
  data?: { Page?: { media?: Media[]; pageInfo?: { hasNextPage?: boolean } } };
  errors?: Array<{ message: string }>;
}

const FIELDS = `id idMal type isAdult status format episodes seasonYear averageScore
  title{english romaji} coverImage{large medium}`;

async function queryMedia(
  query: string,
  variables: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const response = await feedRequestJson<AniListPagePayload>(
    "https://graphql.anilist.co",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    },
    signal,
  );
  if (!response.ok) {
    throw new Error(`AniList request failed (${response.status}).`);
  }
  const json = response.data;
  if (json?.errors?.length) {
    throw new Error(json.errors[0].message);
  }
  return json?.data?.Page;
}

function feedItems(media: Media[]): FeedPageResult["items"] {
  const seen = new Set<number>();
  return media.flatMap((entry) => {
    if (!entry?.id || entry.isAdult || seen.has(entry.id)) return [];
    seen.add(entry.id);
    const kind = entry.format === "MOVIE" ? "movie" : "series";
    const remoteId = String(entry.id);
    const title = entry.title?.english || entry.title?.romaji || "Untitled";
    const item: ExternalListItem = {
      key: externalItemKey("anilist", kind, remoteId),
      service: "anilist",
      remoteId,
      malId: entry.idMal || undefined,
      kind,
      title,
      altTitle: entry.title?.romaji !== title ? entry.title?.romaji : undefined,
      poster: entry.coverImage?.large || entry.coverImage?.medium,
      year: entry.seasonYear,
      rating: entry.averageScore ? entry.averageScore / 10 : undefined,
      totalEpisodes: entry.episodes || undefined,
      url: `https://anilist.co/anime/${remoteId}`,
    };
    return [{ kind: "external" as const, key: item.key, item }];
  });
}

export async function fetchAniListPresetPage(
  preset: AniListPresetId,
  filters: FeedCatalogFilters | undefined,
  page: number,
  signal?: AbortSignal,
): Promise<FeedPageResult> {
  const sequels =
    preset === "seasonal_sequels" || preset === "upcoming_sequels";
  const variables: Record<string, unknown> = {
    perPage: sequels ? 30 : 20,
    sort: [filters?.sortBy || defaultAniListSort(preset)],
    genre: filters?.genre,
    seasonYear: filters?.year,
  };
  if (preset === "seasonal" || preset === "seasonal_sequels") {
    const current = getCurrentAnimeSeason();
    variables.season = filters?.season || current.season;
    variables.seasonYear =
      filters?.seasonYear || filters?.year || current.seasonYear;
  }
  if (preset === "next_season") Object.assign(variables, getNextAnimeSeason());
  if (preset === "upcoming" || preset === "upcoming_sequels") {
    variables.status = "NOT_YET_RELEASED";
  }
  if (preset === "airing") variables.status = "RELEASING";
  if (preset === "finished") variables.status = "FINISHED";
  if (preset === "movies") variables.formats = ["MOVIE"];
  if (preset === "tv") variables.formats = ["TV", "TV_SHORT"];

  const query = `query($page:Int,$perPage:Int,$sort:[MediaSort],$genre:String,$season:MediaSeason,$seasonYear:Int,$status:MediaStatus,$formats:[MediaFormat]){
    Page(page:$page,perPage:$perPage){
      pageInfo{hasNextPage}
      media(type:ANIME,isAdult:false,sort:$sort,genre:$genre,season:$season,seasonYear:$seasonYear,status:$status,format_in:$formats){
        ${FIELDS}
        ${sequels ? "relations{edges{relationType(version:2) node{type}}}" : ""}
      }
    }
  }`;

  for (let cursor = page; ; cursor += 1) {
    const data = await queryMedia(query, { ...variables, page: cursor }, signal);
    const media = data?.media ?? [];
    const matches = sequels
      ? media.filter(
          (entry) =>
            entry.status !== "CANCELLED" &&
            entry.relations?.edges?.some(
              (edge) =>
                edge.relationType === "PREQUEL" && edge.node?.type === "ANIME",
            ),
        )
      : media;
    const hasNextPage = Boolean(data?.pageInfo?.hasNextPage) && media.length > 0;
    if (matches.length || !hasNextPage) {
      return {
        page,
        items: feedItems(matches),
        hasNextPage,
        nextPage: cursor + 1,
      };
    }
  }
}

const SEQUEL_QUERY = `query($ids:[Int]){
  Page(page:1,perPage:50){
    media(type:ANIME,isAdult:false,id_in:$ids){
      id relations{edges{relationType(version:2) node{${FIELDS}}}}
    }
  }
}`;

export async function fetchMySequelsPage(
  list: ExternalListData,
  page: number,
  signal?: AbortSignal,
): Promise<FeedPageResult> {
  const entries = new Map(
    list.tabs.flatMap((tab) =>
      (tab.items ?? []).map((item) => [Number(item.remoteId), item] as const),
    ),
  );
  const parents = [...entries.values()]
    .filter((item) =>
      ["Watching", "Completed", "Rewatching"].includes(item.status ?? ""),
    )
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .map((item) => Number(item.remoteId));
  const batch = 30;
  for (let cursor = page; ; cursor += 1) {
    const ids = parents.slice((cursor - 1) * batch, cursor * batch);
    if (!ids.length) return { page, items: [], hasNextPage: false };
    const data = await queryMedia(SEQUEL_QUERY, { ids }, signal);
    const byId = new Map(data?.media?.map((entry) => [entry.id, entry]));
    const sequels = ids.flatMap((id) =>
      (byId.get(id)?.relations?.edges ?? []).flatMap((edge) => {
        const node = edge.node;
        if (
          edge.relationType !== "SEQUEL" ||
          node?.type !== "ANIME" ||
          node.isAdult !== false ||
          node.status === "CANCELLED"
        ) {
          return [];
        }
        const tracked = entries.get(node.id);
        return !tracked || tracked.status === "Plan to watch" ? [node] : [];
      }),
    );
    const items = feedItems(sequels);
    const hasNextPage = cursor * batch < parents.length;
    if (items.length || !hasNextPage) {
      return { items, page, hasNextPage, nextPage: cursor + 1 };
    }
  }
}

export async function fetchAniListMySequelsPage(
  page: number,
  signal?: AbortSignal,
): Promise<FeedPageResult> {
  const connection = await getTrackerConnection("anilist").catch(() => undefined);
  if (!connection) {
    throw new Error(
      supportsTrackerAccounts()
        ? "Connect AniList in Social & Tracking to view your sequels."
        : "Personal AniList catalogs require the installed desktop app.",
    );
  }
  const list = await fetchConnectedList("anilist", signal);
  return fetchMySequelsPage(list, page, signal);
}
