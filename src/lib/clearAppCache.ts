import { cacheStorage } from "./storage";
import { client, queryClient } from "./client";
import { clearHeroCache } from "./hooks/useHomePageData";
import { clearRowScrollLeft, clearSearchViewState } from "./searchCache";
import { clearLibraryViewState } from "./library/libraryViewState";
import { clearFeedHeroCache } from "./feed/feedHeroApi";
import { clearFeedViewState } from "./feed/feedViewState";

function isDurableWatchProgress(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw);
    return (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.position === "number" &&
      typeof parsed.duration === "number" &&
      parsed.duration > 0
    );
  } catch {
    return false;
  }
}

export const clearAppCache = async (): Promise<void> => {
  for (const key of cacheStorage.getKeys()) {
    if (key.startsWith("skips_")) continue;
    if (isDurableWatchProgress(cacheStorage.getString(key))) continue;
    cacheStorage.delete(key);
  }
  client.clear();
  if (client !== queryClient) {
    queryClient.clear();
  }
  clearHeroCache();
  clearSearchViewState();
  clearRowScrollLeft();
  clearLibraryViewState();
  clearFeedHeroCache();
  clearFeedViewState();
};
