import React, {
  useEffect,
  useState,
  useCallback,
  useRef,
  useMemo,
} from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {isTauriRuntime} from "../platform/host";
import {supportsVlcLaunch} from "../platform/externalLinks";
import type { MpvTrack } from "../lib/player/PlayerEngine";
import { usePlayerEngine } from "../lib/hooks/usePlayerEngine";
import {useExitPresence} from '../lib/hooks/useExitPresence';
import { useMpvPlayer } from "../lib/hooks/useMpvPlayer";
import { useStream } from "../lib/hooks/useStream";
import { usePlayerProgress } from "../lib/hooks/usePlayerSettings";
import { useMediaSession } from "../lib/hooks/useMediaSession";
import useContentStore from "../lib/zustand/contentStore";
import useWatchHistoryStore from "../lib/zustand/watchHistrory";
import { useDownloadStore } from "../lib/zustand/downloadStore";
import { cacheStorage, mainStorage } from "../lib/storage";
import { findProviderHistory, installedLinkIdentity, providerTitleIdentity } from "../lib/providers/linkIdentity";
import { usePlaybackTracking } from "../components/tracking/usePlaybackTracking";
import { buildLocalTrackingScope, buildProviderTrackingScope } from "../lib/tracking/manualTracking";
import { supportsTrackerAccounts } from "../lib/tracking/trackerAccounts";
import type { TrackingTitle } from "../lib/tracking/types";
import { localContentId } from "../lib/localContent/library";
import useLocalContentStore from "../lib/zustand/localContentStore";
import {
  clearDiscordPresence,
  leavePlayerPresence,
  setWatchingPresence,
} from "../lib/discord/discordPresence";
import { PlayerControls } from "./PlayerControls";
import { PlayerInitError } from "./PlayerInitError";
import type { SkipInterval } from "../lib/providers/types";
import { currentMonitor, getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import { LogicalSize, PhysicalPosition } from "@tauri-apps/api/dpi";
import {
  FocusContext,
  useFocusable,
} from "@noriginmedia/norigin-spatial-navigation-react";
import { FocusableButton } from "../components/layout/FocusableButton";
import { AnimatedHourglass } from "../components/AnimatedHourglass";
import {
  getProgressClearedAt,
  syncFromSharedFolder,
} from "../lib/sync/syncService";
import { portable } from "../lib/sync/v2/wirePrivacy";
import { settingsStorage } from "../lib/storage/SettingsStorage";
import { AmbientBackground } from "../components/player/AmbientBackground";
import { useArtworkPalette } from "../lib/hooks/useArtworkPalette";
import { ControlsFocusProvider } from "../lib/context/ControlsFocusContext";
import {
  TorrentDisabledError,
  isTorrentStream,
  isTorrentUrl,
  resolveTorrentStreamUrl,
} from "../lib/services/torrentStreamService";
import { ensureTorrentEnabled } from "../lib/zustand/torrentConsentStore";

import {
  LuArrowLeft as ArrowLeft,
  LuChevronLeft as ChevronLeft,
  LuExternalLink as ExternalLink,
  LuList as ListIcon,
  LuPlay as Play,
  LuServer as Server,
  LuX as CloseIcon,
} from "react-icons/lu";
import "./PlayerPage.css";

interface PlayerLocationState {
  episodeList: any[];
  linkIndex: number;
  primaryTitle: string;
  secondaryTitle?: string;
  type: string;
  poster?: { poster?: string; logo?: string; background?: string };
  providerValue: string;
  infoUrl: string;
  doNotTrack?: boolean;
  localContent?: boolean;
  trackingTitle?: TrackingTitle;
  disableTracking?: boolean;
}

interface MediaTrackPreference {
  audioLang?: string;
  audioTitle?: string;
  audioLabel?: string;
  audioIndex?: number;
  subLang?: string;
  subTitle?: string;
  subLabel?: string;
  subIndex?: number;
  subOff?: boolean;
}

const getMediaPrefKey = (state?: PlayerLocationState | null) => {
  const rawId = state?.infoUrl || state?.primaryTitle || "";
  return `media_tracks_${rawId}`;
};

const getSavedTrackPreference = (
  state?: PlayerLocationState | null,
): MediaTrackPreference | null => {
  if (!state) return null;
  const key = getMediaPrefKey(state);
  return mainStorage.getObject<MediaTrackPreference>(key) || null;
};

const saveAudioPreference = (
  state: PlayerLocationState | undefined,
  track: MpvTrack,
  index?: number,
) => {
  if (!state) return;
  const key = getMediaPrefKey(state);
  const current = mainStorage.getObject<MediaTrackPreference>(key) || {};
  mainStorage.setObject<MediaTrackPreference>(key, {
    ...current,
    audioLang: track.lang?.trim() || undefined,
    audioTitle: track.title?.trim() || undefined,
    audioLabel: formatTrackLabel(track),
    audioIndex: index,
  });
};

const saveSubtitlePreference = (
  state: PlayerLocationState | undefined,
  trackOrOff: MpvTrack | "off",
  index?: number,
) => {
  if (!state) return;
  const key = getMediaPrefKey(state);
  const current = mainStorage.getObject<MediaTrackPreference>(key) || {};
  if (trackOrOff === "off") {
    mainStorage.setObject<MediaTrackPreference>(key, {
      ...current,
      subOff: true,
      subLang: undefined,
      subTitle: undefined,
      subLabel: undefined,
      subIndex: undefined,
    });
  } else {
    mainStorage.setObject<MediaTrackPreference>(key, {
      ...current,
      subOff: false,
      subLang: trackOrOff.lang?.trim() || undefined,
      subTitle: trackOrOff.title?.trim() || undefined,
      subLabel: formatTrackLabel(trackOrOff),
      subIndex: index,
    });
  }
};

function findBestMatchingAudioTrack(
  tracks: MpvTrack[],
  saved: MediaTrackPreference,
): MpvTrack | undefined {
  if (!tracks.length) return undefined;

  if (saved.audioLang) {
    const sl = saved.audioLang.trim().toLowerCase();
    const match = tracks.find((t) => {
      const l = t.lang?.trim().toLowerCase();
      if (!l) return false;
      if (l === sl) return true;
      if (l.length >= 2 && sl.length >= 2 && l.slice(0, 2) === sl.slice(0, 2)) {
        return true;
      }
      return false;
    });
    if (match) return match;
  }

  if (saved.audioLabel) {
    const match = tracks.find(
      (t) =>
        formatTrackLabel(t).toLowerCase() === saved.audioLabel!.toLowerCase(),
    );
    if (match) return match;
  }

  if (saved.audioTitle) {
    const st = saved.audioTitle.trim().toLowerCase();
    const match = tracks.find((t) => {
      const title = t.title?.trim().toLowerCase();
      if (!title) return false;
      return title === st || title.includes(st) || st.includes(title);
    });
    if (match) return match;
  }

  if (saved.audioLang) {
    const sl = saved.audioLang.trim().toLowerCase();
    const match = tracks.find((t) => {
      const title = t.title?.trim().toLowerCase();
      return Boolean(title && title.includes(sl));
    });
    if (match) return match;
  }

  if (
    saved.audioIndex !== undefined &&
    saved.audioIndex >= 0 &&
    saved.audioIndex < tracks.length
  ) {
    return tracks[saved.audioIndex];
  }

  return undefined;
}

function findBestMatchingSubtitleTrack(
  tracks: MpvTrack[],
  saved: MediaTrackPreference,
): MpvTrack | undefined {
  if (!tracks.length) return undefined;

  if (saved.subLang) {
    const sl = saved.subLang.trim().toLowerCase();
    const isLangMatch = (t: MpvTrack) => {
      const l = t.lang?.trim().toLowerCase();
      if (!l) return false;
      if (l === sl) return true;
      return l.length >= 2 && sl.length >= 2 && l.slice(0, 2) === sl.slice(0, 2);
    };
    const textMatch = tracks.find((t) => !(t as any).isBitmapSub && isLangMatch(t));
    if (textMatch) return textMatch;
    const match = tracks.find(isLangMatch);
    if (match) return match;
  }

  if (saved.subLabel) {
    const isLabelMatch = (t: MpvTrack) =>
      formatTrackLabel(t).toLowerCase() === saved.subLabel!.toLowerCase();
    const textMatch = tracks.find((t) => !(t as any).isBitmapSub && isLabelMatch(t));
    if (textMatch) return textMatch;
    const match = tracks.find(isLabelMatch);
    if (match) return match;
  }

  if (saved.subTitle) {
    const st = saved.subTitle.trim().toLowerCase();
    const isTitleMatch = (t: MpvTrack) => {
      const title = t.title?.trim().toLowerCase();
      if (!title) return false;
      return title === st || title.includes(st) || st.includes(title);
    };
    const textMatch = tracks.find((t) => !(t as any).isBitmapSub && isTitleMatch(t));
    if (textMatch) return textMatch;
    const match = tracks.find(isTitleMatch);
    if (match) return match;
  }

  if (saved.subLang) {
    const sl = saved.subLang.trim().toLowerCase();
    const isLangInTitle = (t: MpvTrack) => {
      const title = t.title?.trim().toLowerCase();
      return Boolean(title && title.includes(sl));
    };
    const textMatch = tracks.find((t) => !(t as any).isBitmapSub && isLangInTitle(t));
    if (textMatch) return textMatch;
    const match = tracks.find(isLangInTitle);
    if (match) return match;
  }

  if (
    saved.subIndex !== undefined &&
    saved.subIndex >= 0 &&
    saved.subIndex < tracks.length &&
    !(tracks[saved.subIndex] as any)?.isBitmapSub
  ) {
    return tracks[saved.subIndex];
  }

  const downloadedTrack = tracks.find((t) => {
    const title = t.title?.toLowerCase() || "";
    return title.includes("downloaded") || title.includes("local");
  });
  if (downloadedTrack) return downloadedTrack;

  return undefined;
}

const formatTrackLabel = (track: {
  id: number;
  title?: string;
  lang?: string;
}) => {
  const title = track.title?.trim();
  const language = track.lang?.trim();
  if (
    title &&
    language &&
    title.toLocaleLowerCase() !== language.toLocaleLowerCase()
  ) {
    return `${title} · ${language.toUpperCase()}`;
  }
  return title || language?.toUpperCase() || `Track ${track.id}`;
};

export const PlayerPage: React.FC = () => {
  const location = useLocation();
  const navigate = useNavigate();
  const state = location.state as PlayerLocationState | undefined;
  const [syncReady, setSyncReady] = useState(false);

  useEffect(() => {
    let mounted = true;
    if (state?.localContent) { setSyncReady(true); return; }
    syncFromSharedFolder()
      .catch((error) => console.warn("[VegaSync] Player sync failed:", error))
      .finally(() => {
        if (mounted) setSyncReady(true);
      });
    return () => {
      mounted = false;
    };
  }, []);

  if (!state) {
    return (
      <div className="player-page">
        <div className="player-error">
          <p>No playback data provided.</p>
          <button onClick={() => navigate(-1)}>Go Back</button>
        </div>
      </div>
    );
  }

  if (!syncReady) {
    return (
      <div className="player-page">
        <div className="player-loading">
          <AnimatedHourglass />
        </div>
      </div>
    );
  }

  return <PlayerInner key={state.infoUrl} state={state} />;
};

interface PlayerInnerProps {
  state: PlayerLocationState;
}

const PlayerInner: React.FC<PlayerInnerProps> = ({ state }) => {
  const { provider } = useContentStore();
  const [activeEpisodeIndex, setActiveEpisodeIndex] = useState(state.linkIndex);
  const activeEpisode = state.episodeList[activeEpisodeIndex];
  const dynamicInfoThemeEnabled =
    settingsStorage.isInfoPageDynamicThemeEnabled();
  const hourglassArtwork = dynamicInfoThemeEnabled
    ? state.poster?.poster || state.poster?.background
    : null;
  const artworkPalette = useArtworkPalette(hourglassArtwork);
  const hourglassSandColor = artworkPalette["--primary"] || "var(--primary)";

  const routeParams = useMemo(
    () => ({
      episodeList: state.episodeList,
      linkIndex: activeEpisodeIndex,
      type: state.type,
      primaryTitle: state.primaryTitle,
      secondaryTitle: state.secondaryTitle,
      providerValue: state.providerValue || provider?.value,
      infoUrl: state.infoUrl,
      doNotTrack: state.doNotTrack,
      localContent: state.localContent,
      poster: state.poster,
    }),
    [state, activeEpisodeIndex, provider?.value],
  );

  const {
    streamData,
    selectedStream,
    setSelectedStream,
    externalSubs,
    isLoading: streamLoading,
    error: streamError,
  } = useStream({
    activeEpisode,
    routeParams,
    provider: state.providerValue || provider?.value || "",
  });

  const isAndroid = isTauriRuntime() && navigator.userAgent.toLowerCase().includes("android");
  const useExternalPlayer =
    isAndroid && settingsStorage.isExternalPlayerEnabled();
  const useVlc = supportsVlcLaunch() && settingsStorage.isVlcEnabled();

  if ((useExternalPlayer || useVlc) && !selectedStream?.drm) {
    return (
      <TvPlayer
        state={state}
        activeEpisode={activeEpisode}
        streamLoading={streamLoading}
        streamError={streamError}
        streamData={streamData}
        selectedStream={selectedStream}
        setSelectedStream={setSelectedStream}
        isAndroid={isAndroid}
        useExternalPlayer={useExternalPlayer}
        useVlc={useVlc}
        hourglassSandColor={hourglassSandColor}
      />
    );
  }
  return (
    <DesktopPlayer
      state={state}
      activeEpisode={activeEpisode}
      activeEpisodeIndex={activeEpisodeIndex}
      setActiveEpisodeIndex={setActiveEpisodeIndex}
      streamLoading={streamLoading}
      streamError={streamError}
      streamData={streamData}
      selectedStream={selectedStream}
      setSelectedStream={setSelectedStream}
      externalSubs={externalSubs}
      routeParams={routeParams}
      hourglassSandColor={hourglassSandColor}
    />
  );
};

async function prepareVlcPlaybackTarget(
  playUrl: string,
  headers?: Record<string, string>,
  streamType?: string,
): Promise<{ url: string; headers: Record<string, string> | null }> {
  if (
    !/^https?:\/\//i.test(playUrl) ||
    /^https?:\/\/(?:127\.0\.0\.1|localhost)(?:[:/]|$)/i.test(playUrl)
  ) {
    return { url: playUrl, headers: headers || null };
  }
  const hasHeaders = Boolean(headers && Object.keys(headers).length > 0);
  const isHls =
    /hls|m3u8|mpegurl/i.test(streamType || "") ||
    /\.m3u8(?:[?#]|$)/i.test(playUrl);
  try {
    const port = await invoke<number | null>("get_stream_proxy_port");
    if (port && (hasHeaders || isHls)) {
      const params = new URLSearchParams();
      params.set("url", playUrl);
      if (hasHeaders && headers) {
        params.set("headers", JSON.stringify(headers));
      }
      const route = isHls ? "playlist.m3u8" : "source";
      return {
        url: `http://127.0.0.1:${port}/${route}?${params.toString()}`,
        headers: null,
      };
    }
  } catch {
    // Fall back to direct URL with headers if local proxy port is unavailable.
  }
  return { url: playUrl, headers: headers || null };
}

const TvPlayer: React.FC<any> = ({
  state,
  activeEpisode,
  streamLoading,
  streamError,
  streamData,
  selectedStream,
  setSelectedStream,
  isAndroid,
  useExternalPlayer,
  useVlc,
  hourglassSandColor,
}) => {
  const navigate = useNavigate();
  const { addItem } = useWatchHistoryStore();
  const [isLaunching, setIsLaunching] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);

  const {
    ref: focusRef,
    focusKey,
    focusSelf,
  } = useFocusable({
    focusable: true,
    trackChildren: true,
    isFocusBoundary: true,
    preferredChildFocusKey: streamLoading
      ? "PLAYER_LOADING_BACK"
      : "TV_SERVER_0",
  });

  useEffect(() => {
    const timer = setTimeout(() => focusSelf(), 50);
    return () => clearTimeout(timer);
  }, [focusSelf, streamLoading, streamError]);

  useEffect(() => () => {
    void clearDiscordPresence();
  }, []);

  useEffect(() => {
    // Save to watch history when opened
    if (state.primaryTitle && !state.doNotTrack) {
      addItem({
        id:
          activeEpisode?.sourceLink || activeEpisode?.id || activeEpisode?.link,
        title: state.primaryTitle,
        poster: state.poster?.poster || state.poster?.background || "",
        background: state.poster?.background,
        link: state.infoUrl || "",
        provider: state.providerValue || "",
        lastPlayed: Date.now(),
        playbackRate: 1,
        episodeTitle: state.secondaryTitle,
        seasonTitle: state.secondaryTitle,
        episode: activeEpisode,
        type: state.type,
      });
    }
  }, [state, activeEpisode?.link, addItem]);

  const handlePlayNative = useCallback(
    async (stream: any) => {
      if (!stream?.link) return;
      if (
        isTorrentStream(stream) &&
        isTauriRuntime() &&
        !settingsStorage.isTorrentEnabled()
      ) {
        const allowed = await ensureTorrentEnabled("play");
        if (!allowed) return;
      }
      setLaunchError(null);
      setIsLaunching(true);
      try {
        let playUrl = stream.link;

        if (isTorrentStream(stream)) {
          try {
            playUrl = await resolveTorrentStreamUrl(playUrl, state.type !== "movie"
              ? {
                  episodeLink: activeEpisode?.sourceLink || activeEpisode?.link,
                  episodeTitle: activeEpisode?.title,
                  seasonTitle: state.secondaryTitle,
                }
              : undefined);
          } catch (e) {
            console.error(
              "Failed to resolve torrent stream for external player",
              e,
            );
            throw e;
          }
        }

        if (isAndroid) {
          const { openUrl } = await import("@tauri-apps/plugin-opener");
          const headers = stream.headers ? JSON.stringify(stream.headers) : "";
          const external = useExternalPlayer ? "&external=1" : "";
          const intentUrl = `vega://play?url=${encodeURIComponent(playUrl)}&headers=${encodeURIComponent(headers)}${external}`;
          await openUrl(intentUrl);
        } else if (useVlc) {
          const vlcTarget = await prepareVlcPlaybackTarget(
            playUrl,
            stream.headers,
            stream.type,
          );
          await invoke("open_external_player", {
            url: vlcTarget.url,
            playerPath: settingsStorage.getVlcPath(),
            headers: vlcTarget.headers,
          });
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        console.error("Failed to open player", e);
        setLaunchError(message);
      } finally {
        // Keep loader visible for a couple seconds to cover the external player's startup time
        setTimeout(() => setIsLaunching(false), 2000);
      }
    },
    [
      isAndroid,
      useExternalPlayer,
      useVlc,
      activeEpisode?.sourceLink,
      activeEpisode?.link,
      activeEpisode?.title,
      state.secondaryTitle,
      state.type,
    ],
  );

  if (streamLoading) {
    return (
      <FocusContext.Provider value={focusKey}>
        <div
          ref={focusRef}
          className="player-page controls-visible"
          style={{
            backgroundImage: `url(${state.poster?.background})`,
            backgroundSize: "cover",
            backgroundPosition: "center",
          }}
        >
          <div
            className="player-page-overlay"
            style={{
              position: "absolute",
              inset: 0,
              backgroundColor: "rgba(0,0,0,0.92)",
            }}
          />
          <FocusableButton
            className="player-loading-back"
            focusKey="PLAYER_LOADING_BACK"
            onClick={() => navigate(-1)}
            aria-label="Go back"
          >
            <ArrowLeft size={23} />
          </FocusableButton>
          <div className="player-loading" style={{ background: "transparent" }}>
            <AnimatedHourglass sandColor={hourglassSandColor} />
            <span className="loading-text">Fetching Stream...</span>
          </div>
        </div>
      </FocusContext.Provider>
    );
  }

  if (streamError) {
    const bgUrl = state.poster?.background || state.poster?.poster;
    return (
      <div
        className="player-page controls-visible"
        style={{
          backgroundImage: bgUrl ? `url(${bgUrl})` : "none",
          backgroundSize: "cover",
          backgroundPosition: "center",
        }}
      >
        {bgUrl && (
          <div
            className="player-page-overlay"
            style={{
              position: "absolute",
              inset: 0,
              backgroundColor: "rgba(0,0,0,0.85)",
            }}
          />
        )}
        <div
          className="player-error"
          style={{ background: bgUrl ? "transparent" : "#000", zIndex: 1 }}
        >
          <p>{streamError.message || "Failed to load stream"}</p>
          <FocusableButton
            className="action-btn primary-btn"
            onClick={() => navigate(-1)}
          >
            Go Back
          </FocusableButton>
        </div>
      </div>
    );
  }

  return (
    <FocusContext.Provider value={focusKey}>
      <div
        ref={focusRef}
        className="tv-server-selection"
        style={{
          backgroundImage: `url(${state.poster?.background || state.poster?.poster})`,
        }}
      >
        <div className="tv-server-backdrop" />

        <div className="tv-server-shell">
          <header className="tv-server-header">
            <FocusableButton
              focusKey="TV_SERVER_BACK"
              className="tv-server-back"
              onClick={() => navigate(-1)}
              aria-label="Go back"
            >
              <ArrowLeft size={24} />
            </FocusableButton>
            <div className="tv-server-title-copy">
              <span className="tv-server-eyebrow">
                {isAndroid
                  ? useExternalPlayer
                    ? "Open in external player"
                    : "Play in Vega"
                  : "Open in VLC"}
              </span>
              <h1>{state.primaryTitle}</h1>
              {activeEpisode?.title && <p>{activeEpisode.title}</p>}
            </div>
          </header>

          {isLaunching ? (
            <div className="tv-server-launching">
              <div className="loading-spinner" />
              <span>
                {isAndroid && useExternalPlayer
                  ? "Opening app chooser…"
                  : isAndroid
                    ? "Opening Vega player…"
                    : "Opening VLC…"}
              </span>
            </div>
          ) : (
            <section className="tv-server-panel">
              {launchError && (
                <div
                  role="alert"
                  style={{
                    marginBottom: "14px",
                    padding: "10px 14px",
                    borderRadius: "10px",
                    background: "rgba(239, 68, 68, 0.16)",
                    border: "1px solid rgba(239, 68, 68, 0.35)",
                    color: "#fecaca",
                    fontSize: "0.92rem",
                  }}
                >
                  {launchError}
                </div>
              )}
              <div className="tv-server-panel-heading">
                <div className="tv-server-panel-icon">
                  <Server size={21} />
                </div>
                <div>
                  <h2>Server</h2>
                  <p>{streamData?.length || 0} available</p>
                </div>
              </div>

              <div className="tv-server-list">
                {streamData?.map((stream: any, idx: number) => (
                  <FocusableButton
                    key={stream.link + "-" + idx}
                    focusKey={"TV_SERVER_" + idx}
                    className={
                      "tv-server-card " +
                      (selectedStream?.link === stream.link ? "selected" : "")
                    }
                    onClick={async () => {
                      if (
                        isTorrentStream(stream) &&
                        isTauriRuntime() &&
                        !settingsStorage.isTorrentEnabled()
                      ) {
                        const allowed = await ensureTorrentEnabled("play");
                        if (!allowed) return;
                      }
                      setSelectedStream(stream);
                      if (!stream.drm) {
                        handlePlayNative(stream);
                      }
                    }}
                  >
                    <span className="tv-server-play">
                      <Play size={20} />
                    </span>
                    <span className="tv-server-name">
                      {stream.server || "Server " + (idx + 1)}
                    </span>
                    {stream.quality && (
                      <span className="tv-server-quality">
                        {stream.quality}
                      </span>
                    )}
                    {(() => {
                      const rawTags: string[] = Array.isArray(stream.tags)
                        ? stream.tags
                        : typeof stream.tag === "string"
                          ? [stream.tag]
                          : [];
                      const tags = rawTags
                        .map((t) => (typeof t === "string" ? t.trim() : ""))
                        .filter(
                          (t) =>
                            Boolean(t) &&
                            t.toLowerCase() !==
                            stream.quality?.toString().trim().toLowerCase(),
                        );

                      return tags.map((t, tIdx) => (
                        <span key={tIdx} className="tv-server-quality">
                          {t.toUpperCase()}
                        </span>
                      ));
                    })()}
                    <ExternalLink className="tv-server-open-icon" size={19} />
                  </FocusableButton>
                ))}
              </div>
            </section>
          )}
        </div>
      </div>
    </FocusContext.Provider>
  );
};

const SidebarEpisodeItem = React.memo<{
  episode: any;
  index: number;
  isActive: boolean;
  onSelect: () => void;
  itemRef?: React.Ref<HTMLButtonElement>;
  focusable?: boolean;
}>(({ episode, index, isActive, onSelect, itemRef, focusable = true }) => {
  const epNum = index + 1;
  const title = episode?.title || `Episode ${epNum}`;
  const description = episode?.description?.trim();
  const rawImage = episode?.image || episode?.poster || episode?.still_path;
  const source =
    rawImage?.trim() && /^https?:\/\//i.test(rawImage) ? rawImage : undefined;
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => setImgFailed(false), [source]);

  return (
    <FocusableButton
      // @ts-ignore
      ref={itemRef}
      type="button"
      focusable={focusable}
      focusKey={`EPISODE_ITEM_${index}`}
      className={`player-episode-sidebar-item ${isActive ? "active" : ""}`}
      onClick={(e) => {
        e.stopPropagation();
        onSelect();
      }}
    >
      <div
        className={`player-episode-sidebar-media ${source && !imgFailed ? "has-image" : ""}`}
      >
        {source && !imgFailed ? (
          <img
            src={source}
            alt=""
            loading="lazy"
            onError={() => setImgFailed(true)}
          />
        ) : (
          <span className="player-episode-sidebar-media-placeholder">
            {epNum}
          </span>
        )}
        <div className="player-episode-sidebar-media-overlay">
          <Play size={18} fill={isActive ? "var(--primary)" : "#ffffff"} />
        </div>
      </div>
      <div className="player-episode-sidebar-item-info">
        <strong className="player-episode-sidebar-item-title">{title}</strong>
        {description && (
          <small className="player-episode-sidebar-item-desc">
            {description}
          </small>
        )}
      </div>
    </FocusableButton>
  );
});

const DesktopPlayer: React.FC<any> = ({
  state,
  activeEpisode,
  activeEpisodeIndex,
  setActiveEpisodeIndex,
  streamLoading,
  streamError,
  streamData,
  selectedStream,
  setSelectedStream,
  externalSubs,
  routeParams,
  hourglassSandColor,
}) => {
  const navigate = useNavigate();
  const { history, addItem, updatePlaybackInfo } = useWatchHistoryStore();
  const { provider, installedProviders } = useContentStore();
  const localTitles = useLocalContentStore((store) => store.titles);
  const trackingPromptOpenRef = useRef(false);
  const playbackTrackingRef = useRef<ReturnType<typeof usePlaybackTracking> | null>(null);

  const [showControls, setShowControls] = useState(true);
  const currentHistoryEntry = useMemo(() => findProviderHistory(history, {
    id: activeEpisode?.sourceLink || activeEpisode?.id || activeEpisode?.link,
    link: state.infoUrl || "",
    provider: state.providerValue || provider?.value,
    seasonTitle: state.secondaryTitle,
    episode: activeEpisode,
  }), [history, activeEpisode, state.infoUrl, state.providerValue, state.secondaryTitle, provider?.value]);
  const [playbackRate, setPlaybackRate] = useState<number>(() => {
    const saved = currentHistoryEntry?.playbackRate;
    return typeof saved === "number" && saved > 0 ? saved : 1.0;
  });
  const [isFullscreen, setIsFullscreen] = useState(false);
  useEffect(() => {
    if (isTauriRuntime()) return;
    const update = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", update);
    return () => document.removeEventListener("fullscreenchange", update);
  }, []);
  const [isPip, setIsPip] = useState(false);
  const [isCropped, setIsCropped] = useState(false);
  const [zoomLevel, setZoomLevel] = useState(() =>
    settingsStorage.getPlayerZoom(),
  );
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [showEpisodeSidebar, setShowEpisodeSidebar] = useState(false);
  const episodeSidebarPresent = useExitPresence(showEpisodeSidebar, 300);
  const activeEpisodeItemRef = useRef<HTMLButtonElement | null>(null);
  const showEpisodeSidebarSetting = settingsStorage.showPlayerEpisodeSidebar();
  const hasMultipleEpisodes =
    Array.isArray(state.episodeList) &&
    state.episodeList.length > 1 &&
    state.type !== "movie";
  const [toastState, setToastState] = useState<{
    message: string;
    loading?: boolean;
  } | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const [pendingSubtitleTrackId, setPendingSubtitleTrackId] = useState<
    number | "no" | "auto" | "external" | null
  >(null);
  const pendingSubtitleTrackIdRef = useRef<
    number | "no" | "auto" | "external" | null
  >(null);
  pendingSubtitleTrackIdRef.current = pendingSubtitleTrackId;
  const subtitleSwitchSeqRef = useRef(0);
  const controlsTimerRef = useRef<number | null>(null);
  const playerMenuOpenRef = useRef(false);
  const isScrubbingRef = useRef(false);
  const prevStreamLinkRef = useRef<string | null>(null);
  const hasLoadedVideoRef = useRef(false);
  const loadedEpisodeRef = useRef<number | null>(null);
  const loadingEpisodeRef = useRef<number | null>(null);
  const [activeLoadKey, setActiveLoadKey] = useState<string | null>(null);
  const tracksAtLoadStartRef = useRef<unknown>(null);
  const [streamReloadNonce, setStreamReloadNonce] = useState(0);
  const externalSubsRef = useRef(externalSubs);
  externalSubsRef.current = externalSubs;
  const appliedAudioForStreamRef = useRef<string | null>(null);
  const appliedSubtitleForStreamRef = useRef<string | null>(null);
  const failedStreamsRef = useRef<Set<string>>(new Set());
  const prePipStateRef = useRef<{ size: any; pos: any } | null>(null);
  const preFullscreenStateRef = useRef<{
    size: any;
    pos: any;
    maximized: boolean;
    alwaysOnTop: boolean;
  } | null>(null);
  const manualFullscreenRef = useRef(false);
  const prevVolumeRef = useRef<number>(100);
  const isWindows = navigator.userAgent.toLowerCase().includes("windows");
  const tvMode = settingsStorage.isTvModeEnabled();

  const { ref: sidebarFocusRef, focusKey: sidebarFocusKey } = useFocusable({
    isFocusBoundary: true,
    trackChildren: true,
    focusKey: "PLAYER_EPISODES_SIDEBAR",
    focusable: showEpisodeSidebar && tvMode,
  });

  useEffect(() => {
    if (showEpisodeSidebar && tvMode) {
      const timer = setTimeout(() => {
        import("@noriginmedia/norigin-spatial-navigation-core")
          .then(({ setFocus, doesFocusableExist }) => {
            const key = `EPISODE_ITEM_${activeEpisodeIndex}`;
            if (doesFocusableExist(key)) {
              setFocus(key);
            }
          })
          .catch(() => { });
      }, 60);
      return () => clearTimeout(timer);
    }
  }, [showEpisodeSidebar, activeEpisodeIndex, tvMode]);

  // Select only the matching download's skip list. Subscribing to all
  // downloads re-rendered the player on every download progress update.
  const matchedDownloadSkip = useDownloadStore(
    (store) =>
      Object.values(store.downloads).find(
        (d) =>
          (activeEpisode?.id && d.id === activeEpisode.id) ||
          (activeEpisode?.link &&
            (d.filePath === activeEpisode.link ||
              d.url === activeEpisode.link ||
              d.sourceLink === activeEpisode.link)) ||
          (activeEpisode?.sourceLink &&
            (d.sourceLink === activeEpisode.sourceLink ||
              d.url === activeEpisode.sourceLink ||
              d.filePath === activeEpisode.sourceLink)) ||
          (selectedStream?.link &&
            (d.filePath === selectedStream.link ||
              d.url === selectedStream.link)),
      )?.skip,
  );

  const getCachedSkips = (keys: (string | undefined)[]): SkipInterval[] => {
    for (const key of keys) {
      if (!key) continue;
      try {
        const cached = cacheStorage.getString(`skips_${key}`);
        if (cached) {
          const parsed = JSON.parse(cached);
          if (Array.isArray(parsed) && parsed.length > 0) {
            return parsed;
          }
        }
      } catch { }
    }
    return [];
  };

  const cacheSkips = (keys: (string | undefined)[], skips: SkipInterval[]) => {
    if (!skips || skips.length === 0) return;
    const serialized = JSON.stringify(skips);
    for (const key of keys) {
      if (!key) continue;
      try {
        cacheStorage.setString(`skips_${key}`, serialized);
      } catch { }
    }
  };

  const combinedSkips: SkipInterval[] = useMemo(() => {
    const list: SkipInterval[] = [];
    const addSkips = (items?: SkipInterval[]) => {
      if (!items || !Array.isArray(items)) return;
      for (const item of items) {
        if (
          item &&
          typeof item.from === "number" &&
          typeof item.to === "number" &&
          item.to > item.from &&
          item.from >= 0
        ) {
          const exists = list.some(
            (s) =>
              Math.abs(s.from - item.from) < 1 &&
              Math.abs(s.to - item.to) < 1,
          );
          if (!exists) {
            list.push({
              title: item.title || "Intro",
              from: item.from,
              to: item.to,
            });
          }
        }
      }
    };

    addSkips(activeEpisode?.skip);
    addSkips(activeEpisode?.skips);
    addSkips(selectedStream?.skip);
    addSkips(selectedStream?.skips);

    if (Array.isArray(state?.linkList)) {
      for (const linkGroup of state.linkList) {
        if (Array.isArray(linkGroup?.directLinks)) {
          const match = linkGroup.directLinks.find(
            (d: any) => d?.link === activeEpisode?.link,
          );
          if (match) {
            addSkips(match.skip);
          }
        }
      }
    }

    // Check downloadStore for matching download item with skip intervals
    addSkips(matchedDownloadSkip);

    // Check cacheStorage if no skips found yet
    const episodeCacheKey =
      activeEpisode?.link ||
      activeEpisode?.sourceLink ||
      activeEpisode?.id ||
      (state?.infoUrl && activeEpisode?.title
        ? `${state.infoUrl}:${activeEpisode.title}`
        : undefined);

    if (list.length === 0) {
      const cached = getCachedSkips([
        activeEpisode?.link,
        activeEpisode?.sourceLink,
        activeEpisode?.id,
        episodeCacheKey,
      ]);
      addSkips(cached);
    }

    const sorted = list.sort((a, b) => a.from - b.from);

    // Save to cache for future offline / download playback if skips exist
    if (sorted.length > 0) {
      cacheSkips(
        [
          activeEpisode?.link,
          activeEpisode?.sourceLink,
          activeEpisode?.id,
          episodeCacheKey,
        ],
        sorted,
      );
    }

    return sorted;
  }, [activeEpisode, matchedDownloadSkip, selectedStream, state?.infoUrl, state?.linkList]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  useEffect(() => {
    document.body.classList.toggle("player-window-fullscreen", isFullscreen);
    return () => document.body.classList.remove("player-window-fullscreen");
  }, [isFullscreen]);

  useEffect(() => {
    document.body.classList.toggle("player-window-pip", isPip);
    return () => document.body.classList.remove("player-window-pip");
  }, [isPip]);

  useEffect(() => {
    document.body.classList.toggle("player-controls-hidden", !showControls);
    return () => document.body.classList.remove("player-controls-hidden");
  }, [showControls]);

  const toast = useCallback((msg: string, duration = 2200, loading = false) => {
    setToastState({ message: msg, loading });
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastState(null);
      toastTimerRef.current = null;
    }, duration);
  }, []);

  useEffect(() => {
    subtitleSwitchSeqRef.current += 1;
    setPendingSubtitleTrackId(null);
  }, [selectedStream?.link, activeEpisodeIndex, streamReloadNonce]);

  const handleSelectSubtitleTrack = useCallback(
    (id: number | "no" | "auto") => {
      const seq = ++subtitleSwitchSeqRef.current;
      appliedSubtitleForStreamRef.current = selectedStreamRef.current?.link || null;
      setPendingSubtitleTrackId(id);
      if (id === "no") {
        toast("Turning subtitles off...", 10_000, true);
        Promise.resolve(mpvRef.current.selectTrack("sid", "no"))
          .then(() => {
            if (subtitleSwitchSeqRef.current !== seq) return;
            setPendingSubtitleTrackId(null);
            saveSubtitlePreference(stateRef.current, "off");
            toast("Subtitles: Off");
          })
          .catch((err) => {
            if (subtitleSwitchSeqRef.current !== seq) return;
            setPendingSubtitleTrackId(null);
            console.warn("[PlayerPage] Subtitle disable failed:", err);
            toast(err?.message || "Failed to switch subtitle track", 3000);
          });
        return;
      }
      const subTracks = mpvRef.current.subtitleTracks || [];
      const index = subTracks.findIndex((item) => item.id === id);
      const track = subTracks[index];
      const label = track ? formatTrackLabel(track) : String(id);
      toast(`Loading subtitles: ${label}...`, 20_000, true);
      Promise.resolve(mpvRef.current.selectTrack("sid", id))
        .then(() => {
          if (subtitleSwitchSeqRef.current !== seq) return;
          setPendingSubtitleTrackId(null);
          if (track) {
            saveSubtitlePreference(
              stateRef.current,
              track,
              index >= 0 ? index : undefined,
            );
          }
          toast(`Subtitles: ${label}`);
        })
        .catch((err) => {
          if (subtitleSwitchSeqRef.current !== seq) return;
          setPendingSubtitleTrackId(null);
          console.warn("[PlayerPage] Subtitle track switch failed:", err);
          toast(err?.message || "Failed to switch subtitle track", 3000);
        });
    },
    [toast],
  );

  const handleAddSubtitleFile = useCallback(
    async (path: string, title?: string) => {
      const seq = ++subtitleSwitchSeqRef.current;
      const label = title?.trim() || "External";
      setPendingSubtitleTrackId("external");
      toast(`Loading subtitles: ${label}...`, 20_000, true);
      try {
        await mpvRef.current.addSubtitleFile(path, title);
        if (subtitleSwitchSeqRef.current !== seq) return;
        setPendingSubtitleTrackId(null);
        toast(`Subtitles: ${label}`);
      } catch (err: any) {
        if (subtitleSwitchSeqRef.current !== seq) return;
        setPendingSubtitleTrackId(null);
        console.warn("[PlayerPage] External subtitle load failed:", err);
        toast(err?.message || "Failed to load subtitle", 3000);
      }
    },
    [toast],
  );

  const openInVlc = useCallback(async () => {
    if (!supportsVlcLaunch() || !selectedStream?.link || selectedStream.drm) return;
    if (!mpvRef.current.isPaused) {
      mpvRef.current.togglePause();
    }
    try {
      let playUrl = selectedStream.link;
      if (isTorrentStream(selectedStream)) {
        if (isTauriRuntime() && !settingsStorage.isTorrentEnabled()) {
          const allowed = await ensureTorrentEnabled("play");
          if (!allowed) return;
        }
        toast("Preparing torrent stream for VLC...");
        playUrl = await resolveTorrentStreamUrl(playUrl, state.type !== "movie"
          ? {
              episodeLink: activeEpisode?.sourceLink || activeEpisode?.link,
              episodeTitle: activeEpisode?.title,
              seasonTitle: state.secondaryTitle,
            }
          : undefined);
      }
      const vlcTarget = await prepareVlcPlaybackTarget(
        playUrl,
        selectedStream.headers,
        selectedStream.type,
      );
      await invoke("open_external_player", {
        url: vlcTarget.url,
        playerPath: settingsStorage.getVlcPath(),
        headers: vlcTarget.headers,
      });
      toast("Opened in VLC");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Failed to open VLC:", error);
      toast(message || "Failed to open VLC", 4500);
    }
  }, [
    selectedStream,
    toast,
    activeEpisode?.sourceLink,
    activeEpisode?.link,
    activeEpisode?.title,
    state.secondaryTitle,
    state.type,
  ]);

  const copyStreamLink = useCallback(async () => {
    if (!selectedStream?.link) return;
    try {
      await navigator.clipboard.writeText(selectedStream.link);
      toast("Stream link copied");
    } catch (error) {
      console.error("Failed to copy stream link:", error);
      toast("Could not copy stream link");
    }
  }, [selectedStream?.link, toast]);

  const leavePlayer = useCallback(() => {
    const leave = playbackTrackingRef.current?.leave;
    if (leave) leave(() => navigate(-1));
    else navigate(-1);
  }, [navigate]);

  const handleNextEpisode = useCallback(() => {
    if (activeEpisodeIndex < state.episodeList.length - 1) {
      const proceed = () => {
        prevStreamLinkRef.current = null;
        appliedAudioForStreamRef.current = null;
        appliedSubtitleForStreamRef.current = null;
        setActiveEpisodeIndex((prev: number) => prev + 1);
        toast("Playing next episode");
      };
      const leave = playbackTrackingRef.current?.leave;
      if (leave) leave(proceed);
      else proceed();
    }
  }, [
    activeEpisodeIndex,
    state.episodeList.length,
    toast,
    setActiveEpisodeIndex,
  ]);

  const handlePrevEpisode = useCallback(() => {
    if (activeEpisodeIndex > 0) {
      const proceed = () => {
        prevStreamLinkRef.current = null;
        appliedAudioForStreamRef.current = null;
        appliedSubtitleForStreamRef.current = null;
        setActiveEpisodeIndex((prev: number) => prev - 1);
        toast("Playing previous episode");
      };
      const leave = playbackTrackingRef.current?.leave;
      if (leave) leave(proceed);
      else proceed();
    }
  }, [activeEpisodeIndex, toast, setActiveEpisodeIndex]);

  useEffect(() => {
    failedStreamsRef.current.clear();
  }, [
    activeEpisodeIndex,
    state.primaryTitle,
    activeEpisode?.id,
    activeEpisode?.link,
  ]);

  const getServerName = useCallback((stream: any, index?: number) => {
    if (!stream) return "Server";
    if (stream.server) return stream.server;
    if (stream.quality) return `Server (${stream.quality})`;
    if (typeof index === "number" && index >= 0) return `Server ${index + 1}`;
    return "Server";
  }, []);

  const handleStreamSelect = useCallback(
    async (stream: any, isManual = false, onAllowed?: () => void) => {
      if (
        isTorrentStream(stream) &&
        isTauriRuntime() &&
        !settingsStorage.isTorrentEnabled()
      ) {
        const allowed = await ensureTorrentEnabled("play");
        if (!allowed) return;
      }
      onAllowed?.();
      if (isManual && stream?.link) {
        failedStreamsRef.current.delete(stream.link);
      }
      prevStreamLinkRef.current = null;
      appliedAudioForStreamRef.current = null;
      appliedSubtitleForStreamRef.current = null;
      setSelectedStream(stream);
      if (isManual) {
        setStreamReloadNonce((n) => n + 1);
      }
    },
    [setSelectedStream],
  );

  const handlePlaybackError = useCallback(
    (errorMsg: string) => {
      console.warn("[PlayerPage] Playback error encountered:", errorMsg);
      setShowControls(true);

      if (/^(?:Subtitle|Audio|Video|External subtitle)\s+(?:track|rendition|quality)\b/i.test(errorMsg)) {
        toast(errorMsg, 3500);
        return;
      }

      const currentLink = selectedStream?.link;
      if (currentLink) {
        if (failedStreamsRef.current.has(currentLink)) {
          return;
        }
        failedStreamsRef.current.add(currentLink);
      }

      // A browser cannot use ordinary torrent peers. Cycling through every
      // magnet after a timeout repeats discovery and hides the real error.
      // Leave the source selected and let the user retry or choose a server.
      if (selectedStream?.type === 'torrent' || isTorrentUrl(currentLink)) {
        toast(errorMsg || 'Torrent playback failed. Select another source or retry.', 5000);
        return;
      }

      const currentStreams = Array.isArray(streamData) ? streamData : [];
      const currentIndex = currentStreams.findIndex(
        (s: any) => s?.link === currentLink,
      );
      const currentName = getServerName(
        selectedStream,
        currentIndex >= 0 ? currentIndex : undefined,
      );

      let nextStream: any = null;
      let nextIndex = -1;

      for (let i = currentIndex + 1; i < currentStreams.length; i++) {
        if (
          currentStreams[i]?.link &&
          !failedStreamsRef.current.has(currentStreams[i].link)
        ) {
          nextStream = currentStreams[i];
          nextIndex = i;
          break;
        }
      }

      if (!nextStream) {
        for (let i = 0; i < currentIndex; i++) {
          if (
            currentStreams[i]?.link &&
            !failedStreamsRef.current.has(currentStreams[i].link)
          ) {
            nextStream = currentStreams[i];
            nextIndex = i;
            break;
          }
        }
      }

      if (nextStream) {
        const nextName = getServerName(nextStream, nextIndex);
        void handleStreamSelect(nextStream, false, () => {
          toast(`Failed to play ${currentName}. Switching to ${nextName}...`, 2800);
        });
      } else {
        if (currentStreams.length > 1) {
          toast(
            "Playback failed on all available servers. Please select another server or source.",
            3500,
          );
        } else {
          toast(
            `Playback failed on ${currentName}. Please select another server or source.`,
            3500,
          );
        }
      }
    },
    [selectedStream, streamData, getServerName, toast, handleStreamSelect],
  );

  const videoRef = useRef<HTMLVideoElement | null>(null);
  // Engine is chosen once per player session (Settings > Player). Both hooks
  // are always called; the unused one stays idle (no <video> to bind, no
  // initPlayer call).
  const [selectedEngine, setSelectedEngine] = useState(() => settingsStorage.getPlayerEngine());
  const activeEngine = selectedStream?.drm ? "drm" : selectedEngine;
  const useMpvEngine = activeEngine === "mpv";
  const engineOptions: Parameters<typeof usePlayerEngine>[1] = {
    onError: handlePlaybackError,
    onEof: () => {
      if (loadedEpisodeRef.current !== activeEpisodeIndex) return;
      const dur = mpvRef.current.duration;
      if (!selectedStreamRef.current?.isLive && !mpvRef.current.isLive && Number.isFinite(dur) && dur > 0) {
        playbackTrackingRef.current?.progress(dur, dur);
      }
    },
    onFileLoaded: () => {
      if (loadingEpisodeRef.current !== null && loadingEpisodeRef.current !== activeEpisodeIndex) {
        return;
      }
      hasLoadedVideoRef.current = true;
      loadedEpisodeRef.current = activeEpisodeIndex;
      if (playbackRateRef.current && playbackRateRef.current !== 1.0) {
        mpv.setPlaybackSpeed(playbackRateRef.current);
      }
      const clearedAt = getProgressClearedAt();
      const historyEntry = currentHistoryEntry;
      const historyTime = historyEntry
        ? historyEntry.timestamp || historyEntry.lastPlayed || 0
        : 0;
      if (
        historyEntry?.progress !== undefined &&
        historyTime > clearedAt
      ) {
        if (historyEntry.progress > 5) mpv.seek(historyEntry.progress);
        return;
      }
      const uniqueEpisodeKey =
        activeEpisode?.id ||
        `resume_${routeParams?.primaryTitle}_${routeParams?.secondaryTitle}_${activeEpisodeIndex}`;
      const epRaw = activeEpisode?.sourceLink || activeEpisode?.id || activeEpisode?.link || "";
      const providerKey = routeParams?.providerValue || "";
      const canonicalKey = epRaw ? portable(providerKey ? `${providerKey}:${epRaw}` : epRaw) : "";
      const cached =
        cacheStorage.getString(uniqueEpisodeKey) ||
        (canonicalKey ? cacheStorage.getString(canonicalKey) : undefined);
      if (cached) {
        try {
          const parsed = JSON.parse(cached) as { position?: number; updatedAt?: number };
          const updatedAt = typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0;
          if (updatedAt > clearedAt && typeof parsed.position === "number" && parsed.position > 5) {
            mpv.seek(parsed.position);
          }
        } catch { }
      }
    },
  };
  const builtinPlayer = usePlayerEngine(
    useMpvEngine ? undefined : videoRef,
    engineOptions,
    useMpvEngine ? "builtin" : activeEngine,
  );
  const mpvPlayer = useMpvPlayer(engineOptions);
  const mpv = useMpvEngine ? mpvPlayer : builtinPlayer;
  const resolvedTrackingTitle = useMemo<TrackingTitle | undefined>(() => {
    if (state.trackingTitle) return state.trackingTitle;
    if (!state.primaryTitle || !state.infoUrl) return undefined;
    if (state.localContent) {
      const id = localContentId(state.infoUrl);
      if (!id) return undefined;
      const local = localTitles.find((item) => item.id === id);
      return {
        scope: buildLocalTrackingScope(id),
        title: local?.metadata?.title || state.primaryTitle,
        kind: (local?.metadata?.type || state.type) === "movie" ? "movie" : "series",
        isAnime: Boolean(local?.metadata?.genres?.some((genre) => /^anime$/i.test(genre))),
        imdbId: local?.metadata?.imdbId,
      };
    }
    const providerValue = state.providerValue || provider?.value || "";
    if (!providerValue) return undefined;
    const selectedProvider = installedProviders.find((item) => item.value === providerValue);
    const linkIdentity = installedLinkIdentity(providerValue);
    return {
      scope: buildProviderTrackingScope(
        selectedProvider?.source?.author,
        providerValue,
        providerTitleIdentity(state.infoUrl, linkIdentity),
      ),
      title: state.primaryTitle,
      kind: state.type === "movie" ? "movie" : "series",
      isAnime: selectedProvider?.type === "anime",
    };
  }, [
    state.trackingTitle,
    state.primaryTitle,
    state.infoUrl,
    state.localContent,
    state.type,
    state.providerValue,
    provider?.value,
    installedProviders,
    localTitles,
  ]);
  const isLiveStream = Boolean(selectedStream?.isLive || mpv.isLive);
  const trackingDisabled =
    !supportsTrackerAccounts() ||
    Boolean(state.disableTracking) ||
    (!state.localContent && Boolean(state.doNotTrack)) ||
    isLiveStream ||
    !resolvedTrackingTitle;
  const playbackTracking = usePlaybackTracking({
    title: resolvedTrackingTitle,
    item: activeEpisode,
    group: state.secondaryTitle,
    disabled: trackingDisabled,
    pausePlayer: () => {
      if (!mpvRef.current.isPaused) mpvRef.current.togglePause();
      setShowControls(true);
    },
  });
  playbackTrackingRef.current = playbackTracking;
  trackingPromptOpenRef.current = playbackTracking.isPromptOpen;
  useEffect(() => {
    if (playbackTracking.isPromptOpen) setShowControls(true);
  }, [playbackTracking.isPromptOpen]);
  const prevPausedRef = useRef<boolean | null>(null);
  useEffect(() => {
    prevPausedRef.current = null;
  }, [activeEpisodeIndex]);
  useEffect(() => {
    const prev = prevPausedRef.current;
    prevPausedRef.current = mpv.isPaused;
    if (prev === mpv.isPaused) return;
    if (mpv.isPaused) {
      playbackTracking.pause();
    } else {
      playbackTracking.resume();
    }
  }, [activeEpisodeIndex, mpv.isPaused, playbackTracking.pause, playbackTracking.resume]);

  const [ambientConfig, setAmbientConfig] = useState(() => ({
    enabled: settingsStorage.isAmbientVideoEnabled(),
    intensity: settingsStorage.getAmbientIntensity(),
    spread: settingsStorage.getAmbientSpread(),
    responseMs: settingsStorage.getAmbientResponseMs(),
  }));

  useEffect(() => {
    const refreshAmbient = () => {
      setAmbientConfig({
        enabled: settingsStorage.isAmbientVideoEnabled(),
        intensity: settingsStorage.getAmbientIntensity(),
        spread: settingsStorage.getAmbientSpread(),
        responseMs: settingsStorage.getAmbientResponseMs(),
      });
    };
    window.addEventListener("vega-ambient-settings-change", refreshAmbient);
    window.addEventListener("storage", refreshAmbient);
    return () => {
      window.removeEventListener("vega-ambient-settings-change", refreshAmbient);
      window.removeEventListener("storage", refreshAmbient);
    };
  }, []);

  // libmpv could not load (missing DLL, no Vulkan driver, ...): fall back to
  // the built-in engine for this session instead of a dead player.
  useEffect(() => {
    if (!useMpvEngine || !mpvPlayer.initializationError) return;
    console.warn("[PlayerPage] mpv unavailable:", mpvPlayer.initializationError);
    toast("mpv player could not start. Using the built-in player.", 3500);
    setSelectedEngine("builtin");
  }, [useMpvEngine, mpvPlayer.initializationError, toast]);

  const prevEngineSpeedRef = useRef<number | null>(null);
  useEffect(() => {
    // A new engine starts at 1x; reapply the saved rate instead of adopting it.
    prevEngineSpeedRef.current = null;
  }, [activeEngine]);
  useEffect(() => {
    if (!mpv.isInitialized) return;
    if (prevEngineSpeedRef.current === null) {
      prevEngineSpeedRef.current = mpv.speed;
      if (playbackRateRef.current !== 1.0 && Math.abs(mpv.speed - playbackRateRef.current) > 0.01) {
        mpv.setPlaybackSpeed(playbackRateRef.current);
      }
      return;
    }
    if (mpv.speed !== prevEngineSpeedRef.current) {
      prevEngineSpeedRef.current = mpv.speed;
      if (mpv.speed && Math.abs(mpv.speed - playbackRate) > 0.01) {
        setPlaybackRate(mpv.speed);
      }
    }
  }, [activeEngine, mpv.isInitialized, mpv.speed]);

  useEffect(() => {
    if (mpv.isInitialized && playbackRateRef.current !== 1.0) {
      mpv.setPlaybackSpeed(playbackRateRef.current);
    }
  }, [mpv.isInitialized]);

  const { handleProgress } = usePlayerProgress({
    activeEpisode,
    routeParams,
    playbackRate,
    updatePlaybackInfo,
  });

  const mediaArtwork = useMemo(
    () =>
      [state.poster?.poster, state.poster?.background].filter(
        (source): source is string => Boolean(source),
      ),
    [state.poster?.background, state.poster?.poster],
  );
  const handleMediaSeek = useCallback(
    (position: number) => {
      mpv.seek(position);
      playbackTrackingRef.current?.seek(position, mpv.duration);
    },
    [mpv.seek, mpv.duration],
  );
  const handleMediaSeekRelative = useCallback(
    (offset: number) => {
      mpv.seek(offset, "relative");
      playbackTrackingRef.current?.seek(
        Math.max(0, mpv.currentTime + offset),
        mpv.duration,
      );
    },
    [mpv.seek, mpv.currentTime, mpv.duration],
  );

  useMediaSession({
    enabled: mpv.isInitialized && Boolean(selectedStream?.link),
    needsAudioCarrier: useMpvEngine,
    title:
      state.type === "series"
        ? activeEpisode?.title || state.primaryTitle
        : state.primaryTitle,
    artist: state.type === "series" ? state.primaryTitle : "Vega",
    album: state.secondaryTitle,
    artwork: mediaArtwork,
    isPaused: mpv.isPaused,
    currentTime: mpv.currentTime,
    duration: mpv.duration,
    playbackRate,
    onTogglePause: mpv.togglePause,
    onSeek: handleMediaSeek,
    onSeekRelative: handleMediaSeekRelative,
    onNext:
      activeEpisodeIndex < state.episodeList.length - 1
        ? handleNextEpisode
        : undefined,
    onPrevious: activeEpisodeIndex > 0 ? handlePrevEpisode : undefined,
  });

  useEffect(() => {
    const root = document.getElementById("root");
    const elements = [document.documentElement, document.body, root].filter(
      (element): element is HTMLElement => element !== null,
    );
    const previousBackgrounds = elements.map((element) => element.style.background);
    // Only mpv draws behind the WebView. Built-in video stays on an opaque
    // surface instead of compositing the whole page over a transparent root.
    for (const element of elements) {
      element.style.background = useMpvEngine ? "transparent" : "#000";
    }
    return () => {
      elements.forEach((element, index) => {
        element.style.background = previousBackgrounds[index];
      });
    };
  }, [useMpvEngine]);

  useEffect(() => {
    return () => {
      if (!isTauriRuntime()) return;
      const win = getCurrentWindow();
      const previousState = preFullscreenStateRef.current;
      const previousPipState = prePipStateRef.current;
      void (async () => {
        await win.setFullscreen(false).catch(() => { });
        if (!isWindows) await win.setDecorations(true).catch(() => { });
        if (previousPipState) {
          await win.setAlwaysOnTop(false).catch(() => { });
          await win.setSize(previousPipState.size).catch(() => { });
          await win.setPosition(previousPipState.pos).catch(() => { });
        }
        if (previousState) {
          await win.setAlwaysOnTop(previousState.alwaysOnTop).catch(() => { });
          if (previousState.maximized) {
            await win.maximize().catch(() => { });
            await invoke("ensure_window_in_work_area", {
              maximized: true,
            }).catch(() => { });
          } else if (manualFullscreenRef.current) {
            await win.setPosition(previousState.pos).catch(() => { });
            await win.setSize(previousState.size).catch(() => { });
          }
        }
        manualFullscreenRef.current = false;
        preFullscreenStateRef.current = null;
        prePipStateRef.current = null;
      })();
    };
  }, []);

  useEffect(() => {
    prevStreamLinkRef.current = null;
    mpv.initPlayer();
    return () => {
      mpv.destroyPlayer();
    };
  }, [activeEngine]);

  useEffect(() => {
    if (mpv.isInitialized) {
      mpv.updateSubtitleSettings();
      const savedZoom = settingsStorage.getPlayerZoom();
      if (savedZoom !== 100) {
        mpv.setProperty("video-zoom", Math.log2(savedZoom / 100));
      }
    }

    const handleSubSettingsChanged = () => {
      if (mpv.isInitialized) {
        mpv.updateSubtitleSettings();
      }
    };
    window.addEventListener("vega_subtitle_settings_changed", handleSubSettingsChanged);
    return () => {
      window.removeEventListener("vega_subtitle_settings_changed", handleSubSettingsChanged);
    };
  }, [mpv.isInitialized]);

  useEffect(() => {
    if (!useMpvEngine) return;
    void mpv.syncAmbientSettings({
      enabled: ambientConfig.enabled,
      intensity: ambientConfig.intensity,
      spread: ambientConfig.spread,
      isCropped,
      zoomLevel,
      isPip,
    });
  }, [
    useMpvEngine,
    mpv.isInitialized,
    mpv.videoAspect,
    mpv.syncAmbientSettings,
    ambientConfig.enabled,
    ambientConfig.intensity,
    ambientConfig.spread,
    isCropped,
    zoomLevel,
    isPip,
  ]);

  const currentLoadKey = useMemo(() => {
    if (!selectedStream?.link) return null;
    const episodeLink = activeEpisode?.sourceLink || activeEpisode?.link || "";
    const episodeTitle = activeEpisode?.title || "";
    return JSON.stringify([
      activeEngine,
      selectedStream.link,
      selectedStream.server,
      Boolean(selectedStream.drm),
      episodeLink,
      episodeTitle,
      streamReloadNonce,
    ]);
  }, [
    activeEngine,
    selectedStream?.link,
    selectedStream?.server,
    selectedStream?.drm,
    activeEpisode?.sourceLink,
    activeEpisode?.link,
    activeEpisode?.title,
    streamReloadNonce,
  ]);

  useEffect(() => {
    if (!mpv.isInitialized || streamLoading || !selectedStream?.link || !currentLoadKey) return;
    if (
      streamData.length > 0 &&
      !streamData.some((s: any) => s?.link === selectedStream.link)
    ) {
      return;
    }
    const episodeLink = activeEpisode?.sourceLink || activeEpisode?.link || "";
    const episodeTitle = activeEpisode?.title || "";
    const loadKey = currentLoadKey;
    if (prevStreamLinkRef.current === loadKey) return;
    prevStreamLinkRef.current = loadKey;
    loadedEpisodeRef.current = null;
    loadingEpisodeRef.current = activeEpisodeIndex;
    let cancelled = false;
    let awaitingConsent = false;
    const consentController = new AbortController();

    (async () => {
      const allSubs = [
        ...(selectedStream.subtitles || []),
        ...(externalSubsRef.current || []),
      ];
      const seen = new Set<string>();
      const subs = allSubs.filter((sub) => {
        const url = sub.url || sub.uri;
        if (!url || seen.has(url)) return false;
        seen.add(url);
        return true;
      });
      try {
        if (isTorrentStream(selectedStream)) {
          if (isTauriRuntime() && !settingsStorage.isTorrentEnabled()) {
            awaitingConsent = true;
            const allowed = await ensureTorrentEnabled("play", {
              signal: consentController.signal,
            });
            awaitingConsent = false;
            if (!allowed) {
              if (cancelled) return;
              if (prevStreamLinkRef.current === loadKey) {
                prevStreamLinkRef.current = null;
              }
              if (!hasLoadedVideoRef.current) {
                navigate(-1);
              }
              return;
            }
          }
          if (cancelled) return;
          toast("Connecting to torrent...", 3500);
        }
        const torrentEpisode =
          state.type !== "movie"
            ? {
                episodeLink: episodeLink || undefined,
                episodeTitle: episodeTitle || undefined,
                seasonTitle: state.secondaryTitle,
              }
            : undefined;
        // Tracks present now belong to the previous load; the preference
        // effect waits until the engine reports a new list.
        tracksAtLoadStartRef.current = mpvRef.current.tracks;
        setActiveLoadKey(loadKey);
        await mpv.loadFile(
          selectedStream.link,
          selectedStream.headers,
          subs,
          selectedStream.type,
          selectedStream.localBaseDir,
          selectedStream.drm,
          torrentEpisode,
        );
      } catch (err: any) {
        if (err instanceof TorrentDisabledError) {
          if (!cancelled) {
            if (prevStreamLinkRef.current === loadKey) {
              prevStreamLinkRef.current = null;
            }
            if (!hasLoadedVideoRef.current) {
              navigate(-1);
            }
          }
          return;
        }
        console.error("loadFile failed:", err);
        handlePlaybackError(err?.message || "Failed to load stream");
      }
    })();

    return () => {
      cancelled = true;
      consentController.abort();
      if (awaitingConsent && prevStreamLinkRef.current === loadKey) {
        prevStreamLinkRef.current = null;
      }
    };
  }, [
    mpv.isInitialized,
    streamLoading,
    streamData,
    currentLoadKey,
    selectedStream?.link,
    selectedStream?.headers,
    selectedStream?.subtitles,
    selectedStream?.type,
    selectedStream?.localBaseDir,
    selectedStream?.drm,
    activeEpisode?.sourceLink,
    activeEpisode?.link,
    activeEpisode?.title,
    activeEpisodeIndex,
    state.secondaryTitle,
    state.type,
    activeEngine,
    mpv.loadFile,
    handlePlaybackError,
    navigate,
  ]);

  // Apply saved audio and subtitle track preferences once per new stream/episode
  useEffect(() => {
    if (!mpv.isInitialized || !selectedStream?.link || !currentLoadKey || activeLoadKey !== currentLoadKey) return;
    if (mpv.tracks.length === 0 || mpv.tracks === tracksAtLoadStartRef.current) return;
    const streamLink = selectedStream.link;

    // 1. Audio track matching
    if (
      appliedAudioForStreamRef.current !== streamLink &&
      mpv.audioTracks.length > 0
    ) {
      const saved = getSavedTrackPreference(state);
      if (saved) {
        const targetAudio = findBestMatchingAudioTrack(mpv.audioTracks, saved);
        if (targetAudio) {
          appliedAudioForStreamRef.current = streamLink;
          if (!targetAudio.selected) {
            Promise.resolve(mpv.selectTrack("aid", targetAudio.id)).catch((err) =>
              console.warn("[PlayerPage] Auto audio track selection failed:", err),
            );
          }
        }
      }
    }

    // 2. Subtitle track matching
    const saved = getSavedTrackPreference(state);
    const hasSelectedSub = mpv.subtitleTracks.some((t) => t.selected);
    const shouldMatchSub =
      appliedSubtitleForStreamRef.current !== streamLink &&
      mpv.subtitleTracks.length > 0;

    if (shouldMatchSub) {
      if (saved) {
        if (saved.subOff) {
          appliedSubtitleForStreamRef.current = streamLink;
          if (hasSelectedSub) {
            Promise.resolve(mpv.selectTrack("sid", "no")).catch((err) =>
              console.warn("[PlayerPage] Auto subtitle disable failed:", err),
            );
          }
        } else {
          const targetSub = findBestMatchingSubtitleTrack(
            mpv.subtitleTracks,
            saved,
          );
          if (targetSub) {
            appliedSubtitleForStreamRef.current = streamLink;
            if (!targetSub.selected) {
              Promise.resolve(mpv.selectTrack("sid", targetSub.id)).catch((err) =>
                console.warn("[PlayerPage] Auto subtitle track selection failed:", err),
              );
            }
          }
        }
      } else {
        const downloadedTrack = mpv.subtitleTracks.find((t) => {
          const title = t.title?.toLowerCase() || "";
          return title.includes("downloaded") || title.includes("local");
        });
        if (downloadedTrack) {
          appliedSubtitleForStreamRef.current = streamLink;
          if (!downloadedTrack.selected) {
            Promise.resolve(mpv.selectTrack("sid", downloadedTrack.id)).catch((err) =>
              console.warn("[PlayerPage] Auto downloaded subtitle selection failed:", err),
            );
          }
        } else {
          const defaultTrack =
            mpv.subtitleTracks.find(
              (t) => (t as any).is_default && !(t as any).isBitmapSub,
            ) ||
            mpv.subtitleTracks.find((t) => {
              if ((t as any).isBitmapSub) return false;
              const lang = (t.lang || "").toLowerCase();
              const title = (t.title || "").toLowerCase();
              return (
                lang.startsWith("en") ||
                title.includes("english") ||
                title.includes("eng")
              );
            }) ||
            mpv.subtitleTracks.find((t) => !(t as any).isBitmapSub);

          if (defaultTrack) {
            appliedSubtitleForStreamRef.current = streamLink;
            if (!defaultTrack.selected) {
              Promise.resolve(mpv.selectTrack("sid", defaultTrack.id)).catch((err) =>
                console.warn("[PlayerPage] Auto default subtitle selection failed:", err),
              );
            }
          }
        }
      }
    }
  }, [
    mpv.tracks,
    mpv.audioTracks,
    mpv.subtitleTracks,
    selectedStream?.link,
    currentLoadKey,
    activeLoadKey,
    mpv.isInitialized,
    state,
  ]);

  // Sync external subtitles dynamically as they resolve
  useEffect(() => {
    if (!mpv.isInitialized || !currentLoadKey || activeLoadKey !== currentLoadKey) return;
    const allSubs = [
      ...(selectedStream?.subtitles || []),
      ...(externalSubs || []),
    ];
    const seen = new Set<string>();
    const subs = allSubs.filter((sub) => {
      const url = sub.url || sub.uri;
      if (!url || seen.has(url)) return false;
      seen.add(url);
      return true;
    });
    if (subs.length > 0) {
      mpv.setExternalSubtitles?.(subs);
    }
  }, [
    mpv.isInitialized,
    currentLoadKey,
    activeLoadKey,
    selectedStream?.subtitles,
    externalSubs,
    mpv.setExternalSubtitles,
  ]);

  useEffect(() => {
    if (
      loadedEpisodeRef.current === activeEpisodeIndex &&
      !streamLoading &&
      selectedStream?.link &&
      !mpv.isLive &&
      !selectedStream?.isLive &&
      mpv.currentTime > 0 &&
      Number.isFinite(mpv.duration) &&
      mpv.duration > 0
    ) {
      handleProgress({
        currentTime: mpv.currentTime,
        seekableDuration: mpv.duration,
      });
      playbackTracking.progress(mpv.currentTime, mpv.duration);
    }
  }, [Math.floor(mpv.currentTime), streamLoading, selectedStream?.link]);

  useEffect(() => {
    if (!state.primaryTitle) return;
    void setWatchingPresence({
      providerValue: state.providerValue || provider?.value,
      title: state.primaryTitle,
      seasonTitle: state.secondaryTitle,
      episodeTitle: activeEpisode?.title,
      posterUrl: state.poster?.poster || state.poster?.background,
      mediaType: state.type,
      isLive: isLiveStream,
      paused: mpv.isPaused,
      positionSeconds: mpv.currentTime,
      durationSeconds: mpv.duration,
      playbackRate,
    });
  }, [
    state.primaryTitle,
    state.secondaryTitle,
    state.providerValue,
    state.type,
    state.poster?.poster,
    state.poster?.background,
    provider?.value,
    activeEpisode?.title,
    isLiveStream,
    mpv.isPaused,
    Math.floor(mpv.currentTime),
    mpv.duration,
    playbackRate,
  ]);

  useEffect(() => () => {
    void leavePlayerPresence(true);
  }, []);

  useEffect(() => {
    if (!state.primaryTitle || state.doNotTrack) return;
    addItem({
      id: activeEpisode?.sourceLink || activeEpisode?.id || activeEpisode?.link,
      title: state.primaryTitle,
      poster: state.poster?.poster || state.poster?.background || "",
      background: state.poster?.background,
      link: state.infoUrl || "",
      provider: state.providerValue || provider?.value || "",
      lastPlayed: Date.now(),
      playbackRate: playbackRateRef.current || 1,
      episodeTitle: activeEpisode?.title || state.secondaryTitle,
      seasonTitle: state.secondaryTitle,
      episode: activeEpisode,
      type: state.type,
    });
  }, [
    state,
    activeEpisode?.id,
    activeEpisode?.link,
    activeEpisode?.title,
    addItem,
    provider?.value,
  ]);

  const hideControls = useCallback(() => {
    if (
      !showShortcuts &&
      !showEpisodeSidebar &&
      !isScrubbingRef.current &&
      !playerMenuOpenRef.current &&
      !trackingPromptOpenRef.current &&
      !mpv.playbackError
    ) {
      setShowControls(false);
    }
  }, [showShortcuts, showEpisodeSidebar, mpv.playbackError]);
  const scheduleHide = useCallback(() => {
    if (controlsTimerRef.current) clearTimeout(controlsTimerRef.current);
    controlsTimerRef.current = null;
    if (mpv.playbackError || playerMenuOpenRef.current) return;
    controlsTimerRef.current = window.setTimeout(hideControls, 3500);
  }, [hideControls, mpv.playbackError]);

  useEffect(() => {
    if (showEpisodeSidebar) {
      const timer = window.setTimeout(() => {
        activeEpisodeItemRef.current?.scrollIntoView({
          behavior: "auto",
          block: "nearest",
        });
      }, 60);
      return () => clearTimeout(timer);
    }
  }, [showEpisodeSidebar]);

  const revealControls = useCallback(() => {
    setShowControls(true);
    scheduleHide();
  }, [scheduleHide]);

  useEffect(() => {
    const handleToggleEpisodes = () => {
      if (hasMultipleEpisodes) {
        setShowEpisodeSidebar((prev) => !prev);
        revealControls();
      }
    };
    const handleRemoteActivity = () => {
      revealControls();
    };
    window.addEventListener("vega:toggle-episodes", handleToggleEpisodes);
    window.addEventListener("vega:remote-activity", handleRemoteActivity);
    return () => {
      window.removeEventListener("vega:toggle-episodes", handleToggleEpisodes);
      window.removeEventListener("vega:remote-activity", handleRemoteActivity);
    };
  }, [hasMultipleEpisodes, revealControls]);

  useEffect(() => {
    if (showControls) scheduleHide();
  }, [showControls, scheduleHide]);

  const handleMenuOpenChange = useCallback((open: boolean) => {
    playerMenuOpenRef.current = open;
    if (controlsTimerRef.current) {
      clearTimeout(controlsTimerRef.current);
      controlsTimerRef.current = null;
    }
    if (open) setShowControls(true);
    else scheduleHide();
  }, [scheduleHide]);

  const handleBackgroundClick = useCallback(() => {
    if (showControls) {
      setShowControls(false);
      if (controlsTimerRef.current) clearTimeout(controlsTimerRef.current);
    } else {
      revealControls();
    }
  }, [showControls, revealControls]);

  const applyZoom = useCallback(
    (newZoom: number) => {
      const clamped = Math.min(300, Math.max(50, Math.round(newZoom)));
      setZoomLevel(clamped);
      settingsStorage.setPlayerZoom(clamped);
      const mpvZoom = clamped === 100 ? 0.0 : Math.log2(clamped / 100);
      if (!useMpvEngine || !mpv.isAmbientShaderActive()) {
        mpv.setProperty("video-zoom", mpvZoom);
      }
      toast(`Zoom: ${clamped}%${clamped === 100 ? " (Default)" : ""}`);
    },
    [mpv, toast, useMpvEngine],
  );

  const supportsAmbient = activeEngine === "builtin" || useMpvEngine;
  const builtinAmbientActive =
    activeEngine === "builtin" &&
    ambientConfig.enabled &&
    ambientConfig.intensity > 0 &&
    !isPip;

  const handleToggleAmbient = useCallback(() => {
    const next = !ambientConfig.enabled;
    settingsStorage.setAmbientVideoEnabled(next);
    toast(next ? "Ambient lighting on" : "Ambient lighting off");
  }, [ambientConfig.enabled, toast]);

  const handleZoomIn = useCallback(() => {
    applyZoom(zoomLevel + 10);
  }, [applyZoom, zoomLevel]);

  const handleZoomOut = useCallback(() => {
    applyZoom(zoomLevel - 10);
  }, [applyZoom, zoomLevel]);

  const handleResetZoom = useCallback(() => {
    applyZoom(100);
  }, [applyZoom]);

  const toggleFullscreen = useCallback(async () => {
    if (!isTauriRuntime()) {
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else await document.documentElement.requestFullscreen();
      } catch (error) {toast(error instanceof Error ? error.message : "Fullscreen unavailable");}
      return;
    }
    const win = getCurrentWindow();
    try {
      // Linux window managers apply fullscreen asynchronously. Do not mistake
      // an immediate false result for failure and remove native decorations.
      // Position and always-on-top APIs are also unavailable on some Wayland WMs.
      if (!isWindows) {
        const next = !(isFullscreenRef.current || await win.isFullscreen());
        await win.setFullscreen(next);
        if (!next) await win.setDecorations(true);
        isFullscreenRef.current = next;
        setIsFullscreen(next);
        return;
      }
      const nativeFullscreen = await win.isFullscreen();
      const currentlyFullscreen =
        nativeFullscreen || manualFullscreenRef.current;

      if (currentlyFullscreen) {
        const previousState = preFullscreenStateRef.current;
        if (nativeFullscreen) await win.setFullscreen(false);
        await win.setAlwaysOnTop(previousState?.alwaysOnTop ?? false);

        if (previousState?.maximized) {
          if (!(await win.isMaximized())) await win.maximize();
          await invoke("ensure_window_in_work_area", { maximized: true });
        } else if (manualFullscreenRef.current && previousState) {
          await win.setPosition(previousState.pos);
          await win.setSize(previousState.size);
        }

        manualFullscreenRef.current = false;
        preFullscreenStateRef.current = null;
        setIsFullscreen(false);
        return;
      }

      preFullscreenStateRef.current = {
        size: await win.outerSize(),
        pos: await win.outerPosition(),
        maximized: await win.isMaximized(),
        alwaysOnTop: await win.isAlwaysOnTop(),
      };

      if (isWindows) {
        await invoke("set_player_fullscreen", { fullscreen: true });
      } else {
        await win.setFullscreen(true);
      }

      const monitor = await currentMonitor();
      const actualFullscreen = await win.isFullscreen();

      if (!actualFullscreen) {
        if (!monitor) throw new Error("Unable to determine the active monitor");
        if (await win.isMaximized()) await win.unmaximize();
        await win.setDecorations(false);
        await win.setPosition(monitor.position);
        await win.setSize(monitor.size);
        await win.setAlwaysOnTop(true);
        manualFullscreenRef.current = true;
      } else {
        await win.setAlwaysOnTop(true);
      }

      setIsFullscreen(true);
    } catch (e) {
      console.error(e);
      const previousState = preFullscreenStateRef.current;
      await win.setFullscreen(false).catch(() => { });
      if (!isWindows) await win.setDecorations(true).catch(() => { });
      await win
        .setAlwaysOnTop(previousState?.alwaysOnTop ?? false)
        .catch(() => { });
      if (previousState?.maximized) {
        await win.maximize().catch(() => { });
        await invoke("ensure_window_in_work_area", { maximized: true }).catch(
          () => { },
        );
      } else if (previousState) {
        await win.setPosition(previousState.pos).catch(() => { });
        await win.setSize(previousState.size).catch(() => { });
      }
      manualFullscreenRef.current = false;
      preFullscreenStateRef.current = null;
      setIsFullscreen(false);
    }
  }, [isWindows]);

  const togglePip = useCallback(async () => {
    if (!isTauriRuntime()) return;
    try {
      const win = getCurrentWindow();
      const nextPip = !isPip;
      if (nextPip) {
        if (isFullscreenRef.current || (await win.isFullscreen())) {
          await toggleFullscreen();
        }
        const size = await win.innerSize();
        const pos = await win.outerPosition();
        prePipStateRef.current = { size, pos };
      }
      await win.setAlwaysOnTop(nextPip);
      if (isWindows) {
        await win.setDecorations(false);
      } else {
        await win.setDecorations(!nextPip);
      }
      setIsPip(nextPip);
      if (nextPip) {
        const monitor = await currentMonitor();
        await win.setSize(new LogicalSize(480, 270));
        if (monitor) {
          const pipSize = await win.outerSize();
          const margin = Math.round(16 * monitor.scaleFactor);
          await win.setPosition(
            new PhysicalPosition(
              Math.max(
                monitor.position.x,
                monitor.position.x +
                monitor.size.width -
                pipSize.width -
                margin,
              ),
              Math.max(
                monitor.position.y,
                monitor.position.y +
                monitor.size.height -
                pipSize.height -
                margin,
              ),
            ),
          );
          if (isWindows) {
            await invoke("ensure_window_in_work_area", { maximized: false });
          }
        }
      } else {
        if (prePipStateRef.current) {
          await win.setSize(prePipStateRef.current.size);
          await win.setPosition(prePipStateRef.current.pos);
          prePipStateRef.current = null;
        } else {
          await win.setSize(new LogicalSize(1280, 720));
        }
      }
    } catch (e) {
      console.error(e);
    }
  }, [isPip, isWindows, toggleFullscreen]);

  const toggleCrop = useCallback(() => {
    setIsCropped((prev) => {
      const nextCrop = !prev;
      mpv.setProperty("panscan", nextCrop ? 1.0 : 0.0);
      return nextCrop;
    });
  }, [mpv]);

  const mpvRef = useRef(mpv);
  mpvRef.current = mpv;
  const useMpvEngineRef = useRef(useMpvEngine);
  useMpvEngineRef.current = useMpvEngine;
  const isFullscreenRef = useRef(isFullscreen);
  isFullscreenRef.current = isFullscreen;
  const showControlsRef = useRef(showControls);
  showControlsRef.current = showControls;
  const showEpisodeSidebarRef = useRef(showEpisodeSidebar);
  showEpisodeSidebarRef.current = showEpisodeSidebar;
  const showShortcutsRef = useRef(showShortcuts);
  showShortcutsRef.current = showShortcuts;
  const playbackRateRef = useRef(playbackRate);
  playbackRateRef.current = playbackRate;
  const combinedSkipsRef = useRef(combinedSkips);
  combinedSkipsRef.current = combinedSkips;
  const selectedStreamRef = useRef(selectedStream);
  selectedStreamRef.current = selectedStream;
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    window.focus();
  }, []);

  useEffect(() => {
    // Keep spatial navigation running so directional remote/controller navigation works!
    import("@noriginmedia/norigin-spatial-navigation-core")
      .then(({ resume }) => resume())
      .catch(() => { });

    const handleWheel = (e: WheelEvent) => {
      if (trackingPromptOpenRef.current) return;
      const target = e.target as HTMLElement | null;
      if (
        target?.closest(
          ".inline-menu, .inline-menu-container, .player-shortcuts-overlay, .player-shortcuts-dialog, .search-subtitles-modal, .search-subtitles-container, .player-episode-sidebar, .player-episode-sidebar-list, .playback-tracking-dialog, .playback-tracking-overlay, [data-prevent-wheel-volume]",
        )
      ) {
        return;
      }
      revealControls();
      const currentVol = mpvRef.current.volume;
      const maxVol = useMpvEngineRef.current ? 200 : 100;
      const newVol =
        e.deltaY < 0
          ? Math.min(maxVol, currentVol + 5)
          : Math.max(0, currentVol - 5);
      mpvRef.current.setVolumeLevel(newVol);
      toast(`Volume: ${Math.round(newVol)}%`);
    };

    const onMouseMoveEvent = () => revealControls();
    // Background taps toggle controls on click. Revealing on touchstart first
    // would immediately hide them again when that same tap produces its click.
    const onTouch = (event: TouchEvent) => {
      if (event.target instanceof Element && event.target.closest('.player-controls-wrapper')) scheduleHide();
    };

    const onKey = (e: KeyboardEvent) => {
      if (trackingPromptOpenRef.current) return;
      if (e.key === "F11") {
        e.preventDefault();
        if (!e.repeat) void toggleFullscreen();
        return;
      }
      // The controls own Escape while a track menu is open.
      if (e.key === "Escape" && playerMenuOpenRef.current) return;
      const target = e.target as HTMLElement | null;
      if (
        target?.isContentEditable ||
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.tagName === "SELECT" ||
        target?.closest("input, textarea, select, [contenteditable='true']")
      ) {
        return;
      }

      const key = e.key.toLowerCase();

      // Avoid swallowing devtools or system shortcuts
      if (key === "f12") return;
      if ((e.ctrlKey || e.metaKey || e.altKey) && key !== "s") {
        return;
      }

      // Remote media keys
      if (key === "mediaplaypause") {
        e.preventDefault();
        mpvRef.current.togglePause();
        revealControls();
        return;
      }
      if (key === "mediaplay") {
        e.preventDefault();
        if (mpvRef.current.isPaused) mpvRef.current.togglePause();
        revealControls();
        return;
      }
      if (key === "mediapause") {
        e.preventDefault();
        if (!mpvRef.current.isPaused) mpvRef.current.togglePause();
        revealControls();
        return;
      }
      if (key === "mediafastforward") {
        e.preventDefault();
        mpvRef.current.seek(10, "relative");
        playbackTrackingRef.current?.seek(Math.max(0, mpvRef.current.currentTime + 10), mpvRef.current.duration);
        toast("+10s");
        revealControls();
        return;
      }
      if (key === "mediarewind") {
        e.preventDefault();
        mpvRef.current.seek(-10, "relative");
        playbackTrackingRef.current?.seek(Math.max(0, mpvRef.current.currentTime - 10), mpvRef.current.duration);
        toast("-10s");
        revealControls();
        return;
      }
      if (key === "mediatracknext") {
        e.preventDefault();
        handleNextEpisode();
        return;
      }
      if (key === "mediatrackprevious") {
        e.preventDefault();
        handlePrevEpisode();
        return;
      }
      if (key === "mediastop") {
        e.preventDefault();
        leavePlayer();
        return;
      }

      // Remote back key (Escape, Back, BrowserBack, Android keycode 4)
      if (
        key === "escape" ||
        key === "back" ||
        key === "browserback" ||
        e.keyCode === 27 ||
        e.keyCode === 461 ||
        e.keyCode === 10009
      ) {
        e.preventDefault();
        if (showEpisodeSidebarRef.current) setShowEpisodeSidebar(false);
        else if (showShortcutsRef.current) setShowShortcuts(false);
        else if (isFullscreenRef.current) toggleFullscreen();
        else if (showControlsRef.current) setShowControls(false);
        else leavePlayer();
        return;
      }

      switch (key) {
        case " ":
        case "k": {
          e.preventDefault();
          if (target?.tagName === "BUTTON") {
            target.blur();
          }
          mpvRef.current.togglePause();
          revealControls();
          break;
        }
        case "arrowleft":
        case "j": {
          if (tvMode && showControlsRef.current && key === "arrowleft") break;
          e.preventDefault();
          mpvRef.current.seek(-10, "relative");
          playbackTrackingRef.current?.seek(Math.max(0, mpvRef.current.currentTime - 10), mpvRef.current.duration);
          toast("-10s");
          revealControls();
          break;
        }
        case "arrowright":
        case "l": {
          if (tvMode && showControlsRef.current && key === "arrowright") break;
          e.preventDefault();
          mpvRef.current.seek(10, "relative");
          playbackTrackingRef.current?.seek(Math.max(0, mpvRef.current.currentTime + 10), mpvRef.current.duration);
          toast("+10s");
          revealControls();
          break;
        }
        case "arrowup": {
          if (tvMode && showControlsRef.current) break;
          e.preventDefault();
          const curVol = mpvRef.current.volume;
          const maxVol = useMpvEngineRef.current ? 200 : 100;
          const newVol = Math.min(maxVol, curVol + 5);
          mpvRef.current.setVolumeLevel(newVol);
          toast(`Volume: ${Math.round(newVol)}%`);
          revealControls();
          break;
        }
        case "arrowdown": {
          if (tvMode && showControlsRef.current) break;
          e.preventDefault();
          const curVol = mpvRef.current.volume;
          const newVol = Math.max(0, curVol - 5);
          mpvRef.current.setVolumeLevel(newVol);
          toast(`Volume: ${Math.round(newVol)}%`);
          revealControls();
          break;
        }
        case "enter": {
          if (!showControlsRef.current) {
            e.preventDefault();
            mpvRef.current.togglePause();
            revealControls();
          }
          break;
        }
        case "f":
          e.preventDefault();
          toggleFullscreen();
          break;
        case "i":
          e.preventDefault();
          togglePip();
          break;
        case "m": {
          e.preventDefault();
          if (mpvRef.current.volume > 0) {
            prevVolumeRef.current = mpvRef.current.volume;
            mpvRef.current.setVolumeLevel(0);
            toast("Muted");
          } else {
            const restoreVol =
              prevVolumeRef.current > 0 ? prevVolumeRef.current : 100;
            mpvRef.current.setVolumeLevel(restoreVol);
            toast(`Volume: ${Math.round(restoreVol)}%`);
          }
          revealControls();
          break;
        }
        case "n":
          e.preventDefault();
          handleNextEpisode();
          break;
        case "p":
          e.preventDefault();
          handlePrevEpisode();
          break;
        case "a": {
          const aTracks = mpvRef.current.audioTracks || [];
          if (!aTracks.length) break;
          e.preventDefault();
          appliedAudioForStreamRef.current =
            selectedStreamRef.current?.link || null;
          const selectedIndex = aTracks.findIndex((track) => track.selected);
          const nextIndex = (selectedIndex + 1) % aTracks.length;
          const nextTrack = aTracks[nextIndex];
          Promise.resolve(mpvRef.current.selectTrack("aid", nextTrack.id))
            .then(() => {
              saveAudioPreference(stateRef.current, nextTrack, nextIndex);
              toast(`Audio: ${formatTrackLabel(nextTrack)}`);
            })
            .catch((err) => {
              console.warn("[PlayerPage] Audio track switch failed:", err);
              toast(err?.message || "Failed to switch audio track", 3000);
            });
          revealControls();
          break;
        }
        case "z":
        case "[": {
          e.preventDefault();
          if (!mpvRef.current.supportsAudioDelay) {
            toast("Audio sync adjustment is unavailable for this stream.");
            revealControls();
            break;
          }
          const step = e.shiftKey ? 250 : 50;
          const newDelay = (mpvRef.current.audioDelay || 0) - step;
          mpvRef.current.setAudioDelay?.(newDelay);
          toast(`Audio Sync: ${newDelay > 0 ? `+${newDelay}` : newDelay}ms`);
          revealControls();
          break;
        }
        case "x":
        case "]": {
          e.preventDefault();
          if (!mpvRef.current.supportsAudioDelay) {
            toast("Audio sync adjustment is unavailable for this stream.");
            revealControls();
            break;
          }
          const step = e.shiftKey ? 250 : 50;
          const newDelay = (mpvRef.current.audioDelay || 0) + step;
          mpvRef.current.setAudioDelay?.(newDelay);
          toast(`Audio Sync: ${newDelay > 0 ? `+${newDelay}` : newDelay}ms`);
          revealControls();
          break;
        }
        case "c":
        case "t": {
          e.preventDefault();
          const subTracks = mpvRef.current.subtitleTracks || [];
          const pendingId = pendingSubtitleTrackIdRef.current;
          const pendingIndex =
            typeof pendingId === "number"
              ? subTracks.findIndex((track) => track.id === pendingId)
              : -1;
          const selectedIndex =
            pendingId === "no"
              ? -1
              : pendingIndex >= 0
                ? pendingIndex
                : subTracks.findIndex((track) => track.selected);
          if (!subTracks.length || selectedIndex === subTracks.length - 1) {
            handleSelectSubtitleTrack("no");
          } else {
            handleSelectSubtitleTrack(subTracks[selectedIndex + 1].id);
          }
          revealControls();
          break;
        }
        case "g": {
          e.preventDefault();
          const step = e.shiftKey ? 250 : 50;
          const newDelay = (mpvRef.current.subtitleDelay || 0) - step;
          mpvRef.current.setSubtitleDelay?.(newDelay);
          toast(`Subtitle Sync: ${newDelay > 0 ? `+${newDelay}` : newDelay}ms`);
          revealControls();
          break;
        }
        case "h": {
          e.preventDefault();
          const step = e.shiftKey ? 250 : 50;
          const newDelay = (mpvRef.current.subtitleDelay || 0) + step;
          mpvRef.current.setSubtitleDelay?.(newDelay);
          toast(`Subtitle Sync: ${newDelay > 0 ? `+${newDelay}` : newDelay}ms`);
          revealControls();
          break;
        }
        case "<":
        case ">": {
          e.preventDefault();
          const step = key === "<" ? -0.25 : 0.25;
          const nextRate = Math.min(
            4,
            Math.max(
              0.25,
              Math.round((playbackRateRef.current + step) * 100) / 100,
            ),
          );
          setPlaybackRate(nextRate);
          mpvRef.current.setPlaybackSpeed(nextRate);
          toast(`Speed: ${nextRate.toFixed(2)}x`);
          revealControls();
          break;
        }
        case "s": {
          e.preventDefault();
          if (e.ctrlKey || e.metaKey) {
            const chs = mpvRef.current.chapters || [];
            const curTime = mpvRef.current.currentTime;
            const nextChapter = chs.find(
              (chapter) => chapter.time > curTime + 1,
            );
            if (nextChapter) {
              mpvRef.current.seek(nextChapter.time);
              playbackTrackingRef.current?.seek(nextChapter.time, mpvRef.current.duration);
              toast(`Chapter: ${nextChapter.title || "Next"}`);
            } else {
              toast("No next chapter");
            }
          } else {
            const curTime = mpvRef.current.currentTime;
            const activeSkip = combinedSkipsRef.current?.find(
              (skip) => curTime >= skip.from && curTime < skip.to,
            );
            if (activeSkip) {
              mpvRef.current.seek(activeSkip.to);
              playbackTrackingRef.current?.seek(activeSkip.to, mpvRef.current.duration);
              const title = activeSkip.title
                ? activeSkip.title.toLowerCase().startsWith("skip")
                  ? activeSkip.title
                  : `Skip ${activeSkip.title}`
                : "Intro";
              toast(`Skipped ${title}`);
            } else {
              toast("No intro to skip");
            }
          }
          revealControls();
          break;
        }
        case "+":
        case "=":
          e.preventDefault();
          handleZoomIn();
          break;
        case "-":
        case "_":
          e.preventDefault();
          handleZoomOut();
          break;
        case "0":
          e.preventDefault();
          handleResetZoom();
          break;
        case "?":
          e.preventDefault();
          setShowShortcuts((current) => !current);
          break;
      }
    };

    window.addEventListener("keydown", onKey, true);
    window.addEventListener("wheel", handleWheel, { passive: true });
    window.addEventListener("mousemove", onMouseMoveEvent);
    window.addEventListener("touchstart", onTouch);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("wheel", handleWheel);
      window.removeEventListener("mousemove", onMouseMoveEvent);
      window.removeEventListener("touchstart", onTouch);
    };
  }, [
    handleNextEpisode,
    handlePrevEpisode,
    revealControls,
    scheduleHide,
    toast,
    handleSelectSubtitleTrack,
    handleZoomIn,
    handleZoomOut,
    handleResetZoom,
    toggleFullscreen,
    togglePip,
    tvMode,
    leavePlayer,
  ]);

  const showNextBtn = useMemo(() => {
    if (activeEpisodeIndex >= state.episodeList.length - 1) return false;
    if (mpv.duration <= 0) return false;
    return mpv.currentTime / mpv.duration > 0.8;
  }, [
    activeEpisodeIndex,
    mpv.currentTime,
    mpv.duration,
    state.episodeList.length,
  ]);
  const nextEpisodeTitle =
    state.episodeList[activeEpisodeIndex + 1]?.title ||
    (activeEpisodeIndex < state.episodeList.length - 1
      ? `Episode ${activeEpisodeIndex + 2}`
      : undefined);

  const bgUrl = state.poster?.background || state.poster?.poster;

  return (
    <div
      className={`player-page ${showControls ? "controls-visible" : ""}`}
      onClick={(event) => {
        if (event.target === event.currentTarget ||
          (event.target instanceof Element && event.target.closest(".player-video-wrapper"))) {
          handleBackgroundClick();
        }
      }}
      onDoubleClick={(event) => {
        if (event.target === event.currentTarget ||
          (event.target instanceof Element && event.target.closest(".player-video-wrapper"))) {
          void toggleFullscreen();
        }
      }}
      style={{
        // mpv draws under the webview: let it show through once playing.
        backgroundColor:
          useMpvEngine && (mpv.currentTime > 0 || mpv.videoHeight > 0 || mpv.duration > 0)
            ? "transparent"
            : "#000",
      }}
      {...(isPip ? { "data-tauri-drag-region": true } : {})}
    >
      {builtinAmbientActive && (
        <AmbientBackground
          videoRef={videoRef}
          cropped={isCropped}
          zoomLevel={zoomLevel}
          paused={mpv.isPaused || streamLoading || Boolean(mpv.isBuffering)}
          sourceKey={`${selectedStream?.link || ""}:${activeEpisodeIndex}`}
          intensity={ambientConfig.intensity}
          spread={ambientConfig.spread}
          responseMs={ambientConfig.responseMs}
        />
      )}

      {!useMpvEngine && (
        <div
          className={`player-video-wrapper ${builtinAmbientActive ? "ambient-active" : ""}`}
          style={{transform:zoomLevel!==100?`scale(${zoomLevel/100})`:undefined}}
        >
          <video
            key={activeEngine}
            ref={mpv.bindVideo}
            className={`player-video-element ${isCropped ? "cropped" : ""}`}
            playsInline
          />
        </div>
      )}

      {streamLoading && (
        <div
          className="player-page-overlay-loading"
          style={{
            position: "absolute",
            inset: 0,
            zIndex: 90,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: bgUrl ? "transparent" : "#000",
          }}
        >
          {bgUrl && (
            <>
              <div
                style={{
                  position: "absolute",
                  inset: 0,
                  backgroundImage: `url(${bgUrl})`,
                  backgroundSize: "cover",
                  backgroundPosition: "center",
                  zIndex: -2,
                }}
              />
              <div
                style={{
                  position: "absolute",
                  inset: 0,
                  backgroundColor: "rgba(0,0,0,0.95)",
                  zIndex: -1,
                }}
              />
            </>
          )}
          <FocusableButton
            className="player-loading-back"
            focusKey="PLAYER_LOADING_BACK"
            onClick={() => navigate(-1)}
            aria-label="Go back"
          >
            <ArrowLeft size={23} />
          </FocusableButton>
          <div
            className="player-loading"
            style={{ background: bgUrl ? "transparent" : "#000" }}
          >
            <AnimatedHourglass sandColor={hourglassSandColor} />
            <span className="loading-text">Fetching stream...</span>
          </div>
        </div>
      )}

      {streamError && !streamLoading && (!streamData || streamData.length === 0) && (
        <div
          className="player-page-overlay-error"
          style={{
            position: "absolute",
            inset: 0,
            zIndex: 91,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: bgUrl ? "transparent" : "#000",
          }}
        >
          {bgUrl && (
            <>
              <div
                style={{
                  position: "absolute",
                  inset: 0,
                  backgroundImage: `url(${bgUrl})`,
                  backgroundSize: "cover",
                  backgroundPosition: "center",
                  zIndex: -2,
                }}
              />
              <div
                style={{
                  position: "absolute",
                  inset: 0,
                  backgroundColor: "rgba(0,0,0,0.95)",
                  zIndex: -1,
                }}
              />
            </>
          )}
          <div
            className="player-error"
            style={{ background: bgUrl ? "transparent" : "#000", zIndex: 1 }}
          >
            <p>{streamError.message || "Failed to load stream"}</p>
            <button onClick={() => navigate(-1)}>Go Back</button>
          </div>
        </div>
      )}

      {mpv.initializationError && !streamLoading && !streamError && (
        <div style={{ position: "absolute", inset: 0, zIndex: 92 }}>
          <PlayerInitError
            error={mpv.initializationError}
            onBack={() => navigate(-1)}
            onOpenVlc={supportsVlcLaunch() && selectedStream?.link && !selectedStream.drm ? openInVlc : undefined}
          />
        </div>
      )}
      <ControlsFocusProvider visible={showControls && !showEpisodeSidebar}>
        <PlayerControls
          visible={showControls}
          onMenuOpenChange={handleMenuOpenChange}
          isPaused={mpv.isPaused}
          isBuffering={mpv.isBuffering}
          currentTime={mpv.currentTime}
          duration={mpv.duration}
          cacheDuration={mpv.cacheDuration}
          isLive={Boolean(selectedStream?.isLive || mpv.isLive)}
          isSeekable={mpv.isSeekable}
          liveEdge={mpv.liveEdge}
          primaryTitle={state.primaryTitle}
          secondaryTitle={activeEpisode?.title || state.secondaryTitle}
          nextEpisodeTitle={nextEpisodeTitle}
          showNextEpisode={showNextBtn && !playbackTracking.isPromptOpen}
          onBack={leavePlayer}
          onTogglePause={() => {
            mpv.togglePause();
            revealControls();
          }}
          onSeek={(t) => {
            mpv.seek(t);
            playbackTrackingRef.current?.seek(t, mpv.duration);
            revealControls();
          }}
          onRequestThumbnail={mpv.requestThumbnail}
          thumbnailKey={`${selectedStream?.link || ""}:${activeEpisodeIndex}`}
          onScrubbingChange={(scrubbing) => {
            isScrubbingRef.current = scrubbing;
            if (controlsTimerRef.current) {
              clearTimeout(controlsTimerRef.current);
              controlsTimerRef.current = null;
            }
            setShowControls(true);
            if (!scrubbing) scheduleHide();
          }}
          onNextEpisode={handleNextEpisode}
          onPrevEpisode={handlePrevEpisode}
          hasNextEpisode={activeEpisodeIndex < state.episodeList.length - 1}
          hasPrevEpisode={activeEpisodeIndex > 0}
          onToggleFullscreen={toggleFullscreen}
          isFullscreen={isFullscreen}
          onTogglePip={togglePip}
          isPip={isPip}
          onToggleCrop={toggleCrop}
          isCropped={isCropped}
          zoomLevel={zoomLevel}
          onZoomIn={handleZoomIn}
          onZoomOut={handleZoomOut}
          onResetZoom={handleResetZoom}
          onSetZoom={applyZoom}
          ambientEnabled={supportsAmbient ? ambientConfig.enabled : undefined}
          onToggleAmbient={supportsAmbient ? handleToggleAmbient : undefined}
          onClickBackground={handleBackgroundClick}
          audioTracks={mpv.audioTracks}
          subtitleTracks={mpv.subtitleTracks}
          videoTracks={mpv.videoTracks}
          audioDelay={mpv.audioDelay}
          onAudioDelayChange={
            mpv.supportsAudioDelay
              ? (delayMs) => {
                  mpv.setAudioDelay?.(delayMs);
                  toast(`Audio Sync: ${delayMs > 0 ? `+${delayMs}` : delayMs}ms`);
                }
              : undefined
          }
          subtitleDelay={mpv.subtitleDelay}
          onSubtitleDelayChange={(delayMs) => {
            mpv.setSubtitleDelay?.(delayMs);
            toast(`Subtitle Sync: ${delayMs > 0 ? `+${delayMs}` : delayMs}ms`);
          }}
          chapters={mpv.chapters}
          videoHeight={mpv.videoHeight}
          playbackRate={playbackRate}
          streamData={streamData}
          selectedStream={selectedStream}
          onSelectStream={(stream) => handleStreamSelect(stream, true)}
          onSelectAudioTrack={(id) => {
            appliedAudioForStreamRef.current = selectedStream?.link || null;
            const index = mpv.audioTracks.findIndex((item) => item.id === id);
            const track = mpv.audioTracks[index];
            Promise.resolve(mpv.selectTrack("aid", id))
              .then(() => {
                if (track) {
                  saveAudioPreference(state, track, index >= 0 ? index : undefined);
                }
                toast(`Audio: ${track ? formatTrackLabel(track) : String(id)}`);
              })
              .catch((err) => {
                console.warn("[PlayerPage] Audio track switch failed:", err);
                toast(err?.message || "Failed to switch audio track", 3000);
              });
          }}
          pendingSubtitleTrackId={pendingSubtitleTrackId}
          onSelectSubtitleTrack={handleSelectSubtitleTrack}
          onSelectVideoTrack={(id) => {
            const track = typeof id === "number" ? mpv.videoTracks.find((t) => t.id === id) : undefined;
            if (id === "auto") {
              toast("Quality: Auto");
            } else if (typeof id === "number") {
              const label = track?.demuxH
                ? `${Math.round(track.demuxH)}p`
                : track?.title || String(id);
              toast(`Switching quality to ${label}...`);
            }
            Promise.resolve(mpv.selectTrack("vid", id)).catch((err) => {
              console.warn("[PlayerPage] Quality switch failed:", err);
              toast(err?.message || "Failed to switch quality", 3000);
            });
          }}
          onAddSubtitleFile={handleAddSubtitleFile}
          onPlaybackRateChange={(rate) => {
            setPlaybackRate(rate);
            mpv.setPlaybackSpeed(rate);
          }}
          showShortcuts={showShortcuts}
          onToggleShortcuts={() => setShowShortcuts((current) => !current)}
          onOpenVlc={supportsVlcLaunch() && !selectedStream?.drm ? openInVlc : undefined}
          onCopyLink={selectedStream?.link ? copyStreamLink : undefined}
          skips={combinedSkips}
        />
        {showEpisodeSidebarSetting && hasMultipleEpisodes && (
          <FocusableButton
            type="button"
            focusable={showControls && !showEpisodeSidebar && tvMode}
            focusKey="PLAYER_EPISODES_DRAWER_TOGGLE"
            className={`player-episode-sidebar-toggle ${showControls && !showEpisodeSidebar ? "visible" : ""}`}
            onClick={(e) => {
              e.stopPropagation();
              setShowEpisodeSidebar((prev) => !prev);
              revealControls();
            }}
            title="Episodes"
            aria-label="Toggle episode list sidebar"
          >
            <ChevronLeft size={20} />
          </FocusableButton>
        )}
      </ControlsFocusProvider>

      {showEpisodeSidebarSetting && hasMultipleEpisodes && (
        <>
          <div
            className={`player-episode-sidebar-backdrop ${showEpisodeSidebar ? "visible" : episodeSidebarPresent ? "exiting" : ""}`}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              setShowEpisodeSidebar(false);
            }}
          />
          <FocusContext.Provider value={sidebarFocusKey}>
            <aside
              ref={sidebarFocusRef}
              className={`player-episode-sidebar ${showEpisodeSidebar ? "open" : episodeSidebarPresent ? "exiting" : ""}`}
              aria-hidden={!showEpisodeSidebar}
              inert={!showEpisodeSidebar}
              data-prevent-wheel-volume="true"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="player-episode-sidebar-header">
                <div className="player-episode-sidebar-title-group">
                  <ListIcon size={18} className="player-episode-sidebar-icon" />
                  <h3 className="player-episode-sidebar-title">Episodes</h3>
                  <span className="player-episode-sidebar-count">
                    {state.episodeList.length}
                  </span>
                </div>
                <FocusableButton
                  type="button"
                  focusable={showEpisodeSidebar && tvMode}
                  focusKey="EPISODE_SIDEBAR_CLOSE"
                  className="player-episode-sidebar-close"
                  onClick={(e) => {
                    e.stopPropagation();
                    setShowEpisodeSidebar(false);
                  }}
                  aria-label="Close episode list"
                >
                  <CloseIcon size={18} />
                </FocusableButton>
              </div>
              <div
                className="player-episode-sidebar-list"
                data-prevent-wheel-volume="true"
              >
                {state.episodeList.map((ep: any, index: number) => {
                  const isActive = index === activeEpisodeIndex;
                  const epNum = index + 1;
                  const epTitle = ep?.title || `Episode ${epNum}`;
                  return (
                    <SidebarEpisodeItem
                      key={ep?.id || ep?.link || index}
                      episode={ep}
                      index={index}
                      isActive={isActive}
                      itemRef={isActive ? activeEpisodeItemRef : undefined}
                      focusable={showEpisodeSidebar && tvMode}
                      onSelect={() => {
                        if (index !== activeEpisodeIndex) {
                          const proceed = () => {
                            prevStreamLinkRef.current = null;
                            appliedAudioForStreamRef.current = null;
                            appliedSubtitleForStreamRef.current = null;
                            setActiveEpisodeIndex(index);
                            toast(`Playing: ${epTitle}`);
                          };
                          setShowEpisodeSidebar(false);
                          const leave = playbackTrackingRef.current?.leave;
                          if (leave) leave(proceed);
                          else proceed();
                        } else {
                          setShowEpisodeSidebar(false);
                        }
                      }}
                    />
                  );
                })}
              </div>
            </aside>
          </FocusContext.Provider>
        </>
      )}

      {playbackTracking.dialog}
      {toastState && (
        <div
          className={`player-toast${toastState.loading ? " is-loading" : ""}`}
          role="status"
          aria-live="polite"
        >
          {toastState.loading && (
            <span
              className="loading-spinner player-toast-spinner"
              aria-hidden="true"
            />
          )}
          <span>{toastState.message}</span>
        </div>
      )}
    </div>
  );
};
