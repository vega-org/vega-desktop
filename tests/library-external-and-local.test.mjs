import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { beforeEach, test } from "node:test";
import ts from "typescript";

const dataUrl = (source) =>
  `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;

async function compile(relative, imports = {}) {
  const source = await readFile(new URL(relative, import.meta.url), "utf8");
  let { outputText } = ts.transpileModule(source.replaceAll("import.meta.env", "({})"), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  });
  for (const [name, url] of Object.entries(imports)) {
    outputText = outputText
      .replaceAll(`'${name}'`, JSON.stringify(url))
      .replaceAll(`"${name}"`, JSON.stringify(url));
  }
  return dataUrl(outputText);
}

const mainMap = new Map();
const cacheMap = new Map();
const makeLocalStorage = (map) => ({
  get length() {
    return map.size;
  },
  key: (i) => Array.from(map.keys())[i] ?? null,
  getItem: (k) => (map.has(k) ? map.get(k) : null),
  setItem: (k, v) => map.set(k, String(v)),
  removeItem: (k) => map.delete(k),
  clear: () => map.clear(),
});

const driver = {
  main: mainMap,
  cache: cacheMap,
  vault: new Map(),
  removedQueries: [],
  request: undefined,
  deletedFiles: [],
  watchHistoryWrites: 0,
  trackerWrites: 0,
  tauri: true,
};
globalThis.__vegaLibraryTest = driver;
globalThis.window = { dispatchEvent: () => true };
globalThis.Event = class Event {
  constructor(type) {
    this.type = type;
  }
};
Object.defineProperty(globalThis, "navigator", {
  value: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
  configurable: true,
});
globalThis.localStorage = makeLocalStorage(mainMap);

const storageModule = dataUrl(`
  const make = (map) => ({
    getString: (k) => (map.has(k) ? map.get(k) : undefined),
    setString: (k, v) => map.set(k, String(v)),
    getBool: (k, d = false) => (map.has(k) ? map.get(k) === "true" : d),
    setBool: (k, v) => map.set(k, v ? "true" : "false"),
    getNumber: (k) => (map.has(k) ? Number(map.get(k)) : undefined),
    setNumber: (k, v) => map.set(k, String(v)),
    getObject: (k) => {
      if (!map.has(k)) return undefined;
      try { return JSON.parse(map.get(k)); } catch { return undefined; }
    },
    setObject: (k, v) => map.set(k, JSON.stringify(v)),
    getArray: (k) => {
      if (!map.has(k)) return undefined;
      try { return JSON.parse(map.get(k)); } catch { return undefined; }
    },
    setArray: (k, v) => map.set(k, JSON.stringify(v)),
    delete: (k) => map.delete(k),
    contains: (k) => map.has(k),
    getKeys: () => Array.from(map.keys()),
    clearAll: () => map.clear(),
  });
  export const mainStorage = make(globalThis.__vegaLibraryTest.main);
  export const cacheStorage = make(globalThis.__vegaLibraryTest.cache);
  export const settingsStorage = { getWatchedFraction: () => 0.85 };
`);

const clientMock = dataUrl(`
  export const client = {
    removeQueries: (args) => { globalThis.__vegaLibraryTest.removedQueries.push(args); },
  };
`);
const hostMock = dataUrl(`
  export const isTauriRuntime = () => globalThis.__vegaLibraryTest.tauri;
`);
const tauriHttpMock = dataUrl(`
  export function fetch(url, init) { return globalThis.__vegaLibraryTest.request(url, init); }
`);
const platformNetworkMock = dataUrl(`
  export function platformFetch(url, init) { return globalThis.__vegaLibraryTest.request(url, init); }
`);
const tauriCoreMock = dataUrl(`
  export async function invoke(command, { tracker, slot, value }) {
    const key = tracker + ":" + slot;
    const vault = globalThis.__vegaLibraryTest.vault;
    switch (command) {
      case "read_tracker_credential": return vault.get(key) ?? null;
      case "write_tracker_credential": vault.set(key, value); return;
      case "delete_tracker_credential": vault.delete(key); return;
      default: throw new Error("Unexpected command: " + command);
    }
  }
`);
const browserAuthMock = dataUrl(`
  export const trackerRedirect = (id) => "vega://" + id + "/callback";
  export async function authorizeInBrowser() { throw new Error("Unexpected browser launch"); }
`);
const settingsMock = dataUrl(`
  export const settingsStorage = {
    getWatchedFraction: () => 0.85,
  };
`);
const providerManagerMock = dataUrl(`
  export const providerManager = {
    getMetaData: async () => { throw new Error("Unexpected getMetaData"); },
    getEpisodes: async () => { throw new Error("Unexpected getEpisodes"); },
    getStream: async () => { throw new Error("Unexpected getStream"); },
  };
`);
const zustandUrl = import.meta.resolve("zustand");

const typesUrl = await compile("../src/lib/library/externalListTypes.ts");
const parserUrl = await compile("../src/lib/library/externalListParser.ts", {
  "./externalListTypes": typesUrl,
});
const searchUrl = await compile("../src/lib/library/search.ts");
const trackerTypesUrl = await compile("../src/lib/tracking/types.ts");
const trackerAuthUrl = await compile("../src/lib/tracking/trackerAuth.ts", {
  "@tauri-apps/plugin-http": tauriHttpMock,
  "./browserAuthorization": browserAuthMock,
});
const trackerAccountsUrl = await compile("../src/lib/tracking/trackerAccounts.ts", {
  "@tauri-apps/api/core": tauriCoreMock,
  "../../platform/host": hostMock,
  "./trackerAuth": trackerAuthUrl,
});
const mappingsMock = dataUrl(`
  export const mappedEntry = () => undefined;
`);
const animeUrl = await compile("../src/lib/tracking/anime.ts", {
  "./trackerAccounts": trackerAccountsUrl,
  "./trackerAuth": trackerAuthUrl,
  "./types": trackerTypesUrl,
});
const traktUrl = await compile("../src/lib/tracking/trakt.ts", {
  "./traktPoster": await compile("../src/lib/tracking/traktPoster.ts"),
  "./trackerAccounts": trackerAccountsUrl,
  "./trackerAuth": trackerAuthUrl,
  "../storage": storageModule,
  "./types": trackerTypesUrl,
});
const manualTrackingUrl = await compile("../src/lib/tracking/manualTracking.ts", {
  "../storage": storageModule,
  "./anime": animeUrl,
  "./mappings": mappingsMock,
  "./trakt": traktUrl,
  "./trackerAccounts": trackerAccountsUrl,
  "./trackerAuth": trackerAuthUrl,
  "./types": trackerTypesUrl,
});
const externalTitleHelpersUrl = await compile("../src/lib/library/externalTitleHelpers.ts", {
  "../services/ProviderManager": providerManagerMock,
  "../tracking/manualTracking": manualTrackingUrl,
  "../tracking/trackerAuth": trackerAuthUrl,
  "../tracking/types": trackerTypesUrl,
  "./externalListTypes": typesUrl,
});
const externalListCacheUrl = await compile("../src/lib/library/externalListCache.ts", {
  "../client": clientMock,
  "../storage": storageModule,
  "../tracking/trackerAccounts": trackerAccountsUrl,
  "../tracking/trackerAuth": trackerAuthUrl,
  "./externalListTypes": typesUrl,
});
const externalListApiUrl = await compile("../src/lib/library/externalListApi.ts", {
  "../tracking/traktPoster": await compile("../src/lib/tracking/traktPoster.ts"),
  "../../platform/host": hostMock,
  "../../platform/network": platformNetworkMock,
  "@tauri-apps/plugin-http": tauriHttpMock,
  "../tracking/trackerAccounts": trackerAccountsUrl,
  "../tracking/trackerAuth": trackerAuthUrl,
  "./externalListParser": parserUrl,
  "./externalListTypes": typesUrl,
});
const localModelUrl = await compile("../src/lib/localContent/model.ts");
const localLibraryUrl = await compile("../src/lib/localContent/library.ts", {
  "../providers/types": dataUrl("export {};"),
  "../storage/WatchListStorage": dataUrl("export {};"),
  "./model": localModelUrl,
});
const localPlaybackUrl = await compile("../src/lib/localContent/playback.ts", {
  "./model": localModelUrl,
  "./library": localLibraryUrl,
  "../storage/SettingsStorage": settingsMock,
  "../tracking/manualTracking": manualTrackingUrl,
});
const localContentStoreUrl = await compile("../src/lib/zustand/localContentStore.ts", {
  zustand: zustandUrl,
  "../storage": storageModule,
  "../localContent/model": localModelUrl,
  "../localContent/playback": localPlaybackUrl,
});
const providerSourcesUrl = await compile("../src/lib/providers/providerSources.ts");
const linkIdentityUrl = await compile("../src/lib/providers/linkIdentity.ts", {
  "../storage/extensionStorage": dataUrl(`export const extensionStorage = { getInstalledProviders: () => [] };`),
  "./providerSources": providerSourcesUrl,
});
const externalListStoreUrl = await compile("../src/lib/zustand/externalListStore.ts", {
  zustand: zustandUrl,
  "../client": clientMock,
  "../library/externalListCache": externalListCacheUrl,
  "../library/externalListTypes": typesUrl,
  "../localContent/library": localLibraryUrl,
  "../providers/linkIdentity": linkIdentityUrl,
  "../storage/StorageService": storageModule,
  "../storage/extensionStorage": dataUrl("export {};"),
  "../tracking/manualTracking": manualTrackingUrl,
  "../tracking/trackerAccounts": trackerAccountsUrl,
  "../tracking/trackerAuth": trackerAuthUrl,
  "../tracking/types": trackerTypesUrl,
});
const localProgressUrl = await compile("../src/lib/localContent/progress.ts", {
  "../storage": storageModule,
  "../zustand/localContentStore": localContentStoreUrl,
  "./model": localModelUrl,
});
const localForgetUrl = await compile("../src/lib/localContent/forget.ts", {
  "../storage": storageModule,
  "../tracking/manualTracking": manualTrackingUrl,
  "../zustand/externalListStore": externalListStoreUrl,
  "../zustand/localContentStore": localContentStoreUrl,
  "./library": localLibraryUrl,
});
const localFilesMock = dataUrl(`
  export const deleteLocalVideoFile = async (path, root) => {
    globalThis.__vegaLibraryTest.deletedFiles.push({ path, root });
  };
`);
const localDeleteUrl = await compile("../src/lib/localContent/delete.ts", {
  "../storage": storageModule,
  "../zustand/localContentStore": localContentStoreUrl,
  "./files": localFilesMock,
  "./forget": localForgetUrl,
  "./library": localLibraryUrl,
});

const { canonicalAttachmentKeys, importedForProvider, resolveExternalAttachment } =
  await import(typesUrl);
const { detectServiceFromInput, parseExternalListInput } = await import(parserUrl);
const { matchesLibraryQuery, splitLibrarySearchQuery } = await import(searchUrl);
const { baseTitle, buildExternalTrackingTitle, safeExternalUrl, testProviderPost, titleSuggestions } =
  await import(externalTitleHelpersUrl);
const {
  readCachedExternalList,
  readCachedExternalTab,
  writeCachedExternalList,
  writeCachedExternalTab,
} = await import(externalListCacheUrl);
const { fetchConnectedList, fetchImportedList, fetchLazyExternalTab, traktPoster } =
  await import(externalListApiUrl);
const {
  disconnectTracker,
  getTrackerConnection,
  saveTrackerClient,
} = await import(trackerAccountsUrl);
const { buildLocalTrackingScope, savedMatch, saveMatch } = await import(manualTrackingUrl);
const { default: useExternalListStore, linkExternalItemToTracker } =
  await import(externalListStoreUrl);
const { default: useLocalContentStore } = await import(localContentStoreUrl);
const { localContentLink } = await import(localLibraryUrl);
const { isLocalEpisodeWatched, markLocalEpisodesWatched, readLocalProgress } =
  await import(localProgressUrl);
const { forgetLocalImports } = await import(localForgetUrl);
const { deleteLocalEpisodes } = await import(localDeleteUrl);

const seedSession = (service, name, clientId = "fixture-client") => {
  driver.vault.set(
    `${service}:session`,
    JSON.stringify({
      name,
      clientId,
      accessToken: `token-${service}`,
      refreshToken: "refresh",
      expiresAt: Date.now() + 3_600_000,
    }),
  );
};

beforeEach(() => {
  mainMap.clear();
  cacheMap.clear();
  driver.vault.clear();
  driver.removedQueries = [];
  driver.deletedFiles = [];
  driver.tauri = true;
  driver.request = () => assert.fail("Unexpected network request");
  useExternalListStore.getState().reloadFromStorage();
  useLocalContentStore.setState({ titles: [], progressRevision: 0 });
});

test("externalListParser accepts Trakt, MAL and AniList links/usernames and rejects manga or invalid URLs", () => {
  assert.equal(detectServiceFromInput("https://trakt.tv/users/alice/lists/top-sci-fi"), "trakt");
  assert.equal(detectServiceFromInput("www.myanimelist.net/animelist/bob"), "myanimelist");
  assert.equal(detectServiceFromInput("https://anilist.co/user/cara/animelist/Watching"), "anilist");
  assert.equal(detectServiceFromInput("plainuser"), undefined);

  assert.deepEqual(
    parseExternalListInput("trakt", "https://trakt.tv/users/alice/lists/top-sci-fi").target,
    { type: "trakt-user-list", username: "alice", listSlug: "top-sci-fi" },
  );
  assert.deepEqual(parseExternalListInput("trakt", "https://trakt.tv/lists/9988").target, {
    type: "trakt-list-id",
    listId: "9988",
  });
  assert.deepEqual(parseExternalListInput("trakt", "@alice").target, {
    type: "trakt-user",
    username: "alice",
  });
  assert.deepEqual(parseExternalListInput("myanimelist", "https://myanimelist.net/profile/bob").target, {
    type: "mal-user",
    username: "bob",
  });
  assert.deepEqual(parseExternalListInput("anilist", "https://anilist.co/user/cara/animelist/Paused").target, {
    type: "anilist-user",
    username: "cara",
    listFilter: "Paused",
  });

  assert.throws(() => parseExternalListInput("myanimelist", "https://myanimelist.net/mangalist/bob"), /manga/i);
  assert.throws(() => parseExternalListInput("anilist", "https://anilist.co/user/cara/mangalist"), /manga/i);
  assert.throws(() => parseExternalListInput("trakt", "https://example.com/list/1"), /unsupported/i);
  assert.throws(() => parseExternalListInput("trakt", "https://trakt.tv/shows/breaking-bad"), /trakt user/i);
});

test("library search folds accents, ignores case, and matches tokens in any order", () => {
  assert.equal(matchesLibraryQuery("Amélie (2001)", splitLibrarySearchQuery("amelie")), true);
  assert.equal(matchesLibraryQuery("The Office (US)", splitLibrarySearchQuery("office us")), true);
  assert.equal(matchesLibraryQuery("Łódź & Øresund Straße", splitLibrarySearchQuery("lodz oresund strasse")), true);
  assert.equal(matchesLibraryQuery("Dark", splitLibrarySearchQuery("dark knight")), false);
  assert.equal(matchesLibraryQuery("Anything", splitLibrarySearchQuery("   ")), true);
});

test("external attachment resolution uses canonical keys and ignores local providers in importedForProvider", () => {
  const item = {
    key: "trakt:series:100",
    service: "trakt",
    remoteId: "100",
    kind: "series",
    title: "Example",
    tmdbId: 200,
    imdbId: "TT0944947",
  };
  assert.deepEqual(canonicalAttachmentKeys(item), [
    "trakt:series:100",
    "tmdb:series:200",
    "imdb:series:tt0944947",
  ]);
  const record = {
    provider: "demo",
    link: "show/1",
    title: "Example",
    attachedAt: 500,
  };
  const map = { "tmdb:series:200": record, "imdb:series:tt0944947": record };
  assert.equal(resolveExternalAttachment(map, item), record);
  const reconstructed = importedForProvider(map, "demo", "show/1");
  assert.equal(reconstructed?.key, "tmdb:series:200");
  assert.equal(reconstructed?.imdbId, "tt0944947");
  assert.equal(importedForProvider(map, "local", "show/1"), undefined);
});

test("externalTitleHelpers extracts suggestions, builds zero-provider tracking titles, and sanitizes URLs", () => {
  assert.equal(baseTitle("Frieren: Beyond Journey's End Season 2 (2026)"), "Frieren");
  assert.equal(baseTitle("Attack on Titan Part III"), "Attack on Titan");
  assert.deepEqual(titleSuggestions("Show Season 2 (2024)", "Alt Name: Final Season"), [
    "Alt Name: Final Season",
    "Show",
    "Alt Name",
  ]);
  assert.equal(safeExternalUrl("https://trakt.tv/shows/test"), "https://trakt.tv/shows/test");
  assert.equal(safeExternalUrl("javascript:alert(1)"), undefined);
  assert.equal(safeExternalUrl("http://insecure.example"), undefined);

  const built = buildExternalTrackingTitle({
    key: "anilist:series:42",
    service: "anilist",
    remoteId: "42",
    kind: "series",
    title: "Anime Test",
    malId: 99,
  });
  assert.equal(built.preferredService, "anilist");
  assert.equal(built.title.isAnime, true);
  assert.equal(built.title.ids.anilist, "42");
  assert.equal(built.title.ids.myanimelist, 99);
  assert.match(built.title.scope, /external/);
});

test("testProviderPost resolves directLinks and episodes without touching history, progress, or trackers", async () => {
  const mainBefore = new Map(mainMap);
  const cacheBefore = new Map(cacheMap);
  const directMsg = await testProviderPost("demo", "m1", new AbortController().signal, {
    getMetaData: async () => ({
      type: "movie",
      linkList: [{ directLinks: [{ link: "play-1" }] }],
    }),
    getEpisodes: async () => assert.fail("Unexpected getEpisodes"),
    getStream: async () => [{ link: "https://cdn.example/video.mp4" }, { link: "https://cdn.example/alt.mp4" }],
  });
  assert.equal(directMsg, "Works · 2 streams");

  const epMsg = await testProviderPost("demo", "s1", new AbortController().signal, {
    getMetaData: async () => ({
      type: "series",
      linkList: [{ episodesLink: "ep-list" }],
    }),
    getEpisodes: async () => [{ link: "ep-1" }],
    getStream: async () => [{ link: "https://cdn.example/ep1.m3u8" }],
  });
  assert.equal(epMsg, "Works · 1 stream");

  await assert.rejects(
    testProviderPost("demo", "empty", new AbortController().signal, {
      getMetaData: async () => ({ type: "movie", linkList: [{ directLinks: [{ link: "play-1" }] }] }),
      getEpisodes: async () => [],
      getStream: async () => [],
    }),
    /no streams/i,
  );

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    testProviderPost("demo", "aborted", controller.signal, {
      getMetaData: async ({ signal }) => {
        signal.throwIfAborted();
        return { linkList: [] };
      },
      getEpisodes: async () => [],
      getStream: async () => [],
    }),
    { name: "AbortError" },
  );
  assert.deepEqual(mainMap, mainBefore);
  assert.deepEqual(cacheMap, cacheBefore);
});

test("AniList multi-chunk fetch honors sectionOrder, listFilter, and maps 403/404 errors", async () => {
  const calls = [];
  driver.request = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.variables.chunk);
    if (body.variables.chunk === 1) {
      return Response.json({
        data: {
          User: {
            name: "Cara",
            mediaListOptions: { animeList: { sectionOrder: ["Completed", "Watching"] } },
          },
          MediaListCollection: {
            hasNextChunk: true,
            lists: [
              {
                name: "Watching",
                status: "CURRENT",
                entries: [{ progress: 3, media: { id: 1, title: { english: "Show One" } } }],
              },
            ],
          },
        },
      });
    }
    return Response.json({
      data: {
        MediaListCollection: {
          hasNextChunk: false,
          lists: [
            {
              name: "Completed",
              status: "COMPLETED",
              entries: [{ progress: 12, media: { id: 2, format: "MOVIE", title: { romaji: "Movie Two" } } }],
            },
          ],
        },
      },
    });
  };
  const data = await fetchImportedList({
    id: "imp_1",
    service: "anilist",
    name: "Cara",
    createdAt: 1,
    target: { type: "anilist-user", username: "Cara" },
  });
  assert.deepEqual(calls, [1, 2]);
  assert.deepEqual(data.tabs.map((t) => t.name), ["All", "Completed", "Watching"]);

  const filtered = await fetchImportedList({
    id: "imp_2",
    service: "anilist",
    name: "Cara Watching",
    createdAt: 1,
    target: { type: "anilist-user", username: "Cara", listFilter: "Watching" },
  });
  assert.deepEqual(filtered.tabs.map((t) => t.name), ["Watching"]);

  driver.request = async () => new Response(JSON.stringify({ errors: [{ message: "Private" }] }), { status: 403 });
  await assert.rejects(
    fetchImportedList({
      id: "imp_3",
      service: "anilist",
      name: "Priv",
      createdAt: 1,
      target: { type: "anilist-user", username: "Priv" },
    }),
    /private/i,
  );
});

test("MAL rejects missing client ID and ignores non-api.myanimelist.net paging.next URLs", async () => {
  await assert.rejects(
    fetchImportedList({
      id: "m1",
      service: "myanimelist",
      name: "Bob",
      createdAt: 1,
      target: { type: "mal-user", username: "bob" },
    }),
    /client id/i,
  );

  await saveTrackerClient("myanimelist", "mal-public-id");
  const requested = [];
  driver.request = async (url, init) => {
    requested.push(url);
    assert.equal(init.headers["X-MAL-CLIENT-ID"], "mal-public-id");
    return Response.json({
      data: [{ node: { id: 10, title: "Safe Anime" }, list_status: { status: "watching", num_episodes_watched: 2 } }],
      paging: { next: "https://evil.example/steal-key" },
    });
  };
  const result = await fetchImportedList({
    id: "m2",
    service: "myanimelist",
    name: "Bob",
    createdAt: 1,
    target: { type: "mal-user", username: "bob" },
  });
  assert.equal(requested.length, 1);
  assert.equal(result.tabs[0].items.length, 1);
});

test("Trakt connected lists paginate multi-page endpoints, sanitize posters, and fetch lazy tabs", async () => {
  seedSession("trakt", "alice", "trakt-cid");
  driver.request = async (url) => {
    if (url.includes("users/me/watchlist") && !url.includes("page=2")) {
      return new Response(
        JSON.stringify([{ type: "movie", movie: { ids: { trakt: 1, imdb: "tt0000001" }, title: "Page One", images: { poster: ["http://images.example/p1.jpg"] } } }]),
        { headers: { "x-pagination-page-count": "2" } },
      );
    }
    if (url.includes("users/me/watchlist") && url.includes("page=2")) {
      return Response.json([{ type: "movie", movie: { ids: { trakt: 2 }, title: "Page Two" } }]);
    }
    if (url.includes("users/me/lists/my-list/items")) {
      return Response.json([{ type: "show", show: { ids: { trakt: 3, slug: "my-show" }, title: "Lazy Show" } }]);
    }
    if (url.includes("users/me/lists")) {
      return Response.json([{ name: "My List", item_count: 1, ids: { trakt: 50, slug: "my-list" } }]);
    }
    return Response.json([]);
  };

  assert.equal(traktPoster({ ids: { trakt: 1 }, title: "X", images: { poster: ["http://cdn.example/a.jpg"] } }), "https://cdn.example/a.jpg");
  const data = await fetchConnectedList("trakt");
  const watchlist = data.tabs.find((t) => t.id === "watchlist");
  assert.deepEqual(watchlist.items.map((i) => i.title), ["Page One", "Page Two"]);
  assert.equal(watchlist.items[0].poster, "https://images.example/p1.jpg");

  const lazyTab = data.tabs.find((t) => t.id === "list:my-list");
  assert.ok(lazyTab?.lazyLoader);
  const lazyItems = await fetchLazyExternalTab(lazyTab.lazyLoader);
  assert.equal(lazyItems[0].title, "Lazy Show");
});

test("removing imported list clears only its cache and keeps attachments; tracker disconnect purges connected caches", async () => {
  const store = useExternalListStore.getState();
  const created = store.addImportedList({
    service: "anilist",
    name: "List One",
    target: { type: "anilist-user", username: "cara" },
  });
  // Deduplicate same target.
  const updated = store.addImportedList({
    service: "anilist",
    name: "List Renamed",
    target: { type: "anilist-user", username: "CARA" },
  });
  assert.equal(updated.id, created.id);
  assert.equal(useExternalListStore.getState().importedLists.length, 1);

  const importedScope = { source: { type: "imported", id: created.id } };
  writeCachedExternalList(importedScope, { tabs: [], defaultTabId: "__all__" });
  writeCachedExternalTab(importedScope, "tab1", []);
  store.attachItem("anilist:series:1", { provider: "demo", link: "a/1", title: "One" });

  store.removeImportedList(created.id);
  assert.equal(useExternalListStore.getState().importedLists.length, 0);
  assert.equal(readCachedExternalList(importedScope), undefined);
  assert.equal(readCachedExternalTab(importedScope, "tab1"), undefined);
  assert.ok(useExternalListStore.getState().attachments["anilist:series:1"]);

  // Connected cache purge on disconnect.
  seedSession("anilist", "cara");
  const connectedScope = { source: { type: "connected", service: "anilist" }, account: "cara" };
  writeCachedExternalList(connectedScope, { tabs: [], defaultTabId: "__all__" });
  writeCachedExternalTab(connectedScope, "Watching", []);
  await disconnectTracker("anilist");
  assert.equal(readCachedExternalList(connectedScope), undefined);
  assert.equal(readCachedExternalTab(connectedScope, "Watching"), undefined);
  assert.ok(driver.removedQueries.length >= 2);
});

test("linkExternalItemToTracker saves missing match and preserves explicit unlink (null)", async () => {
  seedSession("anilist", "cara");
  const connection = await getTrackerConnection("anilist");
  const item = {
    key: "anilist:series:77",
    service: "anilist",
    remoteId: "77",
    kind: "series",
    title: "Linked Anime",
  };
  await linkExternalItemToTracker(item, { provider: "local", link: localContentLink("loc1") }, []);
  const trackingTitle = { scope: buildLocalTrackingScope("loc1"), kind: "series", title: "Linked Anime" };
  assert.equal(savedMatch(connection, trackingTitle)?.id, "77");

  saveMatch(connection, trackingTitle, null);
  await linkExternalItemToTracker(item, { provider: "local", link: localContentLink("loc1") }, []);
  assert.equal(savedMatch(connection, trackingTitle), null);
});

test("local watched progress, forgetLocalImports, and deleteLocalEpisodes behave safely", async () => {
  seedSession("trakt", "alice");
  const connection = await getTrackerConnection("trakt");

  const title = {
    id: "C:/Media/Show",
    rootUri: "C:/Media",
    folderUri: "C:/Media/Show",
    name: "Show",
    useMetadataTitles: true,
    episodes: [
      { uri: "C:/Media/Show/ep1.mkv", name: "ep1.mkv", folder: "Default", season: 1, episode: 1 },
      { uri: "C:/Media/Show/ep2.mkv", name: "ep2.mkv", folder: "Default", season: 1, episode: 2 },
    ],
  };
  useLocalContentStore.getState().saveTitles([title]);
  markLocalEpisodesWatched(title, [title.episodes[0].uri], true);
  assert.equal(isLocalEpisodeWatched(title.episodes[0].uri), true);
  assert.equal(readLocalProgress(title.episodes[0].uri).duration, 1);

  markLocalEpisodesWatched(title, [title.episodes[0].uri], false);
  assert.equal(isLocalEpisodeWatched(title.episodes[0].uri), false);
  assert.equal(useLocalContentStore.getState().titles[0].playback, undefined);

  // Forget removes local index, local progress, local attachment, and local tracking match only.
  const localLink = localContentLink(title.id);
  const trackingTitle = { scope: buildLocalTrackingScope(title.id), kind: "series", title: "Show" };
  saveMatch(connection, trackingTitle, { id: "55", kind: "series", title: "Show", url: "https://trakt.tv/shows/show" });
  const remoteTracking = { scope: JSON.stringify(["provider", "src", "demo", "remote-show"]), kind: "series", title: "Show" };
  saveMatch(connection, remoteTracking, { id: "56", kind: "series", title: "Show", url: "https://trakt.tv/shows/show-2" });
  useExternalListStore.getState().attachItem("trakt:series:55", { provider: "local", link: localLink, title: "Show" });
  cacheMap.set(title.episodes[0].uri, JSON.stringify({ position: 1, duration: 1 }));

  forgetLocalImports(new Set([localLink]));
  assert.equal(useLocalContentStore.getState().titles.length, 0);
  assert.equal(driver.deletedFiles.length, 0);
  assert.equal(cacheMap.has(title.episodes[0].uri), false);
  assert.equal(useExternalListStore.getState().attachments["trakt:series:55"], undefined);
  assert.equal(savedMatch(connection, trackingTitle), undefined);
  assert.equal(savedMatch(connection, remoteTracking)?.id, "56");

  // Delete removes indexed episodes cleanly and retains failed ones.
  useLocalContentStore.getState().saveTitles([title]);
  useLocalContentStore.getState().savePlayback(title.id, title.episodes[0].uri, 80, 120);
  assert.equal(useLocalContentStore.getState().titles[0].playback.episodeUri, title.episodes[0].uri);
  await assert.rejects(
    deleteLocalEpisodes(title.id, [title.episodes[0].uri, title.episodes[1].uri], undefined, async (path) => {
      if (path.includes("ep2")) throw new Error("Drive unplugged");
    }),
    /could not delete 1 video file/i,
  );
  const remaining = useLocalContentStore.getState().titles[0];
  assert.equal(remaining.episodes.length, 1);
  assert.equal(remaining.episodes[0].name, "ep2.mkv");
  assert.equal(remaining.playback, undefined);

  await deleteLocalEpisodes(title.id, [title.episodes[1].uri], undefined, async () => {});
  assert.equal(useLocalContentStore.getState().titles.length, 0);
});

test("public list imports return web-safe messages without Social & Tracking on non-Tauri builds", async () => {
  driver.tauri = false;
  try {
    await assert.rejects(
      () =>
        fetchImportedList({
          id: "m-web",
          service: "myanimelist",
          name: "Bob",
          createdAt: 1,
          target: { type: "mal-user", username: "bob" },
        }),
      (err) => err instanceof Error && /unavailable in this web build/i.test(err.message) && !/Social & Tracking/.test(err.message),
    );
    await assert.rejects(
      () =>
        fetchImportedList({
          id: "t-web",
          service: "trakt",
          name: "Alice",
          createdAt: 1,
          target: { type: "trakt-user", username: "alice" },
        }),
      (err) => err instanceof Error && /unavailable in this web build/i.test(err.message) && !/Social & Tracking/.test(err.message),
    );
  } finally {
    driver.tauri = true;
  }
});
