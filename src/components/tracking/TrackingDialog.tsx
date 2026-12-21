import { useEffect, useId, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useQueries, useQuery } from "@tanstack/react-query";
import { LuClapperboard, LuExternalLink, LuMinus, LuPencil, LuPlus, LuRefreshCw, LuSearch, LuStar, LuTrash2, LuUnlink, LuX } from "react-icons/lu";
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
import { CustomSelect } from "../CustomSelect";
import { FocusableButton } from "../layout/FocusableButton";
import { Switch } from "../ui/switch";
import { TrackingMatchSearch } from "./TrackingMatchSearch";
import { TrackerLogo } from "./TrackerLogo";
import "./TrackingDialog.css";

const messageOf = (error: unknown) => error instanceof Error ? error.message : "The tracker could not complete the action.";
const choiceName = (choice: ManualChoice) => choice === "combined" ? "MAL & AniList" : serviceName(choice);
const parseNumber = (value: string, minimum: number) =>
  /^\d{1,6}$/.test(value) && Number(value) >= minimum ? Number(value) : undefined;

function Stepper({ label, value, onChange, min, max, options, disabled, suffix }: {
  label: string; value: string; onChange: (value: string) => void; min: number; max?: number;
  /** Known values, such as the aired seasons or episodes. Stepping moves between them and cannot pass the last one. */
  options?: readonly number[];
  disabled?: boolean; suffix?: string;
}) {
  const number = parseNumber(value, min);
  const ceiling = options?.length ? options[options.length - 1] : max ?? 100_000;
  const previous = options?.filter(option => option < (number ?? min)).pop();
  const next = options?.find(option => number === undefined || option > number);
  const step = (delta: number) => {
    if (options?.length) {
      // Stepping back from the first option wraps around to the last one.
      const target = delta < 0 ? previous ?? options[options.length - 1] : next;
      if (target !== undefined) onChange(String(target));
      return;
    }
    onChange(String(Math.min(ceiling, Math.max(min, (number ?? min - delta) + delta))));
  };
  const total = options?.length ? ` · ${options.length} total` : suffix;
  return (
    <div className="tracking-stepper">
      <span className="tracking-stepper-label">{label}{total && <span className="text-muted">{total}</span>}</span>
      <div className="tracking-stepper-control">
        <FocusableButton className="tracking-stepper-btn" aria-label={`Decrease ${label.toLowerCase()}`}
          disabled={disabled || (options?.length ? options.length < 2 && previous === undefined : number === undefined || number <= min)}
          onClick={() => step(-1)}>
          <LuMinus size={16} />
        </FocusableButton>
        <input aria-label={label} inputMode="numeric" value={value} placeholder="–" disabled={disabled}
          onChange={event => {
            const digits = event.target.value.replace(/\D/g, "").slice(0, 6);
            onChange(digits && Number(digits) > ceiling ? String(ceiling) : digits);
          }} />
        <FocusableButton className="tracking-stepper-btn" aria-label={`Increase ${label.toLowerCase()}`}
          disabled={disabled || (options?.length ? next === undefined : number !== undefined && number >= ceiling)}
          onClick={() => step(1)}>
          <LuPlus size={16} />
        </FocusableButton>
      </div>
    </div>
  );
}

function Bone({ width = "100%", height = 14, radius }: { width?: number | string; height?: number; radius?: number }) {
  return <span className="tracking-skeleton" aria-hidden="true" style={{ width, height, borderRadius: radius }} />;
}

function MatchSkeleton({ series }: { series: boolean }) {
  return (
    <div className="tracking-match">
      <Bone width="55%" height={19} />
      <div className="tracking-progress">
        <div className="tracking-progress-text"><Bone width="42%" height={16} />{series && <Bone width={34} height={16} />}</div>
        {series && <Bone height={6} radius={999} />}
      </div>
    </div>
  );
}

function EditSkeleton({ series }: { series: boolean }) {
  return (
    <section className="tracking-panel" aria-hidden="true">
      {series && (
        <div className="tracking-stepper-row">
          {[0, 1].map(key => (
            <div className="tracking-stepper" key={key}><Bone width={52} height={12} /><Bone height={42} radius={12} /></div>
          ))}
        </div>
      )}
      <div className="tracking-primary-row"><Bone height={42} radius={999} /></div>
      <div className="tracking-rating">
        <Bone width={120} height={18} />
        <Bone height={36} radius={10} />
      </div>
    </section>
  );
}

function WorkspaceSkeleton({ series }: { series: boolean }) {
  return (
    <div className="tracking-workspace" role="status" aria-label="Loading tracking">
      <Bone height={62} radius={16} />
      <section className="tracking-entry" aria-hidden="true">
        <div className="tracking-entry-heading">
          <Bone width={30} height={30} radius={8} />
          <div className="tracking-entry-account tracking-skeleton-lines"><Bone width={70} height={15} /><Bone width={90} height={12} /></div>
        </div>
        <MatchSkeleton series={series} />
      </section>
      <EditSkeleton series={series} />
    </div>
  );
}

function IconButton({ label, onClick, disabled, danger, children }: {
  label: string; onClick: () => void; disabled?: boolean; danger?: boolean; children: React.ReactNode;
}) {
  return (
    <FocusableButton className={`tracking-icon-btn${danger ? " danger" : ""}`} aria-label={label} title={label}
      disabled={disabled} onClick={onClick}>
      {children}
    </FocusableButton>
  );
}

function RatingStars({ value, disabled, pending, onRate, onClear }: {
  value?: number; disabled: boolean; pending: boolean; onRate: (score: number) => void; onClear: () => void;
}) {
  const [hover, setHover] = useState<number>();
  const shown = hover ?? value ?? 0;
  return (
    <div className="tracking-rating">
      <div className="tracking-rating-head">
        <span>Your rating</span>
        <span className="text-muted">{pending ? "Saving…" : hover !== undefined ? `${hover}/10` : value !== undefined ? `${value}/10` : "Not rated"}</span>
        {value !== undefined && (
          <FocusableButton className="tracking-link-btn" disabled={disabled} onClick={onClear}>Clear</FocusableButton>
        )}
      </div>
      <div className="tracking-stars" role="group" aria-label="Rating out of 10" onMouseLeave={() => setHover(undefined)}>
        {Array.from({ length: 10 }, (_, index) => index + 1).map(score => (
          <FocusableButton key={score} className={`tracking-star${score <= shown ? " filled" : ""}`}
            aria-label={`Rate ${score} out of 10`} aria-pressed={value === score} disabled={disabled}
            onMouseEnter={() => setHover(score)} onFocus={() => setHover(score)} onBlur={() => setHover(undefined)}
            onClick={() => onRate(score)}>
            <LuStar size={22} />
          </FocusableButton>
        ))}
      </div>
    </div>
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
  // Combined MAL & AniList share one episode control, like mobile. Updating advances each
  // list up to the selection without lowering a list that is already further along.
  const combinedCounts = ready ? entries.map(entry => draftCount(entry.connection.service, entry.match!, entry.progress!) ?? entry.progress!.count) : [];
  const combinedTotals = ready ? entries.flatMap(entry => entry.progress!.total ? [entry.progress!.total] : []) : [];
  const combinedLimit = combinedTotals.length ? Math.min(...combinedTotals) : undefined;
  const combinedText = useDraft("combined", "count", String(Math.max(0, ...combinedCounts)));
  const combinedEpisode = parseNumber(combinedText, 0);
  const lowestCount = ready ? Math.min(...entries.map(entry => entry.progress!.count)) : 0;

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
  // Aired episodes from Trakt, grouped by season, bound the steppers like mobile.
  const aired = currentProgress?.available ?? [];
  const airedSeasons = new Map<number, number[]>();
  for (const item of aired) {
    airedSeasons.set(item.season, [...(airedSeasons.get(item.season) ?? []), item.episode]);
  }
  for (const list of airedSeasons.values()) list.sort((a, b) => a - b);
  const isAired = (item?: { season: number; episode: number }) =>
    Boolean(item && (!aired.length || aired.some(entry => sameTrackingEpisode(entry, item))));
  // Start on an episode that exists. Prefer the playing episode, then Trakt's next, then the
  // first unwatched regular episode, so the steppers never open on a season that isn't listed.
  const regular = aired.filter(item => item.season > 0)
    .sort((a, b) => a.season - b.season || a.episode - b.episode);
  const defaultEpisode = [source, currentProgress?.next].find(isAired)
    ?? regular.find(item => !currentProgress?.watched.some(watched => sameTrackingEpisode(watched, item)))
    ?? regular[0] ?? aired[0] ?? { season: 1, episode: 1 };
  const seasonText = useDraft(traktKey, "season", String(defaultEpisode.season));
  const episodeText = useDraft(traktKey, "episode", String(defaultEpisode.episode));
  const season = parseNumber(seasonText, 0);
  const episode = parseNumber(episodeText, 1);
  const traktEpisode = season === undefined || episode === undefined ? undefined : { season, episode };
  const seasonOptions = airedSeasons.size ? [...airedSeasons.keys()].sort((a, b) => a - b) : undefined;
  const episodeOptions = season !== undefined ? airedSeasons.get(season) : undefined;
  const traktEpisodeAired = !airedSeasons.size || Boolean(traktEpisode && episodeOptions?.includes(traktEpisode.episode));
  const changeSeason = (value: string) => {
    changeDraft(traktKey, "season", value);
    const first = airedSeasons.get(Number(value))?.[0];
    if (value !== seasonText && first !== undefined) changeDraft(traktKey, "episode", String(first));
  };
  const traktWatched = Boolean(traktEpisode && currentProgress?.watched.some(item => sameTrackingEpisode(item, traktEpisode)));
  const earlier = traktEpisode && currentProgress ? earlierUnwatched(currentProgress, traktEpisode) : [];
  const movieWatched = ready && entries.every(entry => entry.progress!.movieWatched);
  const savingLabel = (key: string, label: string) => pending === key ? "Updating…" : label;

  const currentScore = entries.find(entry => entry.progress?.score !== undefined)?.progress?.score;
  const currentStatus = status || (entries[0].progress?.status as ListStatus | undefined) || "";
  const canDelete = entries.some(entry => entry.progress?.hasEntry);
  const listName = entries.map(entry => serviceName(entry.connection.service)).join(" and ");

  return (
    <div className="tracking-workspace">
      {autoConnections.length > 0 && (
        <div className="tracking-auto-toggle">
          <div>
            <span>Track automatically</span>
            <p className="text-muted">Update {listName} while you watch.</p>
          </div>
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
        <section className="tracking-panel">
          <p className="tracking-panel-label">Episode mapping</p>
          <div className="tracking-stepper-row">
            <Stepper label="Source season" min={0} value={sourceSeason} onChange={setSourceSeason} disabled={Boolean(pending)} />
            <Stepper label="Source episode" min={1} value={sourceEpisode} onChange={setSourceEpisode} disabled={Boolean(pending)} />
            <FocusableButton className="tracking-secondary-btn" disabled={Boolean(pending) ||
              parseNumber(sourceSeason, 0) === undefined || parseNumber(sourceEpisode, 1) === undefined}
              onClick={() => {
                setSource({ season: Number(sourceSeason), episode: Number(sourceEpisode) });
                setDrafts({});
                setFailures([]);
                setConfirmDelete(false);
              }}>Apply</FocusableButton>
          </div>
        </section>
      )}
      {entries.map(({ connection, query, match, progress }, index) => {
        const service = connection.service;
        const name = serviceName(service);
        const mapping = mappedEntry(rows, service, title.kind, source);
        const key = match ? targetKey(service, match) : service;
        const partner = combined ? entries[1 - index].match : undefined;
        const total = progress?.total;
        const percent = progress && total ? Math.min(100, Math.round(100 * progress.count / total)) : 0;
        const canPair = !match && partner && (service === "anilist" || partner.malId);
        const failed = query.isError || query.data?.progressError;
        return (
          <section key={service} className="tracking-entry">
            <header className="tracking-entry-heading">
              <TrackerLogo id={service} size={30} />
              <div className="tracking-entry-account">
                <h3>{name}</h3>
                <p>@{connection.name}</p>
              </div>
              <div className="tracking-icon-actions">
                {combined && (
                  <FocusableButton className="tracking-link-btn" disabled={Boolean(pending)} onClick={() => onChoose(service)}>
                    Manage {service === "myanimelist" ? "MAL" : name}
                  </FocusableButton>
                )}
                {match && (
                  <IconButton label={`Open on ${name}`} onClick={() => {
                    void openExternalUrl(match.url).catch(reason => setError(messageOf(reason)));
                  }}><LuExternalLink size={17} /></IconButton>
                )}
                <IconButton label={match ? "Change match" : "Find title"} disabled={Boolean(pending)}
                  onClick={() => setSearching(searching === service ? undefined : service)}>
                  {match ? <LuPencil size={17} /> : <LuSearch size={17} />}
                </IconButton>
                {match && (
                  <IconButton label="Unlink match" disabled={Boolean(pending)} onClick={() => changeMatch(connection, null)}>
                    <LuUnlink size={17} />
                  </IconButton>
                )}
              </div>
            </header>
            {query.isPending && (
              <div role="status" aria-label="Looking up the title"><MatchSkeleton series={series} /></div>
            )}
            {query.isError && <p className="tracking-error" role="alert">{query.error.message}</p>}
            {query.data?.progressError && <p className="tracking-error" role="alert">{query.data.progressError}</p>}
            {match ? (
              <div className="tracking-match">
                <p className="tracking-match-title">{match.title}{match.year ? ` (${match.year})` : ""}</p>
                {progress && (
                  <div className="tracking-progress">
                    <div className="tracking-progress-text">
                      <span>{series ? `${progress.count} of ${total ?? "–"} episodes watched` : progress.movieWatched ? "Watched" : "Not watched yet"}</span>
                      <span className="text-muted">
                        {[progress.status, series && total ? `${percent}%` : undefined].filter(Boolean).join(" · ")}
                      </span>
                    </div>
                    {series && !combined && (
                      <div className="tracking-progress-bar" aria-hidden="true"><span style={{ width: `${percent}%` }} /></div>
                    )}
                  </div>
                )}
                {series && progress && service !== "trakt" && !combined && (
                  <Stepper label="Episodes watched" suffix={total ? ` of ${total}` : undefined} min={0} max={total}
                    value={useDraft(key, "count", String(draftCount(service, match, progress) ?? progress.count))}
                    disabled={Boolean(pending)} onChange={value => changeDraft(key, "count", value)} />
                )}
              </div>
            ) : !query.isPending && !query.isError && <p className="tracking-note">No title matched. Search to pick one.</p>}
            {mapping?.id === match?.id && mapping?.episode !== undefined && series && (
              <p className="tracking-note">
                Mapped to episode {mapping.episode}.{mapping.review ? " Review the episode number before updating." : ""}
              </p>
            )}
            {(savedMatch(connection, title) !== undefined || canPair || failed) && (
              <div className="tracking-inline-actions">
                {savedMatch(connection, title) !== undefined && (
                  <FocusableButton className="tracking-link-btn" disabled={Boolean(pending)}
                    onClick={() => changeMatch(connection, undefined)}>Use automatic match</FocusableButton>
                )}
                {canPair && (
                  <FocusableButton className="tracking-link-btn" disabled={Boolean(pending)} onClick={() => void usePair(connection, partner)}>
                    {savingLabel(`pair-${service}`, "Use corresponding entry")}
                  </FocusableButton>
                )}
                {failed && (
                  <FocusableButton className="tracking-link-btn" disabled={Boolean(pending) || query.isFetching}
                    onClick={() => void query.refetch()}><LuRefreshCw size={14} /> Retry lookup</FocusableButton>
                )}
              </div>
            )}
            {searching === service && <TrackingMatchSearch connection={connection} title={title}
              onChoose={result => changeMatch(connection, result)} onClose={() => setSearching(undefined)} />}
          </section>
        );
      })}
      {!ready && entries.some(entry => entry.query.isPending) && <EditSkeleton series={series} />}
      {ready && (
        <section className="tracking-panel tracking-edit">
          {series && activeTrakt && (
            <div className="tracking-stepper-row">
              <Stepper label="Season" min={0} options={seasonOptions} value={seasonText} disabled={Boolean(pending)} onChange={changeSeason} />
              <Stepper label="Episode" min={1} options={episodeOptions} value={episodeText}
                disabled={Boolean(pending)} onChange={value => changeDraft(traktKey, "episode", value)} />
            </div>
          )}
          {series && activeTrakt && traktEpisode && !traktEpisodeAired && (
            <p className="tracking-error" role="alert">
              {episodeOptions ? "Choose an episode in this season." : "Choose a season in this series."}
            </p>
          )}
          {series && combined && (
            <>
              {hasDifferences && (
                <p className="tracking-note">Progress differs. Updating advances each list up to your selection without lowering progress.</p>
              )}
              <Stepper label="Episodes watched" suffix={combinedLimit ? ` of ${combinedLimit}` : undefined} min={0}
                max={combinedLimit} value={combinedText} disabled={Boolean(pending)}
                onChange={value => changeDraft("combined", "count", value)} />
            </>
          )}
          {!activeTrakt && (
            <div className={`tracking-select${actionBlocked ? " disabled" : ""}`} aria-disabled={actionBlocked}>
              <span>List status</span>
              <CustomSelect className="full-width" placeholder="Choose status" value={currentStatus}
                options={LIST_STATUSES.map(value => ({ value, label: value }))}
                onChange={value => {
                  if (actionBlocked || !value) return;
                  const next = value as ListStatus;
                  setStatus(next);
                  apply("status", () => ({ type: "status", status: next }));
                }} />
            </div>
          )}
          <div className="tracking-primary-row">
            {series && activeTrakt ? (
              <>
                <FocusableButton className="tracking-primary-btn" disabled={actionBlocked || !traktEpisode || !traktEpisodeAired} onClick={() =>
                  apply("episode", () => traktEpisode && ({ type: "episodes", episodes: [traktEpisode], watched: !traktWatched }))}>
                  {savingLabel("episode", traktWatched ? "Mark unwatched" : "Mark watched")}
                </FocusableButton>
                {traktEpisodeAired && earlier.length > 1 && Boolean(currentProgress?.available?.length) && (
                  <FocusableButton className="tracking-secondary-btn" disabled={actionBlocked}
                    onClick={() => apply("earlier", () => ({ type: "episodes", episodes: earlier, watched: true }))}>
                    {savingLabel("earlier", "Mark through here")}
                  </FocusableButton>
                )}
              </>
            ) : (
              <FocusableButton className="tracking-primary-btn" disabled={actionBlocked ||
                (combined && series && (combinedEpisode === undefined || combinedEpisode <= lowestCount))} onClick={() => {
                if (!series) apply("progress", () => ({ type: "movie", watched: !movieWatched }),
                  progress => progress.movieWatched === movieWatched);
                else if (combined) apply("progress", (_service, _match, progress) =>
                  combinedEpisode !== undefined && combinedEpisode <= (progress.total ?? 100_000)
                    ? { type: "progress", count: combinedEpisode } : undefined,
                progress => combinedEpisode !== undefined && progress.count < combinedEpisode);
                else apply("progress", (service, match, progress) => {
                  const count = draftCount(service, match, progress);
                  return count !== undefined && count <= (progress.total ?? 100_000) ? { type: "progress", count } : undefined;
                });
              }}>{savingLabel("progress", series ? "Save progress" : movieWatched ? "Mark unwatched" : "Mark watched")}</FocusableButton>
            )}
          </div>
          <RatingStars value={currentScore} disabled={actionBlocked}
            pending={pending === "rating" || pending === "remove-rating"}
            onRate={score => apply("rating", () => ({ type: "rating", score }))}
            onClear={() => apply("remove-rating", () => ({ type: "rating" }), progress => progress.score !== undefined)} />
          {canDelete && (confirmDelete ? (
            <div className="tracking-delete" role="alertdialog" aria-label="Confirm removal">
              <p>{activeTrakt ? "Remove this title’s watch history from Trakt?" : `Remove this title from ${listName}?`}</p>
              <div className="tracking-inline-actions">
                <FocusableButton className="tracking-secondary-btn" onClick={() => setConfirmDelete(false)}>Cancel</FocusableButton>
                <FocusableButton className="tracking-danger-btn" disabled={actionBlocked}
                  onClick={() => apply("delete", () => ({ type: "delete" }), progress => progress.hasEntry)}>
                  {savingLabel("delete", "Remove")}
                </FocusableButton>
              </div>
            </div>
          ) : (
            <FocusableButton className="tracking-link-btn danger tracking-remove" disabled={actionBlocked}
              onClick={() => setConfirmDelete(true)}>
              <LuTrash2 size={15} /> {activeTrakt ? "Remove watch history" : "Remove from list"}
            </FocusableButton>
          ))}
        </section>
      )}
      {error && <p className="tracking-error" role="alert">{error}</p>}
      {notice && <p className="tracking-notice" role="status">{notice}</p>}
      {failures.length > 0 && (
        <div className="tracking-failures" role="alert">
          {failures.map(({ write, message }) => <p className="tracking-error" key={write.connection.service}>
            {serviceName(write.connection.service)} · {message}
          </p>)}
          <FocusableButton className="tracking-secondary-btn" disabled={Boolean(pending || searching)}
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

  if (accounts.isPending) return <WorkspaceSkeleton series={title.kind === "series"} />;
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
        <div className="tracking-choices" role="group" aria-label="Tracking service">
          {choices.map(value => (
            <FocusableButton key={value} className={`tracking-choice${selected === value ? " active" : ""}`}
              aria-pressed={selected === value}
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
          <p className="tracking-note">Your connected lists are set to show tracking for anime only.</p>
          <FocusableButton className="tracking-secondary-btn" onClick={() => onSetup()}>Tracking settings</FocusableButton>
        </>
      ) : null}
    </>
  );
}

export function TrackingDialog({ open, title, artwork, preferredService, onClose, onSetup }: {
  open: boolean; title: TrackingTitle; artwork?: { poster?: string; backdrop?: string }; preferredService?: TrackerId; onClose: () => void; onSetup: (service?: TrackerId) => void;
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
            <div className={`tracking-hero${artwork?.backdrop ? " has-backdrop" : ""}`}>
              {artwork?.backdrop && <img className="tracking-hero-backdrop" src={artwork.backdrop} alt="" />}
              <div className="tracking-hero-poster">
                {artwork?.poster ? <img src={artwork.poster} alt="" /> : <LuClapperboard size={22} />}
              </div>
              <div className="tracking-hero-text">
                <span className="tracking-hero-eyebrow">Track</span>
                <Dialog.Title>{title.title}</Dialog.Title>
                <Dialog.Description>
                  {[title.kind === "movie" ? "Movie" : "TV series",
                    title.episode ? `S${String(title.episode.season).padStart(2, "0")}E${String(title.episode.episode).padStart(2, "0")}` : undefined,
                  ].filter(Boolean).join(" · ")}
                </Dialog.Description>
              </div>
              <FocusableButton className="tracking-icon-btn tracking-close" focusKey="CONTENT_TRACK_CLOSE" aria-label="Close"
                title="Close" disabled={busy} onClick={onClose}>
                <LuX size={18} />
              </FocusableButton>
            </div>
            {open && <TrackingPicker key={title.scope} title={title} preferredService={preferredService} onSetup={onSetup} onBusy={setBusy} />}
          </Dialog.Content>
        </DialogFocusProvider>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
