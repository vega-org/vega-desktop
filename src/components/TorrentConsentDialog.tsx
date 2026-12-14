import * as Dialog from "@radix-ui/react-dialog";
import { LuTriangleAlert } from "react-icons/lu";
import { useTorrentConsentStore } from "../lib/zustand/torrentConsentStore";
import { useDialogFocusBoundary } from "../lib/hooks/useDialogFocusBoundary";
import { FocusableButton } from "./layout/FocusableButton";
import "./VerificationConsentDialog.css";

export function TorrentConsentDialog() {
  const request = useTorrentConsentStore((state) => state.requests[0]);
  const { ref, DialogFocusProvider } = useDialogFocusBoundary({
    isOpen: Boolean(request),
    focusKey: "TORRENT_CONSENT",
    preferredChildFocusKey: "TORRENT_CANCEL",
  });

  if (!request) return null;

  const targetNoun = request.action === "download" ? "download" : "stream";

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) request.finish(false);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="extensions-dialog-overlay" />
        <DialogFocusProvider>
          <Dialog.Content
            ref={ref as any}
            className="extensions-dialog-content verification-consent"
            onOpenAutoFocus={(event) => {
              event.preventDefault();
            }}
          >
            <span className="verification-consent-icon">
              <LuTriangleAlert size={24} />
            </span>
            <Dialog.Title>Enable P2P Torrenting?</Dialog.Title>
            <Dialog.Description>
              This {targetNoun} uses P2P torrenting. Your IP address will be
              exposed to other peers unless you use a VPN.
            </Dialog.Description>
            <p className="verification-consent-help">
              Note: Cloudflare WARP on desktop only covers HTTP/HTTPS requests,
              not P2P torrents. You can change torrent or seeding settings
              anytime in Settings → Player Controls.
            </p>
            <div className="extensions-dialog-actions">
              <FocusableButton
                className="dialog-text-button"
                focusKey="TORRENT_CANCEL"
                onClick={() => request.finish(false)}
              >
                Cancel
              </FocusableButton>
              <FocusableButton
                className="dialog-primary-button"
                focusKey="TORRENT_ENABLE"
                onClick={() => request.finish(true)}
              >
                Enable Torrent
              </FocusableButton>
            </div>
          </Dialog.Content>
        </DialogFocusProvider>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
