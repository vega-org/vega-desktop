import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { LuRefreshCw, LuSlidersHorizontal } from "react-icons/lu";
import {
  FocusContext,
  useFocusable,
} from "@noriginmedia/norigin-spatial-navigation-react";
import { setFocus } from "@noriginmedia/norigin-spatial-navigation-core";
import { AddCatalogDialog } from "../components/feed/AddCatalogDialog";
import type { AddCatalogDbService } from "../components/feed/addCatalogHelpers";
import { CatalogEditorDialog } from "../components/feed/CatalogEditorDialog";
import { FeedCatalogRow } from "../components/feed/FeedCatalogRow";
import { FeedSetupBanner } from "../components/feed/FeedSetupBanner";
import { FeedEmptyState } from "../components/feed/FeedEmptyState";
import { FeedHero } from "../components/feed/FeedHero";
import {
  FeedSearchBar,
  FeedSearchResults,
} from "../components/feed/FeedSearchSection";
import { ManageFeedDialog } from "../components/feed/ManageFeedDialog";
import { useFeedTitleActions } from "../components/feed/useFeedTitleActions";
import { useFeedTmdbSearch } from "../components/feed/useFeedTmdbSearch";
import { FocusableButton } from "../components/layout/FocusableButton";
import { ExternalTitleModals } from "../components/library/ExternalTitleModals";
import { clearFeedHeroCache, useFeedHeroItems } from "../lib/feed/feedHeroApi";
import { isPersonalFeedCatalog, type FeedCatalog, type FeedCatalogDraft } from "../lib/feed/feedTypes";
import { supportsTrackerAccounts } from "../lib/tracking/trackerAccounts";
import { useFeedAccountContext } from "../lib/feed/useFeedCatalog";
import {
  getFeedScrollState,
  saveFeedScrollState,
} from "../lib/feed/feedViewState";
import { settingsStorage } from "../lib/storage";
import useContentStore from "../lib/zustand/contentStore";
import useFeedStore from "../lib/zustand/feedStore";
import "../components/feed/Feed.css";
import "../pages/CatalogPage.css";

const INITIAL_ACTIVE_ROWS = 3;

export const FeedPage: React.FC = () => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const pageRef = useRef<HTMLDivElement>(null);
  const restoredRef = useRef(false);

  const tvMode = settingsStorage.isTvModeEnabled();
  const { ref: focusRef, focusKey } = useFocusable({
    focusable: tvMode,
    trackChildren: true,
    saveLastFocusedChild: true,
    autoRestoreFocus: true,
  });

  const catalogs = useFeedStore((state) => state.catalogs);
  const showHero = useFeedStore((state) => state.showHero);
  const showSearch = useFeedStore((state) => state.showSearch);
  const addCatalog = useFeedStore((state) => state.addCatalog);
  const updateCatalog = useFeedStore((state) => state.updateCatalog);
  const restoreDefaults = useFeedStore((state) => state.restoreDefaults);
  const installedProviders = useContentStore((state) => state.installedProviders);

  const accountCtx = useFeedAccountContext();
  const titleActions = useFeedTitleActions();

  const [searchQuery, setSearchQuery] = useState(
    () => getFeedScrollState()?.searchQuery ?? "",
  );
  const [refreshing, setRefreshing] = useState(false);
  const [heroRefreshCount, setHeroRefreshCount] = useState(0);
  const [addOpen, setAddOpen] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const [editingCatalog, setEditingCatalog] = useState<FeedCatalog>();
  const [draftCatalog, setDraftCatalog] = useState<FeedCatalogDraft>();
  const [publicImportService, setPublicImportService] =
    useState<AddCatalogDbService>();

  const visibleCatalogs = useMemo(
    () => {
      const trackerSupported = supportsTrackerAccounts();
      return catalogs.filter((item) => {
        if (item.hidden) return false;
        if (!trackerSupported && isPersonalFeedCatalog(item)) return false;
        if (accountCtx.hideAdult && item.source.kind === "provider-catalog") {
          const pv = item.source.providerValue;
          if (installedProviders.find((p) => p.value === pv)?.adult === true) {
            return false;
          }
        }
        return true;
      });
    },
    [catalogs, accountCtx.hideAdult, installedProviders],
  );

  useEffect(() => {
    if (!showSearch && searchQuery) {
      setSearchQuery("");
    }
  }, [showSearch, searchQuery]);

  const isSearching = showSearch && searchQuery.trim().length > 0;
  const heroOverlayMode = showHero && !isSearching;

  const tmdbSearch = useFeedTmdbSearch(
    showSearch,
    searchQuery,
    accountCtx.tmdbRev,
  );

  const heroCatalogs = useMemo(
    () => visibleCatalogs.filter(catalog => !accountCtx.sourceError(catalog)),
    [visibleCatalogs, accountCtx.sourceError],
  );
  const { items: heroItems, loading: loadingHeroPool } = useFeedHeroItems(
    heroOverlayMode,
    heroCatalogs,
    accountCtx.accounts,
    accountCtx.scopeRevision,
    heroRefreshCount,
  );

  // Restore scroll and TV focus after Layout's useLayoutEffect reset.
  useEffect(() => {
    if (restoredRef.current) return;
    const saved = getFeedScrollState();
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
  }, [tvMode]);

  useEffect(() => {
    const scroller =
      pageRef.current?.closest<HTMLElement>(".layout-content") ||
      document.querySelector<HTMLElement>(".layout-content");
    if (!scroller) return;
    const onScroll = () => {
      if (restoredRef.current) {
        saveFeedScrollState({
          scrollTop: scroller.scrollTop,
          searchQuery,
        });
      }
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => scroller.removeEventListener("scroll", onScroll);
  }, [searchQuery]);

  const handleSearchChange = useCallback((value: string) => {
    setSearchQuery(value);
    const scroller =
      pageRef.current?.closest<HTMLElement>(".layout-content") ||
      document.querySelector<HTMLElement>(".layout-content");
    saveFeedScrollState({
      scrollTop: scroller?.scrollTop ?? 0,
      searchQuery: value,
    });
  }, []);

  const handleRefresh = useCallback(() => {
    setRefreshing(true);
    clearFeedHeroCache();
    setHeroRefreshCount((count) => count + 1);
    const task = isSearching
      ? tmdbSearch.refetch()
      : queryClient.refetchQueries({ queryKey: ["feed-catalog"], type: "active" });
    Promise.race([task, new Promise((resolve) => window.setTimeout(resolve, 10_000))])
      .catch(() => {})
      .finally(() => setRefreshing(false));
  }, [isSearching, queryClient, tmdbSearch]);

  const openCatalog = useCallback(
    (catalog: FeedCatalog) => {
      navigate(`/feed/catalog/${encodeURIComponent(catalog.id)}`);
    },
    [navigate],
  );

  const openContentSettings = useCallback(
    () => navigate("/settings/content"),
    [navigate],
  );
  const openTrackingSettings = useCallback(
    () => navigate("/settings/tracking"),
    [navigate],
  );
  const openExtensions = useCallback(() => navigate("/extensions"), [navigate]);

  const modalPaused =
    addOpen ||
    manageOpen ||
    Boolean(editingCatalog || draftCatalog || publicImportService) ||
    titleActions.hasOpenModal;

  const toolbar = (
    <div className={`feed-toolbar ${heroOverlayMode ? "is-overlay" : ""}`}>
      {!heroOverlayMode && <h1 className="feed-page-heading">Feed</h1>}
      {showSearch && (
        <FeedSearchBar
          query={searchQuery}
          onChangeQuery={handleSearchChange}
          onClear={() => handleSearchChange("")}
        />
      )}
      <div className="feed-toolbar-actions">
        <FocusableButton
          className="feed-toolbar-btn icon-only"
          aria-label="Refresh feed"
          title="Refresh feed"
          disabled={refreshing}
          onClick={handleRefresh}
        >
          <LuRefreshCw size={16} className={refreshing ? "spin" : undefined} />
        </FocusableButton>
        <FocusableButton
          className="feed-toolbar-btn"
          onClick={() => setManageOpen(true)}
        >
          <LuSlidersHorizontal size={16} aria-hidden="true" />
          <span>Manage</span>
        </FocusableButton>
      </div>
    </div>
  );

  return (
    <FocusContext.Provider value={focusKey}>
      <div
        ref={(node) => {
          pageRef.current = node;
          (focusRef as React.MutableRefObject<HTMLDivElement | null>).current = node;
        }}
        className={`feed-page ${heroOverlayMode ? "" : "feed-page-no-hero"}`}
      >
        {heroOverlayMode ? (
          <div className="feed-hero-stage">
            {toolbar}
            <FeedHero
              items={heroItems}
              loadingPool={loadingHeroPool}
              paused={modalPaused}
              onPressItem={titleActions.handleItemPress}
              onMenuItem={titleActions.handleItemMenu}
              onAddCatalog={() => setAddOpen(true)}
              onOpenContentSettings={openContentSettings}
            />
          </div>
        ) : (
          toolbar
        )}

        {!isSearching && <FeedSetupBanner catalogs={catalogs} />}

        {isSearching ? (
          <FeedSearchResults
            query={searchQuery}
            items={tmdbSearch.items}
            isLoading={tmdbSearch.isLoading}
            isFetchingNextPage={tmdbSearch.isFetchingNextPage}
            hasNextPage={tmdbSearch.hasNextPage}
            error={tmdbSearch.error}
            getCardDisplay={titleActions.getCardDisplay}
            onPressItem={titleActions.handleItemPress}
            onMenuItem={titleActions.handleItemMenu}
            onLoadMore={() => {
              if (tmdbSearch.hasNextPage && !tmdbSearch.isFetchingNextPage) {
                tmdbSearch.fetchNextPage().catch(() => {});
              }
            }}
            onRetry={() => {
              tmdbSearch.refetch().catch(() => {});
            }}
            onOpenContentSettings={openContentSettings}
          />
        ) : visibleCatalogs.length === 0 ? (
          <FeedEmptyState
            hasHiddenCatalogs={catalogs.length > 0}
            onAddCatalog={() => setAddOpen(true)}
            onManageCatalogs={() => setManageOpen(true)}
            onRestoreDefaults={restoreDefaults}
          />
        ) : (
          <div className="feed-rows-stack">
            {visibleCatalogs.map((catalog, index) => (
              <FeedCatalogRow
                key={catalog.id}
                catalog={catalog}
                initialActive={index < INITIAL_ACTIVE_ROWS}
                accountCtx={accountCtx}
                getCardDisplay={titleActions.getCardDisplay}
                onOpenCatalog={openCatalog}
                onPressItem={titleActions.handleItemPress}
                onMenuItem={titleActions.handleItemMenu}
                onOpenContentSettings={openContentSettings}
                onOpenTrackingSettings={openTrackingSettings}
                onOpenExtensions={openExtensions}
              />
            ))}
          </div>
        )}

        <AddCatalogDialog
          open={addOpen}
          onClose={() => setAddOpen(false)}
          onOpenSocialTracking={openTrackingSettings}
          onOpenExtensions={openExtensions}
          onSelectDraft={(draft) => {
            setEditingCatalog(undefined);
            setPublicImportService(undefined);
            setDraftCatalog(draft);
          }}
          onSelectPublicImport={(service) => {
            setEditingCatalog(undefined);
            setDraftCatalog(undefined);
            setPublicImportService(service);
          }}
        />

        <CatalogEditorDialog
          open={Boolean(editingCatalog || draftCatalog || publicImportService)}
          editingCatalog={editingCatalog}
          draft={draftCatalog}
          publicImportService={publicImportService}
          onSaveEdit={(id, patch) => updateCatalog(id, patch)}
          onSaveNew={(draft) => addCatalog(draft)}
          onClose={() => {
            setEditingCatalog(undefined);
            setDraftCatalog(undefined);
            setPublicImportService(undefined);
          }}
        />

        <ManageFeedDialog
          open={manageOpen}
          onClose={() => setManageOpen(false)}
          onOpenAddCatalog={() => setAddOpen(true)}
          onEditCatalog={(catalog) => {
            setDraftCatalog(undefined);
            setPublicImportService(undefined);
            setEditingCatalog(catalog);
          }}
        />

        <ExternalTitleModals {...titleActions.modalProps} />
      </div>
    </FocusContext.Provider>
  );
};
