import { create } from "zustand";
import { WatchHistoryItem, watchHistoryStorage } from "../storage";
import { shouldExcludeAdultHistory } from "../providers/adultProvider";
import { findProviderHistory } from "../providers/linkIdentity";

export interface History {
  history: WatchHistoryItem[];
  addItem: (item: WatchHistoryItem) => void;
  updatePlaybackInfo: (
    link: string,
    playbackInfo: Partial<WatchHistoryItem>,
    context?: Pick<WatchHistoryItem, "link" | "provider" | "seasonTitle" | "episode">,
  ) => void;
  clearHistory: () => void;
  updateItemWithInfo: (link: string, infoData: any) => void;
  removeItem: (item: Pick<WatchHistoryItem, "link" | "provider">) => void;
}

const convertStorageToZustand = (items: any[]): WatchHistoryItem[] => {
  return items.map((item) => ({
    ...item,
    lastPlayed: item.timestamp,
    currentTime: item.progress || 0,
  }));
};

const useWatchHistoryStore = create<History>((set) => ({
  history: convertStorageToZustand(watchHistoryStorage.getWatchHistory()),

  addItem: (item) => {
    try {
      if (shouldExcludeAdultHistory(item.provider)) {
        return;
      }
      const existing = findProviderHistory(watchHistoryStorage.getWatchHistory(), {
        ...item,
        id: item.id || item.link,
      });
      const storageItem: WatchHistoryItem = {
        id: item.id || item.link || item.title,
        title: item.title,
        poster: item.poster,
        background: item.background,
        provider: item.provider,
        link: item.link,
        timestamp: item.timestamp || item.lastPlayed || existing?.timestamp || Date.now(),
        episodeTitle:
          item.episodeTitle ||
          (item.episode?.title && item.episode.title !== item.title
            ? item.episode.title
            : existing?.episodeTitle),
        seasonTitle: item.seasonTitle ?? existing?.seasonTitle,
        episode: item.episode,
        type: item.type,
        isSeries: item.isSeries ?? item.type === "series",
        cachedInfoData: item.cachedInfoData,
      };

      if (item.duration !== undefined) storageItem.duration = item.duration;
      if (item.currentTime !== undefined)
        storageItem.progress = item.currentTime;

      watchHistoryStorage.addToWatchHistory(storageItem);

      set({
        history: convertStorageToZustand(watchHistoryStorage.getWatchHistory()),
      });
    } catch (error) {
      console.error("Error adding watch history item:", error);
    }
  },

  updatePlaybackInfo: (link, playbackInfo, context) => {
    try {
      const history = watchHistoryStorage.getWatchHistory();
      const existingItem = context
        ? findProviderHistory(history, { ...context, id: link })
        : history.find(item => item.id === link || item.link === link);

      if (existingItem) {
        if (shouldExcludeAdultHistory(existingItem.provider)) {
          return;
        }
        const updatedItem = {
          ...existingItem,
          progress: playbackInfo.currentTime,
          duration: playbackInfo.duration || existingItem.duration,
          playbackRate:
            playbackInfo.playbackRate || existingItem.playbackRate || 1,
          timestamp: Date.now(),
        };

        watchHistoryStorage.addToWatchHistory(updatedItem);
      }

      set({
        history: convertStorageToZustand(watchHistoryStorage.getWatchHistory()),
      });
    } catch (error) {
      console.error("Error updating watch history:", error);
    }
  },

  removeItem: (item) => {
    watchHistoryStorage.removeFromWatchHistory(item.link, item);
    set({
      history: convertStorageToZustand(watchHistoryStorage.getWatchHistory()),
    });
  },

  clearHistory: () => {
    watchHistoryStorage.clearWatchHistory();
    set({ history: [] });
  },

  updateItemWithInfo: (link, infoData) => {
    try {
      const history = watchHistoryStorage.getWatchHistory();
      const existingItem = history.find((item) => item.link === link);

      if (existingItem) {
        const updatedItem = {
          ...existingItem,
          cachedInfoData: infoData,
        };

        watchHistoryStorage.addToWatchHistory(updatedItem);
      }

      set({
        history: convertStorageToZustand(watchHistoryStorage.getWatchHistory()),
      });
    } catch (error) {
      console.error("Error caching info data:", error);
    }
  },
}));

export default useWatchHistoryStore;
