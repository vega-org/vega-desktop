import test, { beforeEach } from "node:test";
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

const store = new Map();
globalThis.localStorage = {
  get length() {
    return store.size;
  },
  key: (index) => Array.from(store.keys())[index] ?? null,
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: (key) => store.delete(key),
  clear: () => store.clear(),
};
if (typeof globalThis.window === "undefined") {
  globalThis.window = { dispatchEvent: () => true };
}
if (typeof globalThis.Event === "undefined") {
  globalThis.Event = class Event {
    constructor(type) {
      this.type = type;
    }
  };
}
Object.defineProperty(globalThis, "navigator", {
  value: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
  configurable: true,
});

const storageUrl = await compileModule("../src/platform/storage.ts");
const storageFacadeUrl = moduleUrl(`export * from ${JSON.stringify(storageUrl)};`);
const hostMockUrl = moduleUrl(`export const isTauriRuntime = () => true;`);
const deviceLayoutMockUrl = moduleUrl(`export const isTelevisionDevice = () => false;`);
const tauriCoreMockUrl = moduleUrl(`export const invoke = async () => {};`);
const zustandUrl = import.meta.resolve("zustand");

const controlStyleUrl = await compileModule("../src/lib/player/controlStyle.ts");
const settingsStorageUrl = await compileModule(
  "../src/lib/storage/SettingsStorage.ts",
  {
    "@tauri-apps/api/core": tauriCoreMockUrl,
    "../../platform/host": hostMockUrl,
    "../../platform/deviceLayout": deviceLayoutMockUrl,
    "./StorageService": storageFacadeUrl,
    "../player/controlStyle": controlStyleUrl,
  },
);

const manifestUrl = await compileModule("../src/lib/sync/manifest.ts");
const streamQualityUrl = await compileModule("../src/lib/streamQuality.ts");
const episodeFileUrl = await compileModule("../src/lib/player/episodeFile.ts");
const episodeIdentityUrl = await compileModule("../src/lib/utils/episodeIdentity.ts");
const upNextUrl = await compileModule("../src/lib/player/upNext.ts", {
  "../storage/SettingsStorage": settingsStorageUrl,
  "./episodeIdentity": episodeIdentityUrl,
  "../utils/episodeIdentity": episodeIdentityUrl,
});
const localModelUrl = await compileModule("../src/lib/localContent/model.ts");
const downloadIdUrl = await compileModule("../src/lib/downloadId.ts", {
  "./localContent/model": localModelUrl,
});
const downloadStoreMockUrl = moduleUrl(`
  export const isSubtitleDownloadItem = (item) => Boolean(item?.isSubtitle || item?.id?.includes("_subtitle_"));
  export const isVideoDownloadItem = (item) => !isSubtitleDownloadItem(item);
`);
const downloadLibraryUrl = await compileModule("../src/lib/downloadLibrary.ts", {
  "./zustand/downloadStore": downloadStoreMockUrl,
  "./downloadId": downloadIdUrl,
});
const deprecatedProvidersUrl = await compileModule("../src/lib/providers/deprecatedProviders.ts");
const liveTimelineUrl = await compileModule("../src/lib/player/liveTimeline.ts");
const appUpdateReleasesUrl = await compileModule("../src/lib/updater/appUpdateReleases.ts");
const settingsSearchUrl = await compileModule("../src/lib/settingsSearch.ts", {
  "./storage/StorageService": storageFacadeUrl,
});

const providerSourcesUrl = await compileModule("../src/lib/providers/providerSources.ts");
const extensionStorageUrl = await compileModule("../src/lib/storage/extensionStorage.ts", {
  "./StorageService": storageFacadeUrl,
  "./sourceTokenStorage": moduleUrl(`export const sourceTokenStorage = { delete() {} };`),
  "../providers/providerSources": providerSourcesUrl,
});
const helpersMockUrl = moduleUrl(`
  export const createProviderSource = (input) => ({ author: "demo", url: "https://example.com/" + input });
  export const isValidProviderPath = (p) => typeof p === "string" && !p.includes("..");
`);
const providerVersionUrl = await compileModule("../src/lib/services/providerVersion.ts");
const localBundleUrl = await compileModule("../src/lib/services/localProviderBundle.ts", {
  "../../platform/host": hostMockUrl,
  "../storage/extensionStorage": extensionStorageUrl,
  "../storage/StorageService": storageFacadeUrl,
  "../utils/helpers": helpersMockUrl,
  "../providers/providerSources": providerSourcesUrl,
  "./providerVersion": providerVersionUrl,
});
const offlineContinueWatchingUrl = await compileModule(
  "../src/lib/player/offlineContinueWatching.ts",
  {
    "../downloadLibrary": downloadLibraryUrl,
    "../storage": storageFacadeUrl,
    "../zustand/downloadStore": downloadStoreMockUrl,
  },
);

const { settingsStorage } = await import(settingsStorageUrl);
const { mergeSyncManifests } = await import(manifestUrl);
const { normalizeStreamQuality, isExcludedQuality, hasExcludedQualityInText } = await import(streamQualityUrl);
const { episodeTargetFromMetadata, pickVideoFileIndex } = await import(episodeFileUrl);
const { isWatched, getWatchHistoryAfterMark } = await import(upNextUrl);
const { createEpisodeDownloadId } = await import(downloadIdUrl);
const { findEpisodeDownload, resolveEpisodeDownloadId } = await import(downloadLibraryUrl);
const { deprecatedProviderKeys } = await import(deprecatedProvidersUrl);
const { playbackTimeline, liveTimeLabel } = await import(liveTimelineUrl);
const { normalizePlayerControlStyle } = await import(controlStyleUrl);
const { selectUpdate } = await import(appUpdateReleasesUrl);
const { SETTINGS_SEARCH_ENTRIES, searchDesktopSettings, recordSettingsSearch, getRecentSettingsSearches, isValidSettingsSubspace } = await import(settingsSearchUrl);
const { parseProviderBundleJson, importLocalProviderBundle } = await import(localBundleUrl);
const { buildOfflinePlayerStateForDownload } = await import(offlineContinueWatchingUrl);
const { formatSelectedProviderSourcesLabel } = await import(providerSourcesUrl);

const linkIdentityUrl = await compileModule("../src/lib/providers/linkIdentity.ts", {
  "../storage/extensionStorage": extensionStorageUrl,
  "./providerSources": providerSourcesUrl,
});
const watchHistoryStorageUrl = await compileModule("../src/lib/storage/WatchHistoryStorage.ts", {
  "./StorageService": storageFacadeUrl,
  "../providers/linkIdentity": linkIdentityUrl,
});
const adultProviderMockUrl = moduleUrl(`export const shouldExcludeAdultHistory = () => false;`);
const watchHistoryStoreUrl = await compileModule("../src/lib/zustand/watchHistrory.ts", {
  zustand: zustandUrl,
  "../storage": moduleUrl(`export * from ${JSON.stringify(watchHistoryStorageUrl)};`),
  "../providers/adultProvider": adultProviderMockUrl,
  "../providers/linkIdentity": linkIdentityUrl,
});
const episodeProgressUrl = await compileModule("../src/lib/utils/episodeProgress.ts", {
  "../providers/adultProvider": adultProviderMockUrl,
  "../storage": moduleUrl(`
    export * from ${JSON.stringify(storageUrl)};
    export * from ${JSON.stringify(watchHistoryStorageUrl)};
  `),
  "../zustand/watchHistrory": watchHistoryStoreUrl,
  "../player/upNext": upNextUrl,
});
const { isDescendingEpisodeOrder, toChronologicalEpisodes, episodesUpTo } = await import(episodeProgressUrl);

beforeEach(() => {
  store.clear();
});

test("catalog-only bundle imports with a catalog module and keeps its manifest metadata", () => {
  const linkIdentity = { titleField: "showId", titlePrefix: "show:" };
  const parsed = parseProviderBundleJson(JSON.stringify({
    providers: [{
      value: "catalog-fixture",
      capabilities: ["CATALOG", "catalog", "unknown"],
      linkIdentity,
      modules: { catalog: "exports.catalog = [];" },
    }],
  }));
  assert.deepEqual(parsed.providers[0].capabilities, ["catalog"]);
  assert.deepEqual(parsed.providers[0].linkIdentity, linkIdentity);
  assert.throws(() => parseProviderBundleJson(JSON.stringify({
    providers: [{ value: "legacy-fixture", modules: { catalog: "exports.catalog = [];" } }],
  })), /missing required modules/);
});

test("provider sources preserve the legacy default and persist multiple selections", async () => {
  const { extensionStorage } = await import(extensionStorageUrl);
  extensionStorage.addProviderSources("one", "https://example.test/one");
  extensionStorage.addProviderSources("two", "https://example.test/two");
  extensionStorage.addProviderSources("three", "https://example.test/three");
  extensionStorage.setDefaultProviderSource("two");
  const selectedAuthors = () => extensionStorage.getSelectedProviderSources().map(source => source.author);
  assert.deepEqual(selectedAuthors(), ["two"]);
  extensionStorage.setSelectedProviderSources(["two", "three"]);
  assert.deepEqual(selectedAuthors(), ["two", "three"]);
  assert.equal(extensionStorage.getProviderSource()?.author, "two");
  extensionStorage.removeProviderSource("two");
  assert.deepEqual(selectedAuthors(), ["three"]);
  assert.equal(extensionStorage.getProviderSource()?.author, "three");
  extensionStorage.setSelectedProviderSources([]);
  assert.deepEqual(selectedAuthors(), []);
  assert.equal(extensionStorage.getProviderSources().length, 2);
});

test("provider history follows stable episode IDs without merging seasons or sources", async () => {
  const { extensionStorage } = await import(extensionStorageUrl);
  const { watchHistoryStorage } = await import(watchHistoryStorageUrl);
  const { findProviderHistory } = await import(linkIdentityUrl);
  const provider = {
    value: "history-fixture",
    source: { author: "first" },
    linkIdentity: {
      titleField: "showId",
      titlePrefix: "show:",
      episodeField: "videoId",
      episodePrefix: "video:",
      seriesSeparator: ":",
    },
  };
  extensionStorage.setInstalledProviders([provider]);
  const oldLink = JSON.stringify({ videoId: "video:42:1", quality: "720p" });
  const newLink = JSON.stringify({ videoId: "video:42:1", quality: "1080p" });
  const oldItem = {
    id: oldLink,
    link: "show:42",
    provider: provider.value,
    title: "Example",
    episode: { link: oldLink, title: "Episode 1", seasonNumber: 1, episodeNumber: 1 },
    progress: 45,
  };
  const newItem = {
    ...oldItem,
    id: newLink,
    link: JSON.stringify({ showId: 42 }),
    episode: { ...oldItem.episode, link: newLink },
  };
  delete newItem.progress;
  watchHistoryStorage.addToWatchHistory(oldItem);
  watchHistoryStorage.addToWatchHistory(newItem);
  const history = watchHistoryStorage.getWatchHistory();
  assert.equal(history.length, 1);
  assert.equal(history[0].id, newLink);
  assert.equal(history[0].progress, 45);

  assert.equal(findProviderHistory(history, {
    ...newItem,
    episode: { ...newItem.episode, seasonNumber: 2 },
  }), undefined);
  assert.equal(findProviderHistory(history, { ...newItem, provider: "other" }), undefined);
  extensionStorage.setInstalledProviders([provider, { ...provider, source: { author: "second" } }]);
  assert.equal(findProviderHistory(history, oldItem), undefined);
});

test("repeated episode IDs use distinct links and retain the right legacy progress", async () => {
  const { resolveEpisodeIds } = await import(episodeIdentityUrl);
  const { findProviderHistory } = await import(linkIdentityUrl);
  const original = [
    { id: "shared", link: "first" },
    { id: "shared", link: "second" },
    { id: "stable", link: "third" },
  ];
  const rows = resolveEpisodeIds(original);
  assert.deepEqual(rows.map(row => row.id), ["first", "second", "stable"]);
  assert.equal(original[1].id, "shared");
  assert.equal(rows[2], original[2]);
  const record = { provider: "example", link: "series", id: "shared", episode: original[1], progress: 17 };
  const find = episode => findProviderHistory([record], { ...record, id: episode.id, episode });
  assert.equal(find(rows[0]), undefined);
  assert.equal(find(rows[1]), record);
});

test("legacy reused IDs keep progress isolated by provider, title and season", async () => {
  const { default: history } = await import(watchHistoryStoreUrl);
  const original = {
    id: "ep1", provider: "legacy", link: "show-1", title: "Show", timestamp: 1,
    episode: { link: "ep1", title: "Episode 1", seasonNumber: 1, episodeNumber: 1 },
  };
  const records = [
    original, { ...original, provider: "other" }, { ...original, link: "show-2" },
    { ...original, episode: { ...original.episode, seasonNumber: 2 } },
  ];
  records.forEach(item => history.getState().addItem(item));
  history.getState().updatePlaybackInfo("ep1", { currentTime: 55, duration: 100 }, original);
  const all = history.getState().history;
  assert.equal(all.length, 4);
  assert.equal(all[0].currentTime, 55);
  assert.equal(all[0].provider, "legacy");
  assert.equal(all[0].link, original.link);
  assert.equal(all[0].episode.seasonNumber, 1);
  assert.ok(all.slice(1).every(item => item.currentTime === 0));
  history.getState().removeItem({ link: original.link, provider: original.provider });
  assert.deepEqual(
    history.getState().history.map(item => [item.provider, item.link]).sort(),
    [["legacy", "show-2"], ["other", "show-1"]],
  );
});

test("mergeSyncManifests selects the newest progressClearedAt across devices", () => {
  const merged = mergeSyncManifests([
    {
      schemaVersion: 1,
      deviceId: "a",
      revision: 1,
      generatedAt: 100,
      downloads: {},
      history: {},
      tombstones: {},
      progressClearedAt: 5000,
    },
    {
      schemaVersion: 1,
      deviceId: "b",
      revision: 1,
      generatedAt: 200,
      downloads: {},
      history: {},
      tombstones: {},
      progressClearedAt: 9000,
    },
    {
      schemaVersion: 1,
      deviceId: "c",
      revision: 1,
      generatedAt: 300,
      downloads: {},
      history: {},
      tombstones: {},
    },
  ]);
  assert.equal(merged.progressClearedAt, 9000);
});

test("quality exclusion normalizes 4K, UHD, and p-suffixed labels", () => {
  assert.equal(normalizeStreamQuality("4K"), "2160p");
  assert.equal(normalizeStreamQuality("UHD"), "2160p");
  assert.equal(normalizeStreamQuality("1080"), "1080p");
  assert.equal(isExcludedQuality("4K UHD", ["4k"]), true);
  assert.equal(isExcludedQuality("1080p", ["1080p"]), true);
  assert.equal(isExcludedQuality("720", ["720p"]), true);
  assert.equal(isExcludedQuality("1080p", ["720p"]), false);
});

test("watched threshold setting clamps between 50 and 95 and drives isWatched", () => {
  assert.equal(settingsStorage.getWatchedPercent(), 85);
  settingsStorage.setWatchedPercent(20);
  assert.equal(settingsStorage.getWatchedPercent(), 50);
  assert.equal(isWatched(55, 100), true);
  settingsStorage.setWatchedPercent(95);
  assert.equal(settingsStorage.getWatchedPercent(), 95);
  assert.equal(isWatched(90, 100), false);
  assert.equal(isWatched(96, 100), true);
});

test("chronological episode ordering reverses descending lists and advances Up Next", () => {
  const desc = [
    { title: "Episode 3", link: "e3" },
    { title: "Episode 2", link: "e2" },
    { title: "Episode 1", link: "e1" },
  ];
  assert.equal(isDescendingEpisodeOrder(desc), true);
  const chrono = toChronologicalEpisodes(desc);
  assert.deepEqual(
    chrono.map((e) => e.link),
    ["e1", "e2", "e3"],
  );
  assert.deepEqual(
    episodesUpTo(chrono, "e2").map((e) => e.link),
    ["e1", "e2"],
  );

  const nextHistory = getWatchHistoryAfterMark(undefined, {
    title: "Show",
    providerValue: "p",
    infoUrl: "show://1",
    type: "series",
    seasonTitle: "Season 1",
    seasonEpisodes: chrono,
    markedEpisodes: [chrono[0]],
    watched: true,
    readProgress: () => undefined,
    now: 1234,
  });
  assert.equal(nextHistory?.episode?.link, "e2");
  assert.equal(nextHistory?.timestamp, 1234);
});

test("stable episode download matching finds downloads across reordered episodes and avoids collisions", () => {
  const id = createEpisodeDownloadId({
    baseTitle: "Show",
    groupTitle: "Season 1",
    itemIndex: 0,
    episodeName: "Episode 3",
    link: "https://provider/ep3",
  });
  assert.equal(id, "Show_SSeason 1_E3");

  const downloads = {
    [id]: {
      id,
      title: "Show SSeason 1 E3",
      infoUrl: "show://1",
      sourceLink: "https://provider/ep3",
      seasonTitle: "Season 1",
      episodeName: "Episode 3",
      status: "completed",
      filePath: "C:\\Videos\\ep3.mp4",
    },
  };
  const found = findEpisodeDownload(Object.values(downloads), {
    downloadId: "Show_SSeason 1_E1",
    infoUrl: "show://1",
    link: "https://provider/ep3",
    seasonTitle: "Season 1",
    episodeName: "Episode 3",
  });
  assert.equal(found?.id, id);

  const nonCollidingId = resolveEpisodeDownloadId(id, downloads, {
    downloadId: id,
    infoUrl: "show://1",
    link: "https://provider/ep4",
    seasonTitle: "Season 1",
    episodeName: "Episode 4",
  });
  assert.notEqual(nonCollidingId, id);
});

test("torrent season-pack file picker selects the matching episode", () => {
  const target = episodeTargetFromMetadata(
    JSON.stringify({ season: 2, episode: 3 }),
  );
  const files = [
    { index: 0, name: "Show.S02E01.1080p.mkv", size: 900_000_000 },
    { index: 1, name: "Show.S02E03.1080p.mkv", size: 700_000_000 },
    { index: 2, name: "Show.S02E10.1080p.mkv", size: 1_400_000_000 },
  ];
  assert.equal(pickVideoFileIndex(files, target), 1);
  assert.equal(pickVideoFileIndex(files, undefined), 2);
});

test("deprecatedProviderKeys and local JSON bundle import handle offline modules and errors", () => {
  const keys = deprecatedProviderKeys(
    [
      { value: "good", disabled: false, source: { author: "a", url: "u" } },
      { value: "old", disabled: true, source: { author: "a", url: "u" } },
    ],
    "fallback",
  );
  assert.equal(keys.has("a:old"), true);
  assert.equal(keys.has("a:good"), false);

  assert.throws(
    () =>
      parseProviderBundleJson(
        JSON.stringify({ app: "vega", version: 2, providers: {} }),
      ),
    /backup file/i,
  );

  const imported = importLocalProviderBundle(
    JSON.stringify({
      author: "OfflineAuthor",
      providers: [
        {
          value: "offline_demo",
          display_name: "Offline Demo",
          version: "1.0.0",
          adult: true,
          modules: {
            posts: "exports.getPosts = () => [];",
            meta: "exports.getMeta = () => ({});",
            stream: "exports.getStream = () => [];",
            catalog: "exports.catalog = [];",
          },
        },
      ],
    }),
    "bundle.json",
  );
  assert.equal(imported.isRemoteBacked, false);
  assert.equal(imported.bundledCount, 1);
  assert.equal(imported.autoInstalledProvider?.value, "offline_demo");
  assert.equal(imported.autoInstalledProvider?.adult, true);
});

test("live DVR timeline and split control style defaults normalize properly", () => {
  const timeline = playbackTimeline(
    { isLive: true, isSeekable: true, seekableDuration: 1800, liveEdge: 1800 },
    0,
  );
  assert.equal(timeline.canSeek, true);
  assert.equal(liveTimeLabel(1798, timeline), "LIVE");
  assert.equal(liveTimeLabel(1680, timeline), "-2:00");

  const style = normalizePlayerControlStyle({ labels: "short" });
  assert.equal(style.rightLabels, "short");
  assert.equal(style.splitBottomBar, true);
});

test("update channel selector and settings search history work as expected", () => {
  const releases = [
    { tag_name: "app-v2.4.0", html_url: "https://example.com/2.4.0" },
    { tag_name: "app-v2.5.0-beta.1", prerelease: true, html_url: "https://example.com/2.5.0-beta.1" },
    { tag_name: "app-v2.6.0-internal.1", prerelease: true, html_url: "https://example.com/2.6.0-internal.1" },
  ];
  assert.equal(selectUpdate(releases, "2.4.0", "stable"), undefined);
  assert.equal(selectUpdate(releases, "2.4.0", "beta")?.tag_name, "app-v2.5.0-beta.1");
  assert.equal(selectUpdate(releases, "2.4.0", "internal")?.tag_name, "app-v2.6.0-internal.1");

  const results = searchDesktopSettings("webview");
  assert.equal(results.some((r) => r.label === "Clear WebView Data"), true);
  recordSettingsSearch("webview");
  assert.deepEqual(getRecentSettingsSearches(), ["webview"]);
});

test("hasExcludedQualityInText matches normalized aliases in season labels", () => {
  assert.equal(hasExcludedQualityInText("Season 1 (2160p UHD)", ["4k"]), true);
  assert.equal(hasExcludedQualityInText("Season 1 (1080p)", ["4k"]), false);
});

test("buildOfflinePlayerStateForDownload marks episodes as localFile and sets doNotTrack when infoUrl missing", () => {
  const download = {
    id: "Show_S1_E1",
    title: "Show S1 E1",
    showName: "Show",
    episodeName: "Episode 1",
    seasonTitle: "Season 1",
    type: "series",
    filePath: "C:\\Downloads\\ep1.mp4",
    sourceLink: "https://provider/ep1",
    status: "completed",
  };
  const state = buildOfflinePlayerStateForDownload(download, { [download.id]: download });
  assert.equal(state.episodeList[0]?.localFile, true);
  assert.equal(state.doNotTrack, true);
});

test("parseProviderBundleJson rejects duplicate providers in array format", () => {
  const entry = {
    value: "dup_provider",
    display_name: "Dup",
    version: "1.0.0",
    modules: {
      posts: "exports.getPosts = () => [];",
      meta: "exports.getMeta = () => ({});",
      stream: "exports.getStream = () => [];",
      catalog: "exports.catalog = [];",
    },
  };
  assert.throws(
    () => parseProviderBundleJson(JSON.stringify([entry, entry]), "dup.json"),
    /Duplicate provider "dup_provider"/,
  );
});

test("searchDesktopSettings returns expected entries with valid targets", () => {
  const leftLabels = searchDesktopSettings("left controls labels");
  assert.equal(
    leftLabels.some(
      (r) =>
        r.label === "Left Controls Labels" &&
        r.targets?.includes("Control Labels"),
    ),
    true,
  );
  const textColor = searchDesktopSettings("text color");
  assert.equal(
    textColor.some(
      (r) => r.label === "Text Color" && r.target === "Subtitle Color",
    ),
    true,
  );
  const outline = searchDesktopSettings("outline");
  assert.equal(
    outline.some(
      (r) =>
        r.label === "Outline & Shadow" && r.targets?.includes("Outline Size"),
    ),
    true,
  );
  const updates = searchDesktopSettings("check for updates");
  assert.equal(
    updates.some(
      (r) =>
        r.label === "Check for Updates" && r.targets?.includes("Vega Desktop"),
    ),
    true,
  );
});

test("SETTINGS_SEARCH_ENTRIES map main settings and valid subspaces cleanly", () => {
  for (const entry of SETTINGS_SEARCH_ENTRIES) {
    if (entry.subspace !== undefined) {
      assert.equal(
        isValidSettingsSubspace(entry.subspace),
        true,
        `Invalid subspace "${entry.subspace}" for entry "${entry.label}"`,
      );
    }
  }

  assert.equal(isValidSettingsSubspace("unknown"), false);
  assert.equal(isValidSettingsSubspace(undefined), false);

  const byLabel = (label) => SETTINGS_SEARCH_ENTRIES.find((entry) => entry.label === label);

  for (const mainLabel of [
    "UI Scale",
    "Player Engine",
    "TV / Controller Mode",
    "Auto update providers",
    "Provider verification windows",
    "Check for Updates",
  ]) {
    assert.equal(byLabel(mainLabel)?.subspace, undefined, `${mainLabel} should stay on Main`);
  }

  assert.equal(byLabel("Seek Buttons")?.subspace, "player");
  assert.equal(byLabel("Left Controls Labels")?.subspace, "player");
  assert.equal(byLabel("Ambient lighting")?.subspace, "player");
  assert.equal(byLabel("Ambient intensity")?.subspace, "player");
  assert.equal(byLabel("Enable P2P Torrents")?.subspace, "player");
  assert.equal(byLabel("Enable P2P Torrents")?.tauriOnly, true);
  assert.equal(byLabel("Allow Torrent Seeding")?.subspace, "player");
  assert.equal(byLabel("Allow Torrent Seeding")?.tauriOnly, true);
  assert.equal(byLabel("Character Encoding")?.subspace, "subtitles");
  assert.equal(byLabel("Download Directory")?.subspace, "downloads");
  assert.equal(byLabel("Cloudflare WARP Mode")?.subspace, "network");
  assert.equal(byLabel("Anti-DPI Mode (ByeDPI)")?.subspace, "network");
  assert.equal(byLabel("TMDB API Key")?.subspace, "content");
  assert.equal(byLabel("Backup")?.subspace, "data");
  assert.equal(byLabel("Clear WebView Data")?.subspace, "data");
  assert.equal(byLabel("Detailed Logging")?.subspace, "advanced");
});

test("formatSelectedProviderSourcesLabel formats empty, single, and multiple selections", () => {
  assert.equal(formatSelectedProviderSourcesLabel([], false), "Add a source to begin");
  assert.equal(formatSelectedProviderSourcesLabel([], true), "Choose sources");
  assert.equal(
    formatSelectedProviderSourcesLabel(
      [{ name: "Primary", author: "primary-author", url: "https://example.test/one" }],
      true,
    ),
    "Primary",
  );
  assert.equal(
    formatSelectedProviderSourcesLabel(
      [
        { name: "Primary", author: "primary-author", url: "https://example.test/one" },
        { name: "  Secondary  ", author: "secondary-author", url: "https://example.test/two" },
        { author: "author-only", url: "https://example.test/three" },
      ],
      true,
    ),
    "Primary, Secondary, author-only",
  );
});
