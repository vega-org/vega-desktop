import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

async function loadDesktopDiagnostics() {
  const compile = async (rel, replacements = {}) => {
    const src = await readFile(new URL(rel, import.meta.url), "utf8");
    let js = ts.transpileModule(src, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText;
    for (const [spec, url] of Object.entries(replacements)) {
      js = js.replaceAll(`'${spec}'`, JSON.stringify(url)).replaceAll(`"${spec}"`, JSON.stringify(url));
    }
    return `data:text/javascript;base64,${Buffer.from(js).toString("base64")}`;
  };
  const lanCryptoUrl = await compile("../src/lib/sync/v2/lanCrypto.ts");
  const storageStubUrl = `data:text/javascript;base64,${Buffer.from("export const mainStorage = { getString: () => null, setString: () => {} };").toString("base64")}`;
  const lanSettingsUrl = await compile("../src/lib/sync/v2/lanSettings.ts", {
    "../../storage/StorageService": storageStubUrl,
  });
  const diagUrl = await compile("../src/lib/sync/v2/diagnostics.ts", {
    "./lanCrypto": lanCryptoUrl,
    "./lanSettings": lanSettingsUrl,
  });
  return import(diagUrl);
}

test("desktop redacted diagnostics strip secrets, titles, URLs, paths, and device IDs", async () => {
  const { buildRedactedDesktopSyncDiagnostics } = await loadDesktopDiagnostics();
  const nowMs = Date.UTC(2026, 11, 22, 12, 0, 0);
  const report = buildRedactedDesktopSyncDiagnostics({
    settings: {
      autoStart: true,
      displayName: "Secret Living Room PC 192.168.1.99",
      port: 47832,
      syncWriterMode: "builtin_lan",
      categories: { history: true, watchlist: true, assets: true, feed: true, providers: false },
      internet: {
        enabled: true,
        signalingUrl: "wss://private-sig.example.invalid/token=secret123",
        stunUrls: ["stun:stun.example.invalid:3478"],
        relayPolicy: "library_only",
      },
    },
    devices: [
      {
        deviceId: "device-secret-id-999",
        displayName: "Alice Secret Phone",
        publicIdentity: "deadbeef".repeat(8),
        pairingState: "trusted",
        allowedCategories: ["history", "assets"],
        assetShareMode: "selected",
        lastContactMs: nowMs - 1000,
        lastSyncMs: nowMs - 2000,
        createdAtMs: nowMs - 100_000,
      },
    ],
    counts: {
      historyTotal: 120,
      historyVisible: 120,
      historyProgressOnly: 0,
      progress: 80,
      watchlist: 15,
      collections: 3,
      memberships: 10,
      assets: 5,
      localFiles: 4,
      deletions: 0,
      clearMarkers: 0,
      changes: 2,
      unrecognized: 0,
    },
    pendingChanges: 2,
    rejectedOps: [
      {
        opId: "op-secret",
        peerDeviceId: "device-secret-id-999",
        category: "history",
        recordKey: "https://cdn.secret/video.mp4?token=TOPSECRET",
        reason: "clock_skew",
        retryable: true,
        payloadJson: '{"title":"Private Movie"}',
        rejectedAtMs: nowMs,
      },
    ],
    transfers: [
      {
        transferId: "dl_secret_id",
        peerDeviceId: "device-secret-id-999",
        mediaKey: "private-movie-key",
        digestSha256: "a".repeat(64),
        direction: "download",
        destinationUri: "C:\\Users\\Alice\\Videos\\PrivateMovie.mp4",
        tempUri: "C:\\staging\\dl_secret_id.part",
        totalBytes: 4096,
        verifiedBytes: 1024,
        state: "paused",
        pauseReason: "waiting_direct_connection",
        attempts: 1,
        updatedAtMs: nowMs,
      },
    ],
    usageRecords: [
      {
        periodKey: "2026-12",
        interfaceKind: "cellular",
        category: "video",
        direction: "receive",
        bytes: 2048,
        updatedAtMs: nowMs,
      },
    ],
    nowMs,
  });

  const text = JSON.stringify(report);
  for (const forbidden of [
    "Secret Living Room",
    "192.168.1.99",
    "private-sig.example.invalid",
    "secret123",
    "device-secret-id-999",
    "Alice Secret Phone",
    "deadbeef",
    "TOPSECRET",
    "Private Movie",
    "PrivateMovie.mp4",
    "private-movie-key",
  ]) {
    assert.equal(text.includes(forbidden), false, `Diagnostics leaked ${forbidden}`);
  }
  assert.equal(report.internetPolicy.signalingConfigured, true);
  assert.equal(report.internetPolicy.stunCount, 1);
  assert.equal(report.counts.historyTotal, 120);
  assert.equal(report.pauseReasonCounts.waiting_direct_connection, 1);
  assert.equal(report.monthlyTotalBytes, 2048);
  assert.deepEqual(report.rejectedSummary, [
    { category: "history", reason: "clock_skew", retryable: true, count: 1 },
  ]);
});

test("desktop V1 compat export caps at 50 items and warns without truncating V2", async () => {
  const { buildDesktopV1CompatHistoryExport } = await loadDesktopDiagnostics();
  const rows = Array.from({ length: 120 }, (_, i) => ({
    entryKey: `k-${i}`,
    titleKey: `t-${i}`,
    playableKey: `p-${i}`,
    provider: "prov-a",
    link: `/show/${i}`,
    title: `Show ${i}`,
    isSeries: true,
    lastPlayedMs: 1_700_000_000_000 - i,
    visible: true,
    progressOnly: false,
    versionHlc: "1",
    positionMs: 1000,
    durationMs: 2000,
    completed: false,
  }));
  const exported = buildDesktopV1CompatHistoryExport(rows, rows.length, 1_700_000_000_000);
  assert.equal(exported.maxLegacyEntries, 50);
  assert.equal(exported.totalHistoryInV2, 120);
  assert.equal(exported.exportedCount, 50);
  assert.equal(exported.omittedCount, 70);
  assert.equal(exported.items.length, 50);
  assert.equal(rows.length, 120);
  assert.match(exported.warning, /50/);
  assert.match(exported.warning, /not modified/i);
});
