import React, { useCallback, useEffect, useState } from "react";
import { LuArrowLeftRight as ArrowLeftRight, LuTrash2 as Trash2 } from "react-icons/lu";
import {
  cancelLanTransfer,
  createDesktopSyncRepository,
  type NetworkUsageRecord,
  type TransferRecord,
} from "../../lib/sync/v2";
import { toast } from "../../lib/zustand/toastStore";
import { FocusableButton } from "../layout/FocusableButton";

function currentPeriodKey(): string {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function formatBytes(bytes: number): string {
  const safe = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  if (safe < 1024) return `${Math.round(safe)} B`;
  const kb = safe / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function labelForState(rec: TransferRecord): string {
  if (rec.pauseReason) return `${rec.state} (${rec.pauseReason.replace(/_/g, " ")})`;
  return rec.state;
}

export const VegaSyncTransfersSection: React.FC = () => {
  const [transfers, setTransfers] = useState<TransferRecord[]>([]);
  const [usage, setUsage] = useState<NetworkUsageRecord[]>([]);
  const [speeds, setSpeeds] = useState<Record<string, number>>({});
  const prevBytesRef = React.useRef<Record<string, { bytes: number; ts: number }>>({});

  const loadData = useCallback(async () => {
    try {
      const repo = createDesktopSyncRepository();
      const [nextTransfers, nextUsage] = await Promise.all([
        repo.listTransfers ? repo.listTransfers() : Promise.resolve([]),
        repo.listNetworkUsage
          ? repo.listNetworkUsage(currentPeriodKey())
          : Promise.resolve([]),
      ]);
      const now = Date.now();
      const nextSpeeds: Record<string, number> = {};
      for (const rec of nextTransfers) {
        const prev = prevBytesRef.current[rec.transferId];
        if (prev && rec.verifiedBytes > prev.bytes && now > prev.ts && rec.state === "transferring") {
          nextSpeeds[rec.transferId] = Math.round(
            ((rec.verifiedBytes - prev.bytes) / (now - prev.ts)) * 1000,
          );
        } else {
          nextSpeeds[rec.transferId] = 0;
        }
        prevBytesRef.current[rec.transferId] = { bytes: rec.verifiedBytes, ts: now };
      }
      setSpeeds(nextSpeeds);
      setTransfers(nextTransfers);
      setUsage(nextUsage);
    } catch {
      // Ignore unavailable stats when store is not initialized yet.
    }
  }, []);

  useEffect(() => {
    void loadData();
    let disposed = false;
    let unlisten: (() => void) | undefined;
    import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen("vega-sync-v2-file-received", () => {
          if (!disposed) void loadData();
        }),
      )
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});
    const timer = window.setInterval(() => void loadData(), 5000);
    return () => {
      disposed = true;
      unlisten?.();
      window.clearInterval(timer);
    };
  }, [loadData]);

  const handleCancel = async (transferId: string) => {
    try {
      await cancelLanTransfer(transferId);
      await loadData();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not cancel transfer");
    }
  };

  const handleDelete = async (transferId: string) => {
    try {
      const repo = createDesktopSyncRepository();
      if (repo.deleteTransfer) {
        await repo.deleteTransfer(transferId);
        setTransfers((prev) => prev.filter((item) => item.transferId !== transferId));
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not remove transfer record");
    }
  };

  const sentBytes = usage
    .filter((u) => u.direction === "send")
    .reduce((sum, u) => sum + u.bytes, 0);
  const receivedBytes = usage
    .filter((u) => u.direction === "receive")
    .reduce((sum, u) => sum + u.bytes, 0);
  const videoBytes = usage
    .filter((u) => u.category === "video")
    .reduce((sum, u) => sum + u.bytes, 0);
  const subBytes = usage
    .filter((u) => u.category === "subtitle")
    .reduce((sum, u) => sum + u.bytes, 0);

  return (
    <section className="settings-group">
      <h2>
        <ArrowLeftRight /> LAN File Transfers
      </h2>
      <div className="settings-card">
        <div className="settings-row">
          <div className="settings-info">
            <h3 className="label-lg">This Month ({currentPeriodKey()})</h3>
            <p className="body-md text-muted">
              Sent: {formatBytes(sentBytes)} · Received: {formatBytes(receivedBytes)} · Video:{" "}
              {formatBytes(videoBytes)} · Subtitles: {formatBytes(subBytes)}
            </p>
          </div>
          <FocusableButton
            className="theme-toggle-btn"
            onClick={() => void loadData()}
          >
            Refresh
          </FocusableButton>
        </div>

        {transfers.length === 0 ? (
          <>
            <div className="settings-divider" />
            <div className="settings-row">
              <div className="settings-info">
                <h3 className="label-lg">No transfers yet</h3>
                <p className="body-md text-muted">
                  Start transfers from your paired phone in Settings → Data management → Vega Sync (LAN).
                </p>
              </div>
            </div>
          </>
        ) : (
          transfers.map((rec) => {
            const pct =
              rec.totalBytes > 0
                ? Math.min(100, Math.round((rec.verifiedBytes / rec.totalBytes) * 100))
                : 0;
            const canRemove =
              rec.state === "completed" || rec.state === "cancelled" || rec.state === "failed";
            const canCancel = rec.state !== "completed" && rec.state !== "cancelled";
            const bps = speeds[rec.transferId] ?? 0;
            return (
              <React.Fragment key={rec.transferId}>
                <div className="settings-divider" />
                <div className="settings-row" style={{ alignItems: "flex-start" }}>
                  <div className="settings-info" style={{ flex: 1 }}>
                    <h3 className="label-lg">
                      {rec.direction === "upload" ? "Incoming" : "Outgoing"} · {rec.mediaKey}
                    </h3>
                    <p className="body-md text-muted">
                      {labelForState(rec)} · {formatBytes(rec.verifiedBytes)} /{" "}
                      {formatBytes(rec.totalBytes)} ({pct}%)
                      {bps > 0 ? ` · ${formatBytes(bps)}/s` : ""}
                    </p>
                    <div
                      style={{
                        height: 6,
                        width: "100%",
                        maxWidth: 360,
                        borderRadius: 4,
                        marginTop: 6,
                        overflow: "hidden",
                        background: "rgba(128,128,128,0.22)",
                      }}
                    >
                      <div
                        style={{
                          height: "100%",
                          width: `${pct}%`,
                          background: "var(--accent, #e50914)",
                        }}
                      />
                    </div>
                  </div>
                  <div className="settings-row-actions">
                    {canCancel && (
                      <FocusableButton
                        className="theme-toggle-btn"
                        onClick={() => void handleCancel(rec.transferId)}
                      >
                        Cancel
                      </FocusableButton>
                    )}
                    {canRemove && (
                      <FocusableButton
                        className="theme-toggle-btn"
                        onClick={() => void handleDelete(rec.transferId)}
                      >
                        <Trash2 size={15} /> Clear
                      </FocusableButton>
                    )}
                  </div>
                </div>
              </React.Fragment>
            );
          })
        )}
      </div>
    </section>
  );
};
