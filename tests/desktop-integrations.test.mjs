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
    outputText = outputText
      .replaceAll(`'${name}'`, JSON.stringify(url))
      .replaceAll(`"${name}"`, JSON.stringify(url));
  }
  return dataUrl(outputText);
}

const state = {
  discordEnabled: false,
  discordDetails: false,
  adultProviders: new Set(),
  ipcCalls: [],
};
globalThis.__vegaIntegrationsTest = state;

const settingsStub = dataUrl(`
  export const settingsStorage = {
    isDiscordPresenceEnabled: () => globalThis.__vegaIntegrationsTest.discordEnabled,
    isDiscordPresenceDetailsEnabled: () => globalThis.__vegaIntegrationsTest.discordDetails,
  };
`);
const adultStub = dataUrl(`
  export const isAdultProvider = value => Boolean(value && globalThis.__vegaIntegrationsTest.adultProviders.has(value));
`);
const coreStub = dataUrl(`
  export const invoke = async (command, args) => {
    globalThis.__vegaIntegrationsTest.ipcCalls.push({ command, args });
    return true;
  };
`);
const hostStub = dataUrl("export const isTauriRuntime = () => true;");
const localModelUrl = await compile("lib/localContent/model.ts");
const discordUrl = await compile("lib/discord/discordPresence.ts", {
  "../../platform/publicNetworkPolicy": await compile("platform/publicNetworkPolicy.ts", {
    "ipaddr.js": import.meta.resolve("ipaddr.js"),
  }),
  "@tauri-apps/api/core": coreStub,
  "../../platform/host": hostStub,
  "../localContent/model": localModelUrl,
  "../providers/adultProvider": adultStub,
  "../storage": settingsStub,
});
const controlStyleUrl = await compile("lib/player/controlStyle.ts");
const releaseNotesUrl = await compile("lib/updater/releaseNotes.ts");
const policyUrl = await compile("lib/updater/desktopUpdatePolicy.ts", {
  "./releaseNotes": releaseNotesUrl,
});

const {
  DISCORD_LARGE_IMAGE,
  __resetDiscordPresenceForTests,
  buildWatchingPayload,
  configureDiscordPresenceTransport,
  leavePlayerPresence,
  normalizeDiscordText,
  parseWatchingEpisode,
  resolvePosterImage,
  setExploringPresence,
  setWatchingPresence,
} = await import(discordUrl);
const {
  CONTROL_OPACITY_MAX,
  CONTROL_OPACITY_MIN,
  defaultPlayerControlStyle,
  normalizePlayerControlStyle,
} = await import(controlStyleUrl);
const {
  DESKTOP_UPDATE_POLICY_URL,
  fetchDesktopUpdatePolicy,
  getMatchingDesktopMandatoryUpdate,
} = await import(policyUrl);

beforeEach(() => {
  state.discordEnabled = false;
  state.discordDetails = false;
  state.adultProviders.clear();
  state.ipcCalls = [];
  __resetDiscordPresenceForTests();
  configureDiscordPresenceTransport({
    setActivity: async payload => {
      state.ipcCalls.push({ type: "set", payload });
      return true;
    },
    clearActivity: async () => {
      state.ipcCalls.push({ type: "clear" });
      return true;
    },
  }, true);
});

test("Discord presence sends nothing without opt-in and separates generic from detailed mode", async () => {
  await setExploringPresence();
  await setWatchingPresence({ title: "Example Show", providerValue: "demo" });
  assert.equal(state.ipcCalls.length, 0);

  state.discordEnabled = true;
  state.discordDetails = false;
  await leavePlayerPresence(true);
  assert.equal(state.ipcCalls[0].type, "set");
  assert.equal(state.ipcCalls[0].payload.details, "Exploring");
  assert.equal(state.ipcCalls[0].payload.state, null);

  await setWatchingPresence({
    title: "Secret Show",
    episodeTitle: "S01E02 Pilot",
    posterUrl: "https://cdn.example.com/poster.png",
    positionSeconds: 120,
    durationSeconds: 1200,
    providerValue: "demo",
  });
  const generic = state.ipcCalls[1].payload;
  assert.equal(generic.details, "Watching");
  assert.equal(generic.state, null);
  assert.equal(generic.largeImage, DISCORD_LARGE_IMAGE);
  assert.equal(generic.startSeconds, null);
  assert.equal(generic.endSeconds, null);

  state.discordDetails = true;
  const detailed = buildWatchingPayload({
    title: "Example Show",
    seasonTitle: "Season 2",
    episodeTitle: "S02E05 Reunion",
    posterUrl: "https://cdn.example.com/poster.png",
    positionSeconds: 100,
    durationSeconds: 1000,
    playbackRate: 2,
  }, true, 1000);
  assert.equal(detailed.details, "Example Show");
  assert.equal(detailed.state, "Reunion");
  assert.equal(detailed.largeText, "S2E5");
  assert.equal(detailed.startSeconds, 950);
  assert.equal(detailed.endSeconds, 1450);

  const paused = buildWatchingPayload({
    title: "Example Show",
    episodeTitle: "S02E05 Reunion",
    paused: true,
    positionSeconds: 100,
    durationSeconds: 1000,
  }, true, 1000);
  assert.equal(paused.state, "Paused · Reunion");
  assert.equal(paused.startSeconds, null);
  assert.equal(paused.endSeconds, null);

  const live = buildWatchingPayload({
    title: "Live Channel",
    isLive: true,
  }, true, 1000);
  assert.equal(live.startSeconds, 1000);
  assert.equal(live.endSeconds, null);
});

test("Discord presence suppresses NSFW providers and strips paths, URLs, and tokens", async () => {
  state.discordEnabled = true;
  state.discordDetails = true;
  state.adultProviders.add("nsfw-prov");

  await setWatchingPresence({ title: "Demo", providerValue: "demo" });
  assert.equal(state.ipcCalls.length, 1);
  await setWatchingPresence({ title: "Private", providerValue: "nsfw-prov" });
  assert.equal(state.ipcCalls[1].type, "clear");

  await leavePlayerPresence(false);
  assert.equal(state.ipcCalls.length, 2);

  await setWatchingPresence({ title: "Demo", providerValue: "demo" });
  state.discordEnabled = false;
  await leavePlayerPresence(true);
  assert.equal(state.ipcCalls[state.ipcCalls.length - 1].type, "clear");

  assert.equal(resolvePosterImage("file:///C:/secret.png"), DISCORD_LARGE_IMAGE);
  assert.equal(resolvePosterImage("http://cdn.example.com/a.png"), DISCORD_LARGE_IMAGE);
  assert.equal(resolvePosterImage("https://127.0.0.1/a.png"), DISCORD_LARGE_IMAGE);
  assert.equal(resolvePosterImage("https://192.168.1.2/a.png"), DISCORD_LARGE_IMAGE);
  assert.equal(resolvePosterImage("https://[fd00::1]/a.png"), DISCORD_LARGE_IMAGE);
  assert.equal(resolvePosterImage("https://[::ffff:127.0.0.1]/a.png"), DISCORD_LARGE_IMAGE);
  assert.equal(resolvePosterImage("https://cdn.example.com/a.png?X-Amz-Signature=abc"), DISCORD_LARGE_IMAGE);
  assert.equal(resolvePosterImage("https://cdn.example.com/a.png#access_token=abc"), DISCORD_LARGE_IMAGE);
  assert.equal(resolvePosterImage("https://cdn.example.com/a.png?token=abc"), DISCORD_LARGE_IMAGE);
  assert.equal(resolvePosterImage("https://user:pass@cdn.example.com/a.png"), DISCORD_LARGE_IMAGE);
  assert.equal(resolvePosterImage("https://placehold.jp/300x400.png"), DISCORD_LARGE_IMAGE);
  assert.equal(
    resolvePosterImage("https://cdn.example.com/poster.png"),
    "https://cdn.example.com/poster.png",
  );

  assert.equal(normalizeDiscordText("https://secret-provider.example/stream.m3u8"), null);
  assert.equal(normalizeDiscordText("file:///C:/Users/me/movie.mkv"), null);
  assert.equal(normalizeDiscordText("Episode 2 · file:///C:/Users/me/movie.mkv"), null);
  assert.equal(normalizeDiscordText("magnet:?xt=urn:btih:private"), null);
  assert.equal(normalizeDiscordText("Episode 2 · C:\\Users\\me\\movie.mkv"), null);
  assert.equal(normalizeDiscordText("Episode 2 · /home/me/movie.mkv"), null);
  assert.equal(normalizeDiscordText(String.raw`C:\Movies\Show S01E01.mkv`), "Show S01E01");
  assert.deepEqual(parseWatchingEpisode("/mnt/media/Show S03E04 Finale.mkv", "Season 3", "series"), {
    state: "Show S03E04 Finale",
    largeText: "S3E4",
  });
});

test("player control style opacity defaults, clamps, and upgrades 2.4 saves", () => {
  const defaults = defaultPlayerControlStyle();
  assert.equal(defaults.controlOpacity, 1);
  assert.equal(defaults.backgroundOpacity, 0);

  const upgraded = normalizePlayerControlStyle({
    splitBottomBar: false,
    labels: "short",
    rightLabels: "hidden",
    alignment: "center",
  });
  assert.equal(upgraded.controlOpacity, 1);
  assert.equal(upgraded.backgroundOpacity, 0);
  assert.equal(upgraded.labels, "short");

  const clamped = normalizePlayerControlStyle({
    controlOpacity: 0.01,
    backgroundOpacity: 9,
  });
  assert.equal(clamped.controlOpacity, CONTROL_OPACITY_MIN);
  assert.equal(clamped.backgroundOpacity, 1);
  assert.equal(normalizePlayerControlStyle({ controlOpacity: 5 }).controlOpacity, CONTROL_OPACITY_MAX);
});

test("desktop update policy ignores mobile policies, respects distributions, and fails open offline", async () => {
  assert.equal(
    getMatchingDesktopMandatoryUpdate(
      { mandatoryUpdate: { minVersion: "9.0.0", builds: ["github"] } },
      "2.4.0",
      "github",
    ),
    undefined,
  );

  const valid = {
    desktopMandatoryUpdate: {
      minVersion: "3.0.0",
      title: "Security update",
      message: "Please update Vega Desktop.",
      releaseUrl: "https://github.com/vega-org/vega-desktop/releases/tag/app-v3.0.0",
      distributions: ["github"],
    },
  };
  assert.deepEqual(getMatchingDesktopMandatoryUpdate(valid, "2.4.0", "github"), {
    minVersion: "3.0.0",
    title: "Security update",
    message: "Please update Vega Desktop.",
    releaseUrl: "https://github.com/vega-org/vega-desktop/releases/tag/app-v3.0.0",
  });
  assert.equal(getMatchingDesktopMandatoryUpdate(valid, "3.0.0", "github"), undefined);
  assert.equal(getMatchingDesktopMandatoryUpdate(valid, "2.4.0", "msstore"), undefined);
  assert.equal(
    getMatchingDesktopMandatoryUpdate(
      { desktopMandatoryUpdate: { minVersion: "3.0.0", releaseUrl: "http://example.com" } },
      "2.4.0",
      "github",
    ),
    undefined,
  );
  assert.equal(
    getMatchingDesktopMandatoryUpdate(
      { desktopMandatoryUpdate: { minVersion: "invalid" } },
      "2.4.0",
      "github",
    ),
    undefined,
  );

  assert.equal(
    await fetchDesktopUpdatePolicy(async url => {
      assert.equal(url, DESKTOP_UPDATE_POLICY_URL);
      throw new Error("offline");
    }),
    undefined,
  );
  assert.equal(
    await fetchDesktopUpdatePolicy(async () => new Response("nope", { status: 404 })),
    undefined,
  );
  assert.equal(
    await fetchDesktopUpdatePolicy(async () => new Response("not json", { status: 200 })),
    undefined,
  );
  assert.equal(
    await fetchDesktopUpdatePolicy(async () => new Response("x".repeat(20_000), { status: 200 })),
    undefined,
  );
});
