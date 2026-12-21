import { withTrackerConnection, type TrackerConnection } from "./trackerAccounts";
import { requestTrackerJson, TrackerHttpError } from "./trackerAuth";
import {
  InvalidTrackingUpdate,
  LIST_STATUSES,
  validTrackerId,
  type ListStatus,
  type ManualTracker,
  type TrackingMatch,
  type TrackingProgress,
  type TrackingTitle,
} from "./types";

const aniStatuses: Record<ListStatus, string> = {
  Watching: "CURRENT", Completed: "COMPLETED", "On hold": "PAUSED",
  Dropped: "DROPPED", "Plan to watch": "PLANNING", Rewatching: "REPEATING",
};
const malStatuses: Record<ListStatus, string> = {
  Watching: "watching", Completed: "completed", "On hold": "on_hold",
  Dropped: "dropped", "Plan to watch": "plan_to_watch", Rewatching: "watching",
};

type AniTitle = {
  id: number;
  idMal?: number;
  title: { romaji?: string; english?: string };
  seasonYear?: number;
  description?: string;
  isAdult?: boolean;
  coverImage?: { medium?: string; large?: string };
  episodes?: number;
  mediaListEntry?: { id: number; status: string; progress: number; score?: number };
};
type MalTitle = {
  id: number;
  title: string;
  start_date?: string;
  synopsis?: string;
  main_picture?: { medium?: string; large?: string };
  media_type?: string;
  num_episodes?: number;
  my_list_status?: { status: string; is_rewatching?: boolean; num_episodes_watched: number; score?: number };
};

const mediaFields = "id idMal title{english romaji} seasonYear description(asHtml:false) isAdult coverImage{medium}";
const malFields = "media_type,start_date,synopsis,main_picture";
const malBase = "https://api.myanimelist.net/v2/";

function graph<T>(
  connection: TrackerConnection,
  query: string,
  variables: object,
  signal?: AbortSignal,
): Promise<T> {
  return withTrackerConnection(connection, async auth => {
    const result = await requestTrackerJson<{ data?: T; errors?: unknown[] }>("https://graphql.anilist.co", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.token}` },
      body: JSON.stringify({ query, variables }),
    }, auth.signal);
    if (result?.errors?.length || !result?.data) throw new Error("AniList could not complete the request.");
    return result.data;
  }, signal);
}

function mal<T>(
  connection: TrackerConnection,
  path: string,
  { method = "GET", fields, signal }: { method?: string; fields?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<T> {
  return withTrackerConnection(connection, auth => requestTrackerJson<T>(malBase + path, {
    method,
    headers: {
      Authorization: `Bearer ${auth.token}`,
      ...(fields ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
    },
    body: fields ? new URLSearchParams(fields).toString() : undefined,
  }, auth.signal, method !== "DELETE"), signal);
}

function aniMatch(media: AniTitle | undefined, kind: TrackingTitle["kind"]): TrackingMatch | undefined {
  const id = validTrackerId(media?.id);
  const title = media?.title?.english || media?.title?.romaji;
  if (!id || !title || media?.isAdult) return;
  return { id, kind, title, year: media?.seasonYear, malId: validTrackerId(media?.idMal), poster: media?.coverImage?.medium,
    overview: media?.description?.replace(/<[^>]*>/g, "").slice(0, 300), url: `https://anilist.co/anime/${id}` };
}

function malMatch(media: MalTitle | undefined, kind: TrackingTitle["kind"]): TrackingMatch | undefined {
  const id = validTrackerId(media?.id);
  if (!id || typeof media?.title !== "string") return;
  return {
    id, kind, title: media.title, year: Number(media.start_date?.slice(0, 4)) || undefined, poster: media.main_picture?.medium,
    overview: media.synopsis?.slice(0, 300), url: `https://myanimelist.net/anime/${id}`,
  };
}

function countOf(value: number | undefined) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export async function findAniListFromMal(
  connection: TrackerConnection,
  malId: string,
  kind: TrackingTitle["kind"],
  signal?: AbortSignal,
): Promise<TrackingMatch | undefined> {
  if (!validTrackerId(malId)) return;
  try {
    const { Media } = await graph<{ Media?: AniTitle }>(connection,
      `query($id:Int!){Media(idMal:$id,type:ANIME){${mediaFields}}}`,
      { id: Number(malId) }, signal);
    return aniMatch(Media, kind);
  } catch (error) {
    if (!(error instanceof TrackerHttpError) || error.status !== 404) throw error;
  }
}

async function progress(connection: TrackerConnection, match: TrackingMatch, signal?: AbortSignal): Promise<TrackingProgress> {
  if (!validTrackerId(match.id)) throw new Error("Invalid anime title.");
  if (connection.service === "anilist") {
    const { Media } = await graph<{ Media: AniTitle }>(connection,
      "query($id:Int!){Media(id:$id,type:ANIME){episodes mediaListEntry{id status progress score(format:POINT_10_DECIMAL)}}}",
      { id: Number(match.id) }, signal);
    const entry = Media.mediaListEntry;
    const count = countOf(entry?.progress);
    return {
      count, total: countOf(Media.episodes) || undefined, watched: [],
      status: LIST_STATUSES.find(status => aniStatuses[status] === entry?.status),
      score: entry?.score || undefined, movieWatched: count > 0, hasEntry: Boolean(entry),
    };
  }
  const media = await mal<MalTitle>(connection, `anime/${match.id}?fields=num_episodes,my_list_status`, { signal });
  const entry = media.my_list_status;
  const count = countOf(entry?.num_episodes_watched);
  return {
    count, total: countOf(media.num_episodes) || undefined, watched: [],
    status: entry?.is_rewatching ? "Rewatching" : LIST_STATUSES.find(status => malStatuses[status] === entry?.status),
    score: entry?.score || undefined, movieWatched: count > 0, hasEntry: Boolean(entry),
  };
}

async function updateProgress(connection: TrackerConnection, id: string, status: ListStatus, count?: number) {
  if (connection.service === "anilist") {
    await graph(connection,
      "mutation($id:Int!,$progress:Int,$status:MediaListStatus!){SaveMediaListEntry(mediaId:$id,progress:$progress,status:$status){id}}",
      { id: Number(id), progress: count, status: aniStatuses[status] });
  } else {
    await mal(connection, `anime/${id}/my_list_status`, {
      method: "PATCH",
      fields: {
        ...(count === undefined ? {} : { num_watched_episodes: String(count) }),
        status: malStatuses[status], is_rewatching: String(status === "Rewatching"),
      },
    });
  }
}

async function deleteEntry(connection: TrackerConnection, id: string) {
  if (connection.service === "anilist") {
    const { Media } = await graph<{ Media: AniTitle }>(connection,
      "query($id:Int!){Media(id:$id,type:ANIME){mediaListEntry{id}}}", { id: Number(id) });
    const entryId = Media.mediaListEntry?.id;
    if (!entryId) return;
    const response = await graph<{ DeleteMediaListEntry?: { deleted: boolean } }>(connection,
      "mutation($id:Int!){DeleteMediaListEntry(id:$id){deleted}}", { id: entryId });
    if (!response.DeleteMediaListEntry?.deleted) throw new Error("AniList could not delete the entry.");
  } else {
    try {
      await mal(connection, `anime/${id}/my_list_status`, { method: "DELETE" });
    } catch (error) {
      if (!(error instanceof TrackerHttpError) || error.status !== 404) throw error;
    }
  }
}

export const animeTracker: ManualTracker = {
  async byId(connection, id, kind, signal) {
    if (!validTrackerId(id)) return;
    try {
      if (connection.service === "anilist") {
        const { Media } = await graph<{ Media?: AniTitle }>(connection,
          `query($id:Int!){Media(id:$id,type:ANIME){${mediaFields}}}`, { id: Number(id) }, signal);
        return aniMatch(Media, kind);
      }
      return malMatch(await mal<MalTitle>(connection, `anime/${id}?fields=${malFields}`, { signal }), kind);
    } catch (error) {
      if (!(error instanceof TrackerHttpError) || error.status !== 404) throw error;
    }
  },
  async lookup(connection, title, signal) {
    const id = validTrackerId(title.ids?.[connection.service]);
    if (id) return animeTracker.byId(connection, id, title.kind, signal);
    const malId = validTrackerId(title.ids?.myanimelist);
    if (connection.service === "anilist" && malId) return findAniListFromMal(connection, malId, title.kind, signal);
  },
  async search(connection, title, query, page, signal) {
    if (connection.service === "anilist") {
      const { Page } = await graph<{ Page: { media: AniTitle[] } }>(connection,
        `query($q:String!,$page:Int!){Page(page:$page,perPage:10){media(search:$q,type:ANIME,isAdult:false,${
          title.kind === "movie" ? "format:MOVIE" : "format_not:MOVIE"
        }){${mediaFields}}}}`, { q: query, page }, signal);
      return Page.media.flatMap(media => aniMatch(media, title.kind) ?? []);
    }
    const params = new URLSearchParams({
      q: query, limit: "10", offset: String((page - 1) * 10), fields: malFields, nsfw: "false",
    });
    const response = await mal<{ data: { node: MalTitle }[] }>(connection, `anime?${params}`, { signal });
    return response.data.flatMap(({ node }) => malMatch(node, title.kind) ?? []);
  },
  progress,
  async update(connection, match, action) {
    const id = validTrackerId(match.id);
    if (!id) throw new Error("Invalid anime title.");
    if (action.type === "delete") return deleteEntry(connection, id);
    if (action.type === "rating") {
      const score = action.score ?? 0;
      const scale = connection.service === "anilist" ? 10 : 1;
      if (!Number.isInteger(score * scale) || score < 0 || score > 10) throw new Error("Choose a valid rating.");
      if (connection.service === "anilist") {
        await graph(connection, "mutation($id:Int!,$score:Int!){SaveMediaListEntry(mediaId:$id,scoreRaw:$score){id}}",
          { id: Number(id), score: Math.round(score * 10) });
      } else {
        await mal(connection, `anime/${id}/my_list_status`, { method: "PATCH", fields: { score: String(score) } });
      }
      return;
    }
    const state = await progress(connection, match);
    if (action.type === "status") {
      const count = action.status === "Completed" ? state.total ?? (match.kind === "movie" ? 1 : undefined) : undefined;
      return updateProgress(connection, id, action.status, count);
    }
    if (action.type !== "progress" && action.type !== "movie") throw new Error("Enter the total episodes watched.");
    if (action.type === "movie" && match.kind !== "movie") throw new Error("Enter the total episodes watched.");
    const next = action.type === "movie" ? (action.watched ? state.total || 1 : 0) : action.count;
    if (action.automatic) {
      if (!Number.isSafeInteger(next) || next < 1 || (state.total && next > state.total)) {
        throw new InvalidTrackingUpdate("Enter an episode count within this entry’s range.");
      }
      if (action.type === "movie" && state.movieWatched) {
        if (state.status === "Completed") return "unchanged";
        return updateProgress(connection, id, "Completed", state.total || 1);
      }
      if (action.type === "progress" && next <= state.count) {
        if (state.total && next === state.total && state.status !== "Completed") {
          return updateProgress(connection, id, "Completed", undefined);
        }
        return "unchanged";
      }
    }
    if (!Number.isSafeInteger(next) || next < 0 || next > (state.total ?? 100_000)) {
      throw new InvalidTrackingUpdate("Enter an episode count within this entry’s range.");
    }
    if (action.type === "progress" && next === state.count) return "unchanged";
    const completed = Boolean(next && (match.kind === "movie" || next === state.total));
    const status = completed ? "Completed" : !next ? "Plan to watch" : state.status === "Rewatching" ? "Rewatching" : "Watching";
    await updateProgress(connection, id, status, next);
  },
  async scrobble(connection, match, episode, event, _percent, signal) {
    if (event !== "start") return;
    const id = validTrackerId(match.id);
    if (!id) throw new Error("Invalid anime title.");
    const state = await progress(connection, match, signal);
    if (state.status === "Completed" || state.status === "Watching" || state.status === "Rewatching") return;
    if (state.total && (state.count >= state.total || (episode && episode.episode > state.total))) return;
    await updateProgress(connection, id, "Watching", undefined);
  },
};
