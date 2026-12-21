import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(
  new URL("../src/lib/services/ProviderManager.ts", import.meta.url),
  "utf8",
);
const methods = source.slice(
  source.indexOf("  getPosts = async"),
  source.indexOf("  getMetaData = async"),
);
const { outputText } = ts.transpileModule(`
  const providerCode = (record, code) => code && { code, author: record.sourceAuthor };
  const getErrorMessage = (error, fallback) => error.message || fallback;
  export function createManager(extensionManager) {
    return new class {
      ${methods}
    };
  }
`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
});
const { createManager } = await import(
  `data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`
);

test("catalog filters reach the provider and legacy calls keep their original arguments", async () => {
  const manager = createManager({
    getProviderModulesAsync: async () => ({
      sourceAuthor: "test",
      modules: { catalog: "catalog module", posts: "legacy posts module" },
    }),
  });
  const calls = [];
  manager.executeModule = async (...args) => {
    calls.push(args);
    return [];
  };
  const signal = new AbortController().signal;
  const args = { filter: "seasonal", page: 2, providerValue: "example" };
  await manager.getPosts({ ...args, signal });
  const filters = { season: "WINTER", custom: { subtitled: true } };
  await manager.getPosts({ ...args, filters, signal });
  const module = { code: "legacy posts module", author: "test" };
  assert.deepEqual(calls, [
    [module, "example", "getPosts", args, signal],
    [module, "example", "getPosts", { ...args, filters }, signal],
  ]);
});

test("details use the first module that exports them and preserve external IDs", async () => {
  const manager = createManager({
    getProviderModulesAsync: async () => ({
      sourceAuthor: "test",
      modules: { catalog: "catalog module", posts: "posts module" },
    }),
  });
  const details = { title: "Example", ids: { imdb: "tt1234567", anilist: 123 } };
  manager.executeModule = async ({ code }, provider, name, args) => {
    assert.equal(provider, "example");
    assert.equal(name, "getDetails");
    assert.equal(args.id, "title-1");
    if (code === "catalog module") {
      throw new Error("Provider module does not export getDetails");
    }
    return details;
  };
  assert.deepEqual(await manager.getDetails({ providerValue: "example", id: "title-1" }), details);
  manager.executeModule = async () => {
    throw new Error("Provider module does not export getDetails");
  };
  assert.equal(await manager.getDetails({ providerValue: "example", id: "title-1" }), undefined);
});

test("cancelling while modules load prevents provider execution", async () => {
  const controller = new AbortController();
  const manager = createManager({
    getProviderModulesAsync: async () => {
      controller.abort();
      return { modules: { catalog: "catalog module" } };
    },
  });
  manager.executeModule = async () => assert.fail("provider executed after cancellation");
  await assert.rejects(
    manager.getPosts({ filter: "latest", page: 1, providerValue: "example", signal: controller.signal }),
    { name: "AbortError" },
  );
});
