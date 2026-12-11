import React, { useEffect, useState } from "react";
import { isTauriRuntime } from "../../platform/host";
import type { VerificationWindowPolicy } from "../../lib/storage/SettingsStorage";
import { settingsStorage } from "../../lib/storage";
import { updateProvidersService } from "../../lib/services/UpdateProviders";
import { BROWSER_EXTENSION_STORE_URL } from "../extensions/BrowserExtensionPrompt";
import { FocusableButton } from "../layout/FocusableButton";
import { Switch } from "../ui/switch";
import { CustomSelect } from "../CustomSelect";

export const GeneralSettings: React.FC = () => {
  const [tvModeEnabled, setTvModeEnabled] = useState<boolean>(() =>
    settingsStorage.isTvModeEnabled(),
  );
  const [providerAutoUpdates, setProviderAutoUpdates] = useState<boolean>(() =>
    settingsStorage.isProviderAutoUpdateEnabled(),
  );
  const [verificationPolicy, setVerificationPolicy] =
    useState<VerificationWindowPolicy>(() =>
      settingsStorage.getVerificationWindowPolicy(),
    );

  useEffect(() => {
    setTvModeEnabled(settingsStorage.isTvModeEnabled());
    setProviderAutoUpdates(settingsStorage.isProviderAutoUpdateEnabled());
    const updateVerificationPolicy = () =>
      setVerificationPolicy(settingsStorage.getVerificationWindowPolicy());
    window.addEventListener(
      "vega-verification-policy-change",
      updateVerificationPolicy,
    );
    return () => {
      window.removeEventListener(
        "vega-verification-policy-change",
        updateVerificationPolicy,
      );
    };
  }, []);

  const handleToggleTvMode = () => {
    const nextState = !tvModeEnabled;
    setTvModeEnabled(nextState);
    settingsStorage.setTvModeEnabled(nextState);
  };

  return (
    <>
      {/* TV Mode */}
      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">TV / Controller Mode</h3>
          <p className="body-md text-muted">
            Enable arrow-key spatial navigation for remotes and gamepads
            (Requires app restart)
          </p>
        </div>
        <Switch
          checked={tvModeEnabled}
          onCheckedChange={() => handleToggleTvMode()}
          aria-label="Enable TV mode"
        />
      </div>

      <div className="settings-divider" />

      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">Auto update providers</h3>
          <p className="body-md text-muted">
            Install provider updates automatically. Turn off to review and
            install updates manually in Extensions.
          </p>
        </div>
        <Switch
          checked={providerAutoUpdates}
          aria-label="Auto update providers"
          onCheckedChange={(enabled) => {
            settingsStorage.setProviderAutoUpdateEnabled(enabled);
            setProviderAutoUpdates(enabled);
            if (enabled) {
              void updateProvidersService
                .checkForUpdatesAndAutoUpdate()
                .catch((error) =>
                  console.warn("Provider update check failed:", error),
                );
            }
          }}
        />
      </div>

      <div className="settings-divider" />

      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">Provider verification windows</h3>
          <p className="body-md text-muted">
            Choose whether providers may open a verification window.
            Private-session safeguards always apply.
          </p>
        </div>
        <CustomSelect
          options={[
            { value: "block", label: "Block" },
            { value: "ask", label: "Ask every time" },
            { value: "allow", label: "Allow" },
          ]}
          value={verificationPolicy}
          onChange={(value) =>
            settingsStorage.setVerificationWindowPolicy(
              value as VerificationWindowPolicy,
            )
          }
        />
      </div>

      {!isTauriRuntime() && !import.meta.env.VITE_TV_HOST && (
        <>
          <div className="settings-divider" />
          <div className="settings-row">
            <div className="settings-info">
              <h3 className="label-lg">Browser Extension</h3>
              <p className="body-md text-muted">
                Install the Vega browser extension for better playback and
                provider compatibility.
              </p>
            </div>
            <FocusableButton
              className="theme-toggle-btn active"
              onClick={() =>
                window.open(
                  BROWSER_EXTENSION_STORE_URL,
                  "_blank",
                  "noopener,noreferrer",
                )
              }
            >
              Download Extension
            </FocusableButton>
          </div>
        </>
      )}
    </>
  );
};
