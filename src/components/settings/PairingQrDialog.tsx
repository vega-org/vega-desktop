import React, { useEffect, useMemo, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import qrcode from "qrcode-generator";
import { LuCheck as Check, LuCopy as Copy, LuRefreshCw as RefreshCw, LuX as X } from "react-icons/lu";
import { useDialogFocusBoundary } from "../../lib/hooks/useDialogFocusBoundary";
import {
  approveLanPairing,
  createLanPairingInvite,
  listPendingLanPairings,
  rejectLanPairing,
  type PairingInviteView,
  type PendingPairingView,
} from "../../lib/sync/v2";
import { toast } from "../../lib/zustand/toastStore";
import { FocusableButton } from "../layout/FocusableButton";
import "./BackupExportDialog.css";

interface PairingQrDialogProps {
  open: boolean;
  allowedCategories: string[];
  onOpenChange: (open: boolean) => void;
  onPaired: () => void;
  restoreFocusKey?: string;
}

function PairingQrSvg({ uri }: { uri: string }) {
  const { path, size } = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(uri);
    qr.make();
    const count = qr.getModuleCount();
    let d = "";
    for (let row = 0; row < count; row += 1) {
      for (let col = 0; col < count; col += 1) {
        if (qr.isDark(row, col)) d += `M${col} ${row}h1v1h-1z`;
      }
    }
    return { path: d, size: count + 8 };
  }, [uri]);

  return (
    <svg
      viewBox={`-4 -4 ${size} ${size}`}
      role="img"
      aria-label="Vega Sync pairing QR code"
      style={{
        width: 220,
        height: 220,
        background: "#ffffff",
        borderRadius: 12,
        padding: 8,
        display: "block",
        margin: "0 auto",
      }}
    >
      <path d={path} fill="#000000" />
    </svg>
  );
}

export const PairingQrDialog: React.FC<PairingQrDialogProps> = ({
  open,
  allowedCategories,
  onOpenChange,
  onPaired,
  restoreFocusKey = "SETTINGS_SYNC_PAIR",
}) => {
  const [invite, setInvite] = useState<PairingInviteView | null>(null);
  const [pending, setPending] = useState<PendingPairingView[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const { ref, DialogFocusProvider } = useDialogFocusBoundary({
    isOpen: open,
    focusKey: "SYNC_PAIR_QR_DIALOG",
    preferredChildFocusKey: "SYNC_PAIR_QR_CLOSE",
    restoreFocusKey,
  });

  const generateInvite = async () => {
    setError("");
    setBusy(true);
    try {
      const next = await createLanPairingInvite();
      setInvite(next);
      setCopied(false);
      setNowMs(Date.now());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create pairing QR code.");
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!open) {
      setInvite(null);
      setPending([]);
      setError("");
      setCopied(false);
      return;
    }
    void generateInvite();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const poll = window.setInterval(() => {
      setNowMs(Date.now());
      void listPendingLanPairings()
        .then(setPending)
        .catch(() => {});
    }, 2000);
    return () => window.clearInterval(poll);
  }, [open]);

  const secondsLeft = invite ? Math.max(0, Math.ceil((invite.expiresAtMs - nowMs) / 1000)) : 0;

  const handleCopy = async () => {
    if (!invite) return;
    try {
      await navigator.clipboard.writeText(invite.qrUri);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      toast("Could not copy pairing code");
    }
  };

  const handleApprove = async (request: PendingPairingView) => {
    setBusy(true);
    try {
      const approvedCats = request.requestedCategories.filter((c) => allowedCategories.includes(c));
      if (!approvedCats.length) throw new Error("No shared categories. Select a category on both devices.");
      await approveLanPairing(request.requestId, approvedCats);
      toast(`Paired with ${request.phoneName}`);
      onPaired();
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not approve pairing request.");
    } finally {
      setBusy(false);
    }
  };

  const handleReject = async (requestId: string) => {
    setBusy(true);
    try {
      await rejectLanPairing(requestId);
      setPending((prev) => prev.filter((item) => item.requestId !== requestId));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not reject pairing request.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="extensions-dialog-overlay" />
        <DialogFocusProvider>
          <Dialog.Content
            ref={ref as any}
            className="extensions-dialog-content backup-export-dialog"
            onOpenAutoFocus={(event) => event.preventDefault()}
          >
            <div className="extensions-dialog-header">
              <Dialog.Title>Pair Phone</Dialog.Title>
              <FocusableButton
                className="extensions-dialog-close"
                focusKey="SYNC_PAIR_QR_CLOSE"
                onClick={() => onOpenChange(false)}
                aria-label="Close pairing dialog"
              >
                <X size={20} />
              </FocusableButton>
            </div>
            <Dialog.Description>
              Scan this QR code from Vega Mobile under Data management → Vega Sync (LAN).
            </Dialog.Description>

            {error && <p className="backup-export-warning">{error}</p>}

            {invite && (
              <div style={{ display: "grid", gap: 12, marginTop: 12 }}>
                <PairingQrSvg uri={invite.qrUri} />
                <p className="body-sm text-muted" style={{ textAlign: "center", margin: 0 }}>
                  {secondsLeft > 0
                    ? `Single-use invite expires in ${secondsLeft}s`
                    : "Invite expired — refresh to generate a new code"}
                </p>
                <div style={{ display: "flex", justifyContent: "center", gap: 8 }}>
                  <FocusableButton
                    className="theme-toggle-btn"
                    disabled={busy}
                    onClick={() => void handleCopy()}
                  >
                    {copied ? <Check size={15} /> : <Copy size={15} />}
                    {copied ? "Copied" : "Copy code"}
                  </FocusableButton>
                  <FocusableButton
                    className="theme-toggle-btn"
                    disabled={busy}
                    onClick={() => void generateInvite()}
                  >
                    <RefreshCw size={15} /> Refresh QR
                  </FocusableButton>
                </div>
                <div
                  style={{
                    fontSize: 12,
                    opacity: 0.85,
                    padding: "8px 10px",
                    borderRadius: 8,
                    background: "rgba(128,128,128,0.12)",
                    wordBreak: "break-all",
                  }}
                >
                  <div><strong>Address:</strong> {invite.endpoints[0] || "—"}</div>
                  <div><strong>Invite ID:</strong> {invite.inviteId}</div>
                  <div><strong>Secret:</strong> {invite.inviteSecret}</div>
                  <div><strong>Desktop ID:</strong> {invite.desktopDeviceId}</div>
                  <div><strong>Fingerprint:</strong> {invite.desktopFingerprint}</div>
                  {invite.tlsFingerprint && (
                    <div><strong>TLS Pin:</strong> {invite.tlsFingerprint}</div>
                  )}
                </div>
              </div>
            )}

            {pending.length > 0 && (
              <div className="backup-export-list" style={{ marginTop: 14 }}>
                {pending.map((req) => {
                  const permitted = req.requestedCategories.filter((c) => allowedCategories.includes(c));
                  return (
                    <div key={req.requestId} className="backup-export-row">
                      <div className="backup-export-row-info">
                        <h3>{req.phoneName}</h3>
                        <p>
                          Verification code: <strong>{req.confirmationCode}</strong> ·{" "}
                          {permitted.length > 0
                            ? permitted.join(", ")
                            : "No shared categories enabled"}
                        </p>
                      </div>
                      <div style={{ display: "flex", gap: 8 }}>
                        <FocusableButton
                          className="theme-toggle-btn"
                          disabled={busy}
                          onClick={() => void handleReject(req.requestId)}
                        >
                          Reject
                        </FocusableButton>
                        <FocusableButton
                          className="theme-toggle-btn active"
                          disabled={busy || permitted.length === 0}
                          onClick={() => void handleApprove(req)}
                        >
                          Approve
                        </FocusableButton>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Dialog.Content>
        </DialogFocusProvider>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
