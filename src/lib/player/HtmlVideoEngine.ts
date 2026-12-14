import { createDrmPlayer } from "./drmPlayback";
import {pumpMseStream} from "./mseBufferPump";
import {modernMseMime} from "./mseCodec";
import {hasHlsHint} from "./hlsSource";
import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../../platform/host";
import Hls from "hls.js";
import type {
  PlayerEngine,
  PlayerEngineOptions,
  PlayerEngineState,
  TrackInfo,
  ChapterInfo,
} from "./PlayerEngine";
import { JassubManager } from "./jassubManager";
import { isLowEndDevice } from "./deviceProfile";
import { decodeSubtitleBytes } from "./subtitleEncoding";
import { settingsStorage } from "../storage/SettingsStorage";
import {
  acquireTorrentConsumer,
  isTorrentUrl,
  resolveTorrentStream,
  deleteTorrentStream,
  getInfoHashFromStreamUrl,
} from "../services/torrentStreamService";

interface ProbeStreamInfo {
  index: number;
  codec_type: string;
  codec_name?: string;
  profile?: string;
  width?: number;
  height?: number;
  fps?: number;
  bit_depth?: number;
  channels?: number;
  channel_layout?: string;
  language?: string;
  title?: string;
  is_default: boolean;
  is_bitmap_sub: boolean;
}

interface ProbeChapterInfo {
  id: number;
  title: string;
  start_time: number;
  end_time: number;
}

interface MediaProbeResult {
  format_name?: string;
  duration: number;
  video_tracks: ProbeStreamInfo[];
  audio_tracks: ProbeStreamInfo[];
  subtitle_tracks: ProbeStreamInfo[];
  chapters: ProbeChapterInfo[];
}

interface RemuxStreamInfo {
  session_id: string;
  generation: number;
  requested_start: number;
  source_reference_pts: number | null;
  output_reference_pts: number | null;
}

const WEB_FRIENDLY_AUDIO_CODECS = new Set([
  "aac",
  "mp3",
  "opus",
  "vorbis",
  "flac",
]);

function mergeSrtContent(first: string, second: string): string {
  const seen = new Set<string>();
  const cues: string[] = [];
  for (const content of [first, second]) {
    for (const rawBlock of (content || "")
      .replace(/\r\n/g, "\n")
      .split(/\n{2,}/)) {
      const lines = rawBlock
        .split("\n")
        .map((line) => line.trimEnd())
        .filter((line) => line.length > 0);
      const timingIndex = lines.findIndex((line) => line.includes("-->"));
      if (timingIndex < 0) continue;
      const body = lines.slice(timingIndex).join("\n");
      if (!seen.has(body)) {
        seen.add(body);
        cues.push(body);
      }
    }
  }
  return cues.map((cue, index) => `${index + 1}\n${cue}`).join("\n\n");
}

/** End time in seconds of the last cue in SRT text, or null if none. */
function lastCueEndSeconds(srt: string): number | null {
  let last: number | null = null;
  for (const match of srt.matchAll(/-->\s*(\d+):(\d{2}):(\d{2})[,.](\d{3})/g)) {
    const seconds =
      Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4]) / 1000;
    if (last === null || seconds > last) last = seconds;
  }
  return last;
}

/** Fetch the next subtitle window when the playhead is this close to its end. */
const SUBTITLE_PREFETCH_SECONDS = 30;
/** Cues per rolling window fetch. */
const SUBTITLE_ROLLING_CUES = 60;

function resolveMseMimeType(videoCodec: string, hasAudio: boolean, profile?: string, bitDepth?: number): string | null {
  if (typeof window === "undefined" || !window.MediaSource) return null;
  const v = videoCodec.toLowerCase();
  const isHevc = v.includes("hevc") || v.includes("h265");
  const isH264 = v.includes("h264") || v.includes("avc");

  const candidates: string[] = [];
  const modern = modernMseMime(videoCodec, hasAudio, profile, bitDepth);
  if (modern) {
    candidates.push(modern);
  } else if (isHevc) {
    if (hasAudio) {
      candidates.push(
        'video/mp4; codecs="hvc1, mp4a.40.2"',
        'video/mp4; codecs="hvc1.1.6.L93.B0, mp4a.40.2"',
        'video/mp4; codecs="hvc1.1.6.L120.B0, mp4a.40.2"',
        'video/mp4; codecs="hvc1.1.6.L150.B0, mp4a.40.2"',
        'video/mp4; codecs="hev1, mp4a.40.2"',
        'video/mp4; codecs="hev1.1.6.L93.B0, mp4a.40.2"',
      );
    } else {
      candidates.push(
        'video/mp4; codecs="hvc1"',
        'video/mp4; codecs="hvc1.1.6.L93.B0"',
        'video/mp4; codecs="hvc1.1.6.L120.B0"',
        'video/mp4; codecs="hev1"',
      );
    }
  } else if (isH264) {
    if (hasAudio) {
      candidates.push(
        'video/mp4; codecs="avc1.640028, mp4a.40.2"',
        'video/mp4; codecs="avc1.42E01E, mp4a.40.2"',
        'video/mp4; codecs="avc1.4d401f, mp4a.40.2"',
      );
    } else {
      candidates.push(
        'video/mp4; codecs="avc1.640028"',
        'video/mp4; codecs="avc1.42E01E"',
        'video/mp4; codecs="avc1.4d401f"',
      );
    }
  } else {
    if (hasAudio) {
      candidates.push(
        'video/mp4; codecs="avc1.640028, mp4a.40.2"',
        'video/mp4; codecs="avc1.42E01E, mp4a.40.2"',
      );
    } else {
      candidates.push('video/mp4; codecs="avc1.640028"');
    }
  }

  for (const mime of candidates) {
    try {
      if (MediaSource.isTypeSupported(mime)) {
        return mime;
      }
    } catch {}
  }
  return null;
}

function isVideoCodecSupported(codecName?: string, profile?: string, bitDepth?: number): boolean {
  if (!codecName || typeof document === "undefined") return false;
  const name = codecName.toLowerCase();
  const video = document.createElement("video");

  const canPlay = (...mimeTypes: string[]) => {
    if (typeof window !== "undefined" && window.MediaSource) {
      return mimeTypes.some((mimeType) => {
        try {
          return MediaSource.isTypeSupported(mimeType);
        } catch {
          return false;
        }
      });
    }
    return mimeTypes.some((mimeType) => video.canPlayType(mimeType) !== "");
  };

  try {
    if (name.includes("h264") || name.includes("avc")) {
      return canPlay(
        'video/mp4; codecs="avc1.640028"',
        'video/mp4; codecs="avc1.42E01E"',
      );
    }
    if (name.includes("hevc") || name.includes("h265")) {
      // Apple WebKit requires the hvc1 sample-entry tag. The remuxer applies
      // that tag when copying HEVC into MP4.
      return canPlay(
        'video/mp4; codecs="hvc1"',
        'video/mp4; codecs="hvc1.1.6.L93.B0"',
        'video/mp4; codecs="hvc1.1.6.L120.B0"',
        'video/mp4; codecs="hev1"',
      );
    }
    if (name.includes("av1") || name.includes("av01")) {
      return canPlay(modernMseMime(name, false, profile, bitDepth)!);
    }
    if (name.includes("vp9")) {
      return canPlay(modernMseMime(name, false, profile, bitDepth)!);
    }
  } catch {
    return false;
  }

  return false;
}

export class HtmlVideoEngine implements PlayerEngine {
  private video: HTMLVideoElement;
  private jassub: JassubManager | null = null;
  private hlsInstance: Hls | null = null;
  private listeners = new Set<(state: PlayerEngineState) => void>();

  private _state: PlayerEngineState = {
    isInitialized: true,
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
  };

  private currentSource: string = "";
  private currentHeaders: Record<string, string> = {};
  private proxyPort: number | null = null;
  private sessionId: string = "";
  private playbackMode: "direct" | "remux" | "transcode" = "direct";
  private selectedAudioIndex: number | null = null;
  private selectedSubtitleIndex: number | "off" = "off";
  private selectedVideoIndex: number = 0;
  private virtualTimeOffset: number = 0;
  private probedDuration: number = 0;
  private hasProbedAudioTracks = false;
  private drmPlayer: Awaited<ReturnType<typeof createDrmPlayer>> | null = null;
  private drmCleanup: Promise<void> | null = null;

  private releaseDrmPlayer(): Promise<void> {
    const player = this.drmPlayer;
    this.drmPlayer = null;
    if (!player) return this.drmCleanup ?? Promise.resolve();
    this.drmCleanup = player.destroy().catch(() => {}).finally(() => {
      this.drmCleanup = null;
    });
    return this.drmCleanup;
  }

  private isDestroyed: boolean = false;
  private videoEventController = new AbortController();
  private externalSubtitles: { url?: string; uri?: string; language?: string; title?: string }[] = [];
  private audioDelay: number = 0;
  private audioDelayDebounceTimer: any = null;
  private subtitleDelay: number = 0;
  private nativeCueBaseTimes = new WeakMap<TextTrackCue, { start: number; end: number }>();
  private isSeeking: boolean = false;
  private seekSafetyTimer: any = null;
  private unlistenSubtitles: (() => void) | null = null;
  private unlistenStreamInfo: (() => void) | null = null;
  private requestedStartTime: number = 0;
  private subtitleRequestId: number = 0;
  private subtitleRenderQueue: Promise<void> = Promise.resolve();
  private subtitleContentMap: Map<number, string> = new Map();
  private subtitleWindowContentMap: Map<number, string> = new Map();
  // Rolling subtitle windows for remote sources: end (source seconds) of the
  // last fetched window, and a guard against overlapping fetches.
  private subtitleRollingEnd: number | null = null;
  private subtitleRollingBusy = false;
  private subtitleRollingRetryAt = 0;
  private streamGeneration: number = 0;
  private sourceReferencePTS: number = 0;
  private outputReferencePTS: number = 0;
  private timelineOffset: number = 0;
  private targetMediaTime: number = 0;
  private usesRemuxClock: boolean = false;
  private timingGeneration: number = -1;
  private freezeCanvas: HTMLCanvasElement | null = null;
  private isPreparingRemuxPreroll: boolean = false;
  private isUserMuted: boolean = false;
  // A saved audio preference can restart the stream before the first play().
  // The temporarily paused media element does not represent the user's intent.
  private pendingAutoplay: boolean = false;
  private seekGeneration: number = 0;
  private loadRequestId: number = 0;
  private currentTorrentInfoHash: string | null = null;
  private hasTriedCodecFallback: boolean = false;
  private isCodecFallbackInProgress: boolean = false;
  // Black-screen detection: one health check per started stream.
  private playbackCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private playbackCheckKey = "";
  private probedHasVideo = false;
  private mediaSummary = "not probed";
  private playbackSpeed: number = 1.0;
  private mseSession: {
    mediaSource: MediaSource;
    sourceBuffer: SourceBuffer | null;
    abortController: AbortController;
    objectUrl: string;
    generation: number;
  } | null = null;

  private applyPlaybackSpeed(): void {
    if (!this.video || this.isDestroyed) return;
    const targetSpeed = this.playbackSpeed;
    if (Number.isFinite(targetSpeed) && targetSpeed > 0) {
      try {
        if (this.video.defaultPlaybackRate !== targetSpeed) {
          this.video.defaultPlaybackRate = targetSpeed;
        }
        if (this.video.playbackRate !== targetSpeed) {
          this.video.playbackRate = targetSpeed;
        }
      } catch (e) {
        console.warn("[HtmlVideoEngine] Failed to apply playback rate:", e);
      }
    }
  }

  private captureFreezeFrame(): void {
    const v = this.video;
    if (!v || v.readyState < 2 || !v.videoWidth || !v.videoHeight) return;

    try {
      if (!this.freezeCanvas) {
        this.freezeCanvas = document.createElement("canvas");
        this.freezeCanvas.className = "player-freeze-frame";
        this.freezeCanvas.style.display = "none";
      }

      if (v.parentElement && !v.parentElement.contains(this.freezeCanvas)) {
        v.parentElement.insertBefore(this.freezeCanvas, v.nextSibling);
      }

      const canvas = this.freezeCanvas;
      canvas.width = v.videoWidth;
      canvas.height = v.videoHeight;
      if (v.classList.contains("cropped")) {
        canvas.classList.add("cropped");
      } else {
        canvas.classList.remove("cropped");
      }
      canvas.style.transform = v.style.transform || "";
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
        canvas.style.display = "block";
      }
    } catch (e) {
      console.warn("[HtmlVideoEngine] Failed to capture freeze frame:", e);
    }
  }

  private releaseFreezeFrame(): void {
    if (this.freezeCanvas && this.freezeCanvas.style.display !== "none") {
      requestAnimationFrame(() => {
        if (this.freezeCanvas) {
          this.freezeCanvas.style.display = "none";
        }
      });
    }
  }

  constructor(videoElement: HTMLVideoElement) {
    this.video = videoElement;
    this.jassub = new JassubManager(videoElement);
    this.attachVideoListeners();
    this.setupSubtitleListener();
    this.setupStreamInfoListener();
  }

  private async setupSubtitleListener(): Promise<void> {
    try {
      const { listen } = await import("@tauri-apps/api/event");
      const unlisten = await listen<{
        source: string;
        track_index: number;
        subtitles: string;
        is_final: boolean;
      }>("subtitles_updated", async (event) => {
        console.warn("[SubDebug] subtitles_updated event:", {
          eventSource: event.payload.source?.substring(0, 80),
          eventTrackIndex: event.payload.track_index,
          isFinal: event.payload.is_final,
          contentLen: event.payload.subtitles?.length,
          selectedSubIdx: this.selectedSubtitleIndex,
          currentSourceMatch: event.payload.source === this.currentSource,
          hasJassub: !!this.jassub,
        });
        if (
          this.selectedSubtitleIndex !== "off" &&
          event.payload.source === this.currentSource &&
          event.payload.track_index === this.selectedSubtitleIndex &&
          this.jassub
        ) {
          const requestId = this.subtitleRequestId;
          const trackId = event.payload.track_index;
          const windowContent = this.subtitleWindowContentMap.get(
            trackId,
          );
          // The current-position window is already usable. Do not let an
          // incomplete background extraction from the beginning of the file
          // replace it. Apply again only when the complete track is ready.
          if (windowContent && !event.payload.is_final) {
            return;
          }
          const subtitleContent = windowContent
            ? mergeSrtContent(event.payload.subtitles, windowContent)
            : event.payload.subtitles;
          if (subtitleContent && subtitleContent.trim() && subtitleContent.includes("-->")) {
            console.warn("[SubDebug] Applying progressive subtitle update, length:", event.payload.subtitles.length);
            await this.queueSubtitleRender(trackId, requestId, subtitleContent);
          }
          if (
            event.payload.is_final &&
            this.subtitleRequestId === requestId &&
            this.selectedSubtitleIndex === trackId
          ) {
            this.subtitleWindowContentMap.delete(trackId);
          }
        }
      });
      if (this.isDestroyed) {
        unlisten();
      } else {
        this.unlistenSubtitles = unlisten;
      }
    } catch (err) {
      console.warn("[HtmlVideoEngine] Failed to setup subtitles_updated listener:", err);
    }
  }

  private async setupStreamInfoListener(): Promise<void> {
    try {
      const { listen } = await import("@tauri-apps/api/event");
      const unlisten = await listen<RemuxStreamInfo>("remux_stream_info", (event) => {
        if (event.payload && event.payload.session_id === this.sessionId) {
          this.applyStreamInfo(event.payload);
        }
      });
      if (this.isDestroyed) {
        unlisten();
      } else {
        this.unlistenStreamInfo = unlisten;
      }
    } catch (err) {
      console.warn("[HtmlVideoEngine] Failed to setup remux_stream_info listener:", err);
    }
  }

  private applyStreamInfo(info: RemuxStreamInfo): boolean {
    const { session_id, generation, requested_start, source_reference_pts, output_reference_pts } = info;
    if (session_id && session_id !== this.sessionId) return false;
    if (generation !== undefined && generation !== this.streamGeneration) {
      console.log(
        `[HtmlVideoEngine] Discarding stale stream info: gen=${generation}, currentGen=${this.streamGeneration}`,
      );
      return false;
    }
    if (Math.abs(requested_start - this.requestedStartTime) > 0.5) return false;
    if (
      source_reference_pts === null ||
      output_reference_pts === null ||
      !Number.isFinite(source_reference_pts) ||
      !Number.isFinite(output_reference_pts)
    ) {
      return false;
    }

    this.sourceReferencePTS = source_reference_pts;
    this.outputReferencePTS = output_reference_pts;
    this.timelineOffset = source_reference_pts - output_reference_pts;
    // Align directly to keyframe for instant playback like MPV & VLC without preroll buffering
    this.targetMediaTime = 0;
    this.virtualTimeOffset = this.timelineOffset;
    this.timingGeneration = generation;
    this.updateJassubTimeOffset();

    console.log(
      `[HtmlVideoEngine] Stream timing aligned (gen ${generation}): req=${requested_start.toFixed(3)}s, srcPTS=${source_reference_pts.toFixed(3)}s, outPTS=${output_reference_pts.toFixed(3)}s, offset=${this.timelineOffset.toFixed(3)}s`,
    );
    return true;
  }

  public get state(): PlayerEngineState {
    return this._state;
  }

  public get source(): string {
    return this.currentSource;
  }

  public get headers(): Record<string, string> {
    return this.currentHeaders;
  }

  public get selectedSubtitle(): number | "off" {
    return this.selectedSubtitleIndex;
  }

  public get streamTiming(): {
    sourceReferencePTS: number;
    outputReferencePTS: number;
    timelineOffset: number;
    targetMediaTime: number;
  } {
    return {
      sourceReferencePTS: this.sourceReferencePTS,
      outputReferencePTS: this.outputReferencePTS,
      timelineOffset: this.timelineOffset,
      targetMediaTime: this.targetMediaTime,
    };
  }

  public subscribe(listener: (state: PlayerEngineState) => void): () => void {
    this.listeners.add(listener);
    listener(this._state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitState(): void {
    if (this.isDestroyed) return;
    for (const listener of this.listeners) {
      listener(this._state);
    }
  }

  private updateState(partial: Partial<PlayerEngineState>): void {
    this._state = { ...this._state, ...partial };
    this.emitState();
  }

  private updateJassubTimeOffset(): void {
    if (this.jassub) {
      const baseOffset = this.usesRemuxClock ? this.timelineOffset : 0;
      const delayOffset = -(this.subtitleDelay / 1000);
      this.jassub.setTimeOffset(baseOffset + delayOffset);
    }
  }

  /**
   * Applies subtitleDelay (ms) to native <video>.textTracks cues (HLS VTT, DRM/Shaka, etc.),
   * remembering each cue's original start/end so repeated adjustments never drift.
   */
  private applyNativeTextTrackDelay(): void {
    const textTracks = (this.video as any)?.textTracks as TextTrackList | undefined;
    if (!textTracks || textTracks.length === 0) return;
    const delaySec = this.subtitleDelay / 1000;
    for (let i = 0; i < textTracks.length; i++) {
      const track = textTracks[i];
      if (!track || track.mode === "disabled") continue;
      const cues = track.cues;
      if (!cues || cues.length === 0) continue;
      for (let j = 0; j < cues.length; j++) {
        const cue = cues[j];
        if (!cue) continue;
        let base = this.nativeCueBaseTimes.get(cue);
        if (!base) {
          base = { start: cue.startTime, end: cue.endTime };
          this.nativeCueBaseTimes.set(cue, base);
        }
        const nextStart = Math.max(0, base.start + delaySec);
        const nextEnd = Math.max(nextStart + 0.05, base.end + delaySec);
        if (Math.abs(cue.startTime - nextStart) > 0.001) {
          cue.startTime = nextStart;
        }
        if (Math.abs(cue.endTime - nextEnd) > 0.001) {
          cue.endTime = nextEnd;
        }
      }
    }
  }

  private queueSubtitleRender(
    trackId: number | "off",
    requestId: number,
    content: string | null,
  ): Promise<void> {
    const render = async () => {
      if (
        this.isDestroyed ||
        !this.jassub ||
        this.subtitleRequestId !== requestId ||
        this.selectedSubtitleIndex !== trackId
      ) {
        return;
      }

      this.updateJassubTimeOffset();
      if (
        content &&
        content.trim() &&
        (content.includes("-->") ||
          content.includes("[Script Info]") ||
          content.includes("Dialogue:"))
      ) {
        await this.jassub.setTrackContent(content);
      } else {
        await this.jassub.clearTrack();
      }
    };

    const queued = this.subtitleRenderQueue.then(render, render);
    this.subtitleRenderQueue = queued.catch((error) => {
      console.warn("[HtmlVideoEngine] Subtitle renderer update failed:", error);
    });
    return queued;
  }

  private async refreshEmbeddedSubtitleWindow(
    sourceTime: number,
    streamGeneration: number,
  ): Promise<void> {
    const trackId = this.selectedSubtitleIndex;
    if (typeof trackId !== "number" || trackId >= 10000) return;
    const requestId = this.subtitleRequestId;

    try {
      const windowText = await invoke<string>("extract_subtitle_window", {
        source: this.currentSource,
        trackIndex: trackId,
        startTime: sourceTime,
        headers: this.currentHeaders,
      });
      if (
        this.isDestroyed ||
        this.streamGeneration !== streamGeneration ||
        this.subtitleRequestId !== requestId ||
        this.selectedSubtitleIndex !== trackId ||
        !windowText ||
        !windowText.includes("-->")
      ) {
        return;
      }

      this.subtitleWindowContentMap.set(trackId, windowText);
      this.subtitleRollingEnd = lastCueEndSeconds(windowText);
      const existing = this.subtitleContentMap.get(trackId) || "";
      const displayText = mergeSrtContent(existing, windowText);
      this.subtitleContentMap.set(trackId, displayText);
      await this.queueSubtitleRender(trackId, requestId, displayText);
    } catch (error) {
      console.warn(
        "[HtmlVideoEngine] Failed to refresh subtitles after seek:",
        error,
      );
    }
  }

  private isRemoteSource(): boolean {
    const source = this.currentSource || "";
    return (
      /^https?:\/\//i.test(source) &&
      !/^https?:\/\/(127\.0\.0\.1|localhost)([:/]|$)/i.test(source)
    );
  }

  /**
   * Remote sources only: when playback nears the end of the subtitles
   * fetched so far, fetch the next window and merge it in.
   */
  private async maybeExtendSubtitleWindow(sourceTime: number): Promise<void> {
    const trackId = this.selectedSubtitleIndex;
    const windowEnd = this.subtitleRollingEnd;
    if (
      typeof trackId !== "number" ||
      trackId >= 10000 ||
      windowEnd === null ||
      this.subtitleRollingBusy ||
      this.isSeeking ||
      sourceTime < windowEnd - SUBTITLE_PREFETCH_SECONDS ||
      Date.now() < this.subtitleRollingRetryAt ||
      !this.isRemoteSource()
    ) {
      return;
    }

    const requestId = this.subtitleRequestId;
    const startTime = Math.max(windowEnd, sourceTime);
    this.subtitleRollingBusy = true;
    try {
      const windowText = await invoke<string>("extract_subtitle_window", {
        source: this.currentSource,
        trackIndex: trackId,
        startTime,
        headers: this.currentHeaders,
        maxCues: SUBTITLE_ROLLING_CUES,
      }).catch(() => "");
      if (
        this.isDestroyed ||
        this.subtitleRequestId !== requestId ||
        this.selectedSubtitleIndex !== trackId ||
        this.subtitleRollingEnd !== windowEnd
      ) {
        return;
      }

      const end = windowText.includes("-->") ? lastCueEndSeconds(windowText) : null;
      if (end === null || end <= windowEnd) {
        // No new cues (a long silent stretch, or the fetch failed): move on
        // a little and wait before trying again.
        this.subtitleRollingEnd = startTime + 60;
        this.subtitleRollingRetryAt = Date.now() + 10_000;
        return;
      }

      this.subtitleRollingEnd = end;
      const merged = mergeSrtContent(this.subtitleContentMap.get(trackId) || "", windowText);
      this.subtitleContentMap.set(trackId, merged);
      this.subtitleWindowContentMap.set(trackId, merged);
      await this.queueSubtitleRender(trackId, requestId, merged);
    } finally {
      this.subtitleRollingBusy = false;
    }
  }

  private attachVideoListeners(): void {
    const v = this.video;
    const on = (type: string, handler: () => void) => {
      v.addEventListener(type, handler, {signal: this.videoEventController.signal});
    };

    on("play", () => {
      this.updateState({ isPaused: false });
    });

    on("pause", () => {
      this.updateState({
        isPaused: true,
        isBuffering: this.isSeeking || this.isPreparingRemuxPreroll,
      });
      if (this.jassub) {
        this.jassub.renderFrame(v.currentTime);
      }
    });

    const finishSeeking = () => {
      if (this.seekSafetyTimer) {
        clearTimeout(this.seekSafetyTimer);
        this.seekSafetyTimer = null;
      }
      this.isSeeking = false;
    };

    on("timeupdate", () => {
      if (this.isSeeking) {
        return;
      }
      const actualTime =
        this.usesRemuxClock ? this.timelineOffset + v.currentTime : v.currentTime;
      const isLive = v.duration === Infinity;
      const seekableEnd =
        isLive && v.seekable && v.seekable.length > 0
          ? v.seekable.end(v.seekable.length - 1)
          : 0;
      const resolvedDuration = this.probedDuration
        ? this.probedDuration
        : isLive
          ? Number.isFinite(seekableEnd) && seekableEnd > 0
            ? seekableEnd
            : Infinity
          : v.duration || 0;
      this.updateState({
        currentTime: actualTime,
        duration: resolvedDuration,
        isLive,
        isSeekable: !isLive || (Number.isFinite(seekableEnd) && seekableEnd > 0),
        liveEdge: isLive && Number.isFinite(seekableEnd) ? seekableEnd : undefined,
      });
      void this.maybeExtendSubtitleWindow(actualTime);
      if (v.paused && this.jassub) {
        this.jassub.renderFrame(v.currentTime);
      }
    });

    on("durationchange", () => {
      if (!this.probedDuration && v.duration) {
        const isLive = v.duration === Infinity;
        const seekableEnd =
          isLive && v.seekable && v.seekable.length > 0
            ? v.seekable.end(v.seekable.length - 1)
            : 0;
        this.updateState({
          duration:
            isLive && Number.isFinite(seekableEnd) && seekableEnd > 0
              ? seekableEnd
              : v.duration,
          isLive,
          isSeekable: !isLive || (Number.isFinite(seekableEnd) && seekableEnd > 0),
          liveEdge: isLive && Number.isFinite(seekableEnd) ? seekableEnd : undefined,
        });
      }
    });

    on("waiting", () => {
      this.updateState({ isBuffering: true });
      if (this.jassub) {
        this.jassub.setBuffering(true);
      }
    });

    on("playing", () => {
      this.applyPlaybackSpeed();
      if (this.isPreparingRemuxPreroll) {
        this.updateState({ isBuffering: true, isPaused: false });
        if (this.jassub) this.jassub.setBuffering(true);
        return;
      }
      this.releaseFreezeFrame();
      finishSeeking();
      this.updateState({ isBuffering: false, isPaused: false });
      this.schedulePlaybackCheck();
      if (this.jassub) {
        this.jassub.setBuffering(false);
        this.jassub.resize();
      }
    });

    on("canplay", () => {
      this.applyPlaybackSpeed();
      if (this.isPreparingRemuxPreroll) return;
      this.releaseFreezeFrame();
      if (v.paused) {
        finishSeeking();
        this.updateState({ isBuffering: false });
      }
      if (this.jassub) {
        this.jassub.setBuffering(false);
        this.jassub.resize();
      }
    });

    on("canplaythrough", () => {
      this.applyPlaybackSpeed();
      if (this.isPreparingRemuxPreroll) return;
      if (v.paused) {
        this.updateState({ isBuffering: false });
      }
      if (this.jassub) {
        this.jassub.setBuffering(false);
      }
    });

    on("loadeddata", () => {
      this.applyPlaybackSpeed();
      if (this.isPreparingRemuxPreroll) return;
      this.releaseFreezeFrame();
      this.updateState({ isBuffering: false });
      if (this.jassub) {
        this.jassub.resize();
      }
    });

    on("seeking", () => {
      this.updateState({ isBuffering: true });
    });

    on("seeked", () => {
      this.applyPlaybackSpeed();
      finishSeeking();
      this.updateState({ isBuffering: false });
      if (this.jassub) {
        this.updateJassubTimeOffset();
        this.jassub.renderFrame(v.currentTime);
      }
    });

    on("progress", () => {
      if (v.buffered.length > 0) {
        let bufferedEnd = v.buffered.end(v.buffered.length - 1);
        for (let i = 0; i < v.buffered.length; i++) {
          if (v.currentTime >= v.buffered.start(i) - 0.5 && v.currentTime <= v.buffered.end(i) + 0.5) {
            bufferedEnd = v.buffered.end(i);
            break;
          }
        }
        const cacheDur = Math.max(0, bufferedEnd - v.currentTime);
        this.updateState({ cacheDuration: cacheDur });
      }
    });

    on("volumechange", () => {
      this.updateState({ volume: Math.round(v.volume * 100) });
    });

    on("ratechange", () => {
      if (
        !this.isDestroyed &&
        this.playbackSpeed > 0 &&
        Math.abs(v.playbackRate - this.playbackSpeed) > 0.01
      ) {
        v.playbackRate = this.playbackSpeed;
        return;
      }
      this.playbackSpeed = v.playbackRate;
      this.updateState({ speed: v.playbackRate });
    });

    on("loadedmetadata", () => {
      this.applyPlaybackSpeed();
      this.updateState({
        videoHeight: v.videoHeight,
        duration: this.probedDuration || v.duration || 0,
      });
      if (this.jassub) {
        this.jassub.resize();
      }

      const nativeAudio = (v as any).audioTracks;
      // Remux/MSE exposes only the selected stream. Probe IDs are container
      // stream indexes and must survive every metadata event and audio switch.
      if (!this.hasProbedAudioTracks && nativeAudio && nativeAudio.length > 0) {
        const audioTracks: TrackInfo[] = [];
        for (let i = 0; i < nativeAudio.length; i++) {
          const t = nativeAudio[i];
          audioTracks.push({
            id: i,
            type: "audio",
            title: t.label || `Audio ${i + 1}`,
            lang: t.language || "",
            codec: "auto",
            selected: t.enabled ?? (i === 0),
            external: false,
          });
        }
        this.updateState({
          audioTracks,
          tracks: [...this.state.tracks.filter((t) => t.type !== "audio"), ...audioTracks],
        });
      } else if (this.state.audioTracks.length === 0) {
        const defaultAudio: TrackInfo = {
          id: 0,
          type: "audio",
          title: "Default Audio",
          lang: "und",
          codec: "auto",
          selected: true,
          external: false,
        };
        this.updateState({
          audioTracks: [defaultAudio],
          tracks: [...this.state.tracks.filter((t) => t.type !== "audio"), defaultAudio],
        });
      }

      if (this.state.videoTracks.length === 0 && v.videoHeight > 0) {
        const defaultVideo: TrackInfo = {
          id: 0,
          type: "video",
          title: `${v.videoWidth || 0}x${v.videoHeight || 0}`,
          lang: "",
          codec: "auto",
          selected: true,
          external: false,
          demuxW: v.videoWidth,
          demuxH: v.videoHeight,
        };
        this.updateState({
          videoTracks: [defaultVideo],
          tracks: [...this.state.tracks.filter((t) => t.type !== "video"), defaultVideo],
        });
      }
    });

    on("error", () => {
      this.releaseFreezeFrame();
      const err = v.error;
      const msg = err ? `Video error code ${err.code}: ${err.message}` : "Playback error";
      console.warn("[HtmlVideoEngine] Video element error:", msg);

      // WebKit commonly dispatches the same source failure twice. The first
      // event starts the replacement stream; the duplicate belongs to the
      // rejected source and must not overwrite the in-progress fallback.
      if (this.isCodecFallbackInProgress) return;

      // canPlayType() is only a capability hint. Some WebKit/GStreamer builds
      // claim a codec but reject the actual profile once bytes arrive. Retry
      // once through FFmpeg instead of leaving macOS/Linux on error code 4.
      if (
        err?.code === 4 && // MEDIA_ERR_SRC_NOT_SUPPORTED
        this.playbackMode === "remux" &&
        this.tryPlaybackRecovery(msg)
      ) {
        return;
      }
      console.error(
        `[HtmlVideoEngine] Playback failed: ${msg} (${this.describePlayback()})`,
      );
      this.updateState({ error: msg, isBuffering: false });
    });
  }

  /**
   * Retries once per load. GStreamer push failures restart with the same
   * codecs; a backend pipeline error is not evidence of an unsupported codec.
   * False when that is not possible or was already tried.
   */
  private tryPlaybackRecovery(reason: string): boolean {
    if (
      this.hasTriedCodecFallback ||
      this.isCodecFallbackInProgress ||
      this.isDestroyed ||
      this.playbackMode === "transcode" ||
      this.hlsInstance
    ) {
      return false;
    }
    const restartRemux = this.playbackMode === "remux" && /failed to push buffer/i.test(reason);
    console.warn(
      `[HtmlVideoEngine] ${restartRemux ? "Restarting remux after pipeline failure" : "Switching to transcode"}: ${reason} (${this.describePlayback()})`,
    );
    this.hasTriedCodecFallback = true;
    this.isCodecFallbackInProgress = true;
    if (!restartRemux) this.playbackMode = "transcode";
    const fallbackLoadId = this.loadRequestId;
    const resumeAfterPrepare = !this.state.isPaused;
    const restartTime = Math.max(
      0,
      Number.isFinite(this.state.currentTime)
        ? this.state.currentTime
        : this.requestedStartTime,
    );
    this.updateState({ error: null, isBuffering: true });
    void this.startStream(restartTime, resumeAfterPrepare)
      .then(async () => {
        if (fallbackLoadId !== this.loadRequestId) return;
        if (resumeAfterPrepare) await this.play();
        this.isCodecFallbackInProgress = false;
      })
      .catch((fallbackError) => {
        if (fallbackLoadId !== this.loadRequestId) return;
        this.isCodecFallbackInProgress = false;
        const fallbackMessage = fallbackError instanceof Error
          ? fallbackError.message
          : String(fallbackError);
        if (fallbackMessage.toLowerCase().includes("superseded")) return;
        console.warn("[HtmlVideoEngine] Codec fallback failed:", fallbackError);
        this.updateState({ error: fallbackMessage, isBuffering: false });
      });
    return true;
  }

  /** One line with everything needed to tell why playback looks wrong. */
  private describePlayback(): string {
    const v = this.video;
    const quality = typeof v.getVideoPlaybackQuality === "function"
      ? v.getVideoPlaybackQuality()
      : null;
    return [
      `mode ${this.hlsInstance ? "hls" : this.playbackMode}`,
      `media ${this.mediaSummary}`,
      `element ${v.videoWidth}x${v.videoHeight}`,
      `readyState ${v.readyState}`,
      `networkState ${v.networkState}`,
      `time ${v.currentTime.toFixed(1)}s`,
      quality
        ? `frames ${quality.totalVideoFrames} dropped ${quality.droppedVideoFrames}`
        : "frames n/a",
    ].join(", ");
  }

  /**
   * Some WebViews accept a stream, advance time and play audio, yet never
   * decode a frame (black screen, no error event). Check a few seconds into
   * each stream; log what was seen and fall back to transcode if no video.
   */
  private schedulePlaybackCheck(): void {
    const key = `${this.loadRequestId}:${this.streamGeneration}`;
    if (this.playbackCheckKey === key) return;
    this.playbackCheckKey = key;
    if (this.playbackCheckTimer) clearTimeout(this.playbackCheckTimer);

    const startTime = this.video.currentTime;
    let attempts = 0;
    const check = () => {
      this.playbackCheckTimer = null;
      if (this.isDestroyed || this.playbackCheckKey !== key) return;
      const v = this.video;
      const advanced = v.currentTime - startTime;
      if ((v.paused || this.state.isBuffering || advanced < 2) && attempts < 5) {
        attempts++;
        this.playbackCheckTimer = setTimeout(check, 4000);
        return;
      }
      const quality = typeof v.getVideoPlaybackQuality === "function"
        ? v.getVideoPlaybackQuality()
        : null;
      const noFrames =
        advanced >= 2 &&
        (v.videoWidth === 0 || (quality !== null && quality.totalVideoFrames === 0));
      if (noFrames && this.probedHasVideo) {
        console.error(
          `[HtmlVideoEngine] Black screen: time advances but no video frames are decoded (${this.describePlayback()})`,
        );
        this.tryPlaybackRecovery("no video frames decoded");
        return;
      }
      console.info(`[HtmlVideoEngine] Playback check: ${this.describePlayback()}`);
    };
    this.playbackCheckTimer = setTimeout(check, 6000);
  }

  private cleanupMse(): void {
    if (this.mseSession) {
      const session = this.mseSession;
      this.mseSession = null;
      session.abortController.abort();
      if (session.sourceBuffer) {
        try {
          if (session.sourceBuffer.updating) {
            session.sourceBuffer.abort();
          }
        } catch {}
      }
      if (session.mediaSource.readyState === "open") {
        try {
          if (session.sourceBuffer) session.mediaSource.removeSourceBuffer(session.sourceBuffer);
          session.mediaSource.endOfStream();
        } catch {}
      }
      if (this.video.getAttribute('src') === session.objectUrl) {
        this.video.pause();
        this.video.removeAttribute('src');
        this.video.load();
      }
      try {
        URL.revokeObjectURL(session.objectUrl);
      } catch {}
    }
  }

  private setVideoSrc(url: string, allowCors: boolean): void {
    if (allowCors) {
      this.video.crossOrigin = "anonymous";
    } else {
      this.video.removeAttribute("crossorigin");
    }
    this.video.src = url;
  }

  private async startMseStream(streamUrl: string, generation: number): Promise<void> {
    this.cleanupMse();

    const mediaSource = new MediaSource();
    const objectUrl = URL.createObjectURL(mediaSource);
    const abortController = new AbortController();

    const session = {
      mediaSource,
      sourceBuffer: null as SourceBuffer | null,
      abortController,
      objectUrl,
      generation,
    };
    this.mseSession = session;

    this.setVideoSrc(objectUrl, false);
    this.video.preload = "auto";
    this.applyPlaybackSpeed();
    this.video.load();
    this.applyPlaybackSpeed();

    await new Promise<void>((resolve, reject) => {
      if (mediaSource.readyState === "open") {
        this.applyPlaybackSpeed();
        resolve();
        return;
      }
      const onOpen = () => {
        cleanup();
        this.applyPlaybackSpeed();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new Error("MediaSource open failed"));
      };
      const onAbort = () => {
        cleanup();
        reject(new Error("MSE stream superseded"));
      };
      const cleanup = () => {
        mediaSource.removeEventListener("sourceopen", onOpen);
        mediaSource.removeEventListener("error", onError);
        abortController.signal.removeEventListener("abort", onAbort);
      };
      mediaSource.addEventListener("sourceopen", onOpen);
      mediaSource.addEventListener("error", onError);
      abortController.signal.addEventListener("abort", onAbort);
    });

    if (
      this.streamGeneration !== generation ||
      this.isDestroyed ||
      abortController.signal.aborted
    ) {
      throw new Error("MSE stream superseded");
    }

    if (this.probedDuration > 0 && Number.isFinite(this.probedDuration)) {
      try {
        mediaSource.duration = this.probedDuration;
      } catch {}
    }

    const isTranscode = this.playbackMode === "transcode";
    const selectedAudio =
      this.state.audioTracks.find((t) => t.id === this.selectedAudioIndex) ||
      this.state.audioTracks[0];
    const hasAudio = Boolean(selectedAudio);

    const selectedVideo =
      this.state.videoTracks.find((t) => t.id === this.selectedVideoIndex) ||
      this.state.videoTracks[0];
    const vCodec = isTranscode ? "h264" : (selectedVideo?.codec || "h264");

    const mimeType =
      resolveMseMimeType(vCodec, hasAudio, isTranscode ? undefined : selectedVideo?.codecProfile, isTranscode ? undefined : selectedVideo?.codecBitDepth) ||
      (hasAudio
        ? 'video/mp4; codecs="avc1.640028, mp4a.40.2"'
        : 'video/mp4; codecs="avc1.640028"');

    const sourceBuffer = mediaSource.addSourceBuffer(mimeType);
    sourceBuffer.mode = "segments";
    session.sourceBuffer = sourceBuffer;

    const lowEnd = isLowEndDevice();
    void (async () => {
      try {
        const response = await fetch(streamUrl, {
          signal: abortController.signal,
          cache: "no-store",
        });
        if (!response.ok || !response.body) throw new Error(`Stream HTTP ${response.status}`);
        await pumpMseStream({
          reader: response.body.getReader(), buffer: sourceBuffer,
          mediaSource, video: this.video, signal: abortController.signal,
          limits: {aheadSeconds: lowEnd ? 15 : 60, behindSeconds: lowEnd ? 5 : 15,
            maxBytes: (lowEnd ? 32 : 64) * 1024 * 1024},
        });
      } catch (err: any) {
        if (abortController.signal.aborted || this.mseSession !== session) return;
        console.warn("[HtmlVideoEngine] MSE stream error:", err);
        this.updateState({error: err?.message || 'Stream buffering failed', isBuffering: false});
        this.cleanupMse();
      }
    })();
  }

  private async getProxyPort(): Promise<number> {
    if (this.proxyPort) return this.proxyPort;
    const port = await invoke<number>("get_stream_proxy_port");
    this.proxyPort = port;
    return port;
  }

  public async load(source: string, options?: PlayerEngineOptions): Promise<void> {
    const currentLoadId = ++this.loadRequestId;
    if (this.drmPlayer || this.drmCleanup) {
      await this.releaseDrmPlayer();
      if (this.loadRequestId !== currentLoadId || this.isDestroyed) return;
    }
    this.pendingAutoplay = options?.autoPlay !== false;
    this.hasTriedCodecFallback = false;
    this.isCodecFallbackInProgress = false;
    this.probedHasVideo = false;
    this.hasProbedAudioTracks = false;
    this.playbackMode = "direct";
    this.usesRemuxClock = false;
    this.timelineOffset = 0;
    this.probedDuration = 0;
    this.sourceReferencePTS = 0;
    this.outputReferencePTS = 0;
    this.timingGeneration = -1;
    this.mediaSummary = "not probed";
    if (this.playbackCheckTimer) clearTimeout(this.playbackCheckTimer);
    this.playbackCheckTimer = null;

    // Immediately teardown previous stream session so the previous server/FFmpeg is killed instantly
    const prevSessionId = this.sessionId;
    this.sessionId = "";
    this.cleanupMse();
    this.video.pause();
    this.video.removeAttribute("src");
    this.video.load();

    if (this.proxyPort && prevSessionId) {
      fetch(
        `http://127.0.0.1:${this.proxyPort}/remux/cancel?session_id=${encodeURIComponent(prevSessionId)}`,
        { keepalive: true },
      ).catch(() => {});
    }

    if (this.currentSource) {
      invoke("cancel_subtitle_extractions", { source: this.currentSource }).catch(() => {});
    } else {
      invoke("cancel_subtitle_extractions", { source: null }).catch(() => {});
    }

    if (this.currentTorrentInfoHash) {
      const prevHash = this.currentTorrentInfoHash;
      this.currentTorrentInfoHash = null;
      deleteTorrentStream(prevHash).catch((err) => {
        console.warn("[HtmlVideoEngine] Failed to delete previous torrent stream:", err);
      });
    }

    if (isTorrentUrl(source)) {
      this.updateState({
        isInitialized: true,
        isBuffering: true,
        error: null,
        currentTime: options?.startTime || 0,
        duration: 0,
      });

      try {
        const resolved = await resolveTorrentStream(source, options?.torrentEpisode);
        if (this.loadRequestId !== currentLoadId || this.isDestroyed) {
          deleteTorrentStream(resolved.infoHash).catch(() => {});
          return;
        }
        this.currentTorrentInfoHash = resolved.infoHash;
        source = resolved.streamUrl;
      } catch (err: any) {
        if (this.loadRequestId !== currentLoadId || this.isDestroyed) return;
        console.error("[HtmlVideoEngine] Failed to resolve torrent stream:", err);
        const msg = err?.message || "Failed to resolve torrent stream";
        this.updateState({ error: msg, isBuffering: false, isPaused: true });
        throw err;
      }
    } else {
      const existingHash = getInfoHashFromStreamUrl(source);
      if (existingHash) {
        this.currentTorrentInfoHash = existingHash;
        acquireTorrentConsumer(existingHash);
      }
    }

    this.currentSource = source;
    this.currentHeaders = options?.headers || {};
    this.externalSubtitles = options?.subtitles || [];
    this.virtualTimeOffset = options?.startTime || 0;
    this.audioDelay = 0;
    this.subtitleDelay = 0;
    if (typeof options?.speed === "number" && options.speed > 0) {
      this.playbackSpeed = options.speed;
    }
    this.applyPlaybackSpeed();
    if (this.audioDelayDebounceTimer) {
      clearTimeout(this.audioDelayDebounceTimer);
      this.audioDelayDebounceTimer = null;
    }

    if (this.hlsInstance) {
      this.hlsInstance.destroy();
      this.hlsInstance = null;
    }

    this.selectedAudioIndex = null;
    const subtitleLoadRequestId = ++this.subtitleRequestId;
    this.selectedSubtitleIndex = "off";
    this.subtitleContentMap.clear();
    this.subtitleWindowContentMap.clear();
    await this.queueSubtitleRender("off", subtitleLoadRequestId, null);
    if (this.loadRequestId !== currentLoadId || this.isDestroyed) return;

    this.updateState({
      isInitialized: true,
      isBuffering: true,
      error: null,
      currentTime: this.virtualTimeOffset,
      duration: 0,
      audioDelay: 0,
      subtitleDelay: 0,
      speed: this.playbackSpeed,
    });

    if (options?.drm) {
      this.playbackMode = "direct";
      this.usesRemuxClock = false;
      this.probedDuration = 0;
      this.updateState({
        tracks: [], audioTracks: [], subtitleTracks: [], videoTracks: [], chapters: [], videoHeight: 0,
      });
      this.setExternalSubtitles(this.externalSubtitles);
      const drm = options.drm;
      let player: Awaited<ReturnType<typeof createDrmPlayer>> | undefined;
      const isCurrent = () => this.loadRequestId === currentLoadId && !this.isDestroyed;
      const reportError = () => {
        const error = "Protected playback failed. Check WebView support and the stream license.";
        this.updateState({ error, isBuffering: false, isPaused: true });
        return error;
      };
      try {
        player = await createDrmPlayer(drm, source, this.currentHeaders);
        if (!isCurrent()) {
          await player.destroy();
          return;
        }
        this.drmPlayer = player;
        player.addEventListener("error", () => {
          if (isCurrent() && this.drmPlayer === player) reportError();
        });
        await player.attach(this.video);
        if (!isCurrent()) return;
        const mimeType = /^(dash|mpd|application\/dash\+xml)$/i.test(options.streamType ?? "")
          ? "application/dash+xml"
          : hasHlsHint(source, options.streamType, this.currentHeaders)
            ? "application/x-mpegurl" : undefined;
        await player.load(source, options.startTime, mimeType);
        if (!isCurrent()) return;
        this.applyPlaybackSpeed();
        this.updateState({ isBuffering: false, error: null });
        if (this.pendingAutoplay) await this.play();
      } catch {
        if (!isCurrent()) return;
        await this.releaseDrmPlayer();
        if (isCurrent()) throw new Error(reportError());
      }
      return;
    }

    const isHls = hasHlsHint(source, options?.streamType, this.currentHeaders);

    if (isHls && Hls.isSupported()) {
      await this.startHlsStream(source, options);
      return;
    }

    try {
      const probeResult = await invoke<MediaProbeResult>("probe_media_info", {
        source,
        headers: this.currentHeaders,
      }).catch((e) => {
        console.warn("[HtmlVideoEngine] Probing failed, falling back to direct play:", e);
        return null;
      });
      if (this.loadRequestId !== currentLoadId || this.isDestroyed) return;

      if (probeResult?.format_name?.split(',').includes('hls') && Hls.isSupported()) {
        await this.startHlsStream(source, options);
        return;
      }

      let audioTracks: TrackInfo[] = [];
      let subtitleTracks: TrackInfo[] = [];
      let videoTracks: TrackInfo[] = [];
      let chapters: ChapterInfo[] = [];

      if (probeResult) {
        this.probedDuration = probeResult.duration || 0;
        this.updateState({ duration: this.probedDuration });

        videoTracks = probeResult.video_tracks.map((vt) => ({
          id: vt.index,
          type: "video",
          title: vt.title || `${vt.width || 0}x${vt.height || 0}`,
          lang: vt.language || "",
          codec: vt.codec_name || "",
          codecProfile: vt.profile,
          codecBitDepth: vt.bit_depth,
          selected: vt.index === 0,
          external: false,
          demuxW: vt.width,
          demuxH: vt.height,
        }));

        const primaryVideo = probeResult.video_tracks[0];
        if (primaryVideo?.width && primaryVideo?.height && this.jassub) {
          this.jassub.setVideoDimensions(primaryVideo.width, primaryVideo.height);
        }

        const defaultAudioIndex = Math.max(
          0,
          probeResult.audio_tracks.findIndex((at) => at.is_default),
        );
        audioTracks = probeResult.audio_tracks.map((at, idx) => ({
          id: at.index,
          type: "audio",
          title: at.title || `Audio ${idx + 1}`,
          lang: at.language || "",
          codec: at.codec_name || "",
          selected: idx === defaultAudioIndex,
          external: false,
        }));
        this.hasProbedAudioTracks = audioTracks.length > 0;

        subtitleTracks = probeResult.subtitle_tracks.map((st, idx) => ({
          id: st.index,
          type: "sub",
          title: st.title || `Subtitle ${idx + 1}`,
          lang: st.language || "",
          codec: st.codec_name || "",
          selected: false,
          external: false,
          isBitmapSub: st.is_bitmap_sub,
          is_default: st.is_default,
        }));

        if (this.externalSubtitles.length > 0) {
          const externalSubs: TrackInfo[] = this.externalSubtitles.map((sub, idx) => ({
            id: 10000 + idx,
            type: "sub",
            title: sub.title || sub.language || `Subtitle ${idx + 1}`,
            lang: sub.language || "",
            codec: "srt",
            selected: false,
            external: true,
          }));
          subtitleTracks = [...subtitleTracks, ...externalSubs];
        }

        chapters = probeResult.chapters.map((c) => ({
          title: c.title,
          time: c.start_time,
        }));

        const isLocal =
          !source.startsWith("http://") &&
          !source.startsWith("https://") &&
          !source.startsWith("asset://") &&
          !source.startsWith("blob:") &&
          !source.startsWith("magnet:");

        if (audioTracks.length === 0) {
          audioTracks = [
            {
              id: 0,
              type: "audio",
              title: "Default Audio",
              lang: "und",
              codec: "auto",
              selected: true,
              external: false,
            },
          ];
        }
        if (videoTracks.length === 0) {
          videoTracks = [
            {
              id: 0,
              type: "video",
              title: "Default Video",
              lang: "",
              codec: "auto",
              selected: true,
              external: false,
            },
          ];
        }

        const defaultAudio = audioTracks.find((t) => t.selected) || audioTracks[0];
        if (defaultAudio) {
          this.selectedAudioIndex = defaultAudio.id;
        }

        const videoSupported = isVideoCodecSupported(primaryVideo?.codec_name, primaryVideo?.profile, primaryVideo?.bit_depth) &&
          (!modernMseMime(primaryVideo?.codec_name || '', audioTracks.length > 0, primaryVideo?.profile, primaryVideo?.bit_depth) ||
            Boolean(resolveMseMimeType(primaryVideo?.codec_name || '', audioTracks.length > 0, primaryVideo?.profile, primaryVideo?.bit_depth)));
        const audioSupported = defaultAudio
          ? WEB_FRIENDLY_AUDIO_CODECS.has(defaultAudio.codec.toLowerCase())
          : true;
        const formatName = (probeResult.format_name || "").toLowerCase();
        const isMatroska =
          formatName.includes("matroska") ||
          source.toLowerCase().includes(".mkv") ||
          (this.currentHeaders["content-disposition"] || "").toLowerCase().includes(".mkv");

        const hasMultipleAudio = audioTracks.length > 1;

        const isDirectWebContainer =
          !isMatroska &&
          (formatName === "mp4" ||
            (formatName.includes("mp4") && !formatName.includes("matroska")) ||
            (formatName === "webm" && !formatName.includes("matroska")));

        const canDirectPlay =
          (isLocal && !hasMultipleAudio && !isMatroska && videoSupported && audioSupported) ||
          (!isMatroska &&
            !hasMultipleAudio &&
            isDirectWebContainer &&
            videoSupported &&
            audioSupported);

        if (canDirectPlay) {
          this.playbackMode = "direct";
        } else if (videoSupported) {
          this.playbackMode = "remux";
        } else {
          this.playbackMode = "transcode";
        }
        this.probedHasVideo = Boolean(primaryVideo);
        this.mediaSummary = [
          primaryVideo
            ? `${primaryVideo.codec_name || "?"}${primaryVideo.profile ? ` ${primaryVideo.profile}` : ""} ${primaryVideo.width || "?"}x${primaryVideo.height || "?"} ${primaryVideo.bit_depth || "?"}-bit${primaryVideo.fps ? ` ${Math.round(primaryVideo.fps)}fps` : ""}`
            : "no video",
          defaultAudio ? `audio ${defaultAudio.codec}` : "no audio",
          formatName || "unknown container",
        ].join(" / ");
        console.info(
          `[HtmlVideoEngine] Playback mode: ${this.playbackMode} (${this.mediaSummary}; video supported=${videoSupported}, audio supported=${audioSupported})`,
        );
      } else {
        const isMkv =
          source.toLowerCase().includes(".mkv") ||
          source.toLowerCase().includes("mkv") ||
          (this.currentHeaders["content-disposition"] || "").includes(".mkv");

        this.playbackMode = isMkv ? "remux" : "direct";

        videoTracks = [
          {
            id: 0,
            type: "video",
            title: "Default Video",
            lang: "",
            codec: isMkv ? "h264" : "auto",
            selected: true,
            external: false,
          },
        ];
        audioTracks = [
          {
            id: 0,
            type: "audio",
            title: "Default Audio",
            lang: "und",
            codec: isMkv ? "aac" : "auto",
            selected: true,
            external: false,
          },
        ];
        this.selectedAudioIndex = 0;

        if (this.externalSubtitles.length > 0) {
          subtitleTracks = this.externalSubtitles.map((sub, idx) => ({
            id: 10000 + idx,
            type: "sub",
            title: sub.title || sub.language || `Subtitle ${idx + 1}`,
            lang: sub.language || "",
            codec: "srt",
            selected: false,
            external: true,
          }));
        }
      }

      this.updateState({
        tracks: [...videoTracks, ...audioTracks, ...subtitleTracks],
        videoTracks,
        audioTracks,
        subtitleTracks,
        chapters,
        isInitialized: true,
      });

      await this.startStream(
        this.virtualTimeOffset,
        options?.autoPlay !== false,
      );
      if (this.loadRequestId !== currentLoadId || this.isDestroyed) return;

      if (this.pendingAutoplay) {
        await this.play().catch((e) => {
          console.warn("[HtmlVideoEngine] Autoplay prevented or delayed:", e);
          this.updateState({ isPaused: true, isBuffering: false });
        });
      }
    } catch (err: any) {
      console.warn("[HtmlVideoEngine] Playback setup error:", err);
      if (this.loadRequestId !== currentLoadId || this.isDestroyed) return;
      if (String(err?.message || err).toLowerCase().includes("superseded")) {
        // A newer load, seek, server selection, or codec fallback now owns
        // playback preparation. Supersession is expected cancellation.
        return;
      }
      if (this.usesRemuxClock) {
        this.cleanupMse();
        const message = err?.message || "Failed to prepare remux stream";
        this.updateState({ error: message, isBuffering: false, isPaused: true });
        throw err;
      }
      this.cleanupMse();
      this.setVideoSrc(source, /^https?:\/\/(127\.0\.0\.1|localhost)([:/]|$)/i.test(source));
      this.applyPlaybackSpeed();
      this.video.load();
      this.applyPlaybackSpeed();
      if (options?.autoPlay !== false) {
        await this.play().catch(() => {
          this.updateState({ isPaused: true, isBuffering: false });
        });
      }
    }
  }

  private async startHlsStream(source: string, options?: PlayerEngineOptions): Promise<void> {
    const startLoadId = this.loadRequestId;
    this.cleanupMse();
    const port = await this.getProxyPort();
    if (this.loadRequestId !== startLoadId || this.isDestroyed) return;
    const hasHeaders = Object.keys(this.currentHeaders).length > 0;

    let hlsUrl = source;
    if (hasHeaders) {
      const params = new URLSearchParams();
      params.set("url", source);
      const referer = this.currentHeaders.Referer || this.currentHeaders.referer;
      const ua = this.currentHeaders["User-Agent"] || this.currentHeaders["user-agent"];
      let origin = this.currentHeaders.Origin || this.currentHeaders.origin;
      if (!origin && referer) {
        try {
          origin = new URL(referer).origin;
        } catch {}
      }
      if (referer) params.set("referer", referer);
      if (ua) params.set("ua", ua);
      if (origin) params.set("origin", origin);
      params.set("headers", JSON.stringify(this.currentHeaders));
      hlsUrl = `http://127.0.0.1:${port}/playlist.m3u8?${params.toString()}`;
    }

    // hls.js keeps the whole played back buffer by default (backBufferLength
    // Infinity), so memory grows for the full episode. Cap it, and keep less
    // ahead on low-end devices.
    const lowEnd = isLowEndDevice();
    const hls = new Hls({
      startPosition: this.virtualTimeOffset > 0 ? this.virtualTimeOffset : -1,
      enableWorker: true,
      backBufferLength: lowEnd ? 10 : 30,
      maxBufferLength: lowEnd ? 20 : 30,
      maxMaxBufferLength: lowEnd ? 60 : 300,
      maxBufferSize: (lowEnd ? 30 : 60) * 1000 * 1000,
      // Auto quality: skip levels larger than the player on screen.
      capLevelToPlayerSize: true,
    });
    this.hlsInstance = hls;

    this.video.removeAttribute("crossorigin");
    hls.loadSource(hlsUrl);
    hls.attachMedia(this.video);
    this.applyPlaybackSpeed();

    hls.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
      this.applyPlaybackSpeed();
      this.updateState({
        isInitialized: true,
        isBuffering: false,
        duration: this.video.duration || 0,
      });

      let audioTracks: TrackInfo[] = (data.audioTracks || []).map((at, idx) => ({
        id: idx,
        type: "audio",
        title: at.name || `Audio ${idx + 1}`,
        lang: at.lang || "",
        codec: "aac",
        selected: idx === 0,
        external: false,
      }));

      if (audioTracks.length === 0) {
        audioTracks = [
          {
            id: 0,
            type: "audio",
            title: "Default Audio",
            lang: "und",
            codec: "auto",
            selected: true,
            external: false,
          },
        ];
      }

      let videoTracks: TrackInfo[] = [];
      if (data.levels && data.levels.length > 0) {
        videoTracks = data.levels.map((level, idx) => {
          const height = level.height || 0;
          const width = level.width || 0;
          // No RESOLUTION in the playlist: placeholder until the decoded
          // size is known (see fillLevelSizeFromVideo).
          const label =
            height > 0
              ? `${height}p`
              : data.levels.length === 1
                ? "Default"
                : `Level ${idx + 1}`;
          return {
            id: idx,
            type: "video",
            title: label,
            lang: "",
            codec: (level.attrs as any)?.CODECS || "auto",
            selected: hls.currentLevel === idx,
            external: false,
            demuxW: width,
            demuxH: height,
            bitrate: level.bitrate,
          };
        });
      }

      if (videoTracks.length === 0) {
        videoTracks = [
          {
            id: 0,
            type: "video",
            title: "Default Video",
            lang: "",
            codec: "auto",
            selected: true,
            external: false,
          },
        ];
      }

      const hlsSubTracks: TrackInfo[] = (data.subtitleTracks || []).map((st, idx) => ({
        id: idx,
        type: "sub",
        title: st.name || `Subtitle ${idx + 1}`,
        lang: st.lang || "",
        codec: "vtt",
        selected: false,
        external: false,
      }));

      const externalSubs: TrackInfo[] = this.externalSubtitles.map((sub, idx) => ({
        id: 10000 + idx,
        type: "sub",
        title: sub.title || sub.language || `Subtitle ${idx + 1}`,
        lang: sub.language || "",
        codec: "srt",
        selected: false,
        external: true,
      }));

      const subtitleTracks = [...hlsSubTracks, ...externalSubs];

      this.selectedAudioIndex = audioTracks[0]?.id ?? 0;

      this.updateState({
        tracks: [...videoTracks, ...audioTracks, ...subtitleTracks],
        videoTracks,
        audioTracks,
        subtitleTracks,
      });

      if (options?.autoPlay !== false) {
        this.play().catch(() => { });
      }
    });

    hls.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
      const activeLvl = hls.levels?.[data.level];
      if (activeLvl?.height) {
        this.updateState({
          videoHeight: activeLvl.height,
        });
      }
    });

    // Media playlists (no master) carry no RESOLUTION, so hls.js levels have
    // height 0. Take the size from the decoded video instead, like ExoPlayer.
    const fillLevelSizeFromVideo = () => {
      const width = this.video.videoWidth;
      const height = this.video.videoHeight;
      if (this.hlsInstance !== hls || !height) return;
      const levelIndex = hls.levels.length === 1 ? 0 : hls.currentLevel;
      const level = hls.levels[levelIndex];
      if (!level || level.height) return;
      const track = this.state.videoTracks.find((t) => t.id === levelIndex);
      if (!track || track.demuxH === height) return;
      const updated: TrackInfo = {
        ...track,
        title: `${height}p`,
        demuxW: width,
        demuxH: height,
      };
      const videoTracks = this.state.videoTracks.map((t) => (t.id === levelIndex ? updated : t));
      this.updateState({
        videoTracks,
        videoHeight: height,
        tracks: [...this.state.tracks.filter((t) => t.type !== "video"), ...videoTracks],
      });
    };
    this.video.addEventListener("resize", fillLevelSizeFromVideo);
    hls.on(Hls.Events.DESTROYING, () => {
      this.video.removeEventListener("resize", fillLevelSizeFromVideo);
    });

    // Recover in place before giving up: a dropped segment request or a
    // decode hiccup should not end playback.
    let networkRetries = 0;
    let mediaRecoveries = 0;
    hls.on(Hls.Events.FRAG_BUFFERED, () => {
      networkRetries = 0;
      mediaRecoveries = 0;
    });

    hls.on(Hls.Events.SUBTITLE_FRAG_PROCESSED, () => {
      if (this.subtitleDelay !== 0) {
        this.applyNativeTextTrackDelay();
      }
    });

    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (this.hlsInstance !== hls) return;
      if (data.fatal && data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRetries < 3) {
        networkRetries++;
        console.warn("[HtmlVideoEngine] HLS network error, retrying:", data.details);
        setTimeout(() => {
          if (this.hlsInstance === hls) hls.startLoad();
        }, 1000 * networkRetries);
        return;
      }
      if (data.fatal && data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries < 2) {
        mediaRecoveries++;
        console.warn("[HtmlVideoEngine] HLS media error, recovering:", data.details);
        if (mediaRecoveries === 2) hls.swapAudioCodec();
        hls.recoverMediaError();
        return;
      }
      if (data.fatal) {
        console.warn("[HtmlVideoEngine] HLS fatal error, trying direct HTML5 video:", data);
        hls.destroy();
        this.hlsInstance = null;
        this.setVideoSrc(source, /^https?:\/\/(127\.0\.0\.1|localhost)([:/]|$)/i.test(source));
        this.video.load();
        this.play().catch(() => { });
      }
    });
  }

  private async waitForVerifiedStreamTiming(
    port: number,
    sessionId: string,
    generation: number,
  ): Promise<void> {
    const deadline = Date.now() + 20_000;
    while (!this.isDestroyed && this.streamGeneration === generation && Date.now() < deadline) {
      if (this.timingGeneration === generation) return;
      try {
        const response = await fetch(
          `http://127.0.0.1:${port}/remux/info?session_id=${encodeURIComponent(sessionId)}&generation=${generation}`,
          { cache: "no-store" },
        );
        if (response.status === 204) {
          // FFmpeg has not published the first output timestamp yet.
        } else if (response.ok) {
          const info = (await response.json()) as RemuxStreamInfo;
          if (this.applyStreamInfo(info)) return;
        }
      } catch {
        // The stream request may not have reached the server yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 75));
    }
    if (this.streamGeneration !== generation || this.isDestroyed) {
      throw new Error("Stream restart was superseded");
    }
    throw new Error("FFmpeg did not provide verified seek timing");
  }

  private async finishRemuxPreroll(
    generation: number,
    resumeAfterPrepare: boolean,
  ): Promise<void> {
    const target = Math.max(0, this.targetMediaTime);
    this.isPreparingRemuxPreroll = true;
    this.video.muted = true;
    this.updateState({ isBuffering: true });
    if (this.jassub) this.jassub.setBuffering(true);

    try {
      if (target > 0.04) {
        const deadline = Date.now() + 5_000;
        while (
          !this.isDestroyed &&
          this.streamGeneration === generation &&
          Date.now() < deadline
        ) {
          const buffered = this.video.buffered;
          let hasTarget = false;
          for (let i = 0; i < buffered.length; i++) {
            if (buffered.start(i) <= target && buffered.end(i) >= target) {
              hasTarget = true;
              break;
            }
          }
          if (
            hasTarget ||
            (buffered.length > 0 && buffered.end(buffered.length - 1) >= target)
          ) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }

        if (this.isDestroyed || this.streamGeneration !== generation) {
          throw new Error("Remux preroll was superseded");
        }

        try {
          this.video.currentTime = target;
          const seekDeadline = Date.now() + 500;
          while (
            !this.isDestroyed &&
            this.streamGeneration === generation &&
            Math.abs(this.video.currentTime - target) > 0.1 &&
            Date.now() < seekDeadline
          ) {
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        } catch (err) {
          console.warn("[HtmlVideoEngine] Failed to seek to target media time:", err);
        }
      }

      if (!resumeAfterPrepare) {
        this.video.pause();
      } else {
        await this.video.play().catch(() => {});
      }
    } finally {
      this.video.muted = this.isUserMuted;
      this.isPreparingRemuxPreroll = false;
    }

    this.releaseFreezeFrame();
    this.updateState({
      currentTime: this.requestedStartTime,
      isBuffering: false,
      isPaused: !resumeAfterPrepare,
    });
    if (this.jassub) {
      this.jassub.setBuffering(false);
      this.updateJassubTimeOffset();
      this.jassub.renderFrame(this.video.currentTime);
    }
  }

  private async startStream(
    startTime: number,
    resumeAfterPrepare = false,
  ): Promise<void> {
    this.streamGeneration++;
    const gen = this.streamGeneration;
    const oldSessionId = this.sessionId;
    this.sessionId = `stream-${Date.now()}-${gen}-${Math.floor(Math.random() * 10000)}`;
    const streamSessionId = this.sessionId;
    this.requestedStartTime = startTime;
    this.sourceReferencePTS = Number.NaN;
    this.outputReferencePTS = Number.NaN;
    this.timelineOffset = startTime;
    this.targetMediaTime = 0;
    this.timingGeneration = -1;
    this.updateJassubTimeOffset();

    const port = await this.getProxyPort();
    if (oldSessionId) {
      fetch(`http://127.0.0.1:${port}/remux/cancel?session_id=${encodeURIComponent(oldSessionId)}`).catch(() => {});
    }

    const isLocal =
      !this.currentSource.startsWith("http://") &&
      !this.currentSource.startsWith("https://") &&
      !this.currentSource.startsWith("asset://") &&
      !this.currentSource.startsWith("blob:") &&
      !this.currentSource.startsWith("magnet:");

    const hasHeaders = Object.keys(this.currentHeaders).length > 0;

    if (this.playbackMode === "direct" && this.audioDelay === 0) {
      if (isLocal) {
        this.cleanupMse();
        this.usesRemuxClock = false;
        this.captureFreezeFrame();
        this.setVideoSrc(`http://127.0.0.1:${port}/file?path=${encodeURIComponent(this.currentSource)}`, true);
        if (startTime > 0) {
          this.video.currentTime = startTime;
        }
        this.applyPlaybackSpeed();
        this.video.load();
        this.applyPlaybackSpeed();
        return;
      } else if (!hasHeaders) {
        this.cleanupMse();
        this.usesRemuxClock = false;
        this.captureFreezeFrame();
        if (isTauriRuntime() && settingsStorage.isAmbientVideoEnabled() && port && this.isRemoteSource()) {
          const directParams = new URLSearchParams();
          directParams.set("url", this.currentSource);
          this.setVideoSrc(`http://127.0.0.1:${port}/source?${directParams.toString()}`, true);
        } else {
          const isLoopback = /^https?:\/\/(127\.0\.0\.1|localhost)([:/]|$)/i.test(this.currentSource);
          this.setVideoSrc(this.currentSource, isLoopback);
        }
        if (startTime > 0) {
          this.video.currentTime = startTime;
        }
        this.applyPlaybackSpeed();
        this.video.load();
        this.applyPlaybackSpeed();
        return;
      } else {
        // Route direct-play HTTP streams with custom headers through the byte-preserving
        // /source proxy so native Range buffering & instant in-cache seeking work without FFmpeg.
        this.cleanupMse();
        this.usesRemuxClock = false;
        this.captureFreezeFrame();
        const directParams = new URLSearchParams();
        directParams.set("url", this.currentSource);
        directParams.set("headers", JSON.stringify(this.currentHeaders));
        this.setVideoSrc(`http://127.0.0.1:${port}/source?${directParams.toString()}`, true);
        if (startTime > 0) {
          this.video.currentTime = startTime;
        }
        this.applyPlaybackSpeed();
        this.video.load();
        this.applyPlaybackSpeed();
        return;
      }
    }

    this.usesRemuxClock = true;

    const params = new URLSearchParams();
    params.set("url", this.currentSource);
    params.set("mode", this.playbackMode === "direct" ? "remux" : this.playbackMode);
    params.set("session_id", streamSessionId);
    params.set("generation", String(this.streamGeneration));

    if (startTime > 0) {
      params.set("start", startTime.toFixed(3));
    }

    if (this.audioDelay !== 0) {
      params.set("audio_delay", String(this.audioDelay));
    }

    if (this.selectedAudioIndex !== null) {
      params.set("audio_index", String(this.selectedAudioIndex));
    }

    const selectedAudio = this.state.audioTracks.find(
      (t) => t.id === this.selectedAudioIndex,
    );
    if (selectedAudio?.codec) {
      params.set("audio_codec", selectedAudio.codec);
    }

    const selectedVideo = this.state.videoTracks.find(
      (t) => t.id === this.selectedVideoIndex,
    ) || this.state.videoTracks[0];
    if (selectedVideo?.codec) {
      params.set("video_codec", selectedVideo.codec);
    }

    if (this.selectedVideoIndex !== null) {
      params.set("video_index", String(this.selectedVideoIndex));
    }

    const referer = this.currentHeaders.Referer || this.currentHeaders.referer;
    const ua = this.currentHeaders["User-Agent"] || this.currentHeaders["user-agent"];
    let origin = this.currentHeaders.Origin || this.currentHeaders.origin;
    if (!origin && referer) {
      try {
        origin = new URL(referer).origin;
      } catch {}
    }

    if (referer) {
      params.set("referer", referer);
    }
    if (ua) {
      params.set("ua", ua);
    }
    if (origin) {
      params.set("origin", origin);
    }
    params.set("headers", JSON.stringify(this.currentHeaders));

    this.isPreparingRemuxPreroll = false;
    this.captureFreezeFrame();
    const streamUrl = `http://127.0.0.1:${port}/remux?${params.toString()}`;

    if (!resumeAfterPrepare) this.video.muted = true;

    const useMse = typeof window !== "undefined" && Boolean(window.MediaSource);
    if (useMse) {
      await this.startMseStream(streamUrl, gen);
      this.applyPlaybackSpeed();
    } else {
      this.cleanupMse();
      this.setVideoSrc(streamUrl, true);
      this.video.preload = "auto";
      this.applyPlaybackSpeed();
      this.video.load();
      this.applyPlaybackSpeed();
      void this.video.play().catch((error) => {
        console.debug("[HtmlVideoEngine] Initial media request is pending:", error);
      });
    }

    try {
      await this.waitForVerifiedStreamTiming(port, streamSessionId, gen);
      this.applyPlaybackSpeed();
      this.video.muted = this.isUserMuted;
      void this.refreshEmbeddedSubtitleWindow(this.requestedStartTime, gen);
      if (this.isPreparingRemuxPreroll && this.targetMediaTime > 0.05) {
        await this.finishRemuxPreroll(gen, resumeAfterPrepare);
        this.applyPlaybackSpeed();
      } else {
        this.isPreparingRemuxPreroll = false;
        if (!resumeAfterPrepare) this.video.pause();
        this.releaseFreezeFrame();
        this.applyPlaybackSpeed();
      }
    } catch (error) {
      this.video.muted = this.isUserMuted;
      this.isPreparingRemuxPreroll = false;
      this.releaseFreezeFrame();
      throw error;
    }
  }

  public async play(): Promise<void> {
    this.pendingAutoplay = false;
    this.applyPlaybackSpeed();
    this.updateState({ isPaused: false });
    try {
      await this.video.play();
      this.applyPlaybackSpeed();
    } catch (err: any) {
      if (err?.name !== "AbortError") {
        console.warn("[HtmlVideoEngine] video.play() rejected:", err);
        this.updateState({ isPaused: true, isBuffering: false });
      }
    }
  }

  public pause(): void {
    this.pendingAutoplay = false;
    this.video.pause();
    this.updateState({ isPaused: true, isBuffering: false });
  }

  public async seek(time: number): Promise<void> {
    const clamped = Math.max(0, Math.min(time, this.state.duration || time));
    const currentSeekGen = ++this.seekGeneration;

    this.isSeeking = true;
    if (this.seekSafetyTimer) {
      clearTimeout(this.seekSafetyTimer);
    }
    this.seekSafetyTimer = setTimeout(() => {
      if (this.seekGeneration === currentSeekGen) {
        this.isSeeking = false;
        this.seekSafetyTimer = null;
        this.updateState({ isBuffering: false });
      }
    }, this.usesRemuxClock ? 8000 : 1500);

    if (this.hlsInstance || (this.playbackMode === "direct" && !this.usesRemuxClock)) {
      this.video.currentTime = clamped;
      this.applyPlaybackSpeed();
      this.updateState({ currentTime: clamped });
      return;
    }

    // Preserve pre-buffered MSE / remux cache when seeking within an already-buffered range!
    if (
      this.usesRemuxClock &&
      this.timingGeneration === this.streamGeneration &&
      Number.isFinite(this.timelineOffset) &&
      !this.isPreparingRemuxPreroll
    ) {
      const mediaTarget = clamped - this.timelineOffset;
      const buffered = this.video.buffered;
      if (mediaTarget >= 0 && buffered && buffered.length > 0) {
        for (let i = 0; i < buffered.length; i++) {
          const rangeStart = buffered.start(i);
          const rangeEnd = buffered.end(i);
          if (mediaTarget >= rangeStart - 0.1 && mediaTarget <= rangeEnd - 0.35) {
            const safeMediaTarget = Math.max(rangeStart, mediaTarget);
            this.video.currentTime = safeMediaTarget;
            this.applyPlaybackSpeed();
            this.updateState({ currentTime: clamped });
            if (this.jassub) {
              this.updateJassubTimeOffset();
              this.jassub.renderFrame(safeMediaTarget);
            }
            return;
          }
        }
      }
    }

    // Resume-position restoration can seek before the first play() completes.
    const wasPlaying = this.pendingAutoplay || (!this.video.paused && !this.state.isPaused);
    this.updateState({ currentTime: clamped });

    try {
      await this.startStream(clamped, wasPlaying);
    } catch (e: any) {
      if (!String(e?.message || e).includes("superseded")) {
        console.error("[HtmlVideoEngine] Seek startStream error:", e);
      }
    }

    if (this.seekGeneration !== currentSeekGen || this.isDestroyed) {
      return;
    }

    if (this.seekSafetyTimer) {
      clearTimeout(this.seekSafetyTimer);
      this.seekSafetyTimer = null;
    }
    this.isSeeking = false;
    this.applyPlaybackSpeed();

    if (wasPlaying) {
      await this.play().catch(() => { });
    } else {
      this.updateState({ isBuffering: false, isPaused: true, currentTime: clamped });
    }
    this.applyPlaybackSpeed();
  }

  public setVolume(volume: number): void {
    const clamped = Math.max(0, Math.min(volume, 100));
    this.video.volume = clamped / 100;
    this.isUserMuted = clamped === 0;
    if (!this.isPreparingRemuxPreroll) {
      this.video.muted = this.isUserMuted;
    }
  }

  public setMuted(muted: boolean): void {
    this.isUserMuted = muted;
    if (!this.isPreparingRemuxPreroll) {
      this.video.muted = muted;
    }
  }

  public setSpeed(speed: number): void {
    const clamped = Math.min(4, Math.max(0.25, Math.round(speed * 100) / 100));
    this.playbackSpeed = clamped;
    this.applyPlaybackSpeed();
    this.updateState({ speed: clamped });
  }

  public async selectTrack(
    type: "aid" | "sid" | "vid",
    id: number | "no" | "auto",
  ): Promise<void> {
    if (type === "aid") {
      if (typeof id === "number") {
        if (
          this.selectedAudioIndex === id &&
          this.state.audioTracks.some((t) => t.id === id && t.selected)
        ) {
          return;
        }

        if (this.hlsInstance) {
          this.hlsInstance.audioTrack = id;
          this.selectedAudioIndex = id;
          const updated = this.state.audioTracks.map((t) => ({
            ...t,
            selected: t.id === id,
          }));
          this.updateState({ audioTracks: updated });
          return;
        }

        const vAudioTracks = (this.video as any).audioTracks;
        if (!this.hasProbedAudioTracks && vAudioTracks && vAudioTracks.length > 0 && id >= 0 && id < vAudioTracks.length) {
          for (let i = 0; i < vAudioTracks.length; i++) {
            vAudioTracks[i].enabled = i === id;
          }
        }

        this.selectedAudioIndex = id;
        const updated = this.state.audioTracks.map((t) => ({
          ...t,
          selected: t.id === id,
        }));
        this.updateState({ audioTracks: updated });

        if (this.playbackMode === "direct" && id === this.state.audioTracks[0]?.id) {
          return;
        }

        if (this.playbackMode === "direct" && id !== this.state.audioTracks[0]?.id) {
          this.playbackMode = "remux";
        }

        const currentPos = this.state.currentTime;
        const wasPlaying = this.pendingAutoplay || !this.video.paused || !this.state.isPaused;
        await this.startStream(currentPos, wasPlaying);
        if (wasPlaying) {
          await this.play();
        }
      }
    } else if (type === "sid") {
      this.subtitleRequestId++;
      const currentReqId = this.subtitleRequestId;

      if (id === "no" || id === "auto" || id === undefined) {
        this.selectedSubtitleIndex = "off";
        const updated = this.state.subtitleTracks.map((t) => ({
          ...t,
          selected: false,
        }));
        this.updateState({ subtitleTracks: updated });
        if (this.hlsInstance) {
          this.hlsInstance.subtitleTrack = -1;
          this.hlsInstance.subtitleDisplay = false;
        }
        if (this.video && (this.video as any).textTracks) {
          for (let i = 0; i < (this.video as any).textTracks.length; i++) {
            (this.video as any).textTracks[i].mode = "disabled";
          }
        }
        await this.queueSubtitleRender("off", currentReqId, null);
      } else if (typeof id === "number") {
        this.selectedSubtitleIndex = id;
        const updated = this.state.subtitleTracks.map((t) => ({
          ...t,
          selected: t.id === id,
        }));
        this.updateState({ subtitleTracks: updated });

        if (this.hlsInstance && id < 10000) {
          this.hlsInstance.subtitleTrack = id;
          this.hlsInstance.subtitleDisplay = true;
          if (this.jassub) {
            await this.jassub.clearTrack();
          }
          if (this.video && (this.video as any).textTracks) {
            for (let i = 0; i < (this.video as any).textTracks.length; i++) {
              (this.video as any).textTracks[i].mode =
                i === id ? "showing" : "disabled";
            }
            if (this.subtitleDelay !== 0) {
              this.applyNativeTextTrackDelay();
            }
          }
          return;
        }

        await this.queueSubtitleRender(id, currentReqId, null);

        if (id >= 10000 && id < 20000) {
          const extSub = this.externalSubtitles[id - 10000];
          const rawSubUrl = extSub?.url || extSub?.uri;
          if (rawSubUrl) {
            try {
              let text = this.subtitleContentMap.get(id);
              if (!text) {
                let fetchUrl = rawSubUrl;
                let subHeaders: Record<string, string> = { ...this.currentHeaders };

                if (fetchUrl.startsWith("file://")) {
                  fetchUrl = fetchUrl.replace(/^file:\/\//, "");
                }

                if (fetchUrl.startsWith("http://") || fetchUrl.startsWith("https://")) {
                  if (
                    !subHeaders["Referer"] &&
                    !subHeaders["referer"] &&
                    this.currentHeaders["Referer"]
                  ) {
                    subHeaders["Referer"] = this.currentHeaders["Referer"];
                  }
                  if (!subHeaders["User-Agent"] && !subHeaders["user-agent"]) {
                    subHeaders["User-Agent"] =
                      this.currentHeaders["User-Agent"] ||
                      this.currentHeaders["user-agent"] ||
                      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36";
                  }
                  const ref = subHeaders["Referer"] || subHeaders["referer"];
                  if (ref && !subHeaders["Origin"] && !subHeaders["origin"]) {
                    try {
                      subHeaders["Origin"] = new URL(ref).origin;
                    } catch {}
                  }

                  const subEncoding = settingsStorage.getSubtitleEncoding();
                  try {
                    const { fetch: tauriFetch } = await import("@tauri-apps/plugin-http");
                    const response = await tauriFetch(fetchUrl, {
                      headers: subHeaders,
                    });
                    if (response.ok) {
                      const raw = await response.arrayBuffer();
                      text = decodeSubtitleBytes(
                        raw,
                        subEncoding,
                        response.headers.get("content-type"),
                      );
                    }
                  } catch (e) {
                    console.warn("[HtmlVideoEngine] tauriFetch failed for subtitle:", e);
                  }

                  if (
                    !text ||
                    (!text.includes("-->") &&
                      !text.includes("[Script Info]") &&
                      !text.includes("Dialogue:"))
                  ) {
                    try {
                      const response = await fetch(fetchUrl, {
                        headers: subHeaders,
                      });
                      if (response.ok) {
                        const raw = await response.arrayBuffer();
                        text = decodeSubtitleBytes(
                          raw,
                          subEncoding,
                          response.headers.get("content-type"),
                        );
                      }
                    } catch {}
                  }
                } else {
                  const subEncoding = settingsStorage.getSubtitleEncoding();
                  try {
                    const { readFile } = await import("@tauri-apps/plugin-fs");
                    const raw = await readFile(fetchUrl);
                    text = decodeSubtitleBytes(raw, subEncoding);
                  } catch {
                    const response = await fetch(rawSubUrl);
                    const raw = await response.arrayBuffer();
                    text = decodeSubtitleBytes(
                      raw,
                      subEncoding,
                      response.headers.get("content-type"),
                    );
                  }
                }

                if (
                  text &&
                  (text.includes("-->") ||
                    text.includes("[Script Info]") ||
                    text.includes("Dialogue:"))
                ) {
                  this.subtitleContentMap.set(id, text);
                }
              }

              if (
                this.subtitleRequestId === currentReqId &&
                this.selectedSubtitleIndex === id &&
                text &&
                text.trim() &&
                this.jassub
              ) {
                if (this.hlsInstance) {
                  this.hlsInstance.subtitleTrack = -1;
                }
                await this.queueSubtitleRender(id, currentReqId, text);
              }
            } catch (err) {
              console.warn("[HtmlVideoEngine] Failed to load external subtitle track:", err);
            }
          }
          return;
        }

        if (id >= 20000) {
          const cachedText = this.subtitleContentMap.get(id);
          if (
            this.subtitleRequestId === currentReqId &&
            this.selectedSubtitleIndex === id &&
            cachedText &&
            this.jassub
          ) {
            await this.queueSubtitleRender(id, currentReqId, cachedText);
          }
          return;
        }

        try {
          console.warn("[SubDebug] Starting extraction for track", id, "source:", this.currentSource?.substring(0, 80));
          this.subtitleRollingEnd = null;
          this.subtitleRollingRetryAt = 0;
          const previousWindow = this.subtitleWindowContentMap.get(id);
          if (previousWindow && previousWindow.includes("-->")) {
            await this.queueSubtitleRender(id, currentReqId, previousWindow);
          }
          const windowText = await invoke<string>("extract_subtitle_window", {
            source: this.currentSource,
            trackIndex: id,
            startTime: this.state.currentTime,
            headers: this.currentHeaders,
          }).catch((error) => {
            console.warn(
              "[HtmlVideoEngine] Fast subtitle-window extraction failed:",
              error,
            );
            return "";
          });
          if (
            windowText &&
            windowText.includes("-->") &&
            this.subtitleRequestId === currentReqId &&
            this.selectedSubtitleIndex === id
          ) {
            this.subtitleWindowContentMap.set(id, windowText);
            this.subtitleContentMap.set(id, windowText);
            this.subtitleRollingEnd = lastCueEndSeconds(windowText);
            await this.queueSubtitleRender(id, currentReqId, windowText);
          }

          // Remote source: a full extraction reads the whole file (tens of GB
          // for a 4K MKV) next to playback and holds one of the server's
          // connections. Rolling windows ahead of the playhead are used
          // instead (maybeExtendSubtitleWindow).
          if (this.isRemoteSource()) {
            if (this.subtitleRollingEnd === null) {
              this.subtitleRollingEnd = this.state.currentTime;
            }
            return;
          }

          // Only start the complete extraction after the current-time window
          // is rendered. Running both FFmpeg reads together makes remote MKV
          // track switching slow and unreliable.
          void invoke<string>("extract_subtitles", {
            source: this.currentSource,
            trackIndex: id,
            headers: this.currentHeaders,
          })
            .then(async (subText) => {
              if (
                this.subtitleRequestId !== currentReqId ||
                this.selectedSubtitleIndex !== id ||
                !subText ||
                !subText.includes("-->")
              ) {
                return;
              }
              const currentWindow = this.subtitleWindowContentMap.get(id) || "";
              if (currentWindow) {
                // Progressive events will eventually deliver the completed
                // file. Keep the working current-time window until then.
                return;
              }
              const displayText = mergeSrtContent(subText, currentWindow);
              this.subtitleContentMap.set(id, displayText);
              await this.queueSubtitleRender(id, currentReqId, displayText);
            })
            .catch((error) => {
              console.warn(
                "[HtmlVideoEngine] Full subtitle extraction failed:",
                error,
              );
            });
        } catch (err) {
          console.warn("[HtmlVideoEngine] Failed to extract subtitle track:", err);
        }
      }
    } else if (type === "vid") {
      if (this.hlsInstance) {
        const targetLevel =
          id === "auto" || id === "no" || id === undefined
            ? -1
            : typeof id === "number"
            ? id
            : -1;
        this.hlsInstance.currentLevel = targetLevel;
        this.selectedVideoIndex = targetLevel;
        const updatedVideoTracks = this.state.videoTracks.map((t) => ({
          ...t,
          selected: targetLevel >= 0 && t.id === targetLevel,
        }));
        this.updateState({
          videoTracks: updatedVideoTracks,
          tracks: [
            ...updatedVideoTracks,
            ...this.state.audioTracks,
            ...this.state.subtitleTracks,
          ],
        });
        return;
      }
      if (typeof id === "number") {
        this.selectedVideoIndex = id;
        const currentPos = this.state.currentTime;
        const wasPlaying = !this.video.paused || !this.state.isPaused;
        await this.startStream(currentPos, wasPlaying);
        if (wasPlaying) {
          await this.video.play().catch(() => { });
        }
      }
    }
  }

  public async addSubtitleFile(path: string, title?: string): Promise<void> {
    try {
      let text = "";
      let fetchUrl = path;
      if (fetchUrl.startsWith("file://")) {
        fetchUrl = fetchUrl.replace(/^file:\/\//, "");
      }
      const subEncoding = settingsStorage.getSubtitleEncoding();
      if (fetchUrl.startsWith("http://") || fetchUrl.startsWith("https://")) {
        try {
          const { fetch: tauriFetch } = await import("@tauri-apps/plugin-http");
          const response = await tauriFetch(fetchUrl);
          const raw = await response.arrayBuffer();
          text = decodeSubtitleBytes(raw, subEncoding, response.headers.get("content-type"));
        } catch {
          const response = await fetch(fetchUrl);
          const raw = await response.arrayBuffer();
          text = decodeSubtitleBytes(raw, subEncoding, response.headers.get("content-type"));
        }
      } else {
        try {
          const { readFile } = await import("@tauri-apps/plugin-fs");
          const raw = await readFile(fetchUrl);
          text = decodeSubtitleBytes(raw, subEncoding);
        } catch {
          const response = await fetch(path);
          const raw = await response.arrayBuffer();
          text = decodeSubtitleBytes(raw, subEncoding, response.headers.get("content-type"));
        }
      }

      if (!text || !text.trim()) {
        console.warn("[HtmlVideoEngine] Subtitle content is empty:", path);
        return;
      }

      const newId = 20000 + Math.floor(Math.random() * 10000);
      this.subtitleContentMap.set(newId, text);
      const currentReqId = ++this.subtitleRequestId;
      this.selectedSubtitleIndex = newId;
      await this.queueSubtitleRender(newId, currentReqId, text);

      const filename = path.split("/").pop()?.split("\\").pop() || "External Subtitle";
      const newTrack: TrackInfo = {
        id: newId,
        type: "sub",
        title: title || filename,
        lang: "ext",
        codec: "ass",
        selected: true,
        external: true,
      };

      const updated = this.state.subtitleTracks.map((t) => ({
        ...t,
        selected: false,
      }));
      this.updateState({
        subtitleTracks: [...updated, newTrack],
        tracks: [
          ...this.state.tracks.filter((t) => t.type !== "sub"),
          ...updated,
          newTrack,
        ],
      });
    } catch (e) {
      console.warn("[HtmlVideoEngine] Failed to load external subtitle file:", e);
    }
  }

  public setExternalSubtitles(
    subs: { url?: string; uri?: string; language?: string; title?: string }[],
  ): void {
    if (!subs || subs.length === 0) return;
    const seen = new Set<string>();
    const unique = subs.filter((s) => {
      const u = s.url || s.uri;
      if (!u || seen.has(u)) return false;
      seen.add(u);
      return true;
    });
    this.externalSubtitles = unique;

    const extTracks: TrackInfo[] = unique.map((sub, idx) => ({
      id: 10000 + idx,
      type: "sub",
      title: sub.title || sub.language || `Subtitle ${idx + 1}`,
      lang: sub.language || "",
      codec: "srt",
      selected: this.selectedSubtitleIndex === 10000 + idx,
      external: true,
    }));

    const existingOtherTracks = this.state.subtitleTracks.filter(
      (t) => t.id < 10000 || t.id >= 20000,
    );

    const merged = [...existingOtherTracks, ...extTracks];
    this.updateState({
      subtitleTracks: merged,
      tracks: [
        ...this.state.tracks.filter((t) => t.type !== "sub"),
        ...merged,
      ],
    });
  }

  public setAudioDelay(delayMs: number): void {
    if (this.isDestroyed || this.hlsInstance || this.drmPlayer) return;
    if (this.audioDelay === delayMs) return;
    this.audioDelay = delayMs;
    this.updateState({ audioDelay: delayMs });

    if (this.playbackMode === "direct" && delayMs !== 0) {
      this.playbackMode = "remux";
    }

    if (this.audioDelayDebounceTimer) {
      clearTimeout(this.audioDelayDebounceTimer);
    }

    this.audioDelayDebounceTimer = setTimeout(async () => {
      this.audioDelayDebounceTimer = null;
      if (this.isDestroyed || this.hlsInstance || this.drmPlayer) return;
      const currentPos = this.state.currentTime;
      const wasPlaying = !this.video.paused || !this.state.isPaused;
      try {
        await this.startStream(currentPos, wasPlaying);
        if (wasPlaying && !this.isDestroyed) {
          await this.video.play().catch(() => { });
        }
      } catch (err: any) {
        if (!String(err?.message || err).toLowerCase().includes("superseded")) {
          console.warn("[HtmlVideoEngine] Audio delay restart failed:", err);
        }
      }
    }, 250);
  }

  public setSubtitleDelay(delayMs: number): void {
    if (this.subtitleDelay === delayMs) return;
    this.subtitleDelay = delayMs;
    this.updateState({ subtitleDelay: delayMs });
    this.updateJassubTimeOffset();
    this.applyNativeTextTrackDelay();
  }

  public async updateSubtitleSettings(): Promise<void> {
    if (this.jassub) {
      await this.jassub.updateSubtitleSettings();
    }
  }

  public destroy(): void {
    this.pendingAutoplay = false;
    if (this.playbackCheckTimer) clearTimeout(this.playbackCheckTimer);
    this.playbackCheckTimer = null;
    this.isDestroyed = true;
    void this.releaseDrmPlayer();
    this.videoEventController.abort();
    this.listeners.clear();
    this.subtitleContentMap.clear();
    this.subtitleWindowContentMap.clear();

    if (this.seekSafetyTimer) {
      clearTimeout(this.seekSafetyTimer);
      this.seekSafetyTimer = null;
    }

    if (this.audioDelayDebounceTimer) {
      clearTimeout(this.audioDelayDebounceTimer);
      this.audioDelayDebounceTimer = null;
    }

    if (this.hlsInstance) {
      this.hlsInstance.destroy();
      this.hlsInstance = null;
    }

    if (this.proxyPort && this.sessionId) {
      fetch(
        `http://127.0.0.1:${this.proxyPort}/remux/cancel?session_id=${encodeURIComponent(this.sessionId)}`,
        { keepalive: true },
      ).catch(() => {});
    }

    if (this.currentSource) {
      invoke("cancel_subtitle_extractions", { source: this.currentSource }).catch(() => {});
    } else {
      invoke("cancel_subtitle_extractions", { source: null }).catch(() => {});
    }

    if (this.unlistenSubtitles) {
      this.unlistenSubtitles();
      this.unlistenSubtitles = null;
    }

    if (this.unlistenStreamInfo) {
      this.unlistenStreamInfo();
      this.unlistenStreamInfo = null;
    }

    if (this.jassub) {
      this.jassub.destroy();
      this.jassub = null;
    }

    if (this.freezeCanvas) {
      this.freezeCanvas.remove();
      this.freezeCanvas = null;
    }

    this.cleanupMse();
    this.video.pause();
    this.video.muted = false;
    this.isUserMuted = false;
    this.video.removeAttribute("src");
    this.video.load();

    if (this.currentTorrentInfoHash) {
      const infoHash = this.currentTorrentInfoHash;
      this.currentTorrentInfoHash = null;
      deleteTorrentStream(infoHash).catch((err) => {
        console.warn("[HtmlVideoEngine] Failed to delete torrent stream on destroy:", err);
      });
    }
  }
}
