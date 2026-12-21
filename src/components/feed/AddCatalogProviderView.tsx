import React, { useEffect, useMemo, useState } from "react";
import { LuArrowLeft, LuChevronRight, LuPuzzle, LuRefreshCw } from "react-icons/lu";
import type { FeedCatalogDraft } from "../../lib/feed/feedTypes";
import {
  hasProviderCapability,
  isCatalogOnlyProvider,
} from "../../lib/providers/providerSources";
import type { Catalog } from "../../lib/providers/types";
import { providerManager } from "../../lib/services/ProviderManager";
import { settingsStorage } from "../../lib/storage";
import type { ProviderExtension } from "../../lib/storage/extensionStorage";
import useContentStore from "../../lib/zustand/contentStore";
import { FocusableButton } from "../layout/FocusableButton";
import { Spinner } from "../ui/spinner";
import { FeedProviderIcon } from "./FeedServiceBadge";

interface AddCatalogProviderViewProps {
  onSelectDraft: (draft: FeedCatalogDraft) => void;
  onOpenExtensions: () => void;
}

export const AddCatalogProviderView: React.FC<AddCatalogProviderViewProps> = ({
  onSelectDraft,
  onOpenExtensions,
}) => {
  const installedProviders = useContentStore((state) => state.installedProviders);
  const hideAdult = settingsStorage.hideAdultProviders();

  const visibleProviders = useMemo(
    () =>
      installedProviders.filter(
        (provider) =>
          !provider.disabled &&
          provider.installed !== false &&
          hasProviderCapability(provider, "catalog") &&
          (!hideAdult || provider.adult !== true),
      ),
    [installedProviders, hideAdult],
  );

  const [selectedProvider, setSelectedProvider] = useState<ProviderExtension>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [catalogs, setCatalogs] = useState<Catalog[]>([]);
  const [genres, setGenres] = useState<Catalog[]>([]);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    if (!selectedProvider) {
      setCatalogs([]);
      setGenres([]);
      setError("");
      setLoading(false);
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setCatalogs([]);
    setGenres([]);

    providerManager
      .getCatalogAndGenres({
        providerValue: selectedProvider.value,
        signal: controller.signal,
      })
      .then((result) => {
        if (cancelled) return;
        setCatalogs(result.catalog);
        setGenres(result.genres);
      })
      .catch((err) => {
        if (cancelled || controller.signal.aborted) return;
        setError(
          err instanceof Error
            ? err.message
            : "Could not load catalogs for this provider.",
        );
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [selectedProvider, reloadTick]);

  const chooseEntry = (entry: Catalog, categoryType: "catalog" | "genre") => {
    if (!selectedProvider) return;
    const catalogOnly = isCatalogOnlyProvider(selectedProvider);
    onSelectDraft({
      name: `${selectedProvider.display_name} · ${entry.title}`,
      service: "provider",
      source: {
        kind: "provider-catalog",
        providerValue: selectedProvider.value,
        providerName: selectedProvider.display_name,
        providerIcon: selectedProvider.icon || undefined,
        filter: entry.filter,
        categoryType,
        ...(catalogOnly ? { catalogOnly: true } : {}),
        ...(entry.hero !== undefined ? { hero: entry.hero } : {}),
        ...(entry.filters ? { filterConfig: entry.filters } : {}),
        ...(entry.customFilters?.length ? { customFilters: entry.customFilters } : {}),
      },
    });
  };

  if (!selectedProvider) {
    if (visibleProviders.length === 0) {
      return (
        <div className="feed-empty-state" style={{ minHeight: 220, padding: 16 }}>
          <LuPuzzle size={40} className="feed-empty-icon" aria-hidden="true" />
          <h2 style={{ fontSize: 17 }}>No providers installed</h2>
          <p>
            Install catalog-capable providers in Extensions to add their rows to Feed.
          </p>
          <FocusableButton className="feed-btn feed-btn-primary" onClick={onOpenExtensions}>
            Open Extensions
          </FocusableButton>
        </div>
      );
    }

    return (
      <div className="feed-option-group">
        <p className="feed-option-label">Installed providers</p>
        {visibleProviders.map((provider) => {
          const catalogOnly = isCatalogOnlyProvider(provider);
          return (
            <FocusableButton
              key={provider.value}
              className="feed-option-row"
              onClick={() => setSelectedProvider(provider)}
            >
              <FeedProviderIcon uri={provider.icon} name={provider.display_name} size={28} />
              <div className="feed-option-copy">
                <div className="feed-option-title">
                  <span>{provider.display_name}</span>
                  {catalogOnly && <span className="feed-catalog-badge">Catalog</span>}
                </div>
                <span className="feed-option-subtitle">
                  {catalogOnly ? "Catalog extension" : "Catalogs & genres"}
                </span>
              </div>
              <LuChevronRight size={18} aria-hidden="true" />
            </FocusableButton>
          );
        })}
      </div>
    );
  }

  return (
    <div className="feed-option-group">
      <div className="feed-inline-input-row">
        <FocusableButton
          className="feed-icon-btn"
          aria-label="Back to providers"
          onClick={() => setSelectedProvider(undefined)}
        >
          <LuArrowLeft size={18} />
        </FocusableButton>
        <FeedProviderIcon
          uri={selectedProvider.icon}
          name={selectedProvider.display_name}
          size={24}
        />
        <strong>{selectedProvider.display_name}</strong>
      </div>

      {loading ? (
        <div className="feed-empty-state" style={{ minHeight: 160 }}>
          <Spinner size={28} label="Loading provider catalogs" />
        </div>
      ) : error ? (
        <div className="feed-confirm-card">
          <p className="feed-error-text">{error}</p>
          <div className="feed-confirm-actions">
            <FocusableButton
              className="feed-btn feed-btn-primary"
              onClick={() => setReloadTick((t) => t + 1)}
            >
              <LuRefreshCw size={14} aria-hidden="true" />
              <span>Retry</span>
            </FocusableButton>
          </div>
        </div>
      ) : catalogs.length === 0 && genres.length === 0 ? (
        <p className="feed-option-subtitle">No catalogs or genres found for this provider.</p>
      ) : (
        <>
          {catalogs.length > 0 && (
            <>
              <p className="feed-option-label">Catalogs</p>
              {catalogs.map((entry, idx) => (
                <FocusableButton
                  key={`cat-${entry.filter}-${idx}`}
                  className="feed-option-row"
                  onClick={() => chooseEntry(entry, "catalog")}
                >
                  <div className="feed-option-copy">
                    <div className="feed-option-title"><span>{entry.title}</span></div>
                  </div>
                  <LuChevronRight size={18} aria-hidden="true" />
                </FocusableButton>
              ))}
            </>
          )}
          {genres.length > 0 && (
            <>
              <p className="feed-option-label" style={{ marginTop: 8 }}>Genres</p>
              {genres.map((entry, idx) => (
                <FocusableButton
                  key={`gen-${entry.filter}-${idx}`}
                  className="feed-option-row"
                  onClick={() => chooseEntry(entry, "genre")}
                >
                  <div className="feed-option-copy">
                    <div className="feed-option-title"><span>{entry.title}</span></div>
                  </div>
                  <LuChevronRight size={18} aria-hidden="true" />
                </FocusableButton>
              ))}
            </>
          )}
        </>
      )}
    </div>
  );
};
