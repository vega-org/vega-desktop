import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { EpisodeLink } from "../../lib/providers/types";
import {
  animeCombined,
  animeServices,
  trackingConnections,
  type Connections,
  type ManualChoice,
} from "../../lib/tracking/manualTracking";
import { loadMappingRows, type MappingRow } from "../../lib/tracking/mappings";
import { createPlayback } from "../../lib/tracking/playback";
import { cachedRatingDecision, prefetchRating } from "../../lib/tracking/ratingPrefetch";
import type { TrackerConnection } from "../../lib/tracking/trackerAccounts";
import type { TrackerId } from "../../lib/tracking/trackerAuth";
import type { TrackingTitle } from "../../lib/tracking/types";
import { PlaybackTrackingPrompt } from "./PlaybackTrackingPrompt";

type Session = ReturnType<typeof createPlayback>;
type WaitingPrompt = { choice: ManualChoice; mode: "confirm" | "rate" };
type BufferedState = { position: number; duration: number; paused: boolean };

function groupChoices(
  connections: Connections,
  prompts: readonly TrackerConnection[],
): ManualChoice[] {
  const services = prompts.map(conn => conn.service);
  if (animeCombined(connections) && animeServices.every(service => services.includes(service))) {
    const ordered: ManualChoice[] = [];
    if (services.includes("trakt")) ordered.push("trakt");
    ordered.push("combined");
    return ordered;
  }
  return services;
}

function pendingRatings(
  session: Session | undefined,
  client: ReturnType<typeof useQueryClient>,
  connections: Connections,
): TrackerConnection[] {
  const prompts = session?.ratingTrackers() ?? [];
  if (!session || !prompts.length) return [];
  const decisions = new Map<TrackerId, "show" | "skip" | "unknown">();
  for (const candidate of session.ratingCandidates()) {
    decisions.set(
      candidate.connection.service,
      cachedRatingDecision(client, session.title.kind, candidate),
    );
  }
  const skip = (service: TrackerId) => decisions.get(service) === "skip";
  const paired =
    animeCombined(connections) &&
    animeServices.every(service => prompts.some(conn => conn.service === service));
  return prompts.filter(conn =>
    paired && (animeServices as readonly TrackerId[]).includes(conn.service)
      ? !animeServices.every(skip)
      : !skip(conn.service),
  );
}

export function usePlaybackTracking({
  title,
  item,
  group,
  disabled,
  pausePlayer,
}: {
  title?: TrackingTitle;
  item?: EpisodeLink;
  group?: string;
  disabled: boolean;
  pausePlayer: () => void;
}) {
  const client = useQueryClient();
  const [loaded, setLoaded] = useState<{
    scope: string;
    connections: Connections;
    rows: MappingRow[];
  }>();
  const [waiting, setWaiting] = useState<WaitingPrompt[]>([]);
  const waitingRef = useRef<WaitingPrompt[]>([]);
  waitingRef.current = waiting;
  const continuation = useRef<(() => void) | undefined>(undefined);
  const pauseRef = useRef(pausePlayer);
  pauseRef.current = pausePlayer;
  const prefetched = useRef(new Set<string>());
  const bufferedRef = useRef<BufferedState>({ position: 0, duration: 0, paused: true });

  const titleScope = title?.scope;
  const titleKind = title?.kind;
  const titleImdb = title?.imdbId;
  const titleTmdb = title?.tmdbId;

  useEffect(() => {
    if (disabled || !title || !titleScope) {
      setLoaded(undefined);
      return;
    }
    let active = true;
    const controller = new AbortController();
    void (async () => {
      try {
        const connections = await trackingConnections();
        if (!active) return;
        const hasAnime = Boolean(connections.anilist || connections.myanimelist);
        const rows = hasAnime && (titleImdb || titleTmdb)
          ? await loadMappingRows(title, controller.signal).catch(() => [])
          : [];
        if (!active) return;
        setLoaded({ scope: titleScope, connections, rows });
      } catch {
        if (active) setLoaded(undefined);
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [disabled, titleScope, titleKind, titleImdb, titleTmdb]);

  const connections = loaded && loaded.scope === titleScope ? loaded.connections : undefined;
  const rows = loaded && loaded.scope === titleScope ? loaded.rows : undefined;
  const connectionsKey = connections
    ? (["trakt", "anilist", "myanimelist"] as const)
      .map(id => connections[id] ? `${id}:${connections[id]!.name}:${connections[id]!.revision}` : "")
      .join("|")
    : "";

  const itemId = item?.id;
  const itemLink = item?.link;
  const itemSourceLink = item?.sourceLink;
  const itemTitle = item?.title;
  const itemSeason = item?.seasonNumber;
  const itemEpisode = item?.episodeNumber;

  const session = useMemo(() => {
    if (disabled || !title || !connections || itemLink == null || itemTitle == null) {
      return undefined;
    }
    return createPlayback({
      connections,
      title,
      item: {
        id: itemId,
        link: itemLink,
        sourceLink: itemSourceLink,
        title: itemTitle,
        seasonNumber: itemSeason,
        episodeNumber: itemEpisode,
      },
      group,
      rows,
    });
  }, [
    disabled,
    titleScope,
    title?.title,
    titleKind,
    title?.isAnime,
    titleImdb,
    titleTmdb,
    connectionsKey,
    itemId,
    itemLink,
    itemSourceLink,
    itemTitle,
    itemSeason,
    itemEpisode,
    group,
    rows,
  ]);

  const prefetch = useCallback((target: Session | undefined) => {
    if (!target) return;
    for (const candidate of target.ratingCandidates()) {
      const key = `${candidate.connection.service}:${candidate.connection.name}:${candidate.match.id}`;
      if (prefetched.current.has(key)) continue;
      prefetched.current.add(key);
      void prefetchRating(client, target.title, candidate).catch(() => {});
    }
  }, [client]);

  useEffect(() => {
    bufferedRef.current = { position: 0, duration: 0, paused: true };
  }, [titleScope, itemId, itemLink, itemSourceLink, itemTitle, itemSeason, itemEpisode, group]);

  useEffect(() => {
    prefetched.current = new Set();
    if (!session) return;
    const latest = bufferedRef.current;
    if (latest.position > 0 && latest.duration > 0) {
      session.progress(latest.position, latest.duration);
      prefetch(session);
      if (latest.paused) session.pause();
    }
    return () => {
      session.finish();
    };
  }, [session, prefetch]);

  const progress = useCallback((position: number, duration: number) => {
    bufferedRef.current.position = position;
    bufferedRef.current.duration = duration;
    if (!session) return;
    session.progress(position, duration);
    prefetch(session);
  }, [session, prefetch]);

  const pause = useCallback(() => {
    bufferedRef.current.paused = true;
    session?.pause();
  }, [session]);

  const resume = useCallback(() => {
    bufferedRef.current.paused = false;
    session?.resume();
  }, [session]);

  const seek = useCallback((position: number, duration: number) => {
    bufferedRef.current.position = position;
    bufferedRef.current.duration = duration;
    session?.seek(position, duration);
  }, [session]);

  const leave = useCallback((proceed: () => void) => {
    if (continuation.current) return;
    const confirmPrompts = session?.finish() ?? [];
    const ratePrompts = connections ? pendingRatings(session, client, connections) : [];
    if (!confirmPrompts.length && !ratePrompts.length) {
      proceed();
      return;
    }
    continuation.current = proceed;
    pauseRef.current();
    setWaiting([
      ...groupChoices(connections ?? {}, confirmPrompts).map(choice => ({ choice, mode: "confirm" as const })),
      ...groupChoices(connections ?? {}, ratePrompts).map(choice => ({ choice, mode: "rate" as const })),
    ]);
  }, [session, connections, client]);

  const closePrompt = useCallback(() => {
    const currentWaiting = waitingRef.current;
    if (currentWaiting.length > 1) {
      const next = currentWaiting.slice(1);
      waitingRef.current = next;
      setWaiting(next);
      return;
    }
    const proceed = continuation.current;
    continuation.current = undefined;
    waitingRef.current = [];
    setWaiting([]);
    if (proceed) queueMicrotask(proceed);
  }, []);

  const current = waiting[0];
  const promptData = session && current ? session.promptFor(current.choice) : undefined;
  const dialog = session && current && promptData && promptData.connections.length > 0 ? (
    <PlaybackTrackingPrompt
      key={`${current.choice}:${current.mode}:${titleScope ?? ""}:${itemLink ?? ""}`}
      choice={current.choice}
      mode={current.mode}
      title={promptData.title}
      suggestion={promptData.suggestion}
      connections={promptData.connections}
      initialMatches={promptData.matchByService}
      initialEpisodes={promptData.episodeByService}
      percent={session.percent()}
      onClose={closePrompt}
    />
  ) : null;

  return {
    progress,
    pause,
    resume,
    seek,
    leave,
    isPromptOpen: waiting.length > 0,
    dialog,
  };
}
