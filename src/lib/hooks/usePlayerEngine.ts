import { useEffect, useRef, useState, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import {isTauriRuntime} from "../../platform/host";
import type {LibmediaPlayerAdapter} from "../player/LibmediaPlayerAdapter";
import type {PlayerEngine} from "../player/PlayerEngine";
import { HtmlVideoEngine } from "../player/HtmlVideoEngine";
import {getLibmediaRuntimeError} from '../player/libmediaRuntime';
import {isTorrentUrl} from '../services/torrentStreamService';
import type { PlayerEngineOptions, PlayerEngineState } from "../player/PlayerEngine";
import { mergeExternalSubtitles } from "../player/PlayerEngine";

export interface UsePlayerEngineOptions {
  onEof?: () => void;
  onFileLoaded?: () => void;
  onError?: (error: string) => void;
}

type VideoRefType =
  | React.RefObject<HTMLVideoElement | null>
  | React.MutableRefObject<HTMLVideoElement | null>
  | ((node: HTMLVideoElement | null) => void)
  | HTMLVideoElement
  | null;

export function usePlayerEngine(
  videoRef?: VideoRefType,
  opts?: UsePlayerEngineOptions,
  requestedEngineKind: "builtin" | "libmedia" | "drm" = "builtin",
) {
  const engineKind = requestedEngineKind === "drm"
    ? "builtin"
    : import.meta.env.VITE_TV_HOST ? "libmedia" : requestedEngineKind;
  const runtimeError = engineKind === 'libmedia' ? getLibmediaRuntimeError() : null;
  const libmediaAdapterRef=useRef<typeof LibmediaPlayerAdapter|null>(null);
  const [libmediaReady,setLibmediaReady]=useState(false);
  useEffect(()=>{
    if(engineKind!=="libmedia")return;
    if(runtimeError){
      setInitError(runtimeError);
      setEngineState(previous=>({...previous,error:runtimeError,isBuffering:false,isPaused:true}));
      return;
    }
    let active=true;
    void import('../player/LibmediaPlayerAdapter').then(module=>{
      if(active){libmediaAdapterRef.current=module.LibmediaPlayerAdapter;setLibmediaReady(true);}
    }).catch(error=>{if(active)setInitError(error?.message||'Libmedia is unavailable on this device');});
    return ()=>{active=false;};
  },[engineKind,runtimeError]);
  const [engineState, setEngineState] = useState<PlayerEngineState>({
    isInitialized: engineKind !== "libmedia",
    isPaused: true,
    currentTime: 0,
    duration: 0,
    volume: 100,
    speed: 1.0,
    isBuffering: false,
    cacheDuration: 0,
    tracks: [],
    audioTracks: [],
    subtitleTracks: [],
    videoTracks: [],
    chapters: [],
    videoHeight: 0,
    error: null,
    audioDelay: 0,
    subtitleDelay: 0,
    isEnded: false,
    supportsAudioDelay: engineKind !== "libmedia",
  });

  const [initError, setInitError] = useState<string | null>(null);
  // Ignore completions from an earlier server after failover.
  const loadGeneration = useRef(0);
  const lastReportedErrorRef = useRef<string | null>(null);
  const eofFiredRef = useRef(false);
  const pendingVolumeRef = useRef<number | null>(null);
  const pendingPropertiesRef = useRef<Record<string, unknown>>({});
  const pendingExternalSubsRef = useRef<{ url?: string; uri?: string; language?: string; title?: string }[] | null>(null);
  const pendingAudioDelayRef = useRef<number | null>(null);
  const pendingSubtitleDelayRef = useRef<number | null>(null);

  const [videoNode, setVideoNode] = useState<HTMLVideoElement | null>(null);
  const engineRef = useRef<PlayerEngine | null>(null);
  const engineVideoRef = useRef<HTMLVideoElement | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const currentSpeedRef = useRef<number>(1.0);

  const pendingLoadRef = useRef<{
    source: string;
    headers?: Record<string, string>;
    subtitles?: { url?: string; uri?: string; language?: string; title?: string }[];
    streamType?: string;
    drm?: PlayerEngineOptions["drm"];
    localBaseDir?: string;
    speed?: number;
    torrentEpisode?: PlayerEngineOptions["torrentEpisode"];
  } | null>(null);

  const protectedStreamRef = useRef(false);
  const thumbnailSourceRef = useRef<{
    source: string;
    headers?: Record<string, string>;
  } | null>(null);

  const pendingSeekTargetRef = useRef<number | null>(null);
  const seekDebounceTimerRef = useRef<any>(null);

  const resolveVideoElement = useCallback((): HTMLVideoElement | null => {
    if (videoRef && typeof videoRef === "object" && "current" in videoRef) {
      return videoRef.current;
    }
    if (videoRef instanceof HTMLVideoElement) {
      return videoRef;
    }
    return videoNode;
  }, [videoNode, videoRef]);

  const bindVideo = useCallback(
    (node: HTMLVideoElement | null) => {
      if (typeof videoRef === "function") {
        videoRef(node);
      } else if (videoRef && typeof videoRef === "object" && "current" in videoRef) {
        (videoRef as React.MutableRefObject<HTMLVideoElement | null>).current = node;
      }
      setVideoNode(node);
    },
    [videoRef],
  );

  const setupEngine = useCallback((el: HTMLVideoElement): PlayerEngine | null => {
    const libmediaAdapter=libmediaAdapterRef.current;
    if(engineKind==='libmedia'&&!libmediaAdapter)return null;
    if (engineRef.current) {
      if (engineVideoRef.current === el) return engineRef.current;
      engineRef.current.destroy();
      engineRef.current = null;
    }

    try {
      const engine: PlayerEngine = engineKind === "libmedia" ? new libmediaAdapter!(el) : new HtmlVideoEngine(el);
      engineRef.current = engine;
      engineVideoRef.current = el;
      setInitError(null);
      if (currentSpeedRef.current !== 1.0) {
        engine.setSpeed(currentSpeedRef.current);
      }
      if (pendingVolumeRef.current !== null) {
        engine.setVolume(pendingVolumeRef.current);
        pendingVolumeRef.current = null;
      }
      for (const [prop, val] of Object.entries(pendingPropertiesRef.current)) {
        void engine.setProperty?.(prop, val);
      }
      pendingPropertiesRef.current = {};
      // engine.load replaces the external subtitle list with
      // options.subtitles, so queued subs go into a queued load instead.
      const queuedExternalSubs = pendingExternalSubsRef.current;
      pendingExternalSubsRef.current = null;
      if (queuedExternalSubs !== null && pendingLoadRef.current) {
        pendingLoadRef.current = {
          ...pendingLoadRef.current,
          subtitles: mergeExternalSubtitles(
            pendingLoadRef.current.subtitles,
            queuedExternalSubs,
          ),
        };
      } else if (queuedExternalSubs !== null) {
        engine.setExternalSubtitles?.(queuedExternalSubs);
      }
      if (pendingAudioDelayRef.current !== null) {
        void engine.setAudioDelay?.(pendingAudioDelayRef.current);
        pendingAudioDelayRef.current = null;
      }
      if (pendingSubtitleDelayRef.current !== null) {
        void engine.setSubtitleDelay?.(pendingSubtitleDelayRef.current);
        pendingSubtitleDelayRef.current = null;
      }

      engine.subscribe((next) => {
        if (engineRef.current !== engine) return;
        setEngineState(next);
        if (next.isEnded && !next.isLive) {
          if (!eofFiredRef.current) {
            eofFiredRef.current = true;
            optsRef.current?.onEof?.();
          }
        } else if (Number.isFinite(next.duration) && next.duration > 0 && next.currentTime < next.duration - 1) {
          eofFiredRef.current = false;
        }
        if (next.error && next.error !== lastReportedErrorRef.current) {
          lastReportedErrorRef.current = next.error;
          optsRef.current?.onError?.(next.error);
        } else if (!next.error) {
          lastReportedErrorRef.current = null;
        }
      });

      if (pendingLoadRef.current) {
        const pending = pendingLoadRef.current;
        const generation = ++loadGeneration.current;
        pendingLoadRef.current = null;
        thumbnailSourceRef.current = {
          source: pending.source,
          headers: pending.headers,
        };
        lastReportedErrorRef.current = null;
        eofFiredRef.current = false;
        console.log("[usePlayerEngine] Executing queued load for:", pending.source);
        engine
          .load(pending.source, {
            headers: pending.headers,
            streamType: pending.streamType,
            drm: pending.drm,
            subtitles: pending.subtitles,
            autoPlay: true,
            speed: pending.speed || currentSpeedRef.current,
            localBaseDir: pending.localBaseDir,
            torrentEpisode: pending.torrentEpisode,
          })
          .then(() => {
            if (generation !== loadGeneration.current || engineRef.current !== engine) return;
            optsRef.current?.onFileLoaded?.();
          })
          .catch((e) => {
            if (generation !== loadGeneration.current || engineRef.current !== engine) return;
            console.error("[usePlayerEngine] Failed to load queued stream:", e);
            const msg = e?.message || "Failed to load stream";
            if (msg !== lastReportedErrorRef.current) {
              lastReportedErrorRef.current = msg;
              optsRef.current?.onError?.(msg);
            }
          });
      }

      return engine;
    } catch (err: any) {
      console.error("[usePlayerEngine] Failed to initialize video engine:", err);
      const msg = err?.message || "Failed to initialize player";
      setInitError(msg);
      return null;
    }
  }, [engineKind]);

  useEffect(() => {
    const el = resolveVideoElement();
    if (!el) return;

    setupEngine(el);
  }, [resolveVideoElement, setupEngine,libmediaReady]);

  // Resolving a ref can rerun setup for the same element. Only dispose on
  // unmount or a change of engine/ref ownership, not that state update.
  useEffect(() => {
    return () => {
      if (seekDebounceTimerRef.current) {
        clearTimeout(seekDebounceTimerRef.current);
        seekDebounceTimerRef.current = null;
      }
      pendingSeekTargetRef.current = null;
      if (engineRef.current) {
        engineRef.current.destroy();
        engineRef.current = null;
        engineVideoRef.current = null;
      }
    };
  }, [setupEngine, videoRef]);

  useEffect(() => {
    // Android WebView has no Screen Wake Lock API; MainActivity exposes a native bridge.
    const screenBridge =
      typeof window === "undefined"
        ? null
        : ((window as unknown as {
            VegaScreen?: { setKeepScreenOn: (keepOn: boolean) => void };
          }).VegaScreen ?? null);
    const supportsWakeLock =
      typeof navigator !== "undefined" && "wakeLock" in navigator;
    if (!screenBridge && !supportsWakeLock) return;
    let wakeLock: any = null;
    let isReleased = false;

    const requestLock = async () => {
      if (engineState.isPaused || isReleased) return;
      try {
        screenBridge?.setKeepScreenOn(true);
      } catch {}
      try {
        if (supportsWakeLock && !wakeLock) {
          wakeLock = await (navigator as any).wakeLock.request("screen");
          wakeLock.addEventListener?.("release", () => {
            wakeLock = null;
          });
        }
      } catch {}
    };

    const releaseLock = async () => {
      try {
        screenBridge?.setKeepScreenOn(false);
      } catch {}
      try {
        if (wakeLock) {
          await wakeLock.release();
          wakeLock = null;
        }
      } catch {}
    };

    if (!engineState.isPaused) {
      requestLock();
    } else {
      releaseLock();
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible" && !engineState.isPaused) {
        requestLock();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      isReleased = true;
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      releaseLock();
    };
  }, [engineState.isPaused]);

  const loadFile = useCallback(
    async (
      source: string,
      headers?: Record<string, string>,
      subtitles?: { url?: string; uri?: string; language?: string; title?: string }[],
      streamType?: string,
      localBaseDir?: string,
      drm?: PlayerEngineOptions["drm"],
      torrentEpisode?: PlayerEngineOptions["torrentEpisode"],
    ) => {
      if (runtimeError) return;
      if (seekDebounceTimerRef.current) {
        clearTimeout(seekDebounceTimerRef.current);
        seekDebounceTimerRef.current = null;
      }
      pendingSeekTargetRef.current = null;
      // Subs queued for an earlier source must not be merged into this one.
      pendingExternalSubsRef.current = null;
      eofFiredRef.current = false;
      protectedStreamRef.current = Boolean(drm);
      thumbnailSourceRef.current = { source, headers };
      let engine = engineRef.current;
      if (!engine) {
        const el = resolveVideoElement();
        if (el) {
          engine = setupEngine(el);
        }
      }

      if (!engine) {
        console.log("[usePlayerEngine] Video element not yet mounted, queueing stream:", source);
        pendingLoadRef.current = {
          source,
          headers,
          subtitles,
          streamType,
          drm,
          localBaseDir,
          speed: currentSpeedRef.current,
          torrentEpisode,
        };
        return;
      }

      const generation = ++loadGeneration.current;
      lastReportedErrorRef.current = null;
      try {
        await engine.load(source, {
          headers,
          streamType,
          drm,
          subtitles,
          autoPlay: true,
          speed: currentSpeedRef.current,
          localBaseDir,
          torrentEpisode,
        });
        if (generation !== loadGeneration.current || engineRef.current !== engine) return;
        optsRef.current?.onFileLoaded?.();
      } catch (e: any) {
        if (generation !== loadGeneration.current || engineRef.current !== engine) return;
        console.error("[usePlayerEngine] Failed to load stream:", e);
        const msg = e?.message || "Failed to load stream";
        if (msg !== lastReportedErrorRef.current) {
          lastReportedErrorRef.current = msg;
          optsRef.current?.onError?.(msg);
        }
      }
    },
    [resolveVideoElement, setupEngine, runtimeError],
  );

  const togglePause = useCallback(async () => {
    if (!engineRef.current) return;
    const currentState = engineRef.current.state;
    if (currentState.isPaused) {
      await engineRef.current.play();
    } else {
      engineRef.current.pause();
    }
  }, []);

  const seek = useCallback(
    async (time: number, mode?: "absolute" | "relative") => {
      if (!engineRef.current) return;
      const currentState = engineRef.current.state;
      const duration = currentState.duration || 0;

      let target: number;
      if (mode === "relative") {
        const base =
          pendingSeekTargetRef.current !== null
            ? pendingSeekTargetRef.current
            : currentState.currentTime;
        target = Math.max(
          0,
          duration > 0 ? Math.min(base + time, duration) : Math.max(0, base + time),
        );
        pendingSeekTargetRef.current = target;
      } else {
        target = Math.max(0, duration > 0 ? Math.min(time, duration) : time);
        pendingSeekTargetRef.current = target;
      }

      setEngineState((prev) => ({ ...prev, currentTime: target }));

      if (seekDebounceTimerRef.current) {
        clearTimeout(seekDebounceTimerRef.current);
      }

      seekDebounceTimerRef.current = setTimeout(async () => {
        seekDebounceTimerRef.current = null;
        const finalTarget = pendingSeekTargetRef.current;
        pendingSeekTargetRef.current = null;
        if (finalTarget !== null && engineRef.current) {
          await engineRef.current.seek(finalTarget);
        }
      }, 40);
    },
    [],
  );

  const setVolumeLevel = useCallback(async (volume: number) => {
    if (!engineRef.current) {
      pendingVolumeRef.current = volume;
      return;
    }
    engineRef.current.setVolume(volume);
  }, []);

  const setPlaybackSpeed = useCallback(async (speed: number) => {
    currentSpeedRef.current = speed;
    setEngineState((prev) => ({ ...prev, speed }));
    if (!engineRef.current) return;
    engineRef.current.setSpeed(speed);
  }, []);

  const selectTrack = useCallback(
    async (type: "aid" | "sid" | "vid", id: number | "no" | "auto") => {
      if (!engineRef.current) return;
      await engineRef.current.selectTrack(type, id);
    },
    [],
  );

  const addSubtitleFile = useCallback(async (path: string, title?: string) => {
    if (!engineRef.current) return;
    await engineRef.current.addSubtitleFile?.(path, title);
  }, []);

  const setExternalSubtitles = useCallback(
    (subs: { url?: string; uri?: string; language?: string; title?: string }[]) => {
      if (!engineRef.current) {
        pendingExternalSubsRef.current = subs;
        return;
      }
      engineRef.current.setExternalSubtitles?.(subs);
    },
    [],
  );

  const setAudioDelay = useCallback(async (delayMs: number) => {
    if (!engineRef.current) {
      pendingAudioDelayRef.current = delayMs;
      return;
    }
    await engineRef.current.setAudioDelay?.(delayMs);
  }, []);

  const setSubtitleDelay = useCallback(async (delayMs: number) => {
    if (!engineRef.current) {
      pendingSubtitleDelayRef.current = delayMs;
      return;
    }
    await engineRef.current.setSubtitleDelay?.(delayMs);
  }, []);

  const requestThumbnail = useCallback(
    async (time: number, sourceUrl?: string, headers?: Record<string, string>) => {
      if (!isTauriRuntime() || protectedStreamRef.current) return null;
      const candidate = thumbnailSourceRef.current?.source;
      const resolvedEngineSource = engineRef.current?.source;
      const activeSource =
        sourceUrl ||
        (candidate && !isTorrentUrl(candidate) ? candidate : resolvedEngineSource) ||
        candidate;
      const activeHeaders =
        headers ||
        thumbnailSourceRef.current?.headers ||
        engineRef.current?.headers;

      if (!activeSource || isTorrentUrl(activeSource) || !Number.isFinite(time)) return null;
      try {
        const result = await invoke<string>("generate_video_thumbnail", {
          source: activeSource,
          timestamp: Math.max(0, time),
          headers: activeHeaders || null,
        });
        return result;
      } catch (e) {
        console.debug("Thumbnail preview unavailable:", e);
        return null;
      }
    },
    [],
  );

  const updateSubtitleSettings = useCallback(async () => {
    if (!engineRef.current) return;
    await engineRef.current.updateSubtitleSettings?.();
  }, []);

  return {
    isInitialized:
      (engineKind === "libmedia" ? libmediaReady : engineState.isInitialized) &&
      !initError &&
      !runtimeError,
    initializationError: runtimeError || initError,
    playbackError: engineState.error,
    error: engineState.error,
    isPaused: engineState.isPaused,
    currentTime: engineState.currentTime,
    duration: engineState.duration,
    isLive: engineState.isLive,
    isSeekable: engineState.isSeekable,
    liveEdge: engineState.liveEdge,
    volume: engineState.volume,
    speed: engineState.speed,
    isBuffering: engineState.isBuffering,
    cacheDuration: engineState.cacheDuration,
    tracks: engineState.tracks,
    chapters: engineState.chapters,
    videoHeight: engineState.videoHeight,
    videoAspect: 0,
    isAmbientShaderActive: () => false,
    syncAmbientSettings: async () => {},
    videoTracks: engineState.videoTracks,
    audioTracks: engineState.audioTracks,
    subtitleTracks: engineState.subtitleTracks,
    audioDelay: engineState.audioDelay || 0,
    subtitleDelay: engineState.subtitleDelay || 0,
    supportsAudioDelay: engineState.supportsAudioDelay ?? (engineKind !== "libmedia"),
    bindVideo,
    loadFile,
    requestThumbnail,
    togglePause,
    seek,
    setVolumeLevel,
    setPlaybackSpeed,
    selectTrack,
    addSubtitleFile,
    setExternalSubtitles,
    setAudioDelay,
    setSubtitleDelay,
    updateSubtitleSettings,
    initPlayer: async () => {
      if (runtimeError) return;
      setInitError(null);
      setEngineState((prev) => ({ ...prev, isInitialized: true }));
      const el = resolveVideoElement();
      if (el && !engineRef.current) {
        setupEngine(el);
      }
    },
    destroyPlayer: async () => {
      if (seekDebounceTimerRef.current) {
        clearTimeout(seekDebounceTimerRef.current);
        seekDebounceTimerRef.current = null;
      }
      pendingSeekTargetRef.current = null;
      pendingLoadRef.current = null;
      pendingVolumeRef.current = null;
      pendingPropertiesRef.current = {};
      pendingExternalSubsRef.current = null;
      pendingAudioDelayRef.current = null;
      pendingSubtitleDelayRef.current = null;
      eofFiredRef.current = false;
      thumbnailSourceRef.current = null;
      if (engineRef.current) {
        engineRef.current.destroy();
        engineRef.current = null;
      }
      engineVideoRef.current = null;
    },
    setProperty: async (prop: string, val: any) => {
      if (!engineRef.current) {
        pendingPropertiesRef.current[prop] = val;
        return;
      }
      await engineRef.current.setProperty?.(prop, val);
    },
  };
}
