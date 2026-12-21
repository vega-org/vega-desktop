import React, { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { LuCloudOff, LuListX, LuRefreshCw, LuSearchX } from "react-icons/lu";
import {
  librarySourceKey,
  toExternalRouteContext,
  type ExternalItemAttachment,
  type ExternalListItem,
  type ExternalListRouteContext,
  type LibrarySourceSelection,
} from "../../lib/library/externalListTypes";
import {
  getLibraryScrollTop,
  saveLibraryScrollTop,
} from "../../lib/library/libraryViewState";
import {
  useExternalListView,
  type ExternalLibrarySort,
} from "../../lib/library/useExternalListView";
import { localContentId } from "../../lib/localContent/library";
import { hasProviderCapability } from "../../lib/providers/providerSources";
import type { WatchListItem } from "../../lib/storage/WatchListStorage";
import useContentStore from "../../lib/zustand/contentStore";
import useExternalListStore from "../../lib/zustand/externalListStore";
import useLocalContentStore from "../../lib/zustand/localContentStore";
import { supportsTrackerAccounts } from "../../lib/tracking/trackerAccounts";
import { resolveExternalAttachment } from "../../lib/library/externalListTypes";
import { PostCardItem } from "../home/PostCardItem";
import { FocusableButton } from "../layout/FocusableButton";
import { Spinner } from "../ui/spinner";
import { ExternalListTabs } from "./ExternalListTabs";
import { ExternalTitleModals } from "./ExternalTitleModals";
import "./ExternalLibrary.css";

interface ExternalLibraryViewProps {
  activeSource: Exclude<LibrarySourceSelection, { type: "local" }>;
  searchQuery: string;
  sort: ExternalLibrarySort;
  onOpenConnectAccounts: () => void;
  onCountChange?: (count: number) => void;
}

function defaultSubtitleForItem(item: ExternalListItem): string | undefined {
  if (item.progress !== undefined && item.totalEpisodes) {
    return `Ep ${item.progress}/${item.totalEpisodes}`;
  }
  if (item.progress !== undefined) {
    return `Ep ${item.progress}`;
  }
  if (item.status) return item.status;
  if (item.year) return String(item.year);
  return undefined;
}

export const ExternalLibraryView: React.FC<ExternalLibraryViewProps> = ({
  activeSource,
  searchQuery,
  sort,
  onOpenConnectAccounts,
  onCountChange,
}) => {
  const navigate = useNavigate();
  const rootRef = useRef<HTMLDivElement>(null);
  const restoredKeyRef = useRef<string | null>(null);

  const attachments = useExternalListStore((state) => state.attachments);
  const installedProviders = useContentStore((state) => state.installedProviders);
  const localTitles = useLocalContentStore((state) => state.titles);

  const [menuTarget, setMenuTarget] = useState<ExternalListItem>();
  const [attachTarget, setAttachTarget] = useState<ExternalListRouteContext>();
  const [trackTarget, setTrackTarget] = useState<ExternalListItem>();
  const [saveDialogItem, setSaveDialogItem] = useState<WatchListItem>();
  const [importLocalTarget, setImportLocalTarget] = useState<ExternalListRouteContext>();

  const {
    tabs,
    activeTab,
    selectTab,
    visibleItems,
    isLoading,
    isRefreshing,
    error,
    cachedUpdatedAt,
    refresh,
    searchTokens,
  } = useExternalListView({ activeSource, searchQuery, sort });

  useEffect(() => {
    onCountChange?.(visibleItems.length);
  }, [visibleItems.length, onCountChange]);

  const scrollKey = `${librarySourceKey(activeSource)}:${activeTab?.id ?? "default"}`;

  useEffect(() => {
    if (restoredKeyRef.current === scrollKey) return;
    const scroller =
      rootRef.current?.closest<HTMLElement>(".layout-content") ||
      document.querySelector<HTMLElement>(".layout-content");
    const saved = getLibraryScrollTop(scrollKey);
    if (!saved || saved <= 0) {
      restoredKeyRef.current = scrollKey;
      return;
    }
    if (visibleItems.length > 0 || !isLoading) {
      scroller?.scrollTo({ top: saved, behavior: "instant" });
      const raf = window.requestAnimationFrame(() => {
        scroller?.scrollTo({ top: saved, behavior: "instant" });
        restoredKeyRef.current = scrollKey;
      });
      return () => window.cancelAnimationFrame(raf);
    }
  }, [scrollKey, visibleItems.length, isLoading]);

  useEffect(() => {
    const scroller =
      rootRef.current?.closest<HTMLElement>(".layout-content") ||
      document.querySelector<HTMLElement>(".layout-content");
    if (!scroller) return;
    const onScroll = () => {
      if (restoredKeyRef.current === scrollKey) {
        saveLibraryScrollTop(scrollKey, scroller.scrollTop);
      }
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => scroller.removeEventListener("scroll", onScroll);
  }, [scrollKey]);

  const validStreamProviders = useMemo(() => {
    const map = new Map<string, string>();
    for (const provider of installedProviders) {
      if (!provider.disabled && hasProviderCapability(provider, "stream")) {
        map.set(provider.value, provider.display_name);
      }
    }
    return map;
  }, [installedProviders]);

  const localTitleIds = useMemo(
    () => new Set(localTitles.map((title) => title.id)),
    [localTitles],
  );

  const resolveValidAttachment = (
    item: Pick<
      ExternalListRouteContext,
      "key" | "service" | "kind" | "remoteId" | "tmdbId" | "imdbId"
    >,
  ): { attachment?: ExternalItemAttachment; providerLabel?: string } => {
    const raw = resolveExternalAttachment(attachments, item);
    if (!raw) return {};
    if (raw.provider === "local") {
      const id = localContentId(raw.link);
      if (!id || !localTitleIds.has(id)) return {};
      return { attachment: raw, providerLabel: "Local" };
    }
    const displayName = validStreamProviders.get(raw.provider);
    if (!displayName) return {};
    return { attachment: raw, providerLabel: displayName };
  };

  const openAttachedInfo = (
    item: ExternalListRouteContext,
    attachment: ExternalItemAttachment,
  ) => {
    const params = new URLSearchParams();
    params.set("provider", attachment.provider);
    if (attachment.poster || item.poster) {
      params.set("poster", attachment.poster || item.poster || "");
    }
    navigate(`/watchlist/content/${encodeURIComponent(attachment.link)}?${params.toString()}`, {
      state: { externalItem: item },
    });
  };

  const isAuthError = Boolean(
    supportsTrackerAccounts() &&
      error?.message &&
      /reconnect|sign in|connect .* first|client id/i.test(error.message),
  );

  return (
    <div ref={rootRef}>
      <ExternalListTabs
        tabs={tabs}
        activeTabId={activeTab?.id}
        onSelectTab={(tabId) => {
          if (tabId !== activeTab?.id) selectTab(tabId);
        }}
      />

      {error && visibleItems.length > 0 && (
        <div className="external-inline-banner" role="status">
          <span>
            Showing cached list{cachedUpdatedAt ? ` from ${new Date(cachedUpdatedAt).toLocaleString()}` : ""} — couldn&apos;t refresh ({error.message})
          </span>
          <FocusableButton
            className="library-action-button"
            disabled={isRefreshing}
            onClick={() => void refresh()}
          >
            <LuRefreshCw size={15} className={isRefreshing ? "spin" : undefined} />
            <span>Retry</span>
          </FocusableButton>
        </div>
      )}

      {isLoading && visibleItems.length === 0 ? (
        <div className="external-error-state" role="status">
          <Spinner />
          <p>Loading list…</p>
        </div>
      ) : error && visibleItems.length === 0 ? (
        <div className="external-error-state" role="alert">
          <LuCloudOff size={44} />
          <h2>Could not load list</h2>
          <p>{error.message}</p>
          <div className="external-error-actions">
            <FocusableButton className="library-action-button primary" onClick={() => void refresh()}>
              <LuRefreshCw size={16} />
              <span>Retry</span>
            </FocusableButton>
            {isAuthError && (
              <FocusableButton className="library-action-button" onClick={onOpenConnectAccounts}>
                <span>Social &amp; Tracking</span>
              </FocusableButton>
            )}
          </div>
        </div>
      ) : visibleItems.length > 0 ? (
        <section className="library-grid" aria-label={activeTab?.name || "External list"}>
          {visibleItems.map((item) => {
            const { attachment, providerLabel } = resolveValidAttachment(item);
            return (
              <PostCardItem
                key={`${activeTab?.id ?? "all"}-${item.key}`}
                post={{
                  title: item.title,
                  image: item.poster || "",
                  link: item.key,
                  providerValue: attachment?.provider,
                  episodeTitle: providerLabel || defaultSubtitleForItem(item),
                }}
                onClick={() => {
                  if (attachment) {
                    openAttachedInfo(toExternalRouteContext(item), attachment);
                  } else {
                    setMenuTarget(item);
                  }
                }}
                onMenu={() => setMenuTarget(item)}
                onContextMenu={() => setMenuTarget(item)}
                menuLabel="Title actions"
              />
            );
          })}
        </section>
      ) : (
        <section className="empty-view" aria-live="polite">
          <span className="empty-view-icon" aria-hidden="true">
            {searchTokens.length > 0 ? <LuSearchX size={40} /> : <LuListX size={40} />}
          </span>
          <h2 className="empty-view-title">
            {searchTokens.length > 0
              ? `No matches for "${searchQuery.trim()}"`
              : `${activeTab?.name || "List"} is empty`}
          </h2>
          {searchTokens.length > 0 && (
            <p className="empty-view-text">Try a different title, or clear the search.</p>
          )}
        </section>
      )}

      <ExternalTitleModals
        menuTarget={menuTarget}
        attachTarget={attachTarget}
        trackTarget={trackTarget}
        saveDialogItem={saveDialogItem}
        importLocalTarget={importLocalTarget}
        resolveAttachment={resolveValidAttachment}
        onCloseMenu={() => setMenuTarget(undefined)}
        onChangeSource={(item) => setAttachTarget(item)}
        onCloseAttach={() => setAttachTarget(undefined)}
        onOpenTitle={openAttachedInfo}
        onOpenSave={(item) => setSaveDialogItem(item)}
        onCloseSave={() => setSaveDialogItem(undefined)}
        onOpenTrack={(item) => setTrackTarget(item)}
        onCloseTrack={() => setTrackTarget(undefined)}
        onStartImportLocal={(item) => setImportLocalTarget(item)}
        onCloseImportLocal={() => setImportLocalTarget(undefined)}
        onManageProviders={() => navigate("/extensions")}
        onOpenTrackingSettings={(service) =>
          navigate(service ? `/settings/tracking?tracker=${service}` : "/settings/tracking")
        }
      />
    </div>
  );
};
