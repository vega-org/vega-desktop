import { useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useDialogFocusBoundary } from "../../lib/hooks/useDialogFocusBoundary";
import { findAniListFromMal } from "../../lib/tracking/anime";
import { isLastEpisode } from "../../lib/tracking/episode";
import {
  applyTrackingWrites,
  saveMatch,
  serviceName,
  trackerFor,
  type ManualChoice,
  type TrackingWrite,
} from "../../lib/tracking/manualTracking";
import { submit } from "../../lib/tracking/queue";
import { playbackProgressKey } from "../../lib/tracking/ratingPrefetch";
import type { TrackerConnection } from "../../lib/tracking/trackerAccounts";
import type { TrackerId } from "../../lib/tracking/trackerAuth";
import type {
  EpisodeSuggestion,
  TrackingEpisode,
  TrackingMatch,
  TrackingProgress,
  TrackingTitle,
} from "../../lib/tracking/types";
import { FocusableButton } from "../layout/FocusableButton";
import { TrackingMatchSearch } from "./TrackingMatchSearch";
import "./TrackingDialog.css";

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : "The tracker could not complete the action.";

const parsePositive = (value: string, min: number): number | undefined =>
  /^\d{1,6}$/.test(value) && Number(value) >= min ? Number(value) : undefined;

const choiceLabel = (choice: ManualChoice) =>
  choice === "combined" ? "MAL & AniList" : serviceName(choice);

function canOfferRating(
  connection: TrackerConnection,
  title: TrackingTitle,
  episode: TrackingEpisode | undefined,
  progress: TrackingProgress | undefined,
): boolean {
  if (!progress) return false;
  if (progress.score !== undefined && progress.score > 0) return false;
  if (title.kind === "movie") return true;
  return isLastEpisode(episode, progress, connection.service !== "trakt");
}

export interface PlaybackTrackingPromptProps {
  choice: ManualChoice;
  mode: "confirm" | "rate";
  title: TrackingTitle;
  suggestion: EpisodeSuggestion;
  connections: TrackerConnection[];
  initialMatches: Partial<Record<TrackerId, TrackingMatch>>;
  initialEpisodes: Partial<Record<TrackerId, TrackingEpisode>>;
  percent: number;
  onClose: () => void;
}

export function PlaybackTrackingPrompt({
  choice,
  mode,
  title,
  suggestion,
  connections,
  initialMatches,
  initialEpisodes,
  percent,
  onClose,
}: PlaybackTrackingPromptProps) {
  const client = useQueryClient();
  const [matches, setMatches] = useState<Partial<Record<TrackerId, TrackingMatch>>>(initialMatches);
  const [searching, setSearching] = useState<TrackerId>();
  const [seasonText, setSeasonText] = useState(
    String(suggestion.season ?? initialEpisodes.trakt?.season ?? 1),
  );
  const [episodeText, setEpisodeText] = useState(() =>
    suggestion.episode !== undefined ? String(suggestion.episode) : "",
  );
  const [splitEpisodes, setSplitEpisodes] = useState<Record<string, string>>(() => {
    const map: Record<string, string> = {};
    for (const conn of connections) {
      const ep = initialEpisodes[conn.service]?.episode ?? suggestion.episode;
      map[conn.service] = ep !== undefined ? String(ep) : "";
    }
    return map;
  });
  const [rating, setRating] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [failedRatings, setFailedRatings] = useState<TrackingWrite[]>([]);
  const closedRef = useRef(false);

  const series = title.kind === "series";
  const combined = choice === "combined" && connections.length === 2;
  const isTrakt = choice === "trakt";
  const hasSeparateAnimeNumbers =
    combined &&
    series &&
    initialEpisodes.anilist?.episode !== undefined &&
    initialEpisodes.myanimelist?.episode !== undefined &&
    initialEpisodes.anilist.episode !== initialEpisodes.myanimelist.episode;
  const hasMal = connections.some(conn => conn.service === "myanimelist");

  const progressQueries = useQueries({
    queries: connections.map(conn => {
      const match = matches[conn.service];
      return {
        queryKey: match ? playbackProgressKey(conn, match) : ["tracking-empty", conn.service],
        queryFn: ({ signal }: { signal: AbortSignal }) =>
          trackerFor(conn.service).progress(conn, match!, signal),
        enabled: Boolean(match),
        staleTime: 60_000,
        gcTime: 30 * 60_000,
        retry: false,
      };
    }),
  });

  const resolvedEpisodes = useMemo<Partial<Record<TrackerId, TrackingEpisode>>>(() => {
    const out: Partial<Record<TrackerId, TrackingEpisode>> = {};
    if (!series) return out;
    if (isTrakt) {
      const s = parsePositive(seasonText, 0);
      const e = parsePositive(episodeText, 1);
      if (s !== undefined && e !== undefined) out.trakt = { season: s, episode: e };
      return out;
    }
    for (const conn of connections) {
      const raw = hasSeparateAnimeNumbers ? splitEpisodes[conn.service] ?? "" : episodeText;
      const e = parsePositive(raw, 1);
      if (e !== undefined) out[conn.service] = { season: 1, episode: e };
    }
    return out;
  }, [series, isTrakt, seasonText, episodeText, hasSeparateAnimeNumbers, splitEpisodes, connections]);

  const traktMatch = isTrakt ? matches.trakt : undefined;
  const traktEpisode = resolvedEpisodes.trakt;
  const episodeTitleQuery = useQuery({
    queryKey: ["tracking-ep-title", traktMatch?.id, traktEpisode?.season, traktEpisode?.episode],
    queryFn: ({ signal }) =>
      trackerFor("trakt").episodeTitle?.(connections[0], traktMatch!, traktEpisode!, signal) ?? null,
    enabled: Boolean(mode === "confirm" && isTrakt && series && traktMatch && traktEpisode),
    staleTime: 30 * 60_000,
    gcTime: 30 * 60_000,
    retry: false,
  });

  const rateEligible = useMemo(
    () =>
      connections.filter((conn, index) =>
        canOfferRating(conn, title, resolvedEpisodes[conn.service] ?? initialEpisodes[conn.service], progressQueries[index]?.data),
      ),
    [connections, title, resolvedEpisodes, initialEpisodes, progressQueries],
  );

  const checkingRating = mode === "rate" && !failedRatings.length &&
    progressQueries.some(query => query.isPending && !query.isPaused);
  const autoSkipRate = mode === "rate" && !checkingRating && !failedRatings.length && rateEligible.length === 0;

  useEffect(() => {
    if (autoSkipRate && !closedRef.current) {
      closedRef.current = true;
      onClose();
    }
  }, [autoSkipRate, onClose]);

  const showRatingInput = !checkingRating && !failedRatings.length && rateEligible.length > 0;
  const open = !autoSkipRate;
  const { ref, DialogFocusProvider } = useDialogFocusBoundary({
    isOpen: open,
    focusKey: "PLAYBACK_TRACKING_DIALOG",
    preferredChildFocusKey: "PLAYBACK_TRACKING_PRIMARY",
  });

  const pickMatch = (connection: TrackerConnection, match: TrackingMatch) => {
    try {
      saveMatch(connection, title, match);
      setMatches(prev => ({ ...prev, [connection.service]: match }));
      setSearching(undefined);
      setError("");
    } catch (reason) {
      setError(messageOf(reason));
    }
  };

  const usePartner = async (connection: TrackerConnection, partner: TrackingMatch) => {
    setSaving(true);
    setError("");
    try {
      const found = connection.service === "anilist"
        ? await findAniListFromMal(connection, partner.id, title.kind)
        : partner.malId
          ? await trackerFor(connection.service).byId(connection, partner.malId, title.kind)
          : undefined;
      if (found) pickMatch(connection, found);
      else setError(`No corresponding entry found on ${serviceName(connection.service)}.`);
    } catch (reason) {
      setError(messageOf(reason));
    } finally {
      setSaving(false);
    }
  };

  const parseRating = (): number | undefined | null => {
    const trimmed = rating.trim();
    if (!trimmed) return undefined;
    const score = Number(trimmed);
    const scale = hasMal ? 1 : 2;
    if (!Number.isFinite(score) || score < 1 || score > 10 || !Number.isInteger(score * scale)) {
      return null;
    }
    return score;
  };

  const handleSave = async () => {
    if (saving || checkingRating) return;
    setError("");
    const parsedScore = showRatingInput ? parseRating() : undefined;
    if (parsedScore === null) {
      setError(hasMal ? "Enter a whole-number rating from 1 to 10." : "Enter a rating from 1 to 10 in half-point steps.");
      return;
    }
    const confirmProgress = mode === "confirm" && !failedRatings.length;
    const targets = connections.map(conn => ({ conn, match: matches[conn.service], episode: resolvedEpisodes[conn.service] }));
    if (confirmProgress && targets.some(item => !item.match)) {
      setError("Choose a matching title before updating.");
      return;
    }
    if (confirmProgress && series && targets.some(item => !item.episode)) {
      setError(isTrakt ? "Enter a valid season and episode." : "Enter a valid episode number.");
      return;
    }
    if (confirmProgress && targets.some(({ conn, episode }, i) =>
      conn.service !== "trakt" && episode && episode.episode > (progressQueries[i].data?.total ?? 100_000))) {
      setError("Enter an episode number within the matched title’s range.");
      return;
    }

    setSaving(true);
    try {
      if (confirmProgress) {
        const at = new Date().toISOString();
        for (const { conn, match, episode } of targets) {
          // submit deduplicates this episode and retains other offline completions.
          submit(conn, { title, match, episode, action: "watched", percent, at, confirmed: true });
        }
      }
      const writes: TrackingWrite[] = failedRatings.length ? failedRatings :
        parsedScore === undefined ? [] : rateEligible.map(connection => ({
          connection, match: matches[connection.service]!, action: { type: "rating", score: parsedScore },
        }));
      const failures: TrackingWrite[] = [];
      for (const { write, outcome } of await applyTrackingWrites(writes)) {
        if (outcome.status === "rejected") failures.push(write);
        else void client.invalidateQueries({ queryKey: playbackProgressKey(write.connection, write.match) });
      }
      if (failures.length) {
        setFailedRatings(failures);
        setError("Could not save rating on " + failures.map(write => serviceName(write.connection.service)).join(" and ") + ".");
        return;
      }
      onClose();
    } catch (reason) {
      setError(messageOf(reason));
    } finally {
      setSaving(false);
    }
  };

  if (!open) return null;

  return (
    <Dialog.Root open onOpenChange={next => { if (!next && !saving) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="extensions-dialog-overlay playback-tracking-overlay" />
        <DialogFocusProvider>
          <Dialog.Content
            ref={ref as React.Ref<HTMLDivElement>}
            className="extensions-dialog-content playback-tracking-dialog"
            onKeyDown={event => event.stopPropagation()}
          >
            <div className="extensions-dialog-header">
              <div>
                <Dialog.Title>
                  {mode === "rate" ? `Rate on ${choiceLabel(choice)}` : `Update ${choiceLabel(choice)}`}
                </Dialog.Title>
                <Dialog.Description>{title.title}</Dialog.Description>
              </div>
            </div>

            <div className="playback-tracking-body">
              {checkingRating && <p role="status">Checking existing ratings…</p>}
              {mode === "confirm" && !failedRatings.length && connections.map((conn, index) => {
                const match = matches[conn.service];
                const partner = combined ? matches[connections[1 - index].service] : undefined;
                return (
                  <div key={conn.service} className="playback-tracking-row">
                    <div className="playback-tracking-row-head">
                      <h3>{serviceName(conn.service)}</h3>
                      <span className="text-muted">@{conn.name}</span>
                    </div>
                    <p className="playback-tracking-match">
                      {match ? `${match.title}${match.year ? ` (${match.year})` : ""}` : "No title matched yet."}
                    </p>
                    {isTrakt && series && episodeTitleQuery.data && (
                      <p className="text-muted playback-tracking-match">{episodeTitleQuery.data}</p>
                    )}
                    <div className="tracking-actions">
                      <FocusableButton
                        className="theme-toggle-btn"
                        disabled={saving}
                        onClick={() => setSearching(searching === conn.service ? undefined : conn.service)}
                      >
                        {match ? "Change match" : "Find title"}
                      </FocusableButton>
                      {!match && partner && (conn.service === "anilist" || partner.malId) && (
                        <FocusableButton
                          className="theme-toggle-btn"
                          disabled={saving}
                          onClick={() => void usePartner(conn, partner)}
                        >
                          Use corresponding entry
                        </FocusableButton>
                      )}
                    </div>
                    {searching === conn.service && (
                      <TrackingMatchSearch
                        connection={conn}
                        title={title}
                        onChoose={result => pickMatch(conn, result)}
                        onClose={() => setSearching(undefined)}
                      />
                    )}
                    {hasSeparateAnimeNumbers && (
                      <label className="tracking-field tracking-number">
                        Episode
                        <input
                          type="number"
                          min={1}
                          max={100_000}
                          step={1}
                          disabled={saving}
                          value={splitEpisodes[conn.service] ?? ""}
                          onChange={event =>
                            setSplitEpisodes(prev => ({ ...prev, [conn.service]: event.target.value }))
                          }
                        />
                      </label>
                    )}
                  </div>
                );
              })}

              {mode === "confirm" && !failedRatings.length && series && !hasSeparateAnimeNumbers && (
                <div className="playback-tracking-fields">
                  {isTrakt && (
                    <label className="tracking-field tracking-number">
                      Season
                      <input
                        type="number"
                        min={0}
                        max={1000}
                        step={1}
                        disabled={saving}
                        value={seasonText}
                        onChange={event => setSeasonText(event.target.value)}
                      />
                    </label>
                  )}
                  <label className="tracking-field tracking-number">
                    Episode
                    <input
                      type="number"
                      min={1}
                      max={100_000}
                      step={1}
                      disabled={saving}
                      value={episodeText}
                      onChange={event => setEpisodeText(event.target.value)}
                    />
                  </label>
                </div>
              )}

              {showRatingInput && (
                <label className="tracking-field tracking-number">
                  Rating (1–10{mode === "confirm" ? ", optional" : ""})
                  <input
                    type="number"
                    min={1}
                    max={10}
                    step={hasMal ? "1" : "0.5"}
                    disabled={saving}
                    value={rating}
                    placeholder="Skip"
                    onChange={event => setRating(event.target.value)}
                  />
                </label>
              )}

              {error && <p className="tracking-error" role="alert">{error}</p>}

              <div className="playback-tracking-footer">
                <FocusableButton className="theme-toggle-btn" disabled={saving} onClick={onClose}>
                  Skip
                </FocusableButton>
                <FocusableButton
                  className="theme-toggle-btn active"
                  focusKey="PLAYBACK_TRACKING_PRIMARY"
                  disabled={saving || checkingRating}
                  onClick={() => void handleSave()}
                >
                  {saving ? "Saving…" : failedRatings.length ? "Retry rating" : mode === "rate" ? "Save rating" : "Update"}
                </FocusableButton>
              </div>
            </div>
          </Dialog.Content>
        </DialogFocusProvider>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
