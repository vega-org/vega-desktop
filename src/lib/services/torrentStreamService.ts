import { invoke } from "@tauri-apps/api/core";
import {isTauriRuntime} from "../../platform/host";
import { settingsStorage } from "../storage/SettingsStorage";
import {
  episodeTargetFromMetadata,
  pickVideoFileIndex,
  type EpisodeTarget,
} from "../player/episodeFile";

export class TorrentDisabledError extends Error {
  constructor(message = "P2P torrenting is disabled in Settings.") {
    super(message);
    this.name = "TorrentDisabledError";
  }
}

export function isTorrentUrl(url?: string | null): boolean {
  if (!url) return false;
  const trimmed = url.trim().toLowerCase();
  return trimmed.startsWith("magnet:") || /\.torrent(?:[?#]|$)/.test(trimmed);
}

export function isTorrentStream(
  stream?: { link?: string | null; type?: string | null } | null,
): boolean {
  return stream?.type === "torrent" || isTorrentUrl(stream?.link);
}

export function extractInfoHash(url?: string | null): string | null {
  if (!url) return null;
  const match = url.match(/urn:btih:([a-zA-Z0-9]+)/i);
  return match ? match[1].toLowerCase() : null;
}

export interface ResolveTorrentOptions {
  signal?: AbortSignal;
  onProgress?: (msg: string) => void;
  timeoutMs?: number;
  episodeTarget?: EpisodeTarget;
  episodeLink?: string;
  episodeTitle?: string;
  seasonTitle?: string;
}

export interface TorrentStreamResult {
  streamUrl: string;
  infoHash: string;
}

const activeStreamTorrents = new Map<string, number>();
let syncConfigChain: Promise<number | null> = Promise.resolve(null);

export function syncTorrentConfig(): Promise<number | null> {
  if (!isTauriRuntime()) {
    return Promise.resolve(null);
  }
  const run = async (): Promise<number | null> => {
    const enabled = settingsStorage.isTorrentEnabled();
    const disableUpload = !settingsStorage.isTorrentSeedingEnabled();
    return invoke<number | null>("set_torrent_config", {
      enabled,
      disableUpload,
    });
  };
  const next = syncConfigChain.then(run, run);
  syncConfigChain = next.catch(() => null);
  return next;
}

export async function ensureTorrentApiPort(): Promise<number> {
  if (!isTauriRuntime()) {
    throw new Error("Torrent playback requires the desktop app.");
  }
  if (!settingsStorage.isTorrentEnabled()) {
    throw new TorrentDisabledError();
  }
  const configuredPort = await syncTorrentConfig();
  if (typeof configuredPort === "number" && configuredPort > 0) {
    return configuredPort;
  }
  return invoke<number>("get_torrent_api_port");
}

export function acquireTorrentConsumer(infoHash?: string | null): void {
  if (!infoHash) return;
  const key = infoHash.toLowerCase();
  activeStreamTorrents.set(key, (activeStreamTorrents.get(key) || 0) + 1);
}

export function getInfoHashFromStreamUrl(streamUrl?: string | null): string | null {
  if (!streamUrl) return null;
  const match = streamUrl.match(/\/torrents\/([a-zA-Z0-9]+)\/stream\//i);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Resolves a magnet URL or .torrent into a local HTTP streaming URL served by librqbit.
 */
export async function resolveTorrentStream(
  torrentUrl: string,
  options?: ResolveTorrentOptions,
): Promise<TorrentStreamResult> {
  if (!isTorrentUrl(torrentUrl)) {
    return { streamUrl: torrentUrl, infoHash: "" };
  }
  if (!isTauriRuntime()) throw new Error("Torrent playback requires the desktop app.");

  const timeoutMs = options?.timeoutMs || 45_000;
  const signal = options?.signal;
  options?.onProgress?.("Connecting to torrent network...");

  const apiPort = await ensureTorrentApiPort();

  // 1. Add torrent to librqbit session
  const addRes = await fetch(`http://127.0.0.1:${apiPort}/torrents?overwrite=true`, {
    method: "POST",
    body: torrentUrl,
    signal,
  });

  if (!addRes.ok) {
    const errText = await addRes.text().catch(() => "");
    throw new Error(`Failed to add torrent to librqbit: ${errText || addRes.statusText}`);
  }

  const data = await addRes.json();
  const infoHash =
    data.details?.info_hash || extractInfoHash(torrentUrl) || (data.id !== undefined ? String(data.id) : null);

  if (!infoHash) {
    throw new Error("Failed to determine torrent info hash");
  }

  options?.onProgress?.("Waiting for torrent peers and metadata...");

  // 2. Poll until torrent is active (live or paused) and files metadata is populated
  const startTime = Date.now();
  let torrentDetails: any = data.details;

  while (Date.now() - startTime < timeoutMs) {
    if (signal?.aborted) {
      throw new Error("Torrent stream resolution aborted");
    }

    try {
      const statsRes = await fetch(
        `http://127.0.0.1:${apiPort}/torrents/${infoHash}/stats/v1`,
        { signal },
      );

      if (statsRes.ok) {
        const stats = await statsRes.json();
        if (stats.state === "live" || stats.state === "paused") {
          // Verify we have file metadata
          if (!torrentDetails?.files || torrentDetails.files.length === 0) {
            const detailRes = await fetch(
              `http://127.0.0.1:${apiPort}/torrents/${infoHash}`,
              { signal },
            ).catch(() => null);

            if (detailRes?.ok) {
              const fullDetails = await detailRes.json();
              if (fullDetails?.files && fullDetails.files.length > 0) {
                torrentDetails = fullDetails;
                break;
              }
            }
          } else {
            break;
          }
        }
      }
    } catch (e: any) {
      if (signal?.aborted) throw e;
    }

    await new Promise((r) => setTimeout(r, 600));
  }

  // 3. Fallback check for files from /torrents/{infoHash}
  if (!torrentDetails?.files || torrentDetails.files.length === 0) {
    const detailRes = await fetch(
      `http://127.0.0.1:${apiPort}/torrents/${infoHash}`,
      { signal },
    ).catch(() => null);

    if (detailRes?.ok) {
      const fullDetails = await detailRes.json();
      if (fullDetails?.files && fullDetails.files.length > 0) {
        torrentDetails = fullDetails;
      }
    }
  }

  const files: Array<{ name: string; length?: number; [key: string]: any }> =
    torrentDetails?.files || [];

  if (files.length === 0) {
    throw new Error(
      "Torrent metadata timeout: could not retrieve file list from peers. Try another source.",
    );
  }

  // 4. Select the best media file (matching episode in season packs, else largest video)
  const target =
    options?.episodeTarget ||
    episodeTargetFromMetadata(
      options?.episodeLink,
      options?.episodeTitle,
      options?.seasonTitle,
    );
  const torrentFiles = files.map((f, idx) => ({
    index: typeof f.index === "number" ? f.index : idx,
    name: f.name || "",
    path: typeof f.path === "string" ? f.path : f.name,
    size: f.length || 0,
  }));
  const bestIndex = pickVideoFileIndex(torrentFiles, target);
  const bestFileName =
    files.find((f, idx) => (typeof f.index === "number" ? f.index : idx) === bestIndex)
      ?.name ||
    files[bestIndex]?.name ||
    "";

  const rawName = bestFileName || "";
  const baseName = rawName.substring(
    Math.max(rawName.lastIndexOf("/"), rawName.lastIndexOf("\\")) + 1,
  );
  const nameSuffix = baseName ? `/${encodeURIComponent(baseName)}` : "";

  acquireTorrentConsumer(infoHash);

  return {
    streamUrl: `http://127.0.0.1:${apiPort}/torrents/${infoHash}/stream/${bestIndex}${nameSuffix}`,
    infoHash,
  };
}

/**
 * Resolves a magnet URL or .torrent into a local HTTP streaming URL served by librqbit.
 */
export async function resolveTorrentStreamUrl(
  torrentUrl: string,
  options?: ResolveTorrentOptions,
): Promise<string> {
  if (!isTorrentUrl(torrentUrl)) {
    return torrentUrl;
  }
  const result = await resolveTorrentStream(torrentUrl, options);
  return result.streamUrl;
}

/**
 * Pauses or cleans up an active streaming torrent in librqbit.
 */
export async function pauseTorrentStream(infoHash: string): Promise<void> {
  if (!isTauriRuntime() || !settingsStorage.isTorrentEnabled()) return;
  try {
    const apiPort = await ensureTorrentApiPort();
    await fetch(`http://127.0.0.1:${apiPort}/torrents/${infoHash}/pause`, {
      method: "POST",
    });
  } catch {}
}

/**
 * Deletes a torrent stream and removes downloaded files from disk via librqbit.
 * Verifies that the torrent is not a saved item in user's downloads before deleting.
 */
export async function deleteTorrentStream(
  infoHash: string,
  options?: { force?: boolean },
): Promise<void> {
  if (!infoHash) return;
  const normalizedHash = infoHash.toLowerCase();
  if (options?.force) {
    activeStreamTorrents.delete(normalizedHash);
  } else {
    const remaining = (activeStreamTorrents.get(normalizedHash) || 0) - 1;
    if (remaining > 0) {
      activeStreamTorrents.set(normalizedHash, remaining);
      return;
    }
    activeStreamTorrents.delete(normalizedHash);
  }

  try {
    const { useDownloadStore } = await import("../zustand/downloadStore");
    const downloads = useDownloadStore.getState().downloads || {};
    const isSavedOrActiveDownload = Object.values(downloads).some(
      (item) =>
        item?.isTorrent &&
        item.torrentInfoHash?.toLowerCase() === normalizedHash &&
        item.status !== "error",
    );

    if (isSavedOrActiveDownload || !isTauriRuntime() || !settingsStorage.isTorrentEnabled()) {
      return;
    }

    const apiPort = await ensureTorrentApiPort();
    await fetch(
      `http://127.0.0.1:${apiPort}/torrents/${encodeURIComponent(infoHash)}/delete`,
      {
        method: "POST",
        keepalive: true,
      },
    );
  } catch (e) {
    console.warn("[torrentStreamService] Failed to delete torrent stream:", e);
  }
}

/**
 * Cleans up all active streaming torrents and deletes downloaded cache files.
 */
export async function cleanupAllStreamTorrents(): Promise<void> {
  const hashes = Array.from(activeStreamTorrents.keys());
  for (const hash of hashes) {
    await deleteTorrentStream(hash, { force: true }).catch(() => {});
  }
}
