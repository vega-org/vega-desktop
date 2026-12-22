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
import { getDesktopSyncRoot } from "../../lib/sync/desktopManifestStorage";
import { syncFromSharedFolder } from "../../lib/sync/syncService";
import {
  createDesktopSyncRepository,
  setLanSyncDownloadRoot,
  type AssetWithLocalFile,
  type DeviceRecord,
} from "../../lib/sync/v2";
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
  const [selectedDevices, setSelectedDevices] = useState<DeviceRecord[]>([]);
  const [localAssets, setLocalAssets] = useState<AssetWithLocalFile[]>([]);
  const [sharedMap, setSharedMap] = useState<Record<string, string[]>>({});

  const isAndroid = navigator.userAgent.toLowerCase().includes("android");

  useEffect(() => {
    setDownloadLocation(settingsStorage.getDownloadLocation());
    setDownloadConcurrency(settingsStorage.getDownloadConcurrency());
    setDownloadConnections(settingsStorage.getDownloadConnections());
    void (async () => {
      try {
        const repo = createDesktopSyncRepository();
        const devs = (await repo.listDevices()).filter(
          (d) => d.pairingState === "trusted" && (d.assetShareMode ?? "selected") === "selected",
        );
        setSelectedDevices(devs);
        if (devs.length > 0) {
          const assets: AssetWithLocalFile[] = [];
          let afterKey: string | undefined;
          while (true) {
            const page = await repo.readAssetsPage(afterKey, 250);
            for (const item of page.items) {
              if (!item.asset.isSubtitle && item.localFile?.availability === "available") {
                assets.push(item);
              }
            }
            if (!page.hasMore || page.items.length === 0) break;
            afterKey = page.items[page.items.length - 1].asset.mediaKey;
          }
          setLocalAssets(assets);
          const nextMap: Record<string, string[]> = {};
          for (const d of devs) {
            nextMap[d.deviceId] = repo.listPeerSharedAssets
              ? await repo.listPeerSharedAssets(d.deviceId)
              : [];
          }
          setSharedMap(nextMap);
        }
      } catch {
        // Ignore when desktop sync store is not yet initialized.
      }
    })();
  }, []);

  const toggleAssetShared = async (deviceId: string, mediaKey: string) => {
    const repo = createDesktopSyncRepository();
    if (!repo.setPeerSharedAsset) return;
    const current = sharedMap[deviceId] ?? [];
    const nextShared = !current.includes(mediaKey);
    await repo.setPeerSharedAsset(deviceId, mediaKey, nextShared);
    setSharedMap((prev) => ({
      ...prev,
      [deviceId]: nextShared
        ? [...(prev[deviceId] ?? []), mediaKey]
        : (prev[deviceId] ?? []).filter((k) => k !== mediaKey),
    }));
  };

  const handleChangeDir = async () => {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
      });
      if (selected && typeof selected === "string") {
        setDownloadLocation(selected);
        settingsStorage.setDownloadLocation(selected);
        getDesktopSyncRoot()
          .then((root) => setLanSyncDownloadRoot(root))
          .catch(() => {});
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
    getDesktopSyncRoot()
      .then((root) => setLanSyncDownloadRoot(root))
      .catch(() => {});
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

      {selectedDevices.length > 0 && localAssets.length > 0 && (
        <section className="settings-group">
          <h2>
            <Download /> LAN Shared Downloads
          </h2>
          <div className="settings-card">
            {localAssets.slice(0, 50).map((entry, idx) => (
              <React.Fragment key={entry.asset.mediaKey}>
                {idx > 0 && <div className="settings-divider" />}
                <div className="settings-row">
                  <div className="settings-info">
                    <h3 className="label-lg">{entry.asset.title}</h3>
                    <p className="body-md text-muted">{entry.asset.mediaType}</p>
                  </div>
                  <div className="settings-row-actions">
                    {selectedDevices.map((dev) => {
                      const shared = (sharedMap[dev.deviceId] ?? []).includes(entry.asset.mediaKey);
                      return (
                        <FocusableButton
                          key={dev.deviceId}
                          className={`theme-toggle-btn ${shared ? "active" : ""}`}
                          onClick={() => void toggleAssetShared(dev.deviceId, entry.asset.mediaKey)}
                        >
                          {shared ? `Shared: ${dev.displayName}` : `Share: ${dev.displayName}`}
                        </FocusableButton>
                      );
                    })}
                  </div>
                </div>
              </React.Fragment>
            ))}
          </div>
        </section>
      )}
    </div>
  );
};
