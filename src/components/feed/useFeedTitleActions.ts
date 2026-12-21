import { useCallback, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { FeedItem } from "../../lib/feed/feedTypes";
import {
  resolveExternalAttachment,
  toExternalRouteContext,
  type ExternalItemAttachment,
  type ExternalListItem,
  type ExternalListRouteContext,
} from "../../lib/library/externalListTypes";
import { localContentId } from "../../lib/localContent/library";
import { hasProviderCapability } from "../../lib/providers/providerSources";
import type { WatchListItem } from "../../lib/storage/WatchListStorage";
import useContentStore from "../../lib/zustand/contentStore";
import useExternalListStore from "../../lib/zustand/externalListStore";
import useLocalContentStore from "../../lib/zustand/localContentStore";

export interface FeedCardDisplay {
  title: string;
  poster?: string;
  subtitle?: string;
  aspectRatio?: number | string;
  borderRadius?: number;
  cornerTag?: string;
}

function defaultExternalSubtitle(item: ExternalListItem): string | undefined {
  if (item.year && item.rating) return `${item.year} · ★ ${item.rating.toFixed(1)}`;
  if (item.year) return String(item.year);
  if (item.rating) return `★ ${item.rating.toFixed(1)}`;
  if (item.status) return item.status;
  return undefined;
}

export function useFeedTitleActions() {
  const navigate = useNavigate();
  const attachments = useExternalListStore((state) => state.attachments);
  const installedProviders = useContentStore((state) => state.installedProviders);
  const localTitles = useLocalContentStore((state) => state.titles);

  const [menuTarget, setMenuTarget] = useState<ExternalListItem>();
  const [attachTarget, setAttachTarget] = useState<ExternalListRouteContext>();
  const [trackTarget, setTrackTarget] = useState<ExternalListItem>();
  const [saveDialogItem, setSaveDialogItem] = useState<WatchListItem>();
  const [importLocalTarget, setImportLocalTarget] = useState<ExternalListRouteContext>();

  const validStreamProviders = useMemo(() => {
    const map = new Map<string, string>();
    for (const provider of installedProviders) {
      if (!provider.disabled && hasProviderCapability(provider, "stream")) {
        map.set(provider.value, provider.display_name);
      }
    }
    return map;
  }, [installedProviders]);

  const installedProviderNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const provider of installedProviders) {
      map.set(provider.value, provider.display_name);
    }
    return map;
  }, [installedProviders]);

  const localTitleIds = useMemo(
    () => new Set(localTitles.map((title) => title.id)),
    [localTitles],
  );

  const resolveAttachment = useCallback(
    (
      item: Pick<
        ExternalListRouteContext,
        "key" | "service" | "kind" | "remoteId" | "tmdbId" | "imdbId"
      >,
    ): { attachment?: ExternalItemAttachment; providerLabel?: string } => {
      const raw = resolveExternalAttachment(attachments, item);
      if (!raw) return {};
      if (raw.provider === "local") {
        const id = localContentId(raw.link);
        if (!id || !localTitleIds.has(id)) return {};
        return { attachment: raw, providerLabel: "Local" };
      }
      const displayName = validStreamProviders.get(raw.provider);
      if (!displayName) return {};
      return { attachment: raw, providerLabel: displayName };
    },
    [attachments, localTitleIds, validStreamProviders],
  );

  const openProviderContent = useCallback(
    (
      link: string,
      provider: string,
      poster?: string,
      externalItem?: ExternalListRouteContext,
    ) => {
      const params = new URLSearchParams();
      params.set("provider", provider);
      if (poster) params.set("poster", poster);
      navigate(`/feed/content/${encodeURIComponent(link)}?${params.toString()}`, {
        state: externalItem ? { externalItem } : undefined,
      });
    },
    [navigate],
  );

  const openAttachedInfo = useCallback(
    (item: ExternalListRouteContext, attachment: ExternalItemAttachment) => {
      openProviderContent(
        attachment.link,
        attachment.provider,
        attachment.poster || item.poster,
        item,
      );
    },
    [openProviderContent],
  );

  const getCardDisplay = useCallback(
    (feedItem: FeedItem): FeedCardDisplay => {
      if (feedItem.kind === "library" || feedItem.kind === "provider") {
        const providerName =
          feedItem.provider === "local"
            ? "Local"
            : installedProviderNames.get(feedItem.provider) || feedItem.provider;
        return {
          title: feedItem.title,
          poster: feedItem.poster,
          subtitle: feedItem.subtitle || providerName,
          ...(feedItem.kind === "provider"
            ? {
                aspectRatio: feedItem.aspectRatio,
                borderRadius: feedItem.borderRadius,
                cornerTag: feedItem.cornerTag,
              }
            : {}),
        };
      }
      const { providerLabel } = resolveAttachment(feedItem.item);
      return {
        title: feedItem.item.title,
        poster: feedItem.item.poster,
        subtitle: providerLabel || defaultExternalSubtitle(feedItem.item),
      };
    },
    [installedProviderNames, resolveAttachment],
  );

  const handleItemPress = useCallback(
    (feedItem: FeedItem) => {
      if (feedItem.kind === "library" || feedItem.kind === "provider") {
        openProviderContent(feedItem.link, feedItem.provider, feedItem.poster);
        return;
      }
      const { attachment } = resolveAttachment(feedItem.item);
      if (attachment) {
        openAttachedInfo(toExternalRouteContext(feedItem.item), attachment);
      } else {
        setMenuTarget(feedItem.item);
      }
    },
    [openAttachedInfo, openProviderContent, resolveAttachment],
  );

  const handleItemMenu = useCallback((feedItem: FeedItem) => {
    if (feedItem.kind === "library" || feedItem.kind === "provider") {
      setSaveDialogItem({
        title: feedItem.title,
        poster: feedItem.poster || "",
        link: feedItem.link,
        provider: feedItem.provider,
      });
      return;
    }
    setMenuTarget(feedItem.item);
  }, []);

  const hasOpenModal = Boolean(
    menuTarget || attachTarget || trackTarget || saveDialogItem || importLocalTarget,
  );

  return {
    getCardDisplay,
    handleItemPress,
    handleItemMenu,
    hasOpenModal,
    modalProps: {
      menuTarget,
      attachTarget,
      trackTarget,
      saveDialogItem,
      importLocalTarget,
      resolveAttachment,
      onCloseMenu: () => setMenuTarget(undefined),
      onChangeSource: (item: ExternalListRouteContext) => setAttachTarget(item),
      onCloseAttach: () => setAttachTarget(undefined),
      onOpenTitle: openAttachedInfo,
      onOpenSave: (item: WatchListItem) => setSaveDialogItem(item),
      onCloseSave: () => setSaveDialogItem(undefined),
      onOpenTrack: (item: ExternalListItem) => setTrackTarget(item),
      onCloseTrack: () => setTrackTarget(undefined),
      onStartImportLocal: (item: ExternalListRouteContext) => setImportLocalTarget(item),
      onCloseImportLocal: () => setImportLocalTarget(undefined),
      onManageProviders: () => navigate("/extensions"),
      onOpenTrackingSettings: (service?: string) =>
        navigate(service ? `/settings/tracking?tracker=${service}` : "/settings/tracking"),
    },
  };
}
