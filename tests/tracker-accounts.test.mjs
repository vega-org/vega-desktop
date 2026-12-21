import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { beforeEach, test } from "node:test";
import ts from "typescript";

const dataUrl = source => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
async function compile(file, imports) {
  const source = await readFile(new URL(`../src/lib/tracking/${file}`, import.meta.url), "utf8");
  let { outputText } = ts.transpileModule(source.replaceAll("import.meta.env", "({})"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  });
  for (const [name, url] of Object.entries(imports)) {
    outputText = outputText.replaceAll(JSON.stringify(name), JSON.stringify(url));
  }
  return dataUrl(outputText);
}

const driver = {
  vault: new Map(),
  preferences: new Map(),
  request: undefined,
  opened: undefined,
  listener: undefined,
  credentialSaved: undefined,
};
globalThis.__vegaTrackerTest = driver;

const browserUrl = await compile("browserAuthorization.ts", {
  "@tauri-apps/plugin-deep-link": dataUrl(`
    export async function onOpenUrl(listener) {
      globalThis.__vegaTrackerTest.listener = listener;
      return () => { globalThis.__vegaTrackerTest.listener = undefined; };
    }
  `),
  "../../platform/externalLinks": dataUrl(`
    export async function openExternalUrl(url) { globalThis.__vegaTrackerTest.opened(url); }
  `),
});
const authUrl = await compile("trackerAuth.ts", {
  "@tauri-apps/plugin-http": dataUrl(`
    export function fetch(url, init) { return globalThis.__vegaTrackerTest.request(url, init); }
  `),
  "./browserAuthorization": browserUrl,
});
const accountsUrl = await compile("trackerAccounts.ts", {
  "@tauri-apps/api/core": dataUrl(`
    export async function invoke(command, {tracker, slot, value}) {
      const key = tracker + ":" + slot;
      const data = globalThis.__vegaTrackerTest.vault;
      switch (command) {
        case "read_tracker_credential": return data.get(key) ?? null;
        case "write_tracker_credential":
          data.set(key, value);
          globalThis.__vegaTrackerTest.credentialSaved?.(key);
          return;
        case "delete_tracker_credential": data.delete(key); return;
        default: throw new Error("Unexpected command");
      }
    }
  `),
  "../../platform/host": dataUrl("export const isTauriRuntime = () => true;"),
  "./trackerAuth": authUrl,
});
const { authorizeInBrowser, parseTrackerCallback } = await import(browserUrl);
const { disconnectTracker, getTrackerAccount, getTrackerConnection, saveTrackerClient, signInTracker,
  verifyTrackerAccount, withTrackerConnection } =
  await import(accountsUrl);
globalThis.window = globalThis;

const storageUrl = dataUrl(`
  const values = globalThis.__vegaTrackerTest.preferences;
  export const mainStorage = {
    getBool: (key, fallback) => values.get(key) ?? fallback,
    setBool: (key, value) => values.set(key, value),
    getString: key => values.get(key),
    setString: (key, value) => values.set(key, value),
    getNumber: key => values.get(key),
    setNumber: (key, value) => values.set(key, value),
    getObject: key => values.get(key),
    setObject: (key, value) => values.set(key, value),
    delete: key => values.delete(key),
  };
  export const cacheStorage = mainStorage;
`);
const typesUrl = await compile("types.ts", {});
const adapterImports = { "./trackerAuth": authUrl, "./trackerAccounts": accountsUrl, "./types": typesUrl };
const mappingsUrl = await compile("mappings.ts", {
  ...adapterImports, "../storage": storageUrl,
  "../../platform/host": dataUrl("export const isTauriRuntime = () => true;"),
  "@tauri-apps/api/core": dataUrl("export function invoke() { throw new Error('Unexpected mapping IPC'); }"),
  "../hooks/useTmdbStory": dataUrl("export const getTmdbApiKey = () => '';"),
});
const manualUrl = await compile("manualTracking.ts", {
  ...adapterImports, "../storage": storageUrl, "./mappings": mappingsUrl,
  "./anime": await compile("anime.ts", adapterImports),
  "./trakt": await compile("trakt.ts", { ...adapterImports, "../storage": storageUrl, "./traktPoster": await compile("traktPoster.ts", {}) }),
});
const { convertEpisode, mappedEntry } = await import(mappingsUrl);
const { applyTrackingWrites, earlierUnwatched, resolveManualMatch, saveMatch, setAnimeCombined, setAnimeOnly, trackerChoices } =
  await import(manualUrl);

beforeEach(() => {
  driver.vault.clear();
  driver.preferences.clear();
  driver.request = () => assert.fail("Unexpected tracker request");
  driver.opened = () => assert.fail("Unexpected browser launch");
  driver.listener = undefined;
  driver.credentialSaved = undefined;
});

test("callbacks require the expected tracker, path and unique state", () => {
  assert.equal(parseTrackerCallback("vega://anilist/callback#access_token=demo&state=abc", "anilist", "abc").get("access_token"), "demo");
  assert.equal(parseTrackerCallback("vega://myanimelist/callback?code=demo&state=abc", "myanimelist", "abc").get("code"), "demo");
  for (const url of [
    "vega://add-source?state=abc&url=https://example.com",
    "vega://myanimelist/callback#access_token=demo&state=abc",
    "vega://anilist/other#access_token=demo&state=abc",
    "vega://anilist/callback#access_token=demo&state=wrong",
    "vega://anilist/callback#access_token=demo&state=abc&state=abc",
    "vega://anilist/callback?access_token=demo&state=abc",
  ]) assert.equal(parseTrackerCallback(url, "anilist", "abc"), undefined);
});

test("browser sign-in listens before opening and removes the listener on cancel", async () => {
  const controller = new AbortController();
  driver.opened = () => {
    assert.equal(typeof driver.listener, "function");
    driver.listener(["vega://anilist/callback#access_token=wrong&state=wrong"]);
    controller.abort();
  };
  await assert.rejects(
    authorizeInBrowser("https://anilist.co/", "anilist", "state", controller.signal),
    { name: "AbortError" },
  );
  assert.equal(driver.listener, undefined);
});

test("MyAnimeList exchanges the code with the original verifier and saves only after profile lookup", async () => {
  await saveTrackerClient("myanimelist", "demo-mal-client");
  let verifier;
  driver.opened = value => {
    const url = new URL(value);
    assert.equal(url.origin, "https://myanimelist.net");
    assert.equal(url.searchParams.get("redirect_uri"), "vega://myanimelist/callback");
    verifier = url.searchParams.get("code_challenge");
    assert.match(verifier, /^[0-9a-f]{64}$/);
    const state = url.searchParams.get("state");
    assert.notEqual(verifier, state);
    driver.listener([`vega://myanimelist/callback?code=test-code&state=${state}`]);
  };
  driver.request = (url, init) => {
    assert.equal(init.maxRedirections, 0);
    assert.equal(driver.vault.has("myanimelist:session"), false);
    if (url === "https://myanimelist.net/v1/oauth2/token") {
      const fields = new URLSearchParams(init.body);
      assert.equal(fields.get("code"), "test-code");
      assert.equal(fields.get("code_verifier"), verifier);
      return Response.json({ access_token: "test-access", refresh_token: "test-refresh", expires_in: 3600 });
    }
    assert.equal(url, "https://api.myanimelist.net/v2/users/@me");
    assert.equal(init.headers.Authorization, "Bearer test-access");
    return Response.json({ name: "Test account" });
  };
  await signInTracker("myanimelist", () => assert.fail("Browser service requested a device code"), new AbortController().signal);
  assert.deepEqual(await getTrackerAccount("myanimelist"), {
    name: "Test account", configured: true, hasCustomClient: true, needsReconnect: false,
  });
  assert.equal(driver.listener, undefined);
});

test("AniList accepts the token fragment and confirms the account with the Viewer query", async () => {
  await saveTrackerClient("anilist", "1234");
  driver.opened = value => {
    const url = new URL(value);
    assert.equal(url.origin, "https://anilist.co");
    assert.equal(url.searchParams.get("response_type"), "token");
    assert.equal(url.searchParams.has("redirect_uri"), false);
    const state = url.searchParams.get("state");
    driver.listener([`vega://anilist/callback#access_token=test-ani-token&expires_in=3600&state=${state}`]);
  };
  driver.request = (url, init) => {
    assert.equal(url, "https://graphql.anilist.co");
    assert.equal(init.headers.Authorization, "Bearer test-ani-token");
    assert.match(JSON.parse(init.body).query, /Viewer/);
    return Response.json({ data: { Viewer: { name: "AniList fixture" } } });
  };
  await signInTracker("anilist", () => assert.fail("Browser service requested a device code"), new AbortController().signal);
  assert.equal((await getTrackerAccount("anilist")).name, "AniList fixture");
  await disconnectTracker("anilist");
  assert.equal((await getTrackerAccount("anilist")).name, undefined);
  assert.equal(driver.vault.has("anilist:client"), true);
});

test("Trakt uses the authorization host for device polling and the API host for the profile", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
  await saveTrackerClient("trakt", "demo-trakt-client", "test-secret");
  const { promise: deviceReady, resolve: showCode } = Promise.withResolvers();
  const connections = [];
  driver.request = (url, init) => {
    connections.push(url);
    if (url.endsWith("/device/code")) {
      return Response.json({ device_code: "test-device", user_code: "TEST-CODE", expires_in: 300, interval: 1 });
    }
    if (url.endsWith("/device/token")) {
      assert.equal(JSON.parse(init.body).client_secret, "test-secret");
      return Response.json({ access_token: "test-trakt-token", expires_in: 3600 });
    }
    return Response.json({ user: { username: "test-trakt-account" } });
  };
  const connecting = signInTracker("trakt", showCode, new AbortController().signal);
  const device = await deviceReady;
  assert.equal(device.code, "TEST-CODE");
  assert.equal(device.url, "https://auth.trakt.tv/activate");
  t.mock.timers.tick(1000);
  await connecting;
  assert.deepEqual(connections, [
    "https://auth.trakt.tv/oauth/device/code",
    "https://auth.trakt.tv/oauth/device/token",
    "https://api.trakt.tv/users/settings",
  ]);
});

test("disconnect cannot be undone by an in-flight token refresh", async () => {
  driver.vault.set("myanimelist:session", JSON.stringify({
    name: "Old account", clientId: "demo", accessToken: "old", refreshToken: "refresh", expiresAt: 1,
  }));
  const { promise: refreshing, resolve: began } = Promise.withResolvers();
  const { promise: response, resolve: release } = Promise.withResolvers();
  driver.request = (url, init) => {
    assert.equal(url, "https://myanimelist.net/v1/oauth2/token");
    assert.equal(new URLSearchParams(init.body).get("grant_type"), "refresh_token");
    began();
    return response;
  };
  const verifying = verifyTrackerAccount("myanimelist");
  const rejected = assert.rejects(verifying, /account changed/i);
  await refreshing;
  await disconnectTracker("myanimelist");
  release(Response.json({ access_token: "late", expires_in: 3600 }));
  await rejected;
  assert.equal(driver.vault.has("myanimelist:session"), false);
});

test("a refreshed token is saved and used on later requests", async () => {
  driver.vault.set("myanimelist:session", JSON.stringify({
    name: "Account", clientId: "demo", accessToken: "expired", refreshToken: "refresh", expiresAt: 1,
  }));
  let refreshes = 0;
  driver.request = (url, init) => {
    if (url === "https://myanimelist.net/v1/oauth2/token") {
      refreshes++;
      return Response.json({ access_token: "fresh", refresh_token: "new-refresh", expires_in: 3600 });
    }
    assert.equal(url, "https://api.myanimelist.net/v2/users/@me");
    assert.equal(init.headers.Authorization, "Bearer fresh");
    return Response.json({ name: "Account" });
  };
  await Promise.all([verifyTrackerAccount("myanimelist"), verifyTrackerAccount("myanimelist")]);
  await verifyTrackerAccount("myanimelist");
  assert.equal(refreshes, 1);
  assert.equal(JSON.parse(driver.vault.get("myanimelist:session")).refreshToken, "new-refresh");
});

test("cancel during the credential save restores the prior account", async () => {
  await saveTrackerClient("anilist", "1234");
  const previous = JSON.stringify({
    name: "Previous account", clientId: "1234", accessToken: "previous-token", expiresAt: 1,
  });
  driver.vault.set("anilist:session", previous);
  const controller = new AbortController();
  driver.opened = value => {
    const state = new URL(value).searchParams.get("state");
    driver.listener([`vega://anilist/callback#access_token=next-token&expires_in=3600&state=${state}`]);
  };
  driver.request = () => Response.json({ data: { Viewer: { name: "New account" } } });
  driver.credentialSaved = key => {
    if (key === "anilist:session") controller.abort();
  };
  await assert.rejects(signInTracker("anilist", () => {}, controller.signal), { name: "AbortError" });
  assert.equal(driver.vault.get("anilist:session"), previous);
});

function fixtureSession(service, name) {
  driver.vault.set(`${service}:session`, JSON.stringify({
    name, clientId: "fixture", accessToken: `access-${name}`, refreshToken: "refresh", expiresAt: Date.now() + 3600000,
  }));
  return getTrackerConnection(service);
}

test("manual tracking hides disconnected choices and combines only the selected pair", async () => {
  assert.deepEqual(trackerChoices({}, false), ["trakt", "anilist", "myanimelist"]);
  const anilist = await fixtureSession("anilist", "ani");
  const myanimelist = await fixtureSession("myanimelist", "mal");
  const trakt = await fixtureSession("trakt", "trakt");
  assert.deepEqual(trackerChoices({ anilist }, false), []);
  assert.deepEqual(trackerChoices({ anilist }, true), ["anilist"]);
  setAnimeCombined({ anilist, myanimelist }, true);
  assert.deepEqual(trackerChoices({ anilist, trakt }, true), ["trakt", "anilist"]);
  assert.deepEqual(trackerChoices({ anilist, myanimelist, trakt }, true), ["trakt", "combined"]);
  assert.deepEqual(trackerChoices({ anilist, myanimelist: { ...myanimelist, name: "other" } }, true), ["anilist", "myanimelist"]);
  setAnimeOnly("anilist", false);
  assert.deepEqual(trackerChoices({ anilist, myanimelist }, false), ["anilist"]);
});

test("split seasons and ratio mappings require an unambiguous episode; specials request review", () => {
  const rows = [
    { service: "mal", target: 123, season: 1, input: "1-12", output: "1-12" },
    { service: "mal", target: 456, season: 2, input: "1-12", output: "1-6|-2" },
    { service: "mal", target: 789, season: 0, input: "1", output: "1" },
  ];
  assert.equal(mappedEntry(rows, "myanimelist", "series"), undefined);
  assert.deepEqual(mappedEntry(rows, "myanimelist", "series", { season: 2, episode: 3 }),
    { id: "456", episode: 2, review: true });
  assert.deepEqual(mappedEntry(rows, "myanimelist", "series", { season: 0, episode: 1 }),
    { id: "789", episode: 1, review: true });
  assert.equal(mappedEntry(rows, "myanimelist", "series", { season: 3, episode: 1 }), undefined);
  assert.equal(convertEpisode([rows[0], { ...rows[0], target: 999 }], 7), undefined);
});

test("a manual match and unlink stay scoped to the chosen account and title source", async () => {
  const connection = await fixtureSession("myanimelist", "mal");
  const title = { title: "Fixture", kind: "series", scope: "local:1" };
  const match = { id: "123", title: "Fixture", kind: "series", url: "https://myanimelist.net/anime/123" };
  saveMatch(connection, title, match);
  assert.deepEqual(await resolveManualMatch(connection, title, [], undefined), match);
  assert.equal(await resolveManualMatch({ ...connection, name: "other" }, title, [], undefined), undefined);
  assert.equal(await resolveManualMatch(connection, { ...title, scope: "provider:1" }, [], undefined), undefined);
  saveMatch(connection, title, null);
  assert.equal(await resolveManualMatch(connection, { ...title, ids: { myanimelist: 123 } }, [], undefined), undefined);
});

test("combined progress can lower an episode count, and a retry sends only the failed list", async () => {
  const anilist = await fixtureSession("anilist", "ani");
  const myanimelist = await fixtureSession("myanimelist", "mal");
  const completed = [];
  let failedOnce = false;
  driver.request = (url, init) => {
    if (url === "https://graphql.anilist.co") {
      const body = JSON.parse(init.body);
      if (body.query.startsWith("query")) {
        return Response.json({ data: { Media: { episodes: 12, mediaListEntry: { id: 1, status: "CURRENT", progress: 8 } } } });
      }
      assert.equal(body.variables.progress, 2);
      completed.push("AniList");
      return Response.json({ data: { SaveMediaListEntry: { id: 1 } } });
    }
    if (init.method === "GET") return Response.json({
      num_episodes: 12, my_list_status: { status: "watching", num_episodes_watched: 7 },
    });
    assert.equal(new URLSearchParams(init.body).get("num_watched_episodes"), "2");
    if (!failedOnce) {
      failedOnce = true;
      return new Response(null, { status: 503 });
    }
    completed.push("MAL");
    return Response.json({});
  };
  const match = { id: "123", title: "Fixture", kind: "series", url: "https://anilist.co/anime/123" };
  const first = await applyTrackingWrites([anilist, myanimelist].map(connection =>
    ({ connection, match, action: { type: "progress", count: 2 } })));
  const failed = first.filter(item => item.outcome.status === "rejected");
  assert.deepEqual(completed, ["AniList"]);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].write.connection.service, "myanimelist");
  const next = await applyTrackingWrites(failed.map(item => item.write));
  assert.equal(next[0].outcome.status, "fulfilled");
  assert.deepEqual(completed, ["AniList", "MAL"]);
});

test("an account snapshot cannot issue a request after disconnect", async () => {
  const connection = await fixtureSession("anilist", "ani");
  await disconnectTracker("anilist");
  await fixtureSession("anilist", "new account");
  await assert.rejects(withTrackerConnection(connection, () => assert.fail("Stale session sent a request")), /account changed/i);
});

test("mark through episode skips specials, watched episodes and later seasons", () => {
  const selected = { season: 2, episode: 1 };
  const watched = { season: 1, episode: 1 };
  const earlier = { season: 1, episode: 2 };
  const available = [{ season: 0, episode: 1 }, watched, earlier, selected, { season: 3, episode: 1 }];
  assert.deepEqual(earlierUnwatched({ watched: [watched], available }, selected), [earlier, selected]);
});
