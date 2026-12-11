import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { QueryClient, QueryObserver } from "@tanstack/query-core";

const root = path.resolve(import.meta.dirname, "..");

function loadTsModule(relPath) {
  const fullPath = path.join(root, relPath);
  const source = fs.readFileSync(fullPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const encoded = Buffer.from(transpiled, "utf8").toString("base64");
  return import(`data:text/javascript;base64,${encoded}`);
}

test("searchCache helpers normalize keys, build URLs, and bound scroll LRU caches", async () => {
  const cache = await loadTsModule("src/lib/searchCache.ts");

  assert.equal(cache.normalizeSearchQuery("  inception \n"), "inception");
  assert.deepEqual(cache.getSearchQueryKey("  inception ", "vega"), [
    "search",
    "inception",
    "vega",
  ]);
  assert.deepEqual(cache.getSearchQueryPrefix("  inception "), [
    "search",
    "inception",
  ]);
  assert.deepEqual(cache.getSearchQueryPrefix(), ["search"]);

  assert.equal(
    cache.buildPostContentUrl(
      {
        link: "https://example.com/movie/1?a=b",
        image: "https://img.example/1.jpg",
        providerValue: "hdhub",
      },
      "fallback",
    ),
    "/content/https%3A%2F%2Fexample.com%2Fmovie%2F1%3Fa%3Db?provider=hdhub&poster=https%3A%2F%2Fimg.example%2F1.jpg",
  );
  assert.equal(
    cache.buildPostContentUrl({ link: "/item/42" }, "vega"),
    "/content/%2Fitem%2F42?provider=vega",
  );
  assert.equal(cache.buildPostContentUrl({ link: "/item/42" }), "/content/%2Fitem%2F42");

  // Search view state LRU (cap 50)
  cache.clearSearchViewState();
  cache.saveSearchViewState("   ", { scrollTop: 99 });
  assert.equal(cache.getSearchViewState(""), undefined);

  for (let i = 0; i < 55; i++) {
    cache.saveSearchViewState(`q-${i}`, { scrollTop: i * 10 });
  }
  assert.equal(cache.getSearchViewState("q-0"), undefined);
  assert.equal(cache.getSearchViewState("q-4"), undefined);
  assert.deepEqual(cache.getSearchViewState("q-5"), { scrollTop: 50 });
  assert.deepEqual(cache.getSearchViewState("q-54"), { scrollTop: 540 });

  cache.clearSearchViewState("q-5");
  assert.equal(cache.getSearchViewState("q-5"), undefined);
  cache.clearSearchViewState();
  assert.equal(cache.getSearchViewState("q-54"), undefined);

  // Horizontal row scroll LRU (cap 120) and prefix clearing
  cache.clearRowScrollLeft();
  for (let i = 0; i < 125; i++) {
    cache.saveRowScrollLeft(`search:term:${i}`, i);
  }
  assert.equal(cache.getRowScrollLeft("search:term:0"), undefined);
  assert.equal(cache.getRowScrollLeft("search:term:4"), undefined);
  assert.equal(cache.getRowScrollLeft("search:term:5"), 5);
  cache.saveRowScrollLeft("search:other:1", 200);

  cache.clearRowScrollLeft("search:term:");
  assert.equal(cache.getRowScrollLeft("search:term:100"), undefined);
  assert.equal(cache.getRowScrollLeft("search:other:1"), 200);
  cache.clearRowScrollLeft();
  assert.equal(cache.getRowScrollLeft("search:other:1"), undefined);
});

test("TanStack search cache avoids re-fetching completed providers on Back and cancels only in-flight queries on unmount", async () => {
  const cache = await loadTsModule("src/lib/searchCache.ts");
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });

  try {
    let callsP1 = 0;
    let callsP2 = 0;
    let callsP1v2 = 0;

    const p1Opts = {
      queryKey: [...cache.getSearchQueryKey("matrix", "p1")],
      queryFn: async () => {
        callsP1 += 1;
        return [{ title: "The Matrix", link: "/matrix", image: "" }];
      },
      staleTime: cache.SEARCH_STALE_TIME,
      gcTime: cache.SEARCH_GC_TIME,
      refetchOnMount: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    };

    const p2Opts = {
      queryKey: [...cache.getSearchQueryKey("matrix", "p2")],
      queryFn: ({ signal }) =>
        new Promise((resolve, reject) => {
          callsP2 += 1;
          if (callsP2 === 1) {
            signal.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          } else {
            resolve([{ title: "Matrix Reloaded", link: "/matrix-2", image: "" }]);
          }
        }),
      staleTime: cache.SEARCH_STALE_TIME,
      gcTime: cache.SEARCH_GC_TIME,
      refetchOnMount: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    };

    // Initial search mount: p1 completes quickly, p2 stays in-flight
    const obs1 = new QueryObserver(qc, p1Opts);
    const obs2 = new QueryObserver(qc, p2Opts);
    const unsub1 = obs1.subscribe(() => {});
    const unsub2 = obs2.subscribe(() => {});

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(obs1.getCurrentResult().status, "success");
    assert.equal(obs2.getCurrentResult().status, "pending");
    assert.equal(callsP1, 1);
    assert.equal(callsP2, 1);

    // Navigate to poster (unmount SearchPage): cancel queries with 0 observers
    unsub1();
    unsub2();
    await qc.cancelQueries({
      queryKey: [...cache.getSearchQueryPrefix("matrix")],
      predicate: (q) => q.getObserversCount() === 0,
    });

    assert.equal(
      qc.getQueryState([...cache.getSearchQueryKey("matrix", "p1")])?.status,
      "success",
    );
    assert.equal(
      qc.getQueryState([...cache.getSearchQueryKey("matrix", "p2")])?.fetchStatus,
      "idle",
    );

    // Press Back: remount SearchPage -> p1 must NOT refetch (callsP1 stays 1), p2 resumes cleanly
    const obs1Back = new QueryObserver(qc, p1Opts);
    const obs2Back = new QueryObserver(qc, p2Opts);
    const unsub1Back = obs1Back.subscribe(() => {});
    const unsub2Back = obs2Back.subscribe(() => {});

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(obs1Back.getCurrentResult().status, "success");
    assert.equal(obs1Back.getCurrentResult().data?.length, 1);
    assert.equal(obs2Back.getCurrentResult().status, "success");
    assert.equal(obs2Back.getCurrentResult().data?.length, 1);
    assert.equal(callsP1, 1, "Completed provider should not re-fetch on Back");
    assert.equal(callsP2, 2, "Cancelled in-flight provider should resume on Back");

    // Manual Refresh invalidation triggers fresh fetches
    const obs1Refresh = new QueryObserver(qc, {
      ...p1Opts,
      queryFn: async () => {
        callsP1v2 += 1;
        return [{ title: "The Matrix", link: "/matrix", image: "" }];
      },
    });
    unsub1Back();
    const unsub1Refresh = obs1Refresh.subscribe(() => {});
    await qc.invalidateQueries({
      queryKey: [...cache.getSearchQueryPrefix("matrix")],
      refetchType: "active",
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(callsP1v2, 1, "Refresh invalidation should re-fetch active query");

    unsub1Refresh();
    unsub2Back();
  } finally {
    qc.clear();
  }
});

test("Global search caching, scroll restoration, abort handling, and web new-tab interactions are wired", () => {
  const useGlobalSearch = fs.readFileSync(
    path.join(root, "src/lib/hooks/useGlobalSearch.ts"),
    "utf8",
  );
  const useSearch = fs.readFileSync(
    path.join(root, "src/lib/hooks/useSearch.ts"),
    "utf8",
  );
  const providerManager = fs.readFileSync(
    path.join(root, "src/lib/services/ProviderManager.ts"),
    "utf8",
  );
  const searchPage = fs.readFileSync(
    path.join(root, "src/pages/SearchPage.tsx"),
    "utf8",
  );
  const contentSlider = fs.readFileSync(
    path.join(root, "src/components/home/ContentSlider.tsx"),
    "utf8",
  );
  const postCard = fs.readFileSync(
    path.join(root, "src/components/home/PostCardItem.tsx"),
    "utf8",
  );
  const clearAppCache = fs.readFileSync(
    path.join(root, "src/lib/clearAppCache.ts"),
    "utf8",
  );

  // useGlobalSearch uses TanStack Query useQueries with staleTime + safe cancelQueries
  assert.match(useGlobalSearch, /useQueries\(/);
  assert.match(useGlobalSearch, /staleTime:\s*SEARCH_STALE_TIME/);
  assert.match(useGlobalSearch, /refetchOnMount:\s*false/);
  assert.match(useGlobalSearch, /predicate:\s*\(q\)\s*=>\s*q\.getObserversCount\(\)\s*===\s*0/);
  assert.match(useGlobalSearch, /invalidateQueries/);

  // useSearch forwards abort signal and disables refetchOnMount
  assert.match(useSearch, /getSearchQueryKey/);
  assert.match(useSearch, /signal,/);
  assert.match(useSearch, /refetchOnMount:\s*false/);

  // ProviderManager preserves AbortError without error wrapping
  assert.match(providerManager, /if\s*\(signal\?\.aborted\s*\|\|\s*\(error instanceof Error && error\.name === "AbortError"\)\)/);

  // SearchPage restores vertical scroll, doesn't steal focus when query present, exposes Refresh & Retry
  assert.match(searchPage, /getSearchViewState/);
  assert.match(searchPage, /saveSearchViewState/);
  assert.match(searchPage, /autoFocus=\{!tvMode && !query\}/);
  assert.match(searchPage, /Retry failed/);
  assert.match(searchPage, /scrollKey=\{`search:\$\{normalizedQuery\}:\$\{data\.providerValue\}`\}/);

  // ContentSlider restores horizontal row scroll and passes poster href
  assert.match(contentSlider, /getRowScrollLeft/);
  assert.match(contentSlider, /saveRowScrollLeft/);
  assert.match(contentSlider, /href=\{onPostClick \? undefined : buildPostContentUrl\(post, providerValue\)\}/);

  // PostCardItem keeps root <div role="button"> and opens new tab on web middle-click / Ctrl+click
  assert.doesNotMatch(postCard, /return \(\s*<a\b/);
  assert.match(postCard, /openPostInNewTab/);
  assert.match(postCard, /onAuxClick=/);
  assert.match(postCard, /!isTauriRuntime\(\)/);

  // clearAppCache clears active client and scroll caches
  assert.match(clearAppCache, /client\.clear\(\)/);
  assert.match(clearAppCache, /clearSearchViewState\(\)/);
  assert.match(clearAppCache, /clearRowScrollLeft\(\)/);
});
