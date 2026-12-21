import React, { useEffect, useRef, useState } from "react";
import {
  LuCloudOff,
  LuFilm,
  LuRefreshCw,
  LuSearch,
  LuTv,
  LuX,
} from "react-icons/lu";
import type { FeedItem } from "../../lib/feed/feedTypes";
import {
  fetchIMDbSuggestions,
  type IMDbSuggestion,
} from "../../lib/services/imdbSuggestions";
import { PostCardItem } from "../home/PostCardItem";
import { FocusableButton } from "../layout/FocusableButton";
import { Skeleton } from "../ui/skeleton";
import { Spinner } from "../ui/spinner";
import type { FeedCardDisplay } from "./useFeedTitleActions";

interface FeedSearchBarProps {
  query: string;
  onChangeQuery: (value: string) => void;
  onClear: () => void;
}

export const FeedSearchBar: React.FC<FeedSearchBarProps> = ({
  query,
  onChangeQuery,
  onClear,
}) => {
  const [focused, setFocused] = useState(false);
  const [suggestions, setSuggestions] = useState<IMDbSuggestion[]>([]);
  const suppressRef = useRef(false);
  const wrapperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const clean = query.trim();
    if (clean.length < 2 || suppressRef.current) {
      setSuggestions([]);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void fetchIMDbSuggestions(clean, controller.signal)
        .then(setSuggestions)
        .catch(() => {});
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  useEffect(() => {
    const handleOutside = (event: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(event.target as Node)) {
        setFocused(false);
      }
    };
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, []);

  const showDropdown = focused && suggestions.length > 0 && query.trim().length >= 2;

  return (
    <div ref={wrapperRef} className="feed-search-wrap">
      <div className="feed-search-field">
        <LuSearch size={16} className="feed-search-icon" aria-hidden="true" />
        <input
          type="text"
          className="feed-search-input"
          placeholder="Search TMDB..."
          aria-label="Search TMDB"
          value={query}
          onFocus={() => setFocused(true)}
          onChange={(event) => {
            suppressRef.current = false;
            onChangeQuery(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              setFocused(false);
              if (query) {
                suppressRef.current = true;
                onClear();
              }
            } else if (event.key === "Enter") {
              suppressRef.current = true;
              setSuggestions([]);
              setFocused(false);
            }
          }}
        />
        {query && (
          <button
            type="button"
            className="feed-search-clear"
            aria-label="Clear search"
            onClick={() => {
              suppressRef.current = true;
              setSuggestions([]);
              onClear();
            }}
          >
            <LuX size={15} />
          </button>
        )}
      </div>

      {showDropdown && (
        <div className="feed-search-suggestions" role="listbox">
          {suggestions.map((item, idx) => (
            <button
              key={`${item.title}-${idx}`}
              type="button"
              className="feed-search-suggestion-item"
              onMouseDown={(event) => {
                event.preventDefault();
                suppressRef.current = true;
                setSuggestions([]);
                setFocused(false);
                onChangeQuery(item.title);
              }}
            >
              {item.type === "tv" ? (
                <LuTv size={15} aria-hidden="true" />
              ) : (
                <LuFilm size={15} aria-hidden="true" />
              )}
              <span>{item.title}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

interface FeedSearchResultsProps {
  query: string;
  items: FeedItem[];
  isLoading: boolean;
  isFetchingNextPage: boolean;
  hasNextPage: boolean;
  error: Error | null;
  getCardDisplay: (item: FeedItem) => FeedCardDisplay;
  onPressItem: (item: FeedItem) => void;
  onMenuItem: (item: FeedItem) => void;
  onLoadMore: () => void;
  onRetry: () => void;
  onOpenContentSettings: () => void;
}

export const FeedSearchResults: React.FC<FeedSearchResultsProps> = ({
  query,
  items,
  isLoading,
  isFetchingNextPage,
  hasNextPage,
  error,
  getCardDisplay,
  onPressItem,
  onMenuItem,
  onLoadMore,
  onRetry,
  onOpenContentSettings,
}) => {
  const sentinelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !hasNextPage || isFetchingNextPage) return;
    const scroller = sentinel.closest<HTMLElement>(".layout-content");
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) onLoadMore();
      },
      { root: scroller, rootMargin: "360px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasNextPage, isFetchingNextPage, onLoadMore]);

  const errorMessage = error?.message || "";
  const needsTmdbKey = /tmdb api key/i.test(errorMessage);

  return (
    <section className="feed-search-results" aria-label="TMDB search results">
      <h2 className="feed-search-heading">Results for &ldquo;{query.trim()}&rdquo;</h2>

      {isLoading && items.length === 0 ? (
        <div className="catalog-grid">
          {Array.from({ length: 12 }).map((_, idx) => (
            <div key={idx} className="post-card">
              <Skeleton className="skeleton-card" />
              <Skeleton className="skeleton-card-title" />
            </div>
          ))}
        </div>
      ) : error && items.length === 0 ? (
        <div className="feed-row-error feed-search-error" role="alert">
          <LuCloudOff size={28} aria-hidden="true" />
          <p>{errorMessage || "Could not search TMDB."}</p>
          <div className="feed-row-error-actions">
            <FocusableButton className="feed-btn feed-btn-primary" onClick={onRetry}>
              <LuRefreshCw size={15} aria-hidden="true" />
              <span>Retry</span>
            </FocusableButton>
            {needsTmdbKey && (
              <FocusableButton className="feed-btn" onClick={onOpenContentSettings}>
                Content &amp; Privacy
              </FocusableButton>
            )}
          </div>
        </div>
      ) : items.length === 0 ? (
        <div className="feed-row-empty">
          <p>No titles found for &ldquo;{query.trim()}&rdquo;.</p>
        </div>
      ) : (
        <>
          <div className="catalog-grid">
            {items.map((item) => {
              const display = getCardDisplay(item);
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
                  onClick={() => onPressItem(item)}
                  onMenu={() => onMenuItem(item)}
                  onContextMenu={() => onMenuItem(item)}
                  menuLabel="Title actions"
                />
              );
            })}
          </div>
          <div ref={sentinelRef} className="catalog-loading-sentinel" />
          {isFetchingNextPage && (
            <div className="feed-search-loading-more">
              <Spinner size={24} label="Loading more results" />
            </div>
          )}
        </>
      )}
    </section>
  );
};
