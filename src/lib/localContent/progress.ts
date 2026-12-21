import { cacheStorage, settingsStorage } from "../storage";
import useLocalContentStore from "../zustand/localContentStore";
import type { LocalTitle } from "./model";

export function readLocalProgress(uri: string): {
  position: number;
  duration: number;
} {
  try {
    const progress = JSON.parse(cacheStorage.getString(uri) || "null") as {
      position?: unknown;
      duration?: unknown;
    } | null;
    if (
      progress &&
      typeof progress.position === "number" &&
      typeof progress.duration === "number" &&
      Number.isFinite(progress.position) &&
      Number.isFinite(progress.duration) &&
      progress.duration > 0
    ) {
      return { position: progress.position, duration: progress.duration };
    }
  } catch {
    // Ignore malformed local progress.
  }
  return { position: 0, duration: 0 };
}

export function isLocalEpisodeWatched(
  uri: string,
  thresholdFraction = settingsStorage.getWatchedFraction(),
): boolean {
  const { position, duration } = readLocalProgress(uri);
  return duration > 0 && position / duration > thresholdFraction;
}

/** Imported file URIs stay on this device; do not send them to provider sync. */
export function markLocalEpisodesWatched(
  title: LocalTitle,
  uris: string[],
  watched: boolean,
): void {
  const valid = new Set(title.episodes.map((episode) => episode.uri));
  const targets = [...new Set(uris)].filter((uri) => valid.has(uri));
  if (!targets.length) return;

  const store = useLocalContentStore.getState();
  if (watched) {
    const serialized = JSON.stringify({ position: 1, duration: 1 });
    for (const uri of targets) {
      cacheStorage.setString(uri, serialized);
    }
    store.savePlayback(title.id, targets[targets.length - 1], 1, 1);
  } else {
    for (const uri of targets) {
      cacheStorage.delete(uri);
    }
    const latest = store.titles.find((item) => item.id === title.id);
    if (latest?.playback && targets.includes(latest.playback.episodeUri)) {
      store.resetPlayback(title.id);
    }
  }
  store.bumpProgressRevision();
}
