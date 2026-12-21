import type { QueryClient } from "@tanstack/react-query";
import { isLastEpisode } from "./episode";
import { trackerFor } from "./manualTracking";
import type { TrackerConnection } from "./trackerAccounts";
import type { TrackingEpisode, TrackingMatch, TrackingProgress, TrackingTitle } from "./types";

export type RatingCandidate = {
  connection: TrackerConnection;
  match: TrackingMatch;
  episode?: TrackingEpisode;
};

export const playbackProgressKey = (connection: TrackerConnection, match: TrackingMatch) => [
  "tracking",
  connection.service,
  connection.name,
  connection.revision,
  "progress",
  match.kind,
  match.id,
];

const PROGRESS_STALE_MS = 60_000;
const KEEP_MS = 30 * 60_000;

export async function prefetchRating(
  client: QueryClient,
  _title: TrackingTitle,
  candidate: RatingCandidate,
): Promise<TrackingProgress> {
  const { connection, match } = candidate;
  return client.fetchQuery({
    queryKey: playbackProgressKey(connection, match),
    queryFn: ({ signal }) => trackerFor(connection.service).progress(connection, match, signal),
    staleTime: PROGRESS_STALE_MS,
    gcTime: KEEP_MS,
    retry: false,
  });
}

export function cachedRatingDecision(
  client: QueryClient,
  kind: TrackingTitle["kind"],
  candidate: RatingCandidate,
): "show" | "skip" | "unknown" {
  const { connection, match, episode } = candidate;
  const progress = client.getQueryData<TrackingProgress>(playbackProgressKey(connection, match));
  if (!progress) return "unknown";
  if (kind === "series" && !isLastEpisode(episode, progress, connection.service !== "trakt")) {
    return "skip";
  }
  if (progress.score !== undefined && progress.score > 0) return "skip";
  return "show";
}
