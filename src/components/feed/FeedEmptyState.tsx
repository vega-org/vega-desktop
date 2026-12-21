import React from "react";
import { LuCompass } from "react-icons/lu";
import { FocusableButton } from "../layout/FocusableButton";

interface FeedEmptyStateProps {
  hasHiddenCatalogs: boolean;
  onAddCatalog: () => void;
  onManageCatalogs: () => void;
  onRestoreDefaults: () => void;
}

export const FeedEmptyState: React.FC<FeedEmptyStateProps> = ({
  hasHiddenCatalogs,
  onAddCatalog,
  onManageCatalogs,
  onRestoreDefaults,
}) => (
  <section className="feed-empty-state" aria-live="polite">
    <LuCompass size={52} className="feed-empty-icon" aria-hidden="true" />
    <h2>{hasHiddenCatalogs ? "All Feed catalogs are hidden" : "Your Feed is empty"}</h2>
    <p>
      Add discovery rows or lists from TMDB, Trakt, AniList, MyAnimeList,
      installed providers, or your Library.
    </p>
    <div className="feed-empty-actions">
      <FocusableButton className="feed-btn feed-btn-primary" onClick={onAddCatalog}>
        Add catalog
      </FocusableButton>
      {hasHiddenCatalogs ? (
        <FocusableButton className="feed-btn" onClick={onManageCatalogs}>
          Manage catalogs
        </FocusableButton>
      ) : (
        <FocusableButton className="feed-btn" onClick={onRestoreDefaults}>
          Restore defaults
        </FocusableButton>
      )}
    </div>
  </section>
);
