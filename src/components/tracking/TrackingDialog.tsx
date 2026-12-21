import { useEffect, useId, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useQueries, useQuery } from "@tanstack/react-query";
import { LuExternalLink } from "react-icons/lu";
import { useDialogFocusBoundary } from "../../lib/hooks/useDialogFocusBoundary";
import { findAniListFromMal } from "../../lib/tracking/anime";
import {
  applyTrackingWrites, choiceServices, earlierUnwatched, resolveManualMatch, savedMatch,
  saveMatch, serviceName, trackerChoices, trackerFor, trackingConnections,
  type ManualChoice, type TrackingWrite,
} from "../../lib/tracking/manualTracking";
import { loadMappingRows, mappedEntry, refreshMappings, type MappingRow } from "../../lib/tracking/mappings";
import {
  automaticEnabled, setTitleEnabled, titleEnabled, recordManualCorrection, subscribeTrackingPreferences,
} from "../../lib/tracking/preferences";
import { cancelPending, prepareManualCorrection } from "../../lib/tracking/queue";
import type { TrackerConnection } from "../../lib/tracking/trackerAccounts";
import type { TrackerId } from "../../lib/tracking/trackerAuth";
import {
  LIST_STATUSES, sameTrackingEpisode, type ListStatus, type TrackingAction,
  type TrackingMatch, type TrackingProgress, type TrackingTitle,
} from "../../lib/tracking/types";
import { openExternalUrl } from "../../platform/externalLinks";
import { FocusableButton } from "../layout/FocusableButton";
import { Switch } from "../ui/switch";
import { TrackingMatchSearch } from "./TrackingMatchSearch";
import { TrackerLogo } from "./TrackerLogo";
import "./TrackingDialog.css";

const messageOf = (error: unknown) => error instanceof Error ? error.message : "The tracker could not complete the action.";
const choiceName = (choice: ManualChoice) => choice === "combined" ? "MAL & AniList" : serviceName(choice);
const parseNumber = (value: string, minimum: number) =>
  /^\d{1,6}$/.test(value) && Number(value) >= minimum ? Number(value) : undefined;

function NumberField({ label, value, onChange, min, max, disabled }: {
  label: string; value: string; onChange: (value: string) => void; min: number; max?: number; disabled?: boolean;
}) {
  return (
    <label className="tracking-field tracking-number">
      {label}
      <input type="number" min={min} max={max ?? 100_000} step={1} value={value}
        disabled={disabled} onChange={event => onChange(event.target.value)} />
    </label>
  );
}

interface TrackingView {
  match?: TrackingMatch;
  progress?: TrackingProgress;
  progressError?: string;
}

function TrackerWorkspace({ title, rows, connections, onBusy, onChoose }: {
  title: TrackingTitle;
  rows: readonly MappingRow[];
  connections: TrackerConnection[];
  onBusy: (busy: boolean) => void;
  onChoose: (choice: ManualChoice) => void;
}) {
  const id = useId();
  const [source, setSource] = useState(title.episode);
  const [sourceSeason, setSourceSeason] = useState(String(title.episode?.season ?? 1));
  const [sourceEpisode, setSourceEpisode] = useState(String(title.episode?.episode ?? 1));
  const [drafts, setDrafts] = useState<Record<string, Record<string, string>>>({});
  const [searching, setSearching] = useState<TrackerId>();
  const [matchVersion, setMatchVersion] = useState(0);
  const [rating, setRating] = useState("");
  const [status, setStatus] = useState<ListStatus | "">("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [failures, setFailures] = useState<{ write: TrackingWrite; message: string }[]>([]);
  const [, setPrefVersion] = useState(0);
  const locked = useRef(false);
  const currentRows = connections.some(connection => connection.service !== "trakt") ? rows : [];
  useEffect(() => subscribeTrackingPreferences(() => setPrefVersion(version => version + 1)), []);
  const autoConnections = connections.filter(connection => automaticEnabled(connection.service, connection.name));
  const autoTitleEnabled = autoConnections.length > 0 &&
    autoConnections.every(connection => titleEnabled(connection.service, connection.name, title));

  const queries = useQueries({
    queries: connections.map(connection => ({
      queryKey: ["tracking-view", id, connection.service, connection.name, connection.revision, title.scope,
        source, currentRows, matchVersion],
      queryFn: async ({ signal }): Promise<TrackingView> => {
        const match = await resolveManualMatch(connection, title, currentRows, source, signal);
        if (!match) return {};
        try {
          return { match, progress: await trackerFor(connection.service).progress(connection, match, signal) };
        } catch (error) {
          signal.throwIfAborted();
          return { match, progressError: messageOf(error) };
        }
      },
      gcTime: 0,
      refetchOnWindowFocus: false,
      retry: false,
    })),
  });

  const entries = connections.map((connection, index) => ({
    connection, query: queries[index], match: queries[index].data?.match, progress: queries[index].data?.progress,
  }));
  const combined = entries.length === 2;
  const ready = entries.every(entry => entry.match && entry.progress);
  const activeTrakt = entries[0].connection.service === "trakt";
  const series = title.kind === "series";
  const actionBlocked = Boolean(pending || searching || !ready || entries.some(entry => entry.query.isFetching));
  const useDraft = (key: string, field: string, value: string) => drafts[key]?.[field] ?? value;
  const changeDraft = (key: string, field: string, value: string) => setDrafts(previous => ({
    ...previous, [key]: { ...previous[key], [field]: value },
  }));
  const targetKey = (service: TrackerId, match: TrackingMatch) => `${service}:${match.id}`;
  const draftCount = (service: TrackerId, match: TrackingMatch, progress: TrackingProgress) => {
    const mapping = mappedEntry(rows, service, title.kind, source);
    return parseNumber(useDraft(targetKey(service, match), "count", String(mapping?.id === match.id
      ? mapping.episode ?? progress.count : progress.count)), 0);
  };
  const hasDifferences = combined && ready &&
    (entries[0].progress!.count !== entries[1].progress!.count || entries[0].progress!.status !== entries[1].progress!.status);

  const changeMatch = (connection: TrackerConnection, match: TrackingMatch | null | undefined) => {
    try {
      recordManualCorrection(connection.service, connection.name, title);
      void cancelPending(connection.service, connection.name, title, match?.id);
      saveMatch(connection, title, match);
      setSearching(undefined);
      setMatchVersion(version => version + 1);
      setDrafts({});
      setFailures([]);
      setConfirmDelete(false);
      setError("");
      setNotice("");
    } catch (error) {
      setError(messageOf(error));
    }
  };

  async function run(label: string, writes: TrackingWrite[]) {
    if (locked.current || !writes.length) return;
    locked.current = true;
    setPending(label);
    onBusy(true);
    if (label !== "retry") setFailures([]);
    setError("");
    setNotice("");
    setConfirmDelete(false);
    try {
      await Promise.all(writes.map(({ connection, match, action }) =>
        prepareManualCorrection(connection, title, match, action)));
      const results = await applyTrackingWrites(writes);
      const failed = results.flatMap(({ write, outcome }) => outcome.status === "rejected"
        ? [{ write, message: messageOf(outcome.reason) }] : []);
      const successful = results.filter(({ outcome }) => outcome.status === "fulfilled");
      setFailures(failed);
      if (successful.length) {
        const services = successful.map(({ write }) => serviceName(write.connection.service)).join(" and ");
        setNotice(`Updated ${services}.`);
        await Promise.all(successful.map(({ write }) =>
          entries.find(entry => entry.connection.service === write.connection.service)?.query.refetch()));
      }
    } finally {
      locked.current = false;
      setPending(undefined);
      onBusy(false);
    }
  }

  const apply = (label: string, actionFor: (
    service: TrackerId, match: TrackingMatch, progress: TrackingProgress,
  ) => TrackingAction | undefined, include: (progress: TrackingProgress) => boolean = () => true) => {
    if (actionBlocked) return;
    const writes: TrackingWrite[] = [];
    for (const { connection, match, progress } of entries) {
      if (!match || !progress) return;
      if (!include(progress)) continue;
      const action = actionFor(connection.service, match, progress);
      if (!action) {
        setError(`Check the values for ${serviceName(connection.service)}.`);
        return;
      }
      writes.push({ connection, match, action });
    }
    void run(label, writes);
  };

  async function usePair(connection: TrackerConnection, partner: TrackingMatch) {
    if (locked.current) return;
    locked.current = true;
    setPending(`pair-${connection.service}`);
    onBusy(true);
    setError("");
    try {
      const match = connection.service === "anilist"
        ? await findAniListFromMal(connection, partner.id, title.kind)
        : partner.malId && await trackerFor(connection.service).byId(connection, partner.malId, title.kind);
      if (match) changeMatch(connection, match);
      else setError(`No corresponding entry found on ${serviceName(connection.service)}.`);
    } catch (error) {
      setError(messageOf(error));
    } finally {
      locked.current = false;
      setPending(undefined);
      onBusy(false);
    }
  }

  const traktEntry = activeTrakt ? entries[0] : undefined;
  const currentMatch = traktEntry?.match;
  const currentProgress = traktEntry?.progress;
  const traktKey = currentMatch ? targetKey("trakt", currentMatch) : "";
  const defaultEpisode = source ?? currentProgress?.next ?? { season: 1, episode: 1 };
  const seasonText = useDraft(traktKey, "season", String(defaultEpisode.season));
  const episodeText = useDraft(traktKey, "episode", String(defaultEpisode.episode));
  const season = parseNumber(seasonText, 0);
  const episode = parseNumber(episodeText, 1);
  const traktEpisode = season === undefined || episode === undefined ? undefined : { season, episode };
  const traktWatched = Boolean(traktEpisode && currentProgress?.watched.some(item => sameTrackingEpisode(item, traktEpisode)));
  const earlier = traktEpisode && currentProgress ? earlierUnwatched(currentProgress, traktEpisode) : [];
  const movieWatched = ready && entries.every(entry => entry.progress!.movieWatched);
  const savingLabel = (key: string, label: string) => pending === key ? "Updating…" : label;

  return (
    <div className="tracking-workspace">
      {autoConnections.length > 0 && (
        <div className="tracking-auto-toggle">
          <span>Track automatically</span>
          <Switch
            aria-label="Track automatically"
            checked={autoTitleEnabled}
            disabled={Boolean(pending)}
            onCheckedChange={enabled => {
              for (const connection of autoConnections) {
                setTitleEnabled(connection.service, connection.name, title, enabled);
              }
            }}
          />
        </div>
      )}
      {series && currentRows.length > 0 && (
        <div className="tracking-actions tracking-source">
          <NumberField label="Source season" min={0} value={sourceSeason} onChange={setSourceSeason} disabled={Boolean(pending)} />
          <NumberField label="Source episode" min={1} value={sourceEpisode} onChange={setSourceEpisode} disabled={Boolean(pending)} />
          <FocusableButton className="theme-toggle-btn" disabled={Boolean(pending) ||
            parseNumber(sourceSeason, 0) === undefined || parseNumber(sourceEpisode, 1) === undefined}
            onClick={() => {
              setSource({ season: Number(sourceSeason), episode: Number(sourceEpisode) });
              setDrafts({});
              setFailures([]);
              setConfirmDelete(false);
            }}>Use episode mapping</FocusableButton>
        </div>
      )}
      {hasDifferences && <p className="text-muted">Progress differs between the lists.</p>}
      {entries.map(({ connection, query, match, progress }, index) => {
        const service = connection.service;
        const name = serviceName(service);
        const mapping = mappedEntry(rows, service, title.kind, source);
        const key = match ? targetKey(service, match) : service;
        const partner = combined ? entries[1 - index].match : undefined;
        return (
          <section key={service} className="tracking-entry">
            <div className="tracking-entry-heading">
              <div>
                <h3>{name}</h3>
                <p className="text-muted">@{connection.name}</p>
              </div>
              {combined && (
                <FocusableButton className="theme-toggle-btn" disabled={Boolean(pending)} onClick={() => onChoose(service)}>
                  Manage {service === "myanimelist" ? "MAL" : name}
                </FocusableButton>
              )}
            </div>
            {query.isPending && <p role="status">Looking up the title…</p>}
            {query.isError && <p className="tracking-error" role="alert">{query.error.message}</p>}
            {query.data?.progressError && <p className="tracking-error" role="alert">{query.data.progressError}</p>}
            {match ? (
              <>
                <h4>{match.title}{match.year ? ` (${match.year})` : ""}</h4>
                {progress && <p className="text-muted">
                  {series ? `${progress.count}/${progress.total ?? "?"} watched` : progress.movieWatched ? "Watched" : "Unwatched"}
                  {progress.status ? ` · ${progress.status}` : ""}
                  {progress.score !== undefined ? ` · ${progress.score}/10` : ""}
                </p>}
                {series && progress && service !== "trakt" && (
                  <NumberField label="Episodes watched" min={0} max={progress.total}
                    value={useDraft(key, "count", String(draftCount(service, match, progress) ?? progress.count))}
                    disabled={Boolean(pending)} onChange={value => changeDraft(key, "count", value)} />
                )}
              </>
            ) : !query.isPending && !query.isError && <p className="text-muted">No title matched.</p>}
            {mapping?.id === match?.id && mapping?.episode !== undefined && series && (
              <p className="text-muted">
                Mapped to episode {mapping.episode}.{mapping.review ? " Review the episode number before updating." : ""}
              </p>
            )}
            <div className="tracking-actions">
              <FocusableButton className="theme-toggle-btn" disabled={Boolean(pending)} onClick={() => setSearching(service)}>
                {match ? "Change match" : "Find title"}
              </FocusableButton>
              {match && (
                <>
                  <FocusableButton className="theme-toggle-btn" disabled={Boolean(pending)}
                    onClick={() => changeMatch(connection, null)}>Unlink match</FocusableButton>
                  <FocusableButton className="theme-toggle-btn" onClick={() => {
                    void openExternalUrl(match.url).catch(reason => setError(messageOf(reason)));
                  }} aria-label={`Open on ${name}`}><LuExternalLink size={16} /></FocusableButton>
                </>
              )}
              {savedMatch(connection, title) !== undefined && (
                <FocusableButton className="theme-toggle-btn" disabled={Boolean(pending)}
                  onClick={() => changeMatch(connection, undefined)}>Use automatic match</FocusableButton>
              )}
              {!match && partner && (service === "anilist" || partner.malId) && (
                <FocusableButton className="theme-toggle-btn" disabled={Boolean(pending)} onClick={() => void usePair(connection, partner)}>
                  {savingLabel(`pair-${service}`, "Use corresponding entry")}
                </FocusableButton>
              )}
              {(query.isError || query.data?.progressError) && (
                <FocusableButton className="theme-toggle-btn" disabled={Boolean(pending) || query.isFetching}
                  onClick={() => void query.refetch()}>Retry lookup</FocusableButton>
              )}
            </div>
            {searching === service && <TrackingMatchSearch connection={connection} title={title}
              onChoose={result => changeMatch(connection, result)} onClose={() => setSearching(undefined)} />}
          </section>
        );
      })}
      {ready && (
        <section className="tracking-edit">
          {series && activeTrakt ? (
            <div className="tracking-actions">
              <NumberField label="Season" min={0} value={seasonText} disabled={Boolean(pending)} onChange={value => changeDraft(traktKey, "season", value)} />
              <NumberField label="Episode" min={1} value={episodeText} disabled={Boolean(pending)} onChange={value => changeDraft(traktKey, "episode", value)} />
              <FocusableButton className="theme-toggle-btn active" disabled={actionBlocked || !traktEpisode} onClick={() =>
                apply("episode", () => traktEpisode && ({ type: "episodes", episodes: [traktEpisode], watched: !traktWatched }))}>
                {savingLabel("episode", traktWatched ? "Mark unwatched" : "Mark watched")}
              </FocusableButton>
              <FocusableButton className="theme-toggle-btn" disabled={actionBlocked || !earlier.length || !currentProgress?.available?.length}
                onClick={() => apply("earlier", () => ({ type: "episodes", episodes: earlier, watched: true }))}>
                {savingLabel("earlier", "Mark through episode")}
              </FocusableButton>
            </div>
          ) : (
            <div className="tracking-actions">
              <FocusableButton className="theme-toggle-btn active" disabled={actionBlocked} onClick={() => {
                if (!series) apply("progress", () => ({ type: "movie", watched: !movieWatched }),
                  progress => progress.movieWatched === movieWatched);
                else apply("progress", (service, match, progress) => {
                  const count = draftCount(service, match, progress);
                  return count !== undefined && count <= (progress.total ?? 100_000) ? { type: "progress", count } : undefined;
                });
              }}>{savingLabel("progress", series ? "Set progress" : movieWatched ? "Mark unwatched" : "Mark watched")}</FocusableButton>
            </div>
          )}
          <div className="tracking-actions">
            {!activeTrakt && (
              <>
                <label className="tracking-field">
                  List status
                  <select value={status} disabled={actionBlocked} onChange={event => setStatus(event.target.value as ListStatus)}>
                    <option value="">Choose status</option>
                    {LIST_STATUSES.map(value => <option key={value}>{value}</option>)}
                  </select>
                </label>
                <FocusableButton className="theme-toggle-btn" disabled={actionBlocked || !status}
                  onClick={() => apply("status", () => status ? { type: "status", status } : undefined)}>
                  {savingLabel("status", "Set status")}
                </FocusableButton>
              </>
            )}
            <label className="tracking-field tracking-number">
              Rating (1–10)
              <input type="number" min={1} max={10} step={entries.some(entry => entry.connection.service === "myanimelist") ? "1" : "0.5"}
                disabled={actionBlocked} value={rating} onChange={event => setRating(event.target.value)} />
            </label>
            <FocusableButton className="theme-toggle-btn" disabled={actionBlocked || !rating.trim()} onClick={() =>
              apply("rating", service => {
                const score = Number(rating);
                const scale = service === "myanimelist" ? 1 : 2;
                return Number.isInteger(score * scale) && score >= 1 && score <= 10 ? { type: "rating", score } : undefined;
              })}>{savingLabel("rating", "Save rating")}</FocusableButton>
            <FocusableButton className="theme-toggle-btn" disabled={actionBlocked || !entries.some(entry => entry.progress?.score)}
              onClick={() => apply("remove-rating", () => ({ type: "rating" }), progress => progress.score !== undefined)}>
              {savingLabel("remove-rating", "Clear rating")}
            </FocusableButton>
          </div>
          {confirmDelete ? (
            <div className="tracking-delete">
              <p>{activeTrakt ? "Remove this title’s watch history from Trakt?" : "Delete this title’s entry from the selected lists?"}</p>
              <div className="tracking-actions">
                <FocusableButton className="theme-toggle-btn" onClick={() => setConfirmDelete(false)}>Cancel</FocusableButton>
                <FocusableButton className="theme-toggle-btn active" disabled={actionBlocked}
                  onClick={() => apply("delete", () => ({ type: "delete" }), progress => progress.hasEntry)}>Delete</FocusableButton>
              </div>
            </div>
          ) : (
            <FocusableButton className="theme-toggle-btn" disabled={actionBlocked || !entries.some(entry => entry.progress?.hasEntry)}
              onClick={() => setConfirmDelete(true)}>
              {savingLabel("delete", activeTrakt ? "Delete watch history" : "Delete list entry")}
            </FocusableButton>
          )}
        </section>
      )}
      {activeTrakt && <p className="text-muted tracking-attribution">Vega uses Trakt. Trakt does not endorse or certify Vega.</p>}
      {error && <p className="tracking-error" role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {failures.length > 0 && (
        <div className="tracking-failures" role="alert">
          {failures.map(({ write, message }) => <p className="tracking-error" key={write.connection.service}>
            {serviceName(write.connection.service)} · {message}
          </p>)}
          <FocusableButton className="theme-toggle-btn" disabled={Boolean(pending || searching)}
            onClick={() => void run("retry", failures.map(failure => failure.write))}>
            {savingLabel("retry", "Retry failed updates")}
          </FocusableButton>
        </div>
      )}
    </div>
  );
}

function TrackingPicker({ title, preferredService, onSetup, onBusy }: {
  title: TrackingTitle; preferredService?: TrackerId; onSetup: (service?: TrackerId) => void; onBusy: (busy: boolean) => void;
}) {
  const id = useId();
  const [choice, setChoice] = useState<ManualChoice>();
  const [busy, setBusy] = useState(false);
  const accounts = useQuery({ queryKey: ["tracker-connections", id], queryFn: trackingConnections,
    networkMode: "always", gcTime: 0, refetchOnWindowFocus: false, retry: false });
  const hasAnimeAccount = Boolean(accounts.data?.myanimelist || accounts.data?.anilist);
  const mapping = useQuery({
    queryKey: ["tracking-maps", id, title.scope, title.imdbId, title.tmdbId],
    networkMode: "always",
    queryFn: ({ signal }) => loadMappingRows(title, signal),
    enabled: hasAnimeAccount && Boolean(title.imdbId || title.tmdbId),
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const refetchMapping = mapping.refetch;
  useEffect(() => {
    if (!hasAnimeAccount) return;
    let active = true;
    void refreshMappings().then(status => {
      if (active && status && (title.imdbId || title.tmdbId)) void refetchMapping();
    }).catch(() => {});
    return () => { active = false; };
  }, [hasAnimeAccount, refetchMapping, title.imdbId, title.tmdbId]);

  if (accounts.isPending) return <p role="status">Loading tracking accounts…</p>;
  if (accounts.isError) return (
    <>
      <p className="tracking-error" role="alert">{accounts.error.message}</p>
      <FocusableButton className="theme-toggle-btn" onClick={() => void accounts.refetch()}>Retry</FocusableButton>
    </>
  );
  const rows = mapping.data ?? [];
  const connections = accounts.data;
  const hasAccounts = Object.keys(connections).length > 0;
  const choices = trackerChoices(connections, Boolean(title.isAnime || title.ids?.anilist || title.ids?.myanimelist || rows.length));
  const preferredChoice: ManualChoice | undefined = hasAccounts && preferredService
    ? choices.includes(preferredService)
      ? preferredService
      : (preferredService === "anilist" || preferredService === "myanimelist") && choices.includes("combined")
        ? "combined"
        : undefined
    : undefined;
  const selected = choice && (choices.includes(choice) || (choices.includes("combined") && choice !== "trakt"))
    ? choice
    : preferredChoice ?? (hasAccounts && choices.length === 1 ? choices[0] : undefined);
  const active = selected ? choiceServices(selected).flatMap(service => connections[service] ?? []) : [];

  return (
    <>
      {(choices.length > 1 || !hasAccounts || (selected && !choices.includes(selected))) && (
        <div className="tracking-actions tracking-choices" aria-label="Tracking service">
          {choices.map(value => (
            <FocusableButton key={value} className={`theme-toggle-btn${selected === value ? " active" : ""}`}
              disabled={busy} onClick={() => hasAccounts ? setChoice(value) : onSetup(value === "combined" ? undefined : value)}>
              <TrackerLogo id={value === "combined" ? "combined-anime" : value} size={18} />
              <span>{hasAccounts ? choiceName(value) : `Connect ${choiceName(value)}`}</span>
            </FocusableButton>
          ))}
        </div>
      )}
      {active.length > 0 ? (
        <TrackerWorkspace key={selected} title={title} rows={rows} connections={active} onChoose={setChoice}
          onBusy={value => { setBusy(value); onBusy(value); }} />
      ) : hasAccounts && choices.length === 0 ? (
        <>
          <p className="text-muted">Your connected lists are set to show tracking for anime only.</p>
          <FocusableButton className="theme-toggle-btn" onClick={() => onSetup()}>Tracking settings</FocusableButton>
        </>
      ) : null}
    </>
  );
}

export function TrackingDialog({ open, title, preferredService, onClose, onSetup }: {
  open: boolean; title: TrackingTitle; preferredService?: TrackerId; onClose: () => void; onSetup: (service?: TrackerId) => void;
}) {
  const [busy, setBusy] = useState(false);
  const { ref, DialogFocusProvider } = useDialogFocusBoundary({
    isOpen: open, focusKey: "CONTENT_TRACK_DIALOG", preferredChildFocusKey: "CONTENT_TRACK_CLOSE",
    restoreFocusKey: "CONTENT_TRACK",
  });
  return (
    <Dialog.Root open={open} onOpenChange={value => { if (!value && !busy) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="extensions-dialog-overlay" />
        <DialogFocusProvider>
          <Dialog.Content ref={ref as React.Ref<HTMLDivElement>} className="extensions-dialog-content manual-tracking-dialog">
            <div className="extensions-dialog-header">
              <div>
                <Dialog.Title>Track</Dialog.Title>
                <Dialog.Description>{title.title}</Dialog.Description>
              </div>
              <FocusableButton className="theme-toggle-btn" focusKey="CONTENT_TRACK_CLOSE" disabled={busy} onClick={onClose}>
                Done
              </FocusableButton>
            </div>
            {open && <TrackingPicker key={title.scope} title={title} preferredService={preferredService} onSetup={onSetup} onBusy={setBusy} />}
          </Dialog.Content>
        </DialogFocusProvider>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
