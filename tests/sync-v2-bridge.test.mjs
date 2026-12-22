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

const hlcUrl = await compileModule("../src/lib/sync/v2/hlc.ts");
const manifestUrl = await compileModule("../src/lib/sync/manifest.ts");
const bridgeUrl = await compileModule("../src/lib/sync/v2/localBridge.ts", {
  "../manifest": manifestUrl,
  "./hlc": hlcUrl,
  "./wirePrivacy": await compileModule("../src/lib/sync/v2/wirePrivacy.ts", {
    "./lanCrypto": await compileModule("../src/lib/sync/v2/lanCrypto.ts"),
    "../manifest": manifestUrl,
  }),
});
const { createDesktopSyncBridge, DESKTOP_HISTORY_CAPACITY } = await import(bridgeUrl);

function createSpyRepo() {
  const calls = [];
  const record = (method) => async (...args) => {
    calls.push({ method, args });
    return "hlc";
  };
  return {
    calls,
    upsertHistory: record("upsertHistory"),
    deleteHistory: record("deleteHistory"),
    hideTitleFromContinueWatching: record("hideTitleFromContinueWatching"),
    hideHistoryFromContinueWatching: record("hideHistoryFromContinueWatching"),
    upsertProgress: record("upsertProgress"),
    clearProgress: record("clearProgress"),
    upsertWatchlist: record("upsertWatchlist"),
    deleteWatchlist: record("deleteWatchlist"),
    upsertCollection: record("upsertCollection"),
    deleteCollection: record("deleteCollection"),
    addMembership: record("addMembership"),
    removeMembership: record("removeMembership"),
    upsertAsset: record("upsertAsset"),
    deleteAsset: record("deleteAsset"),
    upsertLocalFile: record("upsertLocalFile"),
    removeLocalFile: record("removeLocalFile"),
    upsertFeedCatalog: record("upsertFeedCatalog"),
    deleteFeedCatalog: record("deleteFeedCatalog"),
    upsertFeedSettings: record("upsertFeedSettings"),
    upsertProviderSource: record("upsertProviderSource"),
    deleteProviderSource: record("deleteProviderSource"),
    upsertProviderState: record("upsertProviderState"),
  };
}

test("desktop bridge skips cachedInfoData-only churn, local items, and capacity evictions", async () => {
  const repo = createSpyRepo();
  const bridge = createDesktopSyncBridge(repo);

  const full = Array.from({ length: DESKTOP_HISTORY_CAPACITY }, (_, i) => ({
    id: `ep-${i}`,
    title: `Show ${i}`,
    link: `/show/${i}`,
    provider: "prov-a",
    timestamp: 1000 + i,
    progress: 10,
    duration: 100,
    cachedInfoData: { private: "SECRET_CACHE" },
  }));

  // Capacity trim replaces oldest entry (ep-0) with new entry (ep-100) at length 100.
  const next = [
    ...full.slice(1),
    {
      id: "ep-100",
      title: "Show 100",
      link: "/show/100",
      provider: "prov-a",
      timestamp: 2000,
      progress: 30,
      duration: 120,
      cachedInfoData: { private: "SECRET_CACHE" },
    },
    {
      id: "vega-local:secret",
      title: "Local Folder Movie",
      link: "vega-local:secret",
      provider: "local",
      timestamp: 2001,
    },
  ];

  bridge.onWatchHistoryChanged(full, next);
  await bridge.flush();

  assert.equal(repo.calls.some((c) => c.method === "deleteHistory"), false);
  const histCalls = repo.calls.filter((c) => c.method === "upsertHistory");
  assert.equal(histCalls.length, 1);
  assert.equal(histCalls[0].args[0].entryKey, "prov-a:ep-100");
  assert.equal(JSON.stringify(histCalls).includes("SECRET_CACHE"), false);
  assert.equal(JSON.stringify(histCalls).includes("vega-local:"), false);

  const progCalls = repo.calls.filter((c) => c.method === "upsertProgress");
  assert.equal(progCalls.length, 1);
  assert.ok(progCalls[0].args[0].sessionId);

  // Explicit removal below capacity hides from Continue Watching without deleting full history.
  repo.calls.length = 0;
  bridge.onWatchHistoryChanged(next.slice(0, 2), next.slice(1, 2));
  await bridge.flush();
  assert.deepEqual(
    repo.calls.filter((c) => c.method === "hideTitleFromContinueWatching").map((c) => c.args[0]),
    ["prov-a:/show/1"],
  );
  assert.equal(repo.calls.some((c) => c.method === "deleteHistory"), false);

  repo.calls.length = 0;
  bridge.onProgressCleared();
  await bridge.flush();
  assert.equal(repo.calls.filter((c) => c.method === "clearProgress").length, 1);
});

test("desktop bridge syncs independent memberships and suppresses removed downloads without deleting assets", async () => {
  const repo = createSpyRepo();
  const bridge = createDesktopSyncBridge(repo);

  const colA = { id: "c1", name: "Watchlist", icon: "bookmark", createdAt: 1, updatedAt: 1 };
  const colB = { id: "c2", name: "Horror", icon: "ghost", createdAt: 2, updatedAt: 2 };
  const wl1 = {
    title: "Movie",
    poster: "p.jpg",
    link: "/movie/1",
    provider: "prov-a",
    collections: ["c1", "c2"],
    updatedAt: 10,
  };
  const wlLocal = {
    title: "Local",
    poster: "",
    link: "vega-local:abc",
    provider: "local",
    collections: ["c1"],
    updatedAt: 10,
  };

  bridge.onWatchListChanged([], [wl1, wlLocal], [], [colA, colB]);
  await bridge.flush();
  assert.equal(repo.calls.filter((c) => c.method === "upsertCollection").length, 2);
  assert.equal(repo.calls.filter((c) => c.method === "upsertWatchlist").length, 1);
  assert.equal(repo.calls.filter((c) => c.method === "addMembership").length, 2);

  // Deleting collection c2 removes collection without deleting watchlist item or emitting membership tombstone.
  repo.calls.length = 0;
  bridge.onWatchListChanged(
    [wl1],
    [{ ...wl1, collections: ["c1"], updatedAt: 20 }],
    [colA, colB],
    [colA],
  );
  await bridge.flush();
  assert.equal(repo.calls.filter((c) => c.method === "deleteCollection").length, 1);
  assert.equal(repo.calls.filter((c) => c.method === "deleteWatchlist").length, 0);
  assert.equal(repo.calls.filter((c) => c.method === "removeMembership").length, 0);

  // Download completion strips url/headers/filePath from asset, then removal calls removeLocalFile ONLY.
  repo.calls.length = 0;
  const completed = {
    id: "dl-1",
    title: "Movie",
    type: "movie",
    provider: "prov-a",
    infoUrl: "/movie/1",
    url: "https://cdn.invalid/signed?tok=SECRET",
    headers: { Authorization: "Bearer SECRET" },
    filePath: "C:/Downloads/Movie.mp4",
    totalBytes: 4096,
    downloadedBytes: 4096,
    speed: 0,
    status: "completed",
    completedAt: 100,
    updatedAt: 100,
  };
  bridge.onDownloadsChanged({}, { "dl-1": completed });
  await bridge.flush();
  const assetCall = repo.calls.find((c) => c.method === "upsertAsset");
  assert.ok(assetCall);
  assert.equal(JSON.stringify(assetCall).includes("SECRET"), false);
  assert.equal(JSON.stringify(assetCall).includes("C:/Downloads"), false);
  assert.equal(repo.calls.filter((c) => c.method === "upsertLocalFile").length, 1);

  repo.calls.length = 0;
  bridge.onDownloadsChanged({ "dl-1": completed }, {});
  await bridge.flush();
  assert.equal(repo.calls.filter((c) => c.method === "removeLocalFile").length, 1);
  assert.equal(repo.calls.filter((c) => c.method === "deleteAsset").length, 0);
});

test("desktop bridge syncs feed changes and keeps providers opt-in and metadata-only", async () => {
  const repo = createSpyRepo();
  let providersEnabled = false;
  const bridge = createDesktopSyncBridge(repo, {
    providersSyncEnabled: () => providersEnabled,
  });

  const cat1 = {
    id: "c1",
    name: "Trending",
    service: "tmdb",
    source: { kind: "tmdb-preset", preset: "trending-all" },
    createdAt: 100,
    updatedAt: 100,
  };
  bridge.onFeedChanged(
    [],
    [cat1],
    { showHero: false, showSearch: false },
    { showHero: true, showSearch: false },
  );
  await bridge.flush();
  assert.equal(repo.calls.filter((c) => c.method === "upsertFeedSettings").length, 1);
  assert.equal(repo.calls.filter((c) => c.method === "upsertFeedCatalog").length, 1);

  repo.calls.length = 0;
  bridge.onFeedChanged(
    [cat1],
    [],
    { showHero: true, showSearch: false },
    { showHero: true, showSearch: false },
  );
  await bridge.flush();
  assert.deepEqual(
    repo.calls.filter((c) => c.method === "deleteFeedCatalog").map((c) => c.args[0]),
    ["c1"],
  );

  // Providers disabled: emits zero provider sync ops.
  const srcHttps = { author: "org/repo", url: "https://raw.githubusercontent.com/org/repo/main", isDefault: true };
  const srcHttp = { author: "bad/http", url: "http://example.com/repo" };
  const srcLocal = { author: "local", url: "file:///tmp/local" };
  const prov = { value: "alpha", source: { author: "org/repo", url: srcHttps.url }, disabled: false };
  repo.calls.length = 0;
  bridge.onProvidersChanged([], [srcHttps, srcHttp, srcLocal], [], [prov]);
  await bridge.flush();
  assert.equal(repo.calls.length, 0);

  // Providers enabled: only installation status, never source registrations.
  providersEnabled = true;
  bridge.onProvidersChanged([], [srcHttps, srcHttp, srcLocal], [], [prov]);
  await bridge.flush();
  const srcCalls = repo.calls.filter((c) => c.method === "upsertProviderSource");
  assert.equal(srcCalls.length, 0);
  assert.doesNotMatch(JSON.stringify(repo.calls), /https?:|manifestUrl|isDefault|disabled/);
  const stCalls = repo.calls.filter((c) => c.method === "upsertProviderState");
  assert.equal(stCalls.length, 1);
  assert.equal(stCalls[0].args[0].installed, true);

  repo.calls.length = 0;
  bridge.onProvidersChanged([srcHttps], [srcHttps], [prov], []);
  await bridge.flush();
  const uninstallCall = repo.calls.find((c) => c.method === "upsertProviderState");
  assert.ok(uninstallCall);
  assert.equal(uninstallCall.args[0].installed, false);
});

test("desktop provider hydration works offline without extension or source access", async () => {
  // Only unrelated category dependencies are available. An extension import fails the test.
  const stub = moduleUrl(`
    export const isValidFeedCatalog = null, FEED_CONFIG_KEY = null, FEED_CONFIG_VERSION = null,
      cacheStorage = null, mainStorage = null, watchListStorage = null, WatchHistoryKeys = null, WatchListKeys = null;
    export default null;
  `);
  const url = await compileModule("../src/lib/sync/v2/hydrator.ts", {
    "../../feed/feedBackup": stub,
    "../../feed/feedTypes": stub,
    "../../storage": stub,
    "../../storage/WatchHistoryStorage": stub,
    "../../storage/WatchListStorage": stub,
    "../../zustand/feedStore": stub,
    "../../zustand/watchHistrory": stub,
    "../../zustand/watchListStore": stub,
  });
  const { hydrateDesktopFromSyncV2 } = await import(url);
  const disabled = await hydrateDesktopFromSyncV2({}, ["providers"]);
  assert.equal(disabled.providerMetadata, undefined);
  const states = [
    { sourceAuthor: "org/repo", providerValue: "new", installed: true },
    { sourceAuthor: "org/repo", providerValue: "old", installed: false },
  ];
  const report = await hydrateDesktopFromSyncV2({
    readProviderStates: async () => states.map(state => ({ ...state, disabled: true })),
  }, ["providers"], { allowProviderSync: true });
  assert.deepEqual(report.providerMetadata, states);
  assert.deepEqual(report.installedProviders, []);
  assert.deepEqual(report.uninstalledProviders, []);
});
