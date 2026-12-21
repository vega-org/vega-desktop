import React, { useCallback, useRef, useState, useEffect } from "react";
import {isTauriRuntime} from "../platform/host";
import {useExitPresence} from '../lib/hooks/useExitPresence';
import {pickBrowserFile} from "../platform/browserFiles";
import {
  useFocusable,
  FocusContext,
} from "@noriginmedia/norigin-spatial-navigation-react";
import {
  LuArrowLeft as ArrowLeft,
  LuPlay as Play,
  LuPause as Pause,
  LuMaximize as Maximize,
  LuMinimize as Minimize,
  LuChevronsRight as ChevronsRight,
  LuSkipForward as NextIcon,
  LuCaptions as Subtitles,
  LuGauge as Gauge,
  LuPictureInPicture as PictureInPicture,
  LuRectangleHorizontal as RectangleHorizontal,
  LuServer as ServerIcon,
  LuTv as Tv,
  LuAudioLines,
  LuList as ChaptersIcon,
  LuX as X,
  LuEllipsisVertical as MoreVertical,
} from "react-icons/lu";
import {
  MdVideoSettings,
  Md4K,
  Md8K,
  MdHd,
  MdSd,
  MdHighQuality,
  MdReplay10,
  MdForward10,
} from "react-icons/md";
import type { MpvChapter, MpvTrack } from "../lib/player/PlayerEngine";
import {
  liveTimeLabel,
  playbackTimeline,
} from "../lib/player/liveTimeline";
import type { PlayerControlStyle } from "../lib/player/controlStyle";
import type { SkipInterval } from "../lib/providers/types";
import { SearchSubtitlesModal } from "../components/SearchSubtitlesModal";
import { settingsStorage } from "../lib/storage";
import { FocusableButton } from "../components/layout/FocusableButton";
import { ControlsFocusProvider } from "../lib/context/ControlsFocusContext";
import { TimelineScrubber } from "../components/player/TimelineScrubber";
import { AudioTrackMenu } from "../components/player/AudioTrackMenu";
import { SubtitleTrackMenu } from "../components/player/SubtitleTrackMenu";
import { ServerSelectMenu } from "../components/player/ServerSelectMenu";
import { QualitySelectMenu } from "../components/player/QualitySelectMenu";
import { SpeedSelectMenu } from "../components/player/SpeedSelectMenu";
import { ChaptersMenu } from "../components/player/ChaptersMenu";
import { MoreOptionsMenu } from "../components/player/MoreOptionsMenu";
import { useDialogFocusBoundary } from "../lib/hooks/useDialogFocusBoundary";

interface PlayerControlsProps {
  visible: boolean;
  isPaused: boolean;
  isBuffering: boolean;
  currentTime: number;
  duration: number;
  cacheDuration?: number;
  skips?: SkipInterval[];
  primaryTitle: string;
  secondaryTitle?: string;
  nextEpisodeTitle?: string;
  showNextEpisode: boolean;
  onBack: () => void;
  onTogglePause: () => void;
  onSeek: (time: number) => void;
  onNextEpisode?: () => void;
  onPrevEpisode?: () => void;
  hasNextEpisode?: boolean;
  hasPrevEpisode?: boolean;
  onToggleFullscreen: () => void;
  isFullscreen: boolean;
  onClickBackground: () => void;
  audioTracks: MpvTrack[];
  subtitleTracks: MpvTrack[];
  videoTracks?: MpvTrack[];
  audioDelay?: number;
  onAudioDelayChange?: (delayMs: number) => void;
  subtitleDelay?: number;
  onSubtitleDelayChange?: (delayMs: number) => void;
  chapters?: MpvChapter[];
  videoHeight?: number;
  playbackRate: number;
  streamData?: any;
  selectedStream?: any;
  onSelectStream?: (stream: any) => void;
  onSelectAudioTrack: (id: number | "no" | "auto") => void;
  pendingSubtitleTrackId?: number | "no" | "auto" | "external" | null;
  onSelectSubtitleTrack: (id: number | "no" | "auto") => void;
  onSelectVideoTrack: (id: number | "no" | "auto") => void;
  onAddSubtitleFile?: (path: string, title?: string) => void | Promise<void>;
  onPlaybackRateChange: (rate: number) => void;
  onTogglePip: () => void;
  isPip: boolean;
  onToggleCrop: () => void;
  isCropped: boolean;
  zoomLevel?: number;
  onZoomIn?: () => void;
  onZoomOut?: () => void;
  onResetZoom?: () => void;
  onSetZoom?: (zoom: number) => void;
  ambientEnabled?: boolean;
  onToggleAmbient?: () => void;
  onPlayNative?: () => void;
  onOpenVlc?: () => void;
  onCopyLink?: () => void;
  showShortcuts?: boolean;
  onToggleShortcuts?: () => void;
  onRequestThumbnail?: (time: number) => Promise<string | null>;
  thumbnailKey?: string;
  onMenuOpenChange?: (open: boolean) => void;
  onScrubbingChange?: (scrubbing: boolean) => void;
  isLive?: boolean;
  isSeekable?: boolean;
  liveEdge?: number;
  isTV?: boolean;
}

export function getQualityInfo(h: number, fallbackStr: string) {
  if (h) {
    if (h >= 3000) return { text: "8K", Icon: Md8K };
    if (h >= 1500) return { text: "4K", Icon: Md4K };
    if (h >= 1200) return { text: "1440p", Icon: MdHighQuality };
    if (h >= 780) return { text: "1080p", Icon: MdHd };
    if (h >= 500) return { text: "720p", Icon: MdHd };
    if (h >= 400) return { text: "480p", Icon: MdSd };
    if (h >= 300) return { text: "360p", Icon: MdSd };
    return { text: `${Math.round(h)}p`, Icon: MdSd };
  }

  if (fallbackStr) {
    const s = fallbackStr.toLowerCase();
    if (s.includes("8k") || s.includes("4320"))
      return { text: fallbackStr, Icon: Md8K };
    if (s.includes("4k") || s.includes("2160"))
      return { text: fallbackStr, Icon: Md4K };
    if (s.includes("1440")) return { text: fallbackStr, Icon: MdHighQuality };
    if (s.includes("1080") || s.includes("720") || s.includes("hd"))
      return { text: fallbackStr, Icon: MdHd };
    if (s.includes("480") || s.includes("360") || s.includes("sd"))
      return { text: fallbackStr, Icon: MdSd };
  }

  return { text: fallbackStr || "Auto", Icon: MdVideoSettings };
}

export function formatTime(seconds: number): string {
  if (!seconds || !isFinite(seconds)) return "0:00";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0)
    return `${h}:${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

const stop = (e: React.MouseEvent) => e.stopPropagation();

export const PlayerControls: React.FC<PlayerControlsProps> = ({
  visible,
  isPaused,
  isBuffering,
  currentTime,
  duration,
  cacheDuration,
  skips,
  primaryTitle,
  secondaryTitle,
  nextEpisodeTitle,
  showNextEpisode,
  onBack,
  onTogglePause,
  onSeek,
  onNextEpisode,
  onToggleFullscreen,
  isFullscreen,
  onClickBackground,
  audioTracks,
  subtitleTracks,
  videoTracks = [],
  audioDelay = 0,
  onAudioDelayChange,
  subtitleDelay = 0,
  onSubtitleDelayChange,
  chapters = [],
  videoHeight = 0,
  playbackRate,
  streamData,
  selectedStream,
  onSelectStream,
  onSelectAudioTrack,
  pendingSubtitleTrackId,
  onSelectSubtitleTrack,
  onSelectVideoTrack,
  onAddSubtitleFile,
  onPlaybackRateChange,
  onTogglePip,
  isPip,
  onToggleCrop,
  isCropped,
  zoomLevel = 100,
  onZoomIn,
  onZoomOut,
  onResetZoom,
  onSetZoom,
  ambientEnabled,
  onToggleAmbient,
  onPlayNative,
  onOpenVlc,
  onCopyLink,
  showShortcuts,
  onToggleShortcuts,
  onRequestThumbnail,
  thumbnailKey,
  onScrubbingChange,
  onMenuOpenChange,
  isLive,
  isSeekable,
  liveEdge,
}) => {
  const tvMode = settingsStorage.isTvModeEnabled();
  const [controlStyle, setControlStyle] = useState<PlayerControlStyle>(() =>
    settingsStorage.getPlayerControlStyle(),
  );
  useEffect(() => {
    const update = () => setControlStyle(settingsStorage.getPlayerControlStyle());
    window.addEventListener("vega-player-control-style-change", update);
    return () =>
      window.removeEventListener("vega-player-control-style-change", update);
  }, []);
  const controlsPresent = useExitPresence(visible, 250);

  const { ref: containerRef, focusKey, focusSelf } = useFocusable({
    trackChildren: true,
    saveLastFocusedChild: true,
    preferredChildFocusKey: "PLAYER_PLAY_PAUSE",
    focusable: visible && tvMode,
  });

  const {
    ref: shortcutsRef,
    DialogFocusProvider: ShortcutsDialogFocusProvider,
  } = useDialogFocusBoundary({
    isOpen: Boolean(showShortcuts),
    focusKey: "PLAYER_SHORTCUTS_DIALOG",
    preferredChildFocusKey: "SHORTCUTS_CLOSE",
    restoreFocusKey: "PLAYER_MORE",
  });

  const activeSkip = skips?.find(
    (s) => currentTime >= s.from && currentTime < s.to,
  );
  const trackRef = useRef<HTMLDivElement>(null);
  const previewTimerRef = useRef<number | null>(null);
  const previewRequestRef = useRef(0);
  const thumbnailEpochRef = useRef(0);
  const pendingPreviewBucketRef = useRef<number | null>(null);
  const queuedPreviewBucketRef = useRef<number | null>(null);
  const draggingTimelineRef = useRef(false);
  const timelineDragCleanupRef = useRef<(() => void) | null>(null);
  const thumbnailCacheRef = useRef(new Map<number, string | null>());
  const [timelinePreview, setTimelinePreview] = useState<{
    time: number;
    percent: number;
    bucket: number;
    image: string | null;
  } | null>(null);

  const [openMenu, setOpenMenu] = useState<
    | "audio"
    | "subtitle"
    | "speed"
    | "quality"
    | "server"
    | "chapters"
    | "more"
    | null
  >(null);
  const [showOnlineSearch, setShowOnlineSearch] = useState(false);
  const [pendingSeekTime, setPendingSeekTime] = useState<number | null>(null);
  const pendingSeekTimerRef = useRef<number | null>(null);
  const pendingSeekRef = useRef<number | null>(null);
  const seekCommitTimerRef = useRef<number | null>(null);
  const isLiveStream =
    Boolean(isLive) ||
    Boolean(selectedStream?.isLive) ||
    (typeof duration === "number" && !Number.isFinite(duration)) ||
    (duration > 0 && Number.isFinite(currentTime) && currentTime > duration + 10);
  const timeline = playbackTimeline(
    {
      isLive: isLiveStream,
      isSeekable: isSeekable ?? (Number.isFinite(duration) && duration > 0),
      seekableDuration: duration,
      liveEdge,
    },
    duration,
  );
  const canSeekTimeline = timeline.canSeek;
  const showSeekButtons =
    (!isLiveStream || canSeekTimeline) && !settingsStorage.hideSeekButtons();

  const hasOpenMenu = Boolean(openMenu || showOnlineSearch);
  useEffect(() => {
    onMenuOpenChange?.(hasOpenMenu);
  }, [hasOpenMenu, onMenuOpenChange]);

  useEffect(() => () => onMenuOpenChange?.(false), [onMenuOpenChange]);


  // Focus play button when controls become visible in TV mode
  useEffect(() => {
    if (visible && tvMode) {
      const timer = setTimeout(() => {
        focusSelf();
      }, 50);
      return () => clearTimeout(timer);
    } else if (!visible) {
      setOpenMenu(null);
    }
  }, [visible, tvMode, focusSelf]);

  useEffect(() => {
    thumbnailEpochRef.current += 1;
    thumbnailCacheRef.current.clear();
    pendingSeekRef.current = null;
    setPendingSeekTime(null);
    if (seekCommitTimerRef.current) {
      clearTimeout(seekCommitTimerRef.current);
      seekCommitTimerRef.current = null;
      onScrubbingChange?.(false);
    }
    pendingPreviewBucketRef.current = null;
    queuedPreviewBucketRef.current = null;
    previewRequestRef.current += 1;
    setTimelinePreview(null);
  }, [thumbnailKey]);

  useEffect(
    () => () => {
      if (previewTimerRef.current) clearTimeout(previewTimerRef.current);
      previewRequestRef.current += 1;
    },
    [],
  );

  // Capture outside presses before the controls' click handlers stop propagation.
  useEffect(() => {
    if (!openMenu) return;
    const handleOutsidePress = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest(".inline-menu-container")) return;
      setOpenMenu(null);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // The delay editor uses Escape to cancel its own edit first.
      if (event.target instanceof HTMLInputElement) return;
      event.preventDefault();
      event.stopPropagation();
      setOpenMenu(null);
    };
    document.addEventListener("pointerdown", handleOutsidePress, true);
    document.addEventListener("keydown", handleEscape, true);
    return () => {
      document.removeEventListener("pointerdown", handleOutsidePress, true);
      document.removeEventListener("keydown", handleEscape, true);
    };
  }, [openMenu]);

  const toggleMenu = (
    e: React.MouseEvent,
    menu:
      | "audio"
      | "subtitle"
      | "speed"
      | "quality"
      | "server"
      | "chapters"
      | "more",
  ) => {
    e.stopPropagation();
    setOpenMenu(openMenu === menu ? null : menu);
  };

  const handleLoadLocalSubtitle = async () => {
    try {
      if (!isTauriRuntime()) {
        const file = await pickBrowserFile('.srt,.vtt,.ass,.ssa,.ttml');
        if (!file) return;
        const url = URL.createObjectURL(file);
        try {await onAddSubtitleFile?.(url, file.name); setOpenMenu(null);}
        finally {URL.revokeObjectURL(url);}
        return;
      }
      const { open } = await import("@tauri-apps/plugin-dialog");
      const selected = await open({
        multiple: false,
        filters: [
          {
            name: "Subtitles",
            extensions: ["srt", "vtt", "ass", "ssa", "sub"],
          },
        ],
      });
      if (selected && typeof selected === "string") {
        const filename = selected.split(/[/\\]/).pop() || "Local Subtitle";
        onAddSubtitleFile?.(selected, filename);
        setOpenMenu(null);
      }
    } catch (err) {
      console.error(err);
    }
  };

  const renderedTime =
    draggingTimelineRef.current && timelinePreview
      ? timelinePreview.time
      : pendingSeekTime !== null
        ? pendingSeekTime
        : currentTime;
  const effectiveDuration = isLiveStream ? timeline.duration : duration;
  const isBehindLive =
    isLiveStream &&
    canSeekTimeline &&
    timeline.liveEdge - renderedTime > 5;
  const progressPercent =
    isLiveStream && !canSeekTimeline
      ? 100
      : effectiveDuration > 0
        ? Math.min(100, Math.max(0, (renderedTime / effectiveDuration) * 100))
        : 0;
  const cachePercent =
    isLiveStream && !canSeekTimeline
      ? 100
      : effectiveDuration > 0
        ? Math.min(
            100,
            Math.max(
              0,
              ((currentTime + (cacheDuration || 0)) / effectiveDuration) * 100,
            ),
          )
        : 0;
  let activeChapterIndex = -1;
  for (let index = 0; index < chapters.length; index++) {
    if (chapters[index].time <= renderedTime + 0.25) activeChapterIndex = index;
    else break;
  }
  const activeChapter = chapters[activeChapterIndex];

  useEffect(() => {
    if (pendingSeekTime !== null) {
      if (seekCommitTimerRef.current === null && Math.abs(currentTime - pendingSeekTime) <= 1.2) {
        pendingSeekRef.current = null;
        setPendingSeekTime(null);
        if (pendingSeekTimerRef.current) {
          clearTimeout(pendingSeekTimerRef.current);
          pendingSeekTimerRef.current = null;
        }
      }
    }
  }, [currentTime, pendingSeekTime, isBuffering]);

  useEffect(() => {
    return () => {
      timelineDragCleanupRef.current?.();
      if (pendingSeekTimerRef.current) {
        clearTimeout(pendingSeekTimerRef.current);
      }
      if (seekCommitTimerRef.current) {
        clearTimeout(seekCommitTimerRef.current);
        seekCommitTimerRef.current = null;
        onScrubbingChange?.(false);
      }
    };
  }, []);

  const drainPreviewQueue = useCallback(() => {
    if (!onRequestThumbnail || pendingPreviewBucketRef.current !== null) return;
    const nextBucket = queuedPreviewBucketRef.current;
    queuedPreviewBucketRef.current = null;
    if (nextBucket === null || thumbnailCacheRef.current.get(nextBucket) !== undefined) return;
    const epoch = thumbnailEpochRef.current;
    const requestId = ++previewRequestRef.current;
    pendingPreviewBucketRef.current = nextBucket;
    onRequestThumbnail(nextBucket)
      .then((img) => {
        if (thumbnailEpochRef.current !== epoch) return;
        thumbnailCacheRef.current.set(nextBucket, img);
        if (previewRequestRef.current === requestId) {
          setTimelinePreview((current) =>
            current?.bucket === nextBucket ? { ...current, image: img } : current,
          );
        }
      })
      .catch(() => {
        if (thumbnailEpochRef.current === epoch) {
          thumbnailCacheRef.current.set(nextBucket, null);
        }
      })
      .finally(() => {
        if (thumbnailEpochRef.current === epoch) {
          pendingPreviewBucketRef.current = null;
          drainPreviewQueue();
        }
      });
  }, [onRequestThumbnail]);

  const updateTimelinePreview = useCallback(
    (e: MouseEvent | React.MouseEvent) => {
      if (!trackRef.current || !effectiveDuration) return null;
      const rect = trackRef.current.getBoundingClientRect();
      const x = Math.max(0, Math.min(e.clientX - rect.left, rect.width));
      const time = (x / rect.width) * effectiveDuration;
      const percent = rect.width > 0 ? (x / rect.width) * 100 : 0;
      const bucketSize =
        effectiveDuration >= 7200 ? 15 : effectiveDuration >= 1800 ? 10 : 5;
      const bucket = Math.min(
        effectiveDuration,
        Math.max(0, Math.round(time / bucketSize) * bucketSize),
      );
      const cached = thumbnailCacheRef.current.get(bucket);
      setTimelinePreview((current) => ({
        time,
        percent,
        bucket,
        image:
          cached !== undefined
            ? cached
            : current?.bucket === bucket
              ? current.image
              : null,
      }));

      if (cached === undefined && onRequestThumbnail) {
        queuedPreviewBucketRef.current = bucket;
        drainPreviewQueue();
      }

      return time;
    },
    [effectiveDuration, onRequestThumbnail, drainPreviewQueue],
  );

  const handleTrackPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!e.isPrimary || e.button !== 0) return;
      e.preventDefault();
      timelineDragCleanupRef.current?.();
      const pointerId = e.pointerId;
      const target = e.currentTarget;
      target.setPointerCapture(pointerId);
      if (seekCommitTimerRef.current) clearTimeout(seekCommitTimerRef.current);
      seekCommitTimerRef.current = null;
      draggingTimelineRef.current = true;
      onScrubbingChange?.(true);
      const startTime = updateTimelinePreview(e);
      if (startTime !== null) {
        setPendingSeekTime(startTime);
      }

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        const moveTime = updateTimelinePreview(ev);
        if (moveTime !== null) {
          setPendingSeekTime(moveTime);
        }
      };
      const cleanup = () => {
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onUp);
        document.removeEventListener("pointercancel", onCancel);
        if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
        draggingTimelineRef.current = false;
        onScrubbingChange?.(false);
        timelineDragCleanupRef.current = null;
      };
      const onCancel = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        cleanup();
        setTimelinePreview(null);
        setPendingSeekTime(null);
      };
      const onUp = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        const seekTime = updateTimelinePreview(ev);
        cleanup();
        setTimelinePreview(null);

        if (seekTime !== null) {
          pendingSeekRef.current = seekTime;
          setPendingSeekTime(seekTime);
          onSeek(seekTime);
          if (pendingSeekTimerRef.current) {
            clearTimeout(pendingSeekTimerRef.current);
          }
          pendingSeekTimerRef.current = window.setTimeout(() => {
            pendingSeekRef.current = null;
            setPendingSeekTime(null);
          }, 15000);
        } else {
          setPendingSeekTime(null);
        }
      };
      timelineDragCleanupRef.current = cleanup;
      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onUp);
      document.addEventListener("pointercancel", onCancel);
    },
    [onScrubbingChange, onSeek, updateTimelinePreview],
  );

  const handleCenterSeek = useCallback(
    (targetTime: number) => {
      const clamped = Math.max(
        0,
        Math.min(effectiveDuration || targetTime, targetTime),
      );
      pendingSeekRef.current = clamped;
      setPendingSeekTime(clamped);
      onScrubbingChange?.(true);
      if (seekCommitTimerRef.current) clearTimeout(seekCommitTimerRef.current);
      // Held remote/gamepad input previews continuously. Do not queue an
      // expensive engine seek for every key repeat or use stale engine time.
      seekCommitTimerRef.current = window.setTimeout(() => {
        seekCommitTimerRef.current = null;
        onSeek(clamped);
        onScrubbingChange?.(false);
      }, 180);
      if (pendingSeekTimerRef.current) {
        clearTimeout(pendingSeekTimerRef.current);
      }
      pendingSeekTimerRef.current = window.setTimeout(() => {
        pendingSeekRef.current = null;
        setPendingSeekTime(null);
      }, 15000);
    },
    [effectiveDuration, onSeek, onScrubbingChange],
  );
  const handleRelativeSeek = (offset: number) =>
    handleCenterSeek((pendingSeekRef.current ?? currentTime) + offset);

  if (isPip) {
    const handleDrag = async (e: React.MouseEvent) => {
      if (e.button === 0) {
        try {
          const { getCurrentWindow } = await import("@tauri-apps/api/window");
          getCurrentWindow().startDragging();
        } catch (err) {}
      }
    };

    return (
      <ControlsFocusProvider visible={visible}>
        <FocusContext.Provider value={focusKey}>
          <div
            ref={containerRef}
            style={{ position: "absolute", inset: 0, zIndex: 10, cursor: "grab" }}
            onMouseDown={handleDrag}
            onDoubleClick={onTogglePip}
          />
          <div
            className={`player-pip-overlay ${visible ? "visible" : ""}`}
            onMouseDown={handleDrag}
            onDoubleClick={onTogglePip}
          >
            <div className="player-pip-controls">
              {!isBuffering ? (
                <FocusableButton
                  className="center-btn play-pause"
                  focusable={true}
                  focusKey="PLAYER_PIP_PLAY"
                  onClick={onTogglePause}
                  onMouseDown={stop}
                >
                  {isPaused ? (
                    <Play size={32} fill="#fff" />
                  ) : (
                    <Pause size={32} />
                  )}
                </FocusableButton>
              ) : (
                <div
                  className="center-btn play-pause"
                  style={{ cursor: "default" }}
                  onMouseDown={stop}
                >
                  <div
                    className="loading-spinner"
                    style={{ width: 28, height: 28, borderWidth: 2 }}
                  />
                </div>
              )}
            </div>
            <FocusableButton
              className="pip-exit-btn"
              focusable={true}
              focusKey="PLAYER_PIP_EXIT"
              onClick={onTogglePip}
              onMouseDown={stop}
            >
              <Minimize size={16} />
            </FocusableButton>
          </div>
        </FocusContext.Provider>
      </ControlsFocusProvider>
    );
  }

  return (
    <ControlsFocusProvider visible={visible}>
      <FocusContext.Provider value={focusKey}>
        <div
          ref={containerRef}
        className={`player-controls-wrapper ${visible ? "visible" : controlsPresent ? "exiting" : ""}`}
        style={{
          "--player-control-opacity": String(controlStyle.controlOpacity),
          "--player-control-bg-opacity": String(controlStyle.backgroundOpacity),
        } as React.CSSProperties}
        aria-hidden={!visible}
        inert={!visible}
        onClick={onClickBackground}
        onDoubleClick={onToggleFullscreen}
      >
        <div className="controls-gradient-top" />
        <div className="controls-gradient-bottom" />

        {/* Top bar */}
        <div className="player-top-bar">
          <FocusableButton
            className="player-back-btn"
            focusable={true}
            focusKey="PLAYER_BACK"
            onClick={onBack}
            aria-label="Back"
          >
            <ArrowLeft size={22} />
          </FocusableButton>
          <div className="player-title-group">
            <span className="player-primary-title">{primaryTitle}</span>
            {secondaryTitle && (
              <span className="player-secondary-title">{secondaryTitle}</span>
            )}
          </div>
          {isLiveStream &&
            (isBehindLive ? (
              <FocusableButton
                focusable={true}
                focusKey="PLAYER_GO_LIVE"
                className="player-live-badge go-live"
                onClick={(event) => {
                  stop(event);
                  if (seekCommitTimerRef.current) {
                    clearTimeout(seekCommitTimerRef.current);
                    seekCommitTimerRef.current = null;
                    onScrubbingChange?.(false);
                  }
                  pendingSeekRef.current = null;
                  setPendingSeekTime(null);
                  onSeek(timeline.liveEdge);
                }}
                title="Jump to live edge"
                aria-label="Go live"
              >
                <span className="player-live-dot" aria-hidden="true" />
                <span>Go Live</span>
              </FocusableButton>
            ) : (
              <div className="player-live-badge" aria-label="Live stream">
                <span className="player-live-dot" aria-hidden="true" />
                <span>LIVE</span>
              </div>
            ))}
        </div>

        {/* Center playback controls */}
        <div
          className="player-center-controls"
          onClick={stop}
          onDoubleClick={stop}
        >
          {showSeekButtons ? (
            <FocusableButton
              className="center-btn"
              focusable={true}
              focusKey="PLAYER_REWIND"
              onClick={() =>
                handleRelativeSeek(-10)
              }
              title="Rewind 10 seconds"
              aria-label="Rewind 10 seconds"
            >
              <MdReplay10 size={28} />
            </FocusableButton>
          ) : (
            <div style={{ width: 44 }} />
          )}

          {!isBuffering ? (
            <FocusableButton
              className="center-btn play-pause"
              focusable={true}
              focusKey="PLAYER_PLAY_PAUSE"
              onClick={onTogglePause}
              aria-label={isPaused ? "Play" : "Pause"}
            >
              {isPaused ? <Play size={32} fill="#fff" /> : <Pause size={32} />}
            </FocusableButton>
          ) : (
            <div className="center-btn play-pause" style={{ cursor: "default" }}>
              <div
                className="loading-spinner"
                style={{ width: 28, height: 28, borderWidth: 2 }}
              />
            </div>
          )}

          {showSeekButtons ? (
            <FocusableButton
              className="center-btn"
              focusable={true}
              focusKey="PLAYER_FORWARD"
              onClick={() =>
                handleRelativeSeek(10)
              }
              title="Forward 10 seconds"
              aria-label="Forward 10 seconds"
            >
              <MdForward10 size={28} />
            </FocusableButton>
          ) : (
            <div style={{ width: 44 }} />
          )}
        </div>

        {/* Bottom bar */}
        <div className="player-bottom-bar">
          <TimelineScrubber
            focusable={visible && tvMode && canSeekTimeline}
            isLive={isLiveStream}
            canSeek={canSeekTimeline}
            leftTimeLabel={
              isLiveStream ? liveTimeLabel(renderedTime, timeline) : undefined
            }
            rightTimeLabel={isLiveStream ? "LIVE" : undefined}
            duration={effectiveDuration}
            renderedTime={renderedTime}
            progressPercent={progressPercent}
            cachePercent={cachePercent}
            formatTime={formatTime}
            onSeekRelative={handleRelativeSeek}
            onScrubbingChange={onScrubbingChange}
            chapters={chapters}
            skips={skips}
            timelinePreview={timelinePreview}
            setTimelinePreview={setTimelinePreview}
            updateTimelinePreview={updateTimelinePreview}
            draggingTimelineRef={draggingTimelineRef}
            trackRef={trackRef}
            handleTrackPointerDown={handleTrackPointerDown}
          />

          <div
            className={[
              "player-actions-row",
              `align-${controlStyle.alignment}`,
              controlStyle.splitBottomBar ? "is-split" : "is-unified",
              `left-labels-${controlStyle.labels}`,
              `right-labels-${controlStyle.splitBottomBar ? controlStyle.rightLabels : controlStyle.labels}`,
            ].join(" ")}
          >
            <div
              className="player-actions-left"
              onClick={stop}
              onDoubleClick={stop}
            >
              {chapters.length > 0 && (
                <div className="inline-menu-container">
                  <FocusableButton
                    focusable={true}
                    focusKey="PLAYER_CHAPTERS"
                    className={`action-btn text-btn chapter-action ${openMenu === "chapters" ? "active" : ""}`}
                    onClick={(event) => toggleMenu(event, "chapters")}
                    title={activeChapter?.title || `${chapters.length} chapters`}
                  >
                    <ChaptersIcon size={20} />
                    <span className="chapter-action-label">
                      {activeChapter?.title || "Chapters"}
                    </span>
                  </FocusableButton>
                  {openMenu === "chapters" && (
                    <ChaptersMenu
                      chapters={chapters}
                      activeChapterIndex={activeChapterIndex}
                      formatTime={formatTime}
                      onSeek={onSeek}
                      onClose={() => setOpenMenu(null)}
                    />
                  )}
                </div>
              )}

              <div className="inline-menu-container">
                <FocusableButton
                  focusable={true}
                  focusKey="PLAYER_AUDIO"
                  className={`action-btn text-btn ${openMenu === "audio" ? "active" : ""}`}
                  onClick={(e) => toggleMenu(e, "audio")}
                  title="Audio"
                  aria-label="Audio"
                >
                  <LuAudioLines size={20} />
                  <span>
                    {(() => {
                      const sel = audioTracks.find((t) => t.selected);
                      if (sel?.lang && sel.lang !== "und") return sel.lang.toUpperCase().slice(0, 2);
                      if (sel?.title && !sel.title.toLowerCase().includes("default")) {
                        return sel.title.slice(0, 3).toUpperCase();
                      }
                      return "AUD";
                    })()}
                  </span>
                </FocusableButton>
                {openMenu === "audio" && (
                  <AudioTrackMenu
                    audioTracks={audioTracks}
                    audioDelay={audioDelay}
                    onAudioDelayChange={onAudioDelayChange}
                    onSelectAudioTrack={onSelectAudioTrack}
                    onClose={() => setOpenMenu(null)}
                  />
                )}
              </div>

              <div className="inline-menu-container">
                {(() => {
                  const isSubtitleLoading =
                    pendingSubtitleTrackId !== undefined &&
                    pendingSubtitleTrackId !== null;
                  const activeSub =
                    (typeof pendingSubtitleTrackId === "number"
                      ? subtitleTracks.find((t) => t.id === pendingSubtitleTrackId)
                      : undefined) ?? subtitleTracks.find((t) => t.selected);
                  const subtitleLabel =
                    pendingSubtitleTrackId === "no"
                      ? ""
                      : pendingSubtitleTrackId === "external"
                        ? "..."
                        : !activeSub
                          ? ""
                          : activeSub.lang && activeSub.lang !== "und"
                            ? activeSub.lang.toUpperCase().slice(0, 2)
                            : activeSub.title
                              ? activeSub.title.slice(0, 3).toUpperCase()
                              : "SUB";
                  return (
                    <FocusableButton
                      focusable={true}
                      focusKey="PLAYER_SUBTITLES"
                      className={`action-btn text-btn ${openMenu === "subtitle" ? "active" : ""} ${isSubtitleLoading ? "is-loading" : ""}`}
                      onClick={(e) => toggleMenu(e, "subtitle")}
                      title={isSubtitleLoading ? "Loading subtitles..." : "Subtitles"}
                      aria-label="Subtitles"
                      aria-busy={isSubtitleLoading || undefined}
                    >
                      {isSubtitleLoading ? (
                        <span
                          className="loading-spinner player-action-spinner"
                          aria-hidden="true"
                        />
                      ) : (
                        <Subtitles size={20} />
                      )}
                      <span>{subtitleLabel}</span>
                    </FocusableButton>
                  );
                })()}
                {openMenu === "subtitle" && (
                  <SubtitleTrackMenu
                    subtitleTracks={subtitleTracks}
                    pendingSubtitleTrackId={pendingSubtitleTrackId}
                    subtitleDelay={subtitleDelay}
                    onSubtitleDelayChange={onSubtitleDelayChange}
                    onSelectSubtitleTrack={onSelectSubtitleTrack}
                    onShowOnlineSearch={() => setShowOnlineSearch(true)}
                    onLoadLocalSubtitle={handleLoadLocalSubtitle}
                    onClose={() => setOpenMenu(null)}
                  />
                )}
              </div>

              {!isLiveStream && (
                <div className="inline-menu-container">
                  <FocusableButton
                    focusable={true}
                    focusKey="PLAYER_SPEED"
                    className={`action-btn text-btn ${openMenu === "speed" ? "active" : ""}`}
                    onClick={(e) => toggleMenu(e, "speed")}
                    title="Playback speed"
                    aria-label="Playback speed"
                  >
                    <Gauge size={20} />
                    <span>{playbackRate.toFixed(1)}x</span>
                  </FocusableButton>
                  {openMenu === "speed" && (
                    <SpeedSelectMenu
                      playbackRate={playbackRate}
                      onPlaybackRateChange={onPlaybackRateChange}
                      onClose={() => setOpenMenu(null)}
                    />
                  )}
                </div>
              )}
            </div>

            <div
              className="player-actions-right"
              onClick={stop}
              onDoubleClick={stop}
            >
              {onPlayNative && (
                <FocusableButton
                  focusable={true}
                  focusKey="PLAYER_NATIVE"
                  className="action-btn text-btn"
                  onClick={onPlayNative}
                >
                  <Tv size={20} />
                  <span>Native</span>
                </FocusableButton>
              )}
              {showNextEpisode && nextEpisodeTitle && (
                <FocusableButton
                  focusable={true}
                  focusKey="PLAYER_NEXT_EP"
                  className="next-episode-pill"
                  onClick={onNextEpisode}
                >
                  <span>Next: {nextEpisodeTitle}</span>
                  <NextIcon size={16} />
                </FocusableButton>
              )}

              {isTauriRuntime() && <FocusableButton
                focusable={true}
                focusKey="PLAYER_PIP"
                className={`action-btn text-btn ${isPip ? "active" : ""}`}
                onClick={onTogglePip}
                title="Picture-in-Picture"
                aria-label="Picture-in-Picture"
              >
                <PictureInPicture size={20} />
                <span>PIP</span>
              </FocusableButton>}

              <div className="inline-menu-container">
                <FocusableButton
                  focusable={true}
                  focusKey="PLAYER_SERVER"
                  className={`action-btn text-btn ${openMenu === "server" ? "active" : ""}`}
                  onClick={(e) => toggleMenu(e, "server")}
                  title={selectedStream?.server || selectedStream?.quality || "Server"}
                >
                  <ServerIcon size={20} />
                  <span className="action-btn-label">
                    {selectedStream?.server ||
                      selectedStream?.quality ||
                      "Server"}
                  </span>
                </FocusableButton>
                {openMenu === "server" && (
                  <ServerSelectMenu
                    streamData={streamData}
                    selectedStream={selectedStream}
                    onSelectStream={onSelectStream}
                    onClose={() => setOpenMenu(null)}
                  />
                )}
              </div>

              <div className="inline-menu-container">
                <FocusableButton
                  focusable={true}
                  focusKey="PLAYER_QUALITY"
                  className={`action-btn text-btn ${openMenu === "quality" ? "active" : ""}`}
                  onClick={(e) => toggleMenu(e, "quality")}
                  title="Video quality"
                  aria-label="Video quality"
                >
                  {(() => {
                    const sel = videoTracks.find((t) => t.selected);
                    const h = sel
                      ? sel.demuxH || (sel.selected ? videoHeight : 0)
                      : 0;
                    const fallback = sel
                      ? selectedStream?.quality
                        ? selectedStream.quality
                        : sel.title || sel.codec?.split(" ")[0] || "Auto"
                      : "Auto";
                    const info = getQualityInfo(h, fallback);
                    const QualityIcon = !sel ? MdVideoSettings : info.Icon;
                    return (
                      <>
                        <QualityIcon size={20} />
                        <span>{info.text}</span>
                      </>
                    );
                  })()}
                </FocusableButton>
                {openMenu === "quality" && (
                  <QualitySelectMenu
                    videoTracks={videoTracks}
                    videoHeight={videoHeight}
                    selectedStream={selectedStream}
                    getQualityInfo={getQualityInfo}
                    onSelectVideoTrack={onSelectVideoTrack}
                    onClose={() => setOpenMenu(null)}
                  />
                )}
              </div>

              <FocusableButton
                focusable={true}
                focusKey="PLAYER_CROP"
                className={`action-btn text-btn ${isCropped ? "active" : ""}`}
                onClick={onToggleCrop}
                title="Aspect ratio"
                aria-label="Aspect ratio"
              >
                <RectangleHorizontal size={20} />
                <span className="crop-action-label">
                  {isCropped ? "Crop" : "Fit"}
                </span>
              </FocusableButton>

              <FocusableButton
                focusable={true}
                focusKey="PLAYER_FULLSCREEN"
                className="action-btn text-btn"
                onClick={onToggleFullscreen}
                title="Toggle fullscreen"
                aria-label="Toggle fullscreen"
              >
                {isFullscreen ? <Minimize size={20} /> : <Maximize size={20} />}
              </FocusableButton>

              <div className="inline-menu-container">
                <FocusableButton
                  focusable={true}
                  focusKey="PLAYER_MORE"
                  className={`action-btn text-btn ${openMenu === "more" ? "active" : ""}`}
                  onClick={(event) => toggleMenu(event, "more")}
                  title="More actions"
                  aria-label="More player actions"
                >
                  <MoreVertical size={21} />
                </FocusableButton>
                {openMenu === "more" && (
                  <MoreOptionsMenu
                    zoomLevel={zoomLevel}
                    onZoomIn={onZoomIn}
                    onZoomOut={onZoomOut}
                    onResetZoom={onResetZoom}
                    onSetZoom={onSetZoom}
                    ambientEnabled={ambientEnabled}
                    onToggleAmbient={onToggleAmbient}
                    onToggleShortcuts={onToggleShortcuts}
                    onOpenVlc={onOpenVlc}
                    onCopyLink={onCopyLink}
                    onClose={() => setOpenMenu(null)}
                  />
                )}
              </div>
            </div>
          </div>

          {activeSkip && (
            <FocusableButton
              focusable={true}
              focusKey="PLAYER_SKIP_INTRO"
              className="player-skip-btn"
              onClick={(e) => {
                stop(e);
                onSeek(activeSkip.to);
              }}
              title={`Skip to ${formatTime(activeSkip.to)}`}
            >
              <span>
                {activeSkip.title
                  ? activeSkip.title.toLowerCase().startsWith("skip")
                    ? activeSkip.title
                    : `Skip ${activeSkip.title}`
                  : "Skip Intro"}
              </span>
              <ChevronsRight size={18} />
            </FocusableButton>
          )}
        </div>

        {showShortcuts && (
          <ShortcutsDialogFocusProvider>
            <div
              className="player-shortcuts-overlay"
              onClick={onToggleShortcuts}
              onDoubleClick={stop}
            >
              <section
                ref={shortcutsRef as any}
                className="player-shortcuts-dialog"
                role="dialog"
                aria-modal="true"
                aria-label="Keyboard shortcuts"
                onClick={stop}
              >
              <header>
                <div>
                  <span>Player controls</span>
                  <h2>Keyboard & Remote shortcuts</h2>
                </div>
                <FocusableButton
                  focusable={true}
                  focusKey="SHORTCUTS_CLOSE"
                  className="player-shortcuts-close"
                  onClick={onToggleShortcuts}
                  aria-label="Close keyboard shortcuts"
                >
                  <X size={22} />
                </FocusableButton>
              </header>
              <div className="player-shortcuts-grid">
                {[
                  ["D-Pad / Arrows", "Navigate controls and scrub timeline"],
                  ["OK / Enter / A Button", "Select focused control or play/pause"],
                  ["Back / B Button / Esc", "Close menus / Hide controls / Exit"],
                  ["Space / K (or X Button)", "Play or pause"],
                  ["← / → (or J / L)", "Rewind 10s / Fast Forward 10s"],
                  ["↑ / ↓", "Change volume (+/- 5%)"],
                  ["Y Button", "Toggle episode drawer"],
                  ["LB / RB (or LT / RT)", "Rewind 10s / Fast Forward 10s"],
                  ["A", "Next audio track"],
                  ["Z / X (or [ / ])", "Adjust audio sync (+/- 50ms)"],
                  ["C / T", "Next subtitle track / toggle"],
                  ["G / H", "Adjust subtitle sync (+/- 50ms)"],
                  ["Shift + , / .", "Decrease or increase speed"],
                  ["+ / -", "Zoom in or out"],
                  ["0", "Reset zoom (100%)"],
                  ["S", "Skip intro / interval (Ctrl+S for chapter)"],
                  ["M", "Mute or unmute"],
                  ["F", "Toggle fullscreen"],
                  ["I", "Toggle picture-in-picture"],
                  ["N / P", "Next / Previous episode"],
                  ["?", "Show or hide shortcuts"],
                ].filter(([shortcut]) => shortcut !== "I" || isTauriRuntime()).map(([shortcut, action]) => (
                  <div className="player-shortcut-row" key={shortcut}>
                    <kbd>{shortcut}</kbd>
                    <span>{action}</span>
                  </div>
                ))}
              </div>
              </section>
            </div>
          </ShortcutsDialogFocusProvider>
        )}

        {showOnlineSearch && (
          <SearchSubtitlesModal
            initialSearchQuery={primaryTitle}
            onClose={() => setShowOnlineSearch(false)}
            onSelectSubtitle={(url, title) => {
              onAddSubtitleFile?.(url, title);
              setOpenMenu(null);
            }}
          />
        )}
      </div>
    </FocusContext.Provider>
  </ControlsFocusProvider>
  );
};
