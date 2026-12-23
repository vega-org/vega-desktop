import React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { LuBlocks as Blocks, LuCheck as Check, LuLock as Lock, LuTrash2 as Trash2, LuX as X } from "react-icons/lu";
import { FocusableButton } from "../layout/FocusableButton";
import { useDialogFocusBoundary } from "../../lib/hooks/useDialogFocusBoundary";
import { ProviderSource } from "../../lib/storage/extensionStorage";
import { getProviderSourceDisplayName } from "../../lib/providers/providerSources";
import { sourceTokenStorage } from "../../lib/storage/sourceTokenStorage";

interface SourcePickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sources: ProviderSource[];
  selectedAuthors: string[];
  onApplySelection: (authors: string[]) => void;
  onRequestRemoveSource: (source: ProviderSource) => void;
  restoreFocusKey?: string;
}

export const SourcePickerDialog: React.FC<SourcePickerDialogProps> = ({
  open,
  onOpenChange,
  sources,
  selectedAuthors,
  onApplySelection,
  onRequestRemoveSource,
  restoreFocusKey = "EXTENSIONS_SOURCE_PICKER",
}) => {
  const [draft, setDraft] = React.useState<string[] | null>(null);
  React.useEffect(() => {
    if (!open) setDraft(null);
  }, [open]);
  const selection = draft ?? selectedAuthors;
  const preferredSource = selectedAuthors[0] ?? sources[0]?.author;
  const preferredKey = preferredSource
    ? `SOURCE_PICKER_ITEM_${preferredSource}`
    : "SOURCE_PICKER_CLOSE";

  const { ref, DialogFocusProvider } = useDialogFocusBoundary({
    isOpen: open,
    focusKey: "SOURCE_PICKER_DIALOG",
    preferredChildFocusKey: preferredKey,
    restoreFocusKey,
  });

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="extensions-dialog-overlay" />
        <DialogFocusProvider>
          <Dialog.Content
            ref={ref as any}
            className="extensions-dialog-content"
            onOpenAutoFocus={(e) => {
              e.preventDefault();
            }}
          >
            <div className="extensions-dialog-header">
              <div>
                <Dialog.Title>Provider sources</Dialog.Title>
                <Dialog.Description>
                  Choose which sources to browse.
                </Dialog.Description>
              </div>
              <Dialog.Close asChild>
                <FocusableButton
                  focusKey="SOURCE_PICKER_CLOSE"
                  className="extensions-dialog-close"
                  aria-label="Close"
                >
                  <X size={20} />
                </FocusableButton>
              </Dialog.Close>
            </div>

            <div className="source-picker-list">
              {sources.map((source) => {
                const selected = selection.includes(source.author);
                const displayName = getProviderSourceDisplayName(source);
                return (
                  <div
                    className={`source-picker-item${selected ? " selected" : ""}`}
                    key={source.author}
                  >
                    <FocusableButton
                      className="source-picker-main"
                      aria-pressed={selected}
                      onClick={() => setDraft(selected
                        ? selection.filter(author => author !== source.author)
                        : [...selection, source.author])}
                      focusKey={`SOURCE_PICKER_ITEM_${source.author}`}
                    >
                      <span className="source-picker-badge">
                        <Blocks size={19} />
                      </span>
                      <div className="source-picker-copy">
                        <strong>
                          {displayName}
                          {sourceTokenStorage.has(source.author) && (
                            <Lock
                              size={13}
                              className="source-picker-lock"
                              aria-label="Private source"
                            />
                          )}
                        </strong>
                        <small title={source.url}>{source.url}</small>
                      </div>
                      {selected && <Check size={20} />}
                    </FocusableButton>
                    <FocusableButton
                      className="source-picker-remove"
                      focusKey={`SOURCE_PICKER_REMOVE_${source.author}`}
                      onClick={() => onRequestRemoveSource(source)}
                      title={`Remove ${displayName}`}
                      aria-label={`Remove ${displayName}`}
                    >
                      <Trash2 size={18} />
                    </FocusableButton>
                  </div>
                );
              })}
            </div>
            <div className="source-picker-actions">
              <FocusableButton
                className="dialog-primary-button"
                focusKey="SOURCE_PICKER_APPLY"
                onClick={() => {
                  onApplySelection(selection.filter(author => sources.some(source => source.author === author)));
                  onOpenChange(false);
                }}
              >
                Apply
              </FocusableButton>
            </div>
          </Dialog.Content>
        </DialogFocusProvider>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
