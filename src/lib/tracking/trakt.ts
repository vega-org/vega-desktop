import { withTrackerConnection, type TrackerConnection } from "./trackerAccounts";
import { requestTrackerJson, TrackerHttpError } from "./trackerAuth";
import { cacheStorage } from "../storage";
import { traktPoster } from "./traktPoster";
import { InvalidTrackingUpdate, validTrackerId, type ManualTracker, type ScrobbleEvent, type TrackingAction, type TrackingEpisode, type TrackingMatch, type TrackingTitle } from "./types";

type Media = {
  ids?: { trakt?: number; slug?: string; imdb?: string };
  images?: { poster?: string[] };
  title: string;
  year?: number;
  overview?: string;
};
type Result = { movie?: Media; show?: Media };
type Season = { number: number; episodes?: { number: number; completed: boolean }[] };
type ShowProgress = { seasons?: Season[]; aired?: number; next_episode?: { season: number; number: number } };
type SyncResult = { not_found?: Record<string, unknown[]> };

const segment = (kind: TrackingTitle["kind"]) => kind === "movie" ? "movies" : "shows";
const mediaType = (kind: TrackingTitle["kind"]) => kind === "movie" ? "movie" : "show";

function matchMedia(media: Media | undefined, kind: TrackingTitle["kind"]): TrackingMatch | undefined {
  const id = validTrackerId(media?.ids?.trakt);
  if (!id || typeof media?.title !== "string") return;
  const slug = media.ids?.slug;
  return {
    id, kind, title: media.title, year: media.year, overview: media.overview, poster: traktPoster(media),
    url: slug
      ? `https://trakt.tv/${segment(kind)}/${encodeURIComponent(slug)}`
      : `https://trakt.tv/search/trakt/${id}?id_type=${mediaType(kind)}`,
  };
}

function matchResults(results: Result[], kind: TrackingTitle["kind"]): TrackingMatch[] {
  return results.flatMap(item => matchMedia(item[mediaType(kind)], kind) ?? []);
}

function traktRequest<T>(connection: TrackerConnection, path: string, signal?: AbortSignal, body?: object): Promise<T> {
  return withTrackerConnection(connection, auth => requestTrackerJson<T>(`https://api.trakt.tv/${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      "trakt-api-key": auth.clientId,
      "trakt-api-version": "2",
      Authorization: `Bearer ${auth.token}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  }, auth.signal), signal);
}

async function sync(connection: TrackerConnection, action: string, body: object): Promise<void> {
  const result = await traktRequest<SyncResult>(connection, `sync/${action}`, undefined, body);
  if (Object.values(result?.not_found ?? {}).some(items => items.length)) {
    throw new InvalidTrackingUpdate("Trakt could not match the title or an episode.");
  }
}

async function showProgress(connection: TrackerConnection, id: string, signal?: AbortSignal): Promise<ShowProgress> {
  try {
    return await traktRequest<ShowProgress>(
      connection, `shows/${id}/progress/watched?specials=true&count_specials=true`, signal,
    );
  } catch (error) {
    if (error instanceof TrackerHttpError && error.status === 404) return {};
    throw error;
  }
}

function movieHistory(connection: TrackerConnection, id: string, signal?: AbortSignal) {
  return traktRequest<unknown[]>(connection, `users/me/history/movies/${id}?limit=1`, signal);
}

function ratingKey(connection: TrackerConnection, match: TrackingMatch) {
  return "tracking:trakt-rating:" + JSON.stringify([connection.name, match.kind, match.id]);
}

function displayedRating(connection: TrackerConnection, match: TrackingMatch, remote?: number): number | undefined {
  const key = ratingKey(connection, match);
  const local = cacheStorage.getNumber(key);
  if (local !== undefined && Math.round(local) === remote) return local;
  if (local !== undefined) cacheStorage.delete(key);
  return remote;
}

const episodeCache = new Map<string, { id?: string; title?: string }>();
const EPISODE_CACHE_LIMIT = 200;

async function lookupEpisode(
  connection: TrackerConnection,
  showId: string,
  episode: TrackingEpisode,
  signal?: AbortSignal,
): Promise<{ id?: string; title?: string } | undefined> {
  if (!Number.isSafeInteger(episode.season) || episode.season < 0 ||
      !Number.isSafeInteger(episode.episode) || episode.episode < 1) {
    return undefined;
  }
  const cacheKey = `${showId}:${episode.season}:${episode.episode}`;
  const cached = episodeCache.get(cacheKey);
  if (cached) return cached;
  try {
    const data = await traktRequest<{ ids?: { trakt?: number }; title?: string }>(
      connection,
      `shows/${showId}/seasons/${episode.season}/episodes/${episode.episode}`,
      signal,
    );
    const entry = {
      id: validTrackerId(data?.ids?.trakt),
      title: typeof data?.title === "string" && data.title.trim() ? data.title.trim() : undefined,
    };
    if (episodeCache.size >= EPISODE_CACHE_LIMIT) {
      const oldest = episodeCache.keys().next().value;
      if (oldest !== undefined) episodeCache.delete(oldest);
    }
    episodeCache.set(cacheKey, entry);
    return entry;
  } catch (error) {
    if (error instanceof TrackerHttpError && error.status === 404) return undefined;
    throw error;
  }
}

async function update(connection: TrackerConnection, match: TrackingMatch, action: TrackingAction) {
  const id = validTrackerId(match.id);
  if (!id) throw new Error("Invalid Trakt title.");
  const ids = { trakt: Number(id) };
  const items = segment(match.kind);
  switch (action.type) {
    case "movie":
      if (match.kind !== "movie") throw new Error("Choose an episode.");
      if (action.watched && (await movieHistory(connection, id)).length) return "unchanged" as const;
      return sync(connection, action.watched ? "history" : "history/remove", {
        movies: [{ ids, ...(action.watched ? { watched_at: action.at || new Date().toISOString() } : {}) }],
      });
    case "episodes": {
      if (match.kind !== "series" || action.episodes.length === 0) throw new Error("Choose an episode.");
      const bySeason = new Map<number, { number: number; watched_at?: string }[]>();
      const timestamp = action.watched ? action.at || new Date().toISOString() : undefined;
      // A retry after a partial batch should only mark episodes still unwatched.
      const current = action.watched ? await showProgress(connection, id) : undefined;
      for (const { season, episode } of action.episodes) {
        if (!Number.isSafeInteger(season) || season < 0 || !Number.isSafeInteger(episode) || episode < 1) {
          throw new Error("Choose a valid season and episode.");
        }
        if (current?.seasons?.some(item => item.number === season &&
          item.episodes?.some(value => value.number === episode && value.completed))) continue;
        const group = bySeason.get(season) ?? [];
        group.push({ number: episode, ...(timestamp ? { watched_at: timestamp } : {}) });
        bySeason.set(season, group);
      }
      if (!bySeason.size) return "unchanged" as const;
      const seasons = Array.from(bySeason, ([number, episodes]) => ({ number, episodes }));
      return sync(connection, action.watched ? "history" : "history/remove", { shows: [{ ids, seasons }] });
    }
    case "rating": {
      const rating = action.score;
      if (rating !== undefined && (!Number.isInteger(rating * 2) || rating < 1 || rating > 10)) {
        throw new Error("Choose a rating from 1 to 10 in half-point steps.");
      }
      const rounded = rating === undefined ? undefined : Math.round(rating);
      await sync(connection, rating === undefined ? "ratings/remove" : "ratings", { [items]: [{ ids, rating: rounded }] });
      if (rating !== undefined && rating !== rounded) cacheStorage.setNumber(ratingKey(connection, match), rating);
      else cacheStorage.delete(ratingKey(connection, match));
      return;
    }
    case "delete":
      return sync(connection, "history/remove", { [items]: [{ ids }] });
    default:
      throw new Error("Choose watched episodes to edit Trakt progress.");
  }
}

export const traktTracker: ManualTracker = {
  async byId(connection, id, kind, signal) {
    if (!validTrackerId(id)) return;
    try {
      return matchMedia(await traktRequest<Media>(connection, `${segment(kind)}/${id}?extended=full`, signal), kind);
    } catch (error) {
      if (!(error instanceof TrackerHttpError) || error.status !== 404) throw error;
    }
  },
  async lookup(connection, title, signal) {
    const type = mediaType(title.kind);
    const sources = [
      ["imdb", /^tt\d{1,16}$/.test(title.imdbId || "") ? title.imdbId : undefined],
      ["tmdb", validTrackerId(title.tmdbId)],
    ] as const;
    for (const [source, id] of sources) {
      if (!id) continue;
      const results = await traktRequest<Result[]>(connection, `search/${source}/${id}?type=${type}&extended=full,images`, signal);
      const found = matchResults(results, title.kind);
      if (found.length === 1) return found[0];
    }
  },
  async search(connection, title, query, page, signal) {
    const params = new URLSearchParams({ query, extended: "full,images", limit: "10", page: String(page) });
    return matchResults(await traktRequest<Result[]>(connection, `search/${mediaType(title.kind)}?${params}`, signal), title.kind);
  },
  async progress(connection, match, signal) {
    const id = validTrackerId(match.id);
    if (!id) throw new Error("Invalid Trakt title.");
    const type = mediaType(match.kind);
    const ratings = traktRequest<({ rating: number } & Result)[]>(connection, `sync/ratings/${segment(match.kind)}`, signal);
    if (match.kind === "movie") {
      const [history, entries] = await Promise.all([
        movieHistory(connection, id, signal), ratings,
      ]);
      const movieWatched = history.length > 0;
      return {
        movieWatched, count: Number(movieWatched), total: 1, watched: [], hasEntry: movieWatched,
        score: displayedRating(connection, match, entries.find(item => item[type]?.ids?.trakt === Number(id))?.rating),
      };
    }
    const [progress, entries] = await Promise.all([
      showProgress(connection, id, signal),
      ratings,
    ]);
    const seasons = progress.seasons?.length ? progress.seasons : await traktRequest<Season[]>(
      connection, `shows/${id}/seasons?extended=episodes`, signal,
    );
    const episodes = seasons.flatMap(season => (season.episodes ?? []).map(episode => ({
      season: season.number, episode: episode.number, completed: episode.completed,
    })));
    const watched = episodes.filter(item => item.completed);
    return {
      watched, count: watched.length, total: progress.aired || undefined, available: episodes,
      next: progress.next_episode && { season: progress.next_episode.season, episode: progress.next_episode.number },
      movieWatched: false, hasEntry: watched.length > 0,
      score: displayedRating(connection, match, entries.find(item => item[type]?.ids?.trakt === Number(id))?.rating),
    };
  },
  update,
  async episodeTitle(connection, match, episode, signal) {
    const id = validTrackerId(match.id);
    if (!id || match.kind !== "series") return undefined;
    return (await lookupEpisode(connection, id, episode, signal))?.title;
  },
  async scrobble(connection, match, episode, event: ScrobbleEvent, percent: number, signal?: AbortSignal) {
    const id = validTrackerId(match.id);
    if (!id) throw new Error("Invalid Trakt title.");
    const progress = Math.max(0, Math.min(100, Number.isFinite(percent) ? Math.round(percent * 100) / 100 : 0));
    if (match.kind === "movie") {
      await traktRequest(connection, `scrobble/${event}`, signal, {
        movie: { ids: { trakt: Number(id) } },
        progress,
      });
      return;
    }
    if (!episode) return;
    const resolved = await lookupEpisode(connection, id, episode, signal);
    if (!resolved?.id) return;
    await traktRequest(connection, `scrobble/${event}`, signal, {
      episode: { ids: { trakt: Number(resolved.id) } },
      progress,
    });
  },
};
