import React from "react";
import {isTauriRuntime} from "../platform/host";
import useThemeStore from "../lib/zustand/themeStore";
import { themes } from "../lib/constants";
import {
  LuMonitor as Monitor,
  LuCheck as Check,
  LuPlay as Play,
  LuCaptions as Captions,
  LuSlidersHorizontal as Sliders,
  LuInfo as Info,
  LuSearch as Search,
  LuX as X,
  LuHistory as History,
} from "react-icons/lu";
import { PlayerSettings } from "../components/settings/PlayerSettings";
import { SubtitleSettings } from "../components/settings/SubtitleSettings";
import { PreferencesSettings } from "../components/settings/PreferencesSettings";
import { GitHubStarButton } from "../components/settings/GitHubStarButton";
import { BROWSER_EXTENSION_STORE_URL } from "../components/extensions/BrowserExtensionPrompt";
import { checkAppUpdates, getWebosUpdateVersion } from "../lib/updater/appUpdater";
import { useAppUpdateStore } from "../lib/zustand/appUpdateStore";
import { FocusableButton } from "../components/layout/FocusableButton";
import { Switch } from "../components/ui/switch";
import { settingsStorage } from "../lib/storage";
import type { UpdateChannel } from "../lib/storage/SettingsStorage";
import {
  getRecentSettingsSearches,
  recordSettingsSearch,
  searchDesktopSettings,
  type SettingsSearchEntry,
} from "../lib/settingsSearch";
import {
  exportLogs,
  isDetailedLoggingEnabled,
  setDetailedLogging,
} from "../lib/logging/vegaLog";
import { toast } from "../lib/zustand/toastStore";

import {
  exportBackup,
  inspectBackupImport,
  pickBackup,
  restoreBackup,
  type BackupImportInspection,
  type BackupImportModes,
  type BackupSelection,
  type VegaBackup,
} from "../lib/backup";
import { BackupExportDialog } from "../components/settings/BackupExportDialog";
import { BackupImportDialog } from "../components/settings/BackupImportDialog";
import "./SettingsPage.css";
import {CustomSelect} from '../components/CustomSelect';

export const SettingsPage: React.FC = () => {
  const webosVersion = getWebosUpdateVersion();
  const { primary, setPrimary } = useThemeStore();
  const isCheckingUpdate = useAppUpdateStore((state) => state.isChecking);
  const updateStage = useAppUpdateStore((state) => state.stage);
  const [uiScale, setUiScale] = React.useState(() => settingsStorage.getUiScale());
  React.useEffect(() => {
    const update = () => setUiScale(settingsStorage.getUiScale());
    window.addEventListener('vega-ui-scale-change', update);
    window.addEventListener('storage', update);
    return () => {
      window.removeEventListener('vega-ui-scale-change', update);
      window.removeEventListener('storage', update);
    };
  }, []);
  const [appVersion, setAppVersion] = React.useState("Loading...");
  const [infoPageDynamicTheme, setInfoPageDynamicTheme] = React.useState(() =>
    settingsStorage.isInfoPageDynamicThemeEnabled(),
  );
  const [showContinueWatching, setShowContinueWatching] = React.useState(() =>
    settingsStorage.showContinueWatching(),
  );
  const [detailedLogging, setDetailedLoggingState] = React.useState(
    isDetailedLoggingEnabled,
  );
  const [exportingLogs, setExportingLogs] = React.useState(false);

  const [backupBusy, setBackupBusy] = React.useState(false);
  const [showBackupExportDialog, setShowBackupExportDialog] = React.useState(false);
  const [pendingImportBackup, setPendingImportBackup] = React.useState<VegaBackup | null>(null);
  const [pendingImportInspection, setPendingImportInspection] =
    React.useState<BackupImportInspection | null>(null);
  const [updateChannel, setUpdateChannel] = React.useState<UpdateChannel>(() =>
    settingsStorage.getUpdateChannel(),
  );
  const [internalUnlocked, setInternalUnlocked] = React.useState<boolean>(() =>
    settingsStorage.isInternalChannelUnlocked(),
  );
  const versionTapCountRef = React.useRef(0);
  const versionTapTimerRef = React.useRef<number | null>(null);
  const [searchQuery, setSearchQuery] = React.useState("");
  const [searchFocused, setSearchFocused] = React.useState(false);
  const [recentSearches, setRecentSearches] = React.useState<string[]>(() =>
    getRecentSettingsSearches(),
  );
  const settingsContentRef = React.useRef<HTMLDivElement>(null);
  const highlightTimerRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    return () => {
      if (versionTapTimerRef.current) {
        clearTimeout(versionTapTimerRef.current);
      }
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  const searchResults = React.useMemo(
    () => searchDesktopSettings(searchQuery),
    [searchQuery],
  );

  const jumpToSetting = (entry: SettingsSearchEntry) => {
    const container = settingsContentRef.current;
    if (!container) return;
    const matchTargets = (
      entry.targets?.length ? entry.targets : [entry.target || entry.label]
    ).map((target) => target.toLowerCase());
    const rows = Array.from(
      container.querySelectorAll<HTMLElement>(".settings-row"),
    );
    const matchedRow =
      rows.find((row) => {
        const heading = row.querySelector("h3")?.textContent?.trim().toLowerCase();
        return Boolean(heading && matchTargets.some((target) => heading.includes(target)));
      }) ||
      rows.find((row) => {
        const text = row.textContent?.toLowerCase();
        return Boolean(text && matchTargets.some((target) => text.includes(target)));
      });
    if (matchedRow) {
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
      }
      rows.forEach((row) => row.classList.remove("settings-row-highlight"));
      matchedRow.scrollIntoView({ behavior: "smooth", block: "center" });
      matchedRow.classList.add("settings-row-highlight");
      highlightTimerRef.current = window.setTimeout(() => {
        matchedRow.classList.remove("settings-row-highlight");
        highlightTimerRef.current = null;
      }, 1800);
    }
    if (searchQuery.trim()) {
      setRecentSearches(recordSettingsSearch(searchQuery));
    }
    setSearchFocused(false);
  };

  const handleVersionTap = () => {
    if (internalUnlocked) return;
    if (versionTapTimerRef.current) {
      clearTimeout(versionTapTimerRef.current);
    }
    versionTapCountRef.current += 1;
    if (versionTapCountRef.current >= 7) {
      versionTapCountRef.current = 0;
      settingsStorage.unlockInternalChannel();
      setInternalUnlocked(true);
      toast({
        title: "Internal Channel Unlocked",
        message: "You can now select the Internal update channel in About.",
        type: "success",
      });
      return;
    }
    versionTapTimerRef.current = window.setTimeout(() => {
      versionTapCountRef.current = 0;
    }, 2000);
  };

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
      restoreBackup(pendingImportBackup, { modes });
      const { clearSyncTombstonesForRestore, publishSyncManifest } = await import(
        "../lib/sync/syncService"
      );
      clearSyncTombstonesForRestore();
      await publishSyncManifest().catch((err) =>
        console.warn("[VegaSync] Failed to publish restored backup:", err),
      );
      setPendingImportBackup(null);
      setPendingImportInspection(null);
      window.location.reload();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not process backup");
      setBackupBusy(false);
    }
  };

  const handleExportLogs = async () => {
    setExportingLogs(true);
    try {
      if (await exportLogs()) toast("Logs exported");
    } catch (error: any) {
      toast(String(error?.message || error || "Could not export logs"));
    } finally {
      setExportingLogs(false);
    }
  };

  React.useEffect(() => {
    if (!isTauriRuntime()) {setAppVersion(webosVersion ? "Version " + webosVersion : "Web application"); return;}
    import("@tauri-apps/api/app")
      .then((app) => app.getVersion())
      .then((v) => setAppVersion(`Version ${v}`))
      .catch(() => setAppVersion("Version 1.0.0"));
  }, [webosVersion]);

  return (
    <div className="settings-page">
      <header className="page-header">
        <div className="page-header-copy">
          <h1 className="page-title">Settings</h1>
        </div>
      </header>

      <div className="settings-search-container">
        <div className="settings-search-input-wrap">
          <Search size={17} className="settings-search-icon" aria-hidden="true" />
          <input
            type="text"
            className="settings-search-input"
            placeholder="Search settings..."
            aria-label="Search settings"
            value={searchQuery}
            onFocus={() => setSearchFocused(true)}
            onBlur={() => window.setTimeout(() => setSearchFocused(false), 160)}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && searchResults.length > 0) {
                e.preventDefault();
                jumpToSetting(searchResults[0]);
              } else if (e.key === "Escape") {
                setSearchQuery("");
                setSearchFocused(false);
              }
            }}
          />
          {searchQuery && (
            <button
              type="button"
              className="settings-search-clear"
              aria-label="Clear search"
              onClick={() => setSearchQuery("")}
            >
              <X size={16} />
            </button>
          )}
        </div>
        {searchFocused &&
          (searchQuery.trim() ? (
            <div className="settings-search-dropdown" role="listbox">
              {searchResults.length > 0 ? (
                searchResults.map((entry) => (
                  <button
                    key={`${entry.section}:${entry.label}`}
                    type="button"
                    className="settings-search-result"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      jumpToSetting(entry);
                    }}
                  >
                    <span className="settings-search-result-label">
                      {entry.label}
                    </span>
                    <span className="settings-search-result-section">
                      {entry.section}
                    </span>
                  </button>
                ))
              ) : (
                <div className="settings-search-empty">No matching settings</div>
              )}
            </div>
          ) : recentSearches.length > 0 ? (
            <div className="settings-search-dropdown" role="listbox">
              <div className="settings-search-heading">Recent searches</div>
              {recentSearches.map((term) => (
                <button
                  key={term}
                  type="button"
                  className="settings-search-result"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    setSearchQuery(term);
                  }}
                >
                  <span className="settings-search-result-label">
                    <History size={14} aria-hidden="true" /> {term}
                  </span>
                </button>
              ))}
            </div>
          ) : null)}
      </div>

      <div className="settings-content" ref={settingsContentRef}>
        {/* Appearance Group */}
        <section className="settings-group">
          <h2
            className="title-md flex items-center gap-2"
            style={{ marginBottom: "8px" }}
          >
            <Monitor size={20} /> Appearance
          </h2>
          <div className="settings-card">
            <div className="settings-row">
              <div className="settings-info">
                <h3 className="label-lg">UI Scale</h3>
                <p className="body-md text-muted">Adjust the size of menus, text, and controls.</p>
              </div>
              <CustomSelect
                value={String(uiScale)}
                options={[75, 85, 90, 100, 110, 125, 150, 175, 200].map(value => ({value: String(value), label: value === 100 ? '100% (Default)' : `${value}%`}))}
                onChange={value => settingsStorage.setUiScale(Number(value))}
              />
            </div>
            <div className="settings-divider" />
            {/* Accent Color */}
            <div className="settings-row">
              <div className="settings-info">
                <h3 className="label-lg">Accent Color</h3>
                <p className="body-md text-muted">
                  Choose your preferred primary color
                </p>
              </div>
              <div className="accent-color-grid">
                {themes.map((t) => {
                  const isMatch =
                    primary?.toLowerCase() === t.color?.toLowerCase();
                  return (
                    <FocusableButton
                      key={t.name}
                      className={`accent-color-btn ${isMatch ? "active" : ""}`}
                      style={{ backgroundColor: t.color }}
                      onClick={() => setPrimary(t.color)}
                      title={t.name}
                      aria-label={`Set accent color to ${t.name}`}
                    >
                      {isMatch && (
                        <Check
                          size={16}
                          color={t.color === "#FFFFFF" ? "#000" : "#FFF"}
                        />
                      )}
                    </FocusableButton>
                  );
                })}
              </div>
            </div>

            <div className="settings-divider" />

            <div className="settings-row">
              <div className="settings-info">
                <h3 className="label-lg">Dynamic Info Page Theme</h3>
                <p className="body-md text-muted">
                  Derive the info page colors from the title artwork
                </p>
              </div>
              <Switch
                checked={infoPageDynamicTheme}
                onCheckedChange={(enabled) => {
                  setInfoPageDynamicTheme(enabled);
                  settingsStorage.setInfoPageDynamicThemeEnabled(enabled);
                }}
                aria-label="Use artwork colors on info pages"
              />
            </div>

            <div className="settings-divider" />

            <div className="settings-row">
              <div className="settings-info">
                <h3 className="label-lg">Continue Watching</h3>
                <p className="body-md text-muted">
                  Show the Continue Watching row on Home. Playback positions
                  are still saved.
                </p>
              </div>
              <Switch
                checked={showContinueWatching}
                onCheckedChange={(enabled) => {
                  setShowContinueWatching(enabled);
                  settingsStorage.setShowContinueWatching(enabled);
                }}
                aria-label="Show Continue Watching on Home"
              />
            </div>
          </div>
        </section>

        {/* Player Group */}
        <section className="settings-group">
          <h2
            className="title-md flex items-center gap-2"
            style={{ marginBottom: "8px" }}
          >
            <Play size={20} /> Player
          </h2>
          <div className="settings-card">
            <PlayerSettings />
          </div>
        </section>

        {/* Subtitles Group */}
        <section className="settings-group">
          <h2
            className="title-md flex items-center gap-2"
            style={{ marginBottom: "8px" }}
          >
            <Captions size={20} /> Subtitles
          </h2>
          <div className="settings-card">
            <SubtitleSettings />
          </div>
        </section>

        {/* Preferences Group */}
        <section className="settings-group">
          <h2
            className="title-md flex items-center gap-2"
            style={{ marginBottom: "8px" }}
          >
            <Sliders size={20} /> Preferences
          </h2>
          <div className="settings-card">
            <PreferencesSettings />
          </div>
        </section>

        {/* About Group */}
        <section className="settings-group">
          <h2
            className="title-md flex items-center gap-2"
            style={{ marginBottom: "8px" }}
          >
            <Info size={20} /> About
          </h2>
          <div className="settings-card">
            <div className="settings-row">
              <div className="settings-info">
                <h3 className="label-lg">{isTauriRuntime() ? "Vega Desktop" : "Vega"}</h3>
                <p
                  className="body-md text-muted"
                  onClick={handleVersionTap}
                  style={{ cursor: "default", userSelect: "none" }}
                >
                  {appVersion}
                </p>
                {(isTauriRuntime() || webosVersion) && (
                  <FocusableButton
                    className="theme-toggle-btn active"
                    focusKey="SETTINGS_CHECK_UPDATES"
                    disabled={
                      isCheckingUpdate ||
                      updateStage === "downloading" ||
                      updateStage === "installing"
                    }
                    onClick={() =>
                      void checkAppUpdates(true, {
                        restoreFocusKey: "SETTINGS_CHECK_UPDATES",
                      })
                    }
                    style={{
                      width: "fit-content",
                      padding: "6px 12px",
                      marginTop: "8px",
                    }}
                  >
                    {isCheckingUpdate
                      ? "Checking..."
                      : updateStage === "downloading" ||
                          updateStage === "installing"
                        ? "Updating..."
                        : "Check for Updates"}
                  </FocusableButton>
                )}
              </div>
            </div>
            {((isTauriRuntime() && import.meta.env?.VITE_IS_MS_STORE !== "true") ||
              Boolean(webosVersion)) && (
              <>
                <div className="settings-divider" />
                <div className="settings-row">
                  <div className="settings-info">
                    <h3 className="label-lg">Update Channel</h3>
                    <p className="body-md text-muted">
                      Choose between stable releases or beta pre-releases.
                    </p>
                  </div>
                  <div className="theme-toggle-group">
                    {(
                      [
                        ["stable", "Stable"],
                        ["beta", "Beta"],
                        ...(internalUnlocked
                          ? [["internal", "Internal"] as const]
                          : []),
                      ] as Array<[UpdateChannel, string]>
                    ).map(([channel, label]) => (
                      <FocusableButton
                        key={channel}
                        className={`theme-toggle-btn ${updateChannel === channel ? "active" : ""}`}
                        onClick={() => {
                          settingsStorage.setUpdateChannel(channel);
                          setUpdateChannel(settingsStorage.getUpdateChannel());
                        }}
                      >
                        {label}
                      </FocusableButton>
                    ))}
                  </div>
                </div>
              </>
            )}
            {isTauriRuntime() && <><div className="settings-divider" />
            <div className="settings-row">
              <div className="settings-info">
                <h3 className="label-lg">Detailed Logging</h3>
                <p className="body-md text-muted">
                  Records more detail for bug reports. Keeps up to 4 MB of
                  logs. Turns off after 24 hours.
                </p>
              </div>
              <Switch
                checked={detailedLogging}
                onCheckedChange={(next) => {
                  setDetailedLoggingState(next);
                  setDetailedLogging(next);
                }}
                aria-label="Enable detailed logging"
              />
            </div>
            <div className="settings-divider" />
            <div className="settings-row">
              <div className="settings-info">
                <h3 className="label-lg">Export Logs</h3>
                <p className="body-md text-muted">
                  Save recent app logs to a file to attach to a bug report.
                  Links and sign-in data are removed.
                </p>
              </div>
              <FocusableButton
                className="theme-toggle-btn active"
                onClick={exportingLogs ? undefined : handleExportLogs}
                disabled={exportingLogs}
              >
                {exportingLogs ? "Exporting..." : "Export"}
              </FocusableButton>
            </div>
            <div className="settings-divider" />
            <div className="settings-row">
              <div className="settings-info">
                <h3 className="label-lg">Backup</h3>
                <p className="body-md text-muted">Export or restore settings, providers and library.</p>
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
            <div className="settings-divider" />
            </>}
            {!isTauriRuntime() && !import.meta.env.VITE_TV_HOST && (
              <>
                <div className="settings-divider" />
                <div className="settings-row">
                  <div className="settings-info">
                    <h3 className="label-lg">Browser Extension</h3>
                    <p className="body-md text-muted">
                      Install the Vega browser extension for better playback and provider compatibility.
                    </p>
                  </div>
                  <FocusableButton
                    className="theme-toggle-btn active"
                    onClick={() => window.open(BROWSER_EXTENSION_STORE_URL, "_blank", "noopener,noreferrer")}
                  >
                    Download Extension
                  </FocusableButton>
                </div>
                <div className="settings-divider" />
              </>
            )}
            <div className="github-star-row">
              <GitHubStarButton />
            </div>
          </div>
        </section>
      </div>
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
        </>
      )}
    </div>
  );
};
