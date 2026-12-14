import { useEffect, useRef, useState, useCallback } from "react";
import {
  init,
  destroy,
  command,
  setProperty,
  getProperty,
  observeProperties,
  listenEvents,
  type MpvObservableProperty,
} from "tauri-plugin-libmpv-api";
import { resolveResource } from "@tauri-apps/api/path";
import { settingsStorage } from "../storage/SettingsStorage";
import type { MpvChapter, MpvTrack, PlayerEngineOptions } from "../player/PlayerEngine";
import { buildMpvAmbientShaderOptions } from "../player/ambient";
import {
  acquireTorrentConsumer,
  deleteTorrentStream,
} from "../services/torrentStreamService";
import { episodeTargetFromMetadata, pickVideoFileIndex } from "../player/episodeFile";
import { getMpvSubtitleCodepage } from "../player/subtitleEncoding";

/*
 * mpv player engine (Windows only, Settings > Player). libmpv draws into the
 * main window under the transparent webview, so the player UI is ordinary
 * HTML on top. Returns the same shape as usePlayerEngine so PlayerPage can
 * use either.
 */

const OBSERVED_PROPERTIES = [
  ["pause", "flag"],
  ["time-pos", "double", "none"],
  ["duration", "double", "none"],
  ["volume", "double"],
  ["speed", "double"],
  ["eof-reached", "flag"],
  ["paused-for-cache", "flag"],
  ["demuxer-cache-duration", "double", "none"],
  ["track-list/count", "int64"],
  ["chapter-list/count", "int64", "none"],
  ["video-params/h", "double"],
  ["video-params/aspect", "double", "none"],
] as const satisfies MpvObservableProperty[];

// Global state to prevent StrictMode race conditions
let globalInitPromise: Promise<void> | null = null;
let globalDestroyTimer: ReturnType<typeof setTimeout> | null = null;
let activeInstances = 0;
let destroyPromise: Promise<void> | null = null;
let currentActiveTorrentInfoHash: string | null = null;
let currentActiveTorrentUrl: string | null = null;
let currentLoadFileAbortController: AbortController | null = null;

export interface UseMpvPlayerOptions {
  onEof?: () => void;
  onFileLoaded?: () => void;
  onError?: (error: string) => void;
}

type ExternalSubtitle = {
  url?: string;
  uri?: string;
  language?: string;
  title?: string;
};

export const useMpvPlayer = (opts?: UseMpvPlayerOptions) => {
  const [isInitialized, setIsInitialized] = useState(false);
  const [initializationError, setInitializationError] = useState<string | null>(
    null,
  );
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [isPaused, setIsPaused] = useState(true);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(100);
  const [speed, setSpeed] = useState(1.0);
  const [isBuffering, setIsBuffering] = useState(false);
  const [cacheDuration, setCacheDuration] = useState(0);
  const [tracks, setTracks] = useState<MpvTrack[]>([]);
  const [chapters, setChapters] = useState<MpvChapter[]>([]);
  const [videoHeight, setVideoHeight] = useState(0);
  const [videoAspect, setVideoAspect] = useState(0);

  const unlistenPropsRef = useRef<(() => void) | null>(null);
  const unlistenEventsRef = useRef<(() => void) | null>(null);
  const pendingSubsRef = useRef<ExternalSubtitle[]>([]);
  // Subtitle URLs already passed to sub-add for the current file.
  const addedSubUrlsRef = useRef<Set<string>>(new Set());
  const currentHeadersRef = useRef<Record<string, string> | undefined>(undefined);
  const fileLoadedRef = useRef(false);
  const optsRef = useRef(opts);
  const initCounterRef = useRef(0);
  const ambientActiveRef = useRef(false);
  const ambientShaderPathRef = useRef<string | null>(null);
  const ambientSyncSeqRef = useRef(0);
  const thumbnailSourceRef = useRef<{
    source: string;
    headers?: Record<string, string>;
  } | null>(null);
  optsRef.current = opts;

  // ... fetchTracks is unchanged ...
  const fetchTracks = useCallback(async () => {
    try {
      const count = (await getProperty("track-list/count", "int64")) as number;
      if (!count || count <= 0) return;

      const parsed: MpvTrack[] = [];
      for (let i = 0; i < count; i++) {
        try {
          const type = (await getProperty(
            `track-list/${i}/type`,
            "string",
          )) as string;
          const id = (await getProperty(
            `track-list/${i}/id`,
            "int64",
          )) as number;
          const title = (await getProperty(
            `track-list/${i}/title`,
            "string",
          ).catch(() => "")) as string;
          const lang = (await getProperty(
            `track-list/${i}/lang`,
            "string",
          ).catch(() => "")) as string;
          const codec = (await getProperty(
            `track-list/${i}/codec`,
            "string",
          ).catch(() => "")) as string;
          const selected = (await getProperty(
            `track-list/${i}/selected`,
            "flag",
          ).catch(() => false)) as boolean;
          const external = (await getProperty(
            `track-list/${i}/external`,
            "flag",
          ).catch(() => false)) as boolean;
          const demuxW = (await getProperty(
            `track-list/${i}/demux-w`,
            "int64",
          ).catch(() => undefined)) as number | undefined;
          const demuxH = (await getProperty(
            `track-list/${i}/demux-h`,
            "int64",
          ).catch(() => undefined)) as number | undefined;

          parsed.push({
            id,
            type: type as MpvTrack["type"],
            title: title || "",
            lang: lang || "",
            codec: codec || "",
            selected: selected || false,
            external: external || false,
            demuxW,
            demuxH,
          });
        } catch (err) {}
      }
      setTracks(parsed);
    } catch (err: any) {
      if (String(err).includes("instance not found")) return;
      console.error("Failed to fetch tracks:", err);
    }
  }, []);

  const fetchChapters = useCallback(async () => {
    try {
      const count = (await getProperty(
        "chapter-list/count",
        "int64",
      )) as number | null;
      if (!count || count <= 0) {
        setChapters([]);
        return;
      }

      const parsed: MpvChapter[] = [];
      for (let index = 0; index < count; index++) {
        const [title, time] = await Promise.all([
          getProperty(`chapter-list/${index}/title`, "string").catch(() => ""),
          getProperty(`chapter-list/${index}/time`, "double").catch(() => 0),
        ]);
        parsed.push({
          title: (title as string) || `Chapter ${index + 1}`,
          time: Number(time) || 0,
        });
      }
      setChapters(parsed.sort((left, right) => left.time - right.time));
    } catch (err: any) {
      if (String(err).includes("instance not found")) return;
      setChapters([]);
    }
  }, []);

  const buildMpvSubtitleUrl = useCallback(async (rawUrl: string): Promise<string> => {
    const cleanUrl = rawUrl.replace(/\\/g, "/");
    if (
      !/^https?:\/\//i.test(cleanUrl) ||
      /^https?:\/\/(?:127\.0\.0\.1|localhost)(?:[:/]|$)/i.test(cleanUrl)
    ) {
      return cleanUrl;
    }
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const port = await invoke<number | null>("get_stream_proxy_port");
      if (!port) return cleanUrl;
      const params = new URLSearchParams();
      params.set("url", cleanUrl);
      params.set("encoding", settingsStorage.getSubtitleEncoding());
      if (currentHeadersRef.current && Object.keys(currentHeadersRef.current).length > 0) {
        params.set("headers", JSON.stringify(currentHeadersRef.current));
      }
      return `http://127.0.0.1:${port}/subtitle?${params.toString()}`;
    } catch {
      return cleanUrl;
    }
  }, []);

  const addExternalSubs = useCallback(
    async (subs: ExternalSubtitle[]) => {
      let added = false;
      for (const sub of subs) {
        const subUrl = (sub.uri || sub.url)?.replace(/\\/g, "/");
        if (!subUrl || addedSubUrlsRef.current.has(subUrl)) continue;
        addedSubUrlsRef.current.add(subUrl);
        try {
          const resolvedUrl = await buildMpvSubtitleUrl(subUrl);
          await command("sub-add", [
            resolvedUrl,
            "auto",
            sub.title || sub.language || "External",
          ]);
          added = true;
        } catch (e) {
          console.error("Failed to add sub:", e);
        }
      }
      if (added) setTimeout(fetchTracks, 1000);
    },
    [fetchTracks, buildMpvSubtitleUrl],
  );

  const initPlayer = useCallback(async () => {
    setInitializationError(null);
    activeInstances++;
    initCounterRef.current++;
    const currentInit = initCounterRef.current;

    if (globalDestroyTimer) {
      clearTimeout(globalDestroyTimer);
      globalDestroyTimer = null;
    }

    if (destroyPromise) {
      await destroyPromise;
    }

    const hwAccel = settingsStorage.isHardwareAccelerationEnabled();
    const initialOptions: Record<string, string> = {
      "keep-open": "yes",
      "force-window": "no",
      "osd-level": "0",
      "volume-max": "200",
      "sub-auto": "fuzzy",
      "sub-font-size": (
        settingsStorage.getSubtitleFontSize() || 36
      ).toString(),
      "sub-border-size": "2",
      "sub-shadow-offset": "1",
      "sub-margin-y": (
        settingsStorage.getSubtitleBottomPadding() ?? 36
      ).toString(),
      "sub-codepage": getMpvSubtitleCodepage(
        settingsStorage.getSubtitleEncoding(),
      ),
      "sub-ass-override": "force",
      "demuxer-lavf-o": "fflags=+genpts",
    };

    if (hwAccel) {
      initialOptions["vo"] = "gpu-next";
      initialOptions["hwdec"] = "auto-safe";
    }

    if (!globalInitPromise) {
      globalInitPromise = (async () => {
        try {
          await init({
            initialOptions,
            observedProperties: OBSERVED_PROPERTIES,
          });
        } catch (err) {
          console.error("Failed to initialize mpv:", err);
          globalInitPromise = null;
          throw err;
        }
      })();
    }

    try {
      await globalInitPromise;
    } catch (err) {
      const originalError = err instanceof Error ? err.message : String(err);
      setInitializationError(
        `${originalError}\n\nThe mpv player could not start. Switch to the built-in player in Settings > Player, or reinstall Vega to restore the mpv libraries.`,
      );
      return;
    }

    if (currentInit !== initCounterRef.current) return;

    try {
      const unlisten = await observeProperties(
        OBSERVED_PROPERTIES,
        ({ name, data }) => {
          switch (name) {
            case "pause":
              setIsPaused(data as boolean);
              break;
            case "time-pos":
              if (data !== null) setCurrentTime(data as number);
              break;
            case "duration":
              if (data !== null) setDuration(data as number);
              break;
            case "demuxer-cache-duration":
              if (data !== null) setCacheDuration(data as number);
              break;
            case "volume":
              setVolume(data as number);
              break;
            case "speed":
              setSpeed(data as number);
              break;
            case "eof-reached":
              if (data === true) optsRef.current?.onEof?.();
              break;
            case "paused-for-cache":
              setIsBuffering(data as boolean);
              break;
            case "track-list/count":
              fetchTracks();
              break;
            case "chapter-list/count":
              fetchChapters();
              break;
            case "video-params/h":
              if (data !== null) setVideoHeight(data as number);
              break;
            case "video-params/aspect":
              setVideoAspect(
                typeof data === "number" && Number.isFinite(data) && data > 0
                  ? data
                  : 0,
              );
              break;
          }
        },
      );

      if (currentInit !== initCounterRef.current) {
        unlisten();
        return;
      }
      unlistenPropsRef.current = unlisten;

      const unlistenEvt = await listenEvents((event) => {
        if (event.event === "log-message") {
          const text = (event as any).text;
          const level = (event as any).level;
          if (
            level === "error" ||
            level === "warn" ||
            level === "info" ||
            (text && text.includes("http"))
          ) {
            // Errors and warnings always reach the exported log; the rest
            // only with detailed logging.
            const line = `[MPV LOG] [${level}] ${text?.trim()}`;
            if (level === "error") console.error(line);
            else if (level === "warn") console.warn(line);
            else console.log(line);
          }
        }
        if (event.event === "file-loaded") {
          console.log("mpv: file-loaded");
          // For bug reports: which decoder mpv picked for this file.
          setTimeout(() => {
            Promise.all([
              getProperty("video-codec", "string").catch(() => "?"),
              getProperty("hwdec-current", "string").catch(() => "no"),
              getProperty("video-params/pixelformat", "string").catch(() => "?"),
              getProperty("current-vo", "string").catch(() => "?"),
            ]).then(([codec, hwdec, pixfmt, vo]) =>
              console.info(
                `[mpv] Playing ${codec} (${pixfmt}), hwdec ${hwdec || "no"}, vo ${vo}`,
              ),
            );
          }, 2000);
          setIsBuffering(false);
          getProperty("pause", "flag")
            .then((p) => setIsPaused(p as boolean))
            .catch(() => {});
          void fetchChapters();

          if (optsRef.current?.onFileLoaded) {
            optsRef.current.onFileLoaded();
          }

          fileLoadedRef.current = true;
          if (pendingSubsRef.current.length > 0) {
            setTimeout(() => {
              const subs = pendingSubsRef.current;
              pendingSubsRef.current = [];
              void addExternalSubs(subs);
            }, 500);
          }
        }
        if (event.event === "seek") {
          setIsBuffering(true);
        }
        if (event.event === "playback-restart") {
          setIsBuffering(false);
          getProperty("pause", "flag")
            .then((p) => setIsPaused(p as boolean))
            .catch(() => {});
        }
        if (event.event === "end-file") {
          console.log("mpv: end-file", event);
          if ((event as any).reason === "error") {
            const errorText =
              (event as any).error || "mpv could not play this stream";
            setPlaybackError(errorText);
            optsRef.current?.onError?.(errorText);
          }
          setIsBuffering(false);
          setCurrentTime(0);
          setDuration(0);
          setChapters([]);
          setVideoAspect(0);
        }
      });

      if (currentInit !== initCounterRef.current) {
        unlistenEvt();
        return;
      }
      unlistenEventsRef.current = unlistenEvt;

      setIsInitialized(true);
      console.log("mpv: initialized");
    } catch (err) {
      console.error("Failed to attach listeners:", err);
    }
  }, [fetchChapters, fetchTracks, addExternalSubs]);

  const clearMpvAmbientShader = useCallback(async (restoreZoomLevel?: number) => {
    await command("change-list", ["glsl-shaders", "clr", ""]).catch(() => {});
    await setProperty("glsl-shader-opts", "").catch(() => {});
    await setProperty("keepaspect", "yes").catch(() => {});
    if (restoreZoomLevel !== undefined) {
      const mpvZoom =
        restoreZoomLevel === 100 ? 0.0 : Math.log2(restoreZoomLevel / 100);
      await setProperty("video-zoom", mpvZoom).catch(() => {});
    }
    ambientActiveRef.current = false;
  }, []);

  const syncAmbientSettings = useCallback(
    async (ambientOpts: {
      enabled: boolean;
      intensity: number;
      spread: number;
      isCropped: boolean;
      zoomLevel: number;
      isPip: boolean;
    }) => {
      const seq = ++ambientSyncSeqRef.current;
      const shouldActivate =
        isInitialized &&
        ambientOpts.enabled &&
        ambientOpts.intensity > 0 &&
        !ambientOpts.isCropped &&
        !ambientOpts.isPip &&
        videoAspect > 0;

      if (!shouldActivate) {
        if (ambientActiveRef.current) {
          await clearMpvAmbientShader(ambientOpts.zoomLevel);
        }
        return;
      }

      const shaderOpts = buildMpvAmbientShaderOptions({
        intensity: ambientOpts.intensity,
        spread: ambientOpts.spread,
        videoAspect,
        zoom: ambientOpts.zoomLevel / 100,
      });

      try {
        if (!ambientActiveRef.current) {
          const vo = await getProperty("current-vo", "string").catch(() => null);
          if (seq !== ambientSyncSeqRef.current) return;
          if (vo !== "gpu-next") return;

          if (!ambientShaderPathRef.current) {
            ambientShaderPathRef.current = await resolveResource(
              "resources/shaders/ambient.glsl",
            );
          }
          if (seq !== ambientSyncSeqRef.current || !ambientShaderPathRef.current) {
            return;
          }

          await command("change-list", [
            "glsl-shaders",
            "set",
            ambientShaderPathRef.current,
          ]);
          if (seq !== ambientSyncSeqRef.current) {
            await clearMpvAmbientShader(ambientOpts.zoomLevel);
            return;
          }
          await setProperty("glsl-shader-opts", shaderOpts);
          await setProperty("video-zoom", 0);
          if (seq !== ambientSyncSeqRef.current) {
            await clearMpvAmbientShader(ambientOpts.zoomLevel);
            return;
          }
          await setProperty("keepaspect", "no");
          ambientActiveRef.current = true;
        } else {
          await setProperty("glsl-shader-opts", shaderOpts);
        }
      } catch (err) {
        console.warn("[mpv] Ambient lighting shader unavailable:", err);
        await clearMpvAmbientShader(ambientOpts.zoomLevel);
      }
    },
    [clearMpvAmbientShader, isInitialized, videoAspect],
  );

  const destroyPlayer = useCallback(() => {
    initCounterRef.current++;
    ambientSyncSeqRef.current++;
    if (ambientActiveRef.current) {
      void clearMpvAmbientShader();
    }
    activeInstances--;
    if (currentLoadFileAbortController) {
      currentLoadFileAbortController.abort();
      currentLoadFileAbortController = null;
    }
    unlistenPropsRef.current?.();
    unlistenEventsRef.current?.();
    unlistenPropsRef.current = null;
    unlistenEventsRef.current = null;
    setIsInitialized(false);
    setVideoAspect(0);
    thumbnailSourceRef.current = null;

    if (activeInstances <= 0) {
      // Debounce destroy to handle StrictMode unmount/remount
      globalDestroyTimer = setTimeout(() => {
        destroyPromise = (async () => {
          try {
            await destroy();
            console.log("mpv: destroyed");
            if (currentActiveTorrentInfoHash) {
              await deleteTorrentStream(currentActiveTorrentInfoHash).catch(() => {});
              currentActiveTorrentInfoHash = null;
              currentActiveTorrentUrl = null;
            }
          } catch (err) {
            console.error("Failed to destroy mpv:", err);
          } finally {
            globalInitPromise = null;
            destroyPromise = null;
          }
        })();
      }, 500);
    } else {
      try {
        command("stop").catch(() => {});
      } catch {}
    }
  }, []);

  const loadFile = useCallback(
    async (
      url: string,
      headers?: Record<string, string>,
      subtitles?: any[],
      type?: string,
      localBaseDir?: string,
      _drm?: PlayerEngineOptions["drm"],
      torrentEpisode?: PlayerEngineOptions["torrentEpisode"],
    ) => {
      if (!isInitialized) return;

      if (
        currentActiveTorrentUrl !== url &&
        currentActiveTorrentInfoHash
      ) {
        deleteTorrentStream(currentActiveTorrentInfoHash).catch(() => {});
        currentActiveTorrentInfoHash = null;
        currentActiveTorrentUrl = null;
      }

      if (currentLoadFileAbortController) {
        currentLoadFileAbortController.abort();
      }
      const abortController = new AbortController();
      currentLoadFileAbortController = abortController;

      setIsBuffering(true);
      setTracks([]);
      setChapters([]);
      setVideoAspect(0);
      setAudioDelayState(0);
      setSubtitleDelayState(0);
      await setProperty("audio-delay", 0).catch(() => {});
      await setProperty("sub-delay", 0).catch(() => {});
      thumbnailSourceRef.current = null;
      pendingSubsRef.current = subtitles || [];
      addedSubUrlsRef.current = new Set();
      currentHeadersRef.current = headers;
      fileLoadedRef.current = false;
      setPlaybackError(null);
      try {
        let ua =
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
        let referer = "";
        let origin = "";

        if (headers && Object.keys(headers).length > 0) {
          const headerList: string[] = [];
          for (const [k, v] of Object.entries(headers)) {
            const lowerK = k.toLowerCase();
            if (lowerK === "user-agent") {
              ua = v;
            } else if (lowerK === "referer") {
              referer = v;
            } else if (lowerK === "origin") {
              origin = v;
            }

            let val = `${k}: ${v}`;
            if (val.includes(",")) {
              val = `"${val.replace(/"/g, '\\"')}"`;
            }
            headerList.push(val);
          }

          await setProperty("http-header-fields", headerList.join(",")).catch(
            (e) => console.error("Failed to set headers:", e),
          );
        } else {
          await setProperty("http-header-fields", "").catch(() => {});
        }

        let finalUrl = url;
        let isProxied = false;
        let isTorrent = false;

        console.log(
          "[MPV debug] type:",
          type,
          "url starts with magnet:",
          url.startsWith("magnet:"),
        );
        if (type === "torrent" || url.startsWith("magnet:")) {
          try {
            console.log("[MPV debug] entering torrent block");
            const { invoke } = await import("@tauri-apps/api/core");
            const apiPort = await invoke<number>("get_torrent_api_port");
            console.log("[MPV debug] get_torrent_api_port returned:", apiPort);
            if (apiPort) {
              console.log("[MPV torrent] api port:", apiPort);

              let infoHash = currentActiveTorrentInfoHash;
              let torrentFiles: any[] = [];
              if (currentActiveTorrentUrl !== url || !infoHash) {
                console.log("[MPV debug] sending POST /torrents for:", url);
                const addRes = await fetch(
                  `http://127.0.0.1:${apiPort}/torrents`,
                  {
                    method: "POST",
                    body: url,
                    signal: abortController.signal,
                  },
                );

                if (!addRes.ok) {
                  throw new Error(
                    `Failed to add torrent: ${addRes.status} ${await addRes.text()}`,
                  );
                }

                console.log("[MPV debug] POST /torrents resolved");
                const addData = await addRes.json();
                infoHash = addData.details.info_hash;
                torrentFiles = addData.details.files || [];
                currentActiveTorrentInfoHash = infoHash;
                currentActiveTorrentUrl = url;
                acquireTorrentConsumer(infoHash);
              }
              // Wait for torrent to leave "initializing" state
              const liveDeadline = Date.now() + 120000;
              while (Date.now() < liveDeadline) {
                if (abortController.signal.aborted) throw new Error("Aborted");
                try {
                  const statsRes = await fetch(
                    `http://127.0.0.1:${apiPort}/torrents/${infoHash}/stats/v1`,
                    { signal: abortController.signal },
                  );
                  if (statsRes.ok) {
                    const stats = await statsRes.json();
                    console.log("[MPV torrent] state:", stats.state);
                    if (stats.state === "live" || stats.state === "paused")
                      break;
                    if (stats.state === "error")
                      throw new Error(`Torrent error: ${stats.error}`);
                  }
                } catch (err: any) {
                  if (err.name === "AbortError" || err.message === "Aborted")
                    throw err;
                }
                await new Promise((r) => setTimeout(r, 500));
              }

              if (torrentFiles.length === 0) {
                const detailRes = await fetch(
                  `http://127.0.0.1:${apiPort}/torrents/${infoHash}`,
                  { signal: abortController.signal },
                ).catch(() => null);
                if (detailRes?.ok) {
                  const fullDetails = await detailRes.json().catch(() => null);
                  torrentFiles = fullDetails?.files || [];
                }
              }

              const torrentFileList = torrentFiles.map((f: any, idx: number) => ({
                index: typeof f.index === "number" ? f.index : idx,
                name: f.name || "",
                path: typeof f.path === "string" ? f.path : f.name,
                size: f.length || 0,
              }));
              const target = episodeTargetFromMetadata(
                torrentEpisode?.episodeLink,
                torrentEpisode?.episodeTitle,
                torrentEpisode?.seasonTitle,
              );
              const fileId = pickVideoFileIndex(torrentFileList, target);
              const rawName =
                torrentFiles.find(
                  (f: any, idx: number) =>
                    (typeof f.index === "number" ? f.index : idx) === fileId,
                )?.name ||
                torrentFiles[fileId]?.name ||
                "";
              const fileName = rawName.substring(
                Math.max(rawName.lastIndexOf("/"), rawName.lastIndexOf("\\")) +
                  1,
              );

              const nameSuffix = fileName
                ? `/${encodeURIComponent(fileName)}`
                : "";
              const streamUrl = `http://127.0.0.1:${apiPort}/torrents/${infoHash}/stream/${fileId}${nameSuffix}`;

              // Warm up the stream — fetch the first chunk so librqbit
              // prioritizes downloading the beginning of the file.
              const dataDeadline = Date.now() + 60000;
              while (Date.now() < dataDeadline) {
                if (abortController.signal.aborted) throw new Error("Aborted");
                try {
                  const probeRes = await fetch(streamUrl, {
                    signal: abortController.signal,
                    headers: { Range: "bytes=0-1048575" },
                  });
                  if (probeRes.ok || probeRes.status === 206) {
                    const buf = await probeRes.arrayBuffer();
                    console.log(
                      "[MPV torrent] stream warmed up, got",
                      buf.byteLength,
                      "bytes",
                    );
                    break;
                  }
                } catch (err: any) {
                  if (err.name === "AbortError" || err.message === "Aborted")
                    throw err;
                }
                await new Promise((r) => setTimeout(r, 1000));
              }

              finalUrl = streamUrl;
              console.log("[MPV torrent] Streaming file", fileId, finalUrl);
              isProxied = true;
              isTorrent = true;
            } else {
              console.log("[MPV debug] apiPort is falsy!");
            }
          } catch (e: any) {
            if (e.name === "AbortError" || e.message === "Aborted") {
              console.log("[MPV torrent] Stream fetch aborted");
              throw e; // rethrow to outer catch block
            }
            console.error("Failed torrent stream", e);
            throw e;
          }
        } else if (localBaseDir) {
          const { invoke } = await import("@tauri-apps/api/core");
          finalUrl = await invoke<string>("get_local_stream_url", {
            baseDir: localBaseDir,
            filePath: url,
          });
          isProxied = true;
        } else if (url.startsWith("http")) {
          try {
            const { invoke } = await import("@tauri-apps/api/core");
            const port = await invoke<number | null>("get_stream_proxy_port");
            const shouldProxy = url.includes(".m3u8") || type === "m3u8";
            const proxyPort = port;
            console.log("[MPV proxy] port:", proxyPort);
            if (shouldProxy && proxyPort) {
              let proxyUrl = `http://127.0.0.1:${proxyPort}/playlist.m3u8?url=${encodeURIComponent(url)}`;
              if (referer) {
                proxyUrl += `&referer=${encodeURIComponent(referer)}`;
              }
              if (ua) {
                proxyUrl += `&ua=${encodeURIComponent(ua)}`;
              }
              const effectiveOrigin = origin || (referer ? (() => { try { return new URL(referer).origin; } catch { return ""; } })() : "");
              if (effectiveOrigin) {
                proxyUrl += `&origin=${encodeURIComponent(effectiveOrigin)}`;
              }
              if (headers && Object.keys(headers).length > 0) {
                proxyUrl += `&headers=${encodeURIComponent(JSON.stringify(headers))}`;
              }
              proxyUrl += `&_t=${Date.now()}`;
              finalUrl = proxyUrl;
              isProxied = true;
            }
          } catch (e) {
            console.error("Failed to get proxy port:", e);
          }
        }

        if (isProxied) {
          await setProperty("http-header-fields", "").catch(() => {});
          await setProperty("referrer", "").catch(() => {});
          await setProperty(
            "user-agent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          ).catch(() => {});
        } else {
          await setProperty(
            "user-agent",
            ua ||
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          ).catch(console.error);
          if (referer) {
            await setProperty("referrer", referer).catch(console.error);
          } else {
            await setProperty("referrer", "").catch(console.error);
          }
        }
        console.log(
          "[MPV loadFile] finalUrl:",
          finalUrl,
          "proxied:",
          isProxied,
          "torrent:",
          isTorrent,
        );

        if (isTorrent) {
          await setProperty("cache", "yes").catch(() => {});
          await setProperty("cache-pause-wait", 5).catch(() => {});
          await setProperty("cache-secs", 120).catch(() => {});
          await setProperty("demuxer-max-bytes", "150MiB").catch(() => {});
          await setProperty("demuxer-readahead-secs", 60).catch(() => {});
          await setProperty(
            "stream-lavf-o",
            "reconnect=1,reconnect_streamed=1,reconnect_delay_max=5",
          ).catch(() => {});
        }

        const thumbnailHeaders: Record<string, string> | undefined = isProxied
          ? undefined
          : {
              ...(headers || {}),
              "User-Agent": ua,
              ...(referer ? { Referer: referer } : {}),
            };
        thumbnailSourceRef.current = {
          source: finalUrl,
          headers: thumbnailHeaders,
        };

        // Delay the blocking loadfile command by 400ms.
        // This is CRITICAL for Windows WebView2: if `loadfile` (which blocks the main thread for 2-3s on HTTP streams)
        // is called synchronously right after a UI state change that triggers CSS transitions (like the sidebar sliding out),
        // the GPU compositor and main thread can deadlock, freezing the entire app forever.
        // Giving a 400ms breather allows the React render and CSS transitions to finish before we block the thread.
        await new Promise((r) => setTimeout(r, 400));
        if (abortController.signal.aborted) return;

        await command("loadfile", [finalUrl, "replace"]);
      } catch (err: any) {
        if (err.name === "AbortError" || err.message === "Aborted") {
          console.log("[MPV loadFile] Aborted previous load");
          return;
        }
        if (String(err).includes("instance not found")) return;
        console.error("Failed to load file:", err);
        const message = err?.message || String(err) || "Failed to load file";
        setPlaybackError(message);
        setIsBuffering(false);
        optsRef.current?.onError?.(message);
      }
    },
    [isInitialized],
  );

  const requestThumbnail = useCallback(async (timestamp: number) => {
    const media = thumbnailSourceRef.current;
    if (!media || !Number.isFinite(timestamp)) return null;
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      return await invoke<string>("generate_video_thumbnail", {
        source: media.source,
        timestamp: Math.max(0, timestamp),
        headers: media.headers || null,
      });
    } catch (error) {
      console.debug("Thumbnail preview unavailable:", error);
      return null;
    }
  }, []);

  const togglePause = useCallback(async () => {
    if (!isInitialized) return;
    try {
      await command("cycle", ["pause"]);
    } catch (err: any) {
      if (String(err).includes("instance not found")) return;
      console.error("Failed to toggle pause:", err);
    }
  }, [isInitialized]);

  const seek = useCallback(
    async (timeSeconds: number, mode: "absolute" | "relative" = "absolute") => {
      if (!isInitialized) return;
      try {
        await command("seek", [timeSeconds, mode]);
      } catch (err: any) {
        if (String(err).includes("instance not found")) return;
        console.error("Failed to seek:", err);
      }
    },
    [isInitialized],
  );

  const setVolumeLevel = useCallback(
    async (level: number) => {
      if (!isInitialized) return;
      try {
        const vol = Math.max(0, Math.min(200, level));
        await setProperty("volume-max", 200).catch(() => {});
        await setProperty("volume", vol);
      } catch (err) {
        console.error("Failed to set volume:", err);
      }
    },
    [isInitialized],
  );

  const setPlaybackSpeed = useCallback(
    async (rate: number) => {
      if (!isInitialized) return;
      try {
        await setProperty("speed", rate);
      } catch (err) {
        console.error("Failed to set speed:", err);
      }
    },
    [isInitialized],
  );

  const selectTrack = useCallback(
    async (type: "aid" | "sid" | "vid", id: number | "no" | "auto") => {
      if (!isInitialized) return;
      try {
        if (id === "no" || id === "auto") {
          await setProperty(type, id);
        } else {
          await setProperty(type, id.toString());
        }
        setTimeout(fetchTracks, 200);
      } catch (err) {
        console.error(`Failed to set ${type}:`, err);
      }
    },
    [isInitialized, fetchTracks],
  );

  const addSubtitleFile = useCallback(
    async (url: string, title?: string) => {
      if (!isInitialized) return;
      try {
        const resolvedUrl = await buildMpvSubtitleUrl(url);
        await command("sub-add", [resolvedUrl, "auto", title || "External"]);
        setTimeout(fetchTracks, 1000);
      } catch (err) {
        console.error("Failed to add subtitle:", err);
      }
    },
    [isInitialized, fetchTracks, buildMpvSubtitleUrl],
  );

  // Subtitles that resolve after loadFile: add now if the file is loaded,
  // otherwise queue them for file-loaded.
  const setExternalSubtitles = useCallback(
    (subs: ExternalSubtitle[]) => {
      if (!isInitialized) return;
      if (fileLoadedRef.current) {
        void addExternalSubs(subs);
        return;
      }
      const queued = new Set(
        pendingSubsRef.current.map((sub) => sub.uri || sub.url),
      );
      for (const sub of subs) {
        if (!queued.has(sub.uri || sub.url)) pendingSubsRef.current.push(sub);
      }
    },
    [isInitialized, addExternalSubs],
  );

  const updateSubtitleSettings = useCallback(async () => {
    if (!isInitialized) return;
    try {
      const size = settingsStorage.getSubtitleFontSize() || 36;
      const margin = settingsStorage.getSubtitleBottomPadding() ?? 36;
      const outlineSize = settingsStorage.getSubtitleOutlineSize() ?? 2;
      const weight = settingsStorage.getSubtitleFontWeight() ?? 400;
      const textColor = settingsStorage.getSubtitleTextColor() || "#FFFFFF";
      const outlineColor = settingsStorage.getSubtitleOutlineColor() || "#000000";
      const shadowColor = settingsStorage.getSubtitleShadowColor() || "#000000";
      const shadowSize = settingsStorage.getSubtitleShadowSize() ?? 2;
      const shadowStyle = settingsStorage.getSubtitleShadowStyle() || "drop";
      const baseFontFamily =
        settingsStorage.getSubtitleFontFamily() || "sans-serif";
      const codepage = getMpvSubtitleCodepage(
        settingsStorage.getSubtitleEncoding(),
      );

      let fontName = baseFontFamily;
      let isBold = "no";

      // If the user selected the default sans-serif or Segoe UI, we can use specific Segoe UI variants
      // to achieve accurate font weights on Windows.
      if (baseFontFamily === "sans-serif" || baseFontFamily === "Segoe UI") {
        if (weight <= 300) {
          fontName = "Segoe UI Light";
        } else if (weight === 600) {
          fontName = "Segoe UI Semibold";
        } else if (weight === 700) {
          isBold = "yes";
        } else if (weight >= 800) {
          fontName = "Segoe UI Black";
        } else {
          fontName = baseFontFamily;
        }
      } else {
        // For other custom fonts, just rely on native bolding if weight >= 600
        if (weight >= 600) isBold = "yes";
      }

      const toMpvColor = (hex: string, fallback: string) => {
        if (!hex || hex === "transparent" || hex === "none") return "#00000000";
        return hex.startsWith("#") ? hex : fallback;
      };
      await setProperty("sub-font", fontName).catch(() => {});
      await setProperty("sub-bold", isBold).catch(() => {});
      await setProperty("sub-font-size", size.toString()).catch(() => {});
      await setProperty("sub-margin-y", margin.toString()).catch(() => {});
      await setProperty("sub-codepage", codepage).catch(() => {});
      await setProperty("sub-ass-override", "force").catch(() => {});
      await setProperty("sub-color", toMpvColor(textColor, "#FFFFFFFF")).catch(() => {});
      await setProperty("sub-border-size", outlineSize.toString()).catch(
        () => {},
      );
      await setProperty(
        "sub-shadow-offset",
        shadowStyle === "none" ? "0" : String(Math.max(0, shadowSize)),
      ).catch(() => {});
      await setProperty(
        "sub-border-color",
        toMpvColor(outlineColor, "#FF000000"),
      ).catch(() => {});
      await setProperty(
        "sub-shadow-color",
        toMpvColor(shadowColor, "#80000000"),
      ).catch(() => {});
      await setProperty("sub-border-style", "outline-and-shadow").catch(
        () => {},
      );

      // Clear out background color properties just in case
      await setProperty("sub-back-color", "#00000000").catch(() => {});
      await setProperty("sub-bg-color", "#00000000").catch(() => {});
    } catch (err) {
      console.error("Failed to update subtitle settings:", err);
    }
  }, [isInitialized]);

  const [audioDelay, setAudioDelayState] = useState(0);
  const [subtitleDelay, setSubtitleDelayState] = useState(0);

  const setAudioDelay = useCallback(
    async (delayMs: number) => {
      setAudioDelayState(delayMs);
      if (isInitialized) {
        await setProperty("audio-delay", delayMs / 1000).catch(() => {});
      }
    },
    [isInitialized],
  );

  const setSubtitleDelay = useCallback(
    async (delayMs: number) => {
      setSubtitleDelayState(delayMs);
      if (isInitialized) {
        await setProperty("sub-delay", delayMs / 1000).catch(() => {});
      }
    },
    [isInitialized],
  );

  useEffect(() => {
    return () => {
      unlistenPropsRef.current?.();
      unlistenEventsRef.current?.();
    };
  }, []);

  const audioTracks = tracks.filter((t) => t.type === "audio");
  const subtitleTracks = tracks.filter((t) => t.type === "sub");
  const videoTracks = tracks.filter((t) => t.type === "video");

  return {
    isInitialized,
    initializationError,
    playbackError,
    error: playbackError,
    setPlaybackError,
    isPaused,
    currentTime,
    duration,
    isLive: false as boolean | undefined,
    isSeekable: undefined as boolean | undefined,
    liveEdge: undefined as number | undefined,
    volume,
    speed,
    isBuffering,
    cacheDuration,
    tracks,
    chapters,
    videoHeight,
    videoAspect,
    isAmbientShaderActive: () => ambientActiveRef.current,
    syncAmbientSettings,
    videoTracks,
    audioTracks,
    subtitleTracks,
    audioDelay,
    subtitleDelay,
    setAudioDelay,
    setSubtitleDelay,
    initPlayer,
    destroyPlayer,
    loadFile,
    requestThumbnail,
    togglePause,
    seek,
    setVolumeLevel,
    setPlaybackSpeed,
    selectTrack,
    addSubtitleFile,
    setExternalSubtitles,
    updateSubtitleSettings,
    // mpv draws its own video; PlayerPage renders no <video> in this mode.
    bindVideo: (_node: HTMLVideoElement | null) => {},
    fetchTracks,
    fetchChapters,
    setProperty: async (prop: string, val: any) => {
      if (isInitialized) {
        try {
          await setProperty(prop, val);
        } catch (e) {}
      }
    },
  };
};
