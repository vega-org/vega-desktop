import React from "react";
import { Navigate, useNavigate, useParams } from "react-router-dom";
import { isTauriRuntime } from "../platform/host";
import useThemeStore from "../lib/zustand/themeStore";
import { themes } from "../lib/constants";
import {
  LuMonitor as Monitor,
  LuCheck as Check,
  LuPlay as Play,
  LuCaptions as Captions,
  LuSlidersHorizontal as Sliders,
  LuInfo as Info,
  LuSearch as Search,
  LuX as X,
  LuHistory as History,
  LuChevronRight as ChevronRight,
  LuArrowLeft as ArrowLeft,
  LuDownload as Download,
  LuGlobe as Globe,
  LuShield as Shield,
  LuDatabase as Database,
  LuListChecks as ListChecks,
  LuCloud as Cloud,
} from "react-icons/lu";
import {
  PlayerControlsSettings,
  PlayerEngineSettings,
} from "../components/settings/PlayerSettings";
import { SubtitleSettings } from "../components/settings/SubtitleSettings";
import { GeneralSettings } from "../components/settings/GeneralSettings";
import { DownloadsSettings } from "../components/settings/DownloadsSettings";
import { NetworkSettings } from "../components/settings/NetworkSettings";
import { ContentPrivacySettings } from "../components/settings/ContentPrivacySettings";
import { TrackingSettings } from "../components/settings/TrackingSettings";
import { DataStorageSettings } from "../components/settings/DataStorageSettings";
import { AdvancedSettings } from "../components/settings/AdvancedSettings";
import { GitHubStarButton } from "../components/settings/GitHubStarButton";
import { TmdbAttribution } from "../components/feed/TmdbAttribution";
import { checkAppUpdates, getWebosUpdateVersion } from "../lib/updater/appUpdater";
import { isDetailedLoggingEnabled } from "../lib/logging/vegaLog";
import { SUBTITLE_ENCODING_OPTIONS } from "../lib/player/subtitleEncoding";
import { useAppUpdateStore } from "../lib/zustand/appUpdateStore";
import { FocusableButton } from "../components/layout/FocusableButton";
import { Switch } from "../components/ui/switch";
import { settingsStorage } from "../lib/storage";
import {
  getRecentSettingsSearches,
  isValidSettingsSubspace,
  recordSettingsSearch,
  searchDesktopSettings,
  type SettingsSearchEntry,
  type SettingsSubspaceId,
} from "../lib/settingsSearch";
import { toast } from "../lib/zustand/toastStore";
import { supportsTrackerAccounts } from "../lib/tracking/trackerAccounts";
import { CustomSelect } from "../components/CustomSelect";
import { AccountSettingsCard } from "../components/account/AccountSettingsCard";
import { AccountSyncSettings } from "../components/account/AccountSyncSettings";
import { accountBackendEnabled } from "../lib/account/config";
import "./SettingsPage.css";

interface SubspaceMeta {
  id: SettingsSubspaceId;
  title: string;
  description: string;
  summary: string;
  active?: boolean;
  icon: React.ReactNode;
}

const DOH_PROVIDER_LABELS: Record<string, string> = {
  cloudflare: "Cloudflare",
  google: "Google",
  adguard: "AdGuard",
  custom: "Custom",
};

export const SettingsPage: React.FC = () => {
  const { subspace: rawSubspace } = useParams<{ subspace?: string }>();
  const navigate = useNavigate();

  const webosVersion = getWebosUpdateVersion();
  const isTauri = isTauriRuntime();
  const isMsStore = import.meta.env?.VITE_IS_MS_STORE === "true";
  const isTvHost = Boolean(import.meta.env.VITE_TV_HOST);
  const isAndroid = navigator.userAgent.toLowerCase().includes("android");
  const hasTrackerAccounts = supportsTrackerAccounts();

  const { primary, setPrimary } = useThemeStore();
  const isCheckingUpdate = useAppUpdateStore((state) => state.isChecking);
  const updateStage = useAppUpdateStore((state) => state.stage);
  const [uiScale, setUiScale] = React.useState(() => settingsStorage.getUiScale());
  const [summaryTick, setSummaryTick] = React.useState(0);

  React.useEffect(() => {
    const updateScale = () => setUiScale(settingsStorage.getUiScale());
    const bumpSummary = () => setSummaryTick((n) => n + 1);
    const updateProfileIcon = () =>
      setShowProfileInSettingsIcon(settingsStorage.isShowProfileInSettingsIconEnabled());
    window.addEventListener("vega-ui-scale-change", updateScale);
    window.addEventListener("vega-ambient-settings-change", bumpSummary);
    window.addEventListener("vega-torrent-settings-change", bumpSummary);
    window.addEventListener("vega_settings_icon_profile_changed", updateProfileIcon);
    window.addEventListener("storage", updateScale);
    window.addEventListener("storage", bumpSummary);
    return () => {
      window.removeEventListener("vega-ui-scale-change", updateScale);
      window.removeEventListener("vega-ambient-settings-change", bumpSummary);
      window.removeEventListener("vega-torrent-settings-change", bumpSummary);
      window.removeEventListener("vega_settings_icon_profile_changed", updateProfileIcon);
      window.removeEventListener("storage", updateScale);
      window.removeEventListener("storage", bumpSummary);
    };
  }, []);

  const [appVersion, setAppVersion] = React.useState("Loading...");
  const [sidebarStyle, setSidebarStyleState] = React.useState(() =>
    settingsStorage.getSidebarStyle(),
  );
  const [infoPageDynamicTheme, setInfoPageDynamicTheme] = React.useState(() =>
    settingsStorage.isInfoPageDynamicThemeEnabled(),
  );
  const [showContinueWatching, setShowContinueWatching] = React.useState(() =>
    settingsStorage.showContinueWatching(),
  );
  const [showProfileInSettingsIcon, setShowProfileInSettingsIcon] = React.useState(() =>
    settingsStorage.isShowProfileInSettingsIconEnabled(),
  );
  const [internalUnlocked, setInternalUnlocked] = React.useState<boolean>(() =>
    settingsStorage.isInternalChannelUnlocked(),
  );
  const versionTapCountRef = React.useRef(0);
  const versionTapTimerRef = React.useRef<number | null>(null);
  const [searchQuery, setSearchQuery] = React.useState("");
  const [searchFocused, setSearchFocused] = React.useState(false);
  const [recentSearches, setRecentSearches] = React.useState<string[]>(() =>
    getRecentSettingsSearches(),
  );
  const [pendingJump, setPendingJump] = React.useState<SettingsSearchEntry | null>(
    null,
  );
  const settingsContentRef = React.useRef<HTMLDivElement>(null);
  const highlightTimerRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    return () => {
      if (versionTapTimerRef.current) {
        clearTimeout(versionTapTimerRef.current);
      }
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  const availableSubspaces = React.useMemo<SubspaceMeta[]>(() => {
    const spaces: SubspaceMeta[] = [];

    if (accountBackendEnabled) {
      spaces.push({
        id: "account",
        title: "Account & Sync",
        description: "Vega Cloud account, cross-device sync, profile avatar, and devices",
        summary: "Cloud sync & devices",
        icon: <Cloud size={18} />,
      });
    }

    // Player Controls
    const controlStyle = settingsStorage.getPlayerControlStyle();
    const playerSummaryParts = [
      `Watched at ${settingsStorage.getWatchedPercent()}%`,
      controlStyle.splitBottomBar ? "Split bar" : "Unified bar",
    ];
    if (settingsStorage.isAmbientVideoEnabled()) {
      playerSummaryParts.push("Ambient");
    }
    if (isTauri) {
      if (settingsStorage.isTorrentEnabled()) {
        playerSummaryParts.push("Torrents");
      }
      if (isAndroid && settingsStorage.isExternalPlayerEnabled()) {
        playerSummaryParts.push("External");
      } else if (!isAndroid && settingsStorage.isVlcEnabled()) {
        playerSummaryParts.push("VLC");
      }
    }
    spaces.push({
      id: "player",
      title: "Player Controls",
      description: isTauri
        ? "Seek buttons, control bar layout, watched threshold, and external players"
        : "Seek buttons, control bar layout, and watched threshold",
      summary: playerSummaryParts.join(" · "),
      icon: <Play size={18} />,
    });

    // Subtitles
    const fontFamily = settingsStorage.getSubtitleFontFamily();
    const familyLabel = fontFamily === "sans-serif" ? "Sans-Serif" : fontFamily;
    const subtitleParts = [
      `${familyLabel} · ${settingsStorage.getSubtitleFontSize()}px`,
    ];
    const encoding = settingsStorage.getSubtitleEncoding();
    if (encoding && encoding !== "auto") {
      const found = SUBTITLE_ENCODING_OPTIONS.find((opt) => opt.value === encoding);
      subtitleParts.push(
        found?.label.split(" (")[0] || encoding.toUpperCase(),
      );
    }
    spaces.push({
      id: "subtitles",
      title: "Subtitles",
      description:
        "Live preview, typography, colors, outline, shadow, and character encoding",
      summary: subtitleParts.join(" · "),
      icon: <Captions size={18} />,
    });

    // Downloads (Tauri only)
    if (isTauri) {
      spaces.push({
        id: "downloads",
        title: "Downloads",
        description:
          "Download folder, concurrent queue limit, and connections per file",
        summary: `${settingsStorage.getDownloadConcurrency()} concurrent · ${settingsStorage.getDownloadConnections()} conn`,
        icon: <Download size={18} />,
      });

      // Network & Proxy (Tauri only)
      let networkSummary = "Standard DNS";
      let networkActive = false;
      if (settingsStorage.isWarpEnabled()) {
        networkSummary = "WARP enabled";
        networkActive = true;
      } else if (settingsStorage.isByeDpiEnabled()) {
        networkSummary = "ByeDPI enabled";
        networkActive = true;
      } else if (settingsStorage.isDohEnabled()) {
        const provider = settingsStorage.getDohProvider();
        networkSummary = `DoH · ${DOH_PROVIDER_LABELS[provider] || provider}`;
      }
      spaces.push({
        id: "network",
        title: "Network & Proxy",
        description: "DNS over HTTPS, Cloudflare WARP, and Anti-DPI (ByeDPI)",
        summary: networkSummary,
        active: networkActive,
        icon: <Globe size={18} />,
      });
    }

    // Content & Privacy
    const contentFilters: string[] = [];
    if (
      settingsStorage.hideAdultProviders() ||
      settingsStorage.hideAdultFromContinueWatching()
    ) {
      contentFilters.push("NSFW hidden");
    }
    const excludedQualities = settingsStorage.getExcludedQualities();
    if (excludedQualities.length > 0) {
      contentFilters.push(`${excludedQualities.length} quality excluded`);
    }
    if (settingsStorage.getTmdbApiKey().trim()) {
      contentFilters.push("Custom TMDB");
    }
    spaces.push({
      id: "content",
      title: "Content & Privacy",
      description: "NSFW filters, excluded qualities, and custom TMDB metadata key",
      summary:
        contentFilters.length > 0 ? contentFilters.join(" · ") : "Default filters",
      icon: <Shield size={18} />,
    });

    if (hasTrackerAccounts) {
      spaces.push({
        id: "tracking",
        title: "Social & Tracking",
        description: "Connect Trakt, AniList, and MyAnimeList",
        summary: "Accounts",
        icon: <ListChecks size={18} />,
      });
    }

    // Data & Storage
    spaces.push({
      id: "data",
      title: "Data & Storage",
      description: isTauri
        ? "Backup & restore, watch progress, WebView data, and app cache"
        : "Watch progress, WebView data, and app cache",
      summary: isTauri ? "Backup & cleanup" : "Progress, WebView & cache",
      icon: <Database size={18} />,
    });

    // Updates & Diagnostics
    if (isTauri || Boolean(webosVersion)) {
      const channel = settingsStorage.getUpdateChannel();
      const channelLabel =
        channel === "internal"
          ? "Internal channel"
          : channel === "beta"
            ? "Beta channel"
            : "Stable channel";
      const loggingOn = isDetailedLoggingEnabled();
      const advancedSummary =
        isTauri && isMsStore
          ? loggingOn
            ? "Logging on"
            : "Logging off"
          : isTauri
            ? loggingOn
              ? `${channelLabel} · Logging on`
              : channelLabel
            : channelLabel;
      spaces.push({
        id: "advanced",
        title: "Updates & Diagnostics",
        description:
          isTauri && !isMsStore
            ? "Update channel, auto-updates, developer shortcuts, and bug report logs"
            : isTauri
              ? "Developer shortcuts, detailed logging, and bug report logs"
              : "Update channel and automatic update checks",
        summary: advancedSummary,
        icon: <Sliders size={18} />,
      });
    }

    return spaces;
  }, [rawSubspace, summaryTick, isTauri, isMsStore, webosVersion, isAndroid, hasTrackerAccounts]);

  const activeSubspace: SettingsSubspaceId | undefined =
    rawSubspace &&
    isValidSettingsSubspace(rawSubspace) &&
    availableSubspaces.some((space) => space.id === rawSubspace)
      ? rawSubspace
      : undefined;

  const activeSpaceMeta = activeSubspace
    ? availableSubspaces.find((space) => space.id === activeSubspace)
    : undefined;

  const searchResults = React.useMemo(() => {
    const availableIds = new Set(availableSubspaces.map((space) => space.id));
    return searchDesktopSettings(searchQuery).filter((entry) => {
      if (entry.subspace && !availableIds.has(entry.subspace)) return false;
      if (entry.tauriOnly && !isTauri) return false;
      if (entry.hideOnTvHost && isTvHost) return false;
      if (entry.label === "Browser Extension" && (isTauri || isTvHost)) {
        return false;
      }
      if (entry.requiresUpdater) {
        if (entry.subspace === undefined) {
          return isTauri || Boolean(webosVersion);
        }
        return (isTauri && !isMsStore) || Boolean(webosVersion);
      }
      return true;
    });
  }, [
    searchQuery,
    availableSubspaces,
    isTauri,
    isMsStore,
    webosVersion,
    isTvHost,
  ]);

  const scrollAndHighlightRow = React.useCallback(
    (entry: SettingsSearchEntry) => {
      const container = settingsContentRef.current;
      if (!container) return false;
      const matchTargets = (
        entry.targets?.length ? entry.targets : [entry.target || entry.label]
      ).map((target) => target.toLowerCase());
      const rows = Array.from(
        container.querySelectorAll<HTMLElement>(".settings-row"),
      );

      let matchedRow: HTMLElement | undefined;
      for (const target of matchTargets) {
        matchedRow = rows.find((row) => {
          const heading = row.querySelector("h3")?.textContent?.trim().toLowerCase();
          return Boolean(heading && heading.includes(target));
        });
        if (matchedRow) break;
      }
      if (!matchedRow) {
        for (const target of matchTargets) {
          matchedRow = rows.find((row) => {
            const text = row.textContent?.toLowerCase();
            return Boolean(text && text.includes(target));
          });
          if (matchedRow) break;
        }
      }

      if (matchedRow) {
        if (highlightTimerRef.current) {
          clearTimeout(highlightTimerRef.current);
        }
        rows.forEach((row) => row.classList.remove("settings-row-highlight"));
        matchedRow.scrollIntoView({ behavior: "smooth", block: "center" });
        matchedRow.classList.add("settings-row-highlight");
        highlightTimerRef.current = window.setTimeout(() => {
          matchedRow.classList.remove("settings-row-highlight");
          highlightTimerRef.current = null;
        }, 1800);
        return true;
      }
      return false;
    },
    [],
  );

  React.useEffect(() => {
    if (!pendingJump) return;
    if (pendingJump.subspace !== activeSubspace) return;
    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        scrollAndHighlightRow(pendingJump);
        setPendingJump(null);
      });
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
    };
  }, [activeSubspace, pendingJump, scrollAndHighlightRow]);

  React.useEffect(() => {
    if (!activeSubspace) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.repeat) {
        return;
      }
      if (searchFocused) return;
      const activeEl = document.activeElement;
      if (
        activeEl &&
        ["INPUT", "TEXTAREA", "SELECT"].includes(activeEl.tagName)
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"], .custom-select-list')) {
        return;
      }
      event.preventDefault();
      navigate("/settings");
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activeSubspace, navigate, searchFocused]);

  const jumpToSetting = (entry: SettingsSearchEntry) => {
    if (searchQuery.trim()) {
      setRecentSearches(recordSettingsSearch(searchQuery));
    }
    setSearchFocused(false);

    if (entry.subspace !== activeSubspace) {
      setPendingJump(entry);
      navigate(entry.subspace ? `/settings/${entry.subspace}` : "/settings");
      return;
    }

    scrollAndHighlightRow(entry);
  };

  const handleVersionTap = () => {
    if (internalUnlocked) return;
    if (versionTapTimerRef.current) {
      clearTimeout(versionTapTimerRef.current);
    }
    versionTapCountRef.current += 1;
    if (versionTapCountRef.current >= 7) {
      versionTapCountRef.current = 0;
      settingsStorage.unlockInternalChannel();
      setInternalUnlocked(true);
      toast({
        title: "Internal Channel Unlocked",
        message:
          "You can now select the Internal update channel in Updates & Diagnostics.",
        type: "success",
      });
      return;
    }
    versionTapTimerRef.current = window.setTimeout(() => {
      versionTapCountRef.current = 0;
    }, 2000);
  };

  React.useEffect(() => {
    if (!isTauri) {
      setAppVersion(webosVersion ? "Version " + webosVersion : "Web application");
      return;
    }
    import("@tauri-apps/api/app")
      .then((app) => app.getVersion())
      .then((v) => setAppVersion(`Version ${v}`))
      .catch(() => setAppVersion("Version 1.0.0"));
  }, [isTauri, webosVersion]);

  if (rawSubspace && !activeSubspace) {
    return <Navigate to="/settings" replace />;
  }

  const renderSearchBar = () => (
    <div className="settings-search-container">
      <div className="settings-search-input-wrap">
        <Search
          size={17}
          className="settings-search-icon"
          aria-hidden="true"
        />
        <input
          type="text"
          className="settings-search-input"
          placeholder="Search settings..."
          aria-label="Search settings"
          value={searchQuery}
          onFocus={() => setSearchFocused(true)}
          onBlur={() => window.setTimeout(() => setSearchFocused(false), 160)}
          onChange={(e) => setSearchQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && searchResults.length > 0) {
              e.preventDefault();
              jumpToSetting(searchResults[0]);
            } else if (e.key === "Escape") {
              setSearchQuery("");
              setSearchFocused(false);
            }
          }}
        />
        {searchQuery && (
          <button
            type="button"
            className="settings-search-clear"
            aria-label="Clear search"
            onClick={() => setSearchQuery("")}
          >
            <X size={16} />
          </button>
        )}
      </div>
      {searchFocused &&
        (searchQuery.trim() ? (
          <div className="settings-search-dropdown" role="listbox">
            {searchResults.length > 0 ? (
              searchResults.map((entry) => (
                <button
                  key={`${entry.section}:${entry.label}`}
                  type="button"
                  className="settings-search-result"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    jumpToSetting(entry);
                  }}
                >
                  <span className="settings-search-result-label">
                    {entry.label}
                  </span>
                  <span className="settings-search-result-meta">
                    <span className="settings-search-result-section">
                      {entry.section}
                    </span>
                  </span>
                </button>
              ))
            ) : (
              <div className="settings-search-empty">No matching settings</div>
            )}
          </div>
        ) : recentSearches.length > 0 ? (
          <div className="settings-search-dropdown" role="listbox">
            <div className="settings-search-heading">Recent searches</div>
            {recentSearches.map((term) => (
              <button
                key={term}
                type="button"
                className="settings-search-result"
                onMouseDown={(e) => {
                  e.preventDefault();
                  setSearchQuery(term);
                }}
              >
                <span className="settings-search-result-label">
                  <History size={14} aria-hidden="true" /> {term}
                </span>
              </button>
            ))}
          </div>
        ) : null)}
    </div>
  );

  const renderSubspaceContent = () => {
    switch (activeSubspace) {
      case "account":
        return <AccountSyncSettings />;
      case "player":
        return <PlayerControlsSettings />;
      case "subtitles":
        return <SubtitleSettings />;
      case "downloads":
        return <DownloadsSettings />;
      case "network":
        return <NetworkSettings />;
      case "content":
        return <ContentPrivacySettings />;
      case "tracking":
        return <TrackingSettings />;
      case "data":
        return <DataStorageSettings />;
      case "advanced":
        return <AdvancedSettings internalUnlocked={internalUnlocked} />;
      default:
        return null;
    }
  };

  if (activeSubspace && activeSpaceMeta) {
    return (
      <div className="settings-page">
        <header className="settings-subspace-header">
          <FocusableButton
            className="settings-back-btn"
            focusKey="SETTINGS_SUBSPACE_BACK"
            aria-label="Back to Settings"
            title="Back to Settings"
            onClick={() => navigate("/settings")}
          >
            <ArrowLeft size={20} />
          </FocusableButton>
          <div className="settings-subspace-header-copy">
            <div className="settings-breadcrumb">
              <button
                type="button"
                className="settings-breadcrumb-link"
                onClick={() => navigate("/settings")}
              >
                Settings
              </button>
              <span aria-hidden="true">/</span>
              <span>{activeSpaceMeta.title}</span>
            </div>
            <h1 className="page-title">{activeSpaceMeta.title}</h1>
            <p className="page-subtitle">{activeSpaceMeta.description}</p>
          </div>
        </header>

        <nav className="settings-subspace-tabs" aria-label="Settings sections">
          <FocusableButton
            className="settings-subspace-tab"
            onClick={() => navigate("/settings")}
          >
            Overview
          </FocusableButton>
          {availableSubspaces.map((space) => (
            <FocusableButton
              key={space.id}
              className={`settings-subspace-tab ${space.id === activeSubspace ? "active" : ""}`}
              onClick={() => navigate(`/settings/${space.id}`)}
            >
              {space.icon}
              <span>{space.title}</span>
            </FocusableButton>
          ))}
        </nav>

        {renderSearchBar()}

        <div className="settings-content" ref={settingsContentRef}>
          {renderSubspaceContent()}
        </div>
      </div>
    );
  }

  return (
    <div className="settings-page">
      <header className="page-header">
        <div className="page-header-copy">
          <h1 className="page-title">Settings</h1>
        </div>
      </header>

      {renderSearchBar()}

      <div className="settings-content" ref={settingsContentRef}>
        <AccountSettingsCard />

        {/* Appearance Group */}
        <section className="settings-group">
          <h2>
            <Monitor size={20} /> Appearance
          </h2>
          <div className="settings-card">
            <div className="settings-row">
              <div className="settings-info">
                <h3 className="label-lg">UI Scale</h3>
                <p className="body-md text-muted">
                  Adjust the size of menus, text, and controls.
                </p>
              </div>
              <CustomSelect
                value={String(uiScale)}
                options={[75, 85, 90, 100, 110, 125, 150, 175, 200].map(
                  (value) => ({
                    value: String(value),
                    label: value === 100 ? "100% (Default)" : `${value}%`,
                  }),
                )}
                onChange={(value) => settingsStorage.setUiScale(Number(value))}
              />
            </div>

            <div className="settings-divider" />

            {/* Accent Color */}
            <div className="settings-row">
              <div className="settings-info">
                <h3 className="label-lg">Accent Color</h3>
                <p className="body-md text-muted">
                  Choose your preferred primary color
                </p>
              </div>
              <div className="accent-color-grid">
                {themes.map((t) => {
                  const isMatch =
                    primary?.toLowerCase() === t.color?.toLowerCase();
                  return (
                    <FocusableButton
                      key={t.name}
                      className={`accent-color-btn ${isMatch ? "active" : ""}`}
                      style={{ backgroundColor: t.color }}
                      onClick={() => setPrimary(t.color)}
                      title={t.name}
                      aria-label={`Set accent color to ${t.name}`}
                    >
                      {isMatch && (
                        <Check
                          size={16}
                          color={t.color === "#FFFFFF" ? "#000" : "#FFF"}
                        />
                      )}
                    </FocusableButton>
                  );
                })}
              </div>
            </div>

            <div className="settings-divider" />

            <div className="settings-row">
              <div className="settings-info">
                <h3 className="label-lg">Sidebar Style</h3>
                <p className="body-md text-muted">
                  Glass floats in the middle of the window. Classic is the
                  full-height panel.
                </p>
              </div>
              <div className="settings-row-actions" role="radiogroup" aria-label="Sidebar style">
                {(["glass", "classic"] as const).map((style) => (
                  <FocusableButton
                    key={style}
                    className={`theme-toggle-btn ${sidebarStyle === style ? "active" : ""}`}
                    role="radio"
                    aria-checked={sidebarStyle === style}
                    onClick={() => {
                      setSidebarStyleState(style);
                      settingsStorage.setSidebarStyle(style);
                    }}
                  >
                    {style === "glass" ? "Glass" : "Classic"}
                  </FocusableButton>
                ))}
              </div>
            </div>

            <div className="settings-divider" />

            <div className="settings-row">
              <div className="settings-info">
                <h3 className="label-lg">Dynamic Info Page Theme</h3>
                <p className="body-md text-muted">
                  Derive the info page colors from the title artwork
                </p>
              </div>
              <Switch
                checked={infoPageDynamicTheme}
                onCheckedChange={(enabled) => {
                  setInfoPageDynamicTheme(enabled);
                  settingsStorage.setInfoPageDynamicThemeEnabled(enabled);
                }}
                aria-label="Use artwork colors on info pages"
              />
            </div>

            <div className="settings-divider" />

            <div className="settings-row">
              <div className="settings-info">
                <h3 className="label-lg">Continue Watching</h3>
                <p className="body-md text-muted">
                  Show the Continue Watching row on Home. Playback positions are
                  still saved.
                </p>
              </div>
              <Switch
                checked={showContinueWatching}
                onCheckedChange={(enabled) => {
                  setShowContinueWatching(enabled);
                  settingsStorage.setShowContinueWatching(enabled);
                }}
                aria-label="Show Continue Watching on Home"
              />
            </div>

            {accountBackendEnabled && (
              <>
                <div className="settings-divider" />
                <div className="settings-row">
                  <div className="settings-info">
                    <h3 className="label-lg">Profile picture on Settings icon</h3>
                    <p className="body-md text-muted">
                      Show your Vega profile avatar instead of the Settings gear in the sidebar
                    </p>
                  </div>
                  <Switch
                    checked={showProfileInSettingsIcon}
                    onCheckedChange={(enabled) => {
                      setShowProfileInSettingsIcon(enabled);
                      settingsStorage.setShowProfileInSettingsIcon(enabled);
                    }}
                    aria-label="Show profile picture on Settings icon"
                  />
                </div>
              </>
            )}
          </div>
        </section>

        {/* Playback Group */}
        {!isTvHost && (
          <section className="settings-group">
            <h2>
              <Play size={20} /> Playback
            </h2>
            <div className="settings-card">
              <PlayerEngineSettings />
            </div>
          </section>
        )}

        {/* General Group */}
        <section className="settings-group">
          <h2>
            <Sliders size={20} /> General
          </h2>
          <div className="settings-card">
            <GeneralSettings />
          </div>
        </section>

        {/* More Settings (Subspaces) */}
        <section className="settings-group">
          <h2>More Settings</h2>
          <div className="settings-subspace-grid">
            {availableSubspaces.map((space) => (
              <FocusableButton
                key={space.id}
                className="settings-subspace-card"
                onClick={() => navigate(`/settings/${space.id}`)}
              >
                <span className="settings-subspace-icon" aria-hidden="true">
                  {space.icon}
                </span>
                <span className="settings-subspace-copy">
                  <span className="settings-subspace-title-row">
                    <span className="settings-subspace-title">{space.title}</span>
                    <span
                      className={`settings-subspace-meta ${space.active ? "is-active" : ""}`}
                    >
                      {space.summary}
                    </span>
                  </span>
                  <span className="settings-subspace-desc">
                    {space.description}
                  </span>
                </span>
                <ChevronRight
                  size={18}
                  className="settings-subspace-chevron"
                  aria-hidden="true"
                />
              </FocusableButton>
            ))}
          </div>
        </section>

        {/* About Group */}
        <section className="settings-group">
          <h2>
            <Info size={20} /> About
          </h2>
          <div className="settings-card">
            <div className="settings-row">
              <div className="settings-info">
                <h3 className="label-lg">{isTauri ? "Vega Desktop" : "Vega"}</h3>
                <p
                  className="body-md text-muted"
                  onClick={handleVersionTap}
                  style={{ cursor: "default", userSelect: "none" }}
                >
                  {appVersion}
                </p>
              </div>
              {(isTauri || webosVersion) && (
                <div className="settings-row-actions">
                  <FocusableButton
                    className="theme-toggle-btn active"
                    focusKey="SETTINGS_CHECK_UPDATES"
                    disabled={
                      isCheckingUpdate ||
                      updateStage === "downloading" ||
                      updateStage === "installing"
                    }
                    onClick={() =>
                      void checkAppUpdates(true, {
                        restoreFocusKey: "SETTINGS_CHECK_UPDATES",
                      })
                    }
                  >
                    {isCheckingUpdate
                      ? "Checking..."
                      : updateStage === "downloading" ||
                          updateStage === "installing"
                        ? "Updating..."
                        : "Check for Updates"}
                  </FocusableButton>
                </div>
              )}
            </div>
            <div className="settings-divider" />
            <div className="github-star-row">
              <GitHubStarButton />
            </div>
            <div className="settings-divider" />
            <div className="settings-row">
              <TmdbAttribution compact />
            </div>
          </div>
        </section>
      </div>
    </div>
  );
};
