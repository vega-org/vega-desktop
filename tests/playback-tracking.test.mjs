import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { beforeEach, test } from "node:test";
import ts from "typescript";

const dataUrl = source => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;

async function compile(relPath, imports = {}) {
  const source = await readFile(new URL(`../src/${relPath}`, import.meta.url), "utf8");
  let { outputText } = ts.transpileModule(source.replaceAll("import.meta.env", "({})"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  });
  for (const [name, url] of Object.entries(imports)) {
    outputText = outputText.replaceAll(JSON.stringify(name), JSON.stringify(url));
  }
  return dataUrl(outputText);
}

const state = {
  storage: new Map(),
  toasts: [],
  connections: {},
  trackers: {},
  rowsByScope: new Map(),
  now: 1_700_000_000_000,
};
globalThis.__vegaPlaybackTest = state;

const storageUrl = dataUrl(`
  const values = globalThis.__vegaPlaybackTest.storage;
  export const mainStorage = {
    getBool: (key, fallback) => values.has(key) ? Boolean(values.get(key)) : fallback,
    setBool: (key, value) => values.set(key, Boolean(value)),
    getString: key => values.get(key),
    setString: (key, value) => values.set(key, value),
    getNumber: key => values.get(key),
    setNumber: (key, value) => values.set(key, value),
    getObject: key => values.has(key) ? values.get(key) : undefined,
    setObject: (key, value) => values.set(key, value),
    getKeys: () => Array.from(values.keys()),
    delete: key => values.delete(key),
  };
  export const cacheStorage = mainStorage;
`);

const toastUrl = dataUrl(`
  export const toast = input => {
    globalThis.__vegaPlaybackTest.toasts.push(typeof input === "string" ? input : input.message);
  };
`);

const authStubUrl = dataUrl(`
  export const TRACKER_SERVICES = [
    { id: "trakt", name: "Trakt", helpUrl: "https://trakt.tv/oauth/applications" },
    { id: "anilist", name: "AniList", helpUrl: "https://anilist.co/settings/developer" },
    { id: "myanimelist", name: "MyAnimeList", helpUrl: "https://myanimelist.net/apiconfig" },
  ];
  export class TrackerHttpError extends Error {
    constructor(status, retryAfterMs) {
      super("Tracker request failed (" + status + ").");
      this.status = status;
      this.retryAfterMs = retryAfterMs;
    }
  }
  export class TrackerReconnectError extends Error {
    constructor() { super("Reconnect required"); }
  }
  export const requestTrackerJson = () => { throw new Error("Unexpected HTTP"); };
`);

const accountsStubUrl = dataUrl(`
  export const getTrackerConnection = async service => globalThis.__vegaPlaybackTest.connections[service];
  export const withTrackerConnection = async (_conn, fn) => fn({ token: "t", clientId: "c", signal: new AbortController().signal });
  export const supportsTrackerAccounts = () => true;
`);

const typesUrl = await compile("lib/tracking/types.ts");
const localModelUrl = await compile("lib/localContent/model.ts");
const episodeUrl = await compile("lib/tracking/episode.ts", {
  "../localContent/model": localModelUrl,
  "./types": typesUrl,
});

const mappingsUrl = await compile("lib/tracking/mappings.ts", {
  "@tauri-apps/api/core": dataUrl("export const invoke = async () => null;"),
  "../../platform/host": dataUrl("export const isTauriRuntime = () => true;"),
  "../storage": storageUrl,
  "../hooks/useTmdbStory": dataUrl("export const getTmdbApiKey = () => '';"),
  "./trackerAuth": authStubUrl,
  "./types": typesUrl,
});

const animeStubUrl = dataUrl("export const animeTracker = { lookup: async () => undefined, byId: async () => undefined, search: async () => [], progress: async () => ({ count: 0, watched: [], movieWatched: false, hasEntry: false }), update: async () => {} };");
const traktStubUrl = dataUrl("export const traktTracker = { lookup: async () => undefined, byId: async () => undefined, search: async () => [], progress: async () => ({ count: 0, watched: [], movieWatched: false, hasEntry: false }), update: async () => {} };");

const manualUrl = await compile("lib/tracking/manualTracking.ts", {
  "../storage": storageUrl,
  "./anime": animeStubUrl,
  "./trakt": traktStubUrl,
  "./mappings": mappingsUrl,
  "./trackerAccounts": accountsStubUrl,
  "./trackerAuth": authStubUrl,
  "./types": typesUrl,
});

const preferencesUrl = await compile("lib/tracking/preferences.ts", {
  "../storage": storageUrl,
  "./manualTracking": manualUrl,
  "./trackerAuth": authStubUrl,
  "./types": typesUrl,
});

const queueUrl = await compile("lib/tracking/queue.ts", {
  "../storage": storageUrl,
  "../zustand/toastStore": toastUrl,
  "./manualTracking": manualUrl,
  "./mappings": mappingsUrl,
  "./preferences": preferencesUrl,
  "./trackerAccounts": accountsStubUrl,
  "./trackerAuth": authStubUrl,
  "./types": typesUrl,
});

const upNextStubUrl = dataUrl(`
  export const isWatched = (pos, dur) => Number.isFinite(pos) && Number.isFinite(dur) && dur > 0 && pos / dur > 0.85;
`);

const playbackUrl = await compile("lib/tracking/playback.ts", {
  "../player/upNext": upNextStubUrl,
  "./episode": episodeUrl,
  "./manualTracking": manualUrl,
  "./mappings": mappingsUrl,
  "./preferences": preferencesUrl,
  "./queue": queueUrl,
  "./trackerAccounts": accountsStubUrl,
  "./trackerAuth": authStubUrl,
  "./types": typesUrl,
});

const ratingPrefetchUrl = await compile("lib/tracking/ratingPrefetch.ts", {
  "./episode": episodeUrl,
  "./manualTracking": manualUrl,
  "./trackerAccounts": accountsStubUrl,
  "./types": typesUrl,
});

const { TrackerHttpError, TrackerReconnectError } = await import(authStubUrl);
const { suggestEpisode, completeEpisode, isLastEpisode } = await import(episodeUrl);
const {
  buildLocalTrackingScope,
  forgetLocalTracking,
  saveMatch,
  setAnimeCombined,
  setAnimeOnly,
} = await import(manualUrl);
const {
  alwaysConfirm,
  automaticEnabled,
  autoUpdateToast,
  confirmGuesses,
  markEarlier,
  recordManualCorrection,
  requireOptIn,
  setAlwaysConfirm,
  setAutomaticEnabled,
  setAutoUpdateToast,
  setConfirmGuesses,
  setMarkEarlier,
  setRequireOptIn,
  setTitleEnabled,
  titleEnabled,
  visibleFor,
} = await import(preferencesUrl);
const {
  cancelPending,
  configureQueueRuntime,
  drain,
  onWatchedUpdateFailure,
  pendingCount,
  prepareManualCorrection,
  submit,
} = await import(queueUrl);
const { createPlayback } = await import(playbackUrl);
const { cachedRatingDecision, playbackProgressKey } = await import(ratingPrefetchUrl);

const flush = () => new Promise(resolve => setImmediate(resolve));

function createQueryClientMock() {
  const store = new Map();
  return {
    setQueryData: (key, value) => store.set(JSON.stringify(key), value),
    getQueryData: key => store.get(JSON.stringify(key)),
  };
}

const makeConn = (service, name, revision = 1) => ({ service, name, revision });
const makeTitle = (overrides = {}) => ({
  scope: JSON.stringify(["provider", "author", "prov", "show-1"]),
  title: "Fixture Show",
  kind: "series",
  imdbId: "tt1234567",
  ...overrides,
});
const makeMatch = (service, id, overrides = {}) => ({
  id,
  kind: "series",
  title: "Fixture Show",
  url: service === "trakt"
    ? `https://trakt.tv/shows/${id}`
    : service === "anilist"
      ? `https://anilist.co/anime/${id}`
      : `https://myanimelist.net/anime/${id}`,
  ...overrides,
});

beforeEach(() => {
  state.storage.clear();
  state.toasts = [];
  state.connections = {};
  state.trackers = {};
  state.rowsByScope.clear();
  state.now = 1_700_000_000_000;
  configureQueueRuntime({
    getConnection: async service => state.connections[service],
    getTracker: service => state.trackers[service],
    loadRows: async title => state.rowsByScope.get(title.scope) ?? [],
    resolveMatch: async (_conn, title) => state.rowsByScope.get(`match:${title.scope}`),
    showToast: message => state.toasts.push(message),
    now: () => state.now,
  });
});

test("episode suggestion accepts exact metadata and rejects ambiguous titles", () => {
  assert.deepEqual(suggestEpisode({ title: "Pilot", link: "1", seasonNumber: 1, episodeNumber: 1 }), {
    season: 1,
    episode: 1,
    automatic: true,
  });
  assert.deepEqual(suggestEpisode({ title: "Show S02E05 1080p", link: "2" }), {
    season: 2,
    episode: 5,
    automatic: false,
  });
  assert.deepEqual(suggestEpisode({ title: "Episode 07", link: "3" }, "Season 3"), {
    season: 3,
    episode: 7,
    automatic: false,
  });
  assert.equal(suggestEpisode({ title: "Ep 4.5 Recap", link: "4" }).episode, undefined);
  assert.equal(suggestEpisode({ title: "Show S01E01-E02", link: "5" }).episode, undefined);
  assert.equal(suggestEpisode({ title: "Ep 1-2", link: "6" }).episode, undefined);
  assert.equal(suggestEpisode({ title: "1 & 2", link: "7" }).episode, undefined);
  assert.equal(suggestEpisode({ title: "2024 Special", link: "8" }).episode, undefined);
  assert.equal(suggestEpisode({ title: "1080p BluRay", link: "9" }).episode, undefined);
  assert.deepEqual(completeEpisode({ season: 0, episode: 2 }), { season: 0, episode: 2 });
  assert.equal(completeEpisode({ season: 1 }), undefined);
});

test("isLastEpisode handles regular seasons, specials, and cumulative anime", () => {
  const seasonal = {
    count: 2,
    watched: [],
    available: [
      { season: 0, episode: 1 },
      { season: 1, episode: 1 },
      { season: 1, episode: 2 },
      { season: 0, episode: 2 },
    ],
    movieWatched: false,
    hasEntry: true,
  };
  assert.equal(isLastEpisode({ season: 1, episode: 2 }, seasonal, false), true);
  assert.equal(isLastEpisode({ season: 1, episode: 1 }, seasonal, false), false);
  assert.equal(isLastEpisode({ season: 0, episode: 2 }, seasonal, false), false);
  assert.equal(isLastEpisode({ season: 1, episode: 12 }, { ...seasonal, total: 12 }, true), true);
  assert.equal(isLastEpisode({ season: 1, episode: 11 }, { ...seasonal, total: 12 }, true), false);
});

test("preferences match mobile defaults and isolate accounts", () => {
  const title = makeTitle();
  assert.equal(automaticEnabled("trakt", "alice"), true);
  assert.equal(requireOptIn("trakt", "alice"), true);
  assert.equal(confirmGuesses("trakt", "alice"), true);
  assert.equal(alwaysConfirm("trakt", "alice"), false);
  assert.equal(markEarlier("trakt", "alice"), false);
  assert.equal(autoUpdateToast(), false);
  assert.equal(titleEnabled("trakt", "alice", title), false);

  setRequireOptIn("trakt", "alice", false);
  assert.equal(titleEnabled("trakt", "alice", title), true);
  assert.equal(titleEnabled("trakt", "bob", title), false);

  setTitleEnabled("trakt", "alice", title, false);
  assert.equal(titleEnabled("trakt", "alice", title), false);

  setTitleEnabled("anilist", "ani", title, true);
  assert.equal(visibleFor("anilist", "ani", title, false), true);
  assert.equal(visibleFor("anilist", "ani", makeTitle({ scope: "other" }), false), false);
  setAnimeOnly("anilist", false);
  assert.equal(visibleFor("anilist", "ani", makeTitle({ scope: "other" }), false), true);

  setAutomaticEnabled("trakt", "alice", false);
  setConfirmGuesses("trakt", "alice", false);
  setAlwaysConfirm("trakt", "alice", true);
  setMarkEarlier("trakt", "alice", true);
  setAutoUpdateToast(true);
  assert.equal(automaticEnabled("trakt", "alice"), false);
  assert.equal(confirmGuesses("trakt", "alice"), false);
  assert.equal(alwaysConfirm("trakt", "alice"), true);
  assert.equal(markEarlier("trakt", "alice"), true);
  assert.equal(markEarlier("anilist", "alice"), false);
  assert.equal(autoUpdateToast(), true);
});

test("playback session handles start, pause, trailing tick, resume, seek, single completion, and replay", () => {
  const trakt = makeConn("trakt", "alice");
  const title = makeTitle();
  const match = makeMatch("trakt", "101");
  setRequireOptIn("trakt", "alice", false);
  saveMatch(trakt, title, match);

  const events = [];
  const session = createPlayback({
    connections: { trakt },
    title,
    item: { title: "Ep 1", link: "ep-1", seasonNumber: 1, episodeNumber: 1 },
    submitUpdate: (_conn, update) => events.push({ action: update.action, percent: update.percent }),
  });

  // Invalid durations and non-positive positions are ignored.
  session.progress(0, 100);
  session.progress(10, 0);
  session.progress(10, Number.NaN);
  session.progress(10, -5);
  assert.deepEqual(events, []);

  // Start -> pause -> trailing progress tick -> resume sends a new start.
  session.progress(10, 100);
  session.pause();
  session.progress(10, 100);
  session.resume();
  assert.deepEqual(events.map(e => e.action), ["start", "pause", "start"]);

  // Seek while playing sends updated start; seek while paused does not.
  session.seek(40, 100);
  session.pause();
  session.seek(20, 100);
  assert.deepEqual(events.map(e => e.action), ["start", "pause", "start", "start", "pause"]);

  // Completion fires once; subsequent ticks, replay seeks, and finish send nothing more.
  session.resume();
  session.progress(90, 100);
  session.progress(95, 100);
  session.seek(0, 100);
  session.progress(92, 100);
  session.finish();
  assert.deepEqual(events.map(e => e.action), ["start", "pause", "start", "start", "pause", "start", "watched"]);
});

test("guessed episodes and alwaysConfirm hold watched updates until confirmed and skip sends nothing", () => {
  const trakt = makeConn("trakt", "alice");
  const title = makeTitle();
  setRequireOptIn("trakt", "alice", false);
  saveMatch(trakt, title, makeMatch("trakt", "101"));

  const events = [];
  const guessedSession = createPlayback({
    connections: { trakt },
    title,
    item: { title: "Episode 03", link: "ep-3" },
    submitUpdate: (_conn, update) => events.push(update),
  });
  guessedSession.progress(10, 100);
  guessedSession.progress(95, 100);
  assert.equal(events.length, 0);
  assert.equal(guessedSession.needsConfirmation(), true);
  assert.equal(guessedSession.finish().length, 1);
  // Skipping calls no submit; verify nothing was emitted.
  assert.equal(events.length, 0);

  setAlwaysConfirm("trakt", "alice", true);
  const exactSession = createPlayback({
    connections: { trakt },
    title,
    item: { title: "Ep 3", link: "ep-3", seasonNumber: 1, episodeNumber: 3 },
    submitUpdate: (_conn, update) => events.push(update),
  });
  exactSession.progress(95, 100);
  assert.equal(events.length, 0);
  assert.equal(exactSession.finish().length, 1);
});

test("skipping an anime confirmation never sends an initial Watching update", () => {
  for (const service of ["anilist", "myanimelist"]) {
    const conn = makeConn(service, "alice");
    const title = makeTitle({ isAnime: true });
    setTitleEnabled(service, conn.name, title, true);
    saveMatch(conn, title, makeMatch(service, "11"));
    for (const exact of [false, true]) {
      setAlwaysConfirm(service, conn.name, exact);
      const session = createPlayback({
        title, connections: { [service]: conn },
        item: { title: "S01E01", link: "ep", ...(exact ? { seasonNumber: 1, episodeNumber: 1 } : {}) },
        submitUpdate: () => assert.fail("Skip must leave the remote list unchanged"),
      });
      session.progress(1, 100);
      session.progress(95, 100);
      assert.deepEqual(session.finish(), [conn]);
    }
  }
});

test("combined MAL & AniList review triggers on differing mapped episodes and protects unrelated manual matches", () => {
  const anilist = makeConn("anilist", "ani");
  const myanimelist = makeConn("myanimelist", "mal");
  const title = makeTitle({ isAnime: true });
  setRequireOptIn("anilist", "ani", false);
  setRequireOptIn("myanimelist", "mal", false);
  setAnimeCombined({ anilist, myanimelist }, true);

  const rows = [
    { service: "anilist", target: 200, season: 2, input: "1-12", output: "1-12" },
    { service: "mal", target: 300, season: 2, input: "1-12", output: "13-24" },
  ];
  const autoEvents = [];
  const exactMapped = createPlayback({
    connections: { anilist, myanimelist },
    title,
    rows,
    item: { title: "Ep 1", link: "ep-1", seasonNumber: 2, episodeNumber: 1 },
    submitUpdate: (conn, update) => autoEvents.push({ service: conn.service, ep: update.episode?.episode }),
  });
  exactMapped.progress(95, 100);
  assert.deepEqual(autoEvents, [
    { service: "anilist", ep: 1 },
    { service: "myanimelist", ep: 13 },
  ]);
  assert.equal(exactMapped.finish().length, 0);

  // When episode numbers are guessed or one side is unmatched, combined review holds both entries.
  const reviewEvents = [];
  const partialRows = [{ service: "anilist", target: 200, season: 2, input: "1-12", output: "1-12" }];
  const session = createPlayback({
    connections: { anilist, myanimelist },
    title,
    rows: partialRows,
    item: { title: "Ep 1", link: "ep-1", seasonNumber: 2, episodeNumber: 1 },
    submitUpdate: (_conn, update) => reviewEvents.push(update),
  });
  session.progress(95, 100);
  assert.equal(reviewEvents.length, 0);
  assert.equal(session.finish().length, 2);
  assert.equal(session.promptFor("combined").episodeByService.anilist.episode, 1);

  const guessedPair = createPlayback({
    connections: { anilist, myanimelist },
    title,
    rows,
    item: { title: "Show S02E01", link: "ep-1" },
    submitUpdate: (_conn, update) => reviewEvents.push(update),
  });
  guessedPair.progress(95, 100);
  assert.equal(reviewEvents.length, 0);
  assert.equal(guessedPair.finish().length, 2);
  assert.equal(guessedPair.promptFor("combined").episodeByService.anilist.episode, 1);
  assert.equal(guessedPair.promptFor("combined").episodeByService.myanimelist.episode, 13);

  // Unrelated manual match is preserved instead of overwritten by mapping.
  const custom = makeMatch("myanimelist", "999", { title: "Custom Entry" });
  saveMatch(myanimelist, title, custom);
  const preserved = createPlayback({
    connections: { myanimelist },
    title,
    rows,
    item: { title: "Ep 1", link: "ep-1", seasonNumber: 2, episodeNumber: 1 },
    submitUpdate: () => {},
  });
  assert.equal(preserved.promptFor("myanimelist").matchByService.myanimelist.id, "999");

  // Explicit unlink suppresses tracking completely.
  saveMatch(myanimelist, title, null);
  const unlinked = createPlayback({
    connections: { myanimelist },
    title,
    rows,
    item: { title: "Ep 1", link: "ep-1", seasonNumber: 2, episodeNumber: 1 },
    submitUpdate: () => assert.fail("Unlinked title should not emit updates"),
  });
  unlinked.progress(95, 100);
  assert.equal(unlinked.finish().length, 0);
});

test("queue preserves order, deduplicates watched, isolates accounts, handles 429/404/reconnect, and toasts once", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const alice = makeConn("trakt", "alice");
  const bob = makeConn("trakt", "bob");
  const title = makeTitle();
  const match = makeMatch("trakt", "101");
  const calls = [];
  const failures = [];
  onWatchedUpdateFailure((service, willRetry) => failures.push({ service, willRetry }));

  // Offline: queue persists and never sends to wrong account.
  state.connections.trakt = undefined;
  state.trackers.trakt = {
    update: async (conn, m, action) => {
      calls.push({ account: conn.name, id: m.id, action });
    },
    scrobble: async (conn, m, ep, event) => {
      calls.push({ account: conn.name, id: m.id, ep, event });
    },
  };

  submit(alice, {
    title, match, episode: { season: 1, episode: 1 }, action: "watched", percent: 95, at: new Date(state.now).toISOString(),
  });
  // Duplicate watched is ignored.
  submit(alice, {
    title, match, episode: { season: 1, episode: 1 }, action: "watched", percent: 99, at: new Date(state.now + 1000).toISOString(),
  });
  submit(alice, {
    title, match, episode: { season: 1, episode: 2 }, action: "watched", percent: 95, at: new Date(state.now + 2000).toISOString(),
  });
  await flush();
  assert.equal(pendingCount("trakt", "alice"), 2);
  assert.equal(calls.length, 0);

  // Switch to Bob: Alice's pending queue stays untouched.
  state.connections.trakt = bob;
  await drain("trakt");
  assert.equal(pendingCount("trakt", "alice"), 2);
  assert.equal(calls.length, 0);

  // Switch back to Alice with 429 rate limit first, then success with auto-toast enabled.
  state.connections.trakt = alice;
  setAutoUpdateToast(true);
  let rateLimited = true;
  state.trackers.trakt.update = async (conn, m, action) => {
    if (rateLimited) {
      rateLimited = false;
      throw new TrackerHttpError(429, 10_000);
    }
    calls.push({ account: conn.name, id: m.id, ep: action.episodes?.[0] });
  };
  await drain("trakt");
  assert.equal(pendingCount("trakt", "alice"), 2);
  assert.deepEqual(failures, [{ service: "trakt", willRetry: true }]);

  // Backoff blocks immediate retry without ignoreBackoff.
  await drain("trakt");
  assert.equal(pendingCount("trakt", "alice"), 2);

  // No further player or foreground event is needed to retry.
  state.now += 9_999;
  t.mock.timers.tick(9_999);
  await flush();
  assert.equal(calls.length, 0);
  state.now++;
  t.mock.timers.tick(1);
  await flush();
  assert.equal(pendingCount("trakt", "alice"), 0);
  assert.deepEqual(calls.map(c => c.ep), [{ season: 1, episode: 1 }, { season: 1, episode: 2 }]);
  assert.deepEqual(state.toasts, [
    "Trakt updated: Fixture Show · S1E1",
    "Trakt updated: Fixture Show · S1E2",
  ]);

  // Confirmed write does not toast.
  submit(alice, {
    title, match, episode: { season: 1, episode: 3 }, action: "watched", percent: 95, at: new Date(state.now).toISOString(), confirmed: true,
  });
  await flush();
  await drain("trakt");
  assert.equal(state.toasts.length, 2);

  // Permanent 404 drops item without blocking next item; reconnect error keeps item queued.
  let throwReconnect = false;
  state.trackers.trakt.update = async (conn, m, action) => {
    if (action.episodes?.[0]?.episode === 4) throw new TrackerHttpError(404);
    if (throwReconnect) throw new TrackerReconnectError();
    calls.push({ account: conn.name, ep: action.episodes?.[0] });
  };
  submit(alice, {
    title, match, episode: { season: 1, episode: 4 }, action: "watched", percent: 95, at: new Date(state.now).toISOString(),
  });
  throwReconnect = true;
  submit(alice, {
    title, match, episode: { season: 1, episode: 5 }, action: "watched", percent: 95, at: new Date(state.now).toISOString(),
  });
  await flush();
  await drain("trakt");
  assert.equal(pendingCount("trakt", "alice"), 1);
  assert.equal(failures.some(f => !f.willRetry), true);

  throwReconnect = false;
  await drain("trakt", { ignoreBackoff: true });
  assert.equal(pendingCount("trakt", "alice"), 0);
});

test("a rate limit timer cannot trigger another account's pending writes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const alice = makeConn("trakt", "alice");
  const bob = makeConn("trakt", "bob");
  const update = {
    title: makeTitle(), match: makeMatch("trakt", "101"), episode: { season: 1, episode: 1 },
    action: "watched", percent: 95, at: new Date(state.now).toISOString(),
  };
  submit(bob, update);
  await flush();
  const calls = [];
  state.connections.trakt = alice;
  state.trackers.trakt = { update: async conn => {
    calls.push(conn.name);
    throw new TrackerHttpError(429, 10_000);
  } };
  submit(alice, update);
  await flush();
  state.connections.trakt = bob;
  state.now += 10_000;
  t.mock.timers.tick(10_000);
  await flush();
  assert.deepEqual(calls, ["alice"]);
  assert.equal(pendingCount("trakt", "alice"), 1);
  assert.equal(pendingCount("trakt", "bob"), 1);
});

test("newer manual correction cancels and supersedes queued automatic updates", async () => {
  const trakt = makeConn("trakt", "alice");
  const title = makeTitle();
  const match = makeMatch("trakt", "101");
  const sent = [];
  state.connections.trakt = undefined;
  state.trackers.trakt = { update: async (_c, _m, action) => sent.push(action) };

  submit(trakt, {
    title, match, episode: { season: 1, episode: 1 }, action: "watched", percent: 95,
    at: new Date(state.now).toISOString(), createdAt: state.now,
  });
  assert.equal(pendingCount("trakt", "alice"), 1);

  recordManualCorrection("trakt", "alice", title, state.now + 500);
  await cancelPending("trakt", "alice", title, match.id);
  state.connections.trakt = trakt;
  await drain("trakt");
  assert.equal(sent.length, 0);
  assert.equal(pendingCount("trakt", "alice"), 0);

  // Even if an older-timestamp automatic write was already in storage, drain drops it.
  state.connections.trakt = undefined;
  submit(trakt, {
    title, match, episode: { season: 1, episode: 2 }, action: "watched", percent: 95,
    at: new Date(state.now).toISOString(), createdAt: state.now + 100,
  });
  state.connections.trakt = trakt;
  await drain("trakt");
  assert.equal(sent.length, 0);
});

test("confirmations retain prior offline episodes and rating edits preserve queued progress", async () => {
  const conn = makeConn("trakt", "alice");
  const title = makeTitle();
  const match = makeMatch("trakt", "101");
  const sent = [];
  state.trackers.trakt = { update: async (_c, _m, action) => { sent.push(action.episodes[0].episode); } };
  for (const episode of [1, 2, 2, 3]) {
    submit(conn, { title, match, episode: { season: 1, episode }, action: "watched", percent: 95,
      at: new Date(state.now).toISOString(), confirmed: episode !== 3 });
  }
  await flush();
  await prepareManualCorrection(conn, title, match, { type: "rating", score: 8 });
  assert.equal(pendingCount("trakt", conn.name), 3);
  state.connections.trakt = conn;
  await drain("trakt");
  assert.deepEqual(sent, [1, 2, 3]);
});

test("manual edits wait for in-flight writes and suppress cancelled success notifications", async () => {
  const conn = makeConn("trakt", "alice");
  const title = makeTitle();
  const match = makeMatch("trakt", "101");
  state.connections.trakt = conn;
  setAutoUpdateToast(true);
  const events = [];
  let release;
  state.trackers.trakt = { update: async () => {
    await new Promise(resolve => { release = resolve; });
    events.push("automatic");
  } };
  submit(conn, { title, match, episode: { season: 1, episode: 1 }, action: "watched", percent: 99,
    at: new Date(state.now).toISOString() });
  await flush();
  const correction = prepareManualCorrection(conn, title, match, { type: "delete" })
    .then(() => events.push("manual"));
  await flush();
  assert.deepEqual(events, []);
  release();
  await correction;
  assert.deepEqual(events, ["automatic", "manual"]);
  assert.deepEqual(state.toasts, []);
});

test("permanent edit failures do not block later episodes and unchanged progress does not toast", async () => {
  const { InvalidTrackingUpdate } = await import(typesUrl);
  const conn = makeConn("anilist", "alice");
  state.connections.anilist = conn;
  setAutoUpdateToast(true);
  state.trackers.anilist = { update: async (_conn, _match, action) => {
    if (action.count === 20) throw new InvalidTrackingUpdate("outside range");
    if (action.count === 2) return "unchanged";
  } };
  for (const episode of [20, 2, 3]) {
    submit(conn, { title: makeTitle(), match: makeMatch("anilist", "5"),
      episode: { season: 1, episode }, action: "watched", percent: 95, at: new Date(state.now).toISOString() });
  }
  await drain("anilist");
  assert.equal(pendingCount("anilist", conn.name), 0);
  assert.deepEqual(state.toasts, ["AniList updated: Fixture Show · Episode 3"]);
});

test("forgetLocalTracking removes local pending updates and preferences", () => {
  const trakt = makeConn("trakt", "alice");
  const localTitle = makeTitle({ scope: buildLocalTrackingScope("disk-1") });
  const otherTitle = makeTitle({ scope: buildLocalTrackingScope("disk-2") });
  const match = makeMatch("trakt", "101");

  saveMatch(trakt, localTitle, match);
  setTitleEnabled("trakt", "alice", localTitle, true);
  setTitleEnabled("trakt", "alice", otherTitle, true);
  recordManualCorrection("trakt", "alice", localTitle, state.now);
  state.connections.trakt = undefined;
  submit(trakt, {
    title: localTitle, match, episode: { season: 1, episode: 1 }, action: "watched", percent: 95,
    at: new Date(state.now).toISOString(),
  });
  submit(trakt, {
    title: otherTitle, match, episode: { season: 1, episode: 1 }, action: "watched", percent: 95,
    at: new Date(state.now).toISOString(),
  });

  forgetLocalTracking(new Set(["disk-1"]));
  assert.equal(pendingCount("trakt", "alice"), 1);
  assert.equal(titleEnabled("trakt", "alice", localTitle), false);
  assert.equal(titleEnabled("trakt", "alice", otherTitle), true);
});

test("cachedRatingDecision matches prefetch outcomes for movies, non-last, rated, and unrated finales", () => {
  const client = createQueryClientMock();
  const trakt = makeConn("trakt", "alice");
  const match = makeMatch("trakt", "101");
  const candidate = { connection: trakt, match, episode: { season: 1, episode: 1 } };

  assert.equal(cachedRatingDecision(client, "series", candidate), "unknown");

  client.setQueryData(playbackProgressKey(trakt, match), {
    count: 1,
    watched: [{ season: 1, episode: 1 }],
    available: [{ season: 1, episode: 1 }, { season: 1, episode: 2 }],
    movieWatched: false,
    hasEntry: true,
  });
  assert.equal(cachedRatingDecision(client, "series", candidate), "skip");
  assert.equal(cachedRatingDecision(client, "series", { ...candidate, episode: { season: 1, episode: 2 } }), "show");

  client.setQueryData(playbackProgressKey(trakt, match), {
    count: 2,
    watched: [],
    available: [{ season: 1, episode: 1 }, { season: 1, episode: 2 }],
    movieWatched: false,
    hasEntry: true,
    score: 8,
  });
  assert.equal(cachedRatingDecision(client, "series", { ...candidate, episode: { season: 1, episode: 2 } }), "skip");

  const movieMatch = makeMatch("trakt", "202", { kind: "movie" });
  const movieCandidate = { connection: trakt, match: movieMatch };
  client.setQueryData(playbackProgressKey(trakt, movieMatch), {
    count: 1, watched: [], movieWatched: true, hasEntry: true,
  });
  assert.equal(cachedRatingDecision(client, "movie", movieCandidate), "show");
});
