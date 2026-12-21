import React, { useEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { LuX as X } from "react-icons/lu";
import {
  describeBackupSections,
  type BackupImportInspection,
  type BackupImportModes,
  type BackupRestoreMode,
  type VegaBackup,
} from "../../lib/backup";
import { useDialogFocusBoundary } from "../../lib/hooks/useDialogFocusBoundary";
import { FocusableButton } from "../layout/FocusableButton";
import "./BackupExportDialog.css";

interface BackupImportDialogProps {
  open: boolean;
  backup: VegaBackup | null;
  inspection: BackupImportInspection | null;
  busy?: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (modes: BackupImportModes) => void;
  restoreFocusKey?: string;
}

const createInitialModes = (
  inspection: BackupImportInspection | null,
): BackupImportModes => {
  if (!inspection) return {};
  const modes: BackupImportModes = {};
  for (const section of inspection.sections) {
    modes[section.key] = section.hasExisting ? "merge" : "replace";
  }
  return modes;
};

export const BackupImportDialog: React.FC<BackupImportDialogProps> = ({
  open,
  backup,
  inspection,
  busy = false,
  onOpenChange,
  onConfirm,
  restoreFocusKey = "SETTINGS_BACKUP_IMPORT",
}) => {
  const [modes, setModes] = useState<BackupImportModes>(() =>
    createInitialModes(inspection),
  );

  useEffect(() => {
    if (open) {
      setModes(createInitialModes(inspection));
    }
  }, [open, inspection]);

  const conflictingSections =
    inspection?.sections.filter((section) => section.hasExisting) || [];
  const hasMultipleConflicts = conflictingSections.length > 1;

  const isAllMode = (target: BackupRestoreMode): boolean =>
    conflictingSections.length > 0 &&
    conflictingSections.every((section) => (modes[section.key] ?? "merge") === target);

  const applyModeToAll = (target: BackupRestoreMode) => {
    setModes((prev) => {
      const next = { ...prev };
      for (const section of conflictingSections) {
        next[section.key] = target;
      }
      return next;
    });
  };

  const { ref, DialogFocusProvider } = useDialogFocusBoundary({
    isOpen: open,
    focusKey: "BACKUP_IMPORT_DIALOG",
    preferredChildFocusKey: "BACKUP_IMPORT_CONFIRM",
    restoreFocusKey,
  });

  if (!backup || !inspection) {
    return null;
  }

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
              <Dialog.Title>
                {inspection.hasAnyConflict ? "Restore backup" : "Restore backup?"}
              </Dialog.Title>
              <FocusableButton
                className="extensions-dialog-close"
                focusKey="BACKUP_IMPORT_CLOSE"
                onClick={() => onOpenChange(false)}
                aria-label="Close restore options"
              >
                <X size={20} />
              </FocusableButton>
            </div>
            <Dialog.Description>
              {inspection.hasAnyConflict
                ? "Existing data was found. Choose Merge to combine with your existing data, or Override to replace it. Vega will reload after restoring."
                : `This restores ${describeBackupSections(backup)}. Sections absent from the backup stay unchanged. Vega will reload after restoring.`}
            </Dialog.Description>

            {hasMultipleConflicts && (
              <div className="backup-import-bulk-bar">
                <span className="backup-import-bulk-label">
                  Apply to all existing sections
                </span>
                <div className="theme-toggle-group">
                  <FocusableButton
                    className={`theme-toggle-btn ${isAllMode("merge") ? "active" : ""}`}
                    focusKey="BACKUP_IMPORT_MERGE_ALL"
                    aria-pressed={isAllMode("merge")}
                    onClick={() => applyModeToAll("merge")}
                  >
                    Merge all
                  </FocusableButton>
                  <FocusableButton
                    className={`theme-toggle-btn ${isAllMode("replace") ? "active" : ""}`}
                    focusKey="BACKUP_IMPORT_OVERRIDE_ALL"
                    aria-pressed={isAllMode("replace")}
                    onClick={() => applyModeToAll("replace")}
                  >
                    Override all
                  </FocusableButton>
                </div>
              </div>
            )}

            <div className="backup-export-list">
              {inspection.sections.map((section) => {
                const mode = modes[section.key] ?? (section.hasExisting ? "merge" : "replace");
                return (
                  <div key={section.key} className="backup-export-row backup-import-row">
                    <div className="backup-export-row-info">
                      <div className="backup-import-row-title">
                        <h3>{section.title}</h3>
                        <span className="backup-import-count">
                          {section.hasExisting
                            ? `${section.existingLabel ?? `${section.existingCount} existing`} / ${section.backupLabel ?? `${section.backupCount} in backup`}`
                            : section.backupLabel ?? `${section.backupCount} in backup`}
                        </span>
                      </div>
                      <p>
                        {section.hasExisting
                          ? mode === "merge"
                            ? "Keep existing items and combine with backup"
                            : "Replace existing items with this backup"
                          : section.description}
                      </p>
                    </div>

                    {section.hasExisting ? (
                      <div className="theme-toggle-group" role="group" aria-label={`${section.title} import mode`}>
                        <FocusableButton
                          className={`theme-toggle-btn ${mode === "merge" ? "active" : ""}`}
                          focusKey={`BACKUP_IMPORT_${section.key.toUpperCase()}_MERGE`}
                          aria-pressed={mode === "merge"}
                          onClick={() =>
                            setModes((prev) => ({ ...prev, [section.key]: "merge" }))
                          }
                        >
                          Merge
                        </FocusableButton>
                        <FocusableButton
                          className={`theme-toggle-btn ${mode === "replace" ? "active" : ""}`}
                          focusKey={`BACKUP_IMPORT_${section.key.toUpperCase()}_OVERRIDE`}
                          aria-pressed={mode === "replace"}
                          onClick={() =>
                            setModes((prev) => ({ ...prev, [section.key]: "replace" }))
                          }
                        >
                          Override
                        </FocusableButton>
                      </div>
                    ) : (
                      <span className="backup-import-status-badge">Restore</span>
                    )}
                  </div>
                );
              })}

              {inspection.hasSettings && (
                <div className="backup-export-row backup-import-row">
                  <div className="backup-export-row-info">
                    <h3>Settings</h3>
                    <p>Applies preferences, appearance and player settings from backup</p>
                  </div>
                  <span className="backup-import-status-badge">Restore</span>
                </div>
              )}

              {inspection.unsupportedSections.map((section) => (
                <div key={`unsupported:${section.key}`} className="backup-export-row backup-import-row">
                  <div className="backup-export-row-info">
                    <h3>{section.title}</h3>
                    <p>{section.reason}</p>
                  </div>
                  <span className="backup-import-status-badge">Skipped</span>
                </div>
              ))}
            </div>

            <div className="extensions-dialog-actions">
              <FocusableButton
                className="dialog-text-button"
                focusKey="BACKUP_IMPORT_CANCEL"
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </FocusableButton>
              <FocusableButton
                className="dialog-primary-button"
                focusKey="BACKUP_IMPORT_CONFIRM"
                disabled={busy}
                onClick={() => {
                  if (!busy) {
                    const resolvedModes: BackupImportModes = {};
                    for (const section of inspection.sections) {
                      resolvedModes[section.key] =
                        modes[section.key] ??
                        (section.hasExisting ? "merge" : "replace");
                    }
                    onConfirm(resolvedModes);
                  }
                }}
              >
                {busy ? "Restoring..." : "Restore"}
              </FocusableButton>
            </div>
          </Dialog.Content>
        </DialogFocusProvider>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
