import useLocalContentStore from '../lib/zustand/localContentStore';
import {isTauriRuntime} from '../platform/host';
import {localLibraryItem} from '../lib/localContent/library';
import {LocalContentDialog} from '../components/library/LocalContentDialog';
import {LuFolderOpen} from 'react-icons/lu';
import React, { useEffect, useMemo, useState } from "react";
import {
  LuArrowDownAZ as SortAZ,
  LuArrowUpZA as SortZA,
  LuClock as SortRecent,
  LuLibrary as LibraryGlyph,
  LuPencil as Pencil,
  LuPlus as Plus,
} from "react-icons/lu";
import { useNavigate } from "react-router-dom";
import { PostCardItem, type Post } from "../components/home/PostCardItem";
import { FocusableButton } from "../components/layout/FocusableButton";
import { LibraryIcon } from "../components/library/LibraryIcon";
import { LibraryCollectionDialog } from "../components/library/LibraryCollectionDialog";
import {
  getItemCollectionIds,
  type LibraryCollection,
} from "../lib/storage/WatchListStorage";
import { mainStorage } from "../lib/storage";
import useWatchListStore from "../lib/zustand/watchListStore";
import { syncFromSharedFolder } from "../lib/sync/syncService";
import "../components/home/ContentSlider.css";
import "./LibraryPage.css";

/** Chip id for every saved title, across categories. */
const ALL_FILTER = "__all__";
/** Last selected chip, kept on this device only (not synced). */
const SELECTED_FILTER_KEY = "library-selected-filter";
const SORT_ORDER_KEY = "library-sort-order";
const NEW_CATEGORY_KEY = "LIBRARY_NEW_CATEGORY";

type LibrarySortOrder = "recent" | "az" | "za";
const NEXT_SORT: Record<LibrarySortOrder, LibrarySortOrder> = {
  recent: "az",
  az: "za",
  za: "recent",
};
const SORT_LABELS: Record<LibrarySortOrder, string> = {
  recent: "Recent",
  az: "A–Z",
  za: "Z–A",
};

type EditorState = { open: false } | { open: true; collection?: LibraryCollection };

export const LibraryPage: React.FC = () => {
  const navigate = useNavigate();
  const remoteWatchList = useWatchListStore((state) => state.watchList);
  const localTitles = useLocalContentStore(state => state.titles);
  const watchList = useMemo(() => [...remoteWatchList, ...localTitles.filter(title => title.inLibrary !== false).map(localLibraryItem)], [remoteWatchList, localTitles]);
  const [importOpen, setImportOpen] = useState(false);
  const collections = useWatchListStore((state) => state.collections);
  const removeItem = useWatchListStore((state) => state.removeItem);
  const removeFromCollection = useWatchListStore((state) => state.removeFromCollection);
  const [filter, setFilter] = useState(
    () => mainStorage.getString(SELECTED_FILTER_KEY) || ALL_FILTER,
  );
  const [sortOrder, setSortOrder] = useState<LibrarySortOrder>(() => {
    const saved = mainStorage.getString(SORT_ORDER_KEY);
    return saved === "az" || saved === "za" ? saved : "recent";
  });
  const [editor, setEditor] = useState<EditorState>({ open: false });

  useEffect(() => {
    syncFromSharedFolder().catch((err) =>
      console.warn("[VegaSync] Library page sync failed:", err),
    );
  }, []);

  // A deleted category (here or synced from another device) falls back to All.
  const activeCollection =
    filter === ALL_FILTER ? undefined : collections.find((c) => c.id === filter);
  useEffect(() => {
    if (filter !== ALL_FILTER && !activeCollection) setFilter(ALL_FILTER);
  }, [filter, activeCollection]);
  useEffect(() => {
    mainStorage.setString(SELECTED_FILTER_KEY, filter);
  }, [filter]);

  const existingIds = useMemo(
    () => new Set(collections.map((c) => c.id)),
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
  // Newest first, or alphabetical when sorted A-Z / Z-A.
  const visibleItems = useMemo(() => {
    const items = activeCollection
      ? watchList.filter((item) =>
          getItemCollectionIds(item, existingIds).includes(activeCollection.id),
        )
      : watchList;
    if (sortOrder === "az") {
      return [...items].sort((a, b) =>
        a.title.localeCompare(b.title, undefined, { sensitivity: "base" }),
      );
    }
    if (sortOrder === "za") {
      return [...items].sort((a, b) =>
        b.title.localeCompare(a.title, undefined, { sensitivity: "base" }),
      );
    }
    return [...items].reverse();
  }, [watchList, activeCollection, existingIds, sortOrder]);

  const cycleSortOrder = () => {
    const next = NEXT_SORT[sortOrder];
    setSortOrder(next);
    mainStorage.setString(SORT_ORDER_KEY, next);
  };

  const openItem = (post: Post) => {
    const params = new URLSearchParams();
    if (post.providerValue) params.set("provider", post.providerValue);
    if (post.image) params.set("poster", post.image);
    const query = params.toString();
    navigate(
      `/watchlist/content/${encodeURIComponent(post.link)}${query ? `?${query}` : ""}`,
    );
  };

  const removePost = (post: Post) => {
    if (activeCollection) removeFromCollection([post.link], activeCollection.id);
    else removeItem(post.link);
  };

  const editableCollection = activeCollection;

  const chips = [
    { id: ALL_FILTER, name: "All", icon: "list", color: undefined, count: watchList.length },
    ...collections.map((c) => ({
      id: c.id,
      name: c.name,
      icon: c.icon,
      color: c.color,
      count: counts[c.id] || 0,
    })),
  ];

  return (
    <main className="library-page">
      <header className="page-header library-header">
        <div className="page-header-copy">
          <h1 className="page-title">{activeCollection ? activeCollection.name : "Library"}</h1>
          <p className="page-subtitle">
            {visibleItems.length} saved {visibleItems.length === 1 ? "title" : "titles"}
          </p>
        </div>
        <div className="page-header-actions library-header-actions">
          <FocusableButton
            focusKey="LIBRARY_SORT"
            className="library-action-button"
            onClick={cycleSortOrder}
            title={`Sort order: ${SORT_LABELS[sortOrder]}`}
            aria-label={`Sort library (${SORT_LABELS[sortOrder]})`}
          >
            {sortOrder === "az" ? (
              <SortAZ size={17} />
            ) : sortOrder === "za" ? (
              <SortZA size={17} />
            ) : (
              <SortRecent size={17} />
            )}
            <span>{SORT_LABELS[sortOrder]}</span>
          </FocusableButton>
          {isTauriRuntime() && <FocusableButton className="library-action-button" onClick={() => setImportOpen(true)}><LuFolderOpen size={18} /> Import folder</FocusableButton>}
          {editableCollection && (
            <FocusableButton
              focusKey="LIBRARY_EDIT_CATEGORY"
              className="library-action-button"
              onClick={() => setEditor({ open: true, collection: editableCollection })}
              aria-label={`Edit ${editableCollection.name}`}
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
        </div>
      </header>

      <nav className="library-chips" aria-label="Library categories">
        {chips.map((chip) => {
          const selected = chip.id === filter;
          const isCategory = chip.id !== ALL_FILTER;
          return (
            <FocusableButton
              key={chip.id}
              focusKey={`LIBRARY_CHIP_${chip.id}`}
              role="tab"
              aria-selected={selected}
              className={`library-chip${selected ? " selected" : ""}`}
              onClick={() => setFilter(chip.id)}
              onContextMenu={(event) => {
                if (!isCategory) return;
                event.preventDefault();
                setEditor({
                  open: true,
                  collection: collections.find((c) => c.id === chip.id),
                });
              }}
              title={isCategory ? "Right-click to edit" : undefined}
            >
              <LibraryIcon icon={chip.icon} color={chip.color} size={17} />
              <span className="library-chip-name">{chip.name}</span>
              <span className="library-chip-count">{chip.count}</span>
            </FocusableButton>
          );
        })}
      </nav>

      {visibleItems.length > 0 ? (
        <section className="library-grid" aria-label="Saved titles">
          {visibleItems.map((item) => (
            <PostCardItem
              key={`${filter}-${item.link}`}
              post={{
                title: item.title,
                image: item.poster,
                link: item.link,
                providerValue: item.provider,
              }}
              onClick={openItem}
              onRemove={removePost}
              removeLabel={
                activeCollection ? `Remove from ${activeCollection.name}` : "Remove from library"
              }
            />
          ))}
        </section>
      ) : (
        <section className="empty-view" aria-labelledby="library-empty-title">
          <span className="empty-view-icon" aria-hidden="true">
            {activeCollection ? (
              <LibraryIcon icon={activeCollection.icon} color={activeCollection.color} size={40} />
            ) : (
              <LibraryGlyph size={40} />
            )}
          </span>
          <h2 id="library-empty-title" className="empty-view-title">
            {activeCollection ? `${activeCollection.name} is empty` : "Nothing saved yet"}
          </h2>
          <p className="empty-view-text">
            Use Save on a movie or show to keep it here. Make categories to
            keep your titles organized.
          </p>
        </section>
      )}

      <LocalContentDialog open={importOpen} onOpenChange={setImportOpen} collectionId={activeCollection?.id} />
      <LibraryCollectionDialog
        open={editor.open}
        collection={editor.open ? editor.collection : undefined}
        onOpenChange={(open) => {
          if (!open) setEditor({ open: false });
        }}
        onSaved={(collection) => {
          if (!editor.open || !editor.collection) setFilter(collection.id);
        }}
        restoreFocusKey={NEW_CATEGORY_KEY}
      />
    </main>
  );
};
