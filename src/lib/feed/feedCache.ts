import { cacheStorage } from "../storage/StorageService";
import type { TrackerId } from "../tracking/trackerAuth";
import {
  feedSourceSignature,
  isPersonalFeedCatalog,
  serializeFeedFilters,
  type FeedCatalog,
  type FeedItem,
  type FeedPageResult,
} from "./feedTypes";

export const FEED_CACHE_PREFIX = "feed-cache:v1:";
export const FEED_CACHE_FRESH_MS = 15 * 60 * 1000;
export const FEED_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CACHED_ITEMS = 100;

export interface CachedFeedEntry {
  updatedAt: number;
  items: FeedItem[];
  hasNextPage: boolean;
  nextPage?: number;
}

export function feedQueryPrefix(catalog: FeedCatalog, accountScope: string) {
  return [
    "feed-catalog",
    isPersonalFeedCatalog(catalog) ? "personal" : "public",
    catalog.service,
    catalog.id,
    accountScope,
    feedSourceSignature(catalog.source),
    serializeFeedFilters(catalog.filters),
  ] as const;
}

export function feedCacheKey(
  catalog: Pick<FeedCatalog, "id" | "service" | "source" | "filters">,
  accountScope: string,
  page = 1,
): string {
  const personalTag = isPersonalFeedCatalog(catalog)
    ? `acct:${catalog.service}:`
    : "pub:";
  const sourceFingerprint = feedSourceSignature(catalog.source);
  const filterFingerprint = serializeFeedFilters(catalog.filters);
  return `${FEED_CACHE_PREFIX}${personalTag}${catalog.id}:${catalog.service}:${sourceFingerprint}:${accountScope}:${filterFingerprint}:p${page}`;
}

export function isFeedCacheFresh(
  entry: CachedFeedEntry | undefined,
  now = Date.now(),
): boolean {
  if (!entry) return false;
  return now - entry.updatedAt < FEED_CACHE_FRESH_MS;
}

export function readFeedCache(key: string, now = Date.now()): CachedFeedEntry | undefined {
  const saved = cacheStorage.getObject<CachedFeedEntry>(key);
  if (
    !saved ||
    typeof saved !== "object" ||
    !Array.isArray(saved.items) ||
    typeof saved.updatedAt !== "number"
  ) {
    return undefined;
  }
  if (now - saved.updatedAt > FEED_CACHE_MAX_AGE_MS) {
    cacheStorage.delete(key);
    return undefined;
  }
  return saved;
}

export function writeFeedCache(
  key: string,
  data: FeedPageResult,
  keepAllItems = false,
): void {
  // Infinite browsing resumes at the next page. A partial first page would
  // silently skip titles, so keep oversized provider pages in memory only.
  if (!keepAllItems && data.items.length > MAX_CACHED_ITEMS) {
    cacheStorage.delete(key);
    return;
  }
  const snapshot: CachedFeedEntry = {
    updatedAt: Date.now(),
    items: data.items,
    hasNextPage: data.hasNextPage,
    nextPage: data.nextPage,
  };
  cacheStorage.setObject(key, snapshot);
}

export function clearFeedCacheForCatalog(catalogId: string): void {
  const needle = `:${catalogId}:`;
  for (const key of cacheStorage.getKeys()) {
    if (key.startsWith(FEED_CACHE_PREFIX) && key.includes(needle)) {
      cacheStorage.delete(key);
    }
  }
}

export function clearPersonalFeedCache(service: TrackerId): void {
  const prefix = `${FEED_CACHE_PREFIX}acct:${service}:`;
  for (const key of cacheStorage.getKeys()) {
    if (key.startsWith(prefix)) {
      cacheStorage.delete(key);
    }
  }
}

export function clearAllFeedCache(): void {
  for (const key of cacheStorage.getKeys()) {
    if (key.startsWith(FEED_CACHE_PREFIX)) {
      cacheStorage.delete(key);
    }
  }
}
