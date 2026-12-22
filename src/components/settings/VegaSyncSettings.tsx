import React, { useCallback, useEffect, useState } from "react";
import { LuRefreshCw as RefreshCw } from "react-icons/lu";
import {
  approveLanPairing,
  createDesktopSyncRepository,
  getEnabledDesktopCategories,
  getLanSyncHostStatus,
  listPendingLanPairings,
  readDesktopLanSyncSettings,
  rejectLanPairing,
  setLanSyncCategories,
  startLanSyncHost,
  stopDesktopP2pHost,
  stopLanSyncHost,
  SYNC_CATEGORY_META,
  syncDesktopP2pHosts,
  unpairLanDevice,
  updateLanDeviceCategories,
  writeDesktopLanSyncSettings,
  type DesktopLanSyncSettings,
  type DeviceRecord,
  type LanSyncStatus,
  type PendingPairingView,
  type SyncCategory,
} from "../../lib/sync/v2";
import {
  captureDesktopFeedToV2,
  captureDesktopProvidersToV2,
  ensureSyncV2Initialized,
  getSyncV2InitError,
  retrySyncV2Migration,
} from "../../lib/sync/syncService";
import { getDesktopSyncRoot } from "../../lib/sync/desktopManifestStorage";
import { toast } from "../../lib/zustand/toastStore";
import { Switch } from "../ui/switch";
import { PairingQrDialog } from "./PairingQrDialog";
import { VegaSyncDevicesSection } from "./VegaSyncDevicesSection";
import { VegaSyncDiagnosticsSection } from "./VegaSyncDiagnosticsSection";
import { VegaSyncHostSection } from "./VegaSyncHostSection";
import { VegaSyncInternetSection } from "./VegaSyncInternetSection";
import { VegaSyncProviderMetadataSection } from "./VegaSyncProviderMetadataSection";
import { VegaSyncTransfersSection } from "./VegaSyncTransfersSection";

export const VegaSyncSettings: React.FC = () => {
  const [settings, setSettings] = useState<DesktopLanSyncSettings>(() =>
    readDesktopLanSyncSettings(),
  );
  const [status, setStatus] = useState<LanSyncStatus | null>(null);
  const [devices, setDevices] = useState<DeviceRecord[]>([]);
  const [pending, setPending] = useState<PendingPairingView[]>([]);
  const [pendingChanges, setPendingChanges] = useState(0);
  const [rejectedCount, setRejectedCount] = useState(0);
  const [busy, setBusy] = useState(false);
  const [showQrDialog, setShowQrDialog] = useState(false);
  const [migrationError, setMigrationError] = useState<string | null>(() => getSyncV2InitError());
  const [hasLegacyFolder, setHasLegacyFolder] = useState(false);

  const refreshAll = useCallback(async () => {
    try {
      const repo = createDesktopSyncRepository();
      const [nextStatus, nextDevices, nextPending, nextPendingChanges, nextRejected, legacyRoot] =
        await Promise.all([
          getLanSyncHostStatus(),
          repo.listDevices(),
          listPendingLanPairings(),
          repo.countPendingChanges ? repo.countPendingChanges() : Promise.resolve(0),
          repo.listRejectedOps ? repo.listRejectedOps() : Promise.resolve([]),
          getDesktopSyncRoot().catch(() => ""),
        ]);
      setStatus(nextStatus);
      setDevices(nextDevices);
      setPending(nextPending);
      setPendingChanges(nextPendingChanges);
      setRejectedCount(nextRejected.length);
      setHasLegacyFolder(Boolean(legacyRoot?.trim()));
      setMigrationError(getSyncV2InitError());
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not load LAN sync status");
    }
  }, []);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    if (!status?.running || showQrDialog) return;
    const poll = window.setInterval(() => {
      void listPendingLanPairings()
        .then(setPending)
        .catch(() => {});
    }, 3000);
    return () => window.clearInterval(poll);
  }, [status?.running, showQrDialog]);

  const updateSettings = (next: DesktopLanSyncSettings) => {
    if (next.syncWriterMode === "legacy_folder" && status?.running) {
      stopDesktopP2pHost();
      void stopLanSyncHost()
        .then((nextStatus) => {
          setStatus(nextStatus);
          setPending([]);
        })
        .catch(() => {});
    }
    setSettings(next);
    writeDesktopLanSyncSettings(next);
    if (!next.internet?.enabled || !next.internet?.signalingUrl || next.syncWriterMode !== "builtin_lan") {
      stopDesktopP2pHost();
    } else if (status?.running) {
      void syncDesktopP2pHosts().catch(() => {});
    }
  };

  const handleRetryMigration = async () => {
    setBusy(true);
    try {
      await retrySyncV2Migration();
      setMigrationError(null);
      toast("Sync library migration verified");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Migration validation failed";
      setMigrationError(msg);
      toast(msg);
    } finally {
      setBusy(false);
    }
  };

  const handleToggleHost = async (enable: boolean) => {
    setBusy(true);
    try {
      if (enable) {
        await ensureSyncV2Initialized();
        const initErr = getSyncV2InitError();
        if (initErr) {
          setMigrationError(initErr);
          toast(`Sync blocked until migration succeeds: ${initErr}`);
          return;
        }
        setMigrationError(null);
        if (settings.syncWriterMode !== "builtin_lan") {
          const switched: DesktopLanSyncSettings = { ...settings, syncWriterMode: "builtin_lan" };
          setSettings(switched);
          writeDesktopLanSyncSettings(switched);
        }
        if (settings.categories.feed) {
          await captureDesktopFeedToV2().catch(() => {});
        }
        if (settings.categories.providers) {
          await captureDesktopProvidersToV2().catch(() => {});
        }
        const downloadRoot = await getDesktopSyncRoot().catch(() => undefined);
        const nextStatus = await startLanSyncHost({
          displayName: settings.displayName.trim() || undefined,
          port: settings.port,
          downloadRoot,
        });
        setStatus(nextStatus);
        void syncDesktopP2pHosts().catch(() => {});
        toast("LAN sync host started (folder sync paused)");
      } else {
        stopDesktopP2pHost();
        const nextStatus = await stopLanSyncHost();
        setStatus(nextStatus);
        setPending([]);
        toast("LAN sync host stopped");
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to update LAN sync host");
    } finally {
      setBusy(false);
    }
  };

  const handleCategoryToggle = async (category: SyncCategory, checked: boolean) => {
    const next: DesktopLanSyncSettings = {
      ...settings,
      categories: {
        ...settings.categories,
        [category]: checked,
      },
    };
    const enabled = getEnabledDesktopCategories(next);
    if (enabled.length === 0) {
      toast("Keep at least one sync category enabled");
      return;
    }
    try {
      await setLanSyncCategories(enabled);
    } catch {
      toast("Could not change sync permissions. Try again.");
      return;
    }
    updateSettings(next);
    if (checked && category === "feed") {
      await captureDesktopFeedToV2().catch(() => {});
    }
    if (checked && category === "providers") {
      await captureDesktopProvidersToV2().catch(() => {});
    }
  };

  const handleToggleDeviceCategory = async (device: DeviceRecord, category: SyncCategory) => {
    const hasCat = device.allowedCategories.includes(category);
    const nextCats = hasCat
      ? device.allowedCategories.filter((c) => c !== category)
      : [...device.allowedCategories, category];
    if (nextCats.length === 0) {
      toast("Keep at least one category allowed for this device");
      return;
    }
    try {
      const updated = await updateLanDeviceCategories(device.deviceId, nextCats);
      setDevices((prev) => prev.map((d) => (d.deviceId === updated.deviceId ? updated : d)));
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not update device permissions");
    }
  };

  const handleToggleShareMode = async (device: DeviceRecord, mode: "selected" | "all") => {
    try {
      const repo = createDesktopSyncRepository();
      if (repo.setDeviceAssetShareMode) {
        await repo.setDeviceAssetShareMode(device.deviceId, mode);
        setDevices((prev) =>
          prev.map((d) => (d.deviceId === device.deviceId ? { ...d, assetShareMode: mode } : d)),
        );
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not update sharing mode");
    }
  };

  const handleClearRejected = async () => {
    try {
      const repo = createDesktopSyncRepository();
      await repo.clearRejectedOps?.();
      setRejectedCount(0);
      toast("Cleared rejected sync records");
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not clear rejected records");
    }
  };

  const handleUnpair = async (device: DeviceRecord) => {
    setBusy(true);
    try {
      stopDesktopP2pHost(device.deviceId);
      await unpairLanDevice(device.deviceId);
      setDevices((prev) => prev.filter((d) => d.deviceId !== device.deviceId));
      toast(`Unpaired ${device.displayName}. Local library data was kept.`);
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not unpair device");
    } finally {
      setBusy(false);
    }
  };

  const handleApprovePending = async (req: PendingPairingView) => {
    setBusy(true);
    try {
      const enabled = getEnabledDesktopCategories(settings);
      const allowed = req.requestedCategories.filter((c) => enabled.includes(c as SyncCategory));
      if (!allowed.length) throw new Error("No shared categories. Select a category on both devices.");
      await approveLanPairing(req.requestId, allowed);
      toast(`Paired with ${req.phoneName}`);
      await refreshAll();
      void syncDesktopP2pHosts().catch(() => {});
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not approve pairing");
    } finally {
      setBusy(false);
    }
  };

  const handleRejectPending = async (requestId: string) => {
    setBusy(true);
    try {
      await rejectLanPairing(requestId);
      setPending((prev) => prev.filter((item) => item.requestId !== requestId));
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not reject pairing");
    } finally {
      setBusy(false);
    }
  };

  const enabledCategories = getEnabledDesktopCategories(settings);

  return (
    <div className="settings-subspace-sections">
      <VegaSyncHostSection
        settings={settings}
        status={status}
        pendingChanges={pendingChanges}
        rejectedCount={rejectedCount}
        migrationError={migrationError}
        hasLegacyFolder={hasLegacyFolder}
        busy={busy}
        onToggleHost={(checked) => void handleToggleHost(checked)}
        onOpenQr={() => setShowQrDialog(true)}
        onUpdateSettings={updateSettings}
        onClearRejected={() => void handleClearRejected()}
        onRetryMigration={() => void handleRetryMigration()}
      />

      <section className="settings-group">
        <h2>
          <RefreshCw /> What to Sync
        </h2>
        <div className="settings-card">
          {SYNC_CATEGORY_META.map((item, idx) => (
            <React.Fragment key={item.id}>
              {idx > 0 && <div className="settings-divider" />}
              <div className="settings-row">
                <div className="settings-info">
                  <h3 className="label-lg">{item.label}</h3>
                  <p className="body-md text-muted">{item.description}</p>
                </div>
                <Switch
                  checked={settings.categories[item.id]}
                  onCheckedChange={(checked) => void handleCategoryToggle(item.id, checked)}
                  aria-label={`Sync ${item.label}`}
                />
              </div>
            </React.Fragment>
          ))}
        </div>
      </section>

      <VegaSyncDevicesSection
        pending={pending}
        devices={devices}
        busy={busy}
        onApprovePending={(req) => void handleApprovePending(req)}
        onRejectPending={(requestId) => void handleRejectPending(requestId)}
        onToggleDeviceCategory={(device, category) =>
          void handleToggleDeviceCategory(device, category)
        }
        onToggleShareMode={(device, mode) => void handleToggleShareMode(device, mode)}
        onUnpair={(device) => void handleUnpair(device)}
      />

      <VegaSyncProviderMetadataSection enabled={settings.categories.providers} />

      <VegaSyncInternetSection
        settings={settings}
        onUpdateSettings={updateSettings}
      />

      <VegaSyncTransfersSection />

      <VegaSyncDiagnosticsSection settings={settings} devices={devices} />

      <PairingQrDialog
        open={showQrDialog}
        allowedCategories={enabledCategories}
        onOpenChange={setShowQrDialog}
        onPaired={() => {
          void refreshAll();
          void syncDesktopP2pHosts().catch(() => {});
        }}
        restoreFocusKey="SETTINGS_SYNC_PAIR"
      />
    </div>
  );
};
