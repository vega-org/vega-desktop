import React, { useCallback, useEffect, useState } from 'react';
import { LuCloudDownload as CloudDownload } from 'react-icons/lu';
import { settingsStorage } from '../../lib/storage';
import {
  OTA_STATUS_CHANGE_EVENT,
  checkDesktopOtaUpdates,
  getDesktopOtaStatus,
  type DesktopOtaStatus,
} from '../../lib/updater/otaUpdater';
import { useAppUpdateStore } from '../../lib/zustand/appUpdateStore';
import { FocusableButton } from '../layout/FocusableButton';
import { Switch } from '../ui/switch';
import { OtaBundleInfoDialog } from '../updater/OtaBundleInfoDialog';

export const OtaSettingsSection: React.FC = () => {
  const [otaEnabled, setOtaEnabled] = useState<boolean>(() =>
    settingsStorage.isOtaUpdatesEnabled(),
  );
  const [status, setStatus] = useState<DesktopOtaStatus | null>(null);
  const [checkingOta, setCheckingOta] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const isCheckingGlobal = useAppUpdateStore((state) => state.isChecking);
  const updateStage = useAppUpdateStore((state) => state.stage);

  const loadStatus = useCallback(async () => {
    const next = await getDesktopOtaStatus();
    setStatus(next);
  }, []);

  useEffect(() => {
    setOtaEnabled(settingsStorage.isOtaUpdatesEnabled());
    void loadStatus();
    const handleChange = () => {
      void loadStatus();
    };
    window.addEventListener(OTA_STATUS_CHANGE_EVENT, handleChange);
    return () => window.removeEventListener(OTA_STATUS_CHANGE_EVENT, handleChange);
  }, [loadStatus]);

  const handleToggleOta = () => {
    const next = !otaEnabled;
    setOtaEnabled(next);
    settingsStorage.setOtaUpdatesEnabled(next);
  };

  const handleCheckOta = async () => {
    setCheckingOta(true);
    try {
      await checkDesktopOtaUpdates(true, {
        restoreFocusKey: 'SETTINGS_CHECK_OTA_UPDATES',
      });
    } finally {
      setCheckingOta(false);
    }
  };

  const active = status?.active;
  const staged = status?.staged;
  const bundleSummary = status
    ? active
      ? `OTA ${active.shortSha || active.version} · Verified from GitHub`
      : `Built-in (v${status.appVersion})`
    : 'Loading...';

  return (
    <section className="settings-group">
      <h2>
        <CloudDownload /> OTA Updates
      </h2>
      <div className="settings-card">
        <div className="settings-row">
          <div className="settings-info">
            <h3 className="label-lg">OTA Updates</h3>
            <p className="body-md text-muted">
              Check for verified JS &amp; UI updates from GitHub Releases on
              startup without downloading a full installer.
            </p>
          </div>
          <Switch
            checked={otaEnabled}
            onCheckedChange={handleToggleOta}
            aria-label="Enable OTA updates"
          />
        </div>

        <div className="settings-divider" />

        <div className="settings-row">
          <div className="settings-info">
            <h3 className="label-lg">Check for OTA Updates</h3>
            <p className="body-md text-muted">
              Fetch and verify the latest signed OTA manifest for your update
              channel.
            </p>
          </div>
          <FocusableButton
            className="theme-toggle-btn active"
            focusKey="SETTINGS_CHECK_OTA_UPDATES"
            disabled={
              checkingOta ||
              isCheckingGlobal ||
              updateStage === 'downloading' ||
              updateStage === 'installing'
            }
            onClick={() => void handleCheckOta()}
          >
            {checkingOta ? 'Checking...' : 'Check'}
          </FocusableButton>
        </div>

        <div className="settings-divider" />

        <div className="settings-row">
          <div className="settings-info">
            <h3 className="label-lg">Current Bundle</h3>
            <p className="body-md text-muted">
              {bundleSummary}
              {status ? ` · ${status.runtimeVersion}` : ''}
              {staged
                ? ` · Update ${staged.shortSha || staged.version} ready for next launch`
                : ''}
            </p>
          </div>
          <FocusableButton
            className="theme-toggle-btn"
            focusKey="SETTINGS_OTA_BUNDLE_DETAILS"
            disabled={!status}
            onClick={() => setDetailsOpen(true)}
          >
            Details
          </FocusableButton>
        </div>
      </div>

      <OtaBundleInfoDialog
        open={detailsOpen}
        onOpenChange={setDetailsOpen}
        status={status}
        restoreFocusKey="SETTINGS_OTA_BUNDLE_DETAILS"
      />
    </section>
  );
};
