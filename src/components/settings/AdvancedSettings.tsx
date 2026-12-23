import React, { useEffect, useState } from "react";
import { LuRefreshCw as RefreshCw, LuTerminal as Terminal } from "react-icons/lu";
import { isTauriRuntime } from "../../platform/host";
import { settingsStorage } from "../../lib/storage";
import type { UpdateChannel } from "../../lib/storage/SettingsStorage";
import { getWebosUpdateVersion } from "../../lib/updater/appUpdater";
import {
  exportLogs,
  isDetailedLoggingEnabled,
  setDetailedLogging,
} from "../../lib/logging/vegaLog";
import { toast } from "../../lib/zustand/toastStore";
import { FocusableButton } from "../layout/FocusableButton";
import { Switch } from "../ui/switch";
import { OtaSettingsSection } from "./OtaSettingsSection";

interface AdvancedSettingsProps {
  internalUnlocked: boolean;
}

export const AdvancedSettings: React.FC<AdvancedSettingsProps> = ({
  internalUnlocked,
}) => {
  const webosVersion = getWebosUpdateVersion();
  const isTauri = isTauriRuntime();
  const isMsStore = import.meta.env?.VITE_IS_MS_STORE === "true";
  const isAndroid =
    typeof navigator !== "undefined" &&
    navigator.userAgent.toLowerCase().includes("android");
  const showUpdaterSettings = (isTauri && !isMsStore) || Boolean(webosVersion);
  const showOtaSettings = isTauri && !isMsStore && !isAndroid;

  const [autoInstallUpdates, setAutoInstallUpdates] = useState<boolean>(() =>
    settingsStorage.isAutoDownloadEnabled(),
  );
  const [autoCheckUpdates, setAutoCheckUpdates] = useState<boolean>(() =>
    settingsStorage.isAutoCheckUpdateEnabled(),
  );
  const [updateChannel, setUpdateChannel] = useState<UpdateChannel>(() =>
    settingsStorage.getUpdateChannel(),
  );
  const [devtoolsShortcutsEnabled, setDevtoolsShortcutsEnabled] =
    useState<boolean>(() => settingsStorage.areDevtoolsShortcutsEnabled());
  const [detailedLogging, setDetailedLoggingState] = useState<boolean>(
    isDetailedLoggingEnabled,
  );
  const [exportingLogs, setExportingLogs] = useState(false);

  useEffect(() => {
    setAutoInstallUpdates(settingsStorage.isAutoDownloadEnabled());
    setAutoCheckUpdates(settingsStorage.isAutoCheckUpdateEnabled());
    setUpdateChannel(settingsStorage.getUpdateChannel());
    setDevtoolsShortcutsEnabled(settingsStorage.areDevtoolsShortcutsEnabled());
    setDetailedLoggingState(isDetailedLoggingEnabled());
  }, []);

  const handleToggleAutoInstall = () => {
    const nextState = !autoInstallUpdates;
    setAutoInstallUpdates(nextState);
    settingsStorage.setAutoDownloadEnabled(nextState);
  };

  const handleToggleAutoCheck = () => {
    const nextState = !autoCheckUpdates;
    setAutoCheckUpdates(nextState);
    settingsStorage.setAutoCheckUpdateEnabled(nextState);
  };

  const handleToggleDevtoolsShortcuts = () => {
    const nextState = !devtoolsShortcutsEnabled;
    setDevtoolsShortcutsEnabled(nextState);
    settingsStorage.setDevtoolsShortcutsEnabled(nextState);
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

  return (
    <div className="settings-subspace-sections">
      {showUpdaterSettings && (
        <section className="settings-group">
          <h2>
            <RefreshCw /> Updates
          </h2>
          <div className="settings-card">
            {isTauri && !isMsStore && (
              <>
                <div className="settings-row">
                  <div className="settings-info">
                    <h3 className="label-lg">Download Updates in Vega</h3>
                    <p className="body-md text-muted">
                      Download and install new versions directly inside Vega when
                      you click Update. Turn off to open the release page
                      instead.
                    </p>
                  </div>
                  <Switch
                    checked={autoInstallUpdates}
                    onCheckedChange={() => handleToggleAutoInstall()}
                    aria-label="Download updates in Vega"
                  />
                </div>
                <div className="settings-divider" />
              </>
            )}

            <div className="settings-row">
              <div className="settings-info">
                <h3 className="label-lg">Auto Check for Updates</h3>
                <p className="body-md text-muted">
                  Check for updates on app startup
                </p>
              </div>
              <Switch
                checked={autoCheckUpdates}
                onCheckedChange={() => handleToggleAutoCheck()}
                aria-label="Automatically check for updates"
              />
            </div>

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
          </div>
        </section>
      )}

      {showOtaSettings && <OtaSettingsSection />}

      {isTauri && (
        <section className="settings-group">
          <h2>
            <Terminal /> Developer &amp; Diagnostics
          </h2>
          <div className="settings-card">
            <div className="settings-row">
              <div className="settings-info">
                <h3 className="label-lg">Developer Tools Shortcuts</h3>
                <p className="body-md text-muted">
                  Allow F12 or Ctrl+Shift+I to toggle developer tools.
                  Ctrl+Alt+Shift+I always works.
                </p>
              </div>
              <Switch
                checked={devtoolsShortcutsEnabled}
                onCheckedChange={() => handleToggleDevtoolsShortcuts()}
                aria-label="Enable developer shortcuts"
              />
            </div>

            <div className="settings-divider" />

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
          </div>
        </section>
      )}
    </div>
  );
};
