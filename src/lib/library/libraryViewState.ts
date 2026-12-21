const MAX_SCROLL_STATES = 50;
const scrollTopCache = new Map<string, number>();
let savedSearchQuery = "";

export function saveLibraryScrollTop(key: string, scrollTop: number): void {
  if (!key) return;
  scrollTopCache.delete(key);
  scrollTopCache.set(key, Math.max(0, scrollTop));
  if (scrollTopCache.size > MAX_SCROLL_STATES) {
    const oldest = scrollTopCache.keys().next().value;
    if (oldest !== undefined) scrollTopCache.delete(oldest);
  }
}

export function getLibraryScrollTop(key: string): number | undefined {
  return key ? scrollTopCache.get(key) : undefined;
}

export function getLibrarySearchQuery(): string {
  return savedSearchQuery;
}

export function setLibrarySearchQuery(query: string): void {
  savedSearchQuery = query;
}

export function clearLibraryViewState(): void {
  scrollTopCache.clear();
  savedSearchQuery = "";
}
