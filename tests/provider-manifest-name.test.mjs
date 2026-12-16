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

const arrays = new Map();
const objects = new Map();
const tokens = new Map();

const storageServiceUrl = moduleUrl(`
  export const mainStorage = {
    getArray: (key) => globalThis.__vegaManifestTestArrays.get(key),
    setArray: (key, value) => globalThis.__vegaManifestTestArrays.set(key, structuredClone(value)),
    getObject: (key) => globalThis.__vegaManifestTestObjects.get(key),
    setObject: (key, value) => globalThis.__vegaManifestTestObjects.set(key, structuredClone(value)),
    delete: (key) => {
      globalThis.__vegaManifestTestArrays.delete(key);
      globalThis.__vegaManifestTestObjects.delete(key);
    },
  };
`);

const sourceTokenStorageUrl = moduleUrl(`
  export const sourceTokenStorage = {
    delete: (author) => globalThis.__vegaManifestTestTokens.delete(author),
  };
`);

const hostMockUrl = moduleUrl(`
  export const isTauriRuntime = () => false;
`);

const providerSourcesUrl = await compileModule(
  "../src/lib/providers/providerSources.ts",
);
const extensionStorageUrl = await compileModule(
  "../src/lib/storage/extensionStorage.ts",
  {
    "./StorageService": storageServiceUrl,
    "./sourceTokenStorage": sourceTokenStorageUrl,
    "../providers/providerSources": providerSourcesUrl,
  },
);
const providerVersionUrl = await compileModule(
  "../src/lib/services/providerVersion.ts",
);
const helpersUrl = await compileModule("../src/lib/utils/helpers.ts", {
  "./logger": moduleUrl("export const logError = () => {};"),
});
const localBundleUrl = await compileModule(
  "../src/lib/services/localProviderBundle.ts",
  {
    "../../platform/host": hostMockUrl,
    "../storage/extensionStorage": extensionStorageUrl,
    "../storage/StorageService": storageServiceUrl,
    "../utils/helpers": helpersUrl,
    "../providers/providerSources": providerSourcesUrl,
    "./providerVersion": providerVersionUrl,
  },
);

globalThis.__vegaManifestTestArrays = arrays;
globalThis.__vegaManifestTestObjects = objects;
globalThis.__vegaManifestTestTokens = tokens;

const {
  getProviderSourceDisplayName,
  parseManifestPayload,
} = await import(providerSourcesUrl);
const { ExtensionKeys, ExtensionStorage } = await import(extensionStorageUrl);
const { parseProviderBundleJson } = await import(localBundleUrl);

const sampleProvider = (value = "vega") => ({
  value,
  display_name: value,
  version: "1.0",
  icon: "",
  type: "global",
  disabled: false,
});

const sampleModules = (value = "vega") => ({
  catalog: `// @vega-provider ${value}\n// @vega-version 1.0\nexports.catalog = [];`,
  posts: `// @vega-provider ${value}\n// @vega-version 1.0\nexports.getPosts = async () => [];`,
  meta: `// @vega-provider ${value}\n// @vega-version 1.0\nexports.getMeta = async () => ({});`,
  stream: `// @vega-provider ${value}\n// @vega-version 1.0\nexports.getStream = async () => [];`,
});

beforeEach(() => {
  arrays.clear();
  objects.clear();
  tokens.clear();
});

test("parseManifestPayload supports legacy arrays, objects, nested source, and array source metadata entries", () => {
  assert.deepEqual(parseManifestPayload([sampleProvider("one")]), {
    items: [sampleProvider("one")],
  });

  assert.deepEqual(
    parseManifestPayload({
      name: "  My Provider Source  ",
      providers: [sampleProvider("two")],
    }),
    {
      name: "My Provider Source",
      items: [sampleProvider("two")],
    },
  );

  assert.deepEqual(
    parseManifestPayload({
      source: { name: "Nested Source Name" },
      providers: [sampleProvider("three")],
    }),
    {
      name: "Nested Source Name",
      items: [sampleProvider("three")],
    },
  );

  assert.deepEqual(
    parseManifestPayload([
      { type: "source", name: "  Array Meta Source  ", disabled: true },
      sampleProvider("four"),
    ]),
    {
      name: "Array Meta Source",
      items: [sampleProvider("four")],
    },
  );

  assert.deepEqual(
    parseManifestPayload([
      { type: "source", name: "   ", disabled: true },
      sampleProvider("five"),
    ]),
    {
      items: [sampleProvider("five")],
    },
  );

  assert.throws(() => parseManifestPayload(null), /Invalid manifest format/);
  assert.throws(
    () => parseManifestPayload({ name: "Missing Providers" }),
    /Invalid manifest format/,
  );
});

test("getProviderSourceDisplayName falls back from name to author to url", () => {
  assert.equal(
    getProviderSourceDisplayName({
      name: "  Named Source  ",
      author: "author-a",
      url: "https://example.com",
    }),
    "Named Source",
  );
  assert.equal(
    getProviderSourceDisplayName({
      name: "   ",
      author: "author-a",
      url: "https://example.com",
    }),
    "author-a",
  );
  assert.equal(
    getProviderSourceDisplayName({
      author: "",
      url: "https://example.com",
    }),
    "https://example.com",
  );
});

test("ExtensionStorage persists, preserves, updates, and clears source names", () => {
  const storage = new ExtensionStorage();
  storage.addProviderSources(
    "repo-a",
    "https://example.com/a",
    undefined,
    "  Source Alpha  ",
  );
  assert.equal(
    arrays.get(ExtensionKeys.PROVIDER_SOURCES)[0].name,
    "Source Alpha",
  );

  // Re-adding without explicit name preserves existing stored name.
  storage.addProviderSources("repo-a", "https://example.com/a-updated");
  assert.equal(
    arrays.get(ExtensionKeys.PROVIDER_SOURCES)[0].name,
    "Source Alpha",
  );

  storage.setProviderSourceName("repo-a", "  Renamed Alpha  ");
  assert.equal(
    arrays.get(ExtensionKeys.PROVIDER_SOURCES)[0].name,
    "Renamed Alpha",
  );

  storage.setProviderSourceName("repo-a", undefined);
  assert.equal(
    "name" in arrays.get(ExtensionKeys.PROVIDER_SOURCES)[0],
    false,
  );
});

test("parseProviderBundleJson extracts source name for object and array bundles", () => {
  const objectBundle = {
    name: "Object Bundle Source",
    providers: [{ ...sampleProvider("alpha"), modules: sampleModules("alpha") }],
  };
  const parsedObj = parseProviderBundleJson(
    JSON.stringify(objectBundle),
    "object-bundle.json",
  );
  assert.equal(parsedObj.source.name, "Object Bundle Source");
  assert.deepEqual(
    parsedObj.providers.map((p) => p.value),
    ["alpha"],
  );

  const arrayBundle = [
    { type: "source", name: "Array Bundle Source", disabled: true },
    { ...sampleProvider("beta"), modules: sampleModules("beta") },
  ];
  const parsedArr = parseProviderBundleJson(
    JSON.stringify(arrayBundle),
    "array-bundle.json",
  );
  assert.equal(parsedArr.source.name, "Array Bundle Source");
  assert.deepEqual(
    parsedArr.providers.map((p) => p.value),
    ["beta"],
  );
});
