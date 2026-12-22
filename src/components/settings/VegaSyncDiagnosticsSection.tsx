import React, { useState } from "react";
import { LuFileText as FileText, LuDownload as Download } from "react-icons/lu";
import {
  buildDesktopV1CompatHistoryExport,
  buildRedactedDesktopSyncDiagnostics,
  createDesktopSyncRepository,
  type DesktopLanSyncSettings,
  type DeviceRecord,
} from "../../lib/sync/v2";
import { toast } from "../../lib/zustand/toastStore";
import { FocusableButton } from "../layout/FocusableButton";

interface VegaSyncDiagnosticsSectionProps {
  settings: DesktopLanSyncSettings;
  devices: DeviceRecord[];
}

function periodKeyUtc(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export const VegaSyncDiagnosticsSection: React.FC<VegaSyncDiagnosticsSectionProps> = ({
  settings,
  devices,
}) => {
  const [busy, setBusy] = useState(false);

  const handleCopyDiagnostics = async () => {
    setBusy(true);
    try {
      const repo = createDesktopSyncRepository();
      const [counts, pendingChanges, rejectedOps, transfers, usageRecords] = await Promise.all([
        repo.getLibraryCounts(),
        repo.countPendingChanges ? repo.countPendingChanges() : Promise.resolve(0),
        repo.listRejectedOps ? repo.listRejectedOps() : Promise.resolve([]),
        repo.listTransfers ? repo.listTransfers() : Promise.resolve([]),
        repo.listNetworkUsage ? repo.listNetworkUsage(periodKeyUtc()) : Promise.resolve([]),
      ]);
      const report = buildRedactedDesktopSyncDiagnostics({
        settings,
        devices,
        counts,
        pendingChanges,
        rejectedOps,
        transfers,
        usageRecords,
      });
      await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
      toast("Copied redacted sync diagnostics");
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not export diagnostics");
    } finally {
      setBusy(false);
    }
  };

  const handleV1Export = async () => {
    setBusy(true);
    try {
      const repo = createDesktopSyncRepository();
      const [counts, page] = await Promise.all([
        repo.getLibraryCounts(),
        repo.readHistoryPage({ limit: 50 }),
      ]);
      const payload = buildDesktopV1CompatHistoryExport(page.items, counts.historyTotal);
      await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
      toast(
        `Copied V1 export (${payload.exportedCount} of ${payload.totalHistoryInV2} items; V2 DB untouched)`,
      );
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not build V1 compatibility export");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-group">
      <h2>
        <FileText /> Diagnostics &amp; Rollback
      </h2>
      <div className="settings-card">
        <div className="settings-row">
          <div className="settings-info">
            <h3 className="label-lg">Redacted sync diagnostics</h3>
            <p className="body-md text-muted">
              Copies protocol version, counts, transfer states, and pause codes without titles,
              URLs, paths, keys, or device IDs.
            </p>
          </div>
          <FocusableButton
            className="theme-toggle-btn"
            disabled={busy}
            onClick={() => void handleCopyDiagnostics()}
          >
            Copy diagnostics
          </FocusableButton>
        </div>
        <div className="settings-divider" />
        <div className="settings-row">
          <div className="settings-info">
            <h3 className="label-lg">V1 compatibility export (50-item cap)</h3>
            <p className="body-md text-muted">
              Exports only the newest 50 history entries for legacy downgrade. Never modifies or
              truncates the V2 database.
            </p>
          </div>
          <FocusableButton
            className="theme-toggle-btn"
            disabled={busy}
            onClick={() => void handleV1Export()}
          >
            <Download size={15} /> Copy V1 export
          </FocusableButton>
        </div>
      </div>
    </section>
  );
};
