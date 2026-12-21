import { useCallback, useEffect, useMemo, useState, type CSSProperties } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import {
  LuArrowDownNarrowWide,
  LuArrowDownWideNarrow,
  LuPencil,
  LuRefreshCw,
  LuSearch,
  LuSquareCheck,
  LuTrash2,
  LuX,
} from "react-icons/lu";
import { deleteLocalEpisodes } from "../../lib/localContent/delete";
import { checkLocalPaths, listLocalFolder, type LocalPathStatus } from "../../lib/localContent/files";
import { forgetLocalImports } from "../../lib/localContent/forget";
import { localContentLink } from "../../lib/localContent/library";
import {
  getEpisodeLabel,
  naturalCompare,
  scanEpisodes,
  type LocalEpisode,
  type LocalTitle,
} from "../../lib/localContent/model";
import {
  isLocalEpisodeWatched,
  markLocalEpisodesWatched,
  readLocalProgress,
} from "../../lib/localContent/progress";
import { getLocalPlayerParams } from "../../lib/localContent/playback";
import { settingsStorage } from "../../lib/storage";
import useLocalContentStore from "../../lib/zustand/localContentStore";
import { toast } from "../../lib/zustand/toastStore";
import { isTauriRuntime } from "../../platform/host";
import { ConfirmActionDialog } from "../extensions/ConfirmActionDialog";
import { FocusableButton } from "../layout/FocusableButton";
import { LocalContentDialog } from "../library/LocalContentDialog";
import { EpisodeDetailsDialog, type EpisodeDetails } from "./EpisodeDetailsDialog";
import { EpisodeRow } from "./EpisodeRow";
import { SeasonSelector } from "./SeasonSelector";

function describeSelectedFiles(episodes: readonly LocalEpisode[], uris: ReadonlySet<string>): string {
  const names = episodes.filter((ep) => uris.has(ep.uri)).map((ep) => ep.name);
  const shown = names.slice(0, 3).join(", ");
  const extra = names.length > 3 ? ` + ${names.length - 3} more` : "";
  return `${shown}${extra}`;
}

export function LocalSeasonList({
  title,
  themeStyle,
  onForgotten,
}: {
  title: LocalTitle;
  themeStyle?: CSSProperties;
  onForgotten?: () => void;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const progressRevision = useLocalContentStore((state) => state.progressRevision);

  const [folder, setFolder] = useState("");
  const [editing, setEditing] = useState(false);
  const [rescanning, setRescanning] = useState(false);
  const [error, setError] = useState("");
  const [details, setDetails] = useState<EpisodeDetails | null>(null);
  const [episodeSearch, setEpisodeSearch] = useState("");
  const [sortOrder, setSortOrder] = useState<"asc" | "desc">("asc");
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmForget, setConfirmForget] = useState(false);
  const [pathStatus, setPathStatus] = useState<LocalPathStatus | null>(null);

  const verifyPaths = useCallback(async () => {
    if (!isTauriRuntime()) return;
    try {
      const status = await checkLocalPaths(
        title.folderUri,
        title.episodes.map((episode) => episode.uri),
      );
      setPathStatus(status);
    } catch (reason) {
      setPathStatus({
        folderAccessible: false,
        missingFiles: title.episodes.map((episode) => episode.uri),
        folderError: reason instanceof Error ? reason.message : String(reason),
      });
    }
  }, [title.folderUri, title.episodes]);

  useEffect(() => {
    void verifyPaths();
  }, [verifyPaths]);

  useEffect(() => {
    setSelected(new Set());
    setSelecting(false);
  }, [title.id, folder]);

  const seasons = useMemo(
    () =>
      [...new Set(title.episodes.map((episode) => episode.folder))]
        .sort(naturalCompare)
        .map((name) => ({ title: name })),
    [title.episodes],
  );
  const activeSeason =
    seasons.find((season) => season.title === folder) || seasons[0] || null;
  const seasonEpisodes = useMemo(
    () => title.episodes.filter((episode) => episode.folder === activeSeason?.title),
    [title.episodes, activeSeason?.title],
  );
  const displayedEpisodes = useMemo(() => {
    const query = episodeSearch.trim().toLowerCase();
    const matched = query
      ? seasonEpisodes.filter((episode) =>
          getEpisodeLabel(episode, title).toLowerCase().includes(query),
        )
      : seasonEpisodes;
    return sortOrder === "desc" ? [...matched].reverse() : matched;
  }, [seasonEpisodes, episodeSearch, sortOrder, title]);

  const missingSet = useMemo(
    () => new Set(pathStatus?.missingFiles ?? []),
    [pathStatus?.missingFiles],
  );

  const rescan = async () => {
    setRescanning(true);
    setError("");
    try {
      const episodes = await scanEpisodes(
        title.folderUri,
        listLocalFolder,
        undefined,
        !title.rootFilesOnly,
      );
      const latest = useLocalContentStore.getState().titles.find((item) => item.id === title.id);
      if (latest) {
        useLocalContentStore.getState().saveTitles([{ ...latest, episodes }]);
      }
      await verifyPaths();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setRescanning(false);
    }
  };

  const applyWatch = (uris: string[], watched: boolean) => {
    markLocalEpisodesWatched(title, uris, watched);
    setSelecting(false);
    setSelected(new Set());
  };

  const executeDelete = async () => {
    if (selected.size === 0 || deleting) return;
    setConfirmDelete(false);
    setDeleting(true);
    setError("");
    try {
      await deleteLocalEpisodes(title.id, [...selected], queryClient);
      setSelected(new Set());
      setSelecting(false);
      const stillExists = useLocalContentStore
        .getState()
        .titles.some((item) => item.id === title.id);
      if (!stillExists) onForgotten?.();
      else await verifyPaths();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setDeleting(false);
    }
  };

  const forgetTitle = () => {
    forgetLocalImports(new Set([localContentLink(title.id)]), queryClient);
    onForgotten?.();
  };

  const showEpisodeSearch = seasonEpisodes.length > 8 || Boolean(episodeSearch);
  const watchedThreshold = settingsStorage.getWatchedFraction();
  const singleSelectedUri = selected.size === 1 ? [...selected][0] : undefined;
  const singleSelectedIndex = singleSelectedUri
    ? seasonEpisodes.findIndex((episode) => episode.uri === singleSelectedUri)
    : -1;

  return (
    <section className="content-episodes-section" aria-label="Local episodes">
      <div className="local-content-actions">
        <h2>On this device</h2>
        <FocusableButton className="content-secondary-button" onClick={() => setEditing(true)}>
          <LuPencil size={16} /> Edit metadata
        </FocusableButton>
        {isTauriRuntime() && (
          <FocusableButton
            className="content-secondary-button"
            disabled={rescanning}
            onClick={() => void rescan()}
          >
            <LuRefreshCw size={16} className={rescanning ? "spin" : ""} /> Rescan folder
          </FocusableButton>
        )}
        {seasonEpisodes.length > 0 && (
          <FocusableButton
            className="content-secondary-button"
            disabled={deleting}
            onClick={() => {
              if (selecting) {
                setSelecting(false);
                setSelected(new Set());
              } else {
                setSelecting(true);
              }
            }}
          >
            <LuSquareCheck size={16} /> {selecting ? "Done" : "Select episodes"}
          </FocusableButton>
        )}
      </div>

      {pathStatus && !pathStatus.folderAccessible && (
        <div className="local-warning-banner" role="alert">
          <strong>{pathStatus.folderError || "Folder or drive unavailable."}</strong>
          <small>{title.folderUri}</small>
          <div className="local-content-actions">
            <FocusableButton className="content-secondary-button" onClick={() => void verifyPaths()}>
              Retry check
            </FocusableButton>
            <FocusableButton
              className="content-secondary-button"
              disabled={rescanning}
              onClick={() => void rescan()}
            >
              Rescan folder
            </FocusableButton>
            <FocusableButton
              className="content-secondary-button"
              onClick={() => setConfirmForget(true)}
            >
              Forget from Vega
            </FocusableButton>
          </div>
        </div>
      )}

      <div className="season-row">
        <SeasonSelector
          seasons={seasons}
          activeSeason={activeSeason}
          onChange={(season) => setFolder(season.title)}
          themeStyle={themeStyle}
        />
        {!showEpisodeSearch && seasonEpisodes.length > 1 && (
          <FocusableButton
            className="episode-sort-button"
            aria-label={sortOrder === "asc" ? "Sort episodes descending" : "Sort episodes ascending"}
            onClick={() => setSortOrder((prev) => (prev === "asc" ? "desc" : "asc"))}
          >
            {sortOrder === "asc" ? <LuArrowDownNarrowWide size={18} /> : <LuArrowDownWideNarrow size={18} />}
          </FocusableButton>
        )}
      </div>

      {showEpisodeSearch && (
        <div className="episode-tools">
          <div className="episode-search-field">
            <LuSearch size={17} />
            <input
              aria-label="Find episode"
              placeholder="Find episode"
              value={episodeSearch}
              onChange={(event) => setEpisodeSearch(event.target.value)}
            />
            {episodeSearch && (
              <button
                type="button"
                className="episode-search-clear"
                aria-label="Clear episode search"
                onClick={() => setEpisodeSearch("")}
              >
                <LuX size={18} />
              </button>
            )}
          </div>
          {seasonEpisodes.length > 1 && (
            <FocusableButton
              className="episode-sort-button"
              aria-label={sortOrder === "asc" ? "Sort episodes descending" : "Sort episodes ascending"}
              onClick={() => setSortOrder((prev) => (prev === "asc" ? "desc" : "asc"))}
            >
              {sortOrder === "asc" ? <LuArrowDownNarrowWide size={18} /> : <LuArrowDownWideNarrow size={18} />}
            </FocusableButton>
          )}
        </div>
      )}

      {selecting && (
        <div className="episode-selection-toolbar">
          <span>{selected.size} selected</span>
          <FocusableButton
            disabled={deleting}
            onClick={() => setSelected(new Set(displayedEpisodes.map((ep) => ep.uri)))}
          >
            Select all
          </FocusableButton>
          <FocusableButton disabled={deleting} onClick={() => setSelected(new Set())}>
            Clear
          </FocusableButton>
          <FocusableButton
            disabled={deleting || !selected.size}
            onClick={() => applyWatch([...selected], true)}
          >
            Mark watched
          </FocusableButton>
          <FocusableButton
            disabled={deleting || !selected.size}
            onClick={() => applyWatch([...selected], false)}
          >
            Mark unwatched
          </FocusableButton>
          {singleSelectedIndex >= 0 && (
            <FocusableButton
              disabled={deleting}
              onClick={() =>
                applyWatch(
                  seasonEpisodes.slice(0, singleSelectedIndex + 1).map((ep) => ep.uri),
                  true,
                )
              }
            >
              Mark up to here
            </FocusableButton>
          )}
          {isTauriRuntime() && (
            <FocusableButton
              disabled={deleting || !selected.size}
              onClick={() => setConfirmDelete(true)}
            >
              <LuTrash2 size={14} /> {deleting ? "Deleting…" : "Delete files…"}
            </FocusableButton>
          )}
          <FocusableButton
            disabled={deleting}
            onClick={() => {
              setSelecting(false);
              setSelected(new Set());
            }}
          >
            Exit selection
          </FocusableButton>
        </div>
      )}

      {error && (
        <p role="alert" className="local-content-error">
          {error}
        </p>
      )}

      <div className="content-episode-list">
        {displayedEpisodes.map((episode, index) => {
          const matched = title.metadata?.videos?.find(
            (video) => video.season === episode.season && video.episode === episode.episode,
          );
          const progress = progressRevision >= 0 ? readLocalProgress(episode.uri) : { position: 0, duration: 0 };
          const percent = progress.duration > 0 ? Math.min(100, (progress.position / progress.duration) * 100) : 0;
          const watched = isLocalEpisodeWatched(episode.uri, watchedThreshold);
          const missing = missingSet.has(episode.uri);
          return (
            <div key={episode.uri} className={`local-episode-item${missing ? " missing" : ""}`}>
              <EpisodeRow
                index={index}
                title={getEpisodeLabel(episode, title)}
                description={matched?.overview}
                image={matched?.thumbnail}
                localFilePath={missing ? undefined : episode.uri}
                progressPercent={percent}
                watched={watched}
                selecting={selecting}
                selected={selected.has(episode.uri)}
                extracting={false}
                hideDownload
                onDownload={() => {}}
                onToggleWatched={() => applyWatch([episode.uri], !watched)}
                onShowDetails={
                  matched?.overview
                    ? () =>
                        setDetails({
                          title: getEpisodeLabel(episode, title),
                          description: matched.overview!,
                          image: matched.thumbnail,
                        })
                    : undefined
                }
                onPlay={(event) => {
                  if (selecting || event?.ctrlKey || event?.metaKey) {
                    setSelecting(true);
                    setSelected((prev) => {
                      const next = new Set(prev);
                      if (next.has(episode.uri)) next.delete(episode.uri);
                      else next.add(episode.uri);
                      return next;
                    });
                    return;
                  }
                  if (missing) {
                    toast({
                      message: "File missing on disk. Check that the drive is connected or rescan the folder.",
                      type: "error",
                    });
                    return;
                  }
                  const params = getLocalPlayerParams(title, episode.uri);
                  if (params) navigate("/player", { state: { ...params, doNotTrack: true } });
                }}
              />
              {missing && <span className="local-missing-label">File missing on disk</span>}
            </div>
          );
        })}
      </div>

      {!displayedEpisodes.length && (
        <div className="episodes-inline-state">
          {episodeSearch.trim()
            ? `No episodes match "${episodeSearch.trim()}".`
            : "No videos found. Rescan the folder to update this title."}
        </div>
      )}

      <EpisodeDetailsDialog details={details} onClose={() => setDetails(null)} />
      <LocalContentDialog
        open={editing}
        onOpenChange={setEditing}
        title={title}
        themeStyle={themeStyle}
      />
      <ConfirmActionDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={selected.size === 1 ? "Delete video file?" : `Delete ${selected.size} video files?`}
        description={`Permanently delete ${describeSelectedFiles(seasonEpisodes, selected)} from disk? This cannot be undone. To remove this title from Vega without deleting files, use "Forget from Vega" in the title menu.`}
        confirmLabel="Delete permanently"
        focusKeyPrefix="DELETE_LOCAL_EPISODES"
        onConfirm={() => void executeDelete()}
      />
      <ConfirmActionDialog
        open={confirmForget}
        onOpenChange={setConfirmForget}
        title="Forget from Vega?"
        description={`Remove ${title.metadata?.title || title.name} from Vega, including saved progress, metadata, and links? Your video files on disk and online lists will stay untouched.`}
        confirmLabel="Forget"
        focusKeyPrefix="FORGET_MISSING_LOCAL"
        onConfirm={() => {
          setConfirmForget(false);
          forgetTitle();
        }}
      />
    </section>
  );
}
