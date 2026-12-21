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
  tauri: true,
  tmdbKey: "",
  hideAdult: false,
  publicClientIds: {},
  connections: {},
  installedProviders: [],
  watchList: [],
  collections: [{ id: "col-fav", name: "Favorites", icon: "heart" }],
  localTitles: [],
  importedLists: [],
  connectedListHandler: async () => ({ tabs: [], defaultTabId: "__all__" }),
  importedListHandler: async () => ({ tabs: [], defaultTabId: "__all__" }),
  getPostsHandler: async () => [],
  getDetailsHandler: async () => undefined,
  mappedTmdbHandler: async () => undefined,
  httpHandler: async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    text: async () => "{}",
  }),
  httpCalls: [],
};
globalThis.__vegaFeedTest = driver;
globalThis.window = { dispatchEvent: () => true };
globalThis.Event = class Event {
  constructor(type) {
    this.type = type;
  }
};
globalThis.localStorage = makeLocalStorage(mainMap);

const storageUrl = dataUrl(`
const makeService = (map) => ({
  getString: (k) => map.get(k),
  setString: (k, v) => map.set(k, String(v)),
  getBool: (k, d = false) => map.has(k) ? map.get(k) === "true" : d,
  setBool: (k, v) => map.set(k, v ? "true" : "false"),
  getNumber: (k) => map.has(k) ? Number(map.get(k)) : undefined,
  setNumber: (k, v) => map.set(k, String(v)),
  getObject: (k) => { const v = map.get(k); if (!v) return undefined; try { return JSON.parse(v); } catch { return undefined; } },
  setObject: (k, v) => map.set(k, JSON.stringify(v)),
  getArray: (k) => { const v = map.get(k); if (!v) return undefined; try { return JSON.parse(v); } catch { return undefined; } },
  setArray: (k, v) => map.set(k, JSON.stringify(v)),
  delete: (k) => map.delete(k),
  contains: (k) => map.has(k),
  getKeys: () => Array.from(map.keys()),
  clearAll: () => map.clear(),
});
export const mainStorage = makeService(globalThis.__vegaFeedTest.main);
export const cacheStorage = makeService(globalThis.__vegaFeedTest.cache);
export const settingsStorage = {
  getTmdbApiKey: () => globalThis.__vegaFeedTest.tmdbKey,
  getTmdbApiKeyRevision: () => 0,
  hideAdultProviders: () => globalThis.__vegaFeedTest.hideAdult,
};
`);

const hostUrl = dataUrl(`export const isTauriRuntime = () => globalThis.__vegaFeedTest.tauri;`);
const networkUrl = dataUrl(`
export const platformFetch = async (url, init) => {
  globalThis.__vegaFeedTest.httpCalls.push({ url, init, via: "platform" });
  return globalThis.__vegaFeedTest.httpHandler(url, init);
};
`);
const tauriHttpUrl = dataUrl(`
export const fetch = async (url, init) => {
  globalThis.__vegaFeedTest.httpCalls.push({ url, init, via: "tauri" });
  return globalThis.__vegaFeedTest.httpHandler(url, init);
};
`);
const tmdbStoryUrl = dataUrl(`export const getTmdbApiKey = () => globalThis.__vegaFeedTest.tmdbKey;`);
const zustandUrl = dataUrl(`
export const create = (initializer) => {
  const build = (init) => {
    let state;
    const set = (partial) => {
      const patch = typeof partial === "function" ? partial(state) : partial;
      state = { ...state, ...patch };
    };
    const get = () => state;
    state = init(set, get);
    const useStore = (selector) => selector ? selector(state) : state;
    useStore.getState = get;
    return useStore;
  };
  return typeof initializer === "function" ? build(initializer) : build;
};
`);
const reactUrl = dataUrl(`
export const useCallback = (fn) => fn;
export const useEffect = () => {};
export const useMemo = (fn) => fn();
export const useState = (init) => [typeof init === "function" ? init() : init, () => {}];
`);
const reactQueryUrl = dataUrl(`
export class QueryClient {}
export const useQuery = () => ({ data: undefined, isLoading: false, isFetching: false, isError: false });
export const useQueryClient = () => ({});
`);
const clientUrl = dataUrl(`
export const client = {
  fetchQuery: async ({ queryFn }) => queryFn({ signal: undefined }),
  removeQueries: () => {},
};
`);
const contentStoreUrl = dataUrl(`
export default {
  getState: () => ({ installedProviders: globalThis.__vegaFeedTest.installedProviders }),
};
`);
const watchListStoreUrl = dataUrl(`
export default {
  getState: () => ({
    watchList: globalThis.__vegaFeedTest.watchList,
    collections: globalThis.__vegaFeedTest.collections,
  }),
};
`);
const watchListStorageUrl = dataUrl(`
export const getItemCollectionIds = (item, existingIds) => {
  const raw = Array.isArray(item.collections) ? item.collections : [];
  return raw.filter((id) => existingIds.has(id));
};
`);
const localContentStoreUrl = dataUrl(`
export default {
  getState: () => ({ titles: globalThis.__vegaFeedTest.localTitles }),
};
`);
const localLibraryUrl = dataUrl(`
export const localLibraryItem = (title) => ({
  title: title.metadata?.title || title.name,
  link: "local:" + title.id,
  provider: "local",
  poster: title.metadata?.poster || "",
  collections: title.collections || [],
});
`);
const externalListStoreUrl = dataUrl(`
export default {
  getState: () => ({ importedLists: globalThis.__vegaFeedTest.importedLists }),
};
`);
const providerManagerUrl = dataUrl(`
export const providerManager = {
  getPosts: async (args) => globalThis.__vegaFeedTest.getPostsHandler(args),
  getDetails: async (args) => globalThis.__vegaFeedTest.getDetailsHandler(args),
};
`);
const trackerAccountsUrl = dataUrl(`
export const getTrackerPublicClientId = async (service) => globalThis.__vegaFeedTest.publicClientIds[service];
export const getTrackerConnection = async (service) => globalThis.__vegaFeedTest.connections[service];
export const supportsTrackerAccounts = () => globalThis.__vegaFeedTest.tauri;
`);
const mappingsUrl = dataUrl(`
export const mappedTmdbId = async (service, remoteId, kind) =>
  globalThis.__vegaFeedTest.mappedTmdbHandler(service, remoteId, kind);
`);
const externalListTypesUrl = await compile("../src/lib/library/externalListTypes.ts");
const providerSourcesUrl = await compile("../src/lib/providers/providerSources.ts");
const deduplicatePostsUrl = await compile("../src/lib/providers/deduplicatePosts.ts");
const feedTypesUrl = await compile("../src/lib/feed/feedTypes.ts");
const feedDefaultsUrl = await compile("../src/lib/feed/feedDefaults.ts", {
  "./feedTypes": feedTypesUrl,
});
const feedFilterOptionsUrl = await compile("../src/lib/feed/feedFilterOptions.ts");
const feedHttpUrl = await compile("../src/lib/feed/feedHttp.ts", {
  "../../platform/host": hostUrl,
  "../../platform/network": networkUrl,
  "@tauri-apps/plugin-http": tauriHttpUrl,
});
const feedCacheUrl = await compile("../src/lib/feed/feedCache.ts", {
  "../storage/StorageService": storageUrl,
  "./feedTypes": feedTypesUrl,
});
const feedStoreUrl = await compile("../src/lib/zustand/feedStore.ts", {
  zustand: zustandUrl,
  "../feed/feedCache": feedCacheUrl,
  "../feed/feedDefaults": feedDefaultsUrl,
  "../feed/feedTypes": feedTypesUrl,
  "../storage/StorageService": storageUrl,
});
const externalListApiUrl = dataUrl(`
export const fetchConnectedList = async (service, signal) =>
  globalThis.__vegaFeedTest.connectedListHandler(service, signal);
export const fetchImportedList = async (config, signal) =>
  globalThis.__vegaFeedTest.importedListHandler(config, signal);
export const fetchLazyExternalTab = async () => [];
export const mapTraktMediaItem = (kind, media) => ({
  key: "trakt:" + kind + ":" + media.ids.trakt,
  service: "trakt",
  remoteId: String(media.ids.trakt),
  kind,
  title: media.title,
  tmdbId: media.ids.tmdb,
  imdbId: media.ids.imdb,
  year: media.year,
});
`);
const tmdbCatalogApiUrl = await compile("../src/lib/feed/tmdbCatalogApi.ts", {
  "../hooks/useTmdbStory": tmdbStoryUrl,
  "../library/externalListTypes": externalListTypesUrl,
  "./feedFilterOptions": feedFilterOptionsUrl,
  "./feedHttp": feedHttpUrl,
});
const aniListCatalogApiUrl = await compile("../src/lib/feed/aniListCatalogApi.ts", {
  "../library/externalListApi": externalListApiUrl,
  "../library/externalListTypes": externalListTypesUrl,
  "../tracking/trackerAccounts": trackerAccountsUrl,
  "./feedFilterOptions": feedFilterOptionsUrl,
  "./feedHttp": feedHttpUrl,
});
const providerFeedApiUrl = await compile("../src/lib/feed/providerFeedApi.ts", {
  "../library/externalListTypes": externalListTypesUrl,
  "../providers/deduplicatePosts": deduplicatePostsUrl,
  "../providers/providerSources": providerSourcesUrl,
  "../services/ProviderManager": providerManagerUrl,
  "../storage": storageUrl,
  "../zustand/contentStore": contentStoreStoreFallback(contentStoreUrl),
  "./feedTypes": feedTypesUrl,
});
function contentStoreStoreFallback(url) {
  return url;
}
const feedCatalogApiUrl = await compile("../src/lib/feed/feedCatalogApi.ts", {
  "../client": clientUrl,
  "../library/externalListApi": externalListApiUrl,
  "../library/externalListTypes": externalListTypesUrl,
  "../localContent/library": localLibraryUrl,
  "../storage": storageUrl,
  "../storage/WatchListStorage": watchListStorageUrl,
  "../tracking/trackerAccounts": trackerAccountsUrl,
  "../zustand/contentStore": contentStoreUrl,
  "../zustand/externalListStore": externalListStoreUrl,
  "../zustand/localContentStore": localContentStoreUrl,
  "../zustand/watchListStore": watchListStoreUrl,
  "./aniListCatalogApi": aniListCatalogApiUrl,
  "./feedFilterOptions": feedFilterOptionsUrl,
  "./feedHttp": feedHttpUrl,
  "./providerFeedApi": providerFeedApiUrl,
  "./tmdbCatalogApi": tmdbCatalogApiUrl,
});
const feedHeroApiUrl = await compile("../src/lib/feed/feedHeroApi.ts", {
  react: reactUrl,
  "@tanstack/react-query": reactQueryUrl,
  "../services/ProviderManager": providerManagerUrl,
  "../storage": storageUrl,
  "../tracking/mappings": mappingsUrl,
  "./feedCache": feedCacheUrl,
  "./feedHttp": feedHttpUrl,
  "./feedTypes": feedTypesUrl,
  "./tmdbCatalogApi": tmdbCatalogApiUrl,
});

const feedTypes = await import(feedTypesUrl);
const feedDefaults = await import(feedDefaultsUrl);
const feedFilterOptions = await import(feedFilterOptionsUrl);
const feedHttp = await import(feedHttpUrl);
const feedCache = await import(feedCacheUrl);
const { default: useFeedStore } = await import(feedStoreUrl);
const tmdbCatalogApi = await import(tmdbCatalogApiUrl);
const aniListCatalogApi = await import(aniListCatalogApiUrl);
const providerFeedApi = await import(providerFeedApiUrl);
const feedCatalogApi = await import(feedCatalogApiUrl);
const feedHeroApi = await import(feedHeroApiUrl);

beforeEach(() => {
  mainMap.clear();
  cacheMap.clear();
  driver.tauri = true;
  driver.tmdbKey = "";
  driver.hideAdult = false;
  driver.publicClientIds = {};
  driver.connections = {};
  driver.installedProviders = [];
  driver.watchList = [];
  driver.collections = [{ id: "col-fav", name: "Favorites", icon: "heart" }];
  driver.localTitles = [];
  driver.importedLists = [];
  driver.httpCalls = [];
  driver.connectedListHandler = async () => ({ tabs: [], defaultTabId: "__all__" });
  driver.importedListHandler = async () => ({ tabs: [], defaultTabId: "__all__" });
  driver.getPostsHandler = async () => [];
  driver.getDetailsHandler = async () => undefined;
  driver.mappedTmdbHandler = async () => undefined;
  driver.httpHandler = async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    text: async () => "{}",
  });
  feedHeroApi.clearFeedHeroCache();
  useFeedStore.getState().reloadFromStorage();
});

test("feedDefaults and feedStore seed TMDB defaults with zero providers and persist edits", () => {
  const initial = useFeedStore.getState().catalogs;
  assert.equal(initial.length, feedDefaults.DEFAULT_FEED_CATALOGS.length);
  assert.ok(initial.every((c) => c.service === "tmdb"));
  assert.equal(mainMap.has(feedTypes.FEED_CONFIG_KEY), true);

  const created = useFeedStore.getState().addCatalog({
    name: "Custom Anime",
    service: "anilist",
    source: { kind: "anilist-preset", preset: "trending" },
  });
  useFeedStore.getState().renameCatalog(created.id, "Renamed Anime");
  useFeedStore.getState().toggleCatalogHidden(initial[0].id);
  const copy = useFeedStore.getState().duplicateCatalog(created.id);
  assert.ok(copy);
  assert.match(copy.name, /Copy$/);

  useFeedStore.getState().moveCatalog(0, 1);
  assert.equal(useFeedStore.getState().catalogs[1].id, initial[0].id);

  useFeedStore.getState().removeCatalog(initial[1].id);
  useFeedStore.getState().restoreDefaults();
  const afterRestore = useFeedStore.getState().catalogs;
  assert.ok(afterRestore.some((c) => c.id === initial[1].id));
  assert.equal(afterRestore.find((c) => c.id === initial[0].id)?.hidden, false);
  assert.ok(afterRestore.some((c) => c.id === created.id));

  for (const cat of [...useFeedStore.getState().catalogs]) {
    useFeedStore.getState().removeCatalog(cat.id);
  }
  useFeedStore.getState().reloadFromStorage();
  assert.deepEqual(useFeedStore.getState().catalogs, []);
});

test("feedFilterOptions and normalizeFeedFilters keep stable keys and seasonal helpers", () => {
  const normalized = feedTypes.normalizeFeedFilters({
    genre: "  Action ",
    language: " JA ",
    year: 2024,
    custom: { dubbed: true, region: " jp ", empty: "   " },
  });
  assert.deepEqual(normalized, {
    genre: "Action",
    language: "ja",
    year: 2024,
    custom: { dubbed: true, region: "jp" },
  });

  const a = feedTypes.serializeFeedFilters({ year: 2024, custom: { b: "2", a: "1" } });
  const b = feedTypes.serializeFeedFilters({ custom: { a: "1", b: "2" }, year: 2024 });
  assert.equal(a, b);

  assert.deepEqual(feedFilterOptions.getCurrentAnimeSeason(new Date(2026, 0, 15)), {
    season: "WINTER",
    seasonYear: 2026,
  });
  assert.deepEqual(feedFilterOptions.getNextAnimeSeason(new Date(2026, 10, 1)), {
    season: "WINTER",
    seasonYear: 2027,
  });
  const providerSupport = feedFilterOptions.getSupportedFiltersForSource({
    kind: "provider-catalog",
    providerValue: "p1",
    providerName: "P1",
    filter: "home",
    categoryType: "catalog",
    filterConfig: { contentType: ["movie"], year: true, genre: [{ label: "Sci-Fi", value: "sf" }] },
  });
  assert.equal(providerSupport.contentType, true);
  assert.deepEqual(providerSupport.allowedContentTypes, ["all", "movie"]);
  assert.equal(providerSupport.year, true);
  assert.equal(providerSupport.genre, true);
});

test("feedCache keys vary by service, account, source, filters, and page and disconnect clears only that service", () => {
  const traktPersonal = {
    id: "trakt-1",
    name: "Watchlist",
    service: "trakt",
    source: { kind: "trakt-personal", tabId: "watchlist" },
    createdAt: 1,
    updatedAt: 1,
  };
  const aniPersonal = {
    id: "ani-1",
    name: "Watching",
    service: "anilist",
    source: { kind: "anilist-personal", tabId: "Watching" },
    createdAt: 1,
    updatedAt: 1,
  };
  const tmdbPublic = {
    id: "tmdb-1",
    name: "Trending",
    service: "tmdb",
    source: { kind: "tmdb-preset", preset: "trending" },
    filters: { contentType: "movie" },
    createdAt: 1,
    updatedAt: 1,
  };

  const kTraktAlice = feedCache.feedCacheKey(traktPersonal, "@alice", 1);
  const kTraktBob = feedCache.feedCacheKey(traktPersonal, "@bob", 1);
  const kTraktPage2 = feedCache.feedCacheKey(traktPersonal, "@alice", 2);
  const kAni = feedCache.feedCacheKey(aniPersonal, "@alice", 1);
  const kTmdb = feedCache.feedCacheKey(tmdbPublic, "public", 1);

  assert.notEqual(kTraktAlice, kTraktBob);
  assert.notEqual(kTraktAlice, kTraktPage2);
  assert.notEqual(kTraktAlice, kAni);
  assert.notEqual(kTraktAlice, kTmdb);

  const page = { items: [{ kind: "library", key: "library:local:1", title: "A", link: "local:1", provider: "local" }], page: 1, hasNextPage: false };
  feedCache.writeFeedCache(kTraktAlice, page);
  feedCache.writeFeedCache(kAni, page);
  feedCache.writeFeedCache(kTmdb, page);

  feedCache.clearPersonalFeedCache("trakt");
  assert.equal(feedCache.readFeedCache(kTraktAlice), undefined);
  assert.ok(feedCache.readFeedCache(kAni));
  assert.ok(feedCache.readFeedCache(kTmdb));
});

test("createConcurrencyLimiter caps active tasks and aborts queued work cleanly", async () => {
  const run = feedHttp.createConcurrencyLimiter(2);
  let active = 0;
  let peak = 0;
  const resolvers = [];
  const startTask = (signal) =>
    run(
      () =>
        new Promise((resolve) => {
          active += 1;
          peak = Math.max(peak, active);
          resolvers.push(() => {
            active -= 1;
            resolve("done");
          });
        }),
      signal,
    );

  const t1 = startTask();
  const t2 = startTask();
  const abortController = new AbortController();
  const t3 = startTask(abortController.signal);
  const t4 = startTask();

  await Promise.resolve();
  assert.equal(active, 2);
  abortController.abort(new DOMException("Cancelled", "AbortError"));
  await assert.rejects(() => t3, { name: "AbortError" });

  resolvers.shift()();
  await t1;
  resolvers.shift()();
  await t2;
  await new Promise((r) => setTimeout(r, 0));
  resolvers.shift()();
  await t4;

  assert.equal(peak, 2);
  assert.equal(active, 0);
});

test("tmdbCatalogApi parses list IDs, deduplicates search results, and guides missing keys to Content & Privacy", async () => {
  assert.deepEqual(tmdbCatalogApi.parseTmdbListId("https://www.themoviedb.org/list/8276511-sci-fi"), {
    listId: "8276511",
    defaultName: "TMDB List #8276511",
  });
  assert.equal(tmdbCatalogApi.parseTmdbListId("12345").listId, "12345");
  assert.throws(() => tmdbCatalogApi.parseTmdbListId("not-a-list"));

  driver.tmdbKey = "";
  await assert.rejects(
    () => tmdbCatalogApi.searchTmdbTitles("Dune"),
    /Settings → Content & Privacy/,
  );

  driver.tmdbKey = "test-key";
  driver.httpHandler = async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    text: async () =>
      JSON.stringify({
        page: 1,
        total_pages: 2,
        results: [
          { id: 10, media_type: "movie", title: "Dune" },
          { id: 10, media_type: "movie", title: "Dune Duplicate" },
          { id: 20, media_type: "person", name: "Actor" },
        ],
      }),
  });
  const search = await tmdbCatalogApi.searchTmdbTitles("Dune", 1);
  assert.equal(search.items.length, 1);
  assert.equal(search.hasNextPage, true);
  assert.equal(search.items[0].item.title, "Dune");
});

test("aniListCatalogApi skips empty sequel pages and requires connected account for My Sequels", async () => {
  await assert.rejects(
    () => aniListCatalogApi.fetchAniListMySequelsPage(1),
    /Connect AniList in Social & Tracking/,
  );

  let call = 0;
  driver.httpHandler = async () => {
    call += 1;
    const media =
      call === 1
        ? [{ id: 1, format: "TV", title: { english: "Original" }, relations: { edges: [] } }]
        : [
            {
              id: 2,
              format: "TV",
              title: { english: "Sequel Show" },
              relations: { edges: [{ relationType: "PREQUEL", node: { type: "ANIME" } }] },
            },
          ];
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () =>
        JSON.stringify({
          data: { Page: { pageInfo: { hasNextPage: call === 1 }, media } },
        }),
    };
  };

  const page = await aniListCatalogApi.fetchAniListPresetPage("seasonal_sequels", undefined, 1);
  assert.equal(call, 2);
  assert.equal(page.items.length, 1);
  assert.equal(page.nextPage, 3);
  assert.equal(page.items[0].item.title, "Sequel Show");
});

test("providerFeedApi enforces installed/enabled/adult guards, forwards custom filters, and maps catalog-only items", async () => {
  const source = {
    kind: "provider-catalog",
    providerValue: "cat-only",
    providerName: "MetaCat",
    filter: "trending",
    categoryType: "catalog",
    customFilters: [{ key: "dubbed", label: "Dubbed", type: "toggle", default: false }],
  };

  await assert.rejects(
    () => providerFeedApi.fetchProviderCatalogPage(source, 1),
    /Install or enable MetaCat in Extensions/,
  );
  assert.equal(driver.installedProviders.length, 0);

  driver.installedProviders = [
    { value: "cat-only", display_name: "MetaCat", installed: true, disabled: false, capabilities: ["catalog"] },
  ];
  let receivedFilters;
  driver.getPostsHandler = async (args) => {
    receivedFilters = args.filters;
    return [
      { title: "Movie A", link: "a", image: "https://img/a.jpg", type: "movie", ids: { tmdb: 55 } },
      { title: "Movie B", link: "b", image: "https://img/b.jpg", type: "movie", ids: { imdb: "tt0000002" } },
    ];
  };

  const result = await providerFeedApi.fetchProviderCatalogPage(source, 1, undefined, {
    custom: { dubbed: true },
  });
  assert.equal(receivedFilters.custom.dubbed, true);
  assert.equal(result.items[0].kind, "external");
  assert.equal(result.items[0].item.tmdbId, 55);
  assert.equal(result.items[0].item.directProvider, false);

  driver.installedProviders[0].adult = true;
  driver.hideAdult = true;
  await assert.rejects(
    () => providerFeedApi.fetchProviderCatalogPage(source, 1),
    /Content & Privacy/,
  );
});

test("feedCatalogApi handles missing tracker client IDs, offline Library rows, and removed imported lists", async () => {
  const traktCatalog = {
    id: "trakt-pop",
    name: "Trakt Popular",
    service: "trakt",
    source: { kind: "trakt-preset", preset: "popular" },
    createdAt: 1,
    updatedAt: 1,
  };
  await assert.rejects(
    () => feedCatalogApi.fetchFeedCatalogPage(traktCatalog, 1),
    /Trakt client ID/,
  );

  const malCatalog = {
    id: "mal-air",
    name: "MAL Airing",
    service: "myanimelist",
    source: { kind: "mal-preset", preset: "airing" },
    createdAt: 1,
    updatedAt: 1,
  };
  await assert.rejects(
    () => feedCatalogApi.fetchFeedCatalogPage(malCatalog, 1),
    /MyAnimeList client ID/,
  );

  driver.watchList = [
    { title: "Saved One", link: "s1", provider: "p1", poster: "", collections: ["col-fav"] },
  ];
  driver.localTitles = [
    { id: "loc1", name: "Local Film", collections: ["col-fav"], inLibrary: true },
  ];
  const libraryCatalog = {
    id: "lib-fav",
    name: "Favorites",
    service: "library",
    source: { kind: "library-local", collectionId: "col-fav" },
    createdAt: 1,
    updatedAt: 1,
  };
  const libPage = await feedCatalogApi.fetchFeedCatalogPage(libraryCatalog, 1);
  assert.equal(libPage.items.length, 2);
  assert.equal(libPage.items[0].kind, "library");

  const missingImported = {
    id: "imp-gone",
    name: "Gone",
    service: "trakt",
    source: { kind: "library-imported", importedListId: "missing" },
    createdAt: 1,
    updatedAt: 1,
  };
  await assert.rejects(
    () => feedCatalogApi.fetchFeedCatalogPage(missingImported, 1),
    /removed from Library/,
  );
});

test("expanded Feed catalogs retain every title on cached mixed pages", () => {
  const items = Array.from({ length: 40 }, (_, i) => ({ key: String(i) }));
  feedCache.writeFeedCache("mixed", { items, page: 1, hasNextPage: true, nextPage: 2 });
  assert.deepEqual(feedCache.readFeedCache("mixed").items, items);
  feedCache.writeFeedCache("mixed", { items: Array(101).fill(items[0]), page: 1, hasNextPage: true });
  assert.equal(feedCache.readFeedCache("mixed"), undefined);
});

test("the hero uses only the current account, source and filters for a personal row", async () => {
  const { QueryClient } = await import("@tanstack/react-query");
  const client = new QueryClient();
  const catalog = { id: "same", service: "trakt", source: { kind: "trakt-personal", tabId: "watchlist" } };
  const save = (row, account, title) => client.setQueryData(
    [...feedCache.feedQueryPrefix(row, account), "preview", "ext"],
    { items: [{ kind: "external", item: { key: title, service: "trakt", remoteId: title, kind: "movie", title } }] },
  );
  save(catalog, "@alice", "Private");
  save({ ...catalog, source: { ...catalog.source, tabId: "history" } }, "@bob", "Old tab");
  save({ ...catalog, filters: { year: 2001 } }, "@bob", "Wrong filter");
  save(catalog, "@bob", "Current");
  assert.deepEqual(feedHeroApi.pickFeedHeroItems([catalog], client, {}), []);
  assert.deepEqual(feedHeroApi.pickFeedHeroItems([catalog], client, { trakt: "bob" }).map(item => item.title), ["Current"]);
  client.clear();
});

test("feedHeroApi respects hero flags, deduplicates canonical IDs, and falls back without TMDB key", async () => {
  const excluded = {
    id: "prov-no-hero",
    name: "No Hero",
    service: "provider",
    source: {
      kind: "provider-catalog",
      providerValue: "p1",
      providerName: "P1",
      filter: "all",
      categoryType: "catalog",
      hero: false,
    },
    createdAt: 1,
    updatedAt: 1,
  };
  const featured = {
    id: "prov-hero",
    name: "Featured",
    service: "provider",
    source: {
      kind: "provider-catalog",
      providerValue: "p2",
      providerName: "P2",
      filter: "all",
      categoryType: "catalog",
      hero: true,
    },
    createdAt: 1,
    updatedAt: 1,
  };

  const kExcluded = feedCache.feedCacheKey(excluded, "public", 1);
  const kFeatured = feedCache.feedCacheKey(featured, "public", 1);
  feedCache.writeFeedCache(kExcluded, {
    page: 1,
    hasNextPage: false,
    items: [{ kind: "external", key: "tmdb:movie:1", item: { key: "tmdb:movie:1", service: "tmdb", remoteId: "1", kind: "movie", title: "Excluded", tmdbId: 1 } }],
  });
  feedCache.writeFeedCache(kFeatured, {
    page: 1,
    hasNextPage: false,
    items: [
      { kind: "external", key: "tmdb:movie:42", item: { key: "tmdb:movie:42", service: "tmdb", remoteId: "42", kind: "movie", title: "Winner", tmdbId: 42 } },
      { kind: "external", key: "trakt:movie:99", item: { key: "trakt:movie:99", service: "trakt", remoteId: "99", kind: "movie", title: "Winner Dup", tmdbId: 42 } },
    ],
  });

  const mockQueryClient = { getQueriesData: () => [] };
  const picked = feedHeroApi.pickFeedHeroItems([excluded, featured], mockQueryClient, {}, "s1");
  assert.equal(picked.length, 1);
  assert.equal(picked[0].tmdbId, 42);

  driver.tmdbKey = "";
  const fallbackMeta = await feedHeroApi.fetchFeedHeroMetadata(picked[0]);
  assert.equal(fallbackMeta.title, "Winner");
  assert.deepEqual(fallbackMeta.genres, []);
});

test("feed catalogs return web-safe messages without Social & Tracking on non-Tauri builds", async () => {
  driver.tauri = false;
  try {
    await assert.rejects(
      () =>
        feedCatalogApi.fetchFeedCatalogPage(
          {
            id: "trakt-web",
            name: "Trakt Popular",
            service: "trakt",
            source: { kind: "trakt-preset", preset: "popular" },
            createdAt: 1,
            updatedAt: 1,
          },
          1,
        ),
      (err) => err instanceof Error && /unavailable in this web build/i.test(err.message) && !/Social & Tracking/.test(err.message),
    );
    await assert.rejects(
      () =>
        feedCatalogApi.fetchFeedCatalogPage(
          {
            id: "mal-web",
            name: "MAL Airing",
            service: "myanimelist",
            source: { kind: "mal-preset", preset: "airing" },
            createdAt: 1,
            updatedAt: 1,
          },
          1,
        ),
      (err) => err instanceof Error && /unavailable in this web build/i.test(err.message) && !/Social & Tracking/.test(err.message),
    );
    await assert.rejects(
      () =>
        feedCatalogApi.fetchFeedCatalogPage(
          {
            id: "anilist-seq-web",
            name: "My Sequels",
            service: "anilist",
            source: { kind: "anilist-sequels" },
            createdAt: 1,
            updatedAt: 1,
          },
          1,
          undefined,
          "disconnected",
        ),
      (err) => err instanceof Error && /installed desktop app/i.test(err.message) && !/Social & Tracking/.test(err.message),
    );
  } finally {
    driver.tauri = true;
  }
});
