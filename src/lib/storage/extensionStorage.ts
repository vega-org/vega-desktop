import {mainStorage} from './StorageService';
import {sourceTokenStorage} from './sourceTokenStorage';
import type {ProviderIntegrity} from '../services/providerIntegrity';
import {normalizeSourceName, type LinkIdentity, type ProviderCapability} from '../providers/providerSources';

/**
 * Provider Source
 */
export interface ProviderSource {
  author: string;
  /** Folder that provider paths resolve against. */
  url: string;
  /** Custom sources only; others use `${url}/manifest.json`. */
  manifestUrl?: string;
  name?: string;
  isDefault?: boolean;
  selected?: boolean;
}

/**
 * Provider extension metadata
 */
export interface ProviderExtension {
  value: string;
  display_name: string;
  source: {author: string; url: string};
  version: string;
  icon: string;
  disabled: boolean;
  adult?: boolean;
  capabilities?: ProviderCapability[];
  linkIdentity?: LinkIdentity;
  type: 'global' | 'english' | 'india' | 'italy' | 'anime' | 'drama';
  installed: boolean;
  installedAt?: number;
  lastUpdated?: number;
  hasSettings?: boolean;
  /** Folder of the provider's files under the source; dist/{value} if unset. */
  path?: string;
  /** Optional SHA-256 module digests published in the source manifest. */
  integrity?: ProviderIntegrity;
}

/**
 * Provider module cache
 */
export interface ProviderModule {
  value: string;
  sourceAuthor?: string;
  version: string;
  modules: {
    posts?: string;
    meta?: string;
    stream?: string;
    catalog?: string;
    episodes?: string;
    settings?: string;
  };
  cachedAt: number;
}

/**
 * Storage keys for extensions
 */
export enum ExtensionKeys {
  INSTALLED_PROVIDERS = 'installedProviders',
  AVAILABLE_PROVIDERS = 'availableProviders',
  PROVIDER_SOURCES = 'providerSources',
  PROVIDER_MODULES = 'providerModules',
  MANIFEST_CACHE = 'manifestCache',
  LAST_MANIFEST_FETCH = 'lastManifestFetch',
}

/**
 * Extension storage manager
 */
export class ExtensionStorage {
  private normalizeUrl(url: string): string {
    return url.trim().replace(/\/+$/, '');
  }

  private scopedKey(baseKey: string, author?: string): string {
    if (!author) {
      return baseKey;
    }
    return `${baseKey}_${author}`;
  }

  private isProviderMatch(
    provider: ProviderExtension,
    providerValue: string,
    sourceAuthor?: string,
  ): boolean {
    if (provider.value !== providerValue) {
      return false;
    }
    if (!sourceAuthor) {
      return true;
    }
    return provider.source?.author === sourceAuthor;
  }

  private isModuleMatch(
    module: ProviderModule,
    providerValue: string,
    sourceAuthor?: string,
  ): boolean {
    if (module.value !== providerValue) {
      return false;
    }
    if (!sourceAuthor) {
      return true;
    }
    return module.sourceAuthor === sourceAuthor;
  }

  /**
   * Add provider sources
   */
  addProviderSources(
    author: string,
    url: string,
    manifestUrl?: string,
    name?: string,
  ): void {
    const normalizedAuthor = author.trim();
    const normalizedUrl = this.normalizeUrl(url);
    if (!normalizedAuthor || !normalizedUrl) {
      return;
    }

    const normalizedName = normalizeSourceName(name);
    const sources =
      mainStorage.getArray<ProviderSource>(ExtensionKeys.PROVIDER_SOURCES) ||
      [];

    const existingIndex = sources.findIndex(s => s.author === normalizedAuthor);
    if (existingIndex >= 0) {
      const updated: ProviderSource = {
        ...sources[existingIndex],
        url: normalizedUrl,
      };
      if (manifestUrl) {
        updated.manifestUrl = manifestUrl;
      } else {
        delete updated.manifestUrl;
      }
      if (name !== undefined) {
        if (normalizedName !== undefined) {
          updated.name = normalizedName;
        } else {
          delete updated.name;
        }
      }
      sources[existingIndex] = updated;
    } else {
      sources.push({
        author: normalizedAuthor,
        url: normalizedUrl,
        ...(manifestUrl ? {manifestUrl} : {}),
        ...(normalizedName ? {name: normalizedName} : {}),
        isDefault: sources.length === 0,
      });
    }

    if (!sources.some(s => s.isDefault) && sources.length > 0) {
      sources[0].isDefault = true;
    }

    mainStorage.setArray(ExtensionKeys.PROVIDER_SOURCES, sources);
  }

  /**
   * Get provider sources
   */
  getProviderSource(getDefault = true): ProviderSource | undefined {
    const sources =
      mainStorage.getArray<ProviderSource>(ExtensionKeys.PROVIDER_SOURCES) ||
      [];
    if (sources.length === 0) {
      return undefined;
    }
    return getDefault
      ? sources.find(s => s.isDefault) || sources[0]
      : sources[0];
  }

  /**
   * Get all provider sources
   */
  getProviderSources(): ProviderSource[] {
    return (
      mainStorage.getArray<ProviderSource>(ExtensionKeys.PROVIDER_SOURCES) || []
    );
  }

  getSelectedProviderSources(): ProviderSource[] {
    const sources = this.getProviderSources();
    if (sources.some(source => typeof source.selected === 'boolean')) {
      return sources.filter(source => source.selected === true);
    }
    const legacyDefault = sources.find(source => source.isDefault) ?? sources[0];
    return legacyDefault ? [legacyDefault] : [];
  }

  setSelectedProviderSources(authors: readonly string[]): void {
    const selected = new Set(authors);
    const sources = this.getProviderSources();
    const defaultSource = sources.find(source => source.isDefault && selected.has(source.author))
      ?? sources.find(source => selected.has(source.author))
      ?? sources.find(source => source.isDefault);
    mainStorage.setArray(ExtensionKeys.PROVIDER_SOURCES, sources.map(source => ({
      ...source,
      selected: selected.has(source.author),
      isDefault: source.author === defaultSource?.author,
    })));
  }

  /**
   * Remove Provider source
   */
  removeProviderSource(author: string): void {
    const sources =
      mainStorage.getArray<ProviderSource>(ExtensionKeys.PROVIDER_SOURCES) ||
      [];
    const removedDefault = sources.find(s => s.author === author)?.isDefault;
    const filtered = sources.filter(s => s.author !== author);

    if (
      filtered.length > 0 &&
      (removedDefault || !filtered.some(s => s.isDefault))
    ) {
      const nextDefault = filtered.find(source => source.selected) ?? filtered[0];
      for (let i = 0; i < filtered.length; i += 1) {
        filtered[i] = {...filtered[i], isDefault: filtered[i] === nextDefault};
      }
    }

    mainStorage.setArray(ExtensionKeys.PROVIDER_SOURCES, filtered);
    sourceTokenStorage.delete(author);
  }

  /**
   * Set default provider source
   */
  setDefaultProviderSource(author: string): void {
    const sources =
      mainStorage.getArray<ProviderSource>(ExtensionKeys.PROVIDER_SOURCES) ||
      [];
    if (!sources.some(s => s.author === author)) {
      return;
    }

    const updated = sources.map(s => ({
      ...s,
      isDefault: s.author === author,
    }));
    mainStorage.setArray(ExtensionKeys.PROVIDER_SOURCES, updated);
  }

  /**
   * Update manifest display name for a stored source
   */
  setProviderSourceName(author: string, name?: string): void {
    const sources = this.getProviderSources();
    const index = sources.findIndex(s => s.author === author);
    if (index < 0) {
      return;
    }

    const nextName = normalizeSourceName(name);
    if ((sources[index].name ?? undefined) === nextName) {
      return;
    }

    const updated = [...sources];
    const nextSource: ProviderSource = {...updated[index]};
    if (nextName !== undefined) {
      nextSource.name = nextName;
    } else {
      delete nextSource.name;
    }
    updated[index] = nextSource;

    mainStorage.setArray(ExtensionKeys.PROVIDER_SOURCES, updated);
  }

  /**
   * Get installed providers
   */
  getInstalledProviders(): ProviderExtension[] {
    return (
      mainStorage.getArray<ProviderExtension>(
        ExtensionKeys.INSTALLED_PROVIDERS,
      ) || []
    );
  }

  /**
   * Set installed providers
   */
  setInstalledProviders(providers: ProviderExtension[]): void {
    mainStorage.setArray(ExtensionKeys.INSTALLED_PROVIDERS, providers);
  }

  /**
   * Get available providers
   */
  getAvailableProviders(author = ''): ProviderExtension[] {
    return (
      mainStorage.getArray<ProviderExtension>(
        this.scopedKey(ExtensionKeys.AVAILABLE_PROVIDERS, author),
      ) || []
    );
  }

  /**
   * Set available providers
   */
  setAvailableProviders(author: string, providers: ProviderExtension[]): void {
    mainStorage.setArray(
      this.scopedKey(ExtensionKeys.AVAILABLE_PROVIDERS, author),
      providers,
    );
  }

  /**
   * Install a provider
   */
  installProvider(provider: ProviderExtension): void {
    const installed = this.getInstalledProviders();
    const existing = installed.find(
      p =>
        p.value === provider.value &&
        p.source?.author === provider.source?.author,
    );

    if (existing) {
      // Update existing provider
      existing.version = provider.version;
      existing.source = provider.source;
      existing.lastUpdated = Date.now();
      existing.hasSettings = provider.hasSettings ?? existing.hasSettings;
      existing.adult = provider.adult ?? existing.adult;
      existing.capabilities = provider.capabilities;
      existing.linkIdentity = provider.linkIdentity;
      existing.path = provider.path;
    } else {
      // Add new provider
      installed.push({
        ...provider,
        source: {
          author: provider.source.author,
          url: provider.source.url,
        },
        installed: true,
        hasSettings: provider.hasSettings,
        installedAt: Date.now(),
      });
    }

    this.setInstalledProviders(installed);
  }

  /**
   * Uninstall a provider
   */
  uninstallProvider(providerValue: string, sourceAuthor?: string): void {
    const installed = this.getInstalledProviders();
    const filtered = installed.filter(
      p => !this.isProviderMatch(p, providerValue, sourceAuthor),
    );
    this.setInstalledProviders(filtered);

    // Also remove cached modules
    this.removeProviderModules(providerValue, sourceAuthor);
  }

  /**
   * Check if provider is installed
   */
  isProviderInstalled(providerValue: string, sourceAuthor?: string): boolean {
    const installed = this.getInstalledProviders();
    return installed.some(p =>
      this.isProviderMatch(p, providerValue, sourceAuthor),
    );
  }

  /**
   * Get provider modules cache
   */
  getProviderModules(
    providerValue: string,
    sourceAuthor?: string,
  ): ProviderModule | undefined {
    const allModules =
      mainStorage.getArray<ProviderModule>(ExtensionKeys.PROVIDER_MODULES) ||
      [];
    const providerMatches = allModules.filter(m => m.value === providerValue);

    if (providerMatches.length === 0) {
      return undefined;
    }

    if (sourceAuthor) {
      const exactMatch = providerMatches.find(
        m => m.sourceAuthor === sourceAuthor,
      );
      if (exactMatch) {
        return exactMatch;
      }

      return providerMatches.find(m => !m.sourceAuthor);
    }

    const activeSourceAuthor = this.getProviderSource()?.author;
    if (activeSourceAuthor) {
      const activeSourceMatch = providerMatches.find(
        m => m.sourceAuthor === activeSourceAuthor,
      );
      if (activeSourceMatch) {
        return activeSourceMatch;
      }
    }

    // Prefer source-scoped cache over legacy unscoped entries.
    const scopedMatches = providerMatches.filter(m => !!m.sourceAuthor);
    if (scopedMatches.length > 0) {
      return scopedMatches.reduce((latest, current) =>
        current.cachedAt > latest.cachedAt ? current : latest,
      );
    }

    return providerMatches.reduce((latest, current) =>
      current.cachedAt > latest.cachedAt ? current : latest,
    );
  }

  /**
   * Cache provider modules
   */
  cacheProviderModules(modules: ProviderModule): void {
    const allModules =
      mainStorage.getArray<ProviderModule>(ExtensionKeys.PROVIDER_MODULES) ||
      [];

    const existingIndex = allModules.findIndex(
      m =>
        m.value === modules.value &&
        (m.sourceAuthor || '') === (modules.sourceAuthor || ''),
    );

    if (existingIndex >= 0) {
      allModules[existingIndex] = modules;
    } else {
      allModules.push(modules);
    }

    mainStorage.setArray(ExtensionKeys.PROVIDER_MODULES, allModules);
  }

  /**
   * Remove provider modules from cache
   */
  removeProviderModules(providerValue: string, sourceAuthor?: string): void {
    const allModules =
      mainStorage.getArray<ProviderModule>(ExtensionKeys.PROVIDER_MODULES) ||
      [];

    const filtered = allModules.filter(
      m => !this.isModuleMatch(m, providerValue, sourceAuthor),
    );
    mainStorage.setArray(ExtensionKeys.PROVIDER_MODULES, filtered);
  }

  /**
   * Get manifest cache
   */
  getManifestCache(author?: string): ProviderExtension[] {
    return (
      mainStorage.getArray<ProviderExtension>(
        this.scopedKey(ExtensionKeys.MANIFEST_CACHE, author),
      ) || []
    );
  }

  /**
   * Set manifest cache
   */
  setManifestCache(manifest: ProviderExtension[], author?: string): void {
    mainStorage.setArray(
      this.scopedKey(ExtensionKeys.MANIFEST_CACHE, author),
      manifest,
    );
    mainStorage.setNumber(
      this.scopedKey(ExtensionKeys.LAST_MANIFEST_FETCH, author),
      Date.now(),
    );
  }

  /**
   * Get last manifest fetch time
   */
  getLastManifestFetch(author?: string): number {
    return (
      mainStorage.getNumber(
        this.scopedKey(ExtensionKeys.LAST_MANIFEST_FETCH, author),
      ) || 0
    );
  }

  /**
   * Check if manifest cache is expired (24 hours)
   */
  isManifestCacheExpired(author?: string): boolean {
    const lastFetch = this.getLastManifestFetch(author);
    const now = Date.now();
    const twentyFourHours = 24 * 60 * 60 * 1000;
    return now - lastFetch > twentyFourHours;
  }

  /**
   * Get providers that need updates
   */
  getProvidersNeedingUpdate(author: string): ProviderExtension[] {
    const installed = this.getInstalledProviders().filter(
      p => p.source?.author === author,
    );
    const available = this.getAvailableProviders(author);

    return installed.filter(installedProvider => {
      const availableProvider = available.find(
        p => p.value === installedProvider.value,
      );
      return (
        availableProvider &&
        availableProvider.version !== installedProvider.version
      );
    });
  }

  /**
   * Clear all extension data
   */
  clearAll(): void {
    const sources = this.getProviderSources();

    mainStorage.delete(ExtensionKeys.INSTALLED_PROVIDERS);
    mainStorage.delete(ExtensionKeys.AVAILABLE_PROVIDERS);
    mainStorage.delete(ExtensionKeys.PROVIDER_MODULES);
    mainStorage.delete(ExtensionKeys.MANIFEST_CACHE);
    mainStorage.delete(ExtensionKeys.LAST_MANIFEST_FETCH);

    sources.forEach(source => {
      mainStorage.delete(
        this.scopedKey(ExtensionKeys.AVAILABLE_PROVIDERS, source.author),
      );
      mainStorage.delete(
        this.scopedKey(ExtensionKeys.MANIFEST_CACHE, source.author),
      );
      mainStorage.delete(
        this.scopedKey(ExtensionKeys.LAST_MANIFEST_FETCH, source.author),
      );
    });

    mainStorage.delete(ExtensionKeys.PROVIDER_SOURCES);
  }
}

/**
 * Global extension storage instance
 */
export const extensionStorage = new ExtensionStorage();
