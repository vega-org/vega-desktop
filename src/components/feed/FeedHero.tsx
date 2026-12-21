import React, { memo, useEffect, useRef, useState } from "react";
import {
  LuChevronLeft,
  LuChevronRight,
  LuEllipsis,
  LuPlay,
} from "react-icons/lu";
import {
  useFeedHeroMetadata,
  useFeedHeroRotation,
} from "../../lib/feed/feedHeroApi";
import type { FeedItem } from "../../lib/feed/feedTypes";
import { useArtworkPalette } from "../../lib/hooks/useArtworkPalette";
import { useHeroActivity } from "../../lib/hooks/useHeroActivity";
import { isPosterLikeArtwork } from "../../lib/hooks/useHomePageData";
import type { ExternalListItem } from "../../lib/library/externalListTypes";
import { BlurredBackdrop } from "../home/BlurredBackdrop";
import { FocusableButton } from "../layout/FocusableButton";
import { Skeleton } from "../ui/skeleton";
import "../home/Hero.css";

interface FeedHeroProps {
  items: readonly ExternalListItem[];
  loadingPool: boolean;
  paused: boolean;
  onPressItem: (item: FeedItem) => void;
  onMenuItem: (item: FeedItem) => void;
  onAddCatalog: () => void;
  onOpenContentSettings: () => void;
}

const usePageVisible = () => {
  const [visible, setVisible] = useState(
    () => document.visibilityState === "visible",
  );
  useEffect(() => {
    const update = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
};

function toFeedItem(
  item: ExternalListItem,
  poster?: string,
  imdbId?: string,
  tmdbId?: number,
): FeedItem {
  if (item.directProvider && item.providerValue && item.providerLink) {
    return {
      kind: "provider",
      key: item.key,
      heroItem: item,
      title: item.title,
      poster: poster || item.poster,
      link: item.providerLink,
      provider: item.providerValue,
    };
  }
  return {
    kind: "external",
    key: item.key,
    item: {
      ...item,
      poster: poster || item.poster,
      imdbId: imdbId || item.imdbId,
      tmdbId: tmdbId || item.tmdbId,
    },
  };
}

export const FeedHero: React.FC<FeedHeroProps> = memo(function FeedHero({
  items,
  loadingPool,
  paused,
  onPressItem,
  onMenuItem,
  onAddCatalog,
  onOpenContentSettings,
}) {
  const heroRef = useRef<HTMLDivElement>(null);
  const { inViewport, scrolling } = useHeroActivity(heroRef);
  const pageVisible = usePageVisible();
  const [hovered, setHovered] = useState(false);
  const [logoFailed, setLogoFailed] = useState(false);

  const { item: heroItem, activeIndex, readyKeys, step, selectIndex } =
    useFeedHeroRotation(
      items,
      paused || hovered || !pageVisible || !inViewport || scrolling,
    );

  const { data: heroData, isLoading: metaLoading } = useFeedHeroMetadata(heroItem);
  const heroArtwork = heroData?.background || heroData?.poster || heroItem?.poster;

  const [artworkSize, setArtworkSize] = useState<{
    url: string;
    posterLike: boolean;
    image: HTMLImageElement;
  }>();

  useEffect(() => {
    setLogoFailed(false);
  }, [heroData?.logo, heroItem?.key]);

  useEffect(() => {
    if (!heroArtwork) return;
    let active = true;
    const image = new window.Image();
    image.decoding = "async";
    image.onload = async () => {
      await image.decode().catch(() => undefined);
      if (!active) return;
      setArtworkSize({
        url: heroArtwork,
        image,
        posterLike: isPosterLikeArtwork(image.naturalWidth, image.naturalHeight),
      });
    };
    image.onerror = () =>
      setArtworkSize({ url: heroArtwork, image, posterLike: false });
    image.src = heroArtwork;
    return () => {
      active = false;
      image.onload = null;
      image.onerror = null;
    };
  }, [heroArtwork]);

  const posterLike =
    artworkSize?.url === heroArtwork && artworkSize?.posterLike === true;
  const artworkPaletteStyle = useArtworkPalette(heroArtwork);
  const heroButtonStyle = {
    "--primary": "#ffffff",
    "--on-primary": "#171717",
    ...artworkPaletteStyle,
  } as React.CSSProperties;

  if (!heroItem) {
    return (
      <div ref={heroRef} className="hero-container feed-hero-empty">
        <div className="hero-vignette" />
        <div className="hero-content feed-hero-empty-copy">
          {loadingPool ? (
            <>
              <Skeleton className="hero-skeleton-title" />
              <Skeleton className="hero-skeleton-copy hero-skeleton-copy-wide" />
              <Skeleton className="hero-skeleton-button" />
            </>
          ) : (
            <>
              <h1 className="hero-title display-lg">Discover</h1>
              <p className="hero-description body-lg">
                Add catalogs or configure a TMDB API key in Content &amp; Privacy
                to feature titles here.
              </p>
              <div className="hero-actions">
                <FocusableButton className="btn-play" onClick={onAddCatalog}>
                  <span>Add catalog</span>
                </FocusableButton>
                <FocusableButton className="btn-info" onClick={onOpenContentSettings}>
                  <span>Content &amp; Privacy</span>
                </FocusableButton>
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  const displayTitle = heroData?.title || heroItem.title;
  const description = heroData?.description || heroItem.description || "";
  const genres = (heroData?.genres || heroItem.genres || []).slice(0, 3);
  const resolvedPoster = heroData?.poster || heroItem.poster;
  const resolvedFeedItem = toFeedItem(
    heroItem,
    resolvedPoster,
    heroData?.imdbId,
    heroData?.tmdbId,
  );
  const isExternal = resolvedFeedItem.kind === "external";

  return (
    <div
      ref={heroRef}
      className="hero-container feed-hero-container"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <div
        key={heroArtwork || heroItem.key}
        className={`hero-background hero-fade ${posterLike ? "poster-like" : ""}`}
        style={{
          backgroundImage:
            posterLike || !heroArtwork ? undefined : `url(${heroArtwork})`,
        }}
      >
        {posterLike && artworkSize?.image && (
          <BlurredBackdrop
            image={artworkSize.image}
            active={inViewport && pageVisible && !scrolling}
          />
        )}
      </div>
      <div className="hero-vignette" />
      {posterLike && heroArtwork && (
        <img
          key={`poster-${heroArtwork}`}
          src={heroArtwork}
          alt=""
          className="hero-poster hero-fade"
          decoding="async"
        />
      )}

      <div className="hero-content">
        <div key={heroItem.key} className="hero-fade">
          {heroData?.logo && !logoFailed ? (
            <img
              src={heroData.logo}
              alt={displayTitle}
              className="hero-logo"
              onError={() => setLogoFailed(true)}
            />
          ) : (
            <h1 className="hero-title display-lg">{displayTitle}</h1>
          )}

          {genres.length > 0 && (
            <div className="feed-hero-genres">
              {genres.map((genre) => (
                <span key={genre} className="feed-hero-genre-chip">
                  {genre}
                </span>
              ))}
            </div>
          )}

          {metaLoading && !description ? (
            <Skeleton className="hero-skeleton-copy hero-skeleton-copy-wide" />
          ) : (
            description && (
              <p className="hero-description body-lg">{description}</p>
            )
          )}
        </div>

        <div className="hero-actions">
          <FocusableButton
            className="btn-play"
            style={heroButtonStyle}
            onClick={() => onPressItem(resolvedFeedItem)}
          >
            <LuPlay size={18} fill="currentColor" aria-hidden="true" />
            <span>{isExternal ? "Open" : "Watch now"}</span>
          </FocusableButton>
          {isExternal && (
            <FocusableButton
              className="btn-info"
              onClick={() => onMenuItem(resolvedFeedItem)}
            >
              <LuEllipsis size={18} aria-hidden="true" />
              <span>Actions</span>
            </FocusableButton>
          )}
          {readyKeys.length > 1 && (
            <div className="feed-hero-nav">
              <FocusableButton
                className="feed-hero-step-btn"
                aria-label="Previous featured title"
                onClick={() => step(-1)}
              >
                <LuChevronLeft size={20} />
              </FocusableButton>
              <FocusableButton
                className="feed-hero-step-btn"
                aria-label="Next featured title"
                onClick={() => step(1)}
              >
                <LuChevronRight size={20} />
              </FocusableButton>
            </div>
          )}
        </div>

        {readyKeys.length > 1 && (
          <div className="hero-dots">
            {items.map((entry, idx) =>
              readyKeys.includes(entry.key) ? (
                <button
                  key={entry.key}
                  type="button"
                  className={`hero-dot ${idx === activeIndex ? "active" : ""}`}
                  aria-label={`Show ${entry.title}`}
                  onClick={() => selectIndex(idx)}
                />
              ) : null,
            )}
          </div>
        )}
      </div>
    </div>
  );
});
