import React, { useEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  LuArrowDown,
  LuArrowUp,
  LuCopy,
  LuEye,
  LuEyeOff,
  LuGripVertical,
  LuPencil,
  LuPlus,
  LuSlidersHorizontal,
  LuTrash2,
  LuX,
} from "react-icons/lu";
import {
  feedCatalogSourceLabel,
  type FeedCatalog,
} from "../../lib/feed/feedTypes";
import { useDialogFocusBoundary } from "../../lib/hooks/useDialogFocusBoundary";
import useFeedStore from "../../lib/zustand/feedStore";
import { FocusableButton } from "../layout/FocusableButton";
import { Switch } from "../ui/switch";
import { FeedServiceBadge } from "./FeedServiceBadge";

interface ManageFeedDialogProps {
  open: boolean;
  onOpenAddCatalog: () => void;
  onEditCatalog: (catalog: FeedCatalog) => void;
  onClose: () => void;
}

export const ManageFeedDialog: React.FC<ManageFeedDialogProps> = ({
  open,
  onOpenAddCatalog,
  onEditCatalog,
  onClose,
}) => {
  const { ref, DialogFocusProvider } = useDialogFocusBoundary({
    isOpen: open,
    focusKey: "FEED_MANAGE_DIALOG",
  });

  const catalogs = useFeedStore((state) => state.catalogs);
  const showHero = useFeedStore((state) => state.showHero);
  const showSearch = useFeedStore((state) => state.showSearch);
  const setShowHero = useFeedStore((state) => state.setShowHero);
  const setShowSearch = useFeedStore((state) => state.setShowSearch);
  const renameCatalog = useFeedStore((state) => state.renameCatalog);
  const duplicateCatalog = useFeedStore((state) => state.duplicateCatalog);
  const toggleCatalogHidden = useFeedStore((state) => state.toggleCatalogHidden);
  const removeCatalog = useFeedStore((state) => state.removeCatalog);
  const moveCatalog = useFeedStore((state) => state.moveCatalog);
  const reorderCatalogs = useFeedStore((state) => state.reorderCatalogs);
  const restoreDefaults = useFeedStore((state) => state.restoreDefaults);

  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [confirmRestore, setConfirmRestore] = useState(false);

  useEffect(() => {
    if (!open) {
      setDragIndex(null);
      setRenamingId(null);
      setRenameValue("");
      setConfirmRestore(false);
    }
  }, [open]);

  const handleDropOn = (targetIndex: number) => {
    if (dragIndex === null || dragIndex === targetIndex) {
      setDragIndex(null);
      return;
    }
    const next = [...catalogs];
    const [moved] = next.splice(dragIndex, 1);
    next.splice(targetIndex, 0, moved);
    reorderCatalogs(next.map((item) => item.id));
    setDragIndex(null);
  };

  const commitRename = (id: string) => {
    if (renameValue.trim()) renameCatalog(id, renameValue);
    setRenamingId(null);
    setRenameValue("");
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
              <Dialog.Title>Manage catalogs</Dialog.Title>
              <FocusableButton
                className="extensions-dialog-close"
                aria-label="Close manage catalogs"
                onClick={onClose}
              >
                <LuX size={20} />
              </FocusableButton>
            </div>

            <div className="feed-dialog-scroll">
              <div className="feed-toggle-card">
                <div className="feed-toggle-row">
                  <div className="feed-toggle-copy">
                    <strong>Show hero</strong>
                    <span>Featured banner above your catalogs</span>
                  </div>
                  <Switch
                    checked={showHero}
                    onCheckedChange={setShowHero}
                    aria-label="Show hero"
                  />
                </div>
                <div className="feed-toggle-row">
                  <div className="feed-toggle-copy">
                    <strong>Show search</strong>
                    <span>Search TMDB directly from Feed</span>
                  </div>
                  <Switch
                    checked={showSearch}
                    onCheckedChange={setShowSearch}
                    aria-label="Show search"
                  />
                </div>
              </div>

              {confirmRestore ? (
                <div className="feed-confirm-card">
                  <strong>Restore default catalogs?</strong>
                  <p>
                    Adds back any removed TMDB defaults and unhides hidden
                    defaults. Your custom catalogs stay untouched.
                  </p>
                  <div className="feed-confirm-actions">
                    <FocusableButton
                      className="feed-btn"
                      onClick={() => setConfirmRestore(false)}
                    >
                      Cancel
                    </FocusableButton>
                    <FocusableButton
                      className="feed-btn feed-btn-primary"
                      onClick={() => {
                        restoreDefaults();
                        setConfirmRestore(false);
                      }}
                    >
                      Restore defaults
                    </FocusableButton>
                  </div>
                </div>
              ) : catalogs.length === 0 ? (
                <div className="feed-confirm-card">
                  <strong>No catalogs in Feed</strong>
                  <p>Add a catalog or restore TMDB defaults below.</p>
                </div>
              ) : (
                <div className="feed-manage-list">
                  {catalogs.map((catalog, index) => (
                    <div
                      key={catalog.id}
                      className={`feed-manage-row ${catalog.hidden ? "is-hidden" : ""} ${dragIndex === index ? "is-dragging" : ""}`}
                      draggable={renamingId !== catalog.id}
                      onDragStart={() => setDragIndex(index)}
                      onDragOver={(event) => event.preventDefault()}
                      onDrop={() => handleDropOn(index)}
                      onDragEnd={() => setDragIndex(null)}
                    >
                      <span className="feed-drag-handle" aria-hidden="true">
                        <LuGripVertical size={16} />
                      </span>
                      <FeedServiceBadge service={catalog.service} catalog={catalog} size={18} />
                      <div className="feed-manage-copy">
                        {renamingId === catalog.id ? (
                          <div className="feed-inline-input-row">
                            <input
                              type="text"
                              className="feed-field-input"
                              style={{ height: 32 }}
                              aria-label="New catalog name"
                              value={renameValue}
                              autoFocus
                              onChange={(event) => setRenameValue(event.target.value)}
                              onKeyDown={(event) => {
                                if (event.key === "Enter") commitRename(catalog.id);
                                if (event.key === "Escape") setRenamingId(null);
                              }}
                            />
                            <FocusableButton
                              className="feed-btn feed-btn-primary"
                              style={{ height: 32, padding: "0 10px" }}
                              onClick={() => commitRename(catalog.id)}
                            >
                              Save
                            </FocusableButton>
                          </div>
                        ) : (
                          <>
                            <div className="feed-manage-name" title={catalog.name}>
                              {catalog.name}
                            </div>
                            <div className="feed-manage-meta">
                              {feedCatalogSourceLabel(catalog)}
                              {catalog.hidden ? " · Hidden" : ""}
                            </div>
                          </>
                        )}
                      </div>
                      {renamingId !== catalog.id && (
                        <div className="feed-manage-actions">
                          <FocusableButton
                            className="feed-icon-btn"
                            aria-label={`Move ${catalog.name} up`}
                            disabled={index === 0}
                            onClick={() => moveCatalog(index, index - 1)}
                          >
                            <LuArrowUp size={15} />
                          </FocusableButton>
                          <FocusableButton
                            className="feed-icon-btn"
                            aria-label={`Move ${catalog.name} down`}
                            disabled={index === catalogs.length - 1}
                            onClick={() => moveCatalog(index, index + 1)}
                          >
                            <LuArrowDown size={15} />
                          </FocusableButton>
                          <FocusableButton
                            className="feed-icon-btn"
                            aria-label={`Rename ${catalog.name}`}
                            onClick={() => {
                              setRenamingId(catalog.id);
                              setRenameValue(catalog.name);
                            }}
                          >
                            <LuPencil size={15} />
                          </FocusableButton>
                          <FocusableButton
                            className="feed-icon-btn"
                            aria-label={`Edit ${catalog.name} filters`}
                            onClick={() => {
                              onClose();
                              onEditCatalog(catalog);
                            }}
                          >
                            <LuSlidersHorizontal size={15} />
                          </FocusableButton>
                          <FocusableButton
                            className="feed-icon-btn"
                            aria-label={`Duplicate ${catalog.name}`}
                            onClick={() => duplicateCatalog(catalog.id)}
                          >
                            <LuCopy size={15} />
                          </FocusableButton>
                          <FocusableButton
                            className="feed-icon-btn"
                            aria-label={
                              catalog.hidden
                                ? `Show ${catalog.name}`
                                : `Hide ${catalog.name}`
                            }
                            onClick={() => toggleCatalogHidden(catalog.id)}
                          >
                            {catalog.hidden ? (
                              <LuEye size={15} />
                            ) : (
                              <LuEyeOff size={15} />
                            )}
                          </FocusableButton>
                          <FocusableButton
                            className="feed-icon-btn danger"
                            aria-label={`Remove ${catalog.name}`}
                            onClick={() => removeCatalog(catalog.id)}
                          >
                            <LuTrash2 size={15} />
                          </FocusableButton>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="feed-dialog-footer" style={{ justifyContent: "space-between" }}>
              <FocusableButton
                className="feed-btn"
                onClick={() => setConfirmRestore(true)}
              >
                Restore defaults
              </FocusableButton>
              <FocusableButton
                className="feed-btn feed-btn-primary"
                onClick={() => {
                  onClose();
                  onOpenAddCatalog();
                }}
              >
                <LuPlus size={16} aria-hidden="true" />
                <span>Add catalog</span>
              </FocusableButton>
            </div>
          </Dialog.Content>
        </DialogFocusProvider>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
