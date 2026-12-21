import { client } from "../client";
import { cacheStorage } from "../storage";
import { registerTrackerDisconnectHook } from "../tracking/trackerAccounts";
import type { TrackerId } from "../tracking/trackerAuth";
import type {
  ExternalListData,
  ExternalListItem,
  LibrarySourceSelection,
} from "./externalListTypes";

interface CacheEnvelope<T> {
  updatedAt: number;
  data: T;
}

const LIST_PREFIX = "external-list:v1:";
const TAB_PREFIX = "external-list-tab:v1:";

export interface CacheScope {
  source: Exclude<LibrarySourceSelection, { type: "local" }>;
  account?: string;
}

function scopeSegment({ source, account }: CacheScope): string | undefined {
  if (source.type === "imported") return `imported:${source.id}`;
  if (!account) return undefined;
  return `connected:${source.service}:${account}`;
}

function listCacheKey(scope: CacheScope): string | undefined {
  const segment = scopeSegment(scope);
  return segment ? `${LIST_PREFIX}${segment}` : undefined;
}

function tabCacheKey(scope: CacheScope, tabId: string): string | undefined {
  const segment = scopeSegment(scope);
  return segment ? `${TAB_PREFIX}${segment}:${tabId}` : undefined;
}

function readEnvelope<T>(
  key: string | undefined,
  validate: (value: unknown) => value is T,
): CacheEnvelope<T> | undefined {
  if (!key) return undefined;
  const parsed = cacheStorage.getObject<CacheEnvelope<unknown>>(key);
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof parsed.updatedAt !== "number" ||
    !Number.isFinite(parsed.updatedAt) ||
    !validate(parsed.data)
  ) {
    return undefined;
  }
  return { updatedAt: parsed.updatedAt, data: parsed.data };
}

const isListData = (value: unknown): value is ExternalListData =>
  Boolean(
    value &&
      typeof value === "object" &&
      Array.isArray((value as ExternalListData).tabs) &&
      typeof (value as ExternalListData).defaultTabId === "string",
  );

const isItemArray = (value: unknown): value is ExternalListItem[] =>
  Array.isArray(value) &&
  value.every(
    (item) =>
      Boolean(item && typeof item === "object" && typeof item.key === "string" && typeof item.title === "string"),
  );

export function readCachedExternalList(scope: CacheScope): CacheEnvelope<ExternalListData> | undefined {
  return readEnvelope(listCacheKey(scope), isListData);
}

export function writeCachedExternalList(scope: CacheScope, data: ExternalListData): void {
  const key = listCacheKey(scope);
  if (!key) return;
  cacheStorage.setObject<CacheEnvelope<ExternalListData>>(key, {
    updatedAt: Date.now(),
    data,
  });
}

export function readCachedExternalTab(
  scope: CacheScope,
  tabId: string,
): CacheEnvelope<ExternalListItem[]> | undefined {
  return readEnvelope(tabCacheKey(scope, tabId), isItemArray);
}

export function writeCachedExternalTab(
  scope: CacheScope,
  tabId: string,
  items: ExternalListItem[],
): void {
  const key = tabCacheKey(scope, tabId);
  if (!key) return;
  cacheStorage.setObject<CacheEnvelope<ExternalListItem[]>>(key, {
    updatedAt: Date.now(),
    data: items,
  });
}

function clearByPrefixes(prefixes: readonly string[]): void {
  for (const key of cacheStorage.getKeys()) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) {
      cacheStorage.delete(key);
    }
  }
}

export function clearImportedExternalListCache(id: string): void {
  clearByPrefixes([`${LIST_PREFIX}imported:${id}`, `${TAB_PREFIX}imported:${id}:`]);
}

export function clearConnectedExternalListCache(service: TrackerId): void {
  clearByPrefixes([
    `${LIST_PREFIX}connected:${service}:`,
    `${TAB_PREFIX}connected:${service}:`,
  ]);
}

registerTrackerDisconnectHook((service) => {
  clearConnectedExternalListCache(service);
  client.removeQueries({ queryKey: ["external-list", `connected:${service}`] });
  client.removeQueries({ queryKey: ["external-list-tab", `connected:${service}`] });
});
