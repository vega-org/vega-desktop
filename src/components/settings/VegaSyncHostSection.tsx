import React from "react";
import { LuLaptop as Laptop, LuQrCode as QrCode } from "react-icons/lu";
import type { DesktopLanSyncSettings, LanSyncStatus } from "../../lib/sync/v2";
import { FocusableButton } from "../layout/FocusableButton";
import { Switch } from "../ui/switch";

interface VegaSyncHostSectionProps {
  settings: DesktopLanSyncSettings;
  status: LanSyncStatus | null;
  pendingChanges: number;
  rejectedCount: number;
  migrationError?: string | null;
  hasLegacyFolder?: boolean;
  busy: boolean;
  onToggleHost: (enable: boolean) => void;
  onOpenQr: () => void;
  onUpdateSettings: (next: DesktopLanSyncSettings) => void;
  onClearRejected: () => void;
  onRetryMigration?: () => void;
}

export const VegaSyncHostSection: React.FC<VegaSyncHostSectionProps> = ({
  settings,
  status,
  pendingChanges,
  rejectedCount,
  migrationError,
  hasLegacyFolder,
  busy,
  onToggleHost,
  onOpenQr,
  onUpdateSettings,
  onClearRejected,
  onRetryMigration,
}) => (
  <section className="settings-group">
    <h2>
      <Laptop /> Direct LAN Sync Host
    </h2>
    <div className="settings-card">
      {migrationError && (
        <>
          <div className="settings-row">
            <div className="settings-info">
              <h3 className="label-lg">Migration validation required</h3>
              <p className="body-md text-muted">{migrationError}</p>
            </div>
            {onRetryMigration && (
              <FocusableButton className="theme-toggle-btn" disabled={busy} onClick={onRetryMigration}>
                Retry Migration
              </FocusableButton>
            )}
          </div>
          <div className="settings-divider" />
        </>
      )}
      {settings.syncWriterMode === "builtin_lan" && hasLegacyFolder && (
        <>
          <div className="settings-row">
            <div className="settings-info">
              <h3 className="label-lg">Legacy folder paused</h3>
              <p className="body-md text-muted">
                A shared sync folder is still configured. Built-in LAN mode is the sole active writer to prevent overlapping writes.
              </p>
            </div>
          </div>
          <div className="settings-divider" />
        </>
      )}
      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">LAN Sync Server</h3>
          <p className="body-md text-muted">
            {status?.running
              ? `Running on ${status.endpoints.join(", ") || status.localAddr}`
              : "Start to pair phones and sync directly over local Wi-Fi."}
          </p>
        </div>
        <div className="settings-row-actions">
          <FocusableButton
            className="theme-toggle-btn"
            focusKey="SETTINGS_SYNC_PAIR"
            disabled={!status?.running || busy}
            onClick={onOpenQr}
          >
            <QrCode size={16} /> Pair Phone
          </FocusableButton>
          <Switch
            checked={Boolean(status?.running)}
            disabled={busy}
            onCheckedChange={onToggleHost}
            aria-label="Enable LAN sync host"
          />
        </div>
      </div>

      <div className="settings-divider" />

      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">Start Automatically</h3>
          <p className="body-md text-muted">
            Start the local LAN sync host when Vega Desktop launches.
          </p>
        </div>
        <Switch
          checked={settings.autoStart}
          onCheckedChange={(checked) => onUpdateSettings({ ...settings, autoStart: checked })}
          aria-label="Start LAN sync host automatically"
        />
      </div>

      <div className="settings-divider" />

      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">Device Display Name</h3>
          <p className="body-md text-muted">Shown on your phone during QR pairing.</p>
        </div>
        <input
          type="text"
          className="settings-search-input"
          style={{ maxWidth: 220, paddingLeft: 12 }}
          placeholder={status?.displayName || "Vega Desktop"}
          value={settings.displayName}
          onChange={(e) => onUpdateSettings({ ...settings, displayName: e.target.value })}
        />
      </div>

      <div className="settings-divider" />

      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">LAN Port &amp; Sync Mode</h3>
          <p className="body-md text-muted">
            {`Mode: ${settings.syncWriterMode === "builtin_lan" ? "Built-in LAN" : "Legacy shared folder"} · Queued edits: ${pendingChanges}${rejectedCount > 0 ? ` · Rejected: ${rejectedCount}` : ""}`}
          </p>
        </div>
        <div className="settings-row-actions">
          <input
            type="number"
            className="settings-search-input"
            style={{ width: 92, paddingLeft: 10 }}
            min={1024}
            max={65535}
            value={settings.port}
            onChange={(e) => {
              const n = Number(e.target.value);
              if (Number.isInteger(n) && n >= 1024 && n <= 65535) {
                onUpdateSettings({ ...settings, port: n });
              }
            }}
          />
          <FocusableButton
            className={`theme-toggle-btn ${settings.syncWriterMode === "builtin_lan" ? "active" : ""}`}
            onClick={() =>
              onUpdateSettings({
                ...settings,
                syncWriterMode:
                  settings.syncWriterMode === "builtin_lan" ? "legacy_folder" : "builtin_lan",
              })
            }
          >
            {settings.syncWriterMode === "builtin_lan" ? "LAN Mode" : "Folder Mode"}
          </FocusableButton>
          {rejectedCount > 0 && (
            <FocusableButton className="theme-toggle-btn" onClick={onClearRejected}>
              Clear Rejected
            </FocusableButton>
          )}
        </div>
      </div>
    </div>
  </section>
);
