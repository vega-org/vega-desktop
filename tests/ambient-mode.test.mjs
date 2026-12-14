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

const dispatchedEvents = [];
if (typeof globalThis.Event === "undefined") {
  globalThis.Event = class Event {
    constructor(type) {
      this.type = type;
    }
  };
}
globalThis.window = {
  dispatchEvent: (event) => {
    dispatchedEvents.push(event.type);
    return true;
  },
};
Object.defineProperty(globalThis, "navigator", {
  value: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
  configurable: true,
});

const storageUrl = await compileModule("../src/platform/storage.ts");
const storageFacadeUrl = moduleUrl(`export * from ${JSON.stringify(storageUrl)};`);
const hostMockUrl = moduleUrl(`export const isTauriRuntime = () => true;`);
const deviceLayoutMockUrl = moduleUrl(`export const isTelevisionDevice = () => false;`);
const tauriCoreMockUrl = moduleUrl(`export const invoke = async () => {};`);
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
const ambientUrl = await compileModule("../src/lib/player/ambient.ts");

const { settingsStorage } = await import(settingsStorageUrl);
const {
  getAmbientBars,
  hasAmbientBars,
  extractAmbientColorsFromPixels,
  blendAmbientHistory,
  getAmbientSampleInterval,
  parseAmbientPaletteRgb,
  applyAmbientNoiseGate,
  stepAmbientRgb,
  buildMpvAmbientShaderOptions,
} = await import(ambientUrl);

beforeEach(() => {
  store.clear();
  dispatchedEvents.length = 0;
});

test("SettingsStorage ambient defaults, setters, clamping, and events match mobile parity", () => {
  assert.equal(settingsStorage.isAmbientVideoEnabled(), false);
  assert.equal(settingsStorage.getAmbientIntensity(), 0.35);
  assert.equal(settingsStorage.getAmbientSpread(), 1);
  assert.equal(settingsStorage.getAmbientResponseMs(), 220);

  settingsStorage.setAmbientVideoEnabled(true);
  assert.equal(settingsStorage.isAmbientVideoEnabled(), true);

  settingsStorage.setAmbientIntensity(1.8);
  assert.equal(settingsStorage.getAmbientIntensity(), 1);
  settingsStorage.setAmbientIntensity(-0.5);
  assert.equal(settingsStorage.getAmbientIntensity(), 0);
  settingsStorage.setAmbientIntensity(0.6);
  assert.equal(settingsStorage.getAmbientIntensity(), 0.6);

  settingsStorage.setAmbientSpread(4.5);
  assert.equal(settingsStorage.getAmbientSpread(), 3);
  settingsStorage.setAmbientSpread(0.01);
  assert.equal(settingsStorage.getAmbientSpread(), 0.1);
  settingsStorage.setAmbientSpread(1.5);
  assert.equal(settingsStorage.getAmbientSpread(), 1.5);

  settingsStorage.setAmbientResponseMs(5);
  assert.equal(settingsStorage.getAmbientResponseMs(), 16);
  settingsStorage.setAmbientResponseMs(5000);
  assert.equal(settingsStorage.getAmbientResponseMs(), 1000);
  settingsStorage.setAmbientResponseMs(180.4);
  assert.equal(settingsStorage.getAmbientResponseMs(), 180);

  assert.equal(
    dispatchedEvents.filter((name) => name === "vega-ambient-settings-change").length,
    10,
  );
});

test("getAmbientBars computes letterbox, pillarbox, cropped, and zoomed bars", () => {
  const letterbox = getAmbientBars(1920, 1080, 1920, 800, false, 100);
  assert.deepEqual(letterbox, { top: 140, bottom: 140, left: 0, right: 0 });
  assert.equal(hasAmbientBars(letterbox), true);

  const pillarbox = getAmbientBars(1920, 1080, 1440, 1080, false, 100);
  assert.deepEqual(pillarbox, { top: 0, bottom: 0, left: 240, right: 240 });
  assert.equal(hasAmbientBars(pillarbox), true);

  const cropped = getAmbientBars(1920, 1080, 1920, 800, true, 100);
  assert.deepEqual(cropped, { top: 0, bottom: 0, left: 0, right: 0 });
  assert.equal(hasAmbientBars(cropped), false);

  const zoomedOut = getAmbientBars(1920, 1080, 1920, 1080, false, 80);
  assert.deepEqual(zoomedOut, { top: 108, bottom: 108, left: 192, right: 192 });
});

test("extractAmbientColorsFromPixels, blendAmbientHistory, and RGB smoothing helpers", () => {
  const width = 4;
  const height = 2;
  const pixels = new Uint8ClampedArray(width * height * 4);
  const setPixel = (x, y, r, g, b) => {
    const i = (y * width + x) * 4;
    pixels[i] = r;
    pixels[i + 1] = g;
    pixels[i + 2] = b;
    pixels[i + 3] = 255;
  };
  for (let x = 0; x < 2; x++) {
    setPixel(x, 0, 255, 0, 0);
    setPixel(x, 1, 0, 0, 255);
  }
  for (let x = 2; x < 4; x++) {
    setPixel(x, 0, 0, 255, 0);
    setPixel(x, 1, 255, 255, 0);
  }

  const palette = extractAmbientColorsFromPixels(pixels, width, height);
  assert.deepEqual(palette, ["#ff0000", "#00ff00", "#0000ff", "#ffff00"]);

  const blended = blendAmbientHistory(["#000000", "#000000", "#000000", "#000000"], ["#646464", "#646464", "#646464", "#646464"]);
  assert.equal(blended[0], "#505050");

  assert.equal(getAmbientSampleInterval(220), 250);
  assert.equal(getAmbientSampleInterval(16), 33);

  const target = parseAmbientPaletteRgb(["#646464", "#000000", "#000000", "#000000"]);
  applyAmbientNoiseGate(target, parseAmbientPaletteRgb(["#666464", "#140000", "#000000", "#000000"]));
  assert.equal(target[0], 100);
  assert.equal(target[3], 20);

  const current = new Float32Array(12);
  const moving = stepAmbientRgb(current, target, 16, 220);
  assert.equal(moving, true);
  assert.ok(current[0] > 0 && current[0] < 100);
});

test("buildMpvAmbientShaderOptions and bundled ambient.glsl + tauri.windows.conf.json are valid", async () => {
  assert.equal(
    buildMpvAmbientShaderOptions({
      intensity: 0.45,
      spread: 1.25,
      videoAspect: 16 / 9,
      zoom: 1,
    }),
    "ambient/intensity=0.4500,ambient/spread=1.2500,ambient/video_aspect=1.7778,ambient/zoom=1.0000",
  );

  const shaderSource = await readFile(
    new URL("../src-tauri/resources/shaders/ambient.glsl", import.meta.url),
    "utf8",
  );
  for (const directive of [
    "//!PARAM intensity",
    "//!PARAM spread",
    "//!PARAM video_aspect",
    "//!PARAM zoom",
    "//!HOOK OUTPUT",
    "//!SAVE HOOKED",
  ]) {
    assert.equal(
      shaderSource.includes(directive),
      true,
      `ambient.glsl missing directive: ${directive}`,
    );
  }

  const winConf = JSON.parse(
    await readFile(
      new URL("../src-tauri/tauri.windows.conf.json", import.meta.url),
      "utf8",
    ),
  );
  assert.equal(winConf.bundle.resources.includes("resources/shaders/*"), true);
});
