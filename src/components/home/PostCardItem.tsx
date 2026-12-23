import React, { memo, useCallback, useEffect, useRef, useState } from "react";
import { LuCheck as Check, LuEllipsisVertical as MoreVertical, LuX as X } from "react-icons/lu";
import { useFocusable } from "@noriginmedia/norigin-spatial-navigation-react";
import { setFocus } from "@noriginmedia/norigin-spatial-navigation-core";
import { settingsStorage } from "../../lib/storage";
import { isTauriRuntime } from "../../platform/host";
import { cn } from "../../lib/utils";
import { cardArtwork } from "../../lib/cardArtwork";
import type { PostPreviewFields } from "../../lib/providers/types";
import { PostHoverPreview, resolvePostPreview } from "./PostHoverPreview";
import {
  prefetchArtworkPalette,
  useArtworkPalette,
} from "../../lib/hooks/useArtworkPalette";

export interface Post extends PostPreviewFields {
  title: string;
  image: string;
  link: string;
  progress?: number;
  providerValue?: string;
  type?: string;
  episodeTitle?: string;
  aspectRatio?: number | string;
  borderRadius?: number;
  tag?: string;
  cornerTag?: string;
}

export const parseAspectRatio = (
  ratio?: number | string,
  fallback: number = 2 / 3,
): number => {
  if (typeof ratio === "number" && Number.isFinite(ratio) && ratio > 0) {
    return ratio;
  }
  if (typeof ratio === "string") {
    const trimmed = ratio.trim();
    if (trimmed.includes(":")) {
      const [w, h] = trimmed.split(":").map(Number);
      if (w > 0 && h > 0) return w / h;
    }
    if (trimmed.includes("/")) {
      const [w, h] = trimmed.split("/").map(Number);
      if (w > 0 && h > 0) return w / h;
    }
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return fallback;
};

interface PostCardItemProps {
  post: Post;
  onClick: (post: Post) => void;
  href?: string;
  onRemove?: (post: Post, e: React.MouseEvent) => void;
  /** Tooltip of the remove button. */
  removeLabel?: string;
  onMenu?: (post: Post, e: React.MouseEvent) => void;
  menuLabel?: string;
  onContextMenu?: (post: Post, e: React.MouseEvent) => void;
  selected?: boolean;
  selectionMode?: boolean;
  focusKey?: string;
  onFocus?: () => void;
}

function openPostInNewTab(targetHref: string): void {
  const resolved = import.meta.env.VITE_TV_HOST ? `#${targetHref}` : targetHref;
  window.open(resolved, "_blank", "noopener,noreferrer");
}

function PostRemoveButton({post, onRemove, label, cardFocusKey, tvMode, onFocusChange}: {
  post: Post;
  onRemove: NonNullable<PostCardItemProps['onRemove']>;
  label: string;
  cardFocusKey: string;
  tvMode: boolean;
  onFocusChange: (focused: boolean) => void;
}) {
  const {ref, focused} = useFocusable({
    focusKey: `${cardFocusKey}_REMOVE`,
    focusable: tvMode,
    onEnterPress: () => onRemove(post, {
      stopPropagation: () => {}, preventDefault: () => {},
    } as any),
    onArrowPress: direction => {
      if (direction === 'down') { setFocus(cardFocusKey); return false; }
      return true;
    },
    onFocus: layout => {
      onFocusChange(true);
      layout.node.scrollIntoView({behavior: 'smooth', block: 'nearest', inline: 'nearest'});
    },
    onBlur: () => onFocusChange(false),
  });
  return (
    <button ref={ref as any} type="button"
      className={cn('post-remove-btn', focused && 'tv-focus focused')}
      onClick={e => {e.stopPropagation(); onRemove(post, e);}}
      title={label} aria-label={`${label}: ${post.title}`} tabIndex={tvMode ? -1 : 0}>
      <X size={20} />
    </button>
  );
}

function PostMenuButton({post, onMenu, label, cardFocusKey, tvMode, onFocusChange}: {
  post: Post;
  onMenu: NonNullable<PostCardItemProps['onMenu']>;
  label: string;
  cardFocusKey: string;
  tvMode: boolean;
  onFocusChange: (focused: boolean) => void;
}) {
  const {ref, focused} = useFocusable({
    focusKey: `${cardFocusKey}_MENU`,
    focusable: tvMode,
    onEnterPress: () => onMenu(post, {
      stopPropagation: () => {}, preventDefault: () => {},
    } as any),
    onArrowPress: direction => {
      if (direction === 'down') { setFocus(cardFocusKey); return false; }
      return true;
    },
    onFocus: layout => {
      onFocusChange(true);
      layout.node.scrollIntoView({behavior: 'smooth', block: 'nearest', inline: 'nearest'});
    },
    onBlur: () => onFocusChange(false),
  });
  return (
    <button ref={ref as any} type="button"
      className={cn('post-remove-btn post-menu-btn', focused && 'tv-focus focused')}
      onClick={e => {e.stopPropagation(); onMenu(post, e);}}
      title={label} aria-label={`${label}: ${post.title}`} tabIndex={tvMode ? -1 : 0}>
      <MoreVertical size={17} />
    </button>
  );
}

export const PostCardItem = memo(function PostCardItem({
  post,
  onClick,
  href,
  onRemove,
  removeLabel = "Remove from history",
  onMenu,
  menuLabel = "Title actions",
  onContextMenu,
  selected = false,
  selectionMode = false,
  focusKey: customFocusKey,
  onFocus: customOnFocus,
}: PostCardItemProps) {
  const tvMode = settingsStorage.isTvModeEnabled();
  const [imageFailed, setImageFailed] = useState(false);
  const [removeFocused, setRemoveFocused] = useState(false);
  const paletteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const previewTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const previewCloseTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [preview, setPreview] = useState<{
    media: NonNullable<ReturnType<typeof resolvePostPreview>>;
    anchor: HTMLElement;
  }>();

  useEffect(() => () => clearTimeout(paletteTimer.current), [post.image]);
  useEffect(() => {
    setPreview(undefined);
    return () => {
      clearTimeout(previewTimer.current);
      clearTimeout(previewCloseTimer.current);
    };
  }, [post.link, post.preview, post.previewVideo, post.previewGif, post.previewHeaders, selectionMode]);

  const stopPreview = useCallback(() => {
    clearTimeout(previewTimer.current);
    clearTimeout(previewCloseTimer.current);
    setPreview(undefined);
  }, []);

  const schedulePreviewClose = () => {
    clearTimeout(previewTimer.current);
    clearTimeout(previewCloseTimer.current);
    previewCloseTimer.current = setTimeout(stopPreview, 220);
  };

  useEffect(() => {
    setImageFailed(false);
  }, [post.image]);

  const progressPalette = useArtworkPalette(
    post.progress !== undefined ? post.image : null,
  );
  const progressColor = progressPalette?.["--artwork-accent"];
  const prepareTheme = () => {
    if (settingsStorage.isInfoPageDynamicThemeEnabled()) {
      void prefetchArtworkPalette(post.image);
    }
  };

  const cardFocusKey = customFocusKey || `POST_CARD_${post.link.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  const removeFocusKey = `${cardFocusKey}_REMOVE`;
  const menuFocusKey = `${cardFocusKey}_MENU`;
  const cornerButtonKey = onRemove ? removeFocusKey : onMenu ? menuFocusKey : undefined;

  const {
    ref: cardRef,
    focused: cardFocused,
  } = useFocusable({
    focusKey: cardFocusKey,
    focusable: tvMode,
    onEnterPress: () => onClick(post),
    onArrowPress: (direction) => {
      if (direction === "up" && cornerButtonKey && !selectionMode) {
        setFocus(cornerButtonKey);
        return false;
      }
      return true;
    },
    onFocus: (layout) => {
      setRemoveFocused(false);
      prepareTheme();
      customOnFocus?.();
      layout.node.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
        inline: "nearest",
      });
    },
  });

  const activeAspectRatio = parseAspectRatio(post.aspectRatio, 2 / 3);
  const isLandscape = activeAspectRatio > 1.2;
  const isSquare = activeAspectRatio > 0.85 && activeAspectRatio <= 1.2;
  const activeTag = post.cornerTag || post.tag;

  const card = (
    <div
      ref={cardRef as any}
      className={cn(
        "post-card",
        isLandscape && "post-card-landscape",
        isSquare && "post-card-square",
        cardFocused && "tv-focus",
        selectionMode && "selection-mode",
        selected && "selected",
        (onRemove || onMenu) && removeFocused && "child-focused",
      )}
      onContextMenu={(event) => {
        if (!onContextMenu) return;
        event.preventDefault();
        event.stopPropagation();
        onContextMenu(post, event);
      }}
      onPointerEnter={(event) => {
        if (event.pointerType !== 'mouse') return;
        clearTimeout(previewCloseTimer.current);
        clearTimeout(paletteTimer.current);
        paletteTimer.current = setTimeout(prepareTheme, 220);
        if (!selectionMode && !preview) {
          const media = resolvePostPreview(post);
          const anchor = event.currentTarget.querySelector<HTMLElement>(".post-image-container");
          if (media && anchor) {
            previewTimer.current = setTimeout(() => setPreview({ media, anchor }), 450);
          }
        }
      }}
      onPointerLeave={() => {
        clearTimeout(paletteTimer.current);
        schedulePreviewClose();
      }}
      onPointerDown={() => {
        clearTimeout(paletteTimer.current);
        stopPreview();
      }}
      onMouseDown={(event) => {
        if (event.button === 1 && href && !isTauriRuntime()) {
          event.preventDefault();
        }
      }}
      onAuxClick={(event) => {
        if (event.button === 1 && href && !isTauriRuntime()) {
          event.preventDefault();
          event.stopPropagation();
          openPostInNewTab(href);
        }
      }}
      onClick={(event) => {
        if (
          href &&
          !isTauriRuntime() &&
          (event.ctrlKey || event.metaKey || event.shiftKey)
        ) {
          event.preventDefault();
          event.stopPropagation();
          openPostInNewTab(href);
          return;
        }
        clearTimeout(paletteTimer.current);
        prepareTheme();
        onClick(post);
      }}
      onKeyDown={(e) => {
        if (
          e.key === "Delete" ||
          e.key === "Backspace" ||
          e.key === "x" ||
          e.key === "X"
        ) {
          if (onRemove) {
            e.preventDefault();
            e.stopPropagation();
            onRemove(post, e as any);
          }
          return;
        }
        if (
          !tvMode &&
          e.target === e.currentTarget &&
          (e.key === "Enter" || e.key === " ")
        ) {
          e.preventDefault();
          if (href && !isTauriRuntime() && (e.ctrlKey || e.metaKey)) {
            openPostInNewTab(href);
            return;
          }
          clearTimeout(paletteTimer.current);
          prepareTheme();
          onClick(post);
        }
      }}
      role="button"
      aria-label={`Open ${post.title}`}
      tabIndex={tvMode ? -1 : 0}
    >
      <div
        className="post-image-container"
        style={{
          aspectRatio: activeAspectRatio,
          ...(typeof post.borderRadius === "number" && post.borderRadius >= 0
            ? { borderRadius: post.borderRadius }
            : {}),
        }}
      >
        {activeTag && activeTag.trim().length > 0 && (
          <span className="post-corner-tag">
            {activeTag.trim().toUpperCase()}
          </span>
        )}
        {post.image && !imageFailed && (
          <img
            {...cardArtwork(post.image, activeAspectRatio)}
            alt=""
            className="post-image"
            loading="lazy"
            decoding="async"
            draggable={false}
            referrerPolicy="no-referrer"
            onError={() => setImageFailed(true)}
          />
        )}
        {selectionMode && (
          <span
            className={cn("post-select-badge", selected && "checked")}
            aria-hidden="true"
          >
            {selected && <Check size={14} />}
          </span>
        )}
        {!selectionMode && onRemove && (
          <PostRemoveButton post={post} onRemove={onRemove} label={removeLabel}
            cardFocusKey={cardFocusKey} tvMode={tvMode} onFocusChange={setRemoveFocused} />
        )}
        {!selectionMode && !onRemove && onMenu && (
          <PostMenuButton post={post} onMenu={onMenu} label={menuLabel}
            cardFocusKey={cardFocusKey} tvMode={tvMode} onFocusChange={setRemoveFocused} />
        )}
        {post.progress !== undefined && (
          <div className="post-progress-bar-container">
            <div
              className="post-progress-bar-fill"
              style={{
                width: `${post.progress * 100}%`,
                ...(progressColor ? { backgroundColor: progressColor } : {}),
              }}
            />
          </div>
        )}
      </div>
      <div className="post-copy">
        <h3 className="post-title label-md">{post.title}</h3>
        {post.episodeTitle && (
          <p className="post-subtitle">{post.episodeTitle}</p>
        )}
      </div>
    </div>
  );
  return (
    <>
      {card}
      {preview && (
        <PostHoverPreview
          preview={preview.media}
          anchor={preview.anchor}
          onPointerEnter={() => clearTimeout(previewCloseTimer.current)}
          onPointerLeave={schedulePreviewClose}
          onActivate={() => {
            const target = preview.anchor;
            stopPreview();
            target.click();
          }}
          onDismiss={stopPreview}
        />
      )}
    </>
  );
});
