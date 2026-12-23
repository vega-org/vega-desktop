import type { StreamDrm } from "../providers/types";

export interface TrackInfo {
  id: number;
  type: "video" | "audio" | "sub";
  title: string;
  lang: string;
  codec: string;
  codecProfile?: string;
  codecBitDepth?: number;
  selected: boolean;
  external: boolean;
  isBitmapSub?: boolean;
  is_default?: boolean;
  pendingQuality?: boolean;
  demuxW?: number;
  demuxH?: number;
}

export interface ChapterInfo {
  title: string;
  time: number;
}

export type MpvTrack = TrackInfo;
export type MpvChapter = ChapterInfo;

export interface PlayerEngineState {
  isInitialized: boolean;
  isPaused: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  speed: number;
  isBuffering: boolean;
  cacheDuration: number;
  tracks: TrackInfo[];
  audioTracks: TrackInfo[];
  subtitleTracks: TrackInfo[];
  videoTracks: TrackInfo[];
  chapters: ChapterInfo[];
  videoHeight: number;
  error: string | null;
  audioDelay?: number;
  subtitleDelay?: number;
  isLive?: boolean;
  isSeekable?: boolean;
  liveEdge?: number;
  isEnded?: boolean;
  supportsAudioDelay?: boolean;
}

export interface TorrentEpisodeMetadata {
  episodeLink?: string;
  episodeTitle?: string;
  seasonTitle?: string;
}

export interface PlayerEngineOptions {
  drm?: StreamDrm;
  headers?: Record<string, string>;
  streamType?: string;
  startTime?: number;
  autoPlay?: boolean;
  audioIndex?: number;
  subtitleIndex?: number | "off";
  subtitles?: { url?: string; uri?: string; language?: string; title?: string }[];
  speed?: number;
  localBaseDir?: string;
  torrentEpisode?: TorrentEpisodeMetadata;
}

export interface PlayerEngine {
  readonly state: PlayerEngineState;
  readonly source?: string;
  readonly headers?: Record<string, string>;
  subscribe(listener: (state: PlayerEngineState) => void): () => void;
  load(source: string, options?: PlayerEngineOptions): Promise<void>;
  play(): Promise<void>;
  pause(): void;
  seek(time: number): Promise<void>;
  setVolume(volume: number): void;
  setSpeed(speed: number): void;
  selectTrack(type: "aid" | "sid" | "vid", id: number | "no" | "auto"): Promise<void>;
  addSubtitleFile?(path: string, title?: string): Promise<void>;
  setExternalSubtitles?(subs: { url?: string; uri?: string; language?: string; title?: string }[]): void;
  setAudioDelay?(delayMs: number): Promise<void> | void;
  setSubtitleDelay?(delayMs: number): Promise<void> | void;
  updateSubtitleSettings?(): Promise<void> | void;
  setProperty?(property:string,value:unknown):Promise<void>|void;
  destroy(): void;
}

export type ExternalSubtitleSource = NonNullable<PlayerEngineOptions["subtitles"]>[number];

/** Concatenates subtitle lists, dropping entries without a URL and duplicates. */
export function mergeExternalSubtitles(
  ...lists: (ExternalSubtitleSource[] | null | undefined)[]
): ExternalSubtitleSource[] {
  const seen = new Set<string>();
  const merged: ExternalSubtitleSource[] = [];
  for (const list of lists) {
    for (const sub of list || []) {
      const url = sub?.uri || sub?.url;
      if (!url || seen.has(url)) continue;
      seen.add(url);
      merged.push(sub);
    }
  }
  return merged;
}
