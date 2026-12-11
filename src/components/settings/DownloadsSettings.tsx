import React, { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  LuDownload as Download,
  LuFolderOpen as FolderOpen,
  LuMinus as Minus,
  LuPlus as Plus,
} from "react-icons/lu";
import {
  MAX_DOWNLOAD_CONNECTIONS,
  MIN_DOWNLOAD_CONNECTIONS,
  settingsStorage,
} from "../../lib/storage";
import { syncFromSharedFolder } from "../../lib/sync/syncService";
import { useDownloadStore } from "../../lib/zustand/downloadStore";
import { FocusableButton } from "../layout/FocusableButton";
import { FocusableSlider } from "./SubtitleSettings";

export const DownloadsSettings: React.FC = () => {
  const [downloadLocation, setDownloadLocation] = useState<string>(() =>
    settingsStorage.getDownloadLocation(),
  );
  const [downloadConcurrency, setDownloadConcurrency] = useState<number>(() =>
    settingsStorage.getDownloadConcurrency(),
  );
  const [downloadConnections, setDownloadConnections] = useState<number>(() =>
    settingsStorage.getDownloadConnections(),
  );

  const isAndroid = navigator.userAgent.toLowerCase().includes("android");

  useEffect(() => {
    setDownloadLocation(settingsStorage.getDownloadLocation());
    setDownloadConcurrency(settingsStorage.getDownloadConcurrency());
    setDownloadConnections(settingsStorage.getDownloadConnections());
  }, []);

  const handleChangeDir = async () => {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
      });
      if (selected && typeof selected === "string") {
        setDownloadLocation(selected);
        settingsStorage.setDownloadLocation(selected);
        syncFromSharedFolder().catch((err) =>
          console.warn("[VegaSync] Folder change sync failed:", err),
        );
      }
    } catch (err) {
      console.error("Failed to open dialog:", err);
    }
  };

  const handleResetDir = () => {
    setDownloadLocation("vega");
    settingsStorage.resetDownloadLocation();
    syncFromSharedFolder().catch((err) =>
      console.warn("[VegaSync] Folder reset sync failed:", err),
    );
  };

  const updateDownloadConcurrency = (value: number) => {
    const next = Math.min(Math.max(value, 1), 5);
    setDownloadConcurrency(next);
    settingsStorage.setDownloadConcurrency(next);
    useDownloadStore.getState().scheduleDownloads();
  };

  return (
    <div className="settings-subspace-sections">
      <section className="settings-group">
        <h2>
          <Download /> Download Manager
        </h2>
        <div className="settings-card">
          {/* Download Directory */}
          <div className="settings-row">
            <div className="settings-info">
              <h3 className="label-lg">Download Directory</h3>
              <p className="body-md text-muted" style={{ wordBreak: "break-all" }}>
                {isAndroid
                  ? "Internal App Storage (Recommended for Android)"
                  : downloadLocation === "vega"
                    ? "Default (Documents/VegaDownloads)"
                    : downloadLocation}
              </p>
            </div>
            {!isAndroid && (
              <div className="settings-row-actions">
                <FocusableButton
                  className="theme-toggle-btn active"
                  onClick={handleChangeDir}
                >
                  <FolderOpen size={16} /> Change
                </FocusableButton>
                {downloadLocation !== "vega" && (
                  <FocusableButton
                    className="theme-toggle-btn"
                    onClick={handleResetDir}
                  >
                    Reset
                  </FocusableButton>
                )}
              </div>
            )}
          </div>

          <div className="settings-divider" />

          {/* Concurrent Downloads */}
          <div className="settings-row">
            <div className="settings-info">
              <h3 className="label-lg">Concurrent Downloads</h3>
              <p className="body-md text-muted">
                Extra downloads wait in a FIFO queue. Default is 2.
              </p>
            </div>
            <div className="number-stepper">
              <FocusableButton
                className="number-stepper-btn"
                disabled={downloadConcurrency <= 1}
                onClick={() => updateDownloadConcurrency(downloadConcurrency - 1)}
                aria-label="Fewer concurrent downloads"
              >
                <Minus size={15} />
              </FocusableButton>
              <span className="number-stepper-value">{downloadConcurrency}</span>
              <FocusableButton
                className="number-stepper-btn"
                disabled={downloadConcurrency >= 5}
                onClick={() => updateDownloadConcurrency(downloadConcurrency + 1)}
                aria-label="More concurrent downloads"
              >
                <Plus size={15} />
              </FocusableButton>
            </div>
          </div>

          <div className="settings-divider" />

          {/* Connections per Download */}
          <div className="settings-row">
            <div className="settings-info">
              <h3 className="label-lg">Connections per Download</h3>
              <p className="body-md text-muted">
                Faster on servers that limit speed per connection. Applies to new
                and resumed downloads.
              </p>
            </div>
            <div className="slider-control">
              <FocusableSlider
                min={MIN_DOWNLOAD_CONNECTIONS}
                max={MAX_DOWNLOAD_CONNECTIONS}
                step={1}
                value={downloadConnections}
                onChange={(event: { target: { value: string | number } }) => {
                  const next = Number(event.target.value);
                  settingsStorage.setDownloadConnections(next);
                  setDownloadConnections(next);
                }}
              />
              <span className="slider-value">{downloadConnections}</span>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
};
