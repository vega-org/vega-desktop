import { isWatched as defaultIsWatched } from "../player/upNext";
import type { EpisodeLink } from "../providers/types";
import { completeEpisode, suggestEpisode } from "./episode";
import {
  animeCombined,
  animeServices,
  resolveManualMatch as defaultResolveManualMatch,
  savedMatch,
  withMappingScope,
  type Connections,
  type ManualChoice,
} from "./manualTracking";
import {
  belongsToShow,
  mappedEpisodes,
  mappedMatch,
  type MappedEpisode,
  type MappingRow,
} from "./mappings";
import {
  alwaysConfirm,
  automaticEnabled,
  confirmGuesses,
  titleEnabled,
  visibleFor,
} from "./preferences";
import { submit as defaultSubmit, type SubmitPlaybackUpdate } from "./queue";
import type { RatingCandidate } from "./ratingPrefetch";
import type { TrackerConnection } from "./trackerAccounts";
import { TRACKER_SERVICES, type TrackerId } from "./trackerAuth";
import type { EpisodeSuggestion, TrackingEpisode, TrackingMatch, TrackingTitle } from "./types";

type LookupState = "idle" | "matched" | "not_found" | "failed";

type ServiceState = {
  connection: TrackerConnection;
  match: TrackingMatch | undefined;
  lookupState: LookupState;
  episode?: TrackingEpisode;
  mapped: boolean;
  watchedSubmitted: boolean;
  confirm: boolean;
};

export interface CreatePlaybackOptions {
  connections: Connections;
  title: TrackingTitle;
  item: EpisodeLink;
  group?: string;
  rows?: readonly MappingRow[];
  submitUpdate?: (connection: TrackerConnection, update: SubmitPlaybackUpdate) => void;
  resolveMatch?: typeof defaultResolveManualMatch;
  watchedCheck?: (position: number, duration: number) => boolean;
  now?: () => string;
}

const isAnimeService = (service: TrackerId): service is "anilist" | "myanimelist" =>
  service === "anilist" || service === "myanimelist";

function hasLookupId(title: TrackingTitle, service: TrackerId): boolean {
  if (title.imdbId?.trim() || (title.tmdbId != null && String(title.tmdbId).trim())) return true;
  if (title.ids?.[service] != null && String(title.ids[service]).trim()) return true;
  if (service === "anilist" && title.ids?.myanimelist != null && String(title.ids.myanimelist).trim()) {
    return true;
  }
  return false;
}

export function createPlayback({
  connections,
  title,
  item,
  group,
  rows = [],
  submitUpdate = defaultSubmit,
  resolveMatch = defaultResolveManualMatch,
  watchedCheck = defaultIsWatched,
  now = () => new Date().toISOString(),
}: CreatePlaybackOptions) {
  const suggestion: EpisodeSuggestion = title.kind === "movie"
    ? { automatic: true }
    : suggestEpisode(item, group);
  const episode = completeEpisode(suggestion);
  const isAnime = Boolean(
    title.isAnime || title.ids?.anilist || title.ids?.myanimelist || rows.length > 0,
  );
  const metadata = isAnime ? { ...title, isAnime: true } : title;
  const mappings: Partial<Record<"anilist" | "myanimelist", MappedEpisode>> | undefined =
    mappedEpisodes(rows, title.kind, episode);
  const reviewTitle = mappings
    ? withMappingScope(
      title,
      episode
        ? [episode.season, mappings.anilist?.id ?? "", mappings.myanimelist?.id ?? ""].join(":")
        : "movie",
    )
    : title;

  const services: ServiceState[] = TRACKER_SERVICES
    .map(({ id }) => connections[id])
    .filter((connection): connection is TrackerConnection => {
      if (!connection) return false;
      const { service, name } = connection;
      if (!visibleFor(service, name, metadata, isAnime)) return false;
      if (!automaticEnabled(service, name)) return false;
      if (!titleEnabled(service, name, title)) return false;
      if (!episode && !suggestion.automatic && !confirmGuesses(service, name) && !alwaysConfirm(service, name)) return false;
      // Explicit user unlink suppresses automatic lookups and updates.
      if (savedMatch(connection, title) === null) return false;
      return true;
    })
    .map(connection => {
      const { service, name } = connection;
      const proposed = isAnimeService(service) ? mappings?.[service] : undefined;
      const original = savedMatch(connection, title) ?? undefined;
      const conflict = Boolean(
        proposed && original && proposed.id !== original.id && !belongsToShow(rows, service, original.id),
      );
      const mapped = conflict ? undefined : proposed;
      const override = isAnimeService(service) && mappings
        ? savedMatch(connection, reviewTitle) ?? undefined
        : undefined;
      const match = override || (mapped && isAnimeService(service) && mapped.id !== original?.id
        ? mappedMatch(title, service, mapped)
        : original);
      const cumulative = service !== "trakt";
      return {
        connection,
        episode: mapped && episode ? { season: 1, episode: mapped.episode } : episode,
        mapped: Boolean(mapped),
        confirm:
          alwaysConfirm(service, name) ||
          (!suggestion.automatic && confirmGuesses(service, name)) ||
          (mapped
            ? mapped.review || episode?.season === 0
            : cumulative && (Boolean(mappings) || Boolean(episode && episode.season !== 1))),
        match,
        lookupState: match ? "matched" : "idle",
        watchedSubmitted: false,
      };
    });

  const pair = services.filter(entry =>
    (animeServices as readonly TrackerId[]).includes(entry.connection.service),
  );
  const differentEpisodes =
    pair.length === 2 && pair[0].episode?.episode !== pair[1].episode?.episode;
  const reviewPair =
    pair.length === 2 &&
    animeCombined(connections) &&
    pair.some(entry => {
      const svc = entry.connection.service;
      return (
        entry.confirm ||
        !entry.match ||
        (differentEpisodes && (!suggestion.automatic || !isAnimeService(svc) || entry.match.id !== mappings?.[svc]?.id))
      );
    });
  if (reviewPair) {
    for (const entry of pair) entry.confirm = true;
  }

  let percent = 0;
  let completed = false;
  let playing = false;
  let started = false;
  let ended = false;
  const controller = new AbortController();

  function report(action: "start" | "pause" | "watched", onlyScrobble = false) {
    for (const entry of services) {
      const { connection, match, lookupState, episode: reported } = entry;
      // Even the first anime scrobble can change the remote status to Watching.
      if (entry.confirm) continue;
      const animeList = connection.service !== "trakt";
      if (animeList && action !== "watched") {
        if (onlyScrobble) continue;
        if (
          action === "start" &&
          !started &&
          match &&
          (!mappings || entry.mapped) &&
          (entry.mapped || (suggestion.season ?? 1) === 1)
        ) {
          submitUpdate(connection, {
            title,
            match,
            action,
            percent,
            at: now(),
            episode: suggestion.automatic ? reported : undefined,
          });
        }
        continue;
      }
      if (!suggestion.automatic && action !== "watched") continue;
      if (action === "watched") {
        if (entry.watchedSubmitted) continue;
        if (match || lookupState === "failed") {
          entry.watchedSubmitted = true;
          submitUpdate(connection, {
            title,
            episode: reported,
            match,
            action: "watched",
            percent,
            at: now(),
          });
        }
        continue;
      }
      if (!match) continue;
      submitUpdate(connection, {
        title,
        episode: reported,
        match,
        action,
        percent,
        at: now(),
      });
    }
  }

  function resolve() {
    for (const entry of services) {
      if (entry.confirm || entry.match || entry.lookupState !== "idle") continue;
      if (!hasLookupId(title, entry.connection.service)) continue;
      const { connection } = entry;
      resolveMatch(connection, title, rows, episode, controller.signal)
        .then(match => {
          if (ended || controller.signal.aborted) return;
          if (!match) {
            entry.lookupState = "not_found";
            return;
          }
          entry.match = match;
          entry.lookupState = "matched";
          if (completed) {
            if (!entry.watchedSubmitted) {
              entry.watchedSubmitted = true;
              submitUpdate(connection, {
                title,
                episode: entry.episode,
                match,
                action: "watched",
                percent,
                at: now(),
              });
            }
            return;
          }
          if (!suggestion.automatic) return;
          if (connection.service !== "trakt" && !playing) return;
          const action = playing ? "start" : "pause";
          submitUpdate(connection, {
            title,
            episode: entry.episode,
            match,
            action,
            percent,
            at: now(),
          });
        })
        .catch(() => {
          if (ended || controller.signal.aborted) return;
          entry.lookupState = "failed";
          if (completed && !entry.watchedSubmitted) {
            entry.watchedSubmitted = true;
            submitUpdate(connection, {
              title,
              episode: entry.episode,
              action: "watched",
              percent,
              at: now(),
            });
          }
        });
    }
  }

  function pause() {
    if (!playing || ended || completed) return;
    playing = false;
    report("pause");
  }

  function shouldPrompt(entry: ServiceState): boolean {
    return completed && (entry.confirm || (!entry.match && entry.lookupState !== "failed"));
  }

  function shouldRate(entry: ServiceState): boolean {
    return (
      completed &&
      Boolean(entry.match) &&
      (title.kind === "movie" || Boolean(entry.episode)) &&
      !shouldPrompt(entry)
    );
  }

  return {
    title,
    suggestion,
    percent: () => percent,
    promptFor(choice: ManualChoice) {
      const targetServices: readonly TrackerId[] = choice === "combined" ? animeServices : [choice];
      const matchedEntries = services.filter(entry => targetServices.includes(entry.connection.service));
      const episodeByService: Partial<Record<TrackerId, TrackingEpisode>> = {};
      const matchByService: Partial<Record<TrackerId, TrackingMatch>> = {};
      for (const entry of matchedEntries) {
        if (entry.episode) episodeByService[entry.connection.service] = entry.episode;
        if (entry.match) matchByService[entry.connection.service] = entry.match;
      }
      if (!mappings || choice === "trakt") {
        return {
          title,
          suggestion,
          connections: matchedEntries.map(entry => entry.connection),
          mappings,
          episodeByService,
          matchByService,
        };
      }
      const promptSuggestion = choice === "combined" && differentEpisodes
        ? { ...suggestion, episode: undefined }
        : matchedEntries[0]?.mapped && matchedEntries[0]?.episode
          ? { ...suggestion, ...matchedEntries[0].episode }
          : suggestion;
      return {
        title: reviewTitle,
        suggestion: promptSuggestion,
        connections: matchedEntries.map(entry => entry.connection),
        mappings,
        episodeByService,
        matchByService,
      };
    },
    needsConfirmation() {
      return !ended && services.some(shouldPrompt);
    },
    needsRatingPrompt() {
      return !ended && services.some(shouldRate);
    },
    ratingTrackers(): TrackerConnection[] {
      return services.filter(shouldRate).map(entry => entry.connection);
    },
    ratingCandidates(): RatingCandidate[] {
      return services
        .filter(entry => Boolean(entry.match) && (title.kind === "movie" || Boolean(entry.episode)))
        .map(entry => ({
          connection: entry.connection,
          match: entry.match!,
          episode: entry.episode,
        }));
    },
    progress(position: number, duration: number) {
      if (
        !services.length ||
        completed ||
        ended ||
        !Number.isFinite(position) ||
        !Number.isFinite(duration) ||
        duration <= 0 ||
        position <= 0
      ) {
        return;
      }
      percent = Math.min(100, (position / duration) * 100);
      completed = watchedCheck(position, duration);
      if (completed) report("watched");
      else if (!started) report("start");
      if (!started) {
        playing = true;
        resolve();
      }
      started = true;
      return completed;
    },
    pause,
    resume() {
      if (started && !ended && !playing && !completed) {
        playing = true;
        report("start");
      }
    },
    seek(position: number, duration: number) {
      if (
        !started ||
        ended ||
        completed ||
        !Number.isFinite(position) ||
        position < 0 ||
        !Number.isFinite(duration) ||
        duration <= 0
      ) {
        return;
      }
      const nextPercent = Math.min(100, (position / duration) * 100);
      const moved = Math.abs(nextPercent - percent);
      percent = nextPercent;
      if (playing && moved >= 1) {
        report("start", true);
      }
    },
    finish(): TrackerConnection[] {
      if (ended) return [];
      pause();
      ended = true;
      controller.abort();
      return services.filter(shouldPrompt).map(entry => entry.connection);
    },
  };
}
