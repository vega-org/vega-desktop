export interface FeedScrollState {
  scrollTop: number;
  focusedKey?: string;
  searchQuery?: string;
}

const MAX_CATALOG_STATES = 60;

let feedState: FeedScrollState | undefined;
const catalogStates = new Map<string, FeedScrollState>();

export function saveFeedScrollState(state: FeedScrollState): void {
  feedState = { ...state };
}

export function getFeedScrollState(): FeedScrollState | undefined {
  return feedState;
}

export function saveFeedCatalogScrollState(
  catalogId: string,
  state: FeedScrollState,
): void {
  if (!catalogId) return;
  catalogStates.delete(catalogId);
  catalogStates.set(catalogId, { ...state });
  if (catalogStates.size > MAX_CATALOG_STATES) {
    const oldest = catalogStates.keys().next().value;
    if (oldest !== undefined) catalogStates.delete(oldest);
  }
}

export function getFeedCatalogScrollState(
  catalogId: string,
): FeedScrollState | undefined {
  if (!catalogId) return undefined;
  return catalogStates.get(catalogId);
}

export function clearFeedViewState(): void {
  feedState = undefined;
  catalogStates.clear();
}
