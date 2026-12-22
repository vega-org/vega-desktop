import { LAN_PROTOCOL_VERSION } from './lanCrypto';
import {
  resolveDesktopInternetSettings,
  type DesktopLanSyncSettings,
} from './lanSettings';
import type {
  DeviceRecord,
  HistoryRecord,
  LibraryCounts,
  NetworkUsageRecord,
  RejectedOpRecord,
  TransferRecord,
} from './types';

export interface RedactedDesktopSyncDiagnostics {
  format: 'vega-sync-diagnostics-v2';
  generatedAtMs: number;
  platform: 'desktop';
  protocolVersion: number;
  schemaVersion: number;
  autoStart: boolean;
  syncWriterMode: string;
  categories: Record<string, boolean>;
  internetPolicy: {
    enabled: boolean;
    signalingConfigured: boolean;
    stunCount: number;
    relayPolicy: string;
  };
  pairedPeers: Array<{
    peerIndex: number;
    pairingState: string;
    allowedCategories: string[];
    assetShareMode: string;
    lastContactMs: number | null;
    lastSyncMs: number | null;
  }>;
  counts: {
    historyTotal: number;
    progress: number;
    watchlist: number;
    collections: number;
    assets: number;
    localFiles: number;
    pendingChanges: number;
    rejectedOps: number;
  };
  transfersByState: Record<string, number>;
  pauseReasonCounts: Record<string, number>;
  rejectedSummary: Array<{ category: string; reason: string; retryable: boolean; count: number }>;
  monthlyTotalBytes: number;
  lastSuccessfulStage: string | null;
}

export function buildRedactedDesktopSyncDiagnostics(params: {
  settings: DesktopLanSyncSettings;
  devices: readonly DeviceRecord[];
  counts: LibraryCounts;
  pendingChanges: number;
  rejectedOps: readonly RejectedOpRecord[];
  transfers: readonly TransferRecord[];
  usageRecords: readonly NetworkUsageRecord[];
  lastSuccessfulStage?: string | null;
  nowMs?: number;
}): RedactedDesktopSyncDiagnostics {
  const nowMs = params.nowMs ?? Date.now();
  const internet = resolveDesktopInternetSettings(params.settings.internet);
  const transfersByState: Record<string, number> = {};
  const pauseReasonCounts: Record<string, number> = {};
  for (const t of params.transfers) {
    transfersByState[t.state] = (transfersByState[t.state] ?? 0) + 1;
    if (t.pauseReason) {
      pauseReasonCounts[t.pauseReason] = (pauseReasonCounts[t.pauseReason] ?? 0) + 1;
    }
  }
  const rejMap = new Map<string, { category: string; reason: string; retryable: boolean; count: number }>();
  for (const r of params.rejectedOps) {
    const key = `${r.category}|${r.reason}|${r.retryable ? '1' : '0'}`;
    const prev = rejMap.get(key);
    if (prev) prev.count += 1;
    else rejMap.set(key, { category: r.category, reason: r.reason, retryable: Boolean(r.retryable), count: 1 });
  }
  const date = new Date(nowMs);
  const periodKey = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
  const monthlyTotalBytes = params.usageRecords
    .filter(row => row.periodKey === periodKey)
    .reduce((sum, row) => sum + Math.max(0, row.bytes || 0), 0);

  return {
    format: 'vega-sync-diagnostics-v2',
    generatedAtMs: nowMs,
    platform: 'desktop',
    protocolVersion: LAN_PROTOCOL_VERSION,
    schemaVersion: 3,
    autoStart: params.settings.autoStart,
    syncWriterMode: params.settings.syncWriterMode,
    categories: { ...params.settings.categories },
    internetPolicy: {
      enabled: internet.enabled,
      signalingConfigured: Boolean(internet.signalingUrl),
      stunCount: internet.stunUrls.length,
      relayPolicy: internet.relayPolicy,
    },
    pairedPeers: params.devices.map((d, idx) => ({
      peerIndex: idx + 1,
      pairingState: d.pairingState,
      allowedCategories: [...d.allowedCategories],
      assetShareMode: d.assetShareMode ?? 'selected',
      lastContactMs: d.lastContactMs ?? null,
      lastSyncMs: d.lastSyncMs ?? null,
    })),
    counts: {
      historyTotal: params.counts.historyTotal,
      progress: params.counts.progress,
      watchlist: params.counts.watchlist,
      collections: params.counts.collections,
      assets: params.counts.assets,
      localFiles: params.counts.localFiles,
      pendingChanges: params.pendingChanges,
      rejectedOps: params.rejectedOps.length,
    },
    transfersByState,
    pauseReasonCounts,
    rejectedSummary: [...rejMap.values()],
    monthlyTotalBytes,
    lastSuccessfulStage: params.lastSuccessfulStage ?? null,
  };
}

export interface DesktopV1CompatHistoryExport {
  format: 'vega-sync-v1-compat';
  exportedAtMs: number;
  maxLegacyEntries: 50;
  warning: string;
  totalHistoryInV2: number;
  exportedCount: number;
  omittedCount: number;
  items: Array<{
    title: string;
    provider: string;
    link: string;
    lastPlayedMs: number;
    positionMs: number | null;
    durationMs: number | null;
    isSeries: boolean;
  }>;
}

export function buildDesktopV1CompatHistoryExport(
  historyItems: readonly HistoryRecord[],
  totalHistoryInV2: number,
  nowMs = Date.now(),
): DesktopV1CompatHistoryExport {
  const capped = historyItems
    .filter(item => item.visible && !item.progressOnly)
    .slice(0, 50);
  const total = Math.max(totalHistoryInV2, capped.length);
  return {
    format: 'vega-sync-v1-compat',
    exportedAtMs: nowMs,
    maxLegacyEntries: 50,
    warning:
      'Legacy V1 format retains only the newest 50 history entries. Your local V2 SQLite database was not modified or truncated.',
    totalHistoryInV2: total,
    exportedCount: capped.length,
    omittedCount: Math.max(0, total - capped.length),
    items: capped.map(item => ({
      title: item.title,
      provider: item.provider,
      link: item.link,
      lastPlayedMs: item.lastPlayedMs,
      positionMs: item.positionMs,
      durationMs: item.durationMs,
      isSeries: item.isSeries,
    })),
  };
}
