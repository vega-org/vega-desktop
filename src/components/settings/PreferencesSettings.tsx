import React, { useState, useEffect } from "react";
import type {VerificationWindowPolicy} from '../../lib/storage/SettingsStorage';
import {isTauriRuntime} from "../../platform/host";
import {
  MAX_DOWNLOAD_CONNECTIONS,
  MIN_DOWNLOAD_CONNECTIONS,
  settingsStorage,
} from "../../lib/storage";
import { open } from "@tauri-apps/plugin-dialog";
import {
  LuFolderOpen as FolderOpen,
  LuTrash2 as Trash2,
  LuCheck as Check,
  LuMinus as Minus,
  LuPlus as Plus,
} from "react-icons/lu";
import { FocusableButton } from "../layout/FocusableButton";
import useContentStore from "../../lib/zustand/contentStore";
import { useDownloadStore } from "../../lib/zustand/downloadStore";
import { Switch } from "../ui/switch";
import { Input } from "../ui/input";
import { CustomSelect } from "../CustomSelect";
import { syncFromSharedFolder, clearSyncedWatchProgress } from "../../lib/sync/syncService";
import { clearAppCache } from "../../lib/clearAppCache";
import { clearWebViewData } from "../../lib/clearWebViewData";
import {updateProvidersService} from '../../lib/services/UpdateProviders';
import { getWebosUpdateVersion } from '../../lib/updater/appUpdater';
import { ProxyPreferenceSection } from "./ProxyPreferenceSection";
import { FocusableSlider } from "./SubtitleSettings";

const QUALITIES = ["360p", "480p", "720p", "1080p", "4k"];

export const PreferencesSettings: React.FC = () => {
  const [downloadLocation, setDownloadLocation] = useState<string>("vega");
  const [excludedQualities, setExcludedQualities] = useState<string[]>([]);
  const [autoInstallUpdates, setAutoInstallUpdates] = useState<boolean>(() =>
    settingsStorage.isAutoDownloadEnabled(),
  );
  const [autoCheckUpdates, setAutoCheckUpdates] = useState<boolean>(() =>
    settingsStorage.isAutoCheckUpdateEnabled(),
  );
  const [providerAutoUpdates, setProviderAutoUpdates] = useState(() => settingsStorage.isProviderAutoUpdateEnabled());
  const [tvModeEnabled, setTvModeEnabled] = useState<boolean>(false);
  const [devtoolsShortcutsEnabled, setDevtoolsShortcutsEnabled] =
    useState<boolean>(false);
  const [dohEnabled, setDohEnabled] = useState<boolean>(true);
  const [dohProvider, setDohProvider] = useState<string>("cloudflare");
  const [dohCustomUrl, setDohCustomUrl] = useState<string>("");
  const [downloadConcurrency, setDownloadConcurrency] = useState<number>(2);
  const [downloadConnections, setDownloadConnections] = useState<number>(
    settingsStorage.getDownloadConnections(),
  );
  const [tmdbApiKey, setTmdbApiKey] = useState<string>("");
  const [tmdbKeySaved, setTmdbKeySaved] = useState(false);
  const [cacheCleared, setCacheCleared] = useState(false);
  const [progressCleared, setProgressCleared] = useState(false);
  const [webViewCleared, setWebViewCleared] = useState(false);
  const [hideAdultProviders, setHideAdultProviders] = useState(() =>
    settingsStorage.hideAdultProviders(),
  );
  const [hideAdultFromContinueWatching, setHideAdultFromContinueWatching] =
    useState(() => settingsStorage.hideAdultFromContinueWatching());
  const [verificationPolicy, setVerificationPolicy] = useState<VerificationWindowPolicy>(() => settingsStorage.getVerificationWindowPolicy());
  useEffect(() => {
    const update = () => setVerificationPolicy(settingsStorage.getVerificationWindowPolicy());
    window.addEventListener('vega-verification-policy-change', update);
    return () => window.removeEventListener('vega-verification-policy-change', update);
  }, []);

  useEffect(() => {
    setDownloadLocation(settingsStorage.getDownloadLocation());
    setExcludedQualities(settingsStorage.getExcludedQualities());
    setAutoInstallUpdates(settingsStorage.isAutoDownloadEnabled());
    setAutoCheckUpdates(settingsStorage.isAutoCheckUpdateEnabled());
    setTvModeEnabled(settingsStorage.isTvModeEnabled());
    setDevtoolsShortcutsEnabled(settingsStorage.areDevtoolsShortcutsEnabled());
    setDohEnabled(settingsStorage.isDohEnabled());
    setDohProvider(settingsStorage.getDohProvider());
    setDohCustomUrl(settingsStorage.getDohCustomUrl());
    setDownloadConcurrency(settingsStorage.getDownloadConcurrency());
    setTmdbApiKey(settingsStorage.getTmdbApiKey());
  }, []);

  const handleChangeDir = async () => {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
      });
      if (selected && typeof selected === "string") {
        setDownloadLocation(selected);
        settingsStorage.setDownloadLocation(selected);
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
    syncFromSharedFolder().catch((err) =>
      console.warn("[VegaSync] Folder reset sync failed:", err),
    );
  };

  const handleToggleQuality = (quality: string) => {
    const updated = excludedQualities.includes(quality)
      ? excludedQualities.filter((q) => q !== quality)
      : [...excludedQualities, quality];

    setExcludedQualities(updated);
    settingsStorage.setExcludedQualities(updated);
  };

  const handleToggleAutoInstall = () => {
    const nextState = !autoInstallUpdates;
    setAutoInstallUpdates(nextState);
    settingsStorage.setAutoDownloadEnabled(nextState);
  };

  const handleToggleAutoCheck = () => {
    const nextState = !autoCheckUpdates;
    setAutoCheckUpdates(nextState);
    settingsStorage.setAutoCheckUpdateEnabled(nextState);
  };

  const handleToggleTvMode = () => {
    const nextState = !tvModeEnabled;
    setTvModeEnabled(nextState);
    settingsStorage.setTvModeEnabled(nextState);
  };

  const handleToggleDevtoolsShortcuts = () => {
    const nextState = !devtoolsShortcutsEnabled;
    setDevtoolsShortcutsEnabled(nextState);
    settingsStorage.setDevtoolsShortcutsEnabled(nextState);
  };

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

  const isAndroid = navigator.userAgent.toLowerCase().includes("android");

  const updateDownloadConcurrency = (value: number) => {
    const next = Math.min(Math.max(value, 1), 5);
    setDownloadConcurrency(next);
    settingsStorage.setDownloadConcurrency(next);
    useDownloadStore.getState().scheduleDownloads();
  };

  const saveTmdbApiKey = () => {
    settingsStorage.setTmdbApiKey(tmdbApiKey);
    setTmdbApiKey(settingsStorage.getTmdbApiKey());
    setTmdbKeySaved(true);
    window.setTimeout(() => setTmdbKeySaved(false), 1800);
  };

  const clearTmdbApiKey = () => {
    setTmdbApiKey("");
    settingsStorage.setTmdbApiKey("");
    setTmdbKeySaved(false);
  };

  const handleClearCache = async () => {
    await clearAppCache();
    setCacheCleared(true);
    window.setTimeout(() => setCacheCleared(false), 2000);
  };

  const handleClearWatchProgress = () => {
    clearSyncedWatchProgress();
    setProgressCleared(true);
    window.setTimeout(() => setProgressCleared(false), 2000);
  };

  const handleClearWebViewData = async () => {
    await clearWebViewData();
    setWebViewCleared(true);
    window.setTimeout(() => setWebViewCleared(false), 2000);
  };

  return (
    <div className="preferences-settings">
      {/* Download Directory */}
      {isTauriRuntime() && <>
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
          <div style={{ display: "flex", gap: "8px" }}>
            <FocusableButton
              className="theme-toggle-btn active"
              style={{ display: "flex", alignItems: "center", gap: "8px" }}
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

      <div className="settings-divider" />

      {import.meta.env?.VITE_IS_MS_STORE !== "true" && (
        <>
          <div className="settings-row">
            <div className="settings-info">
              <h3 className="label-lg">Download Updates in Vega</h3>
              <p className="body-md text-muted">
                Download and install new versions directly inside Vega when you click Update. Turn off to open the release page instead.
              </p>
            </div>
            <Switch
              checked={autoInstallUpdates}
              onCheckedChange={() => handleToggleAutoInstall()}
              aria-label="Download updates in Vega"
            />
          </div>

          <div className="settings-divider" />
        </>
      )}

      {/* TV Mode */}
      </>}
      {((isTauriRuntime() && import.meta.env?.VITE_IS_MS_STORE !== "true") ||
        Boolean(getWebosUpdateVersion())) && (
        <>
          <div className="settings-row">
            <div className="settings-info">
              <h3 className="label-lg">Auto Check for Updates</h3>
              <p className="body-md text-muted">Check for updates on app startup</p>
            </div>
            <Switch
              checked={autoCheckUpdates}
              onCheckedChange={() => handleToggleAutoCheck()}
              aria-label="Automatically check for updates"
            />
          </div>

          <div className="settings-divider" />
        </>
      )}
      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">Hide NSFW providers</h3>
          <p className="body-md text-muted">
            Hide providers marked NSFW from browsing and Extensions
          </p>
        </div>
        <Switch
          checked={hideAdultProviders}
          aria-label="Hide NSFW providers"
          onCheckedChange={(enabled) => {
            setHideAdultProviders(enabled);
            settingsStorage.setHideAdultProviders(enabled);
            if (enabled) {
              const { provider, installedProviders, setProvider } =
                useContentStore.getState();
              if (provider?.adult === true) {
                const fallback = installedProviders.find((p) => p.adult !== true);
                setProvider(
                  fallback ?? {
                    value: "",
                    display_name: "",
                    type: "global",
                    installed: false,
                    disabled: false,
                    version: "0.0.1",
                    icon: "",
                    source: { author: "", url: "" },
                  },
                );
              }
            }
            window.dispatchEvent(new Event("vega-adult-providers-change"));
          }}
        />
      </div>
      <div className="settings-divider" />
      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">Hide NSFW from Continue Watching</h3>
          <p className="body-md text-muted">
            Keep NSFW providers out of Continue Watching and watch history
          </p>
        </div>
        <Switch
          checked={hideAdultFromContinueWatching}
          aria-label="Hide NSFW from Continue Watching"
          onCheckedChange={(enabled) => {
            setHideAdultFromContinueWatching(enabled);
            settingsStorage.setHideAdultFromContinueWatching(enabled);
          }}
        />
      </div>
      <div className="settings-divider" />
      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">Auto update providers</h3>
          <p className="body-md text-muted">Install provider updates automatically. Turn off to review and install updates manually in Extensions.</p>
        </div>
        <Switch checked={providerAutoUpdates} aria-label="Auto update providers" onCheckedChange={enabled => {
          settingsStorage.setProviderAutoUpdateEnabled(enabled);
          setProviderAutoUpdates(enabled);
          if (enabled) void updateProvidersService.checkForUpdatesAndAutoUpdate().catch(error => console.warn('Provider update check failed:', error));
        }}/>
      </div>
      <div className="settings-divider" />
      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">Provider verification windows</h3>
          <p className="body-md text-muted">Choose whether providers may open a verification window. Private-session safeguards always apply.</p>
        </div>
        <CustomSelect options={[{value:'block',label:'Block'},{value:'ask',label:'Ask every time'},{value:'allow',label:'Allow'}]} value={verificationPolicy} onChange={value => settingsStorage.setVerificationWindowPolicy(value as VerificationWindowPolicy)}/>
      </div>
      <div className="settings-divider" />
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

      {/* Developer Tools Shortcuts */}
      {isTauriRuntime() && <>
      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">Developer Tools Shortcuts</h3>
          <p className="body-md text-muted">
            Allow F12 or Ctrl+Shift+I to toggle developer tools.
            Ctrl+Alt+Shift+I always works.
          </p>
        </div>
        <Switch
          checked={devtoolsShortcutsEnabled}
          onCheckedChange={() => handleToggleDevtoolsShortcuts()}
          aria-label="Enable developer shortcuts"
        />
      </div>

      <div className="settings-divider" />

      {/* TMDB API Key */}
      </>}
      <div className="settings-row" style={{ alignItems: "flex-start" }}>
        <div className="settings-info">
          <h3 className="label-lg">TMDB API Key</h3>
          <p className="body-md text-muted">
            Optional custom key for Story metadata. It overrides the bundled
            environment key.
          </p>
        </div>
        <div className="tmdb-key-control">
          <Input
            type="password"
            autoComplete="off"
            aria-label="Custom TMDB API key"
            placeholder={
              import.meta.env.VITE_TMDB_API_KEY
                ? "Using bundled key"
                : "Enter TMDB API key"
            }
            value={tmdbApiKey}
            onChange={(event) => {
              setTmdbApiKey(event.target.value);
              setTmdbKeySaved(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                saveTmdbApiKey();
              }
            }}
            onBlur={() => {
              if (
                tmdbApiKey.trim() &&
                tmdbApiKey.trim() !== settingsStorage.getTmdbApiKey()
              ) {
                saveTmdbApiKey();
              }
            }}
            className="tmdb-key-input"
          />
          <div className="tmdb-key-actions">
            <FocusableButton
              className="theme-toggle-btn active"
              onClick={saveTmdbApiKey}
            >
              {tmdbKeySaved ? "Saved" : "Save"}
            </FocusableButton>
            {settingsStorage.getTmdbApiKey() && (
              <FocusableButton
                className="theme-toggle-btn"
                onClick={clearTmdbApiKey}
              >
                Clear
              </FocusableButton>
            )}
          </div>
        </div>
      </div>

      <div className="settings-divider" />

      {/* DNS over HTTPS */}
      {isTauriRuntime() && <>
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

      <div className="settings-divider" />

      {/* Anti-DPI & Proxy Section (WARP & ByeDPI) */}
      <ProxyPreferenceSection />

      <div className="settings-divider" />

      {/* Excluded Qualities */}
      </>}
      <div className="settings-row">
        <div className="settings-info" style={{ width: "100%" }}>
          <h3 className="label-lg">Excluded Qualities</h3>
          <p className="body-md text-muted" style={{ marginBottom: "8px" }}>
            Select qualities you want to hide from playback and downloads.
          </p>

          <div
            className="quality-options"
            role="group"
            aria-label="Excluded playback qualities"
          >
            {QUALITIES.map((q) => {
              const isExcluded = excludedQualities.includes(q);
              return (
                <FocusableButton
                  key={q}
                  className={`quality-option ${isExcluded ? "active" : ""}`}
                  onClick={() => handleToggleQuality(q)}
                  aria-pressed={isExcluded}
                  title={isExcluded ? "Click to Include" : "Click to Exclude"}
                >
                  {q}
                </FocusableButton>
              );
            })}
          </div>
        </div>
      </div>

      <div className="settings-divider" />

      {/* Clear Watch Progress */}
      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">Clear Watch Progress</h3>
          <p className="body-md text-muted">
            Clear saved episode and video playback positions across synced devices.
          </p>
        </div>
        <FocusableButton
          className={`theme-toggle-btn ${progressCleared ? "active" : ""}`}
          style={{ display: "flex", alignItems: "center", gap: "8px" }}
          onClick={handleClearWatchProgress}
        >
          {progressCleared ? (
            <>
              <Check size={16} /> Cleared
            </>
          ) : (
            <>
              <Trash2 size={16} /> Clear Progress
            </>
          )}
        </FocusableButton>
      </div>

      <div className="settings-divider" />

      {/* Clear WebView Data */}
      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">Clear WebView Data</h3>
          <p className="body-md text-muted">
            Remove verification browser cookies and provider site storage without clearing app settings.
          </p>
        </div>
        <FocusableButton
          className={`theme-toggle-btn ${webViewCleared ? "active" : ""}`}
          style={{ display: "flex", alignItems: "center", gap: "8px" }}
          onClick={() => void handleClearWebViewData()}
        >
          {webViewCleared ? (
            <>
              <Check size={16} /> Cleared
            </>
          ) : (
            <>
              <Trash2 size={16} /> Clear WebView
            </>
          )}
        </FocusableButton>
      </div>

      <div className="settings-divider" />

      {/* Clear App Cache */}
      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">Clear App Cache</h3>
          <p className="body-md text-muted">
            Remove all cached home page catalogs, metadata, and temporary data.
          </p>
        </div>
        <FocusableButton
          className={`theme-toggle-btn ${cacheCleared ? "active" : ""}`}
          style={{ display: "flex", alignItems: "center", gap: "8px" }}
          onClick={handleClearCache}
        >
          {cacheCleared ? (
            <>
              <Check size={16} /> Cleared
            </>
          ) : (
            <>
              <Trash2 size={16} /> Clear Cache
            </>
          )}
        </FocusableButton>
      </div>
    </div>
  );
};
