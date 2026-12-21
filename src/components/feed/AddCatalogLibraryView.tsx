import React from "react";
import { LuBookmark, LuChevronRight } from "react-icons/lu";
import type { FeedCatalogDraft } from "../../lib/feed/feedTypes";
import useExternalListStore from "../../lib/zustand/externalListStore";
import useWatchListStore from "../../lib/zustand/watchListStore";
import { FocusableButton } from "../layout/FocusableButton";
import { LibraryIcon } from "../library/LibraryIcon";
import { TrackerLogo } from "../tracking/TrackerLogo";

interface AddCatalogLibraryViewProps {
  onSelectDraft: (draft: FeedCatalogDraft) => void;
}

export const AddCatalogLibraryView: React.FC<AddCatalogLibraryViewProps> = ({
  onSelectDraft,
}) => {
  const collections = useWatchListStore((state) => state.collections);
  const importedLists = useExternalListStore((state) => state.importedLists);

  return (
    <div className="feed-option-group">
      <p className="feed-option-label">Local categories</p>
      <FocusableButton
        className="feed-option-row"
        onClick={() =>
          onSelectDraft({
            name: "My Library",
            service: "library",
            source: { kind: "library-local", collectionId: "__all__" },
          })
        }
      >
        <LuBookmark size={20} className="feed-service-badge-library" aria-hidden="true" />
        <div className="feed-option-copy">
          <div className="feed-option-title"><span>All Library Titles</span></div>
          <span className="feed-option-subtitle">Saved &amp; local titles</span>
        </div>
        <LuChevronRight size={18} aria-hidden="true" />
      </FocusableButton>

      {collections.map((col) => (
        <FocusableButton
          key={`lib-col-${col.id}`}
          className="feed-option-row"
          onClick={() =>
            onSelectDraft({
              name: col.name,
              service: "library",
              source: { kind: "library-local", collectionId: col.id },
            })
          }
        >
          <LibraryIcon icon={col.icon} color={col.color} size={20} />
          <div className="feed-option-copy">
            <div className="feed-option-title"><span>{col.name}</span></div>
            <span className="feed-option-subtitle">Library category</span>
          </div>
          <LuChevronRight size={18} aria-hidden="true" />
        </FocusableButton>
      ))}

      {importedLists.length > 0 && (
        <>
          <p className="feed-option-label" style={{ marginTop: 8 }}>
            Imported external lists
          </p>
          {importedLists.map((item) => (
            <FocusableButton
              key={`lib-imp-${item.id}`}
              className="feed-option-row"
              onClick={() =>
                onSelectDraft({
                  name: item.name,
                  service: item.service,
                  source: { kind: "library-imported", importedListId: item.id },
                })
              }
            >
              <TrackerLogo id={item.service} size={20} />
              <div className="feed-option-copy">
                <div className="feed-option-title"><span>{item.name}</span></div>
                <span className="feed-option-subtitle">
                  {item.subtitle || "Imported list"}
                </span>
              </div>
              <LuChevronRight size={18} aria-hidden="true" />
            </FocusableButton>
          ))}
        </>
      )}
    </div>
  );
};
