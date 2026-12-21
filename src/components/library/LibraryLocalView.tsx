import React, { useEffect, useRef } from "react";
import { LuLibrary as LibraryGlyph, LuSearchX } from "react-icons/lu";
import type { Post } from "../home/PostCardItem";
import { PostCardItem } from "../home/PostCardItem";
import {
  getLibraryScrollTop,
  saveLibraryScrollTop,
} from "../../lib/library/libraryViewState";
import type {
  LibraryCollection,
  WatchListItem,
} from "../../lib/storage/WatchListStorage";
import { FocusableButton } from "../layout/FocusableButton";
import { LibraryIcon } from "./LibraryIcon";

export interface LibraryChipItem {
  id: string;
  name: string;
  icon: string;
  color?: string;
  count: number;
  isCategory: boolean;
}

interface LibraryLocalViewProps {
  filter: string;
  chips: readonly LibraryChipItem[];
  activeCollection?: LibraryCollection;
  isLocalImports: boolean;
  visibleItems: readonly WatchListItem[];
  searchQuery: string;
  searchTokens: readonly string[];
  selectionMode: boolean;
  selectedLinks: ReadonlySet<string>;
  onSelectFilter: (id: string) => void;
  onEditCollection: (collection: LibraryCollection) => void;
  onOpenItem: (post: Post) => void;
  onRemovePost: (post: Post) => void;
  onToggleSelectAll: () => void;
  onInvertSelection: () => void;
  onRemoveSelected: () => void;
  onExitSelection: () => void;
}

export const LibraryLocalView: React.FC<LibraryLocalViewProps> = ({
  filter,
  chips,
  activeCollection,
  isLocalImports,
  visibleItems,
  searchQuery,
  searchTokens,
  selectionMode,
  selectedLinks,
  onSelectFilter,
  onEditCollection,
  onOpenItem,
  onRemovePost,
  onToggleSelectAll,
  onInvertSelection,
  onRemoveSelected,
  onExitSelection,
}) => {
  const rootRef = useRef<HTMLDivElement>(null);
  const restoredKeyRef = useRef<string | null>(null);
  const scrollKey = `local:${filter}`;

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
    scroller?.scrollTo({ top: saved, behavior: "instant" });
    const raf = window.requestAnimationFrame(() => {
      scroller?.scrollTo({ top: saved, behavior: "instant" });
      restoredKeyRef.current = scrollKey;
    });
    return () => window.cancelAnimationFrame(raf);
  }, [scrollKey, visibleItems.length]);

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

  const allSelected = visibleItems.length > 0 && selectedLinks.size === visibleItems.length;

  return (
    <div ref={rootRef}>
      <nav className="library-chips" aria-label="Library categories">
        {chips.map((chip) => {
          const selected = chip.id === filter;
          return (
            <FocusableButton
              key={chip.id}
              focusKey={`LIBRARY_CHIP_${chip.id}`}
              role="tab"
              aria-selected={selected}
              className={`library-chip${selected ? " selected" : ""}`}
              onClick={() => onSelectFilter(chip.id)}
              onContextMenu={(event) => {
                if (!chip.isCategory) return;
                event.preventDefault();
                onEditCollection({
                  id: chip.id,
                  name: chip.name,
                  icon: chip.icon,
                  color: chip.color,
                  createdAt: 0,
                  updatedAt: 0,
                });
              }}
              title={chip.isCategory ? "Right-click to edit" : undefined}
            >
              <LibraryIcon icon={chip.icon} color={chip.color} size={17} />
              <span className="library-chip-name">{chip.name}</span>
              <span className="library-chip-count">{chip.count}</span>
            </FocusableButton>
          );
        })}
      </nav>

      {selectionMode && (
        <div className="library-selection-bar">
          <span className="library-selection-count">{selectedLinks.size} selected</span>
          <FocusableButton className="library-action-button" onClick={onToggleSelectAll}>
            {allSelected ? "Clear" : "Select all"}
          </FocusableButton>
          <FocusableButton className="library-action-button" onClick={onInvertSelection}>
            Invert
          </FocusableButton>
          <FocusableButton
            className="library-action-button danger"
            disabled={selectedLinks.size === 0}
            onClick={onRemoveSelected}
          >
            {isLocalImports ? "Forget" : "Remove"}
          </FocusableButton>
          <FocusableButton className="library-action-button" onClick={onExitSelection}>
            Exit
          </FocusableButton>
        </div>
      )}

      {visibleItems.length > 0 ? (
        <section className="library-grid" aria-label="Saved titles">
          {visibleItems.map((item) => (
            <PostCardItem
              key={`${filter}-${item.provider}\0${item.link}`}
              post={{
                title: item.title,
                image: item.poster,
                link: item.link,
                providerValue: item.provider,
              }}
              selectionMode={selectionMode}
              selected={selectedLinks.has(item.link)}
              onClick={onOpenItem}
              onRemove={onRemovePost}
              removeLabel={
                isLocalImports
                  ? "Forget from Vega"
                  : activeCollection
                    ? `Remove from ${activeCollection.name}`
                    : "Remove from library"
              }
            />
          ))}
        </section>
      ) : (
        <section className="empty-view" aria-labelledby="library-empty-title">
          <span className="empty-view-icon" aria-hidden="true">
            {searchTokens.length > 0 ? (
              <LuSearchX size={40} />
            ) : activeCollection ? (
              <LibraryIcon icon={activeCollection.icon} color={activeCollection.color} size={40} />
            ) : (
              <LibraryGlyph size={40} />
            )}
          </span>
          <h2 id="library-empty-title" className="empty-view-title">
            {searchTokens.length > 0
              ? `No matches for "${searchQuery.trim()}"`
              : activeCollection
                ? `${activeCollection.name} is empty`
                : "Nothing saved yet"}
          </h2>
          <p className="empty-view-text">
            {searchTokens.length > 0
              ? "Try a different title, or clear the search."
              : "Use Save on a movie or show to keep it here, or switch Library source to import an external list."}
          </p>
        </section>
      )}
    </div>
  );
};
