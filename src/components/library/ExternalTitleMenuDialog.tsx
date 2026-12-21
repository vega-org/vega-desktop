import React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  LuArrowLeftRight,
  LuBookmarkPlus,
  LuExternalLink,
  LuFilm,
  LuGlobe,
  LuLink2,
  LuListChecks,
  LuUnlink,
  LuX,
} from "react-icons/lu";
import {
  externalServiceLabel,
  type ExternalItemAttachment,
  type ExternalListItem,
} from "../../lib/library/externalListTypes";
import { safeExternalUrl } from "../../lib/library/externalTitleHelpers";
import { useDialogFocusBoundary } from "../../lib/hooks/useDialogFocusBoundary";
import { supportsTrackerAccounts } from "../../lib/tracking/trackerAccounts";
import { openExternalUrl } from "../../platform/externalLinks";
import { FocusableButton } from "../layout/FocusableButton";
import "./ExternalLibrary.css";

interface ExternalTitleMenuDialogProps {
  open: boolean;
  item?: ExternalListItem;
  attachment?: ExternalItemAttachment;
  providerLabel?: string;
  onClose: () => void;
  onOpenTitle: () => void;
  onChangeSource: () => void;
  onSaveToLibrary: () => void;
  onTrack: () => void;
  onRemoveAttachment: () => void;
}

export function buildExternalSummary(item: Pick<ExternalListItem, "kind" | "year" | "status" | "progress" | "totalEpisodes" | "rating">): string {
  const parts: string[] = [item.kind === "movie" ? "Movie" : "Series"];
  if (item.year) parts.push(String(item.year));
  if (item.status) parts.push(item.status);
  if (item.progress !== undefined) {
    parts.push(
      item.totalEpisodes ? `${item.progress}/${item.totalEpisodes} ep` : `${item.progress} ep`,
    );
  }
  if (item.rating) parts.push(`★ ${item.rating.toFixed(1)}`);
  return parts.join(" · ");
}

export const ExternalTitleMenuDialog: React.FC<ExternalTitleMenuDialogProps> = ({
  open,
  item,
  attachment,
  providerLabel,
  onClose,
  onOpenTitle,
  onChangeSource,
  onSaveToLibrary,
  onTrack,
  onRemoveAttachment,
}) => {
  const { ref, DialogFocusProvider } = useDialogFocusBoundary({
    isOpen: open && Boolean(item),
    focusKey: "EXTERNAL_TITLE_MENU_DIALOG",
    preferredChildFocusKey: "EXTERNAL_TITLE_MENU_PRIMARY",
  });

  if (!item) return null;
  const externalUrl = safeExternalUrl(item.url);
  const canTrack = supportsTrackerAccounts();

  return (
    <Dialog.Root open={open} onOpenChange={(value) => { if (!value) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="extensions-dialog-overlay" />
        <DialogFocusProvider>
          <Dialog.Content
            ref={ref as any}
            className="extensions-dialog-content external-dialog"
          >
            <div className="extensions-dialog-header">
              <Dialog.Title>{externalServiceLabel(item.service)}</Dialog.Title>
              <FocusableButton
                className="extensions-dialog-close"
                aria-label="Close title actions"
                onClick={onClose}
              >
                <LuX size={20} />
              </FocusableButton>
            </div>
            <Dialog.Description className="sr-only">
              Actions for {item.title}
            </Dialog.Description>

            <div className="external-title-summary">
              <span className="external-title-poster">
                {item.poster ? <img src={item.poster} alt="" /> : <LuFilm size={22} />}
              </span>
              <div className="external-title-copy">
                <h3>{item.title}</h3>
                {item.altTitle && <p>{item.altTitle}</p>}
                <p>{buildExternalSummary(item)}</p>
                {item.genres && item.genres.length > 0 && (
                  <p>{item.genres.slice(0, 3).join(" · ")}</p>
                )}
                {item.description && (
                  <p className="external-title-description">{item.description}</p>
                )}
                <span className={`external-status-pill${attachment ? " linked" : ""}`}>
                  {attachment ? `Linked to ${providerLabel || attachment.provider}` : "No linked source"}
                </span>
              </div>
            </div>

            <div className="external-action-list">
              {attachment ? (
                <>
                  <FocusableButton
                    focusKey="EXTERNAL_TITLE_MENU_PRIMARY"
                    className="external-action-row primary"
                    onClick={() => { onClose(); onOpenTitle(); }}
                  >
                    <LuExternalLink size={18} />
                    <span>Open title</span>
                  </FocusableButton>
                  <FocusableButton
                    className="external-action-row"
                    onClick={() => { onClose(); onChangeSource(); }}
                  >
                    <LuArrowLeftRight size={18} />
                    <span>Change linked source</span>
                  </FocusableButton>
                  <FocusableButton
                    className="external-action-row"
                    onClick={() => { onClose(); onSaveToLibrary(); }}
                  >
                    <LuBookmarkPlus size={18} />
                    <span>Save to Vega Library</span>
                  </FocusableButton>
                </>
              ) : (
                <FocusableButton
                  focusKey="EXTERNAL_TITLE_MENU_PRIMARY"
                  className="external-action-row primary"
                  onClick={() => { onClose(); onChangeSource(); }}
                >
                  <LuLink2 size={18} />
                  <span>Link source</span>
                </FocusableButton>
              )}

              {canTrack && (
                <FocusableButton
                  className="external-action-row"
                  onClick={() => { onClose(); onTrack(); }}
                >
                  <LuListChecks size={18} />
                  <span>Track</span>
                </FocusableButton>
              )}

              {externalUrl && (
                <FocusableButton
                  className="external-action-row"
                  onClick={() => {
                    onClose();
                    void openExternalUrl(externalUrl).catch(() => {});
                  }}
                >
                  <LuGlobe size={18} />
                  <span>Open on {externalServiceLabel(item.service)}</span>
                </FocusableButton>
              )}

              {attachment && (
                <FocusableButton
                  className="external-action-row danger"
                  onClick={() => { onClose(); onRemoveAttachment(); }}
                >
                  <LuUnlink size={18} />
                  <span>Remove linked source</span>
                </FocusableButton>
              )}
            </div>
          </Dialog.Content>
        </DialogFocusProvider>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
