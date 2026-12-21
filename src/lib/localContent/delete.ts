import type { QueryClient } from "@tanstack/react-query";
import { cacheStorage } from "../storage";
import useLocalContentStore from "../zustand/localContentStore";
import { deleteLocalVideoFile } from "./files";
import { forgetLocalImports } from "./forget";
import { localContentLink } from "./library";

export type LocalFileDeleter = (path: string, rootFolder: string) => Promise<void>;

/** Delete only indexed regular video files inside the imported folder, never directories. */
export async function deleteLocalEpisodes(
  titleId: string,
  uris: string[],
  queryClient?: QueryClient,
  deleteFile: LocalFileDeleter = deleteLocalVideoFile,
): Promise<void> {
  const failed: string[] = [];
  for (const uri of new Set(uris)) {
    const store = useLocalContentStore.getState();
    const current = store.titles.find((title) => title.id === titleId);
    if (!current || !current.episodes.some((episode) => episode.uri === uri)) continue;

    try {
      await deleteFile(uri, current.folderUri);
      cacheStorage.delete(uri);

      // Re-read current state after IO so concurrent metadata or episode edits survive.
      const latestStore = useLocalContentStore.getState();
      const latest = latestStore.titles.find((title) => title.id === titleId);
      if (!latest) continue;
      const episodes = latest.episodes.filter((episode) => episode.uri !== uri);
      if (episodes.length > 0) {
        const playback = latest.playback?.episodeUri === uri ? undefined : latest.playback;
        latestStore.saveTitles([{ ...latest, episodes, playback }]);
        latestStore.bumpProgressRevision();
      } else {
        forgetLocalImports(new Set([localContentLink(latest.id)]), queryClient);
      }
    } catch {
      failed.push(uri);
    }
  }

  if (failed.length > 0) {
    throw new Error(
      `Could not delete ${failed.length} video file(s). Check drive and folder access and try again. Files that could not be deleted remain listed.`,
    );
  }
}
