import { invoke } from '@tauri-apps/api/core';
import {
  checkUpdate,
  configure,
  downloadUpdate,
  notifyReady,
  onDownloadProgress,
} from 'tauri-plugin-hotswap-api';
import { isTauriRuntime } from '../../platform/host';
import { settingsStorage } from '../storage';
import { useAppUpdateStore } from '../zustand/appUpdateStore';
import { toast } from '../zustand/toastStore';

export const SOURCE_REPO_URL = 'https://github.com/vega-org/vega-desktop';
export const OTA_RELEASES_URL = 'https://github.com/vega-org/vega-ota/releases';
export const OTA_STATUS_CHANGE_EVENT = 'vega-ota-status-change';

export interface DesktopOtaManifest {
  schema: number;
  id: string;
  version: string;
  sequence: number;
  runtimeVersion: string;
  minBinaryVersion: string;
  appVersion: string;
  channel: string;
  createdAt: string;
  bundleUrl: string;
  bundleSignature: string;
  bundleSha256: string;
  bundleSize: number;
  commitSha: string;
  shortSha: string;
  commitUrl: string;
  runId: string;
  runUrl: string;
  releaseTag: string;
  releaseUrl: string;
  releaseNotes: string;
}

export interface DesktopOtaStatus {
  enabled: boolean;
  disabledReason: string | null;
  runtimeVersion: string;
  appVersion: string;
  buildCommitSha: string | null;
  active: DesktopOtaManifest | null;
  activeSequence: number;
  staged: DesktopOtaManifest | null;
}

interface PendingManifestPayload {
  manifest: DesktopOtaManifest | null;
  effectiveSequence: number | null;
}

export interface FormatOtaProvenanceOptions {
  fullHash?: boolean;
}

let pendingOtaManifest: DesktopOtaManifest | null = null;
let activeOtaAttemptId = 0;
let activeOtaCheckPromise: Promise<boolean> | null = null;
let activeOtaCheckManual = false;

function isDesktopOtaSupported(): boolean {
  if (!isTauriRuntime()) return false;
  if (import.meta.env?.VITE_IS_MS_STORE === 'true') return false;
  if (import.meta.env?.VITE_TV_HOST) return false;
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent.toLowerCase() : '';
  return !ua.includes('android');
}

function notifyOtaStatusChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(OTA_STATUS_CHANGE_EVENT));
  }
}

export function formatDesktopOtaProvenanceMarkdown(
  ota: DesktopOtaManifest | null | undefined,
  currentCommitSha?: string,
  options?: FormatOtaProvenanceOptions,
): string {
  const lines: string[] = [];

  if (ota?.releaseNotes?.trim()) {
    lines.push(ota.releaseNotes.trim(), '');
  }

  lines.push('**Source & Verification**');

  if (ota?.commitSha && ota.commitUrl) {
    const label = ota.shortSha || ota.commitSha.slice(0, 7);
    lines.push(`- Commit: [${label}](${ota.commitUrl})`);
    if (currentCommitSha && currentCommitSha !== ota.commitSha) {
      lines.push(
        `- Diff: [Compare changes](${SOURCE_REPO_URL}/compare/${currentCommitSha}...${ota.commitSha})`,
      );
    }
  }

  if (ota?.runUrl) {
    lines.push(`- Build log: [GitHub Actions run](${ota.runUrl})`);
  }

  if (ota?.releaseUrl) {
    lines.push(`- Release: [${ota.releaseTag || 'GitHub Release'}](${ota.releaseUrl})`);
  }

  if (ota?.bundleSha256) {
    const formattedHash = options?.fullHash
      ? ota.bundleSha256
      : `${ota.bundleSha256.slice(0, 16)}...`;
    lines.push(`- Bundle SHA-256: \`${formattedHash}\``);
  }

  lines.push('- Signature: Verified against embedded Vega public key');
  return lines.join('\n');
}

export async function getDesktopOtaStatus(): Promise<DesktopOtaStatus | null> {
  if (!isDesktopOtaSupported()) return null;
  try {
    return await invoke<DesktopOtaStatus>('ota_get_status');
  } catch (error) {
    console.warn('[OTA] Failed to read status:', error);
    return null;
  }
}

export async function confirmDesktopOtaBoot(): Promise<void> {
  if (!isDesktopOtaSupported()) return;
  try {
    await notifyReady();
  } catch (error) {
    console.warn('[OTA] Failed to confirm bundle with hotswap:', error);
    return;
  }
  await invoke('ota_confirm_boot').catch((error) => {
    console.warn('[OTA] Failed to clear pending OTA boot state:', error);
  });
}

export async function checkDesktopOtaUpdates(
  manual = false,
  options?: { restoreFocusKey?: string },
): Promise<boolean> {
  if (!isDesktopOtaSupported()) return false;
  if (!manual && !settingsStorage.isOtaUpdatesEnabled()) return false;

  const store = useAppUpdateStore.getState();
  if (store.mandatory || store.stage !== 'idle') {
    return false;
  }

  if (activeOtaCheckPromise) {
    if (!manual || activeOtaCheckManual) {
      return activeOtaCheckPromise;
    }
    const found = await activeOtaCheckPromise;
    if (found) return true;
    const latestStore = useAppUpdateStore.getState();
    if (latestStore.mandatory || latestStore.stage !== 'idle') {
      return false;
    }
  }

  const runCheck = async (): Promise<boolean> => {
    useAppUpdateStore.getState().setChecking(true);
    try {
      const status = await invoke<DesktopOtaStatus>('ota_get_status');
      if (!status.enabled) {
        if (manual) {
          toast({
            title: 'OTA Updates',
            message: status.disabledReason || 'OTA updates are only active in release builds.',
            type: 'info',
          });
        }
        return false;
      }

      const channel = settingsStorage.getUpdateChannel();
      await configure({ channel });
      await invoke('ota_set_manual_check', { manual });

      const result = await checkUpdate();
      if (!result.available) {
        pendingOtaManifest = null;
        if (manual) {
          toast({
            title: 'Up to Date',
            message: 'Your Vega frontend bundle is already up to date.',
            type: 'success',
          });
        }
        return false;
      }

      const pending = await invoke<PendingManifestPayload>('ota_get_pending_manifest');
      const manifest = pending.manifest;
      if (!manifest) {
        return false;
      }

      if (!manual && manifest.id === settingsStorage.getSkippedOtaId()) {
        pendingOtaManifest = null;
        return false;
      }

      const latestStore = useAppUpdateStore.getState();
      if (latestStore.mandatory || latestStore.stage !== 'idle') {
        return false;
      }

      pendingOtaManifest = manifest;
      const currentCommitSha = status.active?.commitSha || status.buildCommitSha || undefined;
      const shortSha = manifest.shortSha || manifest.commitSha.slice(0, 7) || manifest.version;

      latestStore.showAvailable({
        kind: 'ota',
        currentVersion: status.active
          ? `OTA ${status.active.shortSha || status.active.version}`
          : status.appVersion,
        targetVersion: `OTA ${shortSha}`,
        releaseNotes: formatDesktopOtaProvenanceMarkdown(manifest, currentCommitSha),
        releaseUrl: manifest.releaseUrl || OTA_RELEASES_URL,
        canAutoDownload: true,
        restoreFocusKey: options?.restoreFocusKey,
      });
      return true;
    } catch (error) {
      console.error('[OTA] Failed to check for OTA update:', error);
      if (manual) {
        toast({
          title: 'OTA Check Failed',
          message:
            error instanceof Error
              ? error.message
              : 'Failed to check for OTA updates. Please check your internet connection.',
          type: 'error',
        });
      }
      return false;
    } finally {
      useAppUpdateStore.getState().setChecking(false);
      activeOtaCheckPromise = null;
      activeOtaCheckManual = false;
    }
  };

  activeOtaCheckManual = manual;
  activeOtaCheckPromise = runCheck();
  return activeOtaCheckPromise;
}

export async function downloadDesktopOtaUpdate(): Promise<void> {
  if (!pendingOtaManifest) {
    const restarted = await checkDesktopOtaUpdates(true);
    if (!restarted || !pendingOtaManifest) return;
  }

  const attemptId = ++activeOtaAttemptId;
  const manifest = pendingOtaManifest;
  useAppUpdateStore.getState().setDownloading();

  let unlisten: (() => void) | null = null;
  let lastEmitAt = 0;
  let lastPercent: number | null = null;

  try {
    unlisten = await onDownloadProgress((progress) => {
      if (attemptId !== activeOtaAttemptId) return;
      const totalBytes =
        typeof progress.total === 'number' && progress.total > 0
          ? progress.total
          : manifest.bundleSize > 0
            ? manifest.bundleSize
            : null;
      const percent = totalBytes
        ? Math.min(100, Math.round((progress.downloaded / totalBytes) * 100))
        : null;
      const now = Date.now();
      if (now - lastEmitAt >= 80 || percent !== lastPercent || lastEmitAt === 0) {
        lastEmitAt = now;
        lastPercent = percent;
        useAppUpdateStore.getState().updateProgress({
          downloadedBytes: progress.downloaded,
          totalBytes,
          percent,
        });
      }
    });

    await downloadUpdate();
    if (attemptId !== activeOtaAttemptId) return;

    useAppUpdateStore.getState().setInstalling();
    await invoke('ota_record_staged');
    if (attemptId !== activeOtaAttemptId) return;

    settingsStorage.setSkippedOtaId('');
    notifyOtaStatusChanged();
    useAppUpdateStore.getState().setInstalled();
  } catch (error) {
    if (attemptId !== activeOtaAttemptId) return;
    console.error('[OTA] Download/stage failed:', error);
    useAppUpdateStore
      .getState()
      .setError(
        error instanceof Error
          ? error.message
          : 'Failed to download or verify the OTA update.',
      );
  } finally {
    unlisten?.();
  }
}

export async function applyAndRestartDesktopOta(): Promise<void> {
  try {
    await invoke('restart_app');
  } catch (error) {
    console.error('[OTA] Failed to restart Vega:', error);
    toast({
      title: 'Restart Required',
      message: 'Please close and reopen Vega manually to apply the OTA update.',
      type: 'error',
    });
  }
}

export async function retryDesktopOtaUpdate(): Promise<void> {
  await downloadDesktopOtaUpdate();
}

export function cancelOrDismissDesktopOta(): void {
  const { stage } = useAppUpdateStore.getState();
  if (stage === 'installing') return;
  if (stage === 'downloading') {
    activeOtaAttemptId++;
  }
  pendingOtaManifest = null;
  useAppUpdateStore.getState().reset();
}

export function skipDesktopOtaUpdate(): void {
  if (pendingOtaManifest?.id) {
    settingsStorage.setSkippedOtaId(pendingOtaManifest.id);
  }
  cancelOrDismissDesktopOta();
}

export async function resetDesktopOtaToEmbedded(): Promise<void> {
  await invoke('ota_reset_to_embedded');
  pendingOtaManifest = null;
  notifyOtaStatusChanged();
  try {
    await invoke('restart_app');
  } catch (error) {
    console.error('[OTA] Reset succeeded, but failed to restart Vega:', error);
    toast({
      title: 'Restart Required',
      message:
        'Reset complete. Please close and reopen Vega now to load the built-in version — some pages may not load properly until you restart.',
      type: 'info',
    });
  }
}

export function resetDesktopOtaForTest(): void {
  activeOtaAttemptId++;
  activeOtaCheckPromise = null;
  activeOtaCheckManual = false;
  pendingOtaManifest = null;
  useAppUpdateStore.getState().reset();
}
