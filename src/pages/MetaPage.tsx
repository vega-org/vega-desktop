import {ProviderMetadataDialog} from '../components/content/ProviderMetadataDialog';
import {LocalMetadataMenuDialog} from '../components/content/LocalMetadataMenuDialog';
import {ExternalTitleAttachDialog} from '../components/library/ExternalTitleAttachDialog';
import {LocalContentDialog} from '../components/library/LocalContentDialog';
import useMetadataOverrideStore, {metadataOverrideKey} from '../lib/zustand/metadataOverrideStore';
import {applyProviderEpisodeMetadata} from '../lib/providerEpisodeMetadata';
import { resolveEpisodeIds } from "../lib/utils/episodeIdentity";
import {LocalSeasonList} from '../components/content/LocalSeasonList';
import {forgetLocalImports} from '../lib/localContent/forget';
import {localContentLink} from '../lib/localContent/library';
import {
  canonicalAttachmentKeys,
  externalServiceLabel,
  importedForProvider,
  resolveExternalAttachment,
  type ExternalListRouteContext,
} from '../lib/library/externalListTypes';
import {safeExternalUrl} from '../lib/library/externalTitleHelpers';
import useExternalListStore, {linkExternalItemToTracker} from '../lib/zustand/externalListStore';
import {buildLocalTrackingScope, buildProviderTrackingScope} from '../lib/tracking/manualTracking';
import type {TrackerId} from '../lib/tracking/trackerAuth';
import {useQueryClient} from '@tanstack/react-query';
import {toast} from '../lib/zustand/toastStore';
import React, { useEffect, useMemo, useState, useRef } from "react";
import { openExternalUrl as openUrl } from "../platform/externalLinks";
import {isTauriRuntime, supportsMediaDownloads} from "../platform/host";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { FocusContext, useFocusable } from "@noriginmedia/norigin-spatial-navigation-react";
import { resume } from "@noriginmedia/norigin-spatial-navigation-core";
import { LuArrowDownNarrowWide, LuArrowDownWideNarrow, LuArrowLeft, LuCircleAlert, LuRefreshCw, LuSearch, LuX } from "react-icons/lu";
import { ContentDetailSkeleton } from "../components/content/ContentDetailSkeleton";
import { ContentHero } from "../components/content/ContentHero";
import { ContentOverview } from "../components/content/ContentOverview";
import { EpisodeDetailsDialog, type EpisodeDetails } from "../components/content/EpisodeDetailsDialog";
import { EpisodeRow } from "../components/content/EpisodeRow";
import { InfoStoryDialog } from "../components/content/InfoStoryDialog";
import { TrackingDialog } from "../components/tracking/TrackingDialog";
import { ResumeButton, type ResumeTarget } from "../components/content/ResumeButton";
import {LocalResumeButton} from '../components/content/LocalResumeButton';
import { LibraryCollectionDialog } from "../components/library/LibraryCollectionDialog";
import { SeasonSelector } from "../components/content/SeasonSelector";
import { DownloadServerDialog } from "../components/DownloadServerDialog";
import { FocusableButton } from "../components/layout/FocusableButton";
import { Skeleton } from "../components/ui/skeleton";
import { useArtworkPalette, useArtworkPaletteReady } from "../lib/hooks/useArtworkPalette";
import { useContentDetails } from "../lib/hooks/useContentInfo";
import { useEpisodes } from "../lib/hooks/useEpisodes";
import { useHeroImageLayout } from "../lib/hooks/useImageIsPortrait";
import type { EpisodeLink, Link, Stream, SkipInterval } from "../lib/providers/types";
import { installedLinkIdentity, providerTitleIdentity, sameProviderEpisode, sameProviderTitle } from "../lib/providers/linkIdentity";
import { supportsTrackerAccounts } from "../lib/tracking/trackerAccounts";
import type { TrackingTitle } from "../lib/tracking/types";
import type { LinkIdentity } from "../lib/providers/providerSources";
import { providerManager } from "../lib/services/ProviderManager";
import { cacheStorage, type WatchHistoryItem } from "../lib/storage";
import { settingsStorage } from "../lib/storage/SettingsStorage";
import { getProgressClearedAt } from "../lib/sync/syncService";
import { hasExcludedQualityInText } from "../lib/streamQuality";
import { createEpisodeDownloadId } from "../lib/downloadId";
import {
  findEpisodeDownload,
  findEpisodeSubtitleDownloads,
  resolveEpisodeDownloadId,
} from "../lib/downloadLibrary";
import {
  buildOfflinePlayerStateForDownload,
  findCompletedDownloadForInfo,
} from "../lib/player/offlineContinueWatching";
import {
  episodesUpTo,
  markEpisodesWatched,
  readEpisodeProgress,
  toChronologicalEpisodes,
} from "../lib/utils/episodeProgress";
import useContentStore from "../lib/zustand/contentStore";
import { useDownloadStore } from "../lib/zustand/downloadStore";
import { ensureTorrentEnabled } from "../lib/zustand/torrentConsentStore";
import { isTorrentStream } from "../lib/services/torrentStreamService";
import useWatchHistoryStore from "../lib/zustand/watchHistrory";
import useWatchListStore from "../lib/zustand/watchListStore";
import "./MetaPage.css";

const EPISODE_SORT_ORDER_KEY_PREFIX = "episodeSortOrder";

type EpisodeIdentity = Partial<Pick<EpisodeLink, "id" | "sourceLink" | "link" | "seasonNumber" | "episodeNumber">>;

// Downloads play from a file path; sourceLink then holds the provider link.
const episodeKeys = (episode?: EpisodeIdentity) =>
  [episode?.id, episode?.sourceLink, episode?.link].filter((key): key is string => Boolean(key));

const findEpisodeIndex = (rows: EpisodeIdentity[], episode?: EpisodeIdentity, rule?: LinkIdentity) =>
  episode ? rows.findIndex(row => {
    if (!episode.link?.startsWith("vega-sync://")) return sameProviderEpisode(row, episode, rule);
    const parsed = suggestEpisode(row as EpisodeLink);
    if (episode.episodeNumber == null) return Boolean((row as EpisodeLink).title && (row as EpisodeLink).title === (episode as EpisodeLink).title);
    return episode.episodeNumber === parsed.episode &&
      (parsed.season == null || episode.seasonNumber == null || parsed.season === episode.seasonNumber);
  }) : -1;

const seasonRows = (season: Link | null, episodeList: EpisodeLink[] | undefined, fallbackType?: string) => ({
  rows: (season?.episodesLink ? episodeList || [] : season?.directLinks || []) as EpisodeLink[],
  type: season?.episodesLink ? "series" : season?.directLinks?.[0]?.type || fallbackType || "movie",
});

/** Watched position of an episode: its history entry, else the player's saved progress. */
const readWatched = (entry: WatchHistoryItem, episode: EpisodeIdentity) => {
  if (
    entry.duration &&
    entry.duration > 0 &&
    (entry.timestamp || entry.lastPlayed || 0) > getProgressClearedAt()
  ) {
    return { position: entry.progress ?? entry.currentTime ?? 0, duration: entry.duration };
  }
  for (const key of episodeKeys(episode)) {
    try {
      const stored = JSON.parse(cacheStorage.getString(key) || "null");
      if (stored?.duration > 0) return { position: stored.position || 0, duration: stored.duration };
    } catch { /* Ignore invalid legacy progress. */ }
  }
  return { position: 0, duration: 0 };
};

interface DialogContext {
  id: string;
  title: string;
  poster: string;
  background?: string;
  synopsis?: string;
  showName?: string;
  episodeName?: string;
  seasonTitle?: string;
  episodeIndex?: number;
  type: "movie" | "series";
  imdbId?: string;
  sourceLink: string;
  downloaded?: boolean;
  downloadedServer?: string;
  downloadId?: string;
  skip?: SkipInterval[];
}

interface EpisodeSearchFieldProps {
  value: string;
  onChange: (value: string) => void;
  tvMode: boolean;
}

const EpisodeSearchField: React.FC<EpisodeSearchFieldProps> = ({
  value,
  onChange,
  tvMode,
}) => {
  const [isTyping, setIsTyping] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const { ref, focused, focusSelf } = useFocusable({
    focusable: tvMode,
    focusKey: "EPISODE_SEARCH_INPUT",
    onEnterPress: () => {
      setIsTyping(true);
      window.setTimeout(() => inputRef.current?.focus(), 0);
    },
    onFocus: (layout) => {
      layout.node.scrollIntoView({ behavior: "smooth", block: "nearest" });
    },
  });

  const stopTyping = () => {
    setIsTyping(false);
    window.setTimeout(() => {
      resume();
      focusSelf();
    }, 0);
  };

  return (
    <div
      ref={ref as any}
      className={`episode-search-field ${tvMode && focused ? "tv-focus" : ""}`}
      onClick={() => {
        setIsTyping(true);
        window.setTimeout(() => inputRef.current?.focus(), 0);
      }}
    >
      <LuSearch size={17} />
      <input
        ref={inputRef}
        aria-label="Find episode"
        placeholder="Find episode"
        tabIndex={tvMode ? -1 : 0}
        readOnly={tvMode ? !isTyping : false}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onBlur={stopTyping}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (
            e.key === "Escape" ||
            e.key === "ArrowDown" ||
            e.key === "ArrowUp"
          ) {
            e.preventDefault();
            inputRef.current?.blur();
          }
        }}
      />
      {value && (
        <button
          type="button"
          className="episode-search-clear"
          onClick={(e) => {
            e.stopPropagation();
            onChange("");
            inputRef.current?.focus();
          }}
          aria-label="Clear episode search"
        >
          <LuX size={18} />
        </button>
      )}
    </div>
  );
};

import { SyncedContent } from "./SyncedContent";
import { suggestEpisode } from "../lib/tracking/episode";
import { mainStorage, watchHistoryStorage } from "../lib/storage";

export const MetaPage: React.FC = () => {
  const { url } = useParams();
  return url?.startsWith("vega-sync://") ? <SyncedContent key={url} link={url} /> : <ProviderDetailsPage />;
};

const ProviderDetailsPage: React.FC = () => {
  const { url } = useParams<{ url: string }>();
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const handleBack = () => {
    const restoreRoot = (location.state as { sidebarRestoreRoot?: string } | null)
      ?.sidebarRestoreRoot;
    if (restoreRoot) {
      navigate(restoreRoot);
      return;
    }
    if (typeof window !== "undefined" && window.history.state?.idx === 0) {
      navigate(location.pathname.startsWith("/watchlist") ? "/watchlist" : "/");
      return;
    }
    navigate(-1);
  };
  const { provider, installedProviders } = useContentStore();
  const { addDownload, downloads, cancelDownload } = useDownloadStore();
  const watchList = useWatchListStore((state) => state.watchList);
  const setItemCollections = useWatchListStore((state) => state.setItemCollections);
  const removeItem = useWatchListStore((state) => state.removeItem);
  // Id of the only category, or undefined when there are none or several.
  const onlyCollectionId = useWatchListStore((state) =>
    state.collections.length === 1 ? state.collections[0].id : undefined,
  );
  const [collectionPickerOpen, setCollectionPickerOpen] = useState(false);
  const tvMode = settingsStorage.isTvModeEnabled();
  const canDownload = supportsMediaDownloads();
  const { ref: focusRef, focusKey } = useFocusable({ focusable: tvMode, trackChildren: true });

  const link = url || "";
  const queryClient = useQueryClient();
  const activeProviderValue = searchParams.get("provider") || provider?.value || "";
  const attachments = useExternalListStore((state) => state.attachments);
  const routeExternalItem = (location.state as { externalItem?: ExternalListRouteContext } | null)?.externalItem;
  const externalItem = useMemo(
    () => routeExternalItem ?? importedForProvider(attachments, activeProviderValue, link),
    [routeExternalItem, attachments, activeProviderValue, link],
  );
  const externalAttachment = useMemo(
    () => (externalItem ? resolveExternalAttachment(attachments, externalItem) : undefined),
    [attachments, externalItem],
  );
  const [externalAttachOpen, setExternalAttachOpen] = useState(false);
  const [importLocalAttachOpen, setImportLocalAttachOpen] = useState(false);
  const episodeSortOrderKey = `${EPISODE_SORT_ORDER_KEY_PREFIX}:${activeProviderValue}:${link}`;
  const { info, meta, localTitle, isLoading, error, refetch } = useContentDetails(link, activeProviderValue, externalItem);
  const [metadataOpen, setMetadataOpen] = useState(false);
  const manualMetadata = useMetadataOverrideStore(state => state.overrides[metadataOverrideKey(activeProviderValue, link)]);
  const [providerSeason, setActiveSeason] = useState<Link | null>(null);
  const activeSeason = useMemo(() => {
    if (!providerSeason?.directLinks) return providerSeason;
    return {
      ...providerSeason,
      directLinks: resolveEpisodeIds(providerSeason.directLinks).map(episode =>
        applyProviderEpisodeMetadata(episode, providerSeason.title, manualMetadata)),
    };
  }, [providerSeason, manualMetadata]);
  const [dialogStreams, setDialogStreams] = useState<Stream[]>([]);
  const [dialogEpisodeTitle, setDialogEpisodeTitle] = useState("");
  const [dialogContext, setDialogContext] = useState<DialogContext | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [isDownloadDialogOpen, setIsDownloadDialogOpen] = useState(false);
  const [isDialogLoading, setIsDialogLoading] = useState(false);
  const [extractingId, setExtractingId] = useState<string | null>(null);
  const [episodesProgress, setEpisodesProgress] = useState<Record<string, { position: number; duration: number }>>({});
  const [progressVersion, setProgressVersion] = useState(0);
  const [episodeSearch, setEpisodeSearch] = useState("");
  const [selectedEpisodes, setSelectedEpisodes] = useState<Set<string>>(new Set());
  const [selectingEpisodes, setSelectingEpisodes] = useState(false);
  const [batchProgress, setBatchProgress] = useState<string | null>(null);
  const [batchResult, setBatchResult] = useState("");
  const batchController = useRef<AbortController | null>(null);
  const downloadPrepController = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      downloadPrepController.current?.abort();
      downloadPrepController.current = null;
    };
  }, []);

  useEffect(() => {
    setSelectedEpisodes(new Set());
    setSelectingEpisodes(false);
    setBatchResult("");
    setBatchProgress(null);
    return () => {
      batchController.current?.abort();
      batchController.current = null;
    };
  }, [link, activeProviderValue, activeSeason?.title, activeSeason?.episodesLink]);

  useEffect(() => {
    if (!selectingEpisodes) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (batchController.current) batchController.current.abort();
      else {
        setSelectingEpisodes(false);
        setSelectedEpisodes(new Set());
      }
    };
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [selectingEpisodes]);

  const [episodeDetails, setEpisodeDetails] = useState<EpisodeDetails | null>(null);
  const [storyOpen, setStoryOpen] = useState(false);
  const [trackOpen, setTrackOpen] = useState(false);
  useEffect(() => setTrackOpen(false), [link, activeProviderValue]);
  const [sortOrder, setSortOrder] = useState<"asc" | "desc">(() =>
    localStorage.getItem(episodeSortOrderKey) === "desc" ? "desc" : "asc",
  );

  const excludedQualities = useMemo(() => settingsStorage.getExcludedQualities(), []);
  const filteredLinkList = useMemo(() => {
    if (!info?.linkList) return [];
    if (!excludedQualities.length) return info.linkList;
    const filtered = info.linkList.filter(
      (item: Link) => !hasExcludedQualityInText(item.title, excludedQualities),
    );
    return filtered.length ? filtered : info.linkList;
  }, [info?.linkList, excludedQualities]);

  useEffect(() => {
    document.querySelector<HTMLElement>(".layout-content")?.scrollTo(0, 0);
  }, [link]);

  useEffect(() => {
    setSortOrder(
      localStorage.getItem(episodeSortOrderKey) === "desc" ? "desc" : "asc",
    );
  }, [episodeSortOrderKey]);

  useEffect(() => {
    if (!filteredLinkList.length) {
      setActiveSeason(null);
      return;
    }
    const matching = providerSeason
      ? filteredLinkList.find((item: Link) => item.title === providerSeason.title)
      : undefined;
    if (matching) {
      if (matching !== providerSeason) setActiveSeason(matching);
      return;
    }
    const savedTitle = localStorage.getItem(`vega_season_${link}`);
    setActiveSeason(filteredLinkList.find((item: Link) => item.title === savedTitle) ?? filteredLinkList[0]);
  }, [filteredLinkList, providerSeason, link]);

  const { data: providerEpisodeList, isLoading: episodeLoading, error: episodeError } = useEpisodes(
    activeSeason?.episodesLink,
    activeProviderValue,
    !!activeSeason?.episodesLink,
  );
  const episodeList = useMemo(() => providerEpisodeList && resolveEpisodeIds(providerEpisodeList)
    .map(episode => applyProviderEpisodeMetadata(episode, activeSeason?.title || "", manualMetadata)),
    [providerEpisodeList, activeSeason?.title, manualMetadata]);


  const cachedPosterImage = searchParams.get("poster") || "";
  const cachedBgImage = searchParams.get("background") || searchParams.get("bg") || "";
  const bgImage = meta?.background || info?.image || cachedBgImage;
  const heroLayout = useHeroImageLayout(bgImage);
  const isPortrait = heroLayout.useCardHero;
  const posterImage = info?.poster || meta?.poster || cachedPosterImage || info?.image;
  const title = meta?.name || info?.title || "Untitled";
  const description = meta?.description || info?.synopsis || info?.description;
  const year = meta?.year || info?.year;
  const webUrl = info?.webUrl?.trim();
  const trailerUrl = info?.trailerUrl?.trim();
  const dynamicThemeEnabled = settingsStorage.isInfoPageDynamicThemeEnabled();
  const paletteArtwork = dynamicThemeEnabled
    ? bgImage || meta?.poster || cachedPosterImage || info?.image
    : null;
  const paletteStyle = useArtworkPalette(paletteArtwork);
  const paletteReady = useArtworkPaletteReady(paletteArtwork);
  const providerName = localTitle ? "Local content" :
    installedProviders.find((item) => item.value === activeProviderValue)?.display_name ||
    provider?.display_name ||
    activeProviderValue;

  useEffect(() => {
    const secondaryTitle = activeSeason?.title || "";
    const progressMap: Record<string, { position: number; duration: number }> = {};
    const readEpisodeProgressEntry = (episode: EpisodeLink, index: number) =>
      readEpisodeProgress(episode, [`resume_${title}_${secondaryTitle}_${index}`]);
    episodeList?.forEach((episode, index) => {
      const stored = readEpisodeProgressEntry(episode, index);
      if (stored) {
        progressMap[index] = stored;
      }
    });
    activeSeason?.directLinks?.forEach((episode, index) => {
      const stored = readEpisodeProgressEntry(episode, index);
      if (stored) {
        progressMap[`direct_${index}`] = stored;
      }
    });
    setEpisodesProgress(progressMap);
  }, [episodeList, activeSeason, title, progressVersion]);

  // Newest history entry for this title. History syncs between devices, so
  // episodes played in the mobile app count too.
  const watchHistory = useWatchHistoryStore((state) => state.history);
  const linkIdentity = useMemo(
    () => installedLinkIdentity(activeProviderValue),
    [activeProviderValue, installedProviders],
  );
  const lastWatched = useMemo(
    () =>
      watchHistory
        .filter(
          (item) =>
            sameProviderTitle(item.link, link, item.provider ? linkIdentity : undefined) &&
            item.episode &&
            (!item.provider || item.provider === activeProviderValue),
        )
        .reduce<WatchHistoryItem | undefined>((latest, item) => {
          const time = item.timestamp || item.lastPlayed || 0;
          return !latest || time > (latest.timestamp || latest.lastPlayed || 0) ? item : latest;
        }, undefined),
    [watchHistory, link, activeProviderValue, linkIdentity],
  );
  const [pendingResume, setPendingResume] = useState<{ season: string; episode: EpisodeIdentity } | null>(null);

  const selectedProvider = installedProviders.find(item => item.value === activeProviderValue);
  const trackedEpisode = lastWatched?.episode;
  const preferredTracker: TrackerId | undefined =
    externalItem?.service === "trakt" || externalItem?.service === "anilist" || externalItem?.service === "myanimelist"
      ? externalItem.service
      : undefined;
  const trackable: TrackingTitle | undefined = info && supportsTrackerAccounts() ? {
    scope: localTitle
      ? buildLocalTrackingScope(localTitle.id)
      : buildProviderTrackingScope(selectedProvider?.source?.author, activeProviderValue, providerTitleIdentity(link, linkIdentity)),
    title,
    kind: info.type === "movie" ? "movie" : "series",
    isAnime: info.isAnime === true || (!localTitle && selectedProvider?.type === "anime") ||
      externalItem?.service === "anilist" || externalItem?.service === "myanimelist" ||
      Boolean([...(info.tags ?? []), ...(meta?.genre ?? [])].some(genre => /^anime$/i.test(genre))),
    imdbId: info.imdbId || info.ids?.imdb || meta?.imdbId || externalItem?.imdbId,
    tmdbId: info.tmdbId || info.ids?.tmdb || externalItem?.tmdbId,
    ids: {
      trakt: externalItem?.service === "trakt" ? externalItem.remoteId : undefined,
      anilist: info.ids?.anilist ?? (externalItem?.service === "anilist" ? externalItem.remoteId : externalItem?.anilistId),
      myanimelist: info.ids?.mal ?? (externalItem?.service === "myanimelist" ? externalItem.remoteId : externalItem?.malId),
    },
    episode: trackedEpisode?.seasonNumber !== undefined && trackedEpisode.episodeNumber !== undefined
      ? { season: trackedEpisode.seasonNumber, episode: trackedEpisode.episodeNumber } : undefined,
  } : undefined;

  const play = (items: EpisodeLink[], index: number, type: string) => {
    const episode = items[index];
    if (episode && lastWatched?.episode?.link.startsWith("vega-sync://") &&
        findEpisodeIndex(items, lastWatched.episode, linkIdentity) === index) {
      const history = watchHistoryStorage.getWatchHistory().map(item =>
        item.link === link && item.syncedTitleId === lastWatched.syncedTitleId && item.timestamp === lastWatched.timestamp
          ? {...item, episode, id: episode.sourceLink || episode.id || episode.link, seasonTitle: activeSeason?.title}
          : item);
      mainStorage.setArray("watchHistory", history);
      useWatchHistoryStore.setState({history});
    }
    navigate("/player", {
      state: {
        episodeList: items,
        linkIndex: index,
        primaryTitle: title,
        secondaryTitle: activeSeason?.title || "",
        type,
        poster: { poster: posterImage, logo: meta?.logo || info?.logo, background: bgImage },
        trackingTitle: trackable,
        providerValue: activeProviderValue,
        infoUrl: link,
      },
    });
  };

  const { rows, type: rowType } = seasonRows(activeSeason, episodeList, info?.type);
  const chronologicalRows = useMemo(
    () => toChronologicalEpisodes(rows, activeSeason?.title || ""),
    [rows, activeSeason?.title],
  );

  // After switching season for a resume, play once its episodes arrive.
  useEffect(() => {
    if (!pendingResume || !lastWatched || activeSeason?.title !== pendingResume.season) return;
    if (activeSeason.episodesLink && episodeLoading) return;
    setPendingResume(null);
    const index = findEpisodeIndex(chronologicalRows, pendingResume.episode, linkIdentity);
    if (index < 0) return;
    const { position, duration } = readWatched(lastWatched, chronologicalRows[index]);
    const watched = duration > 0 && position / duration > settingsStorage.getWatchedFraction();
    play(chronologicalRows, watched && chronologicalRows[index + 1] ? index + 1 : index, rowType);
  }, [pendingResume, activeSeason, chronologicalRows, rowType, episodeLoading, linkIdentity]);

  const downloadList = useMemo(() => Object.values(downloads), [downloads]);

  const dialogDownloadedSubtitles = useMemo(() => {
    if (!dialogContext) return [];
    return findEpisodeSubtitleDownloads(downloadList, {
      downloadId: dialogContext.id,
      videoDownloadId: dialogContext.downloadId,
      infoUrl: link,
      link: dialogContext.sourceLink,
      seasonTitle: dialogContext.seasonTitle,
      episodeName: dialogContext.episodeName,
    })
      .filter((item) => item.status === "completed")
      .map((s) => {
        let subTitle = s.title;
        if (s.id.includes("_subtitle_")) {
          const parts = s.id.split("_subtitle_");
          if (parts[1]) subTitle = parts[1];
        }
        return {
          id: s.id,
          title: subTitle,
          language: s.title,
          filePath: s.filePath,
        };
      });
  }, [downloadList, dialogContext, link]);

  const isThemeLoading = dynamicThemeEnabled && (isLoading || !paletteReady);
  if ((isLoading && !info) || isThemeLoading) {
    return <ContentDetailSkeleton />;
  }

  if (error && !info) { const offlineDownload = findCompletedDownloadForInfo(downloads, link, activeProviderValue);
    return (
      <main className="content-detail-state">
        <span className="content-state-icon"><LuCircleAlert size={30} /></span>
        <h1>Could not load details</h1>
        <p>{error instanceof Error ? error.message : "Content was not found."}</p>
        <div className="content-state-actions">
          <FocusableButton className="content-secondary-button" onClick={handleBack}><LuArrowLeft size={18} /> Go back</FocusableButton>
          {offlineDownload && <FocusableButton className="content-primary-button" onClick={() => navigate("/player", { state: buildOfflinePlayerStateForDownload(offlineDownload, downloads, { fallbackProvider: activeProviderValue, fallbackInfoUrl: link }) })}>Play downloaded</FocusableButton>} <FocusableButton className={offlineDownload ? "content-secondary-button" : "content-primary-button"} onClick={() => void refetch()}><LuRefreshCw size={18} /> Retry</FocusableButton>
        </div>
      </main>
    );
  }

  if (!info) { return <ContentDetailSkeleton />; } const isInWatchList = localTitle ? localTitle.inLibrary !== false : watchList.some((item) => item.link === link);
  const toggleWatchList = () => {
    if (localTitle) {setCollectionPickerOpen(true); return;}
    // With one category, save to it or remove directly. With none or several,
    // ask where to save.
    if (!onlyCollectionId) setCollectionPickerOpen(true);
    else if (isInWatchList) removeItem(link);
    else
      setItemCollections({ title, poster: posterImage, link, provider: activeProviderValue }, [
        onlyCollectionId,
      ]);
  };

  const prepareDownload = async (
    episode: { title: string; link: string },
    index: number,
    type: string,
    groupTitle: string,
    exactId?: string,
    isLongPress = false,
  ) => {
    if (!canDownload) return;
    const isSingleMovie =
      type !== "series" &&
      !activeSeason?.episodesLink &&
      (activeSeason?.directLinks?.length || 0) <= 1;
    const baseId =
      exactId ||
      createEpisodeDownloadId({
        baseTitle: title,
        groupTitle,
        itemIndex: index,
        episodeName: episode.title,
        link: episode.link,
        isDirect: !activeSeason?.episodesLink,
        isSingleMovie,
      });
    const stored = findEpisodeDownload(Object.values(downloads), {
      downloadId: baseId,
      infoUrl: link,
      link: episode.link,
      seasonTitle: groupTitle,
      episodeName: episode.title,
    });
    const id =
      stored?.id ||
      resolveEpisodeDownloadId(baseId, downloads, {
        downloadId: baseId,
        infoUrl: link,
        link: episode.link,
        seasonTitle: groupTitle,
        episodeName: episode.title,
      });
    const finalTitle = `${title} S${groupTitle} E${index + 1}`;
    const newContext: DialogContext = {
      id,
      title: finalTitle,
      poster: posterImage,
      background: bgImage,
      synopsis: description,
      showName: title,
      episodeName: episode.title,
      seasonTitle: groupTitle,
      episodeIndex: index,
      type: type as "movie" | "series",
      imdbId: info.imdbId || meta?.imdbId,
      sourceLink: episode.link,
      downloaded: stored?.status === "completed",
      downloadedServer: stored?.server,
      downloadId: stored?.id || id,
      skip:
        (episode as any)?.skip ||
        (episode as any)?.skips ||
        (activeSeason as any)?.skip ||
        (activeSeason as any)?.skips,
    };

    setDialogEpisodeTitle(finalTitle);
    setDialogContext(newContext);
    setDialogStreams([]);
    setDialogError(null);

    const isQuickDownload =
      isTauriRuntime() &&
      Boolean(
        info.quickDownload ||
          activeSeason?.quickDownload ||
          (episode as any)?.quickDownload,
      ) &&
      !isLongPress &&
      stored?.status !== "completed";

    if (!isQuickDownload) {
      setIsDownloadDialogOpen(true);
    }

    downloadPrepController.current?.abort();
    const prepController = new AbortController();
    downloadPrepController.current = prepController;
    setIsDialogLoading(true);
    setExtractingId(id);
    try {
      const streams = await providerManager.getStream({
        link: episode.link,
        type,
        signal: prepController.signal,
        providerValue: activeProviderValue,
        isDownload: true,
      });
      if (prepController.signal.aborted) return;
      const validStreams = streams || [];
      setDialogStreams(validStreams);
      if (validStreams.length === 0) {
        setDialogError("No downloadable streams found.");
        if (isQuickDownload) {
          setIsDownloadDialogOpen(true);
        }
      } else if (isQuickDownload) {
        await executeQuickDownload(newContext, validStreams[0]);
        if (prepController.signal.aborted) return;
        setIsDownloadDialogOpen(false);
        setDialogStreams([]);
        setDialogContext(null);
        setDialogError(null);
      }
    } catch (caughtError) {
      if (prepController.signal.aborted) return;
      console.error("Failed to extract stream for download", caughtError);
      setDialogStreams([]);
      setDialogError(
        caughtError instanceof Error
          ? caughtError.message
          : "Failed to extract stream for download.",
      );
      if (isQuickDownload) {
        setIsDownloadDialogOpen(true);
      }
    } finally {
      if (downloadPrepController.current === prepController) {
        downloadPrepController.current = null;
        setIsDialogLoading(false);
        setExtractingId(null);
      }
    }
  };

  const executeDownloadVideo = async (
    targetContext: DialogContext,
    stream: Stream,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    if (!canDownload) return false;
    if (!isTauriRuntime()) {
      await openUrl(stream.link);
      return true;
    }
    if (isTorrentStream(stream) && !settingsStorage.isTorrentEnabled()) {
      const allowed = await ensureTorrentEnabled("download", { signal });
      if (!allowed) return false;
    }
    const resolvedSkip =
      stream.skip && stream.skip.length > 0
        ? stream.skip
        : (stream as any)?.skips && (stream as any).skips.length > 0
          ? (stream as any).skips
          : targetContext.skip;

    await addDownload({
      id: targetContext.id,
      title: targetContext.title,
      url: stream.link,
      server: stream.server,
      poster: targetContext.poster,
      background: targetContext.background,
      synopsis: targetContext.synopsis,
      provider: activeProviderValue || "unknown",
      infoUrl: link,
      sourceLink: targetContext.sourceLink,
      showName: targetContext.showName,
      episodeName: targetContext.episodeName,
      seasonTitle: targetContext.seasonTitle,
      episodeIndex: targetContext.episodeIndex,
      type: targetContext.type,
      imdbId: targetContext.imdbId,
      headers: stream.headers,
      skip: resolvedSkip,
      videoType: stream.type === "m3u8" || stream.link.includes(".m3u8") ? "m3u8" : stream.type,
    });
    return true;
  };

  const executeQuickDownload = async (
    targetContext: DialogContext,
    stream: Stream,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    if (signal?.aborted) return false;
    const started = await executeDownloadVideo(targetContext, stream, signal);
    if (!started) return false;
    if (!isTauriRuntime()) return true;

    if (!signal?.aborted && stream.subtitles && stream.subtitles.length > 0) {
      const sub = stream.subtitles[0];
      const subId = `${targetContext.id}_subtitle_${sub.title}`;
      await addDownload({
        id: subId,
        title: `${targetContext.title} ${sub.title} Subtitle`,
        url: sub.uri,
        server: "Subtitle",
        poster: targetContext.poster,
        background: targetContext.background,
        synopsis: targetContext.synopsis,
        provider: activeProviderValue || "unknown",
        infoUrl: link,
        sourceLink: targetContext.sourceLink,
        showName: targetContext.showName,
        episodeName: targetContext.episodeName,
        seasonTitle: targetContext.seasonTitle,
        episodeIndex: targetContext.episodeIndex,
        type: targetContext.type,
        imdbId: targetContext.imdbId,
        isSubtitle: true,
        videoType: sub.type?.includes("vtt") || sub.uri.includes(".vtt") ? "vtt" : "srt",
      });
    }
    return true;
  };

  const selectStream = async (stream: Stream) => {
    if (!dialogContext) return;
    const started = await executeDownloadVideo(dialogContext, stream);
    if (!started) return;
    setIsDownloadDialogOpen(false);
    setDialogStreams([]);
    setDialogContext(null);
    setDialogError(null);
  };

  const selectSubtitle = async (sub: { uri: string; title: string; language?: string; type?: string }) => {
    if (!canDownload) return;
    if (!dialogContext) return;
    if(!isTauriRuntime()){
      await openUrl(sub.uri);
      setIsDownloadDialogOpen(false);setDialogStreams([]);setDialogContext(null);setDialogError(null);
      return;
    }
    const subLabel =
      sub.language && sub.title.toLowerCase() === "online sub"
        ? `${sub.language}_${sub.title}`
        : sub.title;
    const subId = `${dialogContext.id}_subtitle_${subLabel}`;
    await addDownload({
      id: subId,
      title: `${dialogContext.title} ${subLabel} Subtitle`,
      url: sub.uri,
      server: "Subtitle",
      poster: dialogContext.poster,
      background: dialogContext.background,
      synopsis: dialogContext.synopsis,
      provider: activeProviderValue || "unknown",
      infoUrl: link,
      sourceLink: dialogContext.sourceLink,
      showName: dialogContext.showName,
      episodeName: dialogContext.episodeName,
      seasonTitle: dialogContext.seasonTitle,
      episodeIndex: dialogContext.episodeIndex,
      type: dialogContext.type,
      imdbId: dialogContext.imdbId,
      isSubtitle: true,
      videoType: sub.type?.includes("vtt") || sub.uri.includes(".vtt") ? "vtt" : "srt",
    });
    setIsDownloadDialogOpen(false);
    setDialogStreams([]);
    setDialogContext(null);
    setDialogError(null);
  };

  const displayedRows = rows
    .map((episode: any, sourceIndex: number) => ({ episode, sourceIndex }))
    .filter(({ episode }) =>
      !episodeSearch.trim() || episode.title?.toLowerCase().includes(episodeSearch.trim().toLowerCase()),
    );
  if (sortOrder === "desc") displayedRows.reverse();
  const runSelectedEpisodes = async (action: "copy" | "download") => {
    if (batchController.current || !selectedEpisodes.size) return;
    const controller = new AbortController();
    batchController.current = controller;
    setBatchResult("");
    const selected = rows.map((episode, sourceIndex) => ({ episode, sourceIndex }))
      .filter(({ episode }) => selectedEpisodes.has(episode.link));
    const links: string[] = [];
    let processed = 0;
    let skipped = 0;
    try {
      for (const [index, { episode, sourceIndex }] of selected.entries()) {
        if (controller.signal.aborted) break;
        setBatchProgress(`${action === "copy" ? "Finding links" : "Starting downloads"} ${index + 1}/${selected.length}`);
        try {
          const groupTitle = activeSeason?.title || "Default";
          const isSingleMovie =
            rowType !== "series" &&
            !activeSeason?.episodesLink &&
            (activeSeason?.directLinks?.length || 0) <= 1;
          const baseId = createEpisodeDownloadId({
            baseTitle: title,
            groupTitle,
            itemIndex: sourceIndex,
            episodeName: episode.title,
            link: episode.link,
            isDirect: !activeSeason?.episodesLink,
            isSingleMovie,
          });
          const currentDownloads = useDownloadStore.getState().downloads;
          const existingDownload = findEpisodeDownload(
            Object.values(currentDownloads),
            {
              downloadId: baseId,
              infoUrl: link,
              link: episode.link,
              seasonTitle: groupTitle,
              episodeName: episode.title,
            },
          );
          if (
            action === "download" &&
            existingDownload &&
            existingDownload.status !== "error"
          ) {
            skipped++;
            continue;
          }
          const id = resolveEpisodeDownloadId(baseId, currentDownloads, {
            downloadId: baseId,
            infoUrl: link,
            link: episode.link,
            seasonTitle: groupTitle,
            episodeName: episode.title,
          });
          const streams = await providerManager.getStream({
            link: episode.link, type: rowType, signal: controller.signal,
            providerValue: activeProviderValue, isDownload: true,
          });
          if (controller.signal.aborted) break;
          const stream = streams?.find((item) => /^https?:\/\//i.test(item.link));
          if (!stream) { skipped++; continue; }
          if (action === "copy") links.push(stream.link);
          else {
            const started = await executeQuickDownload({
              id, title: `${title} S${groupTitle} E${sourceIndex + 1}`,
              poster: posterImage, background: bgImage, synopsis: description,
              showName: title, episodeName: episode.title, seasonTitle: groupTitle,
              episodeIndex: sourceIndex, type: rowType as "movie" | "series",
              imdbId: info.imdbId || meta?.imdbId, sourceLink: episode.link,
              skip: (episode as any).skip || (episode as any).skips ||
                (activeSeason as any)?.skip || (activeSeason as any)?.skips,
            }, stream, controller.signal);
            if (!started) {
              skipped += selected.length - index;
              break;
            }
          }
          processed++;
        } catch (error) {
          if (controller.signal.aborted) break;
          console.warn("Failed to process selected episode", episode.link, error);
          skipped++;
        }
      }
      if (action === "copy" && links.length && !controller.signal.aborted) {
        await navigator.clipboard.writeText(links.join("\n"));
      }
      if (batchController.current === controller) {
        setBatchResult(controller.signal.aborted ? (action === "download" ? "Cancelled. Downloads already queued will continue." : "Copy cancelled.") :
          `${processed} ${action === "copy" ? "links copied" : "downloads queued"}${skipped ? `, ${skipped} skipped` : ""}.`);
      }
    } catch (error) {
      if (batchController.current === controller) setBatchResult(error instanceof Error ? error.message : "Could not copy links.");
    } finally {
      if (batchController.current === controller) {
        batchController.current = null;
        setBatchProgress(null);
      }
    }
  };

  const applyManualWatch = (episodesToMark: EpisodeLink[], watched: boolean) => {
    const secondaryTitle = activeSeason?.title || "";
    markEpisodesWatched(episodesToMark, watched, {
      title,
      poster: posterImage,
      background: bgImage,
      provider: activeProviderValue,
      infoUrl: link,
      type: rowType,
      seasonTitle: secondaryTitle || undefined,
      seasonEpisodes: chronologicalRows,
      getFallbackKeys: (ep) => {
        const idx = rows.findIndex((row) => row.link === ep.link);
        return idx >= 0 ? [`resume_${title}_${secondaryTitle}_${idx}`] : [];
      },
    });
    setProgressVersion((v) => v + 1);
  };

  const showEpisodeSearch = rows.length > 8 || Boolean(episodeSearch);
  const showEpisodeSort = rows.length > 1;

  // Same targets as the mobile app: resume the last episode, move on to the
  // next one once it is mostly watched, or start from the first.
  const watchedFraction = settingsStorage.getWatchedFraction();
  const watchedPercentThreshold = settingsStorage.getWatchedPercent();
  const syncedSeason = lastWatched?.episode?.link.startsWith("vega-sync://")
    ? lastWatched.episode.seasonNumber : undefined;
  const matchingSeason = syncedSeason == null ? undefined : filteredLinkList.find((season: Link) =>
    (season.seasonNumber ?? Number(season.title.match(/\b(?:season|s)\s*0*(\d+)\b/i)?.[1])) === syncedSeason);
  const lastSeason = matchingSeason ? (matchingSeason.title !== activeSeason?.title ? matchingSeason : undefined) :
    lastWatched?.seasonTitle && lastWatched.seasonTitle !== activeSeason?.title
      ? filteredLinkList.find((season: Link) => season.title === lastWatched.seasonTitle)
      : undefined;
  let resumeTarget: (ResumeTarget & { index?: number }) | null = null;
  if (lastWatched?.episode && lastSeason) {
    resumeTarget = {
      mode: "resume",
      seasonTitle: lastSeason.title,
      title: lastWatched.episode.title || lastWatched.episodeTitle || "Last episode",
    };
  } else {
    const index = lastWatched ? findEpisodeIndex(chronologicalRows, lastWatched.episode, linkIdentity) : -1;
    const episodeTitle = (i: number) => chronologicalRows[i].title?.trim() || `Episode ${i + 1}`;
    if (lastWatched && index >= 0) {
      const { position, duration } = readWatched(lastWatched, chronologicalRows[index]);
      const fraction = duration > 0 ? position / duration : 0;
      if (fraction <= watchedFraction) {
        resumeTarget = {
          mode: "resume",
          title: episodeTitle(index),
          index,
          progress: fraction || undefined,
          remainingSeconds: duration > 0 ? duration - position : undefined,
        };
      } else if (chronologicalRows[index + 1]) {
        resumeTarget = { mode: "next", title: episodeTitle(index + 1), index: index + 1 };
      }
    } else if (chronologicalRows.length > 1) {
      resumeTarget = { mode: "start", title: episodeTitle(0), index: 0 };
    }
  }
  const handleResume = () => {
    if (lastSeason && lastWatched?.episode) {
      setPendingResume({ season: lastSeason.title, episode: lastWatched.episode });
      setActiveSeason(lastSeason);
      localStorage.setItem(`vega_season_${link}`, lastSeason.title);
      return;
    }
    if (resumeTarget?.index !== undefined) play(chronologicalRows, resumeTarget.index, rowType);
  };
  const sortButton = showEpisodeSort ? (
    <FocusableButton
      className="episode-sort-button"
      focusKey="EPISODE_SORT_BUTTON"
      aria-label={sortOrder === "asc" ? "Sort episodes descending" : "Sort episodes ascending"}
      title={sortOrder === "asc" ? "Sort episodes descending" : "Sort episodes ascending"}
      onClick={() => {
        const nextOrder = sortOrder === "asc" ? "desc" : "asc";
        setSortOrder(nextOrder);
        localStorage.setItem(episodeSortOrderKey, nextOrder);
      }}
    >
      {sortOrder === "asc" ? (
        <LuArrowDownNarrowWide size={18} />
      ) : (
        <LuArrowDownWideNarrow size={18} />
      )}
    </FocusableButton>
  ) : null;
  const resumeButton = localTitle ? <LocalResumeButton title={localTitle} /> : resumeTarget ? <ResumeButton target={resumeTarget} onPress={handleResume} /> : null;
  const safeExtUrl = safeExternalUrl(externalItem?.url);
  const extServiceName = externalItem ? externalServiceLabel(externalItem.service) : undefined;
  const handleUnlinkSource = () => {
    if (!externalItem) return;
    useExternalListStore.getState().detachItem(externalItem.key, canonicalAttachmentKeys(externalItem));
    handleBack();
  };
  const openAttachedReplacement = (draft: { provider: string; link: string; poster?: string }) => {
    if (!externalItem) return;
    useExternalListStore.getState().attachItem(
      externalItem.key,
      { ...draft, title, imported: externalItem },
      canonicalAttachmentKeys(externalItem),
    );
    void linkExternalItemToTracker(externalItem, draft, installedProviders);
    const params = new URLSearchParams();
    params.set("provider", draft.provider);
    if (draft.poster || externalItem.poster) params.set("poster", draft.poster || externalItem.poster || "");
    navigate(`/watchlist/content/${encodeURIComponent(draft.link)}?${params.toString()}`, {
      replace: true,
      state: { externalItem },
    });
  };

  return (
    <FocusContext.Provider value={focusKey}>
      <main ref={focusRef} className="content-detail-page" style={paletteStyle}>
        <ContentHero
          title={title}
          background={bgImage}
          logo={meta?.logo || info.logo}
          year={year}
          runtime={meta?.runtime || info.runtime}
          rating={meta?.imdbRating || info.rating}
          genres={meta?.genre}
          tags={info.tags}
          onBack={handleBack}
          onMore={() => setMetadataOpen(true)}
          isPortrait={isPortrait}
          posterContain={heroLayout.containPoster}
          posterAspectRatio={heroLayout.posterAspectRatio}
          overview={
            isPortrait ? (
              <ContentOverview
                description={description}
                providerName={providerName}
                isSaved={isInWatchList}
                onSearch={() => navigate(`/search?q=${encodeURIComponent(title)}`)}
                onToggleSaved={toggleWatchList}
                onOpenWeb={webUrl ? () => void openUrl(webUrl) : undefined}
                onOpenStory={info.tmdbId || info.imdbId ? () => setStoryOpen(true) : undefined}
                onOpenTrailer={trailerUrl ? () => void openUrl(trailerUrl) : undefined}
                onTrack={trackable ? () => setTrackOpen(true) : undefined}
                primaryAction={resumeButton}
              />
            ) : undefined
          }
        />

        <div className="content-detail-inner">
          {!isPortrait && (
            <ContentOverview
              description={description}
              providerName={providerName}
              isSaved={isInWatchList}
              onSearch={() => navigate(`/search?q=${encodeURIComponent(title)}`)}
              onToggleSaved={toggleWatchList}
              onOpenWeb={webUrl ? () => void openUrl(webUrl) : undefined}
              onOpenStory={info.tmdbId || info.imdbId ? () => setStoryOpen(true) : undefined}
              onOpenTrailer={trailerUrl ? () => void openUrl(trailerUrl) : undefined}
              onTrack={trackable ? () => setTrackOpen(true) : undefined}
              primaryAction={resumeButton}
            />
          )}

          {localTitle ? <LocalSeasonList title={localTitle} themeStyle={paletteStyle} onForgotten={handleBack} /> : <section className="content-episodes-section" aria-label="Available links">
            <div className="episode-controls-bar">
              {/* Without the search field, the sort button sits beside the season picker. */}
              <div className="season-row">
                <SeasonSelector
                  seasons={filteredLinkList}
                  activeSeason={activeSeason}
                  themeStyle={paletteStyle}
                  onChange={(season) => {
                    setActiveSeason(season);
                    localStorage.setItem(`vega_season_${link}`, season.title);
                  }}
                />
                {!showEpisodeSearch && sortButton}
              </div>

              {showEpisodeSearch && (
                <div className="episode-tools">
                  <EpisodeSearchField
                    value={episodeSearch}
                    onChange={setEpisodeSearch}
                    tvMode={tvMode}
                  />
                  {sortButton}
                </div>
              )}
            </div>

            {selectingEpisodes && (
              <div className="episode-selection-toolbar">
                <span>{selectedEpisodes.size} selected</span>
                <FocusableButton disabled={Boolean(batchProgress)} onClick={() => setSelectedEpisodes(new Set(displayedRows.map(({ episode }) => episode.link)))}>Select all</FocusableButton>
                <FocusableButton disabled={Boolean(batchProgress)} onClick={() => setSelectedEpisodes(new Set())}>Clear</FocusableButton>
                <FocusableButton
                  disabled={Boolean(batchProgress) || !selectedEpisodes.size}
                  onClick={() => {
                    const marked = chronologicalRows.filter((ep) => selectedEpisodes.has(ep.link));
                    applyManualWatch(marked, true);
                    setSelectingEpisodes(false);
                    setSelectedEpisodes(new Set());
                  }}
                >
                  Mark watched
                </FocusableButton>
                <FocusableButton
                  disabled={Boolean(batchProgress) || !selectedEpisodes.size}
                  onClick={() => {
                    const marked = chronologicalRows.filter((ep) => selectedEpisodes.has(ep.link));
                    applyManualWatch(marked, false);
                    setSelectingEpisodes(false);
                    setSelectedEpisodes(new Set());
                  }}
                >
                  Mark unwatched
                </FocusableButton>
                {selectedEpisodes.size === 1 && (
                  <FocusableButton
                    disabled={Boolean(batchProgress)}
                    onClick={() => {
                      const selectedLink = Array.from(selectedEpisodes)[0];
                      const marked = episodesUpTo(chronologicalRows, selectedLink);
                      applyManualWatch(marked, true);
                      setSelectingEpisodes(false);
                      setSelectedEpisodes(new Set());
                    }}
                  >
                    Mark up to here
                  </FocusableButton>
                )}
                <FocusableButton disabled={Boolean(batchProgress) || !selectedEpisodes.size} onClick={() => void runSelectedEpisodes("copy")}>Copy links</FocusableButton>
                {isTauriRuntime() && <FocusableButton disabled={Boolean(batchProgress) || !selectedEpisodes.size} onClick={() => void runSelectedEpisodes("download")}>Download</FocusableButton>}
                {batchProgress ? <FocusableButton onClick={() => batchController.current?.abort()}>Cancel</FocusableButton> :
                  <FocusableButton onClick={() => { setSelectingEpisodes(false); setSelectedEpisodes(new Set()); setBatchResult(""); }}>Exit selection</FocusableButton>}
                <span role="status">{batchProgress || batchResult}</span>
              </div>
            )}

            {episodeLoading ? (
              <div className="content-skeleton-episode-grid" aria-label="Loading episodes">
                {Array.from({ length: 6 }, (_, index) => (
                  <div className="content-skeleton-episode-card" key={index}>
                    <Skeleton className="content-skeleton-thumbnail" />
                    <div className="content-skeleton-episode-copy">
                      <Skeleton />
                      <Skeleton />
                    </div>
                    <Skeleton className="content-skeleton-download" />
                  </div>
                ))}
              </div>
            ) : episodeError && !rows.length ? (
              <div className="episodes-inline-state error"><LuCircleAlert size={22} /><span>Episodes could not be loaded.</span></div>
            ) : displayedRows.length ? (
              <div className="content-episode-list">
                {displayedRows.map(({ episode, sourceIndex }, index) => {
                  const progressKey = activeSeason?.episodesLink ? String(sourceIndex) : `direct_${sourceIndex}`;
                  const progressData = episodesProgress[progressKey];
                  const progressPercent = progressData?.duration ? Math.min((progressData.position / progressData.duration) * 100, 100) : 0;
                  const isEpisodeWatched = progressPercent > watchedPercentThreshold;
                  const groupTitle = activeSeason?.title || "Default";
                  const isSingleMovie =
                    rowType !== "series" &&
                    !activeSeason?.episodesLink &&
                    (activeSeason?.directLinks?.length || 0) <= 1;
                  const baseId = createEpisodeDownloadId({
                    baseTitle: title,
                    groupTitle,
                    itemIndex: sourceIndex,
                    episodeName: episode.title,
                    link: episode.link,
                    isDirect: !activeSeason?.episodesLink,
                    isSingleMovie,
                  });
                  const storedDownload = findEpisodeDownload(downloadList, {
                    downloadId: baseId,
                    infoUrl: link,
                    link: episode.link,
                    seasonTitle: groupTitle,
                    episodeName: episode.title,
                  });
                  const id = storedDownload?.id || baseId;
                  const hasDownloadedSubtitles = findEpisodeSubtitleDownloads(
                    downloadList,
                    {
                      downloadId: baseId,
                      videoDownloadId: storedDownload?.id,
                      infoUrl: link,
                      link: episode.link,
                      seasonTitle: groupTitle,
                      episodeName: episode.title,
                    },
                  ).some((item) => item.status === "completed");
                  const storedDownloadId = storedDownload?.id || id;
                  const displayTitle =
                    episode.title?.trim() ||
                    (rows.length === 1
                      ? activeSeason?.title && activeSeason.title.toLowerCase() !== "default"
                        ? activeSeason.title
                        : "Play"
                      : `${activeSeason?.title || "Episode"} ${sourceIndex + 1}`);
                  return (
                    <EpisodeRow
                      key={`${episode.link}-${index}`}
                      index={index}
                      title={displayTitle}
                      description={episode.description}
                      image={episode.image}
                      progressPercent={progressPercent}
                      watched={isEpisodeWatched}
                      download={storedDownload}
                      hideDownload={!canDownload}
                      hasDownloadedSubtitles={hasDownloadedSubtitles}
                      extracting={extractingId === id}
                      selecting={selectingEpisodes}
                      selected={selectedEpisodes.has(episode.link)}
                      onToggleWatched={() => applyManualWatch([episode], !isEpisodeWatched)}
                      onPlay={(event) => {
                        if (selectingEpisodes || event?.ctrlKey || event?.metaKey) {
                          if (batchProgress) return;
                          setSelectingEpisodes(true);
                          setBatchResult("");
                          setSelectedEpisodes((previous) => {
                            const next = new Set(previous);
                            if (next.has(episode.link)) next.delete(episode.link);
                            else next.add(episode.link);
                            return next;
                          });
                        } else play(chronologicalRows, chronologicalRows.indexOf(episode), rowType);
                      }}
                      onDownload={(e) => {
                        const isLongPress = Boolean(e?.ctrlKey || e?.metaKey);
                        void prepareDownload(episode, sourceIndex, rowType, groupTitle, id, isLongPress);
                      }}
                      onDeleteDownload={() => void cancelDownload(storedDownloadId)}
                      onShowDetails={episode.description?.trim() ? () => setEpisodeDetails({
                        title: episode.title || displayTitle,
                        description: episode.description.trim(),
                        image: episode.image,
                      }) : undefined}
                    />
                  );
                })}
              </div>
            ) : (
              <div className="episodes-inline-state"><span>No playable links are available for this selection.</span></div>
            )}
          </section>}
        </div>

        <DownloadServerDialog
          isOpen={isDownloadDialogOpen}
          onClose={() => {
            downloadPrepController.current?.abort();
            downloadPrepController.current = null;
            setIsDownloadDialogOpen(false);
            setDialogStreams([]);
            setDialogContext(null);
            setDialogError(null);
            setIsDialogLoading(false);
            setExtractingId(null);
          }}
          streams={dialogStreams}
          loading={isDialogLoading}
          error={dialogError}
          onSelect={selectStream}
          episodeTitle={dialogEpisodeTitle}
          downloaded={dialogContext?.downloaded}
          downloadedServer={dialogContext?.downloadedServer}
          downloadedSubtitles={dialogDownloadedSubtitles}
          onSelectSubtitle={selectSubtitle}
          onDeleteSubtitle={(subId) => void cancelDownload(subId)}
          subtitleSearchContext={
            dialogContext
              ? {
                  query: dialogContext.imdbId || dialogContext.showName || title,
                  season: dialogContext.seasonTitle?.match(/\d+/)?.[0],
                  episode:
                    dialogContext.episodeName?.match(/(?:episode|ep|e)\s*(\d+)/i)?.[1] ||
                    (dialogContext.type === "series" && dialogContext.episodeIndex !== undefined
                      ? String(dialogContext.episodeIndex + 1)
                      : undefined),
                }
              : undefined
          }
          onDelete={() => {
            if (dialogContext?.downloadId) {
              void cancelDownload(dialogContext.downloadId);
              setIsDownloadDialogOpen(false);
              setDialogStreams([]);
              setDialogContext(null);
              setDialogError(null);
              setIsDialogLoading(false);
            }
          }}
        />
        <EpisodeDetailsDialog
          details={episodeDetails}
          onClose={() => setEpisodeDetails(null)}
        />
        {localTitle ? (
          <LocalMetadataMenuDialog
            open={metadataOpen}
            onOpenChange={setMetadataOpen}
            title={localTitle}
            themeStyle={paletteStyle}
            onRescan={isTauriRuntime() ? () => {
              void refetch().catch((reason) => {
                toast({
                  message: reason instanceof Error ? reason.message : String(reason),
                  type: "error",
                });
              });
            } : undefined}
            externalServiceLabel={extServiceName}
            onOpenExternal={safeExtUrl ? () => void openUrl(safeExtUrl) : undefined}
            onChangeLinkedSource={externalItem ? () => setExternalAttachOpen(true) : undefined}
            onUnlinkSource={externalItem ? handleUnlinkSource : undefined}
            onForget={() => {
              forgetLocalImports(new Set([localContentLink(localTitle.id)]), queryClient);
              handleBack();
            }}
          />
        ) : (
          <ProviderMetadataDialog
            open={metadataOpen}
            onOpenChange={setMetadataOpen}
            info={info}
            provider={activeProviderValue}
            link={link}
            themeStyle={paletteStyle}
            externalServiceLabel={extServiceName}
            onOpenExternal={safeExtUrl ? () => void openUrl(safeExtUrl) : undefined}
            onChangeLinkedSource={externalItem ? () => setExternalAttachOpen(true) : undefined}
            onUnlinkSource={externalItem ? handleUnlinkSource : undefined}
          />
        )}
        {externalItem && (
          <>
            <ExternalTitleAttachDialog
              open={externalAttachOpen}
              item={externalItem}
              currentAttachment={externalAttachment}
              onClose={() => setExternalAttachOpen(false)}
              onImportLocalFolder={() => {
                setExternalAttachOpen(false);
                setImportLocalAttachOpen(true);
              }}
              onManageProviders={() => navigate("/extensions")}
              onAttach={(draft) => {
                setExternalAttachOpen(false);
                openAttachedReplacement(draft);
              }}
            />
            <LocalContentDialog
              open={importLocalAttachOpen}
              attachExternalItem={externalItem}
              onOpenChange={setImportLocalAttachOpen}
              onSavedTitles={(titles) => {
                const saved = titles[0];
                if (!saved) return;
                openAttachedReplacement({
                  provider: "local",
                  link: localContentLink(saved.id),
                  poster: saved.metadata?.poster || externalItem.poster,
                });
              }}
            />
          </>
        )}
        {trackable && <TrackingDialog open={trackOpen} title={trackable} artwork={{ poster: posterImage, backdrop: bgImage }}
          preferredService={preferredTracker} onClose={() => setTrackOpen(false)}
          onSetup={service => navigate(service ? `/settings/tracking?tracker=${service}` : "/settings/tracking")} />}
        <InfoStoryDialog
          open={storyOpen}
          onClose={() => setStoryOpen(false)}
          title={title}
          description={description}
          backdrop={bgImage}
          imdbId={info.imdbId}
          tmdbId={info.tmdbId}
          type={info.type}
        />
        <LibraryCollectionDialog
          open={collectionPickerOpen}
          onOpenChange={setCollectionPickerOpen}
          item={{ title, poster: posterImage, link, provider: activeProviderValue }}
          restoreFocusKey="CONTENT_WATCHLIST"
        />
      </main>
    </FocusContext.Provider>
  );
};
