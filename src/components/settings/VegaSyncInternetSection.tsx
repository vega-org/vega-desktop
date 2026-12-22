import React, { useEffect, useState } from "react";
import { LuGlobe as Globe } from "react-icons/lu";
import {
  resolveDesktopInternetSettings,
  type DesktopLanSyncSettings,
} from "../../lib/sync/v2";
import { toast } from "../../lib/zustand/toastStore";
import { FocusableButton } from "../layout/FocusableButton";
import { Switch } from "../ui/switch";

interface VegaSyncInternetSectionProps {
  settings: DesktopLanSyncSettings;
  onUpdateSettings: (next: DesktopLanSyncSettings) => void;
}

export const VegaSyncInternetSection: React.FC<VegaSyncInternetSectionProps> = ({
  settings,
  onUpdateSettings,
}) => {
  const internet = resolveDesktopInternetSettings(settings.internet);
  const [signalUrl, setSignalUrl] = useState(internet.signalingUrl);
  const [stunInput, setStunInput] = useState(internet.stunUrls.join(", "));

  useEffect(() => {
    setSignalUrl(internet.signalingUrl);
    setStunInput(internet.stunUrls.join(", "));
  }, [internet.signalingUrl, internet.stunUrls.join(",")]);

  const patchInternet = (patch: Partial<typeof internet>) => {
    onUpdateSettings({
      ...settings,
      internet: resolveDesktopInternetSettings({ ...internet, ...patch }),
    });
  };

  const handleSave = () => {
    const stunUrls = stunInput
      .split(",")
      .map((s) => s.trim())
      .filter((s) => /^stuns?:/i.test(s));
    patchInternet({ signalingUrl: signalUrl.trim(), stunUrls });
    toast("Saved Internet P2P settings");
  };

  return (
    <section className="settings-group">
      <h2>
        <Globe /> Optional Internet P2P Sync
      </h2>
      <div className="settings-card">
        <div className="settings-row">
          <div className="settings-info">
            <h3 className="label-lg">Allow internet P2P fallback</h3>
            <p className="body-md text-muted">
              Tries local LAN first. When away from home Wi-Fi, syncs library metadata
              across paired Desktop and Mobile devices through your signaling server. File
              downloads and uploads run over local Wi-Fi only.
            </p>
          </div>
          <Switch
            checked={internet.enabled}
            onCheckedChange={(checked) => patchInternet({ enabled: checked })}
            aria-label="Allow internet P2P fallback"
          />
        </div>
        <div className="settings-divider" />
        <div className="settings-row">
          <div className="settings-info">
            <h3 className="label-lg">Allow relay for library only</h3>
            <p className="body-md text-muted">
              Permit TURN relay fallback strictly for small library metadata updates when a
              direct connection is unavailable.
            </p>
          </div>
          <Switch
            checked={internet.relayPolicy === "library_only"}
            onCheckedChange={(checked) =>
              patchInternet({ relayPolicy: checked ? "library_only" : "off" })
            }
            aria-label="Allow relay for library only"
          />
        </div>
        <div className="settings-divider" />
        <div style={{ display: "grid", gap: 10, padding: "12px 16px" }}>
          <input
            type="text"
            value={signalUrl}
            onChange={(e) => setSignalUrl(e.target.value)}
            placeholder="Signaling URL (wss://your-worker.example)"
            aria-label="Signaling server URL"
            className="settings-search-input"
            style={{ paddingLeft: 12 }}
          />
          <input
            type="text"
            value={stunInput}
            onChange={(e) => setStunInput(e.target.value)}
            placeholder="STUN URLs (comma-separated stun:...)"
            aria-label="STUN server URLs"
            className="settings-search-input"
            style={{ paddingLeft: 12 }}
          />
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <FocusableButton className="theme-toggle-btn" onClick={handleSave}>
              Save P2P settings
            </FocusableButton>
          </div>
        </div>
      </div>
    </section>
  );
};
