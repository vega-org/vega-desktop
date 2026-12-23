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
const GAP = 8;

export function getPreviewPosition(
  anchor: Pick<DOMRect, "left" | "right" | "top" | "bottom">,
  viewportWidth: number,
  viewportHeight: number,
  ratio: number,
) {
  const preferredWidth = Math.max(1, Math.min(
    440,
    viewportWidth - 2 * EDGE,
    Math.min(360, viewportHeight - 2 * EDGE) * ratio,
  ));
  const rightSpace = viewportWidth - EDGE - anchor.right - GAP;
  const leftSpace = anchor.left - GAP - EDGE;
  const rightSide = rightSpace >= preferredWidth ||
    (leftSpace < preferredWidth && rightSpace >= leftSpace);
  const sideWidth = Math.min(preferredWidth, rightSide ? rightSpace : leftSpace);
  const belowSpace = viewportHeight - EDGE - anchor.bottom - GAP;
  const aboveSpace = anchor.top - GAP - EDGE;
  const below = belowSpace >= aboveSpace;
  const verticalWidth = Math.min(preferredWidth, Math.max(belowSpace, aboveSpace) * ratio);
  const clamp = (value: number, end: number) => Math.max(EDGE, Math.min(value, end - EDGE));

  const sideFits = sideWidth >= Math.min(240, preferredWidth) ||
    (sideWidth >= verticalWidth && sideWidth >= Math.min(168, preferredWidth));
  if (sideFits) {
    const height = sideWidth / ratio;
    return {
      width: sideWidth,
      height,
      left: rightSide ? anchor.right + GAP : anchor.left - GAP - sideWidth,
      top: clamp((anchor.top + anchor.bottom - height) / 2, viewportHeight - height),
    };
  }

  // A narrow window can leave too little space on either side of the card.
  const fitsVertically = verticalWidth >= Math.min(168, preferredWidth);
  const width = fitsVertically ? verticalWidth : preferredWidth;
  const height = width / ratio;
  return {
    width,
    height,
    left: clamp((anchor.left + anchor.right - width) / 2, viewportWidth - width),
    top: fitsVertically
      ? (below ? anchor.bottom + GAP : anchor.top - GAP - height)
      : clamp((anchor.top + anchor.bottom - height) / 2, viewportHeight - height),
  };
}

export function PostHoverPreview({
  preview,
  anchor,
  onPointerEnter,
  onPointerLeave,
  onDismiss,
}: {
  preview: Preview;
  anchor: HTMLElement;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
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
    }).catch(() => {});
    return () => {
      disposed = true;
      if (delivered) release(delivered);
    };
  }, [preview]);

  if (!url || failed || !position) return null;
  const updateRatio = (width: number, height: number) => {
    if (width > 0 && height > 0) setRatio(width / height);
  };
  return createPortal(
    <div
      className={`post-hover-preview${ready ? " ready" : ""}`}
      style={position}
      aria-hidden="true"
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
    >
      {preview.image ? (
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
      )}
    </div>,
    document.body,
  );
}
