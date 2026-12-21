import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { mainStorage } from "../storage/StorageService";
import {
  getTrackerConnection,
  subscribeTrackerAccounts,
  supportsTrackerAccounts,
} from "../tracking/trackerAccounts";
import useExternalListStore from "../zustand/externalListStore";
import {
  fetchConnectedList,
  fetchImportedList,
  fetchLazyExternalTab,
} from "./externalListApi";
import {
  readCachedExternalList,
  readCachedExternalTab,
  writeCachedExternalList,
  writeCachedExternalTab,
  type CacheScope,
} from "./externalListCache";
import {
  librarySourceKey,
  type ExternalListItem,
  type LibrarySourceSelection,
} from "./externalListTypes";
import { matchesLibraryQuery, splitLibrarySearchQuery } from "./search";

export type ExternalLibrarySort = "recent" | "title-asc" | "title-desc" | "rating-desc";

const TAB_STORAGE_PREFIX = "library-external-tab:";

const titleCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

function readSavedTab(sourceKey: string): string | undefined {
  return mainStorage.getString(`${TAB_STORAGE_PREFIX}${sourceKey}`) || undefined;
}

export function useExternalListView({
  activeSource,
  searchQuery,
  sort,
}: {
  activeSource: Exclude<LibrarySourceSelection, { type: "local" }>;
  searchQuery: string;
  sort: ExternalLibrarySort;
}) {
  const importedLists = useExternalListStore((state) => state.importedLists);
  const [accountRev, setAccountRev] = useState(0);

  useEffect(() => subscribeTrackerAccounts(() => setAccountRev((value) => value + 1)), []);

  const sourceKey = librarySourceKey(activeSource);
  const connectedService = activeSource.type === "connected" ? activeSource.service : undefined;

  const connectionQuery = useQuery({
    queryKey: ["external-list-account", connectedService ?? "", accountRev],
    queryFn: async () => (await getTrackerConnection(connectedService!)) ?? null,
    networkMode: "always",
    enabled: Boolean(connectedService) && supportsTrackerAccounts(),
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const connectedAccount = activeSource.type === "connected" ? connectionQuery.data : undefined;
  const importedConfig = useMemo(() => {
    if (activeSource.type !== "imported") return undefined;
    return importedLists.find((item) => item.id === activeSource.id);
  }, [activeSource, importedLists]);

  const cacheScope = useMemo<CacheScope>(
    () => ({
      source: activeSource,
      account: connectedAccount?.name,
    }),
    [activeSource, connectedAccount?.name],
  );

  const queryEnabled =
    activeSource.type === "connected"
      ? Boolean(connectedAccount)
      : Boolean(importedConfig);

  const queryKey = useMemo(
    () =>
      activeSource.type === "connected"
        ? (["external-list", sourceKey, connectedAccount?.name ?? "", connectedAccount?.revision ?? 0] as const)
        : (["external-list", sourceKey] as const),
    [activeSource.type, sourceKey, connectedAccount?.name, connectedAccount?.revision],
  );

  const cachedList = useMemo(
    () => (queryEnabled ? readCachedExternalList(cacheScope) : undefined),
    [queryEnabled, cacheScope],
  );

  const listQuery = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const data =
        activeSource.type === "connected"
          ? await fetchConnectedList(activeSource.service, signal)
          : await fetchImportedList(importedConfig!, signal);
      signal.throwIfAborted();
      writeCachedExternalList(cacheScope, data);
      return data;
    },
    enabled: queryEnabled,
    initialData: cachedList?.data,
    initialDataUpdatedAt: cachedList?.updatedAt,
    staleTime: 5 * 60 * 1000,
    retry: false,
  });

  const [savedTabState, setSavedTabState] = useState<{ sourceKey: string; tabId?: string }>(() => ({
    sourceKey,
    tabId: readSavedTab(sourceKey),
  }));

  useEffect(() => {
    setSavedTabState({
      sourceKey,
      tabId: readSavedTab(sourceKey),
    });
  }, [sourceKey]);

  const selectTab = useCallback(
    (tabId: string) => {
      mainStorage.setString(`${TAB_STORAGE_PREFIX}${sourceKey}`, tabId);
      setSavedTabState({ sourceKey, tabId });
    },
    [sourceKey],
  );

  const tabs = listQuery.data?.tabs ?? [];
  const requestedTabId = savedTabState.sourceKey === sourceKey ? savedTabState.tabId : undefined;
  const activeTab = useMemo(() => {
    if (tabs.length === 0) return undefined;
    return (
      tabs.find((tab) => tab.id === requestedTabId) ??
      tabs.find((tab) => tab.id === listQuery.data?.defaultTabId) ??
      tabs[0]
    );
  }, [tabs, requestedTabId, listQuery.data?.defaultTabId]);

  const needsLazyLoad = Boolean(activeTab?.lazyLoader && activeTab.items === undefined);
  const cachedTab = useMemo(
    () =>
      queryEnabled && needsLazyLoad && activeTab
        ? readCachedExternalTab(cacheScope, activeTab.id)
        : undefined,
    [queryEnabled, needsLazyLoad, cacheScope, activeTab],
  );

  const lazyTabQuery = useQuery({
    queryKey: ["external-list-tab", ...queryKey.slice(1), activeTab?.id ?? ""],
    queryFn: async ({ signal }) => {
      const items = await fetchLazyExternalTab(activeTab!.lazyLoader!, signal);
      signal.throwIfAborted();
      writeCachedExternalTab(cacheScope, activeTab!.id, items);
      return items;
    },
    enabled: queryEnabled && needsLazyLoad,
    initialData: cachedTab?.data,
    initialDataUpdatedAt: cachedTab?.updatedAt,
    staleTime: 5 * 60 * 1000,
    retry: false,
  });

  const rawItems = useMemo<ExternalListItem[]>(() => {
    if (activeTab?.items) return activeTab.items;
    if (needsLazyLoad && lazyTabQuery.data) return lazyTabQuery.data;
    return [];
  }, [activeTab, needsLazyLoad, lazyTabQuery.data]);

  const searchTokens = useMemo(() => splitLibrarySearchQuery(searchQuery), [searchQuery]);

  const visibleItems = useMemo(() => {
    const matched =
      searchTokens.length > 0
        ? rawItems.filter(
            (item) =>
              matchesLibraryQuery(item.title, searchTokens) ||
              (Boolean(item.altTitle) && matchesLibraryQuery(item.altTitle!, searchTokens)),
          )
        : rawItems;

    if (sort === "recent") return matched;
    if (sort === "rating-desc") {
      return [...matched].sort((a, b) => {
        const diff = (b.userScore ?? b.rating ?? -1) - (a.userScore ?? a.rating ?? -1);
        return diff !== 0 ? diff : titleCollator.compare(a.title, b.title);
      });
    }
    const direction = sort === "title-asc" ? 1 : -1;
    return [...matched].sort((a, b) => direction * titleCollator.compare(a.title, b.title));
  }, [rawItems, searchTokens, sort]);

  const refresh = useCallback(async () => {
    await listQuery.refetch();
    if (needsLazyLoad) {
      await lazyTabQuery.refetch();
    }
  }, [listQuery, needsLazyLoad, lazyTabQuery]);

  const cachedUpdatedAt = needsLazyLoad
    ? cachedTab?.updatedAt ?? cachedList?.updatedAt
    : cachedList?.updatedAt;

  return {
    tabs,
    activeTab,
    selectTab,
    visibleItems,
    totalCount: rawItems.length,
    isLoading:
      (Boolean(connectedService) && connectionQuery.isLoading) ||
      listQuery.isLoading ||
      (needsLazyLoad && lazyTabQuery.isLoading),
    isRefreshing: listQuery.isRefetching || (needsLazyLoad && lazyTabQuery.isRefetching),
    error:
      (connectionQuery.error as Error | null) ||
      (listQuery.error as Error | null) ||
      (needsLazyLoad ? (lazyTabQuery.error as Error | null) : null),
    cachedUpdatedAt,
    refresh,
    searchTokens,
  };
}
