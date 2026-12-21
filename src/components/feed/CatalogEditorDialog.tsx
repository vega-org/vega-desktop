import React, { useEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { LuX } from "react-icons/lu";
import {
  feedServiceLabel,
  normalizeFeedFilters,
  type FeedCatalog,
  type FeedCatalogDraft,
  type FeedCatalogFilters,
  type FeedCatalogSource,
  type FeedService,
} from "../../lib/feed/feedTypes";
import { useDialogFocusBoundary } from "../../lib/hooks/useDialogFocusBoundary";
import { FocusableButton } from "../layout/FocusableButton";
import { Spinner } from "../ui/spinner";
import type { AddCatalogDbService } from "./addCatalogHelpers";
import { CatalogFilterControls } from "./CatalogFilterControls";
import {
  CatalogPublicImportSection,
  resolvePublicCatalogDraft,
} from "./CatalogPublicImportSection";
import { FeedServiceBadge } from "./FeedServiceBadge";

interface CatalogEditorDialogProps {
  open: boolean;
  editingCatalog?: FeedCatalog;
  draft?: FeedCatalogDraft;
  publicImportService?: AddCatalogDbService;
  onSaveEdit: (
    catalogId: string,
    patch: { name: string; filters?: FeedCatalogFilters },
  ) => void;
  onSaveNew: (draft: FeedCatalogDraft) => void;
  onClose: () => void;
}

export const CatalogEditorDialog: React.FC<CatalogEditorDialogProps> = ({
  open,
  editingCatalog,
  draft,
  publicImportService,
  onSaveEdit,
  onSaveNew,
  onClose,
}) => {
  const { ref, DialogFocusProvider } = useDialogFocusBoundary({
    isOpen: open,
    focusKey: "FEED_CATALOG_EDITOR_DIALOG",
  });

  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [filters, setFilters] = useState<FeedCatalogFilters>({});
  const [publicInput, setPublicInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setError("");
    setBusy(false);
    setPublicInput("");
    setNameTouched(false);
    if (editingCatalog) {
      setName(editingCatalog.name);
      setFilters(editingCatalog.filters ?? {});
    } else if (draft) {
      setName(draft.name);
      setFilters(draft.filters ?? {});
    } else if (publicImportService) {
      setName("");
      setFilters({});
    }
  }, [open, editingCatalog, draft, publicImportService]);

  const activeService: FeedService | undefined =
    editingCatalog?.service ?? draft?.service ?? publicImportService;
  const activeSource: FeedCatalogSource | undefined =
    editingCatalog?.source ?? draft?.source;

  if (!activeService) return null;

  const isPublicImport = Boolean(publicImportService && !editingCatalog && !draft);

  const handleSave = () => {
    if (busy) return;
    setError("");

    if (editingCatalog) {
      const trimmed = name.trim();
      if (!trimmed) {
        setError("Enter a catalog name.");
        return;
      }
      onSaveEdit(editingCatalog.id, {
        name: trimmed,
        filters: normalizeFeedFilters(filters),
      });
      onClose();
      return;
    }

    if (draft) {
      const trimmed = name.trim();
      if (!trimmed) {
        setError("Enter a catalog name.");
        return;
      }
      onSaveNew({
        ...draft,
        name: trimmed,
        filters: normalizeFeedFilters(filters),
      });
      onClose();
      return;
    }

    if (!publicImportService) return;
    const raw = publicInput.trim();
    if (!raw) {
      setError("Enter a public list URL, ID or username.");
      return;
    }

    setBusy(true);
    resolvePublicCatalogDraft(publicImportService, raw, name)
      .then((resolved) => {
        onSaveNew(resolved);
        onClose();
      })
      .catch((err) => {
        setError(
          err instanceof Error ? err.message : "Could not load public list.",
        );
      })
      .finally(() => setBusy(false));
  };

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="extensions-dialog-overlay" />
        <DialogFocusProvider>
          <Dialog.Content
            ref={ref as any}
            className="extensions-dialog-content feed-dialog"
          >
            <div className="extensions-dialog-header">
              <div className="feed-inline-input-row">
                <FeedServiceBadge
                  service={activeService}
                  catalog={editingCatalog ?? draft}
                  size={20}
                />
                <Dialog.Title>
                  {editingCatalog
                    ? "Edit catalog"
                    : isPublicImport
                      ? `Import ${feedServiceLabel(activeService)} list`
                      : "Customize catalog"}
                </Dialog.Title>
              </div>
              <FocusableButton
                className="extensions-dialog-close"
                aria-label="Close catalog editor"
                onClick={onClose}
              >
                <LuX size={20} />
              </FocusableButton>
            </div>

            <div className="feed-dialog-scroll">
              {isPublicImport && publicImportService && (
                <CatalogPublicImportSection
                  service={publicImportService}
                  value={publicInput}
                  busy={busy}
                  canAutoFillName={!nameTouched && !name.trim()}
                  onChangeText={setPublicInput}
                  onAutoFillName={setName}
                  onBusyChange={setBusy}
                  onError={setError}
                />
              )}

              <div className="feed-option-group">
                <p className="feed-option-label">Catalog name</p>
                <input
                  type="text"
                  className="feed-field-input"
                  aria-label="Catalog name"
                  placeholder={
                    isPublicImport ? "Optional custom name" : "Enter catalog name"
                  }
                  value={name}
                  onChange={(event) => {
                    setNameTouched(true);
                    setName(event.target.value);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") handleSave();
                  }}
                />
              </div>

              {activeSource && (
                <CatalogFilterControls
                  service={activeService}
                  source={activeSource}
                  filters={filters}
                  onChange={setFilters}
                />
              )}

              {error && (
                <p className="feed-error-text" role="alert">
                  {error}
                </p>
              )}
            </div>

            <div className="feed-dialog-footer">
              <FocusableButton className="feed-btn" onClick={onClose}>
                Cancel
              </FocusableButton>
              <FocusableButton
                className="feed-btn feed-btn-primary"
                disabled={busy}
                onClick={handleSave}
              >
                {busy && <Spinner size={14} label="Loading list" />}
                <span>{editingCatalog ? "Save" : "Add catalog"}</span>
              </FocusableButton>
            </div>
          </Dialog.Content>
        </DialogFocusProvider>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
