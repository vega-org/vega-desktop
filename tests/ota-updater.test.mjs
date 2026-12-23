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
  if (relative.endsWith("/otaUpdater.ts")) {
    js = js.replaceAll("import.meta.env", "globalThis.__vegaOtaTest.env");
  }
  return moduleUrl(js);
}

const storeMap = new Map();
globalThis.localStorage = {
  get length() {
    return storeMap.size;
  },
  key: (index) => Array.from(storeMap.keys())[index] ?? null,
  getItem: (key) => (storeMap.has(key) ? storeMap.get(key) : null),
  setItem: (key, value) => storeMap.set(key, String(value)),
  removeItem: (key) => storeMap.delete(key),
  clear: () => storeMap.clear(),
};

const events = [];
globalThis.window = {
  __TAURI_INTERNALS__: {},
  dispatchEvent: (event) => {
    events.push(event?.type);
    return true;
  },
};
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

const calls = [];
const toasts = [];
let progressHandler = null;
let mockInvokeHandler = async (cmd, args) => {
  calls.push([cmd, args]);
  return undefined;
};
let mockCheckResult = { available: false };
let mockDownloadFn = async () => "3.0.2-ota.7";
let mockActivateFn = async () => "3.0.2-ota.7";
let mockNotifyReadyFn = async () => undefined;

globalThis.__vegaOtaTest = {
  env: {},
  invoke: (cmd, args) => mockInvokeHandler(cmd, args),
  configure: async (options) => {
    calls.push(["hotswap:configure", options]);
  },
  checkUpdate: async () => {
    calls.push(["hotswap:checkUpdate", undefined]);
    return mockCheckResult;
  },
  downloadUpdate: async () => {
    calls.push(["hotswap:downloadUpdate", undefined]);
    return mockDownloadFn();
  },
  activateUpdate: async () => {
    calls.push(["hotswap:activateUpdate", undefined]);
    return mockActivateFn();
  },
  notifyReady: async () => {
    calls.push(["hotswap:notifyReady", undefined]);
    return mockNotifyReadyFn();
  },
  onDownloadProgress: async (handler) => {
    progressHandler = handler;
    return () => {
      progressHandler = null;
    };
  },
  pushToast: (t) => toasts.push(t),
};

const zustandUrl = import.meta.resolve("zustand");
const storageUrl = await compileModule("../src/platform/storage.ts");
const storageFacadeUrl = moduleUrl(`export * from ${JSON.stringify(storageUrl)};`);
const hostMockUrl = moduleUrl(`export const isTauriRuntime = () => true;`);
const deviceLayoutMockUrl = moduleUrl(`export const isTelevisionDevice = () => false;`);
const tauriCoreMockUrl = moduleUrl(
  `export const invoke = (...args) => globalThis.__vegaOtaTest.invoke(...args);`,
);
const hotswapMockUrl = moduleUrl(`
  export const configure = (...args) => globalThis.__vegaOtaTest.configure(...args);
  export const checkUpdate = (...args) => globalThis.__vegaOtaTest.checkUpdate(...args);
  export const downloadUpdate = (...args) => globalThis.__vegaOtaTest.downloadUpdate(...args);
  export const activateUpdate = (...args) => globalThis.__vegaOtaTest.activateUpdate(...args);
  export const notifyReady = (...args) => globalThis.__vegaOtaTest.notifyReady(...args);
  export const onDownloadProgress = (...args) => globalThis.__vegaOtaTest.onDownloadProgress(...args);
`);
const toastMockUrl = moduleUrl(
  `export const toast = (input) => globalThis.__vegaOtaTest.pushToast(input);`,
);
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
const storageIndexMockUrl = moduleUrl(`
  export { mainStorage, cacheStorage } from ${JSON.stringify(storageUrl)};
  export { settingsStorage } from ${JSON.stringify(settingsStorageUrl)};
`);
const appUpdateStoreUrl = await compileModule(
  "../src/lib/zustand/appUpdateStore.ts",
  { zustand: zustandUrl },
);
const otaUpdaterUrl = await compileModule("../src/lib/updater/otaUpdater.ts", {
  "@tauri-apps/api/core": tauriCoreMockUrl,
  "tauri-plugin-hotswap-api": hotswapMockUrl,
  "../../platform/host": hostMockUrl,
  "../storage": storageIndexMockUrl,
  "../zustand/appUpdateStore": appUpdateStoreUrl,
  "../zustand/toastStore": toastMockUrl,
});

const { settingsStorage } = await import(settingsStorageUrl);
const { useAppUpdateStore } = await import(appUpdateStoreUrl);
const {
  applyAndRestartDesktopOta,
  checkDesktopOtaUpdates,
  confirmDesktopOtaBoot,
  downloadDesktopOtaUpdate,
  formatDesktopOtaProvenanceMarkdown,
  resetDesktopOtaForTest,
  resetDesktopOtaToEmbedded,
  skipDesktopOtaUpdate,
} = await import(otaUpdaterUrl);

const sampleManifest = {
  schema: 1,
  id: "ota-id-123",
  version: "3.0.2-ota.7",
  sequence: 7,
  runtimeVersion: "desktop-native-1",
  minBinaryVersion: "3.0.2",
  appVersion: "3.0.2",
  channel: "beta",
  createdAt: "2026-12-23T06:00:00Z",
  bundleUrl:
    "https://github.com/vega-org/vega-ota/releases/download/ota-desktop-beta-desktop-native-1-abcdef1-7/vega-desktop-ota-abcdef1.tar.gz",
  bundleSignature: "untrusted comment: sig\nAAAA",
  bundleSha256: "a".repeat(64),
  bundleSize: 1000,
  commitSha: "abcdef1234567890abcdef1234567890abcdef12",
  shortSha: "abcdef1",
  commitUrl:
    "https://github.com/vega-org/vega-desktop/commit/abcdef1234567890abcdef1234567890abcdef12",
  runId: "42",
  runUrl: "https://github.com/vega-org/vega-desktop/actions/runs/42",
  releaseTag: "ota-desktop-beta-desktop-native-1-abcdef1-7",
  releaseUrl:
    "https://github.com/vega-org/vega-ota/releases/tag/ota-desktop-beta-desktop-native-1-abcdef1-7",
  releaseNotes: "- Fixed player layout",
};

beforeEach(() => {
  storeMap.clear();
  calls.length = 0;
  toasts.length = 0;
  events.length = 0;
  progressHandler = null;
  globalThis.__vegaOtaTest.env = {};
  mockCheckResult = { available: false };
  mockDownloadFn = async () => "3.0.2-ota.7";
  mockActivateFn = async () => "3.0.2-ota.7";
  mockNotifyReadyFn = async () => undefined;
  mockInvokeHandler = async (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "ota_get_status") {
      return {
        enabled: true,
        disabledReason: null,
        runtimeVersion: "desktop-native-1",
        appVersion: "3.0.2",
        buildCommitSha: "1111111222222233333333444444445555555566",
        active: null,
        activeSequence: 0,
        staged: null,
      };
    }
    if (cmd === "ota_get_pending_manifest") {
      return { manifest: sampleManifest, effectiveSequence: 7 };
    }
    return undefined;
  };
  resetDesktopOtaForTest();
});

test("formatDesktopOtaProvenanceMarkdown matches mobile provenance details", () => {
  const shortText = formatDesktopOtaProvenanceMarkdown(
    sampleManifest,
    "1111111222222233333333444444445555555566",
  );
  assert.match(shortText, /Fixed player layout/);
  assert.match(shortText, /\[abcdef1\]\(https:\/\/github\.com\/vega-org\/vega-desktop\/commit\//);
  assert.doesNotMatch(shortText, /\[`abcdef1`\]/);
  assert.match(shortText, /Compare changes/);
  assert.match(shortText, /GitHub Actions run/);
  assert.match(shortText, /ota-desktop-beta-desktop-native-1-abcdef1-7/);
  assert.match(shortText, /aaaaaaaaaaaaaaaa\.\.\./);
  assert.match(shortText, /Verified against embedded Vega public key/);

  const fullText = formatDesktopOtaProvenanceMarkdown(sampleManifest, undefined, {
    fullHash: true,
  });
  assert.ok(fullText.includes("a".repeat(64)));
});

test("checkDesktopOtaUpdates syncs channel, respects disabled/skipped states, and surfaces provenance", async () => {
  settingsStorage.setUpdateChannel("beta");
  mockCheckResult = { available: true };

  const found = await checkDesktopOtaUpdates(false);
  assert.equal(found, true);
  assert.deepEqual(
    calls.find(([name]) => name === "hotswap:configure"),
    ["hotswap:configure", { channel: "beta" }],
  );
  const state = useAppUpdateStore.getState();
  assert.equal(state.kind, "ota");
  assert.equal(state.stage, "available");
  assert.equal(state.targetVersion, "OTA abcdef1");
  assert.equal(state.releaseNotes, "- Fixed player layout");
  assert.doesNotMatch(state.releaseNotes, /Source & Verification/);

  skipDesktopOtaUpdate();
  assert.equal(settingsStorage.getSkippedOtaId(), "ota-id-123");
  assert.equal(useAppUpdateStore.getState().stage, "idle");

  const skipped = await checkDesktopOtaUpdates(false);
  assert.equal(skipped, false);

  const manual = await checkDesktopOtaUpdates(true);
  assert.equal(manual, true);

  resetDesktopOtaForTest();
  mockInvokeHandler = async (cmd) => {
    calls.push([cmd, undefined]);
    return {
      enabled: false,
      disabledReason: "OTA updates are only active in release builds.",
      runtimeVersion: "desktop-native-1",
      appVersion: "3.0.2",
      buildCommitSha: null,
      active: null,
      activeSequence: 0,
      staged: null,
    };
  };
  const disabledResult = await checkDesktopOtaUpdates(true);
  assert.equal(disabledResult, false);
  assert.equal(toasts[0].title, "OTA Updates");
});

test("downloadDesktopOtaUpdate stages without live swap and applies on Restart Now", async () => {
  mockCheckResult = { available: true };
  mockDownloadFn = async () => {
    progressHandler?.({ downloaded: 400, total: 1000 });
    assert.equal(useAppUpdateStore.getState().progress.percent, 40);
    progressHandler?.({ downloaded: 1000, total: 1000 });
    return "3.0.2-ota.7";
  };

  await checkDesktopOtaUpdates(true);
  calls.length = 0;

  await downloadDesktopOtaUpdate();
  assert.equal(useAppUpdateStore.getState().stage, "installed");
  assert.equal(events.includes("vega-ota-status-change"), true);
  assert.deepEqual(
    calls.map(([name]) => name),
    ["hotswap:downloadUpdate", "ota_record_staged"],
  );
  assert.equal(calls[1][1], undefined);

  await applyAndRestartDesktopOta();
  assert.deepEqual(
    calls.slice(2).map(([name]) => name),
    ["restart_app"],
  );
});

test("confirmDesktopOtaBoot and resetDesktopOtaToEmbedded invoke plugin and backend commands", async () => {
  await confirmDesktopOtaBoot();
  assert.deepEqual(
    calls.map(([name]) => name),
    ["hotswap:notifyReady", "ota_confirm_boot"],
  );

  calls.length = 0;
  await resetDesktopOtaToEmbedded();
  assert.deepEqual(
    calls.map(([name]) => name),
    ["ota_reset_to_embedded", "restart_app"],
  );

  calls.length = 0;
  toasts.length = 0;
  mockInvokeHandler = async (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "restart_app") {
      throw new Error("relaunch failed");
    }
    return undefined;
  };
  await resetDesktopOtaToEmbedded();
  assert.deepEqual(
    calls.map(([name]) => name),
    ["ota_reset_to_embedded", "restart_app"],
  );
  assert.equal(toasts[0]?.title, "Restart Required");
  assert.equal(toasts[0]?.type, "info");
  assert.match(toasts[0]?.message || "", /may not load properly until you restart/i);
});

test("confirmDesktopOtaBoot skips ota_confirm_boot when notifyReady fails", async () => {
  mockNotifyReadyFn = async () => {
    throw new Error("hotswap confirmation failed");
  };
  await confirmDesktopOtaBoot();
  assert.deepEqual(
    calls.map(([name]) => name),
    ["hotswap:notifyReady"],
  );
});

test("manual check waits for in-flight auto-check and then runs manually", async () => {
  settingsStorage.setSkippedOtaId("ota-id-123");
  let releaseAutoCheck;
  let checkCount = 0;
  mockCheckResult = { available: true };
  globalThis.__vegaOtaTest.checkUpdate = async () => {
    checkCount++;
    calls.push(["hotswap:checkUpdate", checkCount]);
    if (checkCount === 1) {
      await new Promise((resolve) => {
        releaseAutoCheck = resolve;
      });
    }
    return mockCheckResult;
  };

  try {
    const autoPromise = checkDesktopOtaUpdates(false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const manualPromise = checkDesktopOtaUpdates(true);

    releaseAutoCheck();
    const [autoResult, manualResult] = await Promise.all([
      autoPromise,
      manualPromise,
    ]);

    assert.equal(autoResult, false);
    assert.equal(manualResult, true);
    assert.deepEqual(
      calls.filter(([name]) => name === "ota_set_manual_check"),
      [
        ["ota_set_manual_check", { manual: false }],
        ["ota_set_manual_check", { manual: true }],
      ],
    );
    assert.equal(useAppUpdateStore.getState().stage, "available");
    assert.equal(useAppUpdateStore.getState().targetVersion, "OTA abcdef1");
  } finally {
    globalThis.__vegaOtaTest.checkUpdate = async () => {
      calls.push(["hotswap:checkUpdate", undefined]);
      return mockCheckResult;
    };
  }
});

test("appUpdateStore reference-counts overlapping setChecking calls", () => {
  const store = useAppUpdateStore.getState();
  assert.equal(store.isChecking, false);
  store.setChecking(true);
  store.setChecking(true);
  assert.equal(useAppUpdateStore.getState().isChecking, true);
  store.setChecking(false);
  assert.equal(useAppUpdateStore.getState().isChecking, true);
  store.reset();
  assert.equal(useAppUpdateStore.getState().isChecking, true);
  store.setChecking(false);
  assert.equal(useAppUpdateStore.getState().isChecking, false);
  store.setChecking(false);
  assert.equal(useAppUpdateStore.getState().isChecking, false);
});
