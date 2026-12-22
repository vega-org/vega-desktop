import React from "react";
import { LuSmartphone as Smartphone, LuTrash2 as Trash2 } from "react-icons/lu";
import {
  SYNC_CATEGORY_META,
  type DeviceRecord,
  type PendingPairingView,
  type SyncCategory,
} from "../../lib/sync/v2";
import { FocusableButton } from "../layout/FocusableButton";

function formatLastContact(ms: number | null): string {
  if (!ms || !Number.isFinite(ms)) return "Never synced";
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return "Recently";
  }
}

interface Props {
  pending: PendingPairingView[];
  devices: DeviceRecord[];
  busy: boolean;
  onApprovePending: (req: PendingPairingView) => void;
  onRejectPending: (requestId: string) => void;
  onToggleDeviceCategory: (device: DeviceRecord, category: SyncCategory) => void;
  onToggleShareMode: (device: DeviceRecord, mode: "selected" | "all") => void;
  onUnpair: (device: DeviceRecord) => void;
}

export const VegaSyncDevicesSection: React.FC<Props> = ({
  pending,
  devices,
  busy,
  onApprovePending,
  onRejectPending,
  onToggleDeviceCategory,
  onToggleShareMode,
  onUnpair,
}) => (
  <>
    {pending.length > 0 && (
      <section className="settings-group">
        <h2>
          <Smartphone /> Pending Pairing Requests
        </h2>
        <div className="settings-card">
          {pending.map((req, idx) => (
            <React.Fragment key={req.requestId}>
              {idx > 0 && <div className="settings-divider" />}
              <div className="settings-row">
                <div className="settings-info">
                  <h3 className="label-lg">{req.phoneName}</h3>
                  <p className="body-md text-muted">
                    Verification code: <strong>{req.confirmationCode}</strong> ·{" "}
                    {req.requestedCategories.join(", ")}
                  </p>
                </div>
                <div className="settings-row-actions">
                  <FocusableButton
                    className="theme-toggle-btn"
                    disabled={busy}
                    onClick={() => onRejectPending(req.requestId)}
                  >
                    Reject
                  </FocusableButton>
                  <FocusableButton
                    className="theme-toggle-btn active"
                    disabled={busy}
                    onClick={() => onApprovePending(req)}
                  >
                    Approve
                  </FocusableButton>
                </div>
              </div>
            </React.Fragment>
          ))}
        </div>
      </section>
    )}

    <section className="settings-group">
      <h2>
        <Smartphone /> Paired Devices
      </h2>
      <div className="settings-card">
        {devices.length === 0 ? (
          <div className="settings-row">
            <div className="settings-info">
              <h3 className="label-lg">No paired devices</h3>
              <p className="body-md text-muted">
                Enable the LAN Sync Server above and click Pair Phone to connect a mobile device.
              </p>
            </div>
          </div>
        ) : (
          devices.map((device, idx) => (
            <React.Fragment key={device.deviceId}>
              {idx > 0 && <div className="settings-divider" />}
              <div className="settings-row" style={{ alignItems: "flex-start" }}>
                <div className="settings-info">
                  <h3 className="label-lg">{device.displayName}</h3>
                  <p className="body-md text-muted">
                    Last synced: {formatLastContact(device.lastSyncMs ?? null)} · Last seen:{" "}
                    {formatLastContact(device.lastContactMs)}
                  </p>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
                    <FocusableButton
                      className={`theme-toggle-btn ${(device.assetShareMode ?? "selected") === "selected" ? "active" : ""}`}
                      style={{ padding: "4px 10px", fontSize: 12 }}
                      onClick={() => onToggleShareMode(device, "selected")}
                    >
                      Selected files only
                    </FocusableButton>
                    <FocusableButton
                      className={`theme-toggle-btn ${device.assetShareMode === "all" ? "active" : ""}`}
                      style={{ padding: "4px 10px", fontSize: 12 }}
                      onClick={() => onToggleShareMode(device, "all")}
                    >
                      All downloads
                    </FocusableButton>
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
                    {SYNC_CATEGORY_META.map((cat) => {
                      const active = device.allowedCategories.includes(cat.id);
                      const label =
                        cat.id === "watchlist"
                          ? "Library"
                          : cat.id === "history"
                            ? "History"
                            : cat.id === "assets"
                              ? "Downloads"
                              : cat.id === "feed"
                                ? "Feed"
                                : "Providers";
                      return (
                        <FocusableButton
                          key={cat.id}
                          className={`theme-toggle-btn ${active ? "active" : ""}`}
                          style={{ padding: "4px 10px", fontSize: 12 }}
                          onClick={() => onToggleDeviceCategory(device, cat.id)}
                        >
                          {label}
                        </FocusableButton>
                      );
                    })}
                  </div>
                </div>
                <FocusableButton
                  className="theme-toggle-btn"
                  disabled={busy}
                  onClick={() => onUnpair(device)}
                >
                  <Trash2 size={15} /> Unpair
                </FocusableButton>
              </div>
            </React.Fragment>
          ))
        )}
      </div>
    </section>
  </>
);
