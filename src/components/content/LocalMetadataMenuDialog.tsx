import { useState, type CSSProperties } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  LuArrowLeftRight,
  LuGlobe,
  LuPencil,
  LuRefreshCw,
  LuRotateCcw,
  LuTrash2,
  LuUnlink,
  LuX,
} from "react-icons/lu";
import { useDialogFocusBoundary } from "../../lib/hooks/useDialogFocusBoundary";
import type { LocalTitle } from "../../lib/localContent/model";
import useLocalContentStore from "../../lib/zustand/localContentStore";
import { ConfirmActionDialog } from "../extensions/ConfirmActionDialog";
import { FocusableButton } from "../layout/FocusableButton";
import { LocalContentDialog } from "../library/LocalContentDialog";
import "../library/ExternalLibrary.css";

interface LocalMetadataMenuDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: LocalTitle;
  themeStyle?: CSSProperties;
  rescanning?: boolean;
  onRescan?: () => void;
  externalServiceLabel?: string;
  onOpenExternal?: () => void;
  onChangeLinkedSource?: () => void;
  onUnlinkSource?: () => void;
  onForget: () => void;
}

export function LocalMetadataMenuDialog({
  open,
  onOpenChange,
  title,
  themeStyle,
  rescanning = false,
  onRescan,
  externalServiceLabel,
  onOpenExternal,
  onChangeLinkedSource,
  onUnlinkSource,
  onForget,
}: LocalMetadataMenuDialogProps) {
  const [editing, setEditing] = useState(false);
  const [confirmForget, setConfirmForget] = useState(false);

  const { ref, DialogFocusProvider } = useDialogFocusBoundary({
    isOpen: open,
    focusKey: "LOCAL_METADATA_MENU_DIALOG",
  });

  const resetToFilenames = () => {
    const latest = useLocalContentStore
      .getState()
      .titles.find((item) => item.id === title.id);
    if (latest) {
      useLocalContentStore
        .getState()
        .saveTitles([{ ...latest, metadata: undefined, useMetadataTitles: false }]);
    }
    onOpenChange(false);
  };

  return (
    <>
      <Dialog.Root open={open} onOpenChange={onOpenChange}>
        <Dialog.Portal>
          <Dialog.Overlay className="extensions-dialog-overlay" />
          <DialogFocusProvider>
            <Dialog.Content
              ref={ref as any}
              className="extensions-dialog-content external-dialog"
              style={themeStyle}
            >
              <div className="extensions-dialog-header">
                <Dialog.Title>Local title options</Dialog.Title>
                <FocusableButton
                  className="extensions-dialog-close"
                  aria-label="Close options"
                  onClick={() => onOpenChange(false)}
                >
                  <LuX size={20} />
                </FocusableButton>
              </div>
              <Dialog.Description className="local-content-hint">
                {title.folderUri}
              </Dialog.Description>

              <div className="external-action-list">
                <FocusableButton
                  className="external-action-row"
                  onClick={() => {
                    onOpenChange(false);
                    setEditing(true);
                  }}
                >
                  <LuPencil size={17} /> <span>Edit metadata</span>
                </FocusableButton>

                {onRescan && (
                  <FocusableButton
                    className="external-action-row"
                    disabled={rescanning}
                    onClick={() => {
                      onOpenChange(false);
                      onRescan();
                    }}
                  >
                    <LuRefreshCw size={17} className={rescanning ? "spin" : undefined} />
                    <span>{rescanning ? "Rescanning…" : "Rescan folder"}</span>
                  </FocusableButton>
                )}

                {title.metadata && (
                  <FocusableButton className="external-action-row" onClick={resetToFilenames}>
                    <LuRotateCcw size={17} /> <span>Use folder and file names</span>
                  </FocusableButton>
                )}

                {onOpenExternal && externalServiceLabel && (
                  <FocusableButton
                    className="external-action-row"
                    onClick={() => {
                      onOpenChange(false);
                      onOpenExternal();
                    }}
                  >
                    <LuGlobe size={17} /> <span>Open on {externalServiceLabel}</span>
                  </FocusableButton>
                )}

                {onChangeLinkedSource && (
                  <FocusableButton
                    className="external-action-row"
                    onClick={() => {
                      onOpenChange(false);
                      onChangeLinkedSource();
                    }}
                  >
                    <LuArrowLeftRight size={17} /> <span>Change linked source</span>
                  </FocusableButton>
                )}

                {onUnlinkSource && (
                  <FocusableButton
                    className="external-action-row danger"
                    onClick={() => {
                      onOpenChange(false);
                      onUnlinkSource();
                    }}
                  >
                    <LuUnlink size={17} /> <span>Unlink source</span>
                  </FocusableButton>
                )}

                <FocusableButton
                  className="external-action-row danger"
                  onClick={() => {
                    onOpenChange(false);
                    setConfirmForget(true);
                  }}
                >
                  <LuTrash2 size={17} /> <span>Forget from Vega</span>
                </FocusableButton>
              </div>
            </Dialog.Content>
          </DialogFocusProvider>
        </Dialog.Portal>
      </Dialog.Root>

      <LocalContentDialog
        open={editing}
        onOpenChange={setEditing}
        title={title}
        themeStyle={themeStyle}
      />

      <ConfirmActionDialog
        open={confirmForget}
        onOpenChange={setConfirmForget}
        title="Forget from Vega?"
        description={`Remove ${title.metadata?.title || title.name} from Vega, including saved progress, metadata, and links? Your video files on disk and online lists will stay untouched.`}
        confirmLabel="Forget"
        focusKeyPrefix="FORGET_LOCAL_TITLE"
        onConfirm={() => {
          setConfirmForget(false);
          onForget();
        }}
      />
    </>
  );
}
