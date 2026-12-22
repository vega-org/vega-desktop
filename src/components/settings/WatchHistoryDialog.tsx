import React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { LuTrash2 as Trash2, LuX as X } from "react-icons/lu";
import { useDialogFocusBoundary } from "../../lib/hooks/useDialogFocusBoundary";
import { usePagedWatchHistory } from "../../lib/hooks/usePagedWatchHistory";
import { FocusableButton } from "../layout/FocusableButton";
import "./BackupExportDialog.css";

interface WatchHistoryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  restoreFocusKey?: string;
}

function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return "";
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function formatDate(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  try {
    return new Date(ms).toLocaleDateString();
  } catch {
    return "";
  }
}

export const WatchHistoryDialog: React.FC<WatchHistoryDialogProps> = ({
  open,
  onOpenChange,
  restoreFocusKey = "SETTINGS_WATCH_HISTORY",
}) => {
  const { items, totalCount, isLoading, isLoadingMore, hasMore, error, loadMore, removeEntry } =
    usePagedWatchHistory(50, open);

  const { ref, DialogFocusProvider } = useDialogFocusBoundary({
    isOpen: open,
    focusKey: "WATCH_HISTORY_DIALOG",
    preferredChildFocusKey: "WATCH_HISTORY_CLOSE",
    restoreFocusKey,
  });

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="extensions-dialog-overlay" />
        <DialogFocusProvider>
          <Dialog.Content
            ref={ref as any}
            className="extensions-dialog-content backup-export-dialog backup-import-dialog"
            onOpenAutoFocus={(event) => event.preventDefault()}
          >
            <div className="extensions-dialog-header">
              <Dialog.Title>Watch History ({totalCount})</Dialog.Title>
              <FocusableButton
                className="extensions-dialog-close"
                focusKey="WATCH_HISTORY_CLOSE"
                onClick={() => onOpenChange(false)}
                aria-label="Close watch history"
              >
                <X size={20} />
              </FocusableButton>
            </div>
            <Dialog.Description>
              Full watch history retained in local SQLite storage.
            </Dialog.Description>

            {error && <p className="backup-export-warning">{error}</p>}

            <div className="backup-export-list" style={{ maxHeight: "420px" }}>
              {isLoading && items.length === 0 ? (
                <div className="backup-export-row">
                  <div className="backup-export-row-info">
                    <p>Loading watch history...</p>
                  </div>
                </div>
              ) : items.length === 0 ? (
                <div className="backup-export-row">
                  <div className="backup-export-row-info">
                    <p>No watch history recorded yet.</p>
                  </div>
                </div>
              ) : (
                items.map((item) => {
                  const pos = formatDuration(item.positionMs);
                  const dur = formatDuration(item.durationMs);
                  const progressLabel = pos && dur ? `${pos} / ${dur}` : pos || "";
                  const dateLabel = formatDate(item.lastPlayedMs);
                  const meta = [item.episodeTitle, progressLabel, dateLabel]
                    .filter(Boolean)
                    .join(" • ");
                  return (
                    <div key={item.entryKey} className="backup-export-row">
                      <div className="backup-export-row-info">
                        <h3>{item.title}</h3>
                        {meta && <p>{meta}</p>}
                      </div>
                      <FocusableButton
                        className="theme-toggle-btn"
                        aria-label={`Remove ${item.title} from watch history`}
                        onClick={() => void removeEntry(item)}
                      >
                        <Trash2 size={15} />
                      </FocusableButton>
                    </div>
                  );
                })
              )}
            </div>

            <div className="extensions-dialog-actions">
              {hasMore && (
                <FocusableButton
                  className="dialog-text-button"
                  disabled={isLoadingMore}
                  onClick={() => void loadMore()}
                >
                  {isLoadingMore ? "Loading..." : "Load more"}
                </FocusableButton>
              )}
              <FocusableButton
                className="dialog-primary-button"
                onClick={() => onOpenChange(false)}
              >
                Close
              </FocusableButton>
            </div>
          </Dialog.Content>
        </DialogFocusProvider>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
