import React, { useEffect, useMemo, useRef, useState } from "react";
import { useFocusable, FocusContext } from "@noriginmedia/norigin-spatial-navigation-react";
import { setFocus, doesFocusableExist } from "@noriginmedia/norigin-spatial-navigation-core";
import {
  LuBlocks as Blocks,
  LuCheck as Check,
  LuChevronDown as ChevronDown,
  LuCircleAlert as AlertCircle,
  LuCloudDownload as DownloadCloud,
  LuPackageOpen as PackageOpen,
  LuPlus as Plus,
  LuRefreshCw as RefreshCw,
  LuSettings as SettingsIcon,
  LuTrash2 as Trash2,
  LuX as X,
} from "react-icons/lu";
import { ProviderSettingsDialog } from "../components/settings/ProviderSettingsDialog";
import { SourcePickerDialog } from "../components/extensions/SourcePickerDialog";
import { AddSourceDialog } from "../components/extensions/AddSourceDialog";
import { BrowserExtensionBanner } from "../components/extensions/BrowserExtensionBanner";
import {BrowserExtensionPrompt, browserExtensionRequired, useBrowserExtensionRequired} from '../components/extensions/BrowserExtensionPrompt';
import { ConfirmActionDialog } from "../components/extensions/ConfirmActionDialog";
import { FocusableButton } from "../components/layout/FocusableButton";
import { extensionManager } from "../lib/services/ExtensionManager";
import { updateProvidersService } from "../lib/services/UpdateProviders";
import { deprecatedProviderKeys } from "../lib/providers/deprecatedProviders";
import {
  canBrowseProviderOnHome,
  formatSelectedProviderSourcesLabel,
  getProviderSourceDisplayName,
} from "../lib/providers/providerSources";
import {
  deleteLocalProviderBundle,
  isLocalFileSourceUrl,
  pickAndImportLocalProviderFile,
} from "../lib/services/localProviderBundle";
import { settingsStorage } from "../lib/storage";
import { toast } from "../lib/zustand/toastStore";
import {
  extensionStorage,
  type ProviderExtension,
  type ProviderSource,
} from "../lib/storage/extensionStorage";
import { createProviderSource } from "../lib/utils/helpers";
import {
  normalizeSourceToken,
  sourceTokenStorage,
} from "../lib/storage/sourceTokenStorage";
import {
  clearPendingSourceToken,
  getPendingSourceToken,
} from "../lib/services/sourceIntent";
import { useLocation, useNavigate } from "react-router-dom";
import useContentStore from "../lib/zustand/contentStore";
import "./ExtensionsPage.css";

const isNewerVersion = (newVersion: string, currentVersion: string): boolean => {
  const parseVersion = (v: string) =>
    v.split(".").map((p) => parseInt(p, 10) || 0);
  const n = parseVersion(newVersion);
  const c = parseVersion(currentVersion);
  for (let i = 0; i < Math.max(n.length, c.length); i++) {
    const np = n[i] || 0;
    const cp = c[i] || 0;
    if (np > cp) return true;
    if (np < cp) return false;
  }
  return false;
};

const providerKey = (provider: ProviderExtension) =>
  `${provider.source?.author ?? ""}:${provider.value}`;

const isSameProvider = (
  left: ProviderExtension | null | undefined,
  right: ProviderExtension | null | undefined,
) =>
  Boolean(
    left &&
    right &&
    left.value === right.value &&
    left.source?.author === right.source?.author,
  );



const ProviderIcon = ({ icon, name }: { icon: string; name: string }) => {
  const [failed, setFailed] = useState(false);
  return (
    <div className="provider-icon" aria-hidden="true">
      {icon && !failed ? (
        <img src={icon} alt="" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
      ) : (
        <span className="provider-icon-initial">{name.trim().slice(0, 1).toUpperCase() || "P"}</span>
      )}
    </div>
  );
};

const ProviderIdentity = ({
  provider,
  sourceLabel,
}: {
  provider: ProviderExtension;
  sourceLabel?: string;
}) => (
  <div className="provider-identity">
    <ProviderIcon key={provider.icon} icon={provider.icon} name={provider.display_name} />
    <div className="provider-copy">
      <h3>{provider.display_name}</h3>
      <div className="provider-metadata">
        <span>v{provider.version}</span>
        <span className="provider-chip">{provider.type}</span>
        {provider.adult === true && (
          <span className="provider-chip adult" title="18+ / NSFW provider">
            NSFW
          </span>
        )}
        <span className="provider-chip source">
          {sourceLabel || provider.source?.author}
        </span>
      </div>
    </div>
  </div>
);

export const ExtensionsPage: React.FC = () => {
  const {
    installedProviders,
    availableProviders,
    setInstalledProviders,
    setAvailableProviders,
    provider: activeProvider,
    setProvider,
  } = useContentStore();

  const [sources, setSources] = useState<ProviderSource[]>([]);
  const sourceLabelByAuthor = useMemo(() => {
    const labels = new Map<string, string>();
    for (const source of sources) {
      labels.set(source.author, getProviderSourceDisplayName(source));
    }
    return labels;
  }, [sources]);
  const selectedSources = extensionStorage.getSelectedProviderSources();
  const selectedAuthors = selectedSources.map((source) => source.author);
  const selectedSourcesLabel = formatSelectedProviderSourcesLabel(
    selectedSources,
    sources.length > 0,
  );
  const refreshRequest = useRef(0);
  const [inputValue, setInputValue] = useState("");
  const [isPrivateSource, setIsPrivateSource] = useState(false);
  const [sourceToken, setSourceToken] = useState("");
  const location = useLocation();
  const navigate = useNavigate();
  const intentState = location.state as
    | { addSource?: string; requestId?: number }
    | null;
  const [showSourcePicker, setShowSourcePicker] = useState(false);
  const [showAddSource, setShowAddSource] = useState(false);
  const extensionMissing = useBrowserExtensionRequired();
  const [showExtensionPrompt, setShowExtensionPrompt] = useState(false);
  const pendingExtensionAction = useRef<(() => void) | null>(null);
  useEffect(() => {if (!extensionMissing) setShowExtensionPrompt(false);}, [extensionMissing]);
  const [refreshing, setRefreshing] = useState(false);
  const [operationKey, setOperationKey] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [sourceToRemove, setSourceToRemove] = useState<ProviderSource | null>(
    null,
  );
  const [providerToRemove, setProviderToRemove] =
    useState<ProviderExtension | null>(null);
  const [deprecatedNoticeProvider, setDeprecatedNoticeProvider] =
    useState<ProviderExtension | null>(null);
  const [importingJson, setImportingJson] = useState(false);
  const [hideAdultProviders, setHideAdultProviders] = useState(() =>
    settingsStorage.hideAdultProviders(),
  );
  const [settingsProvider, setSettingsProvider] =
    useState<ProviderExtension | null>(null);
  const tvMode = settingsStorage.isTvModeEnabled();

  useEffect(() => {
    const update = () => setHideAdultProviders(settingsStorage.hideAdultProviders());
    window.addEventListener("vega-adult-providers-change", update);
    return () => window.removeEventListener("vega-adult-providers-change", update);
  }, []);

  const isAnyDialogOpen = Boolean(
    showSourcePicker ||
    showAddSource ||
    showExtensionPrompt ||
    sourceToRemove ||
    providerToRemove ||
    deprecatedNoticeProvider ||
    settingsProvider
  );

  const { ref: pageFocusRef, focusKey: pageFocusKey } = useFocusable({
    focusable: !isAnyDialogOpen,
    trackChildren: true,
    saveLastFocusedChild: true,
    preferredChildFocusKey: "EXTENSIONS_SOURCE_PICKER",
  });

  const prevAnyDialogOpen = useRef(isAnyDialogOpen);
  useEffect(() => {
    if (prevAnyDialogOpen.current && !isAnyDialogOpen && tvMode) {
      let attempts = 0;
      const restoreFocus = () => {
        const target =
          sources.length > 0
            ? "EXTENSIONS_SOURCE_PICKER"
            : "EXTENSIONS_ADD_SOURCE";
        if (doesFocusableExist(target)) {
          setFocus(target);
        } else if (attempts < 8) {
          attempts++;
          setTimeout(restoreFocus, 35);
        }
      };
      setTimeout(restoreFocus, 40);
    }
    prevAnyDialogOpen.current = isAnyDialogOpen;
  }, [isAnyDialogOpen, tvMode, sources.length]);

  useEffect(() => {
    if (tvMode && !isAnyDialogOpen) {
      const timer = setTimeout(() => {
        const target =
          sources.length > 0
            ? "EXTENSIONS_SOURCE_PICKER"
            : "EXTENSIONS_ADD_SOURCE";
        if (doesFocusableExist(target)) {
          setFocus(target);
        }
      }, 80);
      return () => clearTimeout(timer);
    }
  }, [tvMode, isAnyDialogOpen, sources.length]);


  const loadSelectedProviders = () => {
    setSources(extensionStorage.getProviderSources());
    const selected = extensionStorage.getSelectedProviderSources();
    setAvailableProviders(selected.flatMap(source =>
      extensionStorage.getAvailableProviders(source.author),
    ));
    return selected;
  };

  const refreshManifests = async (selected: ProviderSource[]) => {
    if (!selected.length) return;
    const request = ++refreshRequest.current;
    setRefreshing(true);
    setError("");
    try {
      const results = await Promise.allSettled(selected.map(source =>
        extensionManager.fetchManifest(source, true),
      ));
      loadSelectedProviders();
      if (request !== refreshRequest.current) return;
      const failures = results.flatMap((result, index) => result.status === "rejected"
        ? [`${getProviderSourceDisplayName(selected[index])}: ${result.reason instanceof Error
          ? result.reason.message : "Could not refresh this provider source."}`]
        : []);
      if (failures.length) setError(failures.join("\n"));
      await updateProvidersService.checkForUpdatesAndAutoUpdate(true);
      setInstalledProviders(extensionStorage.getInstalledProviders());
    } catch (caughtError) {
      if (request === refreshRequest.current) {
        setError(caughtError instanceof Error ? caughtError.message : "Could not refresh providers.");
      }
    } finally {
      if (request === refreshRequest.current) setRefreshing(false);
    }
  };

  const applySelection = (authors: string[], refreshAuthor?: string) => {
    const previouslySelected = new Set(extensionStorage.getSelectedProviderSources().map(source => source.author));
    extensionStorage.setSelectedProviderSources(authors);
    const selected = loadSelectedProviders();
    void refreshManifests(selected.filter(source =>
      source.author === refreshAuthor || !previouslySelected.has(source.author) ||
      extensionStorage.getAvailableProviders(source.author).length === 0,
    ));
  };

  const loadSources = () => {
    const selected = loadSelectedProviders();
    if (!extensionStorage.getProviderSources().length && !browserExtensionRequired()) {
      setShowAddSource(true);
    }
    void refreshManifests(selected.filter(source =>
      extensionStorage.getAvailableProviders(source.author).length === 0,
    ));
  };

  useEffect(() => {
    loadSources();
  }, []);

  // Add source intent (Android): open the dialog prefilled. The user confirms.
  useEffect(() => {
    if (!intentState?.addSource) {
      return;
    }
    const token = getPendingSourceToken(intentState.requestId);
    setShowSourcePicker(false);
    setInputValue(intentState.addSource);
    setIsPrivateSource(Boolean(token));
    setSourceToken(token ?? "");
    setShowAddSource(true);
    // Drop the state so going back to this page does not reopen the dialog.
    navigate(location.pathname, { replace: true, state: null });
  }, [intentState?.addSource, intentState?.requestId]);

  const resetAddSourceForm = () => {
    setInputValue("");
    setIsPrivateSource(false);
    setSourceToken("");
    clearPendingSourceToken();
  };

  const providers = useMemo(() => {
    const combined = new Map<
      string,
      ProviderExtension & {
        hasUpdate?: boolean;
        latestVersion?: string;
        isDeprecated?: boolean;
      }
    >();
    const deprecatedKeys = deprecatedProviderKeys(availableProviders);

    availableProviders
      .filter((provider) => !provider.disabled)
      .forEach((provider) => combined.set(providerKey(provider), provider));

    installedProviders.forEach((provider) => {
      const key = providerKey(provider);
      const available = combined.get(key);
      const isDeprecated = Boolean(
        provider.disabled || deprecatedKeys.has(key),
      );
      const hasSettings = Boolean(
        provider.hasSettings || available?.hasSettings,
      );
      const hasUpdate = Boolean(
        !isDeprecated &&
          available &&
          isNewerVersion(available.version, provider.version),
      );
      combined.set(key, {
        ...available,
        ...provider,
        icon: available?.icon || provider.icon,
        adult: Boolean(provider.adult || available?.adult),
        hasSettings,
        hasUpdate,
        isDeprecated,
        latestVersion: available?.version,
      });
    });

    return Array.from(combined.values())
      .filter((provider) => !(hideAdultProviders && provider.adult === true))
      .sort((left, right) =>
        Number(Boolean(left.adult)) - Number(Boolean(right.adult)) ||
        left.display_name.localeCompare(right.display_name),
      );
  }, [availableProviders, installedProviders, hideAdultProviders]);

  const handleAddSource = () => {
    if (browserExtensionRequired()) {pendingExtensionAction.current = handleAddSource; setShowExtensionPrompt(true); return;}
    if (!inputValue.trim()) {
      setError("Enter a GitHub author, a repo URL or an HTTP or HTTPS manifest URL.");
      return;
    }

    try {
      const source = createProviderSource(inputValue);
      if (isPrivateSource) {
        const normalizedToken = normalizeSourceToken(sourceToken);
        if (!normalizedToken) {
          setError("Enter a valid access token.");
          return;
        }
        // GitHub raw files and custom HTTP/HTTPS sources take a token; the other
        // hosts use their own auth schemes.
        if (
          !source.url.startsWith("https://raw.githubusercontent.com/") &&
          !source.manifestUrl
        ) {
          setError(
            "Private sources are supported only on GitHub or a custom manifest URL.",
          );
          return;
        }
        sourceTokenStorage.set(source.author, normalizedToken);
      } else {
        sourceTokenStorage.delete(source.author);
      }
      const existingSelection = extensionStorage.getSelectedProviderSources().map(item => item.author);
      extensionStorage.addProviderSources(
        source.author,
        source.url,
        source.manifestUrl,
      );
      resetAddSourceForm();
      setError("");
      setShowAddSource(false);
      applySelection([...existingSelection, source.author], source.author);
      if (tvMode) {
        let attempts = 0;
        const focusPicker = () => {
          if (doesFocusableExist("EXTENSIONS_SOURCE_PICKER")) {
            setFocus("EXTENSIONS_SOURCE_PICKER");
          } else if (doesFocusableExist("EXTENSIONS_ADD_SOURCE")) {
            setFocus("EXTENSIONS_ADD_SOURCE");
          } else if (attempts < 12) {
            attempts++;
            setTimeout(focusPicker, 35);
          }
        };
        setTimeout(focusPicker, 40);
      }
    } catch (caughtError: unknown) {
      setError(
        caughtError instanceof Error
          ? caughtError.message
          : "Enter a GitHub author, a repo URL or an HTTP or HTTPS manifest URL.",
      );
    }
  };

  const handleImportJson = async () => {
    if (importingJson) return;
    setImportingJson(true);
    setError("");
    try {
      const existingSelection = extensionStorage.getSelectedProviderSources().map(source => source.author);
      const result = await pickAndImportLocalProviderFile();
      if (!result) return;
      extensionStorage.setSelectedProviderSources([...existingSelection, result.source.author]);
      loadSelectedProviders();
      const nextInstalled = extensionStorage.getInstalledProviders();
      setInstalledProviders(nextInstalled);
      if (result.autoInstalledProvider) {
        const installedMatch = nextInstalled.find((item) =>
          isSameProvider(item, result.autoInstalledProvider),
        );
        if (installedMatch && canBrowseProviderOnHome(installedMatch)) {
          setProvider(installedMatch);
        }
      }
      resetAddSourceForm();
      setShowAddSource(false);
      const importedLabel = getProviderSourceDisplayName(result.source);
      toast({
        title: "Providers imported",
        message: result.autoInstalledProvider
          ? `Imported ${importedLabel} and installed ${result.autoInstalledProvider.display_name}`
          : `Imported ${result.providers.length} providers from ${importedLabel}`,
        type: "success",
      });
    } catch (caughtError: unknown) {
      setError(
        caughtError instanceof Error
          ? caughtError.message
          : "Could not import provider JSON file.",
      );
    } finally {
      setImportingJson(false);
    }
  };

  const handleCloseAddSource = () => {
    setShowAddSource(false);
    resetAddSourceForm();
    setError("");
    if (tvMode) {
      let attempts = 0;
      const restoreFocus = () => {
        const target =
          extensionStorage.getProviderSources().length > 0
            ? "EXTENSIONS_SOURCE_PICKER"
            : "EXTENSIONS_ADD_SOURCE";
        if (doesFocusableExist(target)) {
          setFocus(target);
        } else if (attempts < 8) {
          attempts++;
          setTimeout(restoreFocus, 35);
        }
      };
      setTimeout(restoreFocus, 40);
    }
  };

  const handleInstall = async (provider: ProviderExtension) => {
    if (browserExtensionRequired()) {pendingExtensionAction.current = () => {void handleInstall(provider);}; setShowExtensionPrompt(true); return;}
    const key = providerKey(provider);
    try {
      setOperationKey(key);
      setError("");
      await extensionManager.installProvider(provider);
      const nextInstalled = extensionStorage.getInstalledProviders();
      setInstalledProviders(nextInstalled);
      const activeStillExists = nextInstalled.some((item) =>
        isSameProvider(item, activeProvider),
      );
      if (!activeStillExists) {
        const installedProvider = nextInstalled.find((item) =>
          isSameProvider(item, provider),
        );
        if (installedProvider && canBrowseProviderOnHome(installedProvider)) setProvider(installedProvider);
      }
      if (tvMode) {
        let attempts = 0;
        const focusActions = () => {
          if (doesFocusableExist(`PROVIDER_SETTINGS_${key}`)) {
            setFocus(`PROVIDER_SETTINGS_${key}`);
          } else if (doesFocusableExist(`PROVIDER_REMOVE_${key}`)) {
            setFocus(`PROVIDER_REMOVE_${key}`);
          } else if (doesFocusableExist(`PROVIDER_USE_${key}`)) {
            setFocus(`PROVIDER_USE_${key}`);
          } else if (attempts < 10) {
            attempts++;
            setTimeout(focusActions, 40);
          } else {
            setFocus("EXTENSIONS_SOURCE_PICKER");
          }
        };
        setTimeout(focusActions, 50);
      }
    } catch (caughtError: unknown) {
      setError(
        caughtError instanceof Error
          ? caughtError.message
          : `Could not install ${provider.display_name}.`,
      );
    } finally {
      setOperationKey(null);
    }
  };

  const handleUpdate = async (
    provider: ProviderExtension & { latestVersion?: string },
  ) => {
    const key = providerKey(provider);
    try {
      setOperationKey(key);
      setError("");
      const targetProvider: ProviderExtension = {
        ...provider,
        version: provider.latestVersion || provider.version,
      };
      const updated = await updateProvidersService.updateProvider(targetProvider);
      if (!updated) return;
      const nextInstalled = extensionStorage.getInstalledProviders();
      setInstalledProviders(nextInstalled);
      toast({
        title: "Extension Updated",
        message: `${provider.display_name} updated to v${targetProvider.version}`,
        type: "success",
      });
      if (tvMode) {
        let attempts = 0;
        const focusUpdate = () => {
          if (doesFocusableExist(`PROVIDER_SETTINGS_${key}`)) {
            setFocus(`PROVIDER_SETTINGS_${key}`);
          } else if (doesFocusableExist(`PROVIDER_REMOVE_${key}`)) {
            setFocus(`PROVIDER_REMOVE_${key}`);
          } else if (attempts < 10) {
            attempts++;
            setTimeout(focusUpdate, 40);
          }
        };
        setTimeout(focusUpdate, 50);
      }
    } catch (caughtError: unknown) {
      setError(
        caughtError instanceof Error
          ? caughtError.message
          : `Could not update ${provider.display_name}.`,
      );
    } finally {
      setOperationKey(null);
    }
  };

  const handleUninstall = (provider: ProviderExtension) => {
    const key = providerKey(provider);
    extensionManager.uninstallProvider(provider.value, provider.source?.author);
    const remaining = extensionStorage.getInstalledProviders();
    setInstalledProviders(remaining);
    if (isSameProvider(activeProvider, provider)) {
      setProvider(
        remaining[0] ?? {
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
    setProviderToRemove(null);
    if (tvMode) {
      let attempts = 0;
      const focusInstall = () => {
        if (doesFocusableExist(`PROVIDER_INSTALL_${key}`)) {
          setFocus(`PROVIDER_INSTALL_${key}`);
        } else if (attempts < 10) {
          attempts++;
          setTimeout(focusInstall, 40);
        } else {
          setFocus("EXTENSIONS_SOURCE_PICKER");
        }
      };
      setTimeout(focusInstall, 50);
    }
  };

  const handleRemoveSource = (source: ProviderSource) => {
    const providersFromSource = extensionStorage
      .getInstalledProviders()
      .filter((provider) => provider.source?.author === source.author);
    providersFromSource.forEach((provider) =>
      extensionManager.uninstallProvider(provider.value, source.author),
    );
    extensionStorage.removeProviderSource(source.author);
    if (isLocalFileSourceUrl(source.url)) {
      deleteLocalProviderBundle(source.author);
    }

    const remainingInstalled = extensionStorage.getInstalledProviders();
    setInstalledProviders(remainingInstalled);
    if (activeProvider?.source?.author === source.author) {
      setProvider(
        remainingInstalled[0] ?? {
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

    loadSelectedProviders();
    setSourceToRemove(null);
    if (!extensionStorage.getProviderSources().length) {
      setShowSourcePicker(false);
      setShowAddSource(true);
    }
  };

  return (
    <FocusContext.Provider value={pageFocusKey}>
      <main ref={pageFocusRef} className="extensions-page">
      <header className="page-header extensions-header">
        <div className="page-header-copy">
          <h1 className="page-title">Providers</h1>
          <p className="page-subtitle">Install and choose streaming sources</p>
        </div>
        <FocusableButton
          className="extensions-refresh-button"
          onClick={() => void refreshManifests(extensionStorage.getSelectedProviderSources())}
          disabled={!selectedAuthors.length || refreshing}
          title="Refresh providers"
          focusKey="EXTENSIONS_REFRESH"
        >
          <RefreshCw size={20} className={refreshing ? "spin" : ""} />
        </FocusableButton>
      </header>

      <BrowserExtensionBanner variant="inline" dismissible={false} />

      {error && (
        <div className="extensions-error" role="alert">
          <AlertCircle size={19} />
          <span>{error}</span>
          <button
            type="button"
            onClick={() => setError("")}
            aria-label="Dismiss error"
          >
            <X size={18} />
          </button>
        </div>
      )}

      <section
        className="source-control"
        aria-labelledby="provider-source-label"
      >
        <p id="provider-source-label">Provider source</p>
        <div className="source-control-row">
          <FocusableButton
            className="active-source-button"
            onClick={() => setShowSourcePicker(true)}
            disabled={sources.length === 0}
            title={selectedSources.length ? selectedSourcesLabel : undefined}
            focusKey="EXTENSIONS_SOURCE_PICKER"
          >
            <span className="source-control-icon">
              <Blocks size={21} />
            </span>
            <span className="active-source-copy">
              <small>
                {selectedAuthors.length
                  ? selectedAuthors.length === 1
                    ? "Selected source"
                    : "Selected sources"
                  : "No source selected"}
              </small>
              <strong>{selectedSourcesLabel}</strong>
            </span>
            <ChevronDown size={20} />
          </FocusableButton>
          <FocusableButton
            className="add-source-button"
            onClick={() => setShowAddSource(true)}
            title="Add provider source"
            focusKey="EXTENSIONS_ADD_SOURCE"
          >
            <Plus size={23} />
          </FocusableButton>
        </div>
      </section>

      <section className="providers-section" aria-labelledby="providers-title">
        <div className="providers-section-heading">
          <div>
            <h2 id="providers-title">
              Available
              <span className="providers-count">{providers.length}</span>
            </h2>
          </div>
          {refreshing && (
            <span className="refreshing-label">
              <RefreshCw size={14} className="spin" /> Refreshing
            </span>
          )}
        </div>

        {providers.length === 0 ? (
          <div className="providers-empty-state">
            <span className="providers-empty-icon">
              <PackageOpen size={31} />
            </span>
            <h3>No providers available</h3>
            <p>
              {selectedAuthors.length
                ? "Refresh your sources or choose different ones."
                : sources.length ? "Choose a source to browse providers." : "Add a provider source to get started."}
            </p>
            {!sources.length && (
              <FocusableButton
                className="empty-add-source"
                onClick={() => setShowAddSource(true)}
                focusKey="EXTENSIONS_EMPTY_ADD_SOURCE"
              >
                <Plus size={18} /> Add source
              </FocusableButton>
            )}
          </div>
        ) : (
          <div className="providers-list">
            {providers.map((provider) => {
              const key = providerKey(provider);
              const sourceLabel =
                sourceLabelByAuthor.get(provider.source?.author || "") ||
                provider.source?.author;
              const installed = installedProviders.some((item) =>
                isSameProvider(item, provider),
              );
              const active =
                installed && isSameProvider(activeProvider, provider);
              const selectable = installed && !active && canBrowseProviderOnHome(provider);
              const busy = operationKey === key;

              return (
                <article
                  className={`provider-card ${active ? "active" : ""} ${selectable ? "selectable" : ""}`}
                  key={key}
                  onClick={
                    selectable
                      ? () => setProvider(provider)
                      : undefined
                  }
                >
                  {selectable ? (
                    <FocusableButton
                      className="provider-select-target"
                      onClick={(event) => {
                        event.stopPropagation();
                        setProvider(provider);
                      }}
                      title={`Use ${provider.display_name}`}
                      aria-label={`Use ${provider.display_name}`}
                      focusKey={`PROVIDER_USE_${key}`}
                    >
                      <ProviderIdentity
                        provider={provider}
                        sourceLabel={sourceLabel}
                      />
                    </FocusableButton>
                  ) : (
                    <ProviderIdentity
                      provider={provider}
                      sourceLabel={sourceLabel}
                    />
                  )}
                  <div
                    className="provider-actions"
                    onClick={(event) => event.stopPropagation()}
                  >
                    {installed ? (
                      <>
                        {active ? (
                          <span className="active-provider-chip">
                            <Check size={15} /> In use
                          </span>
                        ) : null}
                        {provider.isDeprecated && (
                          <FocusableButton
                            className="provider-chip deprecated"
                            focusKey={`PROVIDER_DEPRECATED_${key}`}
                            onClick={() => setDeprecatedNoticeProvider(provider)}
                            title="Disabled by author in source manifest"
                          >
                            Deprecated
                          </FocusableButton>
                        )}
                        {provider.hasUpdate && (
                          <FocusableButton
                            className="provider-update-button"
                            onClick={() => void handleUpdate(provider)}
                            disabled={busy}
                            title={`Update ${provider.display_name} to v${provider.latestVersion || ""}`}
                            focusKey={`PROVIDER_UPDATE_${key}`}
                          >
                            {busy ? (
                              <RefreshCw size={16} className="spin" />
                            ) : (
                              <RefreshCw size={16} />
                            )}
                            {busy ? "Updating" : "Update"}
                          </FocusableButton>
                        )}
                        {provider.hasSettings && (
                          <FocusableButton
                            className="provider-settings-button"
                            onClick={() => setSettingsProvider(provider)}
                            title={`${provider.display_name} Settings`}
                            focusKey={`PROVIDER_SETTINGS_${key}`}
                          >
                            <SettingsIcon size={18} />
                          </FocusableButton>
                        )}
                        <FocusableButton
                          className="provider-remove-button"
                          onClick={() => setProviderToRemove(provider)}
                          title={`Uninstall ${provider.display_name}`}
                          focusKey={`PROVIDER_REMOVE_${key}`}
                        >
                          <Trash2 size={18} />
                        </FocusableButton>
                      </>
                    ) : (
                      <FocusableButton
                        className="provider-install-button"
                        onClick={() => void handleInstall(provider)}
                        disabled={busy}
                        focusKey={`PROVIDER_INSTALL_${key}`}
                      >
                        {busy ? (
                          <RefreshCw size={18} className="spin" />
                        ) : (
                          <DownloadCloud size={18} />
                        )}
                        {busy ? "Installing" : "Install"}
                      </FocusableButton>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <div
        style={{
          height: 100,
          minHeight: 100,
          width: "100%",
          flexShrink: 0,
          pointerEvents: "none",
        }}
        aria-hidden="true"
      />

      <SourcePickerDialog
        open={showSourcePicker}
        onOpenChange={(open) => {
          setShowSourcePicker(open);
          if (!open && tvMode) {
            setTimeout(() => setFocus("EXTENSIONS_SOURCE_PICKER"), 50);
          }
        }}
        sources={sources}
        selectedAuthors={selectedAuthors}
        onApplySelection={applySelection}
        onRequestRemoveSource={setSourceToRemove}
      />

      <AddSourceDialog
        open={showAddSource && !extensionMissing}
        onOpenChange={(open) => {
          if (!open) handleCloseAddSource();
          else setShowAddSource(true);
        }}
        inputValue={inputValue}
        setInputValue={setInputValue}
        isPrivate={isPrivateSource}
        setIsPrivate={setIsPrivateSource}
        token={sourceToken}
        setToken={setSourceToken}
        error={showAddSource ? error : ""}
        onAddSource={handleAddSource}
        onImportJson={() => void handleImportJson()}
        importingJson={importingJson}
        canCancel={sources.length > 0}
      />

      <BrowserExtensionPrompt open={extensionMissing && (showAddSource || showExtensionPrompt)}
        onSkip={() => {
          setShowExtensionPrompt(false);
          const resume = pendingExtensionAction.current;
          pendingExtensionAction.current = null;
          if (resume) resume();
          else setShowAddSource(true);
        }}
        onOpenChange={open => {if (!open) {pendingExtensionAction.current = null; setShowExtensionPrompt(false); handleCloseAddSource();}}} />

      <ConfirmActionDialog
        open={Boolean(sourceToRemove)}
        onOpenChange={(open) => {
          if (!open) {
            setSourceToRemove(null);
            if (tvMode)
              setTimeout(() => setFocus("EXTENSIONS_SOURCE_PICKER"), 50);
          }
        }}
        title={`Remove ${getProviderSourceDisplayName(sourceToRemove)}?`}
        description="Providers installed from this source will also be removed from this device."
        confirmLabel="Remove source"
        focusKeyPrefix="REMOVE_SOURCE"
        onConfirm={() => {
          if (sourceToRemove) handleRemoveSource(sourceToRemove);
          if (tvMode)
            setTimeout(() => setFocus("EXTENSIONS_SOURCE_PICKER"), 50);
        }}
      />

      <ConfirmActionDialog
        open={Boolean(providerToRemove)}
        onOpenChange={(open) => {
          if (!open) {
            setProviderToRemove(null);
            if (tvMode)
              setTimeout(() => setFocus("EXTENSIONS_SOURCE_PICKER"), 50);
          }
        }}
        title={`Uninstall ${providerToRemove?.display_name}?`}
        description="You can install this provider again from its source later."
        confirmLabel="Uninstall"
        focusKeyPrefix="REMOVE_PROVIDER"
        onConfirm={() => {
          if (providerToRemove) handleUninstall(providerToRemove);
          setProviderToRemove(null);
          if (tvMode)
            setTimeout(() => setFocus("EXTENSIONS_SOURCE_PICKER"), 50);
        }}
      />

      <ConfirmActionDialog
        open={Boolean(deprecatedNoticeProvider)}
        onOpenChange={(open) => {
          if (!open) setDeprecatedNoticeProvider(null);
        }}
        title={`${deprecatedNoticeProvider?.display_name || "Provider"} is deprecated`}
        description="The author disabled or removed this provider from the source manifest. It may no longer work. Uninstall it?"
        confirmLabel="Uninstall"
        focusKeyPrefix="DEPRECATED_PROVIDER"
        onConfirm={() => {
          if (deprecatedNoticeProvider) handleUninstall(deprecatedNoticeProvider);
          setDeprecatedNoticeProvider(null);
        }}
      />

      <ProviderSettingsDialog
        provider={settingsProvider}
        open={Boolean(settingsProvider)}
        onOpenChange={(open) => {
          if (!open) {
            setSettingsProvider(null);
            if (tvMode)
              setTimeout(() => setFocus("EXTENSIONS_SOURCE_PICKER"), 50);
          }
        }}
      />
    </main>
  </FocusContext.Provider>
  );
};
