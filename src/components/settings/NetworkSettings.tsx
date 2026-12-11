import React, { useEffect, useState } from "react";
import { LuGlobe as Globe, LuShield as Shield } from "react-icons/lu";
import { settingsStorage } from "../../lib/storage";
import { Switch } from "../ui/switch";
import { Input } from "../ui/input";
import { CustomSelect } from "../CustomSelect";
import { ProxyPreferenceSection } from "./ProxyPreferenceSection";

export const NetworkSettings: React.FC = () => {
  const [dohEnabled, setDohEnabled] = useState<boolean>(() =>
    settingsStorage.isDohEnabled(),
  );
  const [dohProvider, setDohProvider] = useState<string>(() =>
    settingsStorage.getDohProvider(),
  );
  const [dohCustomUrl, setDohCustomUrl] = useState<string>(() =>
    settingsStorage.getDohCustomUrl(),
  );

  useEffect(() => {
    setDohEnabled(settingsStorage.isDohEnabled());
    setDohProvider(settingsStorage.getDohProvider());
    setDohCustomUrl(settingsStorage.getDohCustomUrl());
  }, []);

  const handleToggleDoh = () => {
    const nextState = !dohEnabled;
    setDohEnabled(nextState);
    settingsStorage.setDohEnabled(nextState);
  };

  const handleChangeDohProvider = (val: string) => {
    setDohProvider(val);
    settingsStorage.setDohProvider(val);
  };

  const handleChangeDohCustomUrl = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setDohCustomUrl(val);
    settingsStorage.setDohCustomUrl(val);
  };

  return (
    <div className="settings-subspace-sections">
      <section className="settings-group">
        <h2>
          <Globe /> Secure DNS
        </h2>
        <div className="settings-card">
          {/* DNS over HTTPS */}
          <div className="settings-row" style={{ alignItems: "flex-start" }}>
            <div className="settings-info">
              <h3 className="label-lg">DNS over HTTPS</h3>
              <p className="body-md text-muted">
                Bypass ISP DNS blocking for movie providers
              </p>
            </div>
            <div className="settings-stacked-control">
              <Switch
                checked={dohEnabled}
                onCheckedChange={() => handleToggleDoh()}
                aria-label="Enable secure DNS"
              />

              {dohEnabled && (
                <div className="doh-settings-fields">
                  <CustomSelect
                    value={dohProvider}
                    onChange={handleChangeDohProvider}
                    options={[
                      { value: "cloudflare", label: "Cloudflare (1.1.1.1)" },
                      { value: "google", label: "Google (8.8.8.8)" },
                      { value: "adguard", label: "AdGuard" },
                      { value: "custom", label: "Custom URL" },
                    ]}
                    className="doh-provider-select"
                  />

                  {dohProvider === "custom" && (
                    <Input
                      type="text"
                      placeholder="https://dns.example.com/dns-query"
                      value={dohCustomUrl}
                      onChange={handleChangeDohCustomUrl}
                      aria-label="Custom DNS over HTTPS URL"
                      className="doh-custom-url"
                    />
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      <section className="settings-group">
        <h2>
          <Shield /> Proxy &amp; Anti-DPI
        </h2>
        <div className="settings-card">
          <ProxyPreferenceSection />
        </div>
      </section>
    </div>
  );
};
