import { create } from "zustand";
import {isTauriRuntime} from "../../platform/host";
import { persist } from "zustand/middleware";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { documentDir, join } from "@tauri-apps/api/path";
import { settingsStorage } from "../storage/SettingsStorage";
import type { SkipInterval } from "../providers/types";
import { parseDownloadRanges } from "../downloadSegmentMap";
import { useDownloadConnectionsStore } from "./downloadConnectionsStore";
import { decodeSubtitleBytes } from "../player/subtitleEncoding";
import { episodeTargetFromMetadata, pickVideoFileIndex } from "../player/episodeFile";
import {
  ensureTorrentApiPort,
  isTorrentUrl,
} from "../services/torrentStreamService";
import { ensureTorrentEnabled } from "./torrentConsentStore";

export interface DownloadItem {
  id: string;
  title: string; // Main title for movies, or full messy title
  showName?: string; // The clean Series/Movie name (e.g. House of the Dragon)
  episodeName?: string; // The original episode title
  seasonTitle?: string; // e.g. "Season 3"
  episodeIndex?: number;
  type: "movie" | "series";
  imdbId?: string;
  url: string;
  poster?: string;
  background?: string;
  synopsis?: string;
  provider?: string;
  server?: string;
  infoUrl?: string;
  sourceLink?: string;
  headers?: Record<string, string>;
  subtitles?: { url: string; language: string; format?: string }[];
  videoType?: string | null;
  isSubtitle?: boolean;
  isTorrent?: boolean;
  torrentInfoHash?: string;
  filePath: string;
  baseDir?: string;
  totalBytes: number;
  downloadedBytes: number;
  speed: number;
  status: "queued" | "downloading" | "paused" | "completed" | "error";
  error?: string;
  createdAt?: number;
  updatedAt?: number;
  completedAt?: number;
  skip?: SkipInterval[];
}

export const isSubtitleDownloadItem = (
  item?: Partial<DownloadItem> | null,
): boolean => {
  if (!item) return false;
  if (item.isSubtitle) return true;
  if (item.id && item.id.includes("_subtitle_")) return true;
  if (item.server === "Subtitle") return true;
  const vt = (item.videoType || "").toLowerCase();
  if (
    vt === "vtt" ||
    vt === "srt" ||
    vt === "subtitle" ||
    vt.includes("vtt") ||
    vt.includes("srt")
  ) {
    return true;
  }
  if (item.filePath?.endsWith(".vtt") || item.filePath?.endsWith(".srt")) {
    return true;
  }
  return false;
};

export const isVideoDownloadItem = (
  item?: Partial<DownloadItem> | null,
): item is DownloadItem => {
  if (!item) return false;
  return !isSubtitleDownloadItem(item);
};

interface DownloadState {
  downloads: Record<string, DownloadItem>;
  addDownload: (
    item: Omit<
      DownloadItem,
      "status" | "downloadedBytes" | "totalBytes" | "speed" | "filePath"
    >,
  ) => Promise<void>;
  pauseDownload: (id: string) => Promise<void>;
  resumeDownload: (id: string) => Promise<void>;
  startNow: (id: string) => Promise<void>;
  scheduleDownloads: () => void;
  cancelDownload: (id: string) => Promise<void>;
  removeDownload: (id: string) => Promise<void>;
  updateProgress: (
    id: string,
    downloaded: number,
    total: number,
    speed: number,
  ) => void;
  markCompleted: (id: string) => void;
  markError: (id: string, error?: string) => void;
}

const getDownloadBaseDir = async () => {
  const configured = settingsStorage.getDownloadLocation();
  return configured === "vega"
    ? join(await documentDir(), "VegaDownloads")
    : configured;
};

const ACTIVE_DOWNLOAD_STATUSES = new Set(["downloading"]);

const shortPathHash = (value: string) => {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
};

const safePathSegment = (value: string, maxLength: number) => {
  const normalized = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\\/:*?"<>|\x00-\x1f\x7f-\x9f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\.+$/g, "")
    .trim() || "media";
  if (normalized.length <= maxLength) return normalized;
  const suffix = shortPathHash(value);
  return `${normalized.slice(0, maxLength - suffix.length - 1)}_${suffix}`;
};

export const useDownloadStore = create<DownloadState>()(
  persist(
    (set, get) => {
      const startDownloadItem = async (id: string) => {
        const item = get().downloads[id];
        if (!item || item.status !== "queued") return;

        set((state) => ({
          downloads: {
            ...state.downloads,
            [id]: {
              ...state.downloads[id],
              status: "downloading",
              updatedAt: Date.now(),
            },
          },
        }));

        try {
          const baseDir = item.baseDir || (await getDownloadBaseDir());

          const isSubtitle =
            item.isSubtitle ||
            item.id.includes("_subtitle_") ||
            item.videoType === "vtt" ||
            item.videoType === "srt";

          if (isSubtitle) {
            const { fetch } = await import("@tauri-apps/plugin-http");
            const response = await fetch(item.url, {
              headers: item.headers,
            });
            if (!response.ok) throw new Error("Failed to download subtitle");
            const raw = await response.arrayBuffer();
            const content = decodeSubtitleBytes(
              raw,
              settingsStorage.getSubtitleEncoding(),
              response.headers.get("content-type"),
            );
            await invoke("save_subtitle", {
              baseDir,
              path: item.filePath,
              content,
            });
            set((state) => ({
              downloads: {
                ...state.downloads,
                [id]: {
                  ...state.downloads[id],
                  status: "completed",
                  downloadedBytes: content.length,
                  totalBytes: content.length,
                  completedAt: Date.now(),
                  updatedAt: Date.now(),
                },
              },
            }));
            scheduleDownloads();
            return;
          }

          if (item.isTorrent) {
            const apiPort = await ensureTorrentApiPort();
            const { fetch } = await import("@tauri-apps/plugin-http");
            const res = await fetch(
              `http://127.0.0.1:${apiPort}/torrents?output_folder=${encodeURIComponent(item.filePath)}&overwrite=true`,
              { method: "POST", body: item.url },
            );
            if (!res.ok) throw new Error("Failed to add torrent to librqbit");
            const data = await res.json();
            if (data?.details?.info_hash) {
              set((state) => ({
                downloads: {
                  ...state.downloads,
                  [id]: {
                    ...state.downloads[id],
                    torrentInfoHash: data.details.info_hash,
                  },
                },
              }));
            }
          } else {
            await invoke("start_download", {
              id,
              url: item.url,
              baseDir,
              filePath: item.filePath,
              headers: item.headers || null,
              videoType:
                item.videoType || (item.url.includes(".m3u8") ? "m3u8" : null),
              connections: settingsStorage.getDownloadConnections(),
            });
          }
        } catch (e: any) {
          console.error("Failed to start download:", e);
          const errorMsg =
            typeof e === "string" ? e : e?.message || "Failed to start download";
          get().markError(id, errorMsg);
        }
      };

      const scheduleDownloads = () => {
        const torrentEnabled = settingsStorage.isTorrentEnabled();
        const downloads = Object.values(get().downloads);
        const activeCount = downloads.filter((item) =>
          ACTIVE_DOWNLOAD_STATUSES.has(item.status),
        ).length;
        const available = Math.max(
          settingsStorage.getDownloadConcurrency() - activeCount,
          0,
        );
        downloads
          .filter(
            (item) =>
              item.status === "queued" && (torrentEnabled || !item.isTorrent),
          )
          .sort(
            (left, right) =>
              (left.createdAt || 0) - (right.createdAt || 0) ||
              left.id.localeCompare(right.id),
          )
          .slice(0, available)
          .forEach((item) => {
            startDownloadItem(item.id).catch(() => undefined);
          });
      };

      return {
        downloads: {},

        addDownload: async (item) => {
          const id = item.id;
          const now = Date.now();

          // Determine save path
          const baseDir = await getDownloadBaseDir();

          const cleanName = item.showName || item.title;
          const safeTitle = safePathSegment(cleanName, 64);

          // Always create a folder for the show/movie
          const safeDir = await join(baseDir, safeTitle);
          const safeSeason = item.seasonTitle
            ? safePathSegment(item.seasonTitle, 48)
            : undefined;
          let filePath;
          const isTorrent = Boolean(
            item.isTorrent ||
              item.videoType === "torrent" ||
              isTorrentUrl(item.url),
          );

          const groupDir = safeSeason
            ? await join(safeDir, safeSeason)
            : safeDir;

          const isSubtitle =
            item.isSubtitle ||
            item.id.includes("_subtitle_") ||
            item.videoType === "vtt" ||
            item.videoType === "srt";

          if (isSubtitle) {
            const ext =
              item.videoType?.includes("vtt") || item.url.includes(".vtt")
                ? "vtt"
                : "srt";
            const subTitle = item.id.includes("_subtitle_")
              ? item.id.split("_subtitle_")[1]
              : item.title;
            const videoBase = item.episodeName
              ? safePathSegment(item.episodeName, 72)
              : safeTitle;
            const subBase = `${videoBase}.${safePathSegment(subTitle, 40)}`;
            filePath = await join(groupDir, `${subBase}.${ext}`);
          } else if (isTorrent) {
            filePath = groupDir; // Each dropdown group gets its own torrent directory.
          } else if (item.episodeName) {
            const itemFile = safePathSegment(item.episodeName, 72);
            filePath = await join(groupDir, `${itemFile}.mp4`);
          } else {
            filePath = await join(groupDir, `${safeTitle}.mp4`);
          }

          const newItem: DownloadItem = {
            ...item,
            isTorrent,
            filePath,
            baseDir,
            status: "queued",
            downloadedBytes: 0,
            totalBytes: 0,
            speed: 0,
            createdAt: now,
            updatedAt: now,
          };

          set((state) => ({
            downloads: { ...state.downloads, [id]: newItem },
          }));

          scheduleDownloads();
        },

        scheduleDownloads,

        pauseDownload: async (id) => {
          const item = get().downloads[id];
          if (!item) return;

          set((state) => ({
            downloads: {
              ...state.downloads,
              [id]: { ...state.downloads[id], status: "paused", speed: 0 },
            },
          }));

          if (item.isTorrent && item.torrentInfoHash && settingsStorage.isTorrentEnabled()) {
            const apiPort = await ensureTorrentApiPort();
            const { fetch } = await import("@tauri-apps/plugin-http");
            await fetch(
              `http://127.0.0.1:${apiPort}/torrents/${item.torrentInfoHash}/pause`,
              { method: "POST" },
            );
          } else if (!item.isTorrent) {
            await invoke("pause_download", { id });
          }
          scheduleDownloads();
        },

        resumeDownload: async (id) => {
          const item = get().downloads[id];
          if (!item) return;

          if (item.isTorrent && !settingsStorage.isTorrentEnabled()) {
            const allowed = await ensureTorrentEnabled("download");
            if (!allowed) return;
          }

          const isSubtitle =
            item.isSubtitle ||
            item.id.includes("_subtitle_") ||
            item.videoType === "vtt" ||
            item.videoType === "srt";

          if (isSubtitle || (item.isTorrent && !item.torrentInfoHash)) {
            await startDownloadItem(id);
            return;
          }

          set((state) => ({
            downloads: {
              ...state.downloads,
              [id]: {
                ...state.downloads[id],
                status: "downloading",
                error: undefined,
                updatedAt: Date.now(),
              },
            },
          }));

          try {
            const baseDir = item.baseDir || (await getDownloadBaseDir());
            if (item.isTorrent && item.torrentInfoHash) {
              const apiPort = await ensureTorrentApiPort();
              const { fetch } = await import("@tauri-apps/plugin-http");
              const startRes = await fetch(
                `http://127.0.0.1:${apiPort}/torrents/${item.torrentInfoHash}/start`,
                { method: "POST" },
              );
              if (!startRes.ok) {
                const readdRes = await fetch(
                  `http://127.0.0.1:${apiPort}/torrents?output_folder=${encodeURIComponent(item.filePath)}&overwrite=true`,
                  { method: "POST", body: item.url },
                );
                if (!readdRes.ok) {
                  throw new Error("Failed to resume torrent in librqbit");
                }
                const data = await readdRes.json().catch(() => null);
                if (data?.details?.info_hash) {
                  set((state) => ({
                    downloads: {
                      ...state.downloads,
                      [id]: {
                        ...state.downloads[id],
                        torrentInfoHash: data.details.info_hash,
                      },
                    },
                  }));
                }
              }
            } else if (!item.isTorrent) {
              await invoke("start_download", {
                id,
                url: item.url,
                baseDir,
                filePath: item.filePath,
                headers: item.headers || null,
                videoType:
                  item.videoType ||
                  (item.url.includes(".m3u8") ? "m3u8" : null),
                connections: settingsStorage.getDownloadConnections(),
              });
            }
          } catch (e: any) {
            console.error("Failed to resume download:", e);
            const errorMsg =
              typeof e === "string" ? e : e?.message || "Failed to resume download";
            get().markError(id, errorMsg);
          }
        },

        startNow: async (id) => {
          const item = get().downloads[id];
          if (!item) return;
          if (item.isTorrent && !settingsStorage.isTorrentEnabled()) {
            const allowed = await ensureTorrentEnabled("download");
            if (!allowed) return;
          }
          if (item.status === "paused" || item.status === "error") {
            set((state) => ({
              downloads: {
                ...state.downloads,
                [id]: {
                  ...state.downloads[id],
                  status: "queued",
                  error: undefined,
                  updatedAt: Date.now(),
                },
              },
            }));
          }
          await startDownloadItem(id);
        },

        cancelDownload: async (id) => {
          const currentDownloads = get().downloads;
          const item = currentDownloads[id];

          const isSub = item ? isSubtitleDownloadItem(item) : id.includes("_subtitle_");
          const keysToDelete = new Set<string>();
          keysToDelete.add(id);

          if (!isSub) {
            // Main video/episode deleted -> also delete associated subtitles
            Object.entries(currentDownloads).forEach(([subId, subItem]) => {
              if (
                subId.startsWith(`${id}_subtitle_`) ||
                (item &&
                  isSubtitleDownloadItem(subItem) &&
                  subItem.infoUrl === item.infoUrl &&
                  subItem.sourceLink === item.sourceLink)
              ) {
                keysToDelete.add(subId);
              }
            });
          }

          for (const key of keysToDelete) {
            const target = currentDownloads[key];
            if (!target) continue;
            const baseDir = target.baseDir || (await getDownloadBaseDir());

            try {
              if (target.isTorrent && target.torrentInfoHash && settingsStorage.isTorrentEnabled()) {
                const apiPort = await ensureTorrentApiPort();
                const { fetch } = await import("@tauri-apps/plugin-http");
                await fetch(
                  `http://127.0.0.1:${apiPort}/torrents/${target.torrentInfoHash}/delete`,
                  { method: "POST" },
                );
              } else if (!target.isTorrent) {
                await invoke("cancel_download", {
                  id: target.id,
                  filePath: target.filePath,
                  baseDir,
                });
              }
            } catch (e) {
              console.error("Failed to cancel download:", e);
            }
          }

          set((state) => {
            const next = { ...state.downloads };
            keysToDelete.forEach((key) => {
              delete next[key];
            });
            return { downloads: next };
          });
          scheduleDownloads();
        },

        removeDownload: async (id) => {
          const currentDownloads = get().downloads;
          const item = currentDownloads[id];
          const isSub = item ? isSubtitleDownloadItem(item) : id.includes("_subtitle_");
          const keysToDelete = new Set<string>();
          keysToDelete.add(id);

          if (!isSub) {
            Object.entries(currentDownloads).forEach(([subId, subItem]) => {
              if (
                subId.startsWith(`${id}_subtitle_`) ||
                (item &&
                  isSubtitleDownloadItem(subItem) &&
                  subItem.infoUrl === item.infoUrl &&
                  subItem.sourceLink === item.sourceLink)
              ) {
                keysToDelete.add(subId);
              }
            });
          }

          set((state) => {
            const next = { ...state.downloads };
            keysToDelete.forEach((key) => {
              delete next[key];
            });
            return { downloads: next };
          });
        },

        updateProgress: (id, downloaded, total, speed) => {
          set((state) => {
            const item = state.downloads[id];
            if (!item || item.status !== "downloading") return state;
            return {
              downloads: {
                ...state.downloads,
                [id]: {
                  ...item,
                  downloadedBytes: downloaded,
                  totalBytes: total,
                  speed,
                },
              },
            };
          });
        },

        markCompleted: (id) => {
          set((state) => {
            const item = state.downloads[id];
            if (!item) return state;
            return {
              downloads: {
                ...state.downloads,
                [id]: {
                  ...item,
                  status: "completed",
                  error: undefined,
                  speed: 0,
                  downloadedBytes: item.totalBytes,
                  completedAt: Date.now(),
                  updatedAt: Date.now(),
                },
              },
            };
          });
          scheduleDownloads();
        },

        markError: (id, error) => {
          set((state) => {
            const item = state.downloads[id];
            if (!item) return state;
            return {
              downloads: {
                ...state.downloads,
                [id]: {
                  ...item,
                  status: "error",
                  error: error || item.error || "Download failed",
                  speed: 0,
                  updatedAt: Date.now(),
                },
              },
            };
          });
          scheduleDownloads();
        },
      };
    },
    {
      name: "vega-downloads-storage",
    },
  ),
);

let initialized = false;
export function initDownloadListeners() {
  if (!isTauriRuntime()) return;
  if (initialized) return;
  initialized = true;

  // Sync download progress to the OS taskbar/dock
  import("../utils/taskbarProgress").then(({ updateTaskbarProgress }) => {
    useDownloadStore.subscribe((state) => {
      updateTaskbarProgress(state.downloads);
    });
    updateTaskbarProgress(useDownloadStore.getState().downloads);
  });

  listen("download-progress", (event: any) => {
    const { id, downloaded, total, speed, details } = event.payload;
    useDownloadStore.getState().updateProgress(id, downloaded, total, speed);
    if (details) {
      useDownloadConnectionsStore.getState().setDetails(id, {
        ranges: parseDownloadRanges(details.ranges),
        connections: details.connections ?? 0,
        connectionLimit: details.connectionLimit ?? 0,
      });
    }
  });

  listen("download-complete", (event: any) => {
    // Check if the payload is an object (new format) or a string (old format fallback)
    const payload = event.payload;
    const id = typeof payload === "string" ? payload : payload.id;

    // If we have a final_path from the backend, update the state
    if (typeof payload === "object" && payload.final_path) {
      useDownloadStore.setState((state) => {
        const item = state.downloads[id];
        if (!item) return state;
        return {
          downloads: {
            ...state.downloads,
            [id]: { ...item, filePath: payload.final_path },
          },
        };
      });
    }

    useDownloadStore.getState().markCompleted(id);
    useDownloadConnectionsStore.getState().clearDetails(id);
  });

  useDownloadStore.setState((state) => ({
    downloads: Object.fromEntries(
      Object.entries(state.downloads).map(([id, item]) => [
        id,
        item.status === "downloading"
          ? { ...item, status: "queued" as const, speed: 0 }
          : item,
      ]),
    ),
  }));
  useDownloadStore.getState().scheduleDownloads();

  // Start polling loop for torrents
  startTorrentPolling();
}

let torrentPollingIntervalId: ReturnType<typeof setInterval> | null = null;
let torrentStartupPausedRestored = false;

export async function startTorrentPolling() {
  if (!isTauriRuntime() || !settingsStorage.isTorrentEnabled()) {
    return;
  }
  const { fetch } = await import("@tauri-apps/plugin-http");

  // Re-add paused torrents because the scheduler handles queued items.
  if (!torrentStartupPausedRestored) {
    const downloads = useDownloadStore.getState().downloads;
    const pausedTorrents = Object.entries(downloads).filter(
      ([, item]) => item.isTorrent && item.status === "paused",
    );
    if (pausedTorrents.length > 0) {
      let apiPort = 0;
      try {
        apiPort = await ensureTorrentApiPort();
      } catch (e) {
        console.error("Failed to get torrent port for downloads:", e);
        return;
      }
      torrentStartupPausedRestored = true;
      for (const [id, item] of pausedTorrents) {
        try {
          const res = await fetch(
            `http://127.0.0.1:${apiPort}/torrents?output_folder=${encodeURIComponent(item.filePath)}&overwrite=true&paused=true`,
            {
              method: "POST",
              body: item.url,
            },
          );
          if (res.ok) {
            const data = await res.json();
            if (data?.details?.info_hash) {
              useDownloadStore.setState((s) => ({
                downloads: {
                  ...s.downloads,
                  [id]: {
                    ...s.downloads[id],
                    torrentInfoHash: data.details.info_hash,
                  },
                },
              }));
            }
          }
        } catch (e) {
          console.error("Failed to re-add torrent on startup:", e);
        }
      }
    } else {
      torrentStartupPausedRestored = true;
    }
  }

  if (torrentPollingIntervalId !== null) {
    return;
  }

  // Polling loop
  torrentPollingIntervalId = setInterval(async () => {
    if (!isTauriRuntime() || !settingsStorage.isTorrentEnabled()) {
      return;
    }
    try {
      const currentState = useDownloadStore.getState();
      const activeTorrents = Object.values(currentState.downloads).filter(
        (d) =>
          d.isTorrent &&
          ["downloading"].includes(d.status) &&
          d.torrentInfoHash,
      );

      if (activeTorrents.length > 0) {
        const apiPort = await ensureTorrentApiPort();
        const res = await fetch(
          `http://127.0.0.1:${apiPort}/torrents?with_stats=true`,
        );
        if (res.ok) {
          const data = await res.json();
          if (data && data.torrents) {
            for (const active of activeTorrents) {
              const torrentDetails = data.torrents.find(
                (t: any) =>
                  t.info_hash?.toLowerCase() ===
                  active.torrentInfoHash?.toLowerCase(),
              );
              if (torrentDetails && torrentDetails.stats) {
                const stats = torrentDetails.stats;
                const downloaded = stats.progress_bytes || 0;
                const total = stats.total_bytes || 0;
                const speedMbps = stats.live?.download_speed?.mbps || 0;
                const speed = speedMbps * 1024 * 1024; // convert MB/s to B/s

                currentState.updateProgress(
                  active.id,
                  downloaded,
                  total,
                  speed,
                );

                // Stop seeding and complete if fully downloaded
                if (
                  total > 0 &&
                  downloaded >= total &&
                  active.status !== "completed"
                ) {
                  await fetch(
                    `http://127.0.0.1:${apiPort}/torrents/${active.torrentInfoHash}/pause`,
                    { method: "POST" },
                  );
                  let resolvedFilePath = active.filePath;
                  try {
                    const detailRes = await fetch(
                      `http://127.0.0.1:${apiPort}/torrents/${active.torrentInfoHash}`,
                    );
                    if (detailRes.ok) {
                      const detail = await detailRes.json();
                      const files = Array.isArray(detail?.files) ? detail.files : [];
                      if (files.length > 0) {
                        const fileList = files.map((f: any, idx: number) => ({
                          index: typeof f.index === "number" ? f.index : idx,
                          name: f.name || "",
                          path: typeof f.path === "string" ? f.path : f.name,
                          size: f.length || 0,
                        }));
                        const target = episodeTargetFromMetadata(
                          active.sourceLink,
                          active.episodeName || active.title,
                          active.seasonTitle,
                        );
                        const pickedIndex = pickVideoFileIndex(fileList, target);
                        const picked =
                          files.find(
                            (f: any, idx: number) =>
                              (typeof f.index === "number" ? f.index : idx) === pickedIndex,
                          ) || files[pickedIndex];
                        const relName = picked?.name || picked?.path;
                        if (typeof relName === "string" && relName.trim()) {
                          resolvedFilePath = await join(active.filePath, relName);
                        }
                      }
                    }
                  } catch {
                    // Keep existing filePath if torrent details lookup fails
                  }
                  if (resolvedFilePath !== active.filePath) {
                    useDownloadStore.setState((state) => {
                      const existing = state.downloads[active.id];
                      if (!existing) return state;
                      return {
                        downloads: {
                          ...state.downloads,
                          [active.id]: {
                            ...existing,
                            filePath: resolvedFilePath,
                          },
                        },
                      };
                    });
                  }
                  currentState.markCompleted(active.id);
                }
              }
            }
          }
        }
      }
    } catch (e) {
      // Ignore polling errors
    }
  }, 2000);
}
