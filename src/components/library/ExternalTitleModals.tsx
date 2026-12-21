import React from "react";
import {
  canonicalAttachmentKeys,
  toExternalRouteContext,
  type ExternalItemAttachment,
  type ExternalListItem,
  type ExternalListRouteContext,
} from "../../lib/library/externalListTypes";
import { buildExternalTrackingTitle } from "../../lib/library/externalTitleHelpers";
import { localContentLink } from "../../lib/localContent/library";
import type { WatchListItem } from "../../lib/storage/WatchListStorage";
import useContentStore from "../../lib/zustand/contentStore";
import useExternalListStore, {
  linkExternalItemToTracker,
} from "../../lib/zustand/externalListStore";
import { supportsTrackerAccounts } from "../../lib/tracking/trackerAccounts";
import { isTauriRuntime } from "../../platform/host";
import { TrackingDialog } from "../tracking/TrackingDialog";
import { ExternalTitleAttachDialog } from "./ExternalTitleAttachDialog";
import { ExternalTitleMenuDialog } from "./ExternalTitleMenuDialog";
import { LibraryCollectionDialog } from "./LibraryCollectionDialog";
import { LocalContentDialog } from "./LocalContentDialog";

interface ExternalTitleModalsProps {
  menuTarget?: ExternalListItem;
  attachTarget?: ExternalListRouteContext;
  trackTarget?: ExternalListItem;
  saveDialogItem?: WatchListItem;
  importLocalTarget?: ExternalListRouteContext;
  resolveAttachment: (
    item: Pick<
      ExternalListRouteContext,
      "key" | "service" | "kind" | "remoteId" | "tmdbId" | "imdbId"
    >,
  ) => { attachment?: ExternalItemAttachment; providerLabel?: string };
  onCloseMenu: () => void;
  onChangeSource: (item: ExternalListRouteContext) => void;
  onCloseAttach: () => void;
  onOpenTitle: (item: ExternalListRouteContext, attachment: ExternalItemAttachment) => void;
  onOpenSave: (item: WatchListItem) => void;
  onCloseSave: () => void;
  onOpenTrack: (item: ExternalListItem) => void;
  onCloseTrack: () => void;
  onStartImportLocal: (item: ExternalListRouteContext) => void;
  onCloseImportLocal: () => void;
  onManageProviders: () => void;
  onOpenTrackingSettings: (service?: string) => void;
}

export const ExternalTitleModals: React.FC<ExternalTitleModalsProps> = ({
  menuTarget,
  attachTarget,
  trackTarget,
  saveDialogItem,
  importLocalTarget,
  resolveAttachment,
  onCloseMenu,
  onChangeSource,
  onCloseAttach,
  onOpenTitle,
  onOpenSave,
  onCloseSave,
  onOpenTrack,
  onCloseTrack,
  onStartImportLocal,
  onCloseImportLocal,
  onManageProviders,
  onOpenTrackingSettings,
}) => {
  const installedProviders = useContentStore((state) => state.installedProviders);
  const attachItem = useExternalListStore((state) => state.attachItem);
  const detachItem = useExternalListStore((state) => state.detachItem);

  const menuAttachment = menuTarget ? resolveAttachment(menuTarget) : {};
  const activeAttachment = attachTarget ? resolveAttachment(attachTarget) : {};
  const tracking = trackTarget ? buildExternalTrackingTitle(trackTarget) : undefined;

  const commitAttachment = (
    target: ExternalListRouteContext,
    draft: Omit<ExternalItemAttachment, "attachedAt">,
  ) => {
    attachItem(
      target.key,
      { ...draft, imported: target },
      canonicalAttachmentKeys(target),
    );
    void linkExternalItemToTracker(target, draft, installedProviders);
    onOpenTitle(target, { ...draft, attachedAt: Date.now() });
  };

  return (
    <>
      <ExternalTitleMenuDialog
        open={Boolean(menuTarget)}
        item={menuTarget}
        attachment={menuAttachment.attachment}
        providerLabel={menuAttachment.providerLabel}
        onClose={onCloseMenu}
        onOpenTitle={() => {
          if (menuTarget && menuAttachment.attachment) {
            onOpenTitle(toExternalRouteContext(menuTarget), menuAttachment.attachment);
          }
        }}
        onChangeSource={() => {
          if (menuTarget) onChangeSource(toExternalRouteContext(menuTarget));
        }}
        onSaveToLibrary={() => {
          if (menuTarget && menuAttachment.attachment) {
            onOpenSave({
              title: menuTarget.title,
              poster: menuAttachment.attachment.poster || menuTarget.poster || "",
              link: menuAttachment.attachment.link,
              provider: menuAttachment.attachment.provider,
            });
          }
        }}
        onTrack={() => {
          if (menuTarget) onOpenTrack(menuTarget);
        }}
        onRemoveAttachment={() => {
          if (menuTarget) {
            detachItem(menuTarget.key, canonicalAttachmentKeys(menuTarget));
          }
        }}
      />

      <ExternalTitleAttachDialog
        open={Boolean(attachTarget)}
        item={attachTarget}
        currentAttachment={activeAttachment.attachment}
        onClose={onCloseAttach}
        onImportLocalFolder={(target) => {
          onCloseAttach();
          onStartImportLocal(target);
        }}
        onManageProviders={onManageProviders}
        onAttach={(draft) => {
          if (!attachTarget) return;
          const target = attachTarget;
          onCloseAttach();
          commitAttachment(target, draft);
        }}
      />

      {supportsTrackerAccounts() && tracking && (
        <TrackingDialog
          open={Boolean(trackTarget)}
          title={tracking.title}
          artwork={{ poster: trackTarget?.poster, backdrop: trackTarget?.background }}
          preferredService={tracking.preferredService}
          onClose={onCloseTrack}
          onSetup={(service) => {
            onCloseTrack();
            onOpenTrackingSettings(service);
          }}
        />
      )}

      <LibraryCollectionDialog
        open={Boolean(saveDialogItem)}
        item={saveDialogItem}
        onOpenChange={(open) => {
          if (!open) onCloseSave();
        }}
      />

      {isTauriRuntime() && (
        <LocalContentDialog
          open={Boolean(importLocalTarget)}
          attachExternalItem={importLocalTarget}
          onOpenChange={(open) => {
            if (!open) onCloseImportLocal();
          }}
          onSavedTitles={(titles) => {
            const saved = titles[0];
            if (!importLocalTarget || !saved) return;
            const target = importLocalTarget;
            onCloseImportLocal();
            commitAttachment(target, {
              provider: "local",
              link: localContentLink(saved.id),
              title: saved.metadata?.title || saved.name,
              poster: saved.metadata?.poster || target.poster,
            });
          }}
        />
      )}
    </>
  );
};
