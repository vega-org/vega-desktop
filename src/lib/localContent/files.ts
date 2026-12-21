import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type { LocalEntry } from "./model";

export interface LocalPathStatus {
  folderAccessible: boolean;
  missingFiles: string[];
  folderError?: string | null;
}

export const listLocalFolder = (path: string) =>
  invoke<LocalEntry[]>("list_local_directory", { path });

export const checkLocalPaths = (folder: string, files: string[]) =>
  invoke<LocalPathStatus>("check_local_paths", { folder, files });

export const deleteLocalVideoFile = (path: string, rootFolder: string) =>
  invoke<void>("delete_local_video_file", { path, rootFolder });

export async function pickLocalFolder() {
  const path = await open({
    directory: true,
    multiple: false,
    title: "Import local content",
  });
  if (!path || Array.isArray(path)) return null;
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return { uri: path, name: parts[parts.length - 1] || path };
}
