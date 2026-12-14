import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  sourceModule,
  moduleUrl,
  hostUrl,
} from "./helpers/platform-modules.mjs";

const zustandUrl = pathToFileURL(
  fileURLToPath(
    new URL("../node_modules/zustand/esm/index.mjs", import.meta.url),
  ),
).href;

const invokeStubUrl = moduleUrl(`
  export const invokeCalls = [];
  export async function invoke(command, args) {
    invokeCalls.push({ command, args });
    if (command === "set_torrent_config") {
      return args?.enabled ? 46464 : null;
    }
    if (command === "get_torrent_api_port") {
      return 46464;
    }
    return null;
  }
`);

const storageServiceStubUrl = moduleUrl(`
  const values = new Map();
  export const mainStorage = {
    reset() { values.clear(); },
    hasKey: (k) => values.has(k),
    getBool: (k, def = false) => (values.has(k) ? Boolean(values.get(k)) : def),
    setBool: (k, v) => values.set(k, Boolean(v)),
    getString: (k) => values.get(k),
    setString: (k, v) => values.set(k, v),
    getNumber: (k) => values.get(k),
    setNumber: (k, v) => values.set(k, v),
    getObject: (k) => values.get(k),
    setObject: (k, v) => values.set(k, v),
    getArray: (k) => values.get(k),
    setArray: (k, v) => values.set(k, v),
    delete: (k) => values.delete(k),
  };
`);

const deviceLayoutStubUrl = moduleUrl(`
  export function isTelevisionDevice() { return false; }
`);

const controlStyleStubUrl = moduleUrl(`
  export function normalizePlayerControlStyle(v) { return v; }
`);

const episodeFileStubUrl = moduleUrl(`
  export function episodeTargetFromMetadata() { return {}; }
  export function pickVideoFileIndex() { return 0; }
`);

const downloadStoreStubUrl = moduleUrl(`
  export let pollCalls = 0;
  export let scheduleCalls = 0;
  export function resetDownloadStubs() { pollCalls = 0; scheduleCalls = 0; }
  export function startTorrentPolling() { pollCalls += 1; }
  export const useDownloadStore = {
    getState: () => ({
      scheduleDownloads: () => { scheduleCalls += 1; },
    }),
  };
`);

const settingsStorageUrl = await sourceModule("lib/storage/SettingsStorage.ts", {
  "@tauri-apps/api/core": invokeStubUrl,
  "../../platform/host": hostUrl,
  "../../platform/deviceLayout": deviceLayoutStubUrl,
  "./StorageService": storageServiceStubUrl,
  "../player/controlStyle": controlStyleStubUrl,
});

const torrentStreamServiceUrl = await sourceModule(
  "lib/services/torrentStreamService.ts",
  {
    "@tauri-apps/api/core": invokeStubUrl,
    "../../platform/host": hostUrl,
    "../storage/SettingsStorage": settingsStorageUrl,
    "../player/episodeFile": episodeFileStubUrl,
  },
);

const torrentConsentStoreUrl = await sourceModule(
  "lib/zustand/torrentConsentStore.ts",
  {
    zustand: zustandUrl,
    "../../platform/host": hostUrl,
    "../storage/SettingsStorage": settingsStorageUrl,
    "../services/torrentStreamService": torrentStreamServiceUrl,
    "./downloadStore": downloadStoreStubUrl,
  },
);

const { invokeCalls } = await import(invokeStubUrl);
const { mainStorage } = await import(storageServiceStubUrl);
const { settingsStorage } = await import(settingsStorageUrl);
const { isTorrentUrl, isTorrentStream } = await import(torrentStreamServiceUrl);
const {
  ensureTorrentEnabled,
  useTorrentConsentStore,
} = await import(torrentConsentStoreUrl);
const downloadStub = await import(downloadStoreStubUrl);

let dispatchedEvents = [];
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  mainStorage.reset();
  invokeCalls.length = 0;
  downloadStub.resetDownloadStubs();
  dispatchedEvents = [];
  globalThis.window = {
    __TAURI_INTERNALS__: {},
    dispatchEvent: (event) => {
      dispatchedEvents.push(event.type);
      return true;
    },
  };
  useTorrentConsentStore.setState({ requests: [] });
});

test("desktop torrent settings default off, gating non-Tauri runtimes", () => {
  assert.equal(settingsStorage.isTorrentEnabled(), false);
  assert.equal(settingsStorage.isTorrentSeedingEnabled(), true);

  settingsStorage.setTorrentEnabled(true);
  settingsStorage.setTorrentSeedingEnabled(false);

  assert.equal(settingsStorage.isTorrentEnabled(), true);
  assert.equal(settingsStorage.isTorrentSeedingEnabled(), false);
  assert.deepEqual(dispatchedEvents, [
    "vega-torrent-settings-change",
    "vega-torrent-settings-change",
  ]);

  // Even if stored true, non-Tauri runtimes never allow torrenting
  delete globalThis.window.__TAURI_INTERNALS__;
  assert.equal(settingsStorage.isTorrentEnabled(), false);
});

test("isTorrentUrl and isTorrentStream recognize magnets, .torrent URLs, and typed streams", () => {
  assert.equal(isTorrentUrl("magnet:?xt=urn:btih:abcdef123456"), true);
  assert.equal(isTorrentUrl("  https://cdn.example/movie.torrent?dl=1 "), true);
  assert.equal(isTorrentUrl("https://cdn.example/movie.mp4"), false);
  assert.equal(isTorrentUrl(null), false);

  assert.equal(
    isTorrentStream({ type: "torrent", link: "https://cdn.example/stream" }),
    true,
  );
  assert.equal(
    isTorrentStream({ type: "mp4", link: "https://cdn.example/a.torrent" }),
    true,
  );
  assert.equal(
    isTorrentStream({ type: "hls", link: "https://cdn.example/index.m3u8" }),
    false,
  );
});

test("ensureTorrentEnabled checks Tauri runtime, handles confirm/cancel, deduplicates, and aborts cleanly", async () => {
  // Non-Tauri runtime fails fast without prompting
  delete globalThis.window.__TAURI_INTERNALS__;
  assert.equal(await ensureTorrentEnabled("play"), false);
  assert.equal(useTorrentConsentStore.getState().requests.length, 0);

  // Restore Tauri runtime
  globalThis.window.__TAURI_INTERNALS__ = {};

  // Pre-aborted signal returns false without prompting
  const preAborted = new AbortController();
  preAborted.abort();
  assert.equal(
    await ensureTorrentEnabled("play", { signal: preAborted.signal }),
    false,
  );
  assert.equal(useTorrentConsentStore.getState().requests.length, 0);

  // Cancel keeps torrent disabled and skips sync
  const cancelPending = ensureTorrentEnabled("play");
  await flush();
  assert.equal(useTorrentConsentStore.getState().requests.length, 1);
  assert.equal(useTorrentConsentStore.getState().requests[0].action, "play");
  useTorrentConsentStore.getState().requests[0].finish(false);
  assert.equal(await cancelPending, false);
  assert.equal(settingsStorage.isTorrentEnabled(), false);
  assert.equal(invokeCalls.length, 0);

  // Concurrent requests settle together on Enable Torrent
  const p1 = ensureTorrentEnabled("play");
  const p2 = ensureTorrentEnabled("download");
  await flush();
  const pendingReqs = useTorrentConsentStore.getState().requests;
  assert.equal(pendingReqs.length, 2);
  pendingReqs[0].finish(true);

  const [r1, r2] = await Promise.all([p1, p2]);
  await flush();
  assert.equal(r1, true);
  assert.equal(r2, true);
  assert.equal(settingsStorage.isTorrentEnabled(), true);
  assert.equal(useTorrentConsentStore.getState().requests.length, 0);
  assert.equal(invokeCalls[0]?.command, "set_torrent_config");
  assert.deepEqual(invokeCalls[0]?.args, {
    enabled: true,
    disableUpload: false,
  });
  assert.equal(downloadStub.pollCalls, 1);
  assert.equal(downloadStub.scheduleCalls, 1);

  // Already enabled resolves immediately without dialog
  assert.equal(await ensureTorrentEnabled("download"), true);
  assert.equal(useTorrentConsentStore.getState().requests.length, 0);

  // Mid-flight AbortSignal cancels cleanly when disabled
  settingsStorage.setTorrentEnabled(false);
  const midAbort = new AbortController();
  const abortPending = ensureTorrentEnabled("play", {
    signal: midAbort.signal,
  });
  await flush();
  assert.equal(useTorrentConsentStore.getState().requests.length, 1);
  midAbort.abort();
  assert.equal(await abortPending, false);
  assert.equal(useTorrentConsentStore.getState().requests.length, 0);
});

test("Rust backend & WARP UI uphold lazy torrent startup, disable-upload, and accurate WARP messaging", async () => {
  const cargoToml = await readFile(
    new URL("../src-tauri/Cargo.toml", import.meta.url),
    "utf8",
  );
  const torrentRs = await readFile(
    new URL("../src-tauri/src/torrent.rs", import.meta.url),
    "utf8",
  );
  const libRs = await readFile(
    new URL("../src-tauri/src/lib.rs", import.meta.url),
    "utf8",
  );
  const proxySection = await readFile(
    new URL(
      "../src/components/settings/ProxyPreferenceSection.tsx",
      import.meta.url,
    ),
    "utf8",
  );
  const playerSettings = await readFile(
    new URL(
      "../src/components/settings/PlayerSettings.tsx",
      import.meta.url,
    ),
    "utf8",
  );

  assert.match(cargoToml, /librqbit\s*=.*"disable-upload"/);
  assert.match(torrentRs, /pub struct TorrentManager/);
  assert.match(torrentRs, /SessionOptions\s*\{\s*disable_upload/);
  assert.match(torrentRs, /Session::new_with_opts/);
  assert.match(torrentRs, /runtime\.session\.stop\(\)\.await/);
  assert.match(libRs, /async fn set_torrent_config/);
  assert.match(libRs, /torrent::TorrentManager::new/);
  assert.match(libRs, /\.shutdown\(\)\.await/);
  assert.match(proxySection, /Does not cover P2P torrents/);
  assert.match(playerSettings, /Enable P2P Torrents/);
  assert.match(playerSettings, /Allow Torrent Seeding/);
});
