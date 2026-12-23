import { useEffect, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { MediaSourceDescriptor } from "@vega/libmedia-engine/core/media";
import { isTorrentSource } from "@vega/libmedia-engine/torrent-source";
import { prepareMediaSource, releaseMediaSource } from "../../platform/mediaDelivery";
import { publicHttpUrl } from "../../platform/publicNetworkPolicy";
import type { PostPreviewFields } from "../../lib/providers/types";

export function resolvePostPreview(post: PostPreviewFields) {
  const preview = typeof post.preview === "object" ? post.preview : undefined;
  const candidate = typeof post.preview === "string"
    ? post.preview
    : preview?.url ?? post.previewVideo ?? post.previewGif;
  if (typeof candidate !== "string" || !candidate.trim()) return;
  try {
    const url = publicHttpUrl(candidate.trim());
    if (isTorrentSource(url.href)) return;
    const type = preview?.type ?? (post.preview === undefined && post.previewVideo ? "video"
      : post.preview === undefined && post.previewGif ? "gif" : undefined);
    const image = type === "image" || type === "gif" ||
      (!type && /\.(gif|webp|apng)$/i.test(url.pathname));
    const headers = Object.fromEntries(new Headers(preview?.headers ?? post.previewHeaders));
    return { url: url.href, image, headers };
  } catch {
    return;
  }
}

type Preview = NonNullable<ReturnType<typeof resolvePostPreview>>;

const EDGE = 12;

/**
 * Netflix-style placement: the preview pops up on top of the hovered card,
 * centred on it and larger than it, then is nudged back inside the viewport
 * near screen edges.
 */
export function getPreviewPosition(
  anchor: Pick<DOMRect, "left" | "right" | "top" | "bottom">,
  viewportWidth: number,
  viewportHeight: number,
  ratio: number,
) {
  const anchorWidth = anchor.right - anchor.left;
  const maxWidth = Math.max(1, Math.min(
    440,
    viewportWidth - 2 * EDGE,
    (viewportHeight - 2 * EDGE) * ratio,
  ));
  const width = Math.min(maxWidth, Math.max(anchorWidth * 1.6, 280));
  const height = width / ratio;
  const clamp = (value: number, size: number, end: number) =>
    Math.max(EDGE, Math.min(value, end - EDGE - size));
  return {
    width,
    height,
    left: clamp((anchor.left + anchor.right - width) / 2, width, viewportWidth),
    top: clamp((anchor.top + anchor.bottom - height) / 2, height, viewportHeight),
  };
}

export function PostHoverPreview({
  preview,
  anchor,
  onPointerEnter,
  onPointerLeave,
  onActivate,
  onDismiss,
}: {
  preview: Preview;
  anchor: HTMLElement;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  onActivate: () => void;
  onDismiss: () => void;
}) {
  const [url, setUrl] = useState<string>();
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [ratio, setRatio] = useState(16 / 9);
  const [position, setPosition] = useState<ReturnType<typeof getPreviewPosition>>();

  useLayoutEffect(() => {
    const updatePosition = () => setPosition(
      getPreviewPosition(anchor.getBoundingClientRect(), window.innerWidth, window.innerHeight, ratio),
    );
    updatePosition();
    window.addEventListener("resize", updatePosition);
    return () => window.removeEventListener("resize", updatePosition);
  }, [anchor, ratio]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onDismiss();
    };
    window.addEventListener("scroll", onDismiss, true);
    window.addEventListener("blur", onDismiss);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("scroll", onDismiss, true);
      window.removeEventListener("blur", onDismiss);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onDismiss]);

  useEffect(() => {
    let disposed = false;
    let delivered: MediaSourceDescriptor | undefined;
    const release = (source: MediaSourceDescriptor) => {
      void releaseMediaSource(source).catch(() => {});
    };
    void prepareMediaSource({
      id: `hover-${crypto.randomUUID()}`,
      source: preview.url,
      headers: preview.headers,
    }).then(source => {
      if (disposed) {
        release(source);
        return;
      }
      delivered = source;
      if (typeof source.source === "string") setUrl(source.source);
      else setFailed(true);
    }).catch(() => {
      if (!disposed) setFailed(true);
    });
    return () => {
      disposed = true;
      if (delivered) release(delivered);
    };
  }, [preview]);

  if (!position || failed) return null;
  const updateRatio = (width: number, height: number) => {
    if (width > 0 && height > 0) setRatio(width / height);
  };
  // Grow out of the hovered card so it is clear which title the preview belongs to.
  const rect = anchor.getBoundingClientRect();
  const transformOrigin = `${(rect.left + rect.right) / 2 - position.left}px ${(rect.top + rect.bottom) / 2 - position.top}px`;
  const state = failed ? " failed" : ready ? " ready" : " loading";
  return createPortal(
    <div
      className={`post-hover-preview${state}`}
      style={{ ...position, transformOrigin }}
      aria-hidden="true"
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onClick={onActivate}
    >
      {!ready && !failed && (
        <div className="post-hover-preview-status">
          <span className="post-hover-preview-spinner" />
        </div>
      )}
      {url && !failed && (preview.image ? (
        <img
          src={url}
          alt=""
          referrerPolicy="no-referrer"
          onLoad={({ currentTarget }) => {
            updateRatio(currentTarget.naturalWidth, currentTarget.naturalHeight);
            setReady(true);
          }}
          onError={() => setFailed(true)}
        />
      ) : (
        <video
          src={url}
          autoPlay
          muted
          loop
          playsInline
          onLoadedMetadata={({ currentTarget }) => updateRatio(currentTarget.videoWidth, currentTarget.videoHeight)}
          onPlaying={() => setReady(true)}
          onError={() => setFailed(true)}
        />
      ))}
    </div>,
    document.body,
  );
}
