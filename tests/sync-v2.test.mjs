import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const moduleUrl = (source) =>
  `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;

async function compileModule(relative, imports = {}) {
  const source = await readFile(new URL(relative, import.meta.url), "utf8");
  let js = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  }).outputText;
  for (const [name, value] of Object.entries(imports)) {
    js = js
      .replaceAll(`'${name}'`, JSON.stringify(value))
      .replaceAll(`"${name}"`, JSON.stringify(value));
  }
  return moduleUrl(js);
}

const fixtures = JSON.parse(
  await readFile(new URL("./fixtures/sync-v2-fixtures.json", import.meta.url), "utf8"),
);
const hlcUrl = await compileModule("../src/lib/sync/v2/hlc.ts");
const lanCryptoUrl = await compileModule("../src/lib/sync/v2/lanCrypto.ts");
const manifestUrl = await compileModule("../src/lib/sync/manifest.ts");
const importerUrl = await compileModule("../src/lib/sync/v2/v1Importer.ts", {
  "../manifest": manifestUrl,
  "./hlc": hlcUrl,
  "./lanCrypto": lanCryptoUrl,
  "./wirePrivacy": await compileModule("../src/lib/sync/v2/wirePrivacy.ts", {
    "./lanCrypto": lanCryptoUrl,
    "../manifest": manifestUrl,
  }),
});

const hlc = await import(hlcUrl);
const importer = await import(importerUrl);

function createMockRepo() {
  const state = {
    migration: null,
    clearMarkers: new Map(),
    deletions: new Map(),
    collections: new Map(),
    watchlist: new Map(),
    memberships: new Map(),
    history: new Map(),
    progress: new Map(),
    assets: new Map(),
    localFiles: new Map(),
    unrecognized: new Set(),
    committedCalls: 0,
  };

  return {
    state,
    async getMigrationState(id) {
      return state.migration && state.migration.migrationId === id ? state.migration : null;
    },
    async commitMigrationBatch(migrationId, sourceKind, checkpointJson, inventoryJson, batch, meta) {
      state.committedCalls += 1;
      for (const m of batch.clearMarkers) state.clearMarkers.set(m.scope, m);
      for (const d of batch.deletions) state.deletions.set(`${d.entityKind}:${d.entityKey}`, d);
      for (const c of batch.collections) state.collections.set(c.id, c);
      for (const w of batch.watchlist) state.watchlist.set(w.link, w);
      for (const m of batch.memberships) {
        state.memberships.set(JSON.stringify([m.watchlistLink, m.collectionId]), m);
      }
      for (const h of batch.history) state.history.set(h.entryKey, h);
      for (const p of batch.progress) state.progress.set(p.playableKey, p);
      for (const a of batch.assets) state.assets.set(a.mediaKey, a);
      for (const lf of batch.localFiles) state.localFiles.set(lf.mediaKey, lf);
      for (const u of batch.unrecognized) {
        state.unrecognized.add(`${u.recordKind}|${u.rawJson}`);
      }
      state.migration = {
        migrationId,
        sourceKind,
        status: "in_progress",
        checkpointJson,
        inventoryJson: inventoryJson ?? state.migration?.inventoryJson ?? null,
        validationJson: null,
        sourceFingerprint: meta?.sourceFingerprint ?? state.migration?.sourceFingerprint ?? null,
        schemaVersion: meta?.schemaVersion ?? state.migration?.schemaVersion ?? null,
        baselineJson: meta?.baselineJson ?? state.migration?.baselineJson ?? null,
        updatedAtMs: 0,
        completedAtMs: null,
      };
    },
    async readProgressForKeys(keys) {
      return keys.map((k) => state.progress.get(k)).filter(Boolean);
    },
    async readHistoryPage() {
      return { items: [...state.history.values()], hasMore: false, nextCursor: undefined };
    },
    async getLibraryCounts() {
      const historyValues = [...state.history.values()];
      return {
        historyTotal: historyValues.length,
        historyVisible: historyValues.filter((h) => h.visible && !h.progressOnly).length,
        historyProgressOnly: historyValues.filter((h) => h.progressOnly).length,
        progress: state.progress.size,
        watchlist: state.watchlist.size,
        collections: state.collections.size,
        memberships: state.memberships.size,
        assets: state.assets.size,
        localFiles: state.localFiles.size,
        deletions: state.deletions.size,
        clearMarkers: state.clearMarkers.size,
        changes: 0,
        unrecognized: state.unrecognized.size,
      };
    },
    async finalizeMigration(migrationId, validationJson, status) {
      state.migration = {
        ...state.migration,
        migrationId,
        status,
        validationJson,
        completedAtMs: 1,
      };
    },
  };
}

test("desktop HLC matches shared cross-platform fixtures and clock skew limits", () => {
  const ascending = fixtures.hlc.strictlyAscending;
  for (let i = 0; i < ascending.length - 1; i += 1) {
    assert.ok(hlc.parseHlc(ascending[i]));
    assert.ok(hlc.parseHlc(ascending[i + 1]));
    assert.equal(hlc.compareHlc(ascending[i], ascending[i + 1]), -1);
  }

  const clockState = { physicalMs: 0, logical: 0 };
  const accepted = hlc.hlcReceive(
    clockState,
    fixtures.hlc.skew.acceptedRemote,
    fixtures.hlc.skew.nowMs,
    fixtures.hlc.maxDriftMs,
  );
  assert.equal(accepted.physicalMs, fixtures.hlc.skew.acceptedPhysicalMs);
  assert.equal(clockState.physicalMs, fixtures.hlc.skew.acceptedPhysicalMs);

  assert.throws(
    () =>
      hlc.hlcReceive(
        clockState,
        fixtures.hlc.skew.rejectedRemote,
        fixtures.hlc.skew.nowMs,
        fixtures.hlc.maxDriftMs,
      ),
    /clock_skew/,
  );
});

test("desktop V1 importer retains 30/50/100/10000 history entries and resumes cleanly", async () => {
  for (const count of [30, 50, 100, 10000]) {
    const watchHistory = Array.from({ length: count }, (_, idx) => ({
      id: `ep-${idx}`,
      link: `/show/${Math.floor(idx / 10)}`,
      provider: "prov-a",
      title: `SensitiveTitle-${idx}`,
      timestamp: 1700000000000 + idx,
      progress: 12,
      duration: 60,
      cachedInfoData: { secret: fixtures.v1Migration.privateCachedInfoSentinel },
    }));
    const plan = importer.buildDesktopV1ImportPlan({
      sourceDeviceId: "desk-1",
      watchHistory,
      standaloneProgress: [],
      watchlist: [],
      collections: [],
      completedDownloads: [],
      tombstones: {},
      progressClearedAt: 0,
    });
    const repo = createMockRepo();
    if (count === 10000) {
      const partial = await importer.runV1Migration(repo, plan, { stopAfterBatches: 2 });
      assert.equal(partial.status, "failed");
      assert.equal(partial.committedBatches, 2);
      const resumed = await importer.runV1Migration(repo, plan, { resume: true });
      assert.equal(resumed.status, "completed");
      assert.equal(resumed.resumedFromBatch, 2);
      assert.equal(resumed.validation.counts.historyTotal, 10000);
      assert.equal(JSON.stringify(resumed).includes("SensitiveTitle"), false);
      assert.equal(JSON.stringify(resumed).includes(fixtures.v1Migration.privateCachedInfoSentinel), false);
    } else {
      const report = await importer.runV1Migration(repo, plan);
      assert.equal(report.status, "completed");
      assert.equal(report.validation.counts.historyTotal, count);
    }
  }
});

test("desktop V1 importer imports raw manifests before 50-item cap and strips sensitive fields", async () => {
  const vm = fixtures.v1Migration;
  const manifestHistory = Object.fromEntries(
    Array.from({ length: vm.manifestHistoryCount }, (_, i) => [
      `mf-${i}`,
      {
        id: `mf-${i}`,
        title: `ShowSecret-${i}`,
        link: `/show/secret-${i}`,
        provider: "prov-a",
        progress: 20,
        duration: 100,
        updatedAt: 1700000001000 + i,
        cachedInfoData: { raw: vm.privateCachedInfoSentinel },
      },
    ]),
  );

  const plan = importer.buildDesktopV1ImportPlan({
    sourceDeviceId: "desk-1",
    watchHistory: [
      {
        id: "local-item",
        link: "vega-local:abc",
        provider: "local",
        title: vm.localTitleSentinel,
        timestamp: 1700000002000,
      },
      { id: "", link: "", title: "" }, // malformed -> unrecognized
    ],
    standaloneProgress: [
      { key: "cache-ep-1", positionSeconds: 45, durationSeconds: 90 },
      {
        key: "watch_history_progress_show1",
        positionSeconds: 10,
        durationSeconds: 100,
        updatedAtMs: 1700000002000,
        titleKey: "/show/1",
      },
    ],
    watchlist: [
      {
        link: "/movie/1",
        title: "Secret Movie Name",
        poster: "p.jpg",
        provider: "prov-a",
        collections: ["c1", "c2"],
        updatedAt: 1700000002000,
      },
      {
        link: "vega-local:hidden",
        title: vm.localTitleSentinel,
        poster: "",
        provider: "local",
        updatedAt: 1700000002000,
      },
    ],
    collections: [
      { id: "c1", name: "Watchlist", icon: "bookmark", createdAt: 1, updatedAt: 1 },
      { id: "c2", name: "Sci-Fi", icon: "rocket", createdAt: 2, updatedAt: 2 },
    ],
    completedDownloads: [
      {
        id: "dl-1",
        title: "Secret Download",
        type: "movie",
        provider: "prov-a",
        infoUrl: "/movie/1",
        relativePath: "Secret/movie.mp4",
        filePath: "C:/Downloads/Secret/movie.mp4",
        url: vm.privateUrlSentinel,
        headers: { Authorization: vm.secretSentinel },
        totalBytes: 4096,
        completedAt: 1700000002000,
        updatedAt: 1700000002000,
      },
    ],
    tombstones: {},
    progressClearedAt: vm.progressClearedAt,
    manifests: [
      {
        schemaVersion: 1,
        deviceId: "other-device",
        revision: 3,
        generatedAt: 1700000002000,
        downloads: {},
        history: manifestHistory,
        tombstones: {},
      },
    ],
  });

  const serializedPlan = JSON.stringify(plan);
  assert.equal(serializedPlan.includes(vm.secretSentinel), false);
  assert.equal(serializedPlan.includes(vm.privateUrlSentinel), false);
  assert.equal(serializedPlan.includes(vm.privateCachedInfoSentinel), false);
  assert.equal(serializedPlan.includes(vm.localTitleSentinel), false);

  const repo = createMockRepo();
  const report = await importer.runV1Migration(repo, plan);
  assert.equal(report.status, "completed");
  assert.equal(report.validation.counts.historyTotal, vm.manifestHistoryCount);
  assert.equal(report.validation.counts.watchlist, 1);
  assert.equal(report.validation.counts.memberships, 2);
  assert.equal(report.validation.counts.assets, 1);
  assert.equal(report.validation.counts.localFiles, 1);
  assert.equal(report.validation.counts.unrecognized, 1);
  assert.equal(report.inventory.excludedLocalItems, 2);
  assert.equal(report.inventory.hasProgressClear, true);

  // Privacy: report JSON contains no media titles or private links.
  const reportJson = JSON.stringify(report);
  assert.equal(reportJson.includes("ShowSecret"), false);
  assert.equal(reportJson.includes("Secret Movie Name"), false);
  assert.equal(reportJson.includes("/movie/1"), false);
  assert.equal(reportJson.includes("Secret Download"), false);
});
