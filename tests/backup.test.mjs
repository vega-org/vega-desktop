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

const contentState = {
  provider: { value: "" },
  installedProviders: [],
  setProvider(provider) {
    contentState.provider = provider;
  },
  setInstalledProviders(providers) {
    contentState.installedProviders = providers;
  },
};
const themeUpdates = [];
const watchListUpdates = [];
const historyUpdates = [];

const storageUrl = await compileModule("../src/platform/storage.ts");
const storageFacadeUrl = moduleUrl(`
  export * from ${JSON.stringify(storageUrl)};
`);

const settingsStorageUrl = moduleUrl(`
  import { mainStorage } from ${JSON.stringify(storageUrl)};
  export const SettingsKeys = {
    PRIMARY_COLOR: "primaryColor",
    IS_CUSTOM_THEME: "isCustomTheme",
    SHOW_TAB_BAR_LABELS: "showTabBarLabels",
    SHOW_CONTINUE_WATCHING: "showContinueWatching",
    HIDE_ADULT_PROVIDERS: "hideAdultProviders",
    HIDE_ADULT_FROM_CONTINUE_WATCHING: "hideAdultFromContinueWatching",
    CUSTOM_COLOR: "customColor",
    UI_SCALE: "uiScale",
    VERIFICATION_WINDOWS: "verificationWindows",
    AUTO_UPDATE_PROVIDERS: "autoUpdateProviders",
    HAPTIC_FEEDBACK: "hapticFeedback",
    NOTIFICATIONS_ENABLED: "notificationsEnabled",
    AUTO_CHECK_UPDATE: "autoCheckUpdate",
    AUTO_DOWNLOAD: "autoDownload",
    UPDATE_CHANNEL: "updateChannel",
    SHOW_MEDIA_CONTROLS: "showMediaControls",
    SHOW_HAMBURGER_MENU: "showHamburgerMenu",
    HIDE_SEEK_BUTTONS: "hideSeekButtons",
    SHOW_PLAYER_EPISODE_SIDEBAR: "showPlayerEpisodeSidebar",
    ENABLE_2X_GESTURE: "enable2xGesture",
    ENABLE_SWIPE_GESTURE: "enableSwipeGesture",
    WATCHED_PERCENT: "watchedPercent",
    PLAYER_CONTROL_STYLE: "playerControlStyle",
    EXCLUDED_QUALITIES: "excludedQualities",
    DOWNLOAD_CONCURRENCY: "downloadConcurrency",
    DOWNLOAD_CONNECTIONS: "downloadConnections",
    SUBTITLE_FONT_SIZE: "subtitleFontSize",
    SUBTITLE_BOTTOM_PADDING: "subtitleBottomPadding",
    SUBTITLE_TEXT_COLOR: "subtitleTextColor",
    SUBTITLE_FONT_FAMILY: "subtitleFontFamily",
    LIST_VIEW_TYPE: "viewType",
    TELEMETRY_OPT_IN: "telemetryOptIn",
    TMDB_API_KEY: "tmdbApiKey",
    TMDB_API_KEY_REVISION: "tmdbApiKeyRevision",
    WARP_ENABLED: "warpEnabled",
    BYEDPI_ENABLED: "byedpiEnabled",
    BYEDPI_CMD_ARGS: "byedpiCmdArgs",
    TV_MODE_ENABLED: "tvModeEnabled",
    INFO_PAGE_DYNAMIC_THEME: "infoPageDynamicTheme",
    SUBTITLE_FONT_WEIGHT: "subtitleFontWeight",
    SUBTITLE_OUTLINE_SIZE: "subtitleOutlineSize",
    SUBTITLE_OUTLINE_COLOR: "subtitleOutlineColor",
    SUBTITLE_SHADOW_COLOR: "subtitleShadowColor",
    SUBTITLE_SHADOW_SIZE: "subtitleShadowSize",
    SUBTITLE_SHADOW_STYLE: "subtitleShadowStyle",
    HARDWARE_ACCELERATION: "hardwareAcceleration",
    DEVTOOLS_SHORTCUTS_ENABLED: "devtoolsShortcutsEnabled",
    EXTERNAL_PLAYER_ENABLED: "externalPlayerEnabled",
    VLC_ENABLED: "vlcEnabled",
    PLAYER_ZOOM: "playerZoom",
    PLAYER_ENGINE: "playerEngine",
    TORRENT_ENABLED: "torrentEnabled",
    TORRENT_SEEDING_ENABLED: "torrentSeedingEnabled",
    DISCORD_PRESENCE_ENABLED: "discordPresenceEnabled",
    DISCORD_PRESENCE_DETAILS: "discordPresenceDetails",
  };
  export const settingsStorage = {
    getPrimaryColor: () => mainStorage.getString("primaryColor") || "#FFFFFF",
    isCustomTheme: () => mainStorage.getBool("isCustomTheme", false),
  };
`);

const providersStorageUrl = moduleUrl(`
  export const ProvidersKeys = { DISABLED_PROVIDERS: "disabledProviders" };
`);

const extensionStorageUrl = moduleUrl(`
  export const ExtensionKeys = {
    INSTALLED_PROVIDERS: "installedProviders",
    PROVIDER_SOURCES: "providerSources",
    PROVIDER_MODULES: "providerModules",
  };
`);

const linkIdentityUrl = await compileModule("../src/lib/providers/linkIdentity.ts", {
  "../storage/extensionStorage": moduleUrl("export const extensionStorage = { getInstalledProviders: () => [] };"),
  "./providerSources": await compileModule("../src/lib/providers/providerSources.ts"),
});
const watchHistoryStorageUrl = await compileModule(
  "../src/lib/storage/WatchHistoryStorage.ts",
  {
    "./StorageService": storageFacadeUrl,
    "../providers/linkIdentity": linkIdentityUrl,
  },
);

const watchListStorageUrl = await compileModule(
  "../src/lib/storage/WatchListStorage.ts",
  { "./StorageService": storageFacadeUrl },
);

const contentStoreUrl = moduleUrl(`
  globalThis.__vegaTestContentState ??= {
    provider: { value: "" },
    installedProviders: [],
    setProvider(p) { this.provider = p; },
    setInstalledProviders(ps) { this.installedProviders = ps; },
  };
  export default { getState: () => globalThis.__vegaTestContentState };
`);

const themeStoreUrl = moduleUrl(`
  globalThis.__vegaTestThemeUpdates ??= [];
  export default { setState: (s) => globalThis.__vegaTestThemeUpdates.push(s) };
`);

const watchListStoreUrl = moduleUrl(`
  globalThis.__vegaTestWatchListUpdates ??= [];
  export default { setState: (s) => globalThis.__vegaTestWatchListUpdates.push(s) };
`);

const watchHistoryStoreUrl = moduleUrl(`
  globalThis.__vegaTestHistoryUpdates ??= [];
  export default { setState: (s) => globalThis.__vegaTestHistoryUpdates.push(s) };
`);

globalThis.__vegaTestContentState = contentState;
globalThis.__vegaTestThemeUpdates = themeUpdates;
globalThis.__vegaTestWatchListUpdates = watchListUpdates;
globalThis.__vegaTestHistoryUpdates = historyUpdates;

const libraryBackupUrl = await compileModule("../src/lib/libraryBackup.ts", {
  "./storage/StorageService": storageFacadeUrl,
  "./storage/WatchListStorage": watchListStorageUrl,
  "./zustand/watchListStore": watchListStoreUrl,
});

const feedStoreState = { reloads: 0 };
const externalListStoreState = { reloads: 0 };
globalThis.__vegaTestFeedStoreState = feedStoreState;
globalThis.__vegaTestExternalListStoreState = externalListStoreState;

const feedStoreUrl = moduleUrl(`
  export default {
    getState: () => ({
      reloadFromStorage: () => { globalThis.__vegaTestFeedStoreState.reloads += 1; },
    }),
  };
`);
const externalListStoreUrl = moduleUrl(`
  export default {
    getState: () => ({
      reloadFromStorage: () => { globalThis.__vegaTestExternalListStoreState.reloads += 1; },
    }),
  };
`);

const feedTypesUrl = await compileModule("../src/lib/feed/feedTypes.ts");
const feedBackupUrl = await compileModule("../src/lib/feed/feedBackup.ts", {
  "../storage/StorageService": storageFacadeUrl,
  "../zustand/feedStore": feedStoreUrl,
  "./feedTypes": feedTypesUrl,
});
const externalListTypesUrl = await compileModule("../src/lib/library/externalListTypes.ts");
const externalListsBackupUrl = await compileModule("../src/lib/library/externalListsBackup.ts", {
  "../storage/StorageService": storageFacadeUrl,
  "../zustand/externalListStore": externalListStoreUrl,
  "./externalListTypes": externalListTypesUrl,
});

const backupUrl = await compileModule("../src/lib/backup.ts", {
  "./providers/linkIdentity": linkIdentityUrl,
  "./storage/StorageService": storageFacadeUrl,
  "./storage/SettingsStorage": settingsStorageUrl,
  "./storage/ProvidersStorage": providersStorageUrl,
  "./storage/extensionStorage": extensionStorageUrl,
  "./storage/WatchHistoryStorage": watchHistoryStorageUrl,
  "./zustand/contentStore": contentStoreUrl,
  "./zustand/themeStore": themeStoreUrl,
  "./zustand/watchHistrory": watchHistoryStoreUrl,
  "./libraryBackup": libraryBackupUrl,
  "./feed/feedBackup": feedBackupUrl,
  "./library/externalListsBackup": externalListsBackupUrl,
});

const { mainStorage, cacheStorage } = await import(storageUrl);
const { watchHistoryStorage } = await import(watchHistoryStorageUrl);
const { restoreLibraryBackup } = await import(libraryBackupUrl);
const {
  BACKUP_VERSION,
  createBackup,
  describeBackupSections,
  inspectBackupImport,
  parseBackup,
  restoreBackup,
} = await import(backupUrl);

test("rejects durable tables outside the selected backup sections", () => {
  const backup = {app: "vega", version: 2, settings: {}, durableLibrary: {devices: []}};
  assert.throws(() => parseBackup(JSON.stringify(backup)), /durable library/);
  const history = {...backup, history: [], durableLibrary: {history: []}};
  assert.deepEqual(parseBackup(JSON.stringify(history)).durableLibrary, {history: []});
  assert.throws(() => parseBackup(JSON.stringify({...history, durableLibrary: {progress: []}})));
});

// Exact validation logic from vega-mobile/src/lib/backup.ts
function assertValidMobileBackup(rawJson) {
  const data = JSON.parse(rawJson);
  assert.equal(data?.app, "vega");
  assert.equal(typeof data.version, "number");
  assert.ok(data.version <= 2, "version must be <= mobile BACKUP_VERSION (2)");
  const { settings, providers, library, history, progress } = data;
  const settingsValid =
    settings !== undefined &&
    settings !== null &&
    typeof settings === "object" &&
    !Array.isArray(settings);
  const providersValid =
    providers !== undefined &&
    providers !== null &&
    typeof providers === "object" &&
    !Array.isArray(providers) &&
    Array.isArray(providers.installed) &&
    Array.isArray(providers.sources) &&
    Array.isArray(providers.modules);
  assert.ok(
    !(settings !== undefined && !settingsValid) &&
      !(providers !== undefined && !providersValid) &&
      !(data.version < 2 && (!settingsValid || !providersValid)) &&
      !(
        settings === undefined &&
        providers === undefined &&
        library === undefined &&
        history === undefined &&
        progress === undefined
      ),
  );
  if (history !== undefined) {
    assert.ok(Array.isArray(history));
    for (const item of history) {
      assert.equal(typeof item.id, "string");
      assert.equal(typeof item.title, "string");
      if (item.episodeTitle !== undefined) assert.equal(typeof item.episodeTitle, "string");
      if (item.seasonTitle !== undefined) assert.equal(typeof item.seasonTitle, "string");
      assert.ok(item.episode && typeof item.episode === "object");
      assert.equal(typeof item.episode.title, "string");
      assert.equal(typeof item.episode.link, "string");
      assert.equal(typeof item.type, "string");
      if (item.poster !== undefined) assert.equal(typeof item.poster, "string");
      if (item.background !== undefined) assert.equal(typeof item.background, "string");
      assert.equal(typeof item.providerValue, "string");
      assert.equal(typeof item.infoUrl, "string");
      assert.equal(typeof item.position, "number");
      assert.ok(Number.isFinite(item.position));
      assert.equal(typeof item.duration, "number");
      assert.ok(Number.isFinite(item.duration));
      assert.equal(typeof item.updatedAt, "number");
      assert.ok(Number.isFinite(item.updatedAt));
    }
  }
  if (progress !== undefined) {
    assert.ok(progress && typeof progress === "object" && !Array.isArray(progress));
    for (const [key, entry] of Object.entries(progress)) {
      assert.equal(typeof key, "string");
      assert.ok(key.length > 0);
      assert.ok(entry && typeof entry === "object" && !Array.isArray(entry));
      assert.equal(typeof entry.position, "number");
      assert.ok(Number.isFinite(entry.position));
      assert.equal(typeof entry.duration, "number");
      assert.ok(Number.isFinite(entry.duration));
    }
  }
  return data;
}

const sampleProvider = {
  value: "vega",
  display_name: "Vega",
  type: "global",
  installed: true,
  disabled: false,
  version: "1.0.0",
  icon: "",
  source: { author: "vega", url: "https://example.com" },
};

beforeEach(() => {
  store.clear();
  contentState.provider = { value: "" };
  contentState.installedProviders = [];
  themeUpdates.length = 0;
  watchListUpdates.length = 0;
  historyUpdates.length = 0;
});

test("exports only selected sections and rejects empty selection", () => {
  assert.throws(
    () =>
      createBackup({
        settings: false,
        library: false,
        providers: false,
        history: false,
        progress: false,
      }),
    /Select at least one/,
  );

  mainStorage.setBool("hapticFeedback", false);
  const partial = parseBackup(
    JSON.stringify(
      createBackup({
        settings: true,
        library: false,
        providers: false,
        history: false,
        progress: false,
      }),
    ),
  );
  assert.equal(partial.version, BACKUP_VERSION);
  assert.equal("settings" in partial, true);
  assert.equal("library" in partial, false);
  assert.equal("providers" in partial, false);
  assert.equal("history" in partial, false);
  assert.equal("progress" in partial, false);
  assert.equal(describeBackupSections(partial), "settings");

  mainStorage.setArray("installedProviders", [sampleProvider]);
  restoreBackup(partial);
  assert.deepEqual(mainStorage.getArray("installedProviders"), [sampleProvider]);
  assert.equal(themeUpdates.length, 1);
});

test("accepts v1 full backups and rejects malformed v2 payloads atomically", () => {
  const v1 = {
    app: "vega",
    version: 1,
    createdAt: "",
    settings: { hapticFeedback: true },
    providers: { installed: [], sources: [], modules: [] },
  };
  assert.equal(parseBackup(JSON.stringify(v1)).version, 1);

  assert.throws(() => parseBackup("not json"), /not a Vega backup/);
  assert.throws(
    () => parseBackup(JSON.stringify({ app: "vega", version: BACKUP_VERSION + 1 })),
    /newer version/,
  );
  assert.throws(
    () => parseBackup(JSON.stringify({ app: "vega", version: BACKUP_VERSION })),
    /incomplete/,
  );
  assert.throws(
    () =>
      parseBackup(
        JSON.stringify({
          app: "vega",
          version: 1,
          createdAt: "",
          settings: { hapticFeedback: true },
        }),
      ),
    /incomplete/,
  );
  assert.throws(
    () =>
      parseBackup(
        JSON.stringify({
          app: "vega",
          version: 2,
          createdAt: "",
          history: [{ id: "bad" }],
        }),
      ),
    /invalid watch history/,
  );
  assert.throws(
    () =>
      parseBackup(
        JSON.stringify({
          app: "vega",
          version: 2,
          createdAt: "",
          progress: { ep1: { position: "x", duration: 100 } },
        }),
      ),
    /invalid watch progress/,
  );

  assert.throws(() =>
    restoreBackup({
      app: "vega",
      version: 2,
      createdAt: "",
      settings: { hapticFeedback: true },
      progress: { ep1: { position: Number.NaN, duration: 100 } },
    }),
  );
  assert.equal(mainStorage.contains("hapticFeedback"), false);
});

test("Mobile -> Desktop import restores mobile v2 backups cleanly", () => {
  const mobileBackup = {
    app: "vega",
    version: 2,
    createdAt: "2026-11-22T00:00:00.000Z",
    library: {
      items: [
        {
          title: "Andor",
          poster: "https://img.example/andor.jpg",
          link: "https://provider.example/andor",
          provider: "vega",
          collections: ["watchlist"],
        },
      ],
      collections: [
        {
          id: "watchlist",
          name: "Watchlist",
          icon: "bookmark",
          createdAt: 0,
          updatedAt: 0,
        },
      ],
    },
    settings: {
      primaryColor: "#FF5500",
      isCustomTheme: true,
      dynamicInfoAccent: false,
      launcherIcon: "ignored",
      alwaysCastMode: true,
    },
    providers: {
      installed: [sampleProvider],
      sources: [{ author: "vega", url: "https://example.com" }],
      modules: [
        {
          value: "vega",
          version: "1.0.0",
          modules: { posts: "exports.getPosts=[]" },
          cachedAt: 10,
        },
      ],
    },
    history: [
      {
        id: "https://provider.example/andor",
        title: "Andor",
        episodeTitle: "Episode 3",
        seasonTitle: "Season 1",
        episode: {
          title: "Episode 3",
          link: "https://provider.example/andor/ep3",
          sourceLink: "https://provider.example/andor/ep3",
        },
        type: "series",
        poster: "https://img.example/andor.jpg",
        providerValue: "vega",
        infoUrl: "https://provider.example/andor",
        position: 420,
        duration: 2400,
        updatedAt: 5000,
      },
    ],
    progress: {
      "https://provider.example/andor/ep3": { position: 420, duration: 2400 },
      "https://provider.example/andor/ep2": { position: 2400, duration: 2400 },
    },
  };

  const parsed = parseBackup(JSON.stringify(mobileBackup));
  assert.equal(
    describeBackupSections(parsed),
    "settings, library, providers, watch history, watch progress",
  );
  restoreBackup(parsed);

  assert.equal(mainStorage.getString("primaryColor"), "#FF5500");
  assert.equal(mainStorage.getBool("isCustomTheme"), true);
  assert.equal(mainStorage.getBool("infoPageDynamicTheme"), false);
  assert.equal(mainStorage.contains("alwaysCastMode"), false);

  const history = watchHistoryStorage.getWatchHistory();
  assert.equal(history.length, 1);
  assert.equal(history[0].link, "https://provider.example/andor");
  assert.equal(history[0].provider, "vega");
  assert.equal(history[0].progress, 420);
  assert.equal(history[0].duration, 2400);
  assert.equal(history[0].timestamp, 5000);
  assert.equal(historyUpdates.length, 1);
  assert.deepEqual(JSON.parse(cacheStorage.getString("https://provider.example/andor/ep3")), {
    position: 420,
    duration: 2400,
  });
  assert.deepEqual(JSON.parse(cacheStorage.getString("https://provider.example/andor/ep2")), {
    position: 2400,
    duration: 2400,
  });
});

test("Desktop -> Mobile export passes mobile validation and filters device-local entries", () => {
  mainStorage.setBool("infoPageDynamicTheme", true);
  mainStorage.setNumber("uiScale", 110);
  mainStorage.setArray("installedProviders", [sampleProvider]);
  mainStorage.setArray("providerSources", [{ author: "vega", url: "https://example.com" }]);
  mainStorage.setArray("providerModules", []);

  watchHistoryStorage.addToWatchHistory({
    id: "C:\\Downloads\\Andor_E01.mkv",
    title: "Andor",
    link: "https://provider.example/andor",
    provider: "vega",
    timestamp: 2000,
    progress: 300,
    duration: 1800,
    episodeTitle: "Episode 1",
    seasonTitle: "Season 1",
    isSeries: true,
    poster: undefined,
    episode: {
      title: "Episode 1",
      link: "C:\\Downloads\\Andor_E01.mkv",
      sourceLink: "https://provider.example/andor/ep1",
    },
  });
  watchHistoryStorage.addToWatchHistory({
    id: "local-1",
    title: "Local Film",
    link: "local://film",
    provider: "local",
    timestamp: 3000,
    progress: 50,
    duration: 1000,
  });
  watchHistoryStorage.addToWatchHistory({
    id: "marked-watched",
    title: "Marked Show",
    link: "https://provider.example/marked",
    provider: "vega",
    timestamp: 4000,
    progress: 1,
    duration: 1,
  });

  cacheStorage.setString("https://provider.example/andor/ep1", JSON.stringify({ position: 310, duration: 1800 }));
  cacheStorage.setString("C:\\Downloads\\Andor_E01.mkv", JSON.stringify({ position: 310, duration: 1800 }));
  cacheStorage.setString("/tmp/movie.mkv", JSON.stringify({ position: 10, duration: 100 }));
  cacheStorage.setString("file:///storage/emulated/0/x.mp4", JSON.stringify({ position: 10, duration: 100 }));
  cacheStorage.setString("unrelated-cache-key", JSON.stringify({ title: "Cached Info" }));

  const serialized = JSON.stringify(createBackup());
  const mobileValidated = assertValidMobileBackup(serialized);

  assert.equal(mobileValidated.settings.infoPageDynamicTheme, true);
  assert.equal(mobileValidated.settings.dynamicInfoAccent, true);
  assert.equal(mobileValidated.settings.uiScale, 110);
  assert.equal(mobileValidated.history.length, 1);
  assert.equal(mobileValidated.history[0].id, "https://provider.example/andor");
  assert.equal(mobileValidated.history[0].episode.link, "https://provider.example/andor/ep1");
  assert.equal(mobileValidated.history[0].providerValue, "vega");
  assert.equal("poster" in mobileValidated.history[0], false);
  assert.deepEqual(mobileValidated.progress, {
    "https://provider.example/andor/ep1": { position: 310, duration: 1800 },
  });
});

test("history round-trip preserves episode numbers and titles shared by different providers", () => {
  for (const provider of ["first", "second"]) {
    watchHistoryStorage.addToWatchHistory({
      provider, id: "watch", link: "show", title: "Show", duration: 100, progress: 20,
      episode: { link: "watch", title: "Pilot", seasonNumber: 1, episodeNumber: 1 },
    });
  }
  const backup = createBackup({ history: true });
  assert.equal(backup.history.length, 2);
  restoreBackup(backup, { modes: { history: "replace" } });
  restoreBackup(backup, { modes: { history: "merge" } });
  const restored = watchHistoryStorage.getWatchHistory();
  assert.deepEqual(restored.map(row => row.provider).sort(), ["first", "second"]);
  assert.ok(restored.every(row => row.episode.seasonNumber === 1 && row.episode.episodeNumber === 1));
});

test("merges history by keeping newer entries and progress by keeping higher watched ratio", () => {
  watchHistoryStorage.addToWatchHistory({
    id: "ep-a",
    title: "Show A",
    link: "https://example.com/a",
    provider: "demo",
    timestamp: 500,
    progress: 50,
    duration: 1000,
  });
  watchHistoryStorage.addToWatchHistory({
    id: "ep-b",
    title: "Show B",
    link: "https://example.com/b",
    provider: "demo",
    timestamp: 100,
    progress: 10,
    duration: 1000,
  });
  cacheStorage.setString("kept", JSON.stringify({ position: 900, duration: 1000 }));
  cacheStorage.setString("raised", JSON.stringify({ position: 100, duration: 1000 }));

  restoreBackup({
    app: "vega",
    version: 2,
    createdAt: "",
    history: [
      {
        id: "https://example.com/a",
        title: "Show A",
        episode: { id: "ep-a", title: "Ep 1", link: "ep-a" },
        type: "series",
        providerValue: "demo",
        infoUrl: "https://example.com/a",
        position: 20,
        duration: 1000,
        updatedAt: 200,
      },
      {
        id: "https://example.com/b",
        title: "Show B",
        episode: { id: "ep-b", title: "Ep 1", link: "ep-b" },
        type: "series",
        providerValue: "demo",
        infoUrl: "https://example.com/b",
        position: 800,
        duration: 1000,
        updatedAt: 900,
      },
    ],
    progress: {
      kept: { position: 100, duration: 1000 },
      raised: { position: 950, duration: 1000 },
      added: { position: 50, duration: 100 },
    },
  });

  const history = watchHistoryStorage.getWatchHistory();
  assert.deepEqual(
    history.map((item) => [item.id, item.timestamp]),
    [
      ["ep-b", 900],
      ["ep-a", 500],
    ],
  );
  assert.deepEqual(JSON.parse(cacheStorage.getString("kept")), { position: 900, duration: 1000 });
  assert.deepEqual(JSON.parse(cacheStorage.getString("raised")), { position: 950, duration: 1000 });
  assert.deepEqual(JSON.parse(cacheStorage.getString("added")), { position: 50, duration: 100 });
});

test("inspectBackupImport detects existing non-settings data without false positives on default watchlist", () => {
  mainStorage.setArray("library-collections", [
    { id: "watchlist", name: "Watchlist", icon: "bookmark", createdAt: 0, updatedAt: 0 },
  ]);

  const backup = {
    app: "vega",
    version: 2,
    createdAt: "",
    settings: { uiScale: 110 },
    library: {
      items: [{ title: "Andor", poster: "", link: "/andor", provider: "vega" }],
      collections: [{ id: "watchlist", name: "Watchlist", icon: "bookmark", createdAt: 0, updatedAt: 0 }],
    },
    history: [
      {
        id: "/andor",
        title: "Andor",
        episode: { title: "Ep 1", link: "ep-1" },
        type: "series",
        providerValue: "vega",
        infoUrl: "/andor",
        position: 50,
        duration: 500,
        updatedAt: 1000,
      },
    ],
    progress: { "ep-1": { position: 50, duration: 500 } },
    providers: { installed: [sampleProvider], sources: [], modules: [] },
  };

  const cleanInspection = inspectBackupImport(backup);
  assert.equal(cleanInspection.hasSettings, true);
  assert.equal(cleanInspection.hasAnyConflict, false);
  assert.deepEqual(
    cleanInspection.sections.map((s) => [s.key, s.hasExisting]),
    [
      ["library", false],
      ["history", false],
      ["progress", false],
      ["providers", false],
    ],
  );

  mainStorage.setArray("watchlist", [{ title: "Existing", poster: "", link: "/existing", provider: "vega" }]);
  watchHistoryStorage.addToWatchHistory({
    id: "ep-old",
    title: "Old Show",
    link: "/old",
    provider: "vega",
    timestamp: 200,
    progress: 10,
    duration: 100,
  });
  cacheStorage.setString("ep-old", JSON.stringify({ position: 10, duration: 100 }));
  mainStorage.setArray("installedProviders", [sampleProvider]);

  const conflictInspection = inspectBackupImport(backup);
  assert.equal(conflictInspection.hasAnyConflict, true);
  assert.deepEqual(
    conflictInspection.sections.map((s) => [s.key, s.hasExisting, s.existingCount, s.backupCount]),
    [
      ["library", true, 1, 1],
      ["history", true, 1, 1],
      ["progress", true, 1, 1],
      ["providers", true, 1, 1],
    ],
  );
});

test("supports merge and replace modes across library, history, progress, and providers", () => {
  mainStorage.setArray("watchlist", [
    {
      title: "Local Only",
      poster: "p1",
      link: "/local-only",
      provider: "vega",
      collections: ["watchlist"],
      updatedAt: 100,
    },
    {
      title: "Shared Show Old",
      poster: "p2",
      link: "/shared",
      provider: "vega",
      collections: ["watchlist"],
      updatedAt: 100,
    },
  ]);
  mainStorage.setArray("library-collections", [
    { id: "watchlist", name: "Watchlist", icon: "bookmark", createdAt: 0, updatedAt: 0 },
    { id: "c-local", name: "Local Cat", icon: "star", createdAt: 10, updatedAt: 10 },
  ]);
  watchHistoryStorage.addToWatchHistory({
    id: "ep-local",
    title: "Local History",
    link: "/local-history",
    provider: "vega",
    timestamp: 900,
    progress: 120,
    duration: 1000,
  });
  cacheStorage.setString("ep-local", JSON.stringify({ position: 120, duration: 1000 }));
  cacheStorage.setString("unrelated-metadata", JSON.stringify({ title: "Keep Me" }));
  mainStorage.setArray("installedProviders", [sampleProvider]);
  mainStorage.setArray("providerSources", [{ author: "vega", url: "https://example.com" }]);
  contentState.provider = sampleProvider;

  const otherProvider = {
    ...sampleProvider,
    value: "other",
    display_name: "Other",
    source: { author: "other", url: "https://other.example" },
  };
  const backup = {
    app: "vega",
    version: 2,
    createdAt: "",
    library: {
      items: [
        {
          title: "Shared Show New",
          poster: "p2-new",
          link: "/shared",
          provider: "vega",
          collections: ["c-backup"],
          updatedAt: 500,
        },
        {
          title: "Imported Only",
          poster: "p3",
          link: "/imported-only",
          provider: "other",
          collections: ["c-backup"],
          updatedAt: 400,
        },
      ],
      collections: [
        { id: "watchlist", name: "Watchlist", icon: "bookmark", createdAt: 0, updatedAt: 0 },
        { id: "c-backup", name: "Backup Cat", icon: "film", createdAt: 20, updatedAt: 20 },
      ],
    },
    history: [
      {
        id: "/imported-history",
        title: "Imported History",
        episode: { id: "ep-imported", title: "Ep 1", link: "ep-imported" },
        type: "series",
        providerValue: "other",
        infoUrl: "/imported-history",
        position: 300,
        duration: 1000,
        updatedAt: 400,
      },
    ],
    progress: {
      "ep-imported": { position: 300, duration: 1000 },
    },
    providers: {
      installed: [otherProvider],
      sources: [{ author: "other", url: "https://other.example" }],
      modules: [],
      selected: otherProvider,
    },
  };

  restoreBackup(backup, {
    modes: {
      library: "merge",
      history: "replace",
      progress: "replace",
      providers: "merge",
    },
  });

  const mergedWatchlist = mainStorage.getArray("watchlist");
  assert.deepEqual(
    mergedWatchlist.map((i) => i.link),
    ["/local-only", "/shared", "/imported-only"],
  );
  const shared = mergedWatchlist.find((i) => i.link === "/shared");
  assert.equal(shared.title, "Shared Show New");
  assert.deepEqual(shared.collections, ["watchlist", "c-backup"]);

  assert.deepEqual(
    mainStorage.getArray("library-collections").map((c) => c.id),
    ["watchlist", "c-local", "c-backup"],
  );

  // History and progress were overridden, keeping unrelated cache intact.
  assert.deepEqual(
    watchHistoryStorage.getWatchHistory().map((h) => h.id),
    ["ep-imported"],
  );
  assert.equal(cacheStorage.getString("ep-local"), undefined);
  assert.deepEqual(JSON.parse(cacheStorage.getString("ep-imported")), {
    position: 300,
    duration: 1000,
  });
  assert.deepEqual(JSON.parse(cacheStorage.getString("unrelated-metadata")), {
    title: "Keep Me",
  });

  // Providers were merged and active provider preserved.
  assert.deepEqual(
    mainStorage.getArray("installedProviders").map((p) => p.value),
    ["vega", "other"],
  );
  assert.equal(contentState.provider.value, "vega");

  // Re-running with library: "replace" & providers: "replace" overrides existing items.
  restoreBackup(backup, {
    modes: {
      library: "replace",
      providers: "replace",
    },
  });
  assert.deepEqual(
    mainStorage.getArray("watchlist").map((i) => i.link),
    ["/shared", "/imported-only"],
  );
  assert.deepEqual(
    mainStorage.getArray("installedProviders").map((p) => p.value),
    ["other"],
  );
  assert.equal(contentState.provider.value, "other");
});

test("provider merge keeps local configuration and modules when a backup conflicts", () => {
  const localModule = { value: "vega", sourceAuthor: "vega", modules: { posts: "local" }, cachedAt: 1 };
  mainStorage.setArray("installedProviders", [sampleProvider]);
  mainStorage.setArray("providerSources", [sampleProvider.source]);
  mainStorage.setArray("providerModules", [localModule]);
  const source = { ...sampleProvider.source, url: "https://other.example" };
  const backup = { app: "vega", version: 2, providers: {
    installed: [{ ...sampleProvider, source, disabled: true }],
    sources: [source], modules: [{ ...localModule, modules: { posts: "remote" }, cachedAt: 2 }],
    disabled: ["vega"],
  } };
  restoreBackup(backup, { modes: { providers: "merge" } });
  assert.deepEqual(mainStorage.getArray("installedProviders"), [sampleProvider]);
  assert.deepEqual(mainStorage.getArray("providerSources"), [sampleProvider.source]);
  assert.deepEqual(mainStorage.getArray("providerModules"), [localModule]);
  assert.deepEqual(mainStorage.getArray("disabledProviders"), []);
});

test("malformed provider sections cannot replace installed data or partially restore settings", () => {
  mainStorage.setArray("installedProviders", [sampleProvider]);
  for (const invalid of [{ installed: [{}] }, { sources: [null] }, { modules: [{ value: "x", modules: [] }] }]) {
    const backup = { app: "vega", version: 2, settings: { hapticFeedback: true },
      providers: { installed: [], sources: [], modules: [], ...invalid } };
    assert.throws(() => parseBackup(JSON.stringify(backup)), /invalid provider/i);
    assert.throws(() => restoreBackup(backup, { modes: { providers: "replace" } }), /invalid provider/i);
    assert.deepEqual(mainStorage.getArray("installedProviders"), [sampleProvider]);
    assert.equal(mainStorage.contains("hapticFeedback"), false);
  }
});

test("provider merge keys by sourceAuthor:value, deduplicates sources, and replace clears stale disabled/selected", () => {
  const providerA = {
    ...sampleProvider,
    value: "shared_slug",
    display_name: "Author A Shared",
    source: { author: "authorA", url: "https://a.example" },
  };
  const providerB = {
    ...sampleProvider,
    value: "shared_slug",
    display_name: "Author B Shared",
    source: { author: "authorB", url: "https://b.example" },
  };
  mainStorage.setArray("installedProviders", [providerA]);
  mainStorage.setArray("providerSources", [
    { author: "authorA", url: "https://a.example", isDefault: true },
  ]);
  mainStorage.setArray("providerModules", [
    {
      value: "shared_slug",
      sourceAuthor: "authorA",
      version: "1.0.0",
      modules: { posts: "a" },
      cachedAt: 100,
    },
  ]);
  mainStorage.setArray("disabledProviders", ["old-disabled"]);
  contentState.provider = providerA;

  restoreBackup(
    {
      app: "vega",
      version: 2,
      createdAt: "",
      providers: {
        installed: [providerB],
        sources: [
          { author: "authorA", url: "https://a.example", isDefault: false },
          { author: "authorB", url: "https://b.example", isDefault: true },
        ],
        modules: [
          {
            value: "shared_slug",
            sourceAuthor: "authorB",
            version: "1.0.0",
            modules: { posts: "b" },
            cachedAt: 50,
          },
        ],
      },
    },
    { modes: { providers: "merge" } },
  );

  const mergedProviders = mainStorage.getArray("installedProviders");
  assert.equal(mergedProviders.length, 2);
  assert.deepEqual(
    mergedProviders.map((p) => `${p.source.author}:${p.value}`),
    ["authorA:shared_slug", "authorB:shared_slug"],
  );

  const mergedModules = mainStorage.getArray("providerModules");
  assert.equal(mergedModules.length, 2);
  assert.deepEqual(
    mergedModules.map((m) => `${m.sourceAuthor}:${m.value}`),
    ["authorA:shared_slug", "authorB:shared_slug"],
  );

  const mergedSources = mainStorage.getArray("providerSources");
  assert.equal(mergedSources.length, 2);
  assert.equal(
    mergedSources.filter((s) => s.isDefault).length,
    1,
  );
  assert.equal(
    mergedSources.find((s) => s.author === "authorA")?.isDefault,
    true,
  );

  // Replace with empty disabled and no selected clears stale values.
  restoreBackup(
    {
      app: "vega",
      version: 2,
      createdAt: "",
      providers: {
        installed: [],
        sources: [],
        modules: [],
      },
    },
    { modes: { providers: "replace" } },
  );
  assert.deepEqual(mainStorage.getArray("disabledProviders"), []);
  assert.equal(contentState.provider.value, "");
});

test("history merge + progress replace does not leak history progress into cacheStorage", () => {
  cacheStorage.setString("ep-1", JSON.stringify({ position: 99, duration: 100 }));
  restoreBackup(
    {
      app: "vega",
      version: 2,
      createdAt: "",
      history: [
        {
          id: "/show",
          title: "Show",
          episode: { id: "ep-1", title: "Ep 1", link: "ep-1" },
          type: "series",
          providerValue: "vega",
          infoUrl: "/show",
          position: 500,
          duration: 1000,
          updatedAt: 2000,
        },
      ],
      progress: {
        "ep-2": { position: 250, duration: 1000 },
      },
    },
    { modes: { history: "merge", progress: "replace" } },
  );

  assert.equal(cacheStorage.getString("ep-1"), undefined);
  assert.deepEqual(JSON.parse(cacheStorage.getString("ep-2")), {
    position: 250,
    duration: 1000,
  });
  assert.equal(watchHistoryStorage.getWatchHistory()[0]?.id, "ep-1");
});

test("restoreLibraryBackup merge preserves legacy default Watchlist when collections key is absent", () => {
  mainStorage.setArray("watchlist", [
    { title: "Legacy Item", poster: "", link: "/legacy", provider: "vega" },
  ]);

  restoreLibraryBackup(
    {
      items: [
        {
          title: "Imported Item",
          poster: "",
          link: "/imported",
          provider: "vega",
          collections: ["c-custom"],
        },
      ],
      collections: [
        { id: "c-custom", name: "Custom", icon: "star", createdAt: 10, updatedAt: 10 },
      ],
    },
    "merge",
  );

  const collections = mainStorage.getArray("library-collections");
  assert.deepEqual(
    collections.map((c) => c.id),
    ["watchlist", "c-custom"],
  );
});

test("inspectBackupImport sets source existingLabel when sources are present", () => {
  mainStorage.setArray("providerSources", [
    { author: "demo", url: "https://example.com" },
  ]);
  const inspection = inspectBackupImport({
    app: "vega",
    version: 2,
    createdAt: "",
    providers: { installed: [sampleProvider], sources: [], modules: [] },
  });
  assert.equal(inspection.hasAnyConflict, true);
  assert.equal(inspection.sections[0]?.existingLabel, "1 source existing");
  assert.equal(inspection.sections[0]?.backupLabel, "1 providers in backup");
});

test("playerControlStyle round-trips in backup", () => {
  const style = {
    splitBottomBar: false,
    labels: "short",
    rightLabels: "hidden",
    alignment: "center",
  };
  mainStorage.setObject("playerControlStyle", style);

  const raw = JSON.stringify(
    createBackup({
      settings: true,
      library: false,
      providers: false,
      history: false,
      progress: false,
    }),
  );
  store.clear();

  const parsed = parseBackup(raw);
  restoreBackup(parsed);
  assert.deepEqual(mainStorage.getObject("playerControlStyle"), style);
});

test("torrent settings round-trip in backup", () => {
  mainStorage.setBool("torrentEnabled", true);
  mainStorage.setBool("torrentSeedingEnabled", false);

  const raw = JSON.stringify(
    createBackup({
      settings: true,
      library: false,
      providers: false,
      history: false,
      progress: false,
    }),
  );
  store.clear();

  const parsed = parseBackup(raw);
  restoreBackup(parsed);
  assert.equal(mainStorage.getBool("torrentEnabled", false), true);
  assert.equal(mainStorage.getBool("torrentSeedingEnabled", true), false);
});

test("Mobile 6 backup restores Feed, flags followedShows as unsupported, and never installs providers", () => {
  const mobileBackup = {
    app: "vega",
    version: 2,
    createdAt: "2026-12-20T00:00:00.000Z",
    feed: {
      catalogs: [
        {
          id: "tmdb-trending",
          name: "Trending",
          service: "tmdb",
          source: { kind: "tmdb-preset", preset: "trending" },
          createdAt: 1,
          updatedAt: 2,
        },
        {
          id: "prov-row",
          name: "Missing Provider Row",
          service: "provider",
          source: {
            kind: "provider-catalog",
            providerValue: "uninstalled-prov",
            providerName: "Uninstalled",
            filter: "latest",
            categoryType: "catalog",
          },
          createdAt: 3,
          updatedAt: 4,
        },
      ],
      defaultsSeeded: true,
      settings: { showHero: true, showSearch: true },
    },
    followedShows: [{ id: "show-1" }],
  };

  const parsed = parseBackup(JSON.stringify(mobileBackup));
  const inspection = inspectBackupImport(parsed);
  assert.deepEqual(inspection.unsupportedSections, [
    {
      key: "followedShows",
      title: "Followed shows",
      reason: "Not supported on Vega Desktop — will be skipped",
    },
  ]);

  restoreBackup(parsed, { modes: { feed: "replace" } });
  const storedFeed = mainStorage.getObject("feed-config-v1");
  assert.equal(storedFeed.catalogs.length, 2);
  assert.equal(storedFeed.showHero, true);
  assert.equal(storedFeed.showSearch, true);
  // Restoring a provider-catalog row must never install or seed a provider or source.
  assert.equal(mainStorage.getArray("installedProviders"), undefined);
  assert.equal(mainStorage.getArray("providerSources"), undefined);
  assert.ok(feedStoreState.reloads > 0);

  // Duplicate merge import is idempotent.
  restoreBackup(parsed, { modes: { feed: "merge" } });
  assert.equal(mainStorage.getObject("feed-config-v1").catalogs.length, 2);
});

test("external lists backup filters local links, rejects malformed payloads atomically, and merges idempotently", () => {
  mainStorage.setArray("library-imported-lists", [
    {
      id: "imp-1",
      service: "anilist",
      name: "Alice Anime",
      target: { type: "anilist-user", username: "alice" },
      createdAt: 100,
    },
  ]);
  mainStorage.setObject("library-external-attachments", {
    "anilist:1": {
      provider: "demo-prov",
      link: "https://demo.example/1",
      title: "Show 1",
      attachedAt: 200,
    },
    "anilist:local": {
      provider: "local",
      link: "local:disk-1",
      title: "Local Show",
      attachedAt: 300,
    },
  });

  const exported = createBackup({ externalLists: true });
  assert.equal(exported.externalLists.importedLists.length, 1);
  assert.deepEqual(Object.keys(exported.externalLists.attachments), ["anilist:1"]);

  // Malformed externalLists fails atomically before modifying state.
  assert.throws(() =>
    restoreBackup({
      app: "vega",
      version: 2,
      createdAt: "",
      settings: { discordPresenceEnabled: true },
      externalLists: { importedLists: [{ bad: true }] },
    }),
  );
  assert.equal(mainStorage.contains("discordPresenceEnabled"), false);

  // Duplicate merge keeps one copy and preserves local link and zero providers.
  restoreBackup(exported, { modes: { externalLists: "merge" } });
  assert.equal(mainStorage.getArray("library-imported-lists").length, 1);
  assert.equal(Boolean(mainStorage.getObject("library-external-attachments")["anilist:local"]), true);
  assert.equal(mainStorage.getArray("installedProviders"), undefined);
  assert.ok(externalListStoreState.reloads > 0);
});

test("restore excludes device-local progress and preserves local links even on key collisions", () => {
  const paths = ["file:///movies/one.mkv", "C:\\Movies\\two.mkv", "/mnt/three.mkv", "\\\\nas\\share\\four.mkv"];
  const local = { position: 1, duration: 1 };
  for (const path of paths) cacheStorage.setObject(path, local);
  const link = { provider: "local", link: "local:disk-1", title: "Video", attachedAt: 1 };
  mainStorage.setObject("library-external-attachments", { video: link });
  const backup = createBackup({ progress: true, externalLists: true });
  assert.deepEqual(backup.progress, {});
  backup.externalLists.attachments.video = { ...link, provider: "remote", link: "remote", attachedAt: 2 };
  for (const path of paths) backup.progress[path] = { position: 8, duration: 8 };
  const section = inspectBackupImport(backup).sections.find(item => item.key === "progress");
  assert.equal(section.existingCount, 0);
  assert.equal(section.backupCount, 0);
  for (const mode of ["merge", "replace"]) {
    restoreBackup(backup, { modes: { progress: mode, externalLists: mode } });
    for (const path of paths) assert.deepEqual(cacheStorage.getObject(path), local);
    assert.deepEqual(mainStorage.getObject("library-external-attachments").video, link);
  }
});

test("malformed Feed filters and mismatched personal services fail before restore changes data", () => {
  const row = { id: "personal", service: "trakt", name: "My list", createdAt: 1, updatedAt: 1,
    source: { kind: "trakt-personal", tabId: "watchlist" } };
  for (const catalogs of [[{ ...row, filters: { genre: 42 } }], [{ ...row, service: "anilist" }],
    [{ ...row, source: { kind: "trakt-public-list" } }], [row, row]]) {
    assert.throws(() => restoreBackup({ feed: { catalogs }, externalLists: { importedLists: [] } }), /invalid feed/i);
    assert.equal(mainStorage.contains("library-imported-lists"), false);
    assert.equal(mainStorage.contains("feed-config-v1"), false);
  }
});

test("Feed rows follow merged list targets even with ID collisions or repeat imports", () => {
  const alice = { id: "local", service: "anilist", name: "Alice", createdAt: 1,
    target: { type: "anilist-user", username: "Alice" } };
  mainStorage.setArray("library-imported-lists", [alice]);
  const importedLists = [
    { ...alice, id: "other" },
    { ...alice, name: "Bob", target: { type: "anilist-user", username: "bob" } },
  ];
  const catalogs = importedLists.map(list => ({
    id: list.name, service: "library", name: list.name, createdAt: 1, updatedAt: 1,
    source: { kind: "library-imported", importedListId: list.id },
  }));
  const backup = { app: "vega", version: 2, createdAt: "", externalLists: { importedLists }, feed: { catalogs } };
  for (const mode of ["merge", "replace"]) {
    restoreBackup(backup, { modes: { externalLists: "merge", feed: mode } });
    const lists = mainStorage.getArray("library-imported-lists");
    const rows = mainStorage.getObject("feed-config-v1").catalogs;
    assert.equal(lists.length, 2);
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(lists.find(list => list.id === row.source.importedListId)?.name, row.name);
    }
  }
  assert.equal(catalogs[0].source.importedListId, "other");
});

test("backup exports eligible preferences while excluding credentials, queues, matches, and caches", () => {
  mainStorage.setBool("discordPresenceEnabled", true);
  mainStorage.setBool("discordPresenceDetails", false);
  mainStorage.setBool("tracking:anime-only:anilist", false);
  mainStorage.setBool("tracking:mapping-enabled", true);
  mainStorage.setBool("tracking:auto-update-toast-v1", true);

  // Device-local / account-scoped keys that must never appear in exported settings.
  mainStorage.setObject("tracking:pending-v1:[\"trakt\",\"alice\"]", [{ action: "watched" }]);
  mainStorage.setObject("tracking:match-v1:[\"trakt\",\"alice\",\"series\",\"s\"]", { id: "1" });
  mainStorage.setBool("tracking:auto-enabled-v1:[\"trakt\",\"alice\"]", true);
  mainStorage.setString("tracking:combine-anime", "[\"mal\",\"ani\"]");

  const exported = createBackup({ settings: true });
  assert.equal(exported.settings.discordPresenceEnabled, true);
  assert.equal(exported.settings.discordPresenceDetails, false);
  assert.equal(exported.settings["tracking:anime-only:anilist"], false);
  assert.equal(exported.settings["tracking:mapping-enabled"], true);
  assert.equal(exported.settings["tracking:auto-update-toast-v1"], true);

  const raw = JSON.stringify(exported);
  assert.equal(raw.includes("tracking:pending-v1"), false);
  assert.equal(raw.includes("tracking:match-v1"), false);
  assert.equal(raw.includes("tracking:auto-enabled-v1"), false);
  assert.equal(raw.includes("tracking:combine-anime"), false);
});

test("syncService allowlist never exports credentials, tracking queues, or external caches", async () => {
  const source = await readFile(new URL("../src/lib/sync/syncService.ts", import.meta.url), "utf8");
  for (const forbidden of [
    "tracking:pending-v1",
    "tracking:match-v1",
    "read_tracker_credential",
    "tracker_credentials",
    "library-external-attachments",
    "feed-config-v1",
  ]) {
    assert.equal(source.includes(forbidden), false, `syncService must not include ${forbidden}`);
  }
});
