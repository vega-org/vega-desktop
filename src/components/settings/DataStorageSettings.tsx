import React, { useState } from "react";
import {
  LuArchive as Archive,
  LuCheck as Check,
  LuDatabase as Database,
  LuHistory as History,
  LuTrash2 as Trash2,
} from "react-icons/lu";
import { isTauriRuntime } from "../../platform/host";
import { clearAppCache } from "../../lib/clearAppCache";
import { clearWebViewData } from "../../lib/clearWebViewData";
import { clearSyncedWatchProgress } from "../../lib/sync/syncService";
import { toast } from "../../lib/zustand/toastStore";
import {
  exportBackup,
  inspectBackupImport,
  pickBackup,
  restoreBackup,
  type BackupImportInspection,
  type BackupImportModes,
  type BackupSelection,
  type VegaBackup,
} from "../../lib/backup";
import { FocusableButton } from "../layout/FocusableButton";
import { BackupExportDialog } from "./BackupExportDialog";
import { BackupImportDialog } from "./BackupImportDialog";
import { WatchHistoryDialog } from "./WatchHistoryDialog";

export const DataStorageSettings: React.FC = () => {
  const [backupBusy, setBackupBusy] = useState(false);
  const [showBackupExportDialog, setShowBackupExportDialog] = useState(false);
  const [pendingImportBackup, setPendingImportBackup] =
    useState<VegaBackup | null>(null);
  const [pendingImportInspection, setPendingImportInspection] =
    useState<BackupImportInspection | null>(null);

  const [cacheCleared, setCacheCleared] = useState(false);
  const [progressCleared, setProgressCleared] = useState(false);
  const [webViewCleared, setWebViewCleared] = useState(false);
  const [showWatchHistoryDialog, setShowWatchHistoryDialog] = useState(false);

  const handleConfirmExport = async (selection: BackupSelection) => {
    if (backupBusy) return;
    setBackupBusy(true);
    try {
      const saved = await exportBackup(selection);
      setShowBackupExportDialog(false);
      if (saved) toast("Backup exported");
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not process backup");
    } finally {
      setBackupBusy(false);
    }
  };

  const handleImportBackup = async () => {
    if (backupBusy) return;
    setBackupBusy(true);
    try {
      const backup = await pickBackup();
      if (!backup) return;
      setPendingImportBackup(backup);
      setPendingImportInspection(inspectBackupImport(backup));
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not process backup");
    } finally {
      setBackupBusy(false);
    }
  };

  const handleConfirmImport = async (modes: BackupImportModes) => {
    if (!pendingImportBackup || backupBusy) return;
    setBackupBusy(true);
    try {
      const { reconcileSyncV2AfterBackupRestore } = await import("../../lib/sync/syncService");
      const { resolveBackupReplaceTables } = await import("../../lib/backup");
      const replaceTables = resolveBackupReplaceTables(pendingImportBackup, modes);
      await reconcileSyncV2AfterBackupRestore(
        pendingImportBackup,
        () => restoreBackup(pendingImportBackup, { modes }),
        replaceTables,
        modes,
      );
      setPendingImportBackup(null);
      setPendingImportInspection(null);
      window.location.reload();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not process backup");
      setBackupBusy(false);
    }
  };

  const handleClearCache = async () => {
    await clearAppCache();
    setCacheCleared(true);
    window.setTimeout(() => setCacheCleared(false), 2000);
  };

  const handleClearWatchProgress = () => {
    clearSyncedWatchProgress();
    setProgressCleared(true);
    window.setTimeout(() => setProgressCleared(false), 2000);
  };

  const handleClearWebViewData = async () => {
    await clearWebViewData();
    setWebViewCleared(true);
    window.setTimeout(() => setWebViewCleared(false), 2000);
  };

  return (
    <div className="settings-subspace-sections">
      {isTauriRuntime() && (
        <section className="settings-group">
          <h2>
            <Archive /> Backup &amp; Restore
          </h2>
          <div className="settings-card">
            <div className="settings-row">
              <div className="settings-info">
                <h3 className="label-lg">Backup</h3>
                <p className="body-md text-muted">
                  Export or restore settings, providers and library.
                </p>
              </div>
              <div className="settings-row-actions">
                <FocusableButton
                  className="theme-toggle-btn active"
                  focusKey="SETTINGS_BACKUP_EXPORT"
                  disabled={backupBusy}
                  onClick={() => setShowBackupExportDialog(true)}
                >
                  Export
                </FocusableButton>
                <FocusableButton
                  className="theme-toggle-btn active"
                  focusKey="SETTINGS_BACKUP_IMPORT"
                  disabled={backupBusy}
                  onClick={() => void handleImportBackup()}
                >
                  Import
                </FocusableButton>
              </div>
            </div>
          </div>
        </section>
      )}

      <section className="settings-group">
        <h2>
          <Database /> Storage &amp; Cleanup
        </h2>
        <div className="settings-card">
          {isTauriRuntime() && (
            <>
              <div className="settings-row">
                <div className="settings-info">
                  <h3 className="label-lg">Watch History</h3>
                  <p className="body-md text-muted">
                    Browse and manage your full watch history stored locally.
                  </p>
                </div>
                <FocusableButton
                  className="theme-toggle-btn"
                  focusKey="SETTINGS_WATCH_HISTORY"
                  onClick={() => setShowWatchHistoryDialog(true)}
                >
                  <History size={16} /> View History
                </FocusableButton>
              </div>
              <div className="settings-divider" />
            </>
          )}

          {/* Clear Watch Progress */}
          <div className="settings-row">
            <div className="settings-info">
              <h3 className="label-lg">Clear Watch Progress</h3>
              <p className="body-md text-muted">
                Clear saved episode and video playback positions across synced
                devices.
              </p>
            </div>
            <FocusableButton
              className={`theme-toggle-btn ${progressCleared ? "active" : ""}`}
              onClick={handleClearWatchProgress}
            >
              {progressCleared ? (
                <>
                  <Check size={16} /> Cleared
                </>
              ) : (
                <>
                  <Trash2 size={16} /> Clear Progress
                </>
              )}
            </FocusableButton>
          </div>

          <div className="settings-divider" />

          {/* Clear WebView Data */}
          <div className="settings-row">
            <div className="settings-info">
              <h3 className="label-lg">Clear WebView Data</h3>
              <p className="body-md text-muted">
                Remove verification browser cookies and provider site storage
                without clearing app settings.
              </p>
            </div>
            <FocusableButton
              className={`theme-toggle-btn ${webViewCleared ? "active" : ""}`}
              onClick={() => void handleClearWebViewData()}
            >
              {webViewCleared ? (
                <>
                  <Check size={16} /> Cleared
                </>
              ) : (
                <>
                  <Trash2 size={16} /> Clear WebView
                </>
              )}
            </FocusableButton>
          </div>

          <div className="settings-divider" />

          {/* Clear App Cache */}
          <div className="settings-row">
            <div className="settings-info">
              <h3 className="label-lg">Clear App Cache</h3>
              <p className="body-md text-muted">
                Remove all cached home page catalogs, metadata, and temporary
                data.
              </p>
            </div>
            <FocusableButton
              className={`theme-toggle-btn ${cacheCleared ? "active" : ""}`}
              onClick={handleClearCache}
            >
              {cacheCleared ? (
                <>
                  <Check size={16} /> Cleared
                </>
              ) : (
                <>
                  <Trash2 size={16} /> Clear Cache
                </>
              )}
            </FocusableButton>
          </div>
        </div>
      </section>

      {isTauriRuntime() && (
        <>
          <BackupExportDialog
            open={showBackupExportDialog}
            busy={backupBusy}
            onOpenChange={setShowBackupExportDialog}
            onExport={(selection) => void handleConfirmExport(selection)}
            restoreFocusKey="SETTINGS_BACKUP_EXPORT"
          />
          <BackupImportDialog
            open={pendingImportBackup !== null}
            backup={pendingImportBackup}
            inspection={pendingImportInspection}
            busy={backupBusy}
            onOpenChange={(open) => {
              if (!open) {
                setPendingImportBackup(null);
                setPendingImportInspection(null);
              }
            }}
            onConfirm={handleConfirmImport}
            restoreFocusKey="SETTINGS_BACKUP_IMPORT"
          />
          <WatchHistoryDialog
            open={showWatchHistoryDialog}
            onOpenChange={setShowWatchHistoryDialog}
            restoreFocusKey="SETTINGS_WATCH_HISTORY"
          />
        </>
      )}
    </div>
  );
};
