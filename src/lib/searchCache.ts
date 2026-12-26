export const SEARCH_STALE_TIME = 15 * 60 * 1000;
export const SEARCH_GC_TIME = 30 * 60 * 1000;

export interface SearchViewState {
  scrollTop: number;
}

const MAX_SEARCH_VIEW_STATES = 50;
const MAX_ROW_SCROLL_STATES = 120;

const searchViewStateCache = new Map<string, SearchViewState>();
const rowScrollLeftCache = new Map<string, number>();

/** Normalize search input for cache keys and route queries. */
export function normalizeSearchQuery(query: string): string {
  return query.trim();
}

/** Build the TanStack Query key for a single provider search. */
export function getSearchQueryKey(
  query: string,
  providerValue: string,
): readonly ["search", string, string] {
  return ["search", normalizeSearchQuery(query), providerValue] as const;
}

/** Build the TanStack Query key prefix for all search queries or one normalized query. */
export function getSearchQueryPrefix(
  query?: string,
): readonly ["search"] | readonly ["search", string] {
  return query !== undefined
    ? (["search", normalizeSearchQuery(query)] as const)
    : (["search"] as const);
}

/** Build the `/content/:url` route URL for a post card. */
export function buildPostContentUrl(
  post: { title?: string; link: string; image?: string; providerValue?: string },
  fallbackProvider?: string,
): string {

  let url = `/content/${encodeURIComponent(post.link)}`;
  const params = new URLSearchParams();
  if (post.link.startsWith("vega-sync://") && post.title) params.set("title", post.title);
  const finalProvider = post.providerValue || fallbackProvider;
  if (finalProvider) params.append("provider", finalProvider);
  if (post.image) params.append("poster", post.image);
  const queryString = params.toString();
  if (queryString) {
    url += `?${queryString}`;
  }
  return url;
}

function setLruEntry<T>(
  map: Map<string, T>,
  key: string,
  value: T,
  maxSize: number,
): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
    }
  }
}

/** Store the last vertical scroll state for a search query (bounded LRU). */
export function saveSearchViewState(query: string, state: SearchViewState): void {
  const key = normalizeSearchQuery(query);
  if (!key) return;
  setLruEntry(searchViewStateCache, key, state, MAX_SEARCH_VIEW_STATES);
}

/** Read the saved vertical scroll state for a search query. */
export function getSearchViewState(query: string): SearchViewState | undefined {
  const key = normalizeSearchQuery(query);
  if (!key) return undefined;
  return searchViewStateCache.get(key);
}

/** Clear vertical scroll state for one search query, or all queries when omitted. */
export function clearSearchViewState(query?: string): void {
  if (query === undefined) {
    searchViewStateCache.clear();
    return;
  }
  const key = normalizeSearchQuery(query);
  if (key) {
    searchViewStateCache.delete(key);
  }
}

/** Store horizontal scrollLeft offset for a slider row (bounded LRU). */
export function saveRowScrollLeft(key: string, scrollLeft: number): void {
  if (!key) return;
  setLruEntry(rowScrollLeftCache, key, scrollLeft, MAX_ROW_SCROLL_STATES);
}

/** Read the saved horizontal scrollLeft offset for a slider row. */
export function getRowScrollLeft(key: string): number | undefined {
  if (!key) return undefined;
  return rowScrollLeftCache.get(key);
}

/** Clear horizontal row scroll offsets matching an optional prefix, or all offsets. */
export function clearRowScrollLeft(prefix?: string): void {
  if (prefix === undefined) {
    rowScrollLeftCache.clear();
    return;
  }
  for (const key of Array.from(rowScrollLeftCache.keys())) {
    if (key.startsWith(prefix)) {
      rowScrollLeftCache.delete(key);
    }
  }
}
