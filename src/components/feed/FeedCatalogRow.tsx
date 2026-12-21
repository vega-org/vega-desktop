import React, { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { LuChevronLeft, LuChevronRight, LuRefreshCw } from "react-icons/lu";
import {
  FocusContext,
  useFocusable,
} from "@noriginmedia/norigin-spatial-navigation-react";
import {
  useFeedCatalogPreview,
  type FeedAccountContext,
} from "../../lib/feed/useFeedCatalog";
import type { FeedCatalog, FeedItem } from "../../lib/feed/feedTypes";
import { installHorizontalDrag } from "../../lib/horizontalDrag";
import { getRowScrollLeft, saveRowScrollLeft } from "../../lib/searchCache";
import { supportsTrackerAccounts } from "../../lib/tracking/trackerAccounts";
import { PostCardItem } from "../home/PostCardItem";
import { FocusableButton } from "../layout/FocusableButton";
import { Skeleton } from "../ui/skeleton";
import { FeedServiceBadge } from "./FeedServiceBadge";
import type { FeedCardDisplay } from "./useFeedTitleActions";
import "../home/ContentSlider.css";

interface FeedCatalogRowProps {
  catalog: FeedCatalog;
  initialActive: boolean;
  accountCtx: FeedAccountContext;
  getCardDisplay: (item: FeedItem) => FeedCardDisplay;
  onOpenCatalog: (catalog: FeedCatalog) => void;
  onPressItem: (item: FeedItem) => void;
  onMenuItem: (item: FeedItem) => void;
  onOpenContentSettings: () => void;
  onOpenTrackingSettings: () => void;
  onOpenExtensions: () => void;
}

const SKELETON_COUNT = 8;

export const FeedCatalogRow: React.FC<FeedCatalogRowProps> = memo(
  function FeedCatalogRow({
    catalog,
    initialActive,
    accountCtx,
    getCardDisplay,
    onOpenCatalog,
    onPressItem,
    onMenuItem,
    onOpenContentSettings,
    onOpenTrackingSettings,
    onOpenExtensions,
  }) {
    const rowRef = useRef<HTMLDivElement>(null);
    const [activated, setActivated] = useState(initialActive);
    const { ref: focusRef, focusKey, hasFocusedChild } = useFocusable({
      trackChildren: true,
    });

    useEffect(() => {
      if (initialActive) {
        setActivated(true);
        return;
      }
      if (activated) return;
      const host = focusRef.current;
      if (!host || typeof IntersectionObserver === "undefined") {
        setActivated(true);
        return;
      }
      const observer = new IntersectionObserver(
        (entries) => {
          if (entries[0]?.isIntersecting) {
            setActivated(true);
            observer.disconnect();
          }
        },
        { root: host.closest(".layout-content"), rootMargin: "320px 0px" },
      );
      observer.observe(host);
      return () => observer.disconnect();
    }, [activated, focusRef, initialActive]);

    const { items, isLoading, error, hasCachedData, refetch } =
      useFeedCatalogPreview(catalog, activated, accountCtx);

    const scrollKey = `feed:${catalog.id}`;

    useEffect(() => {
      const row = rowRef.current;
      if (!row) return;
      return installHorizontalDrag(row);
    }, [isLoading, items.length, activated]);

    useLayoutEffect(() => {
      const row = rowRef.current;
      if (!row || isLoading || items.length === 0) return;
      row.scrollLeft = getRowScrollLeft(scrollKey) ?? 0;
      const onScroll = () => saveRowScrollLeft(scrollKey, row.scrollLeft);
      row.addEventListener("scroll", onScroll, { passive: true });
      return () => row.removeEventListener("scroll", onScroll);
    }, [scrollKey, isLoading, items.length]);

    const handleScroll = (direction: "left" | "right") => {
      const row = rowRef.current;
      if (!row) return;
      row.scrollBy({
        left: row.clientWidth * 0.8 * (direction === "left" ? -1 : 1),
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "instant"
          : "smooth",
      });
    };

    const errorMessage = error?.message || "";
    const needsTmdbKey = /tmdb api key/i.test(errorMessage);
    const needsAccount =
      supportsTrackerAccounts() &&
      /connect .* in social|client id|reconnect|sign in/i.test(errorMessage);
    const needsExtensions = /extensions/i.test(errorMessage);

    return (
      <FocusContext.Provider value={focusKey}>
        <section
          className={`slider-container feed-catalog-row ${hasFocusedChild ? "has-focused-child" : ""}`}
          ref={focusRef as any}
          aria-label={catalog.name}
        >
          <div className="slider-header feed-row-header">
            <div className="feed-row-heading">
              <FeedServiceBadge service={catalog.service} catalog={catalog} size={18} />
              <h2 className="slider-title headline-md feed-row-title" title={catalog.name}>
                {catalog.name}
              </h2>
              {error && hasCachedData && (
                <span className="feed-cached-badge">Cached</span>
              )}
            </div>
            <FocusableButton
              className="slider-see-all"
              onClick={() => onOpenCatalog(catalog)}
            >
              View all
            </FocusableButton>
          </div>

          {!activated || (isLoading && items.length === 0) ? (
            <div className="slider-row skeleton-row">
              {Array.from({ length: SKELETON_COUNT }).map((_, idx) => (
                <div key={idx} className="post-card">
                  <Skeleton className="skeleton-card" />
                  <Skeleton className="skeleton-card-title" />
                </div>
              ))}
            </div>
          ) : error && items.length === 0 ? (
            <div className="feed-row-error" role="alert">
              <p>{errorMessage || "Could not load catalog."}</p>
              <div className="feed-row-error-actions">
                {refetch && <FocusableButton
                  className="feed-btn feed-btn-primary"
                  onClick={refetch}
                >
                  <LuRefreshCw size={14} aria-hidden="true" />
                  <span>Retry</span>
                </FocusableButton>}
                {needsTmdbKey && (
                  <FocusableButton className="feed-btn" onClick={onOpenContentSettings}>
                    Content &amp; Privacy
                  </FocusableButton>
                )}
                {needsAccount && (
                  <FocusableButton className="feed-btn" onClick={onOpenTrackingSettings}>
                    Social &amp; Tracking
                  </FocusableButton>
                )}
                {needsExtensions && (
                  <FocusableButton className="feed-btn" onClick={onOpenExtensions}>
                    Extensions
                  </FocusableButton>
                )}
              </div>
            </div>
          ) : items.length === 0 ? (
            <div className="feed-row-empty">
              <p>No titles found in this catalog.</p>
              {refetch && catalog.service !== "library" && (
                <FocusableButton className="feed-btn" onClick={refetch}>
                  <LuRefreshCw size={14} aria-hidden="true" />
                  <span>Refresh</span>
                </FocusableButton>
              )}
            </div>
          ) : (
            <div className="slider-wrapper">
              <button
                type="button"
                className="slider-arrow left"
                onClick={() => handleScroll("left")}
                aria-label={`Scroll ${catalog.name} left`}
                tabIndex={-1}
              >
                <LuChevronLeft size={30} />
              </button>

              <div
                ref={rowRef}
                className="slider-row"
                role="group"
                aria-label={catalog.name}
              >
                {items.map((item) => {
                  const display = getCardDisplay(item);
                  return (
                    <div className="content-slider-slide" key={item.key}>
                      <PostCardItem
                        post={{
                          title: display.title,
                          image: display.poster || "",
                          link: item.key,
                          episodeTitle: display.subtitle,
                          aspectRatio: display.aspectRatio,
                          borderRadius: display.borderRadius,
                          cornerTag: display.cornerTag,
                        }}
                        focusKey={`FEED_CARD_${encodeURIComponent(catalog.id)}_${encodeURIComponent(item.key)}`}
                        onClick={() => onPressItem(item)}
                        onMenu={() => onMenuItem(item)}
                        onContextMenu={() => onMenuItem(item)}
                        menuLabel="Title actions"
                      />
                    </div>
                  );
                })}
              </div>

              <button
                type="button"
                className="slider-arrow right"
                onClick={() => handleScroll("right")}
                aria-label={`Scroll ${catalog.name} right`}
                tabIndex={-1}
              >
                <LuChevronRight size={30} />
              </button>
            </div>
          )}
        </section>
      </FocusContext.Provider>
    );
  },
);
