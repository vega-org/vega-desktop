import { useCallback, useEffect, useMemo, useState } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { providerManager } from "../services/ProviderManager";
import { Post } from "../providers/types";
import { settingsStorage } from "../storage";
import useContentStore from "../zustand/contentStore";
import { hasProviderCapability } from "../providers/providerSources";
import {
  SEARCH_GC_TIME,
  SEARCH_STALE_TIME,
  clearRowScrollLeft,
  clearSearchViewState,
  getSearchQueryKey,
  getSearchQueryPrefix,
  normalizeSearchQuery,
} from "../searchCache";

export interface SearchPageData {
  title: string;
  Posts: Post[];
  filter: string;
  providerValue: string;
  value: string;
  name: string;
}

export interface SearchLoadingState {
  name: string;
  value: string;
  isLoading: boolean;
  error: string | undefined;
}

export const useGlobalSearch = (query: string) => {
  const { installedProviders } = useContentStore();
  const queryClient = useQueryClient();
  const [hideAdult, setHideAdult] = useState(() =>
    settingsStorage.hideAdultProviders(),
  );

  useEffect(() => {
    const sync = () => setHideAdult(settingsStorage.hideAdultProviders());
    window.addEventListener("vega-adult-providers-change", sync);
    return () =>
      window.removeEventListener("vega-adult-providers-change", sync);
  }, []);

  const searchableProviders = useMemo(
    () =>
      installedProviders.filter(item =>
        (!hideAdult || item.adult !== true) &&
        hasProviderCapability(item, "search") &&
        hasProviderCapability(item, "stream"),
      ),
    [installedProviders, hideAdult],
  );

  const normalizedQuery = normalizeSearchQuery(query);

  const queries = useMemo(
    () =>
      searchableProviders.map((item) => ({
        queryKey: getSearchQueryKey(normalizedQuery, item.value),
        queryFn: async ({
          signal,
        }: {
          signal: AbortSignal;
        }): Promise<Post[]> => {
          const data = await providerManager.getSearchPosts({
            searchQuery: normalizedQuery,
            page: 1,
            providerValue: item.value,
            signal,
          });
          return data || [];
        },
        enabled: normalizedQuery.length > 0,
        staleTime: SEARCH_STALE_TIME,
        gcTime: SEARCH_GC_TIME,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        retry: false,
      })),
    [searchableProviders, normalizedQuery],
  );

  const queryResults = useQueries({ queries });

  // Release bounded provider worker slots if the user leaves Search before all
  // providers settle, while keeping completed results cached and avoiding
  // canceling React StrictMode's immediate remount.
  useEffect(() => {
    if (!normalizedQuery) return;
    const prefix = getSearchQueryPrefix(normalizedQuery);
    return () => {
      queueMicrotask(() => {
        void queryClient.cancelQueries({
          queryKey: prefix,
          predicate: (q) => q.getObserversCount() === 0,
        });
      });
    };
  }, [normalizedQuery, queryClient]);

  const { searchData, emptyResults, loading, failedCount, isAllLoaded } =
    useMemo(() => {
      if (!normalizedQuery) {
        return {
          searchData: [] as SearchPageData[],
          emptyResults: [] as SearchPageData[],
          loading: [] as SearchLoadingState[],
          failedCount: 0,
          isAllLoaded: true,
        };
      }

      const nextSearchData: SearchPageData[] = [];
      const nextEmptyResults: SearchPageData[] = [];
      const nextLoading: SearchLoadingState[] = [];
      let nextFailedCount = 0;

      searchableProviders.forEach((item, idx) => {
        const res = queryResults[idx];
        const isLoading = Boolean(res && (res.isPending || res.isFetching));
        const error = res?.isError
          ? res.error instanceof Error
            ? res.error.message
            : String(res.error || "Failed to search")
          : undefined;

        if (error) {
          nextFailedCount += 1;
        }

        nextLoading.push({
          name: item.display_name,
          value: item.value,
          isLoading,
          error,
        });

        if (Array.isArray(res?.data)) {
          const entry: SearchPageData = {
            title: item.display_name,
            Posts: res.data,
            filter: normalizedQuery,
            providerValue: item.value,
            value: item.value,
            name: item.display_name,
          };
          if (res.data.length > 0) {
            nextSearchData.push(entry);
          } else if (!isLoading) {
            nextEmptyResults.push(entry);
          }
        }
      });

      const allLoaded = nextLoading.every((item) => !item.isLoading);

      return {
        searchData: nextSearchData,
        emptyResults: nextEmptyResults,
        loading: nextLoading,
        failedCount: nextFailedCount,
        isAllLoaded: allLoaded,
      };
    }, [normalizedQuery, searchableProviders, queryResults]);

  const refresh = useCallback(() => {
    if (!normalizedQuery) return;
    clearSearchViewState(normalizedQuery);
    clearRowScrollLeft(`search:${normalizedQuery}:`);
    void queryClient.invalidateQueries({
      queryKey: getSearchQueryPrefix(normalizedQuery),
      refetchType: "active",
    });
  }, [normalizedQuery, queryClient]);

  const retryFailed = useCallback(() => {
    if (!normalizedQuery) return;
    for (const item of loading) {
      if (item.error) {
        void queryClient.refetchQueries({
          queryKey: getSearchQueryKey(normalizedQuery, item.value),
          type: "active",
        });
      }
    }
  }, [loading, normalizedQuery, queryClient]);

  return {
    searchData,
    emptyResults,
    loading,
    isAllLoaded,
    failedCount,
    refresh,
    retryFailed,
  };
};
