import { useQuery } from "@tanstack/react-query";
import { providerManager } from "../services/ProviderManager";
import { Post } from "../providers/types";
import {
  SEARCH_GC_TIME,
  SEARCH_STALE_TIME,
  getSearchQueryKey,
  normalizeSearchQuery,
} from "../searchCache";

export const useSearch = (
  query: string,
  providerValue: string | undefined,
  enabled: boolean = true,
) => {
  const normalizedQuery = normalizeSearchQuery(query);
  return useQuery({
    queryKey: getSearchQueryKey(normalizedQuery, providerValue || ""),
    queryFn: async ({ signal }): Promise<Post[]> => {
      if (!providerValue || !normalizedQuery) return [];
      const results = await providerManager.getSearchPosts({
        searchQuery: normalizedQuery,
        page: 1,
        providerValue,
        signal,
      });
      return results || [];
    },
    enabled: !!providerValue && !!normalizedQuery && enabled,
    staleTime: SEARCH_STALE_TIME,
    gcTime: SEARCH_GC_TIME,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
  });
};
