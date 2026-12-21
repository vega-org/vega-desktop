import React, { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { LuArrowLeft, LuCloudOff, LuPencil, LuRefreshCw } from "react-icons/lu";
import {
  FocusContext,
  useFocusable,
} from "@noriginmedia/norigin-spatial-navigation-react";
import { setFocus } from "@noriginmedia/norigin-spatial-navigation-core";
import { CatalogEditorDialog } from "../components/feed/CatalogEditorDialog";
import { FeedServiceBadge } from "../components/feed/FeedServiceBadge";
import { TmdbAttribution } from "../components/feed/TmdbAttribution";
import { useFeedTitleActions } from "../components/feed/useFeedTitleActions";
import { PostCardItem } from "../components/home/PostCardItem";
import { FocusableButton } from "../components/layout/FocusableButton";
import { ExternalTitleModals } from "../components/library/ExternalTitleModals";
import { Skeleton } from "../components/ui/skeleton";
import {
  getFeedCatalogScrollState,
  saveFeedCatalogScrollState,
} from "../lib/feed/feedViewState";
import {
  useFeedAccountContext,
  useFeedCatalogInfinite,
} from "../lib/feed/useFeedCatalog";
import { settingsStorage } from "../lib/storage";
import { supportsTrackerAccounts } from "../lib/tracking/trackerAccounts";
import useFeedStore from "../lib/zustand/feedStore";
import "../components/feed/Feed.css";
import "./CatalogPage.css";

export const FeedCatalogPage: React.FC = () => {
  const { catalogId = "" } = useParams<{ catalogId: string }>();
  const navigate = useNavigate();

  const pageRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const restoredRef = useRef(false);
  const [editorOpen, setEditorOpen] = useState(false);

  const tvMode = settingsStorage.isTvModeEnabled();
  const { ref: focusRef, focusKey } = useFocusable({
    focusable: tvMode,
    trackChildren: true,
    saveLastFocusedChild: true,
    autoRestoreFocus: true,
  });

  const catalog = useFeedStore((state) =>
    state.catalogs.find((item) => item.id === catalogId),
  );
  const updateCatalog = useFeedStore((state) => state.updateCatalog);
  const accountCtx = useFeedAccountContext();
  const titleActions = useFeedTitleActions();

  const {
    items,
    isLoading,
    isRefetching,
    isFetchingNextPage,
    hasNextPage,
    error,
    fetchNextPage,
    refetch,
  } = useFeedCatalogInfinite(catalog, accountCtx);

  useEffect(() => {
    restoredRef.current = false;
  }, [catalogId]);

  useEffect(() => {
    if (restoredRef.current || !catalogId || items.length === 0) return;
    const saved = getFeedCatalogScrollState(catalogId);
    const scroller =
      pageRef.current?.closest<HTMLElement>(".layout-content") ||
      document.querySelector<HTMLElement>(".layout-content");
    if (!saved || saved.scrollTop <= 0) {
      restoredRef.current = true;
      return;
    }
    scroller?.scrollTo({ top: saved.scrollTop, behavior: "instant" });
    const raf = window.requestAnimationFrame(() => {
      scroller?.scrollTo({ top: saved.scrollTop, behavior: "instant" });
      restoredRef.current = true;
      if (tvMode && saved.focusedKey) {
        window.setTimeout(() => setFocus(saved.focusedKey!), 60);
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [catalogId, items.length, tvMode]);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !hasNextPage || isFetchingNextPage) return;
    const scroller = sentinel.closest<HTMLElement>(".layout-content");
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && hasNextPage && !isFetchingNextPage) {
          void fetchNextPage();
        }
      },
      { root: scroller, rootMargin: "400px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);

  const handleBack = useCallback(() => {
    if (window.history.state?.idx === 0) {
      navigate("/feed");
      return;
    }
    navigate(-1);
  }, [navigate]);

  const rememberAndPress = useCallback(
    (item: (typeof items)[number]) => {
      const scroller =
        pageRef.current?.closest<HTMLElement>(".layout-content") ||
        document.querySelector<HTMLElement>(".layout-content");
      if (scroller && catalogId) {
        saveFeedCatalogScrollState(catalogId, {
          scrollTop: scroller.scrollTop,
          focusedKey: `FEED_CATALOG_ITEM_${encodeURIComponent(item.key)}`,
        });
      }
      titleActions.handleItemPress(item);
    },
    [catalogId, titleActions],
  );

  if (!catalog) {
    return (
      <div className="catalog-page">
        <div className="empty-state">
          <h2 className="headline-md">Catalog not found</h2>
          <p className="body-lg text-muted">
            This Feed catalog may have been removed.
          </p>
          <FocusableButton
            className="feed-btn feed-btn-primary"
            onClick={() => navigate("/feed")}
          >
            Back to Feed
          </FocusableButton>
        </div>
      </div>
    );
  }

  const errorMessage = error?.message || "";
  const needsTmdbKey = /tmdb api key/i.test(errorMessage);
  const needsAccount =
    supportsTrackerAccounts() &&
    /connect .* in social|client id|reconnect|sign in/i.test(errorMessage);
  const needsExtensions = /extensions/i.test(errorMessage);

  return (
    <FocusContext.Provider value={focusKey}>
      <div
        ref={(node) => {
          pageRef.current = node;
          (focusRef as React.MutableRefObject<HTMLDivElement | null>).current = node;
        }}
        className="catalog-page"
      >
        <div className="catalog-header">
          <FocusableButton
            className="icon-btn back-btn"
            aria-label="Back to Feed"
            onClick={handleBack}
          >
            <LuArrowLeft size={24} />
          </FocusableButton>
          <FeedServiceBadge service={catalog.service} catalog={catalog} size={22} />
          <h1 className="headline-lg" title={catalog.name}>
            {catalog.name}
          </h1>
          <div className="feed-catalog-page-actions">
            {refetch && <FocusableButton
              className="feed-toolbar-btn icon-only"
              aria-label="Refresh catalog"
              disabled={isRefetching}
              onClick={refetch}
            >
              <LuRefreshCw
                size={16}
                className={isRefetching ? "spin" : undefined}
              />
            </FocusableButton>}
            <FocusableButton
              className="feed-toolbar-btn"
              onClick={() => setEditorOpen(true)}
            >
              <LuPencil size={15} aria-hidden="true" />
              <span>Edit</span>
            </FocusableButton>
          </div>
        </div>

        {refetch && error && items.length > 0 && (
          <div className="feed-row-error" style={{ marginInline: 0 }} role="status">
            <p>Showing cached catalog — couldn&apos;t refresh ({errorMessage})</p>
            <FocusableButton className="feed-btn" onClick={refetch}>
              <LuRefreshCw size={14} aria-hidden="true" />
              <span>Retry</span>
            </FocusableButton>
          </div>
        )}

        {isLoading && items.length === 0 ? (
          <div className="catalog-grid">
            {Array.from({ length: 18 }).map((_, idx) => (
              <div key={idx} className="post-card">
                <Skeleton className="skeleton-card" />
                <Skeleton className="skeleton-card-title" />
              </div>
            ))}
          </div>
        ) : error && items.length === 0 ? (
          <div className="empty-state">
            <LuCloudOff size={44} aria-hidden="true" />
            <h2 className="headline-md">Could not load catalog</h2>
            <p className="body-lg text-muted">{errorMessage}</p>
            <div className="feed-empty-actions">
              {refetch && <FocusableButton
                className="feed-btn feed-btn-primary"
                onClick={refetch}
              >
                Retry
              </FocusableButton>}
              {needsTmdbKey && (
                <FocusableButton
                  className="feed-btn"
                  onClick={() => navigate("/settings/content")}
                >
                  Content &amp; Privacy
                </FocusableButton>
              )}
              {needsAccount && (
                <FocusableButton
                  className="feed-btn"
                  onClick={() => navigate("/settings/tracking")}
                >
                  Social &amp; Tracking
                </FocusableButton>
              )}
              {needsExtensions && (
                <FocusableButton
                  className="feed-btn"
                  onClick={() => navigate("/extensions")}
                >
                  Extensions
                </FocusableButton>
              )}
            </div>
          </div>
        ) : items.length === 0 ? (
          <div className="empty-state">
            <h2 className="headline-md">No titles found</h2>
            <p className="body-lg text-muted">
              There are no items in this catalog.
            </p>
          </div>
        ) : (
          <div className="catalog-grid">
            {items.map((item, index) => {
              const display = titleActions.getCardDisplay(item);
              return (
                <PostCardItem
                  key={item.key}
                  post={{
                    title: display.title,
                    image: display.poster || "",
                    link: item.key,
                    episodeTitle: display.subtitle,
                    aspectRatio: display.aspectRatio,
                    borderRadius: display.borderRadius,
                    cornerTag: display.cornerTag,
                  }}
                  focusKey={`FEED_CATALOG_ITEM_${encodeURIComponent(item.key)}`}
                  onClick={() => rememberAndPress(item)}
                  onMenu={() => titleActions.handleItemMenu(item)}
                  onContextMenu={() => titleActions.handleItemMenu(item)}
                  menuLabel="Title actions"
                  onFocus={() => {
                    if (
                      index >= items.length - 8 &&
                      hasNextPage &&
                      !isFetchingNextPage
                    ) {
                      void fetchNextPage();
                    }
                  }}
                />
              );
            })}
          </div>
        )}

        <div ref={sentinelRef} className="catalog-loading-sentinel" />

        {isFetchingNextPage && items.length > 0 && (
          <div className="catalog-grid catalog-next-page-skeletons">
            {Array.from({ length: 8 }).map((_, idx) => (
              <div key={idx} className="post-card">
                <Skeleton className="skeleton-card" />
                <Skeleton className="skeleton-card-title" />
              </div>
            ))}
          </div>
        )}

        <div className="catalog-loading-more">
          {!hasNextPage && items.length > 0 && !isFetchingNextPage && (
            <p className="text-muted body-md">You&apos;ve reached the end.</p>
          )}
        </div>

        <TmdbAttribution />

        <CatalogEditorDialog
          open={editorOpen}
          editingCatalog={catalog}
          onSaveEdit={(id, patch) => updateCatalog(id, patch)}
          onSaveNew={() => {}}
          onClose={() => setEditorOpen(false)}
        />

        <ExternalTitleModals {...titleActions.modalProps} />
      </div>
    </FocusContext.Provider>
  );
};
