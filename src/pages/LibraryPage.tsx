import React, { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  LuArrowDownAZ as SortAZ,
  LuArrowUpZA as SortZA,
  LuChevronDown,
  LuClock as SortRecent,
  LuFolderOpen,
  LuLibrary as LibraryGlyph,
  LuListPlus,
  LuPencil as Pencil,
  LuPlus as Plus,
  LuRefreshCw,
  LuSearch,
  LuSquareCheck,
  LuStar,
  LuTrash2,
  LuX,
} from "react-icons/lu";
import { useNavigate } from "react-router-dom";
import { ConfirmActionDialog } from "../components/extensions/ConfirmActionDialog";
import type { Post } from "../components/home/PostCardItem";
import { FocusableButton } from "../components/layout/FocusableButton";
import { ExternalLibraryView } from "../components/library/ExternalLibraryView";
import { ImportExternalListDialog } from "../components/library/ImportExternalListDialog";
import { LibraryCollectionDialog } from "../components/library/LibraryCollectionDialog";
import { LibraryLocalView, type LibraryChipItem } from "../components/library/LibraryLocalView";
import { LibrarySourcePickerDialog } from "../components/library/LibrarySourcePickerDialog";
import { LocalContentDialog } from "../components/library/LocalContentDialog";
import { TrackerLogo } from "../components/tracking/TrackerLogo";
import {
  librarySourceKey,
  type ImportedListConfig,
  type LibrarySourceSelection,
} from "../lib/library/externalListTypes";
import {
  getLibrarySearchQuery,
  setLibrarySearchQuery,
} from "../lib/library/libraryViewState";
import { matchesLibraryQuery, splitLibrarySearchQuery } from "../lib/library/search";
import type { ExternalLibrarySort } from "../lib/library/useExternalListView";
import { forgetLocalImports } from "../lib/localContent/forget";
import { localLibraryItem } from "../lib/localContent/library";
import { mainStorage } from "../lib/storage";
import {
  getItemCollectionIds,
  type LibraryCollection,
} from "../lib/storage/WatchListStorage";
import { syncFromSharedFolder } from "../lib/sync/syncService";
import { serviceName, trackingConnections } from "../lib/tracking/manualTracking";
import {
  subscribeTrackerAccounts,
  supportsTrackerAccounts,
} from "../lib/tracking/trackerAccounts";
import useExternalListStore from "../lib/zustand/externalListStore";
import useLocalContentStore from "../lib/zustand/localContentStore";
import useWatchListStore from "../lib/zustand/watchListStore";
import { isTauriRuntime } from "../platform/host";
import "../components/home/ContentSlider.css";
import "./LibraryPage.css";

const ALL_FILTER = "__all__";
const LOCAL_IMPORTS = "__local_imports__";
const SELECTED_FILTER_KEY = "library-selected-filter";
const SORT_ORDER_KEY = "library-sort-order";
const NEW_CATEGORY_KEY = "LIBRARY_NEW_CATEGORY";

const LOCAL_SORTS: readonly ExternalLibrarySort[] = ["recent", "title-asc", "title-desc"];
const EXTERNAL_SORTS: readonly ExternalLibrarySort[] = [
  "recent",
  "title-asc",
  "title-desc",
  "rating-desc",
];
const SORT_LABELS: Record<ExternalLibrarySort, string> = {
  recent: "Recent",
  "title-asc": "A–Z",
  "title-desc": "Z–A",
  "rating-desc": "Rating",
};

const titleCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function readSavedSort(): ExternalLibrarySort {
  const saved = mainStorage.getString(SORT_ORDER_KEY);
  if (saved === "az" || saved === "title-asc") return "title-asc";
  if (saved === "za" || saved === "title-desc") return "title-desc";
  if (saved === "rating-desc") return "rating-desc";
  return "recent";
}

type EditorState = { open: false } | { open: true; collection?: LibraryCollection };
type ForgetState = { open: false } | { open: true; links: Set<string>; label: string };

export const LibraryPage: React.FC = () => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const remoteWatchList = useWatchListStore((state) => state.watchList);
  const localTitles = useLocalContentStore((state) => state.titles);
  const collections = useWatchListStore((state) => state.collections);
  const removeItem = useWatchListStore((state) => state.removeItem);
  const removeFromCollection = useWatchListStore((state) => state.removeFromCollection);

  const activeSource = useExternalListStore((state) => state.activeSource);
  const importedLists = useExternalListStore((state) => state.importedLists);
  const setActiveSource = useExternalListStore((state) => state.setActiveSource);
  const removeImportedList = useExternalListStore((state) => state.removeImportedList);

  const [accountRev, setAccountRev] = useState(0);
  useEffect(() => subscribeTrackerAccounts(() => setAccountRev((value) => value + 1)), []);

  const canUseAccounts = supportsTrackerAccounts();
  const accountsQuery = useQuery({
    queryKey: ["library-tracker-connections", accountRev],
    queryFn: trackingConnections,
    networkMode: "always",
    enabled: canUseAccounts,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const connections = accountsQuery.data ?? {};

  const watchList = useMemo(
    () => [
      ...remoteWatchList,
      ...localTitles.filter((title) => title.inLibrary !== false).map(localLibraryItem),
    ],
    [remoteWatchList, localTitles],
  );

  const [importOpen, setImportOpen] = useState(false);
  const [sourcePickerOpen, setSourcePickerOpen] = useState(false);
  const [externalImportOpen, setExternalImportOpen] = useState(false);
  const [removeListTarget, setRemoveListTarget] = useState<ImportedListConfig | null>(null);
  const [forgetDialog, setForgetDialog] = useState<ForgetState>({ open: false });
  const [externalCount, setExternalCount] = useState(0);
  const [searchQuery, setSearchQuery] = useState(() => getLibrarySearchQuery());
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedLinks, setSelectedLinks] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState(
    () => mainStorage.getString(SELECTED_FILTER_KEY) || ALL_FILTER,
  );
  const [sortOrder, setSortOrder] = useState<ExternalLibrarySort>(readSavedSort);
  const [editor, setEditor] = useState<EditorState>({ open: false });

  useEffect(() => {
    setLibrarySearchQuery(searchQuery);
  }, [searchQuery]);

  useEffect(() => {
    syncFromSharedFolder().catch((err) =>
      console.warn("[VegaSync] Library page sync failed:", err),
    );
  }, []);

  useEffect(() => {
    if (
      activeSource.type === "connected" &&
      (!canUseAccounts || (accountsQuery.isFetched && !connections[activeSource.service]))
    ) {
      setActiveSource({ type: "local" });
    } else if (
      activeSource.type === "imported" &&
      !importedLists.some((item) => item.id === activeSource.id)
    ) {
      setActiveSource({ type: "local" });
    }
  }, [activeSource, canUseAccounts, accountsQuery.isFetched, connections, importedLists, setActiveSource]);

  const hasLocalImports = localTitles.length > 0;
  const isLocalImports = filter === LOCAL_IMPORTS && hasLocalImports;
  const activeCollection =
    filter === ALL_FILTER || isLocalImports
      ? undefined
      : collections.find((collection) => collection.id === filter);

  useEffect(() => {
    if (filter !== ALL_FILTER && !isLocalImports && !activeCollection) {
      setFilter(ALL_FILTER);
    }
  }, [filter, isLocalImports, activeCollection]);

  useEffect(() => {
    mainStorage.setString(SELECTED_FILTER_KEY, filter);
  }, [filter]);

  const existingIds = useMemo(
    () => new Set(collections.map((collection) => collection.id)),
    [collections],
  );
  const counts = useMemo(() => {
    const result: Record<string, number> = {};
    for (const item of watchList) {
      for (const id of getItemCollectionIds(item, existingIds)) {
        result[id] = (result[id] || 0) + 1;
      }
    }
    return result;
  }, [watchList, existingIds]);

  const activeLocalSort: ExternalLibrarySort =
    sortOrder === "rating-desc" ? "recent" : sortOrder;
  const searchTokens = useMemo(() => splitLibrarySearchQuery(searchQuery), [searchQuery]);

  const visibleItems = useMemo(() => {
    const base = isLocalImports
      ? localTitles.map(localLibraryItem)
      : activeCollection
        ? watchList.filter((item) =>
            getItemCollectionIds(item, existingIds).includes(activeCollection.id),
          )
        : watchList;
    const matched =
      searchTokens.length > 0
        ? base.filter((item) => matchesLibraryQuery(item.title, searchTokens))
        : base;
    const reversed = [...matched].reverse();
    if (activeLocalSort === "recent") return reversed;
    const direction = activeLocalSort === "title-asc" ? 1 : -1;
    return reversed.sort((a, b) => direction * titleCollator.compare(a.title, b.title));
  }, [watchList, localTitles, isLocalImports, activeCollection, existingIds, searchTokens, activeLocalSort]);

  const exitSelection = () => {
    setSelectionMode(false);
    setSelectedLinks(new Set());
  };

  const selectSource = (source: LibrarySourceSelection) => {
    exitSelection();
    setActiveSource(source);
  };

  const cycleSortOrder = () => {
    const options = activeSource.type === "local" ? LOCAL_SORTS : EXTERNAL_SORTS;
    const current = activeSource.type === "local" ? activeLocalSort : sortOrder;
    const next = options[(options.indexOf(current) + 1) % options.length];
    setSortOrder(next);
    mainStorage.setString(SORT_ORDER_KEY, next);
  };

  const openItem = (post: Post) => {
    if (selectionMode) {
      setSelectedLinks((prev) => {
        const next = new Set(prev);
        if (next.has(post.link)) next.delete(post.link);
        else next.add(post.link);
        return next;
      });
      return;
    }
    const params = new URLSearchParams();
    if (post.providerValue) params.set("provider", post.providerValue);
    if (post.image) params.set("poster", post.image);
    const query = params.toString();
    navigate(`/watchlist/content/${encodeURIComponent(post.link)}${query ? `?${query}` : ""}`);
  };

  const removePost = (post: Post) => {
    if (isLocalImports) setForgetDialog({ open: true, links: new Set([post.link]), label: post.title });
    else if (activeCollection) removeFromCollection([post.link], activeCollection.id);
    else removeItem(post.link);
  };

  const removeSelected = () => {
    if (selectedLinks.size === 0) return;
    if (isLocalImports) {
      const count = selectedLinks.size;
      setForgetDialog({
        open: true,
        links: new Set(selectedLinks),
        label: `${count} ${count === 1 ? "title" : "titles"}`,
      });
    } else if (activeCollection) {
      removeFromCollection([...selectedLinks], activeCollection.id);
      exitSelection();
    } else {
      selectedLinks.forEach((link) => removeItem(link));
      exitSelection();
    }
  };

  const activeImported =
    activeSource.type === "imported"
      ? importedLists.find((item) => item.id === activeSource.id)
      : undefined;
  const activeService =
    activeSource.type === "connected" ? activeSource.service : activeImported?.service;
  const sourceTitle =
    activeSource.type === "local"
      ? activeCollection?.name || (isLocalImports ? "Local" : "Library")
      : activeSource.type === "connected"
        ? serviceName(activeSource.service)
        : activeImported?.name || "Library";
  const sourceSubtitle =
    activeSource.type === "local"
      ? `${visibleItems.length} ${isLocalImports ? "imported" : "saved"} ${visibleItems.length === 1 ? "title" : "titles"}`
      : activeSource.type === "connected" && connections[activeSource.service]?.name
        ? `@${connections[activeSource.service]!.name}`
        : activeImported?.subtitle || `${externalCount} titles`;

  const displaySort = activeSource.type === "local" ? activeLocalSort : sortOrder;
  const chips: LibraryChipItem[] = [
    { id: ALL_FILTER, name: "All", icon: "list", count: watchList.length, isCategory: false },
    ...(hasLocalImports
      ? [{ id: LOCAL_IMPORTS, name: "Local", icon: "folder", count: localTitles.length, isCategory: false }]
      : []),
    ...collections.map((collection) => ({
      id: collection.id,
      name: collection.name,
      icon: collection.icon,
      color: collection.color,
      count: counts[collection.id] || 0,
      isCategory: true,
    })),
  ];

  const handleRefreshExternal = () => {
    if (activeSource.type === "local") return;
    const key = librarySourceKey(activeSource);
    void queryClient.refetchQueries({ queryKey: ["external-list", key] });
    void queryClient.refetchQueries({ queryKey: ["external-list-tab", key] });
  };

  return (
    <main className="library-page">
      <header className="page-header library-header">
        <div className="page-header-copy">
          <FocusableButton
            focusKey="LIBRARY_SOURCE_SWITCH"
            className="library-source-trigger"
            onClick={() => setSourcePickerOpen(true)}
            aria-label={`Library source: ${sourceTitle}. Switch source`}
          >
            {activeService ? <TrackerLogo id={activeService} size={24} /> : <LibraryGlyph size={22} />}
            <h1 className="page-title">{sourceTitle}</h1>
            <LuChevronDown size={20} />
          </FocusableButton>
          <p className="page-subtitle">{sourceSubtitle}</p>
        </div>

        <div className="page-header-actions library-header-actions">
          <div className="library-search-field">
            <LuSearch size={15} aria-hidden="true" />
            <input
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder={activeSource.type === "local" ? "Search library…" : `Search ${sourceTitle}…`}
              aria-label="Search library"
            />
            {searchQuery && (
              <button
                type="button"
                className="library-search-clear"
                aria-label="Clear search"
                onClick={() => setSearchQuery("")}
              >
                <LuX size={14} />
              </button>
            )}
          </div>

          <FocusableButton
            focusKey="LIBRARY_SORT"
            className="library-action-button"
            onClick={cycleSortOrder}
            title={`Sort order: ${SORT_LABELS[displaySort]}`}
            aria-label={`Sort library (${SORT_LABELS[displaySort]})`}
          >
            {displaySort === "title-asc" ? <SortAZ size={17} />
              : displaySort === "title-desc" ? <SortZA size={17} />
                : displaySort === "rating-desc" ? <LuStar size={16} />
                  : <SortRecent size={17} />}
            <span>{SORT_LABELS[displaySort]}</span>
          </FocusableButton>

          {activeSource.type === "local" ? (
            <>
              {isTauriRuntime() && (
                <FocusableButton className="library-action-button" onClick={() => setImportOpen(true)}>
                  <LuFolderOpen size={17} /> <span>Import folder</span>
                </FocusableButton>
              )}
              {visibleItems.length > 0 && (
                <FocusableButton
                  className="library-action-button"
                  onClick={() => (selectionMode ? exitSelection() : setSelectionMode(true))}
                >
                  <LuSquareCheck size={17} /> <span>{selectionMode ? "Done" : "Select"}</span>
                </FocusableButton>
              )}
              {activeCollection && (
                <FocusableButton
                  focusKey="LIBRARY_EDIT_CATEGORY"
                  className="library-action-button"
                  onClick={() => setEditor({ open: true, collection: activeCollection })}
                  aria-label={`Edit ${activeCollection.name}`}
                >
                  <Pencil size={17} /> <span>Edit</span>
                </FocusableButton>
              )}
              <FocusableButton
                focusKey={NEW_CATEGORY_KEY}
                className="library-action-button primary"
                onClick={() => setEditor({ open: true })}
                aria-label="New category"
              >
                <Plus size={18} /> <span>New category</span>
              </FocusableButton>
            </>
          ) : (
            <>
              <FocusableButton className="library-action-button" onClick={handleRefreshExternal}>
                <LuRefreshCw size={16} /> <span>Refresh</span>
              </FocusableButton>
              <FocusableButton
                className="library-action-button primary"
                onClick={() => setExternalImportOpen(true)}
              >
                <LuListPlus size={17} /> <span>Import list</span>
              </FocusableButton>
              {activeImported && (
                <FocusableButton
                  className="library-action-button danger"
                  aria-label={`Remove ${activeImported.name}`}
                  onClick={() => setRemoveListTarget(activeImported)}
                >
                  <LuTrash2 size={16} /> <span>Remove list</span>
                </FocusableButton>
              )}
            </>
          )}
        </div>
      </header>

      {activeSource.type !== "local" ? (
        <ExternalLibraryView
          activeSource={activeSource}
          searchQuery={searchQuery}
          sort={sortOrder}
          onCountChange={setExternalCount}
          onOpenConnectAccounts={() => navigate("/settings/tracking")}
        />
      ) : (
        <LibraryLocalView
          filter={filter}
          chips={chips}
          activeCollection={activeCollection}
          isLocalImports={isLocalImports}
          visibleItems={visibleItems}
          searchQuery={searchQuery}
          searchTokens={searchTokens}
          selectionMode={selectionMode}
          selectedLinks={selectedLinks}
          onSelectFilter={(id) => { exitSelection(); setFilter(id); }}
          onEditCollection={(target) => {
            const match = collections.find((collection) => collection.id === target.id);
            if (match) setEditor({ open: true, collection: match });
          }}
          onOpenItem={openItem}
          onRemovePost={removePost}
          onToggleSelectAll={() =>
            setSelectedLinks(
              selectedLinks.size === visibleItems.length
                ? new Set()
                : new Set(visibleItems.map((item) => item.link)),
            )
          }
          onInvertSelection={() =>
            setSelectedLinks(
              new Set(
                visibleItems
                  .filter((item) => !selectedLinks.has(item.link))
                  .map((item) => item.link),
              ),
            )
          }
          onRemoveSelected={removeSelected}
          onExitSelection={exitSelection}
        />
      )}

      <LibrarySourcePickerDialog
        open={sourcePickerOpen}
        activeSource={activeSource}
        localCount={watchList.length}
        connections={connections}
        showAccountOptions={canUseAccounts}
        importedLists={importedLists}
        onSelect={selectSource}
        onOpenImport={() => setExternalImportOpen(true)}
        onOpenConnectAccounts={() => navigate("/settings/tracking")}
        onRemoveImported={(list) => { setSourcePickerOpen(false); setRemoveListTarget(list); }}
        onClose={() => setSourcePickerOpen(false)}
      />

      <ImportExternalListDialog
        open={externalImportOpen}
        onClose={() => setExternalImportOpen(false)}
        onImported={(created) => {
          setExternalImportOpen(false);
          selectSource({ type: "imported", id: created.id });
        }}
      />

      <LocalContentDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        collectionId={activeCollection?.id}
      />

      <LibraryCollectionDialog
        open={editor.open}
        collection={editor.open ? editor.collection : undefined}
        onOpenChange={(open) => { if (!open) setEditor({ open: false }); }}
        onSaved={(collection) => { if (!editor.open || !editor.collection) setFilter(collection.id); }}
        restoreFocusKey={NEW_CATEGORY_KEY}
      />

      <ConfirmActionDialog
        open={Boolean(removeListTarget)}
        onOpenChange={(open) => { if (!open) setRemoveListTarget(null); }}
        title={`Remove ${removeListTarget?.name || "list"}?`}
        description="Remove this imported list from Library? The remote list stays untouched, and any linked titles keep their saved links if you re-import it later."
        confirmLabel="Remove"
        focusKeyPrefix="REMOVE_IMPORTED_LIST"
        onConfirm={() => {
          if (removeListTarget) removeImportedList(removeListTarget.id);
          setRemoveListTarget(null);
        }}
      />

      <ConfirmActionDialog
        open={forgetDialog.open}
        onOpenChange={(open) => { if (!open) setForgetDialog({ open: false }); }}
        title="Forget from Vega?"
        description={
          forgetDialog.open
            ? `Remove ${forgetDialog.label} from Vega, including saved progress, metadata, and links? Your video files on disk and online lists will stay untouched.`
            : ""
        }
        confirmLabel="Forget"
        focusKeyPrefix="FORGET_LOCAL_IMPORTS"
        onConfirm={() => {
          if (forgetDialog.open) forgetLocalImports(forgetDialog.links, queryClient);
          setForgetDialog({ open: false });
          exitSelection();
        }}
      />
    </main>
  );
};
