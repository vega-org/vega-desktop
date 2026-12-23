import React, { useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  LuShieldCheck as ShieldCheck,
  LuX as X,
} from 'react-icons/lu';
import { useDialogFocusBoundary } from '../../lib/hooks/useDialogFocusBoundary';
import { openExternalUrl } from '../../lib/updater/appUpdater';
import {
  OTA_RELEASES_URL,
  formatDesktopOtaProvenanceMarkdown,
  resetDesktopOtaToEmbedded,
  type DesktopOtaStatus,
} from '../../lib/updater/otaUpdater';
import { toast } from '../../lib/zustand/toastStore';
import { FocusableButton } from '../layout/FocusableButton';
import { ReleaseNotesMarkdown } from './ReleaseNotesMarkdown';
import './AppUpdateDialog.css';

interface OtaBundleInfoDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  status: DesktopOtaStatus | null;
  restoreFocusKey?: string;
}

export const OtaBundleInfoDialog: React.FC<OtaBundleInfoDialogProps> = ({
  open,
  onOpenChange,
  status,
  restoreFocusKey,
}) => {
  const [resetting, setResetting] = useState(false);

  const { ref, DialogFocusProvider } = useDialogFocusBoundary({
    isOpen: open,
    focusKey: 'OTA_BUNDLE_INFO_DIALOG',
    preferredChildFocusKey: 'OTA_BUNDLE_INFO_CLOSE',
    restoreFocusKey,
  });

  if (!open || !status) return null;

  const active = status.active;
  const staged = status.staged;
  const hasOverride = Boolean(active || staged);
  const title = active
    ? `Installed OTA (${active.shortSha || active.version})`
    : `Built-in Bundle (v${status.appVersion})`;

  const markdown = active
    ? formatDesktopOtaProvenanceMarkdown(active, undefined, { fullHash: true })
    : [
        status.buildCommitSha
          ? `Running the original frontend packaged in this app release (commit \`${status.buildCommitSha.slice(0, 7)}\`).`
          : 'Running the original frontend packaged in this app release.',
        '',
        `**Runtime**: \`${status.runtimeVersion}\``,
        staged
          ? `**Staged for next launch**: OTA \`${staged.shortSha || staged.version}\``
          : '',
      ]
        .filter(Boolean)
        .join('\n');

  const handleOpenGitHub = () => {
    const url = active?.releaseUrl || active?.commitUrl || OTA_RELEASES_URL;
    void openExternalUrl(url);
  };

  const handleReset = async () => {
    setResetting(true);
    try {
      await resetDesktopOtaToEmbedded();
      setResetting(false);
      onOpenChange(false);
    } catch (error) {
      setResetting(false);
      toast({
        title: 'Reset Failed',
        message:
          error instanceof Error
            ? error.message
            : 'Could not reset to the built-in bundle.',
        type: 'error',
      });
    }
  };

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (resetting) return;
        onOpenChange(next);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="extensions-dialog-overlay" />
        <DialogFocusProvider>
          <Dialog.Content
            ref={ref as any}
            className="extensions-dialog-content app-update-dialog"
            onOpenAutoFocus={(event) => event.preventDefault()}
          >
            <div className="extensions-dialog-header">
              <div className="app-update-title-row">
                <span className="app-update-icon" aria-hidden="true">
                  <ShieldCheck size={20} />
                </span>
                <div className="app-update-heading">
                  <Dialog.Title>{title}</Dialog.Title>
                  <span className="app-update-version-pill">
                    {status.runtimeVersion}
                  </span>
                </div>
              </div>
              <FocusableButton
                className="extensions-dialog-close"
                focusKey="OTA_BUNDLE_INFO_X"
                onClick={() => onOpenChange(false)}
                aria-label="Close bundle details"
              >
                <X size={20} />
              </FocusableButton>
            </div>

            <Dialog.Description className="app-update-subtitle">
              {active
                ? 'Verified JS & UI bundle served from local storage.'
                : 'Embedded JS & UI bundle shipped inside this Vega installer.'}
            </Dialog.Description>

            <div className="app-update-notes-label">Bundle Details</div>
            <div className="app-update-notes" tabIndex={0}>
              <ReleaseNotesMarkdown markdown={markdown} />
            </div>

            <div className="extensions-dialog-actions">
              {hasOverride && (
                <FocusableButton
                  className="dialog-text-button"
                  focusKey="OTA_BUNDLE_RESET"
                  disabled={resetting}
                  onClick={() => void handleReset()}
                >
                  {resetting ? 'Resetting...' : 'Reset to Built-in'}
                </FocusableButton>
              )}
              {active && (
                <FocusableButton
                  className="dialog-text-button"
                  focusKey="OTA_BUNDLE_GITHUB"
                  onClick={handleOpenGitHub}
                >
                  Open on GitHub
                </FocusableButton>
              )}
              <FocusableButton
                className="dialog-primary-button"
                focusKey="OTA_BUNDLE_INFO_CLOSE"
                onClick={() => onOpenChange(false)}
              >
                Close
              </FocusableButton>
            </div>
          </Dialog.Content>
        </DialogFocusProvider>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
