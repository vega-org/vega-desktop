import { invoke } from "@tauri-apps/api/core";
import { documentDir, join } from "@tauri-apps/api/path";
import { settingsStorage } from "../storage";
import { parseSyncManifest, type VegaSyncManifest } from "./manifest";

export const getDesktopSyncRoot = async (): Promise<string> => {
  const configured = settingsStorage.getDownloadLocation();
  return configured === "vega"
    ? join(await documentDir(), "VegaDownloads")
    : configured;
};

export const readDesktopSyncManifests = async (
  baseDir: string,
): Promise<VegaSyncManifest[]> => {
  const { legacy, snapshots } = await invoke<{
    legacy: string[];
    snapshots: VegaSyncManifest[];
  }>("read_sync_manifests", { baseDir });
  const legacyManifests = legacy
    .map(parseSyncManifest)
    .filter((manifest): manifest is VegaSyncManifest => manifest !== null);
  return [...legacyManifests, ...snapshots];
};

export const writeDesktopSyncManifest = async (
  baseDir: string,
  manifest: VegaSyncManifest,
): Promise<void> => {
  await invoke("write_sync_manifest", {
    baseDir,
    snapshot: manifest,
  });
};

export const resolveDesktopSyncFile = async (
  baseDir: string,
  relativePath: string,
): Promise<string | null> => {
  const resolved = await invoke<string | null>("resolve_sync_media_path", {
    baseDir,
    relativePath,
  });
  if (resolved) {
    return resolved;
  }
  const segments = relativePath.replace(/\\/g, "/").split("/").filter(Boolean);
  const fileName = segments.pop();
  if (!fileName) {
    return null;
  }
  if (segments.length > 1) {
    const legacyShowFile = await invoke<string | null>(
      "resolve_sync_media_path",
      {
        baseDir,
        relativePath: [segments[0], fileName].join("/"),
      },
    );
    if (legacyShowFile) {
      return legacyShowFile;
    }
  }
  return invoke<string | null>("resolve_sync_media_path", {
    baseDir,
    relativePath: fileName,
  });
};

export const getDesktopRelativePath = (
  baseDir: string,
  filePath: string,
): string | null => {
  const normalizedBase = baseDir.replace(/\\/g, "/").replace(/\/+$/, "");
  const normalizedFile = filePath.replace(/\\/g, "/");
  const prefix = `${normalizedBase}/`;
  if (normalizedFile.toLowerCase().startsWith(prefix.toLowerCase())) {
    return normalizedFile.slice(prefix.length);
  }
  if (!normalizedFile.includes(":") && !normalizedFile.startsWith("/")) {
    return normalizedFile;
  }
  return null;
};
