import { useCallback, useEffect, useRef, useState } from "react";
import { isTauriRuntime } from "../../platform/host";
import useWatchHistoryStore from "../zustand/watchHistrory";
import {
  createDesktopSyncRepository,
  historyEntryKey,
  type HistoryCursor,
  type HistoryRecord,
} from "../sync/v2";

function fallbackRows(): HistoryRecord[] {
  return useWatchHistoryStore.getState().history.map((item) => {
    const entryKey = historyEntryKey(item);
    const provider = item.provider || "";
    const durationMs =
      typeof item.duration === "number" && Number.isFinite(item.duration) && item.duration >= 0
        ? Math.round(item.duration * 1000)
        : null;
    const positionMs =
      typeof (item.progress ?? item.currentTime) === "number" &&
      Number.isFinite(item.progress ?? item.currentTime)
        ? Math.max(0, Math.round((item.progress ?? item.currentTime ?? 0) * 1000))
        : null;
    return {
      entryKey,
      titleKey: provider ? `${provider}:${item.link}` : item.link,
      playableKey: entryKey,
      provider,
      link: item.link,
      title: item.title,
      poster: item.poster || null,
      background: item.background || null,
      episodeTitle: item.episodeTitle || null,
      seasonTitle: item.seasonTitle || null,
      episodeJson: null,
      mediaType: item.type || null,
      isSeries: Boolean(item.isSeries || item.type === "series"),
      playbackRate: item.playbackRate ?? null,
      lastPlayedMs: item.timestamp ?? item.lastPlayed ?? 0,
      visible: true,
      progressOnly: item.duration === 1,
      versionHlc: "",
      positionMs,
      durationMs,
      completed:
        durationMs !== null && durationMs > 0 && positionMs !== null
          ? positionMs / durationMs >= 0.9
          : null,
    };
  });
}

export function usePagedWatchHistory(pageSize = 50, enabled = true) {
  const [items, setItems] = useState<HistoryRecord[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cursorRef = useRef<HistoryCursor | undefined>(undefined);

  const refresh = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    cursorRef.current = undefined;
    try {
      if (!isTauriRuntime()) {
        const rows = fallbackRows();
        setItems(rows.slice(0, pageSize));
        setTotalCount(rows.length);
        setHasMore(rows.length > pageSize);
        if (rows.length > 0) {
          const last = rows[Math.min(pageSize, rows.length) - 1];
          cursorRef.current = { lastPlayedMs: last.lastPlayedMs, entryKey: last.entryKey };
        }
        return;
      }
      const repo = createDesktopSyncRepository();
      const [page, counts] = await Promise.all([
        repo.readHistoryPage({ limit: pageSize, includeHidden: true }),
        repo.getLibraryCounts(),
      ]);
      setItems(page.items);
      setHasMore(page.hasMore);
      setTotalCount(Math.max(0, counts.historyTotal - counts.historyProgressOnly));
      const last = page.items[page.items.length - 1];
      cursorRef.current = last
        ? { lastPlayedMs: last.lastPlayedMs, entryKey: last.entryKey }
        : undefined;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load watch history");
    } finally {
      setIsLoading(false);
    }
  }, [pageSize]);

  const loadMore = useCallback(async () => {
    if (isLoading || isLoadingMore || !hasMore || !cursorRef.current) return;
    setIsLoadingMore(true);
    setError(null);
    try {
      if (!isTauriRuntime()) {
        const rows = fallbackRows();
        const next = rows.slice(0, items.length + pageSize);
        setItems(next);
        setHasMore(next.length < rows.length);
        const last = next[next.length - 1];
        cursorRef.current = last
          ? { lastPlayedMs: last.lastPlayedMs, entryKey: last.entryKey }
          : undefined;
        return;
      }
      const repo = createDesktopSyncRepository();
      const page = await repo.readHistoryPage({
        after: cursorRef.current,
        limit: pageSize,
        includeHidden: true,
      });
      setItems((prev) => [...prev, ...page.items]);
      setHasMore(page.hasMore);
      const last = page.items[page.items.length - 1];
      if (last) {
        cursorRef.current = { lastPlayedMs: last.lastPlayedMs, entryKey: last.entryKey };
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load more history");
    } finally {
      setIsLoadingMore(false);
    }
  }, [hasMore, isLoading, isLoadingMore, items.length, pageSize]);

  const removeEntry = useCallback(async (item: HistoryRecord) => {
    if (isTauriRuntime()) {
      await createDesktopSyncRepository().deleteHistory(item.entryKey);
    }
    const storeItem = useWatchHistoryStore
      .getState()
      .history.find((entry) => historyEntryKey(entry) === item.entryKey);
    if (storeItem) {
      useWatchHistoryStore.getState().removeItem(storeItem);
    }
    setItems((prev) => prev.filter((entry) => entry.entryKey !== item.entryKey));
    setTotalCount((prev) => Math.max(0, prev - 1));
  }, []);

  useEffect(() => {
    if (enabled) {
      void refresh();
    }
  }, [enabled, refresh]);

  return {
    items,
    totalCount,
    isLoading,
    isLoadingMore,
    hasMore,
    error,
    loadMore,
    refresh,
    removeEntry,
  };
}
