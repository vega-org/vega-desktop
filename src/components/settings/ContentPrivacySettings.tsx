import React, { useEffect, useState } from "react";
import { LuFilter as Filter, LuKeyRound as KeyRound } from "react-icons/lu";
import { settingsStorage } from "../../lib/storage";
import useContentStore from "../../lib/zustand/contentStore";
import { FocusableButton } from "../layout/FocusableButton";
import { Switch } from "../ui/switch";
import { Input } from "../ui/input";

const QUALITIES = ["360p", "480p", "720p", "1080p", "4k"];

export const ContentPrivacySettings: React.FC = () => {
  const [excludedQualities, setExcludedQualities] = useState<string[]>(() =>
    settingsStorage.getExcludedQualities(),
  );
  const [tmdbApiKey, setTmdbApiKey] = useState<string>(() =>
    settingsStorage.getTmdbApiKey(),
  );
  const [tmdbKeySaved, setTmdbKeySaved] = useState(false);
  const [hideAdultProviders, setHideAdultProviders] = useState(() =>
    settingsStorage.hideAdultProviders(),
  );
  const [hideAdultFromContinueWatching, setHideAdultFromContinueWatching] =
    useState(() => settingsStorage.hideAdultFromContinueWatching());

  useEffect(() => {
    setExcludedQualities(settingsStorage.getExcludedQualities());
    setTmdbApiKey(settingsStorage.getTmdbApiKey());
    setHideAdultProviders(settingsStorage.hideAdultProviders());
    setHideAdultFromContinueWatching(
      settingsStorage.hideAdultFromContinueWatching(),
    );
  }, []);

  const handleToggleQuality = (quality: string) => {
    const updated = excludedQualities.includes(quality)
      ? excludedQualities.filter((q) => q !== quality)
      : [...excludedQualities, quality];

    setExcludedQualities(updated);
    settingsStorage.setExcludedQualities(updated);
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

  return (
    <div className="settings-subspace-sections">
      <section className="settings-group">
        <h2>
          <Filter /> Content Filtering
        </h2>
        <div className="settings-card">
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
                    const fallback = installedProviders.find(
                      (p) => p.adult !== true,
                    );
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

          {/* Excluded Qualities */}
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
                      title={
                        isExcluded ? "Click to Include" : "Click to Exclude"
                      }
                    >
                      {q}
                    </FocusableButton>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="settings-group">
        <h2>
          <KeyRound /> Metadata
        </h2>
        <div className="settings-card">
          {/* TMDB API Key */}
          <div className="settings-row" style={{ alignItems: "flex-start" }}>
            <div className="settings-info">
              <h3 className="label-lg">TMDB API Key</h3>
              <p className="body-md text-muted">
                Optional custom key for Feed discovery and Story metadata. It
                overrides the bundled environment key.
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
        </div>
      </section>
    </div>
  );
};
