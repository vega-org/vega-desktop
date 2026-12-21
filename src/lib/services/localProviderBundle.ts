import { isTauriRuntime } from "../../platform/host";
import {
  extensionStorage,
  type ProviderExtension,
  type ProviderModule,
  type ProviderSource,
} from "../storage/extensionStorage";
import { mainStorage } from "../storage/StorageService";
import { createProviderSource, isValidProviderPath } from "../utils/helpers";
import {
  extractManifestArrayItems,
  normalizeSourceName,
  parseLinkIdentity,
  parseProviderCapabilities,
  requiredProviderModules,
  type ProviderCapability,
} from "../providers/providerSources";
import { validateProviderModuleSet } from "./providerVersion";

export const LOCAL_FILE_SOURCE_SCHEME = "local-file://";
export const MAX_BUNDLE_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_MODULE_BYTES = 2 * 1024 * 1024;

const REQUIRED_MODULE_FILES = ["posts", "meta", "stream", "catalog"] as const;
const OPTIONAL_MODULE_FILES = ["episodes", "settings"] as const;
const ALL_MODULE_FILES = [
  ...REQUIRED_MODULE_FILES,
  ...OPTIONAL_MODULE_FILES,
] as const;

type ModuleKey = (typeof ALL_MODULE_FILES)[number];
type ProviderModulesMap = Partial<Record<ModuleKey, string>>;

const VALID_PROVIDER_TYPES = new Set<ProviderExtension["type"]>([
  "global",
  "english",
  "india",
  "italy",
  "anime",
  "drama",
]);

const VALID_PROVIDER_VALUE = /^[A-Za-z0-9_.-]+$/;
const BUNDLE_STORAGE_KEY = "localProviderBundles";

export interface ParsedProviderBundle {
  source: ProviderSource;
  providers: ProviderExtension[];
  modulesByValue: Record<string, ProviderModulesMap>;
  isRemoteBacked: boolean;
}

export interface LocalProviderImportResult {
  source: ProviderSource;
  providers: ProviderExtension[];
  bundledCount: number;
  autoInstalledProvider?: ProviderExtension;
  isRemoteBacked: boolean;
}

interface StoredAuthorBundle {
  providers: ProviderExtension[];
  modulesByValue: Record<
    string,
    { version: string; modules: ProviderModulesMap }
  >;
}

export const isLocalFileSourceUrl = (url?: string | null): boolean =>
  typeof url === "string" && url.startsWith(LOCAL_FILE_SOURCE_SCHEME);

const slugify = (input: string): string => {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/\.json$/i, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 48);
  return cleaned || "local-providers";
};

const deriveLocalSource = (
  fileName?: string,
  customAuthor?: string,
): ProviderSource => {
  const baseName = (customAuthor || fileName || "local-providers")
    .trim()
    .replace(/\.json$/i, "")
    .trim();
  const displayBase = baseName || "local-providers";
  const author = /\(local\)$/i.test(displayBase)
    ? displayBase
    : `${displayBase} (local)`;
  const slug = slugify(displayBase);
  return {
    author,
    url: `${LOCAL_FILE_SOURCE_SCHEME}${slug}`,
    isDefault: false,
  };
};

const resolveBundleSource = (
  data: Record<string, unknown>,
  fileName?: string,
): { source: ProviderSource; isRemoteBacked: boolean } => {
  const rawSource = data.source;
  const topLevelName = normalizeSourceName(data.name);

  if (typeof rawSource === "string" && rawSource.trim()) {
    const created = createProviderSource(rawSource);
    return {
      source: topLevelName ? { ...created, name: topLevelName } : created,
      isRemoteBacked: true,
    };
  }

  if (rawSource && typeof rawSource === "object" && !Array.isArray(rawSource)) {
    const obj = rawSource as Record<string, unknown>;
    const sourceName = normalizeSourceName(obj.name) ?? topLevelName;
    const rawUrl =
      typeof obj.manifestUrl === "string" && obj.manifestUrl.trim()
        ? obj.manifestUrl.trim()
        : typeof obj.url === "string"
          ? obj.url.trim()
          : "";
    const customAuthor =
      typeof obj.author === "string" && obj.author.trim()
        ? obj.author.trim()
        : undefined;

    if (rawUrl && !isLocalFileSourceUrl(rawUrl)) {
      const normalized = createProviderSource(rawUrl);
      const manifestUrl =
        typeof obj.manifestUrl === "string" && obj.manifestUrl.trim()
          ? obj.manifestUrl.trim()
          : normalized.manifestUrl;
      return {
        source: {
          ...normalized,
          author: customAuthor || normalized.author,
          ...(manifestUrl ? { manifestUrl } : {}),
          ...(sourceName ? { name: sourceName } : {}),
        },
        isRemoteBacked: true,
      };
    }

    const local = deriveLocalSource(fileName, customAuthor);
    return {
      source: sourceName ? { ...local, name: sourceName } : local,
      isRemoteBacked: false,
    };
  }

  const topLevelUrl =
    typeof data.manifestUrl === "string" && data.manifestUrl.trim()
      ? data.manifestUrl.trim()
      : typeof data.sourceUrl === "string" && data.sourceUrl.trim()
        ? data.sourceUrl.trim()
        : typeof data.url === "string" && data.url.trim()
          ? data.url.trim()
          : "";
  const topLevelAuthor =
    typeof data.author === "string" && data.author.trim()
      ? data.author.trim()
      : undefined;

  if (topLevelUrl && !isLocalFileSourceUrl(topLevelUrl)) {
    const normalized = createProviderSource(topLevelUrl);
    return {
      source: {
        ...normalized,
        author: topLevelAuthor || normalized.author,
        ...(topLevelName ? { name: topLevelName } : {}),
      },
      isRemoteBacked: true,
    };
  }

  const local = deriveLocalSource(fileName, topLevelAuthor);
  return {
    source: topLevelName ? { ...local, name: topLevelName } : local,
    isRemoteBacked: false,
  };
};

const validateModulesObject = (
  rawModules: unknown,
  providerValue: string,
  version: string,
  capabilities?: readonly ProviderCapability[],
): ProviderModulesMap => {
  if (
    !rawModules ||
    typeof rawModules !== "object" ||
    Array.isArray(rawModules)
  ) {
    throw new Error(`Provider "${providerValue}" has invalid modules format`);
  }

  const record = rawModules as Record<string, unknown>;
  const modules: ProviderModulesMap = {};

  for (const key of ALL_MODULE_FILES) {
    const value = record[key];
    if (value === undefined || value === null) {
      continue;
    }
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(
        `Provider "${providerValue}" has an empty or invalid "${key}" module`,
      );
    }
    if (value.length > MAX_MODULE_BYTES) {
      throw new Error(
        `Provider "${providerValue}" module "${key}" exceeds the 2 MB limit`,
      );
    }
    modules[key] = value;
  }

  const missing = requiredProviderModules(capabilities).filter((key) => !modules[key]);
  if (missing.length > 0) {
    throw new Error(
      `Provider "${providerValue}" is missing required modules: ${missing.join(", ")}`,
    );
  }

  validateProviderModuleSet(
    modules as Record<string, string>,
    providerValue,
    version,
  );
  return modules;
};

const normalizeProviderEntry = (
  raw: unknown,
  source: ProviderSource,
  fallbackModules?: unknown,
): { extension: ProviderExtension; modules?: ProviderModulesMap } => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid provider entry in JSON file");
  }

  const item = raw as Record<string, unknown>;
  const value = typeof item.value === "string" ? item.value.trim() : "";
  if (!value || !VALID_PROVIDER_VALUE.test(value)) {
    throw new Error(
      `Invalid provider value "${String(item.value ?? "")}". Use letters, numbers, "_", "-", or "." only.`,
    );
  }

  const displayName =
    typeof item.display_name === "string" && item.display_name.trim()
      ? item.display_name.trim()
      : value;
  const version =
    typeof item.version === "string" && item.version.trim()
      ? item.version.trim()
      : "1.0";
  const rawType = typeof item.type === "string" ? item.type.trim() : "global";
  const type = VALID_PROVIDER_TYPES.has(
    rawType as ProviderExtension["type"],
  )
    ? (rawType as ProviderExtension["type"])
    : "global";

  if (
    item.path !== undefined &&
    item.path !== null &&
    item.path !== "" &&
    !isValidProviderPath(item.path)
  ) {
    throw new Error(`Provider "${value}" has an invalid path`);
  }

  const rawModules =
    item.modules !== undefined ? item.modules : fallbackModules;
  const capabilities = parseProviderCapabilities(item.capabilities);
  const modules =
    rawModules !== undefined
      ? validateModulesObject(rawModules, value, version, capabilities)
      : undefined;

  const extension: ProviderExtension = {
    value,
    display_name: displayName,
    disabled: Boolean(item.disabled),
    adult: item.adult === true,
    capabilities,
    linkIdentity: parseLinkIdentity(item.linkIdentity),
    source: { author: source.author, url: source.url },
    version,
    icon: typeof item.icon === "string" ? item.icon : "",
    type,
    hasSettings: Boolean(item.hasSettings || modules?.settings),
    ...(typeof item.path === "string" && item.path ? { path: item.path } : {}),
    installed: false,
  };

  return { extension, modules };
};

export const parseProviderBundleJson = (
  rawText: string,
  fileName?: string,
): ParsedProviderBundle => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error("Selected file is not valid JSON.");
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error("Invalid provider JSON format.");
  }

  if (Array.isArray(parsed)) {
    const { items, name: manifestName } = extractManifestArrayItems(parsed);
    const baseSource = deriveLocalSource(fileName);
    const source = manifestName
      ? { ...baseSource, name: manifestName }
      : baseSource;
    const providers: ProviderExtension[] = [];
    const modulesByValue: Record<string, ProviderModulesMap> = {};
    const seenValues = new Set<string>();
    for (const entry of items) {
      const { extension, modules } = normalizeProviderEntry(entry, source);
      if (seenValues.has(extension.value)) {
        throw new Error(`Duplicate provider "${extension.value}" in JSON file.`);
      }
      seenValues.add(extension.value);
      providers.push(extension);
      if (modules) {
        modulesByValue[extension.value] = modules;
      }
    }
    const enabledWithModules = providers.filter(
      (p) => !p.disabled && modulesByValue[p.value],
    );
    if (enabledWithModules.length === 0) {
      throw new Error(
        "This JSON manifest has no source URL and no inline provider modules.",
      );
    }
    return { source, providers, modulesByValue, isRemoteBacked: false };
  }

  const obj = parsed as Record<string, unknown>;
  if (
    obj.app === "vega" &&
    typeof obj.version === "number" &&
    obj.providers &&
    !Array.isArray(obj.providers)
  ) {
    throw new Error(
      "This is a Vega backup file. Import it from Settings -> Backup.",
    );
  }

  const { source: resolvedSource, isRemoteBacked } = resolveBundleSource(
    obj,
    fileName,
  );
  let source = resolvedSource;
  const providers: ProviderExtension[] = [];
  const modulesByValue: Record<string, ProviderModulesMap> = {};
  const seenValues = new Set<string>();

  let metaName: string | undefined;
  let rawList: unknown[];
  if (Array.isArray(obj.providers)) {
    const extracted = extractManifestArrayItems(obj.providers);
    rawList = extracted.items;
    metaName = extracted.name;
  } else if (obj.provider && typeof obj.provider === "object") {
    rawList = [obj.provider];
  } else if (typeof obj.value === "string") {
    rawList = [obj];
  } else {
    rawList = [];
  }

  if (!source.name && metaName) {
    source = { ...source, name: metaName };
  }

  for (const entry of rawList) {
    const fallbackModules =
      rawList.length === 1 && obj.modules !== undefined
        ? obj.modules
        : undefined;
    const { extension, modules } = normalizeProviderEntry(
      entry,
      source,
      fallbackModules,
    );
    if (seenValues.has(extension.value)) {
      throw new Error(`Duplicate provider "${extension.value}" in JSON file.`);
    }
    seenValues.add(extension.value);
    providers.push(extension);
    if (modules) {
      modulesByValue[extension.value] = modules;
    }
  }

  if (!isRemoteBacked) {
    const enabledWithModules = providers.filter(
      (p) => !p.disabled && modulesByValue[p.value],
    );
    if (enabledWithModules.length === 0) {
      throw new Error(
        "JSON file must include either a remote source URL or at least one provider with inline modules.",
      );
    }
  } else if (
    providers.length === 0 &&
    !obj.source &&
    !obj.url &&
    !obj.sourceUrl &&
    !obj.manifestUrl
  ) {
    throw new Error("JSON file has no source URL or providers.");
  }

  return { source, providers, modulesByValue, isRemoteBacked };
};

const readAllBundles = (): Record<string, StoredAuthorBundle> =>
  mainStorage.getObject<Record<string, StoredAuthorBundle>>(
    BUNDLE_STORAGE_KEY,
  ) || {};

const writeAllBundles = (bundles: Record<string, StoredAuthorBundle>) =>
  mainStorage.setObject(BUNDLE_STORAGE_KEY, bundles);

export const saveLocalProviderBundle = (
  sourceAuthor: string,
  providers: ProviderExtension[],
  modulesByValue: Record<string, ProviderModulesMap>,
): void => {
  const bundles = readAllBundles();
  const versionByValue = new Map(providers.map((p) => [p.value, p.version]));
  const storedModules: StoredAuthorBundle["modulesByValue"] = {};
  for (const [value, modules] of Object.entries(modulesByValue)) {
    storedModules[value] = {
      version: versionByValue.get(value) || "1.0",
      modules,
    };
  }
  bundles[sourceAuthor] = { providers, modulesByValue: storedModules };
  writeAllBundles(bundles);
};

export const readLocalBundledManifest = (
  sourceAuthor: string,
): ProviderExtension[] => {
  const bundle = readAllBundles()[sourceAuthor];
  if (!bundle || !Array.isArray(bundle.providers)) {
    throw new Error(
      "Local provider file data is missing. Re-import the JSON file.",
    );
  }
  return bundle.providers;
};

export const readLocalBundledModules = (
  sourceAuthor: string,
  providerValue: string,
  expectedVersion?: string,
): ProviderModule | null => {
  const bundle = readAllBundles()[sourceAuthor];
  const entry = bundle?.modulesByValue?.[providerValue];
  if (!entry || !entry.modules || typeof entry.modules !== "object") {
    return null;
  }
  if (expectedVersion && entry.version !== expectedVersion) {
    return null;
  }
  try {
    const provider = bundle.providers.find(item => item.value === providerValue);
    validateModulesObject(entry.modules, providerValue, entry.version, provider?.capabilities);
  } catch {
    return null;
  }
  return {
    value: providerValue,
    sourceAuthor,
    version: entry.version,
    modules: {
      posts: entry.modules.posts,
      meta: entry.modules.meta,
      stream: entry.modules.stream,
      catalog: entry.modules.catalog,
      episodes: entry.modules.episodes,
      settings: entry.modules.settings,
    },
    cachedAt: Date.now(),
  };
};

export const deleteLocalProviderBundle = (sourceAuthor: string): void => {
  const bundles = readAllBundles();
  if (bundles[sourceAuthor]) {
    delete bundles[sourceAuthor];
    writeAllBundles(bundles);
  }
};

export const importLocalProviderBundle = (
  rawText: string,
  fileName?: string,
): LocalProviderImportResult => {
  const parsed = parseProviderBundleJson(rawText, fileName);
  const { source, providers, modulesByValue, isRemoteBacked } = parsed;

  const bundledValues = Object.keys(modulesByValue);
  if (providers.length > 0) {
    saveLocalProviderBundle(source.author, providers, modulesByValue);
  }

  extensionStorage.addProviderSources(
    source.author,
    source.url,
    source.manifestUrl,
    source.name,
  );
  extensionStorage.setDefaultProviderSource(source.author);

  if (providers.length > 0) {
    extensionStorage.setManifestCache(providers, source.author);
    extensionStorage.setAvailableProviders(source.author, providers);
  }

  const installed = extensionStorage.getInstalledProviders();
  for (const provider of providers) {
    const inlineModules = modulesByValue[provider.value];
    if (!inlineModules) continue;
    const alreadyInstalled = installed.some(
      (item) =>
        item.value === provider.value && item.source?.author === source.author,
    );
    if (alreadyInstalled) {
      extensionStorage.cacheProviderModules({
        value: provider.value,
        sourceAuthor: source.author,
        version: provider.version,
        modules: { ...inlineModules },
        cachedAt: Date.now(),
      });
      extensionStorage.installProvider(provider);
    }
  }

  let autoInstalledProvider: ProviderExtension | undefined;
  const enabledBundled = providers.filter(
    (p) => !p.disabled && modulesByValue[p.value],
  );
  if (enabledBundled.length === 1) {
    const single = enabledBundled[0];
    const inlineModules = modulesByValue[single.value];
    extensionStorage.cacheProviderModules({
      value: single.value,
      sourceAuthor: source.author,
      version: single.version,
      modules: { ...inlineModules },
      cachedAt: Date.now(),
    });
    extensionStorage.installProvider(single);
    autoInstalledProvider = single;
  }

  return {
    source,
    providers,
    bundledCount: bundledValues.length,
    autoInstalledProvider,
    isRemoteBacked,
  };
};

const pickWebJsonFile = (): Promise<{ name: string; text: string } | undefined> =>
  new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json,application/json";
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) {
        resolve(undefined);
        return;
      }
      if (file.size > MAX_BUNDLE_FILE_BYTES) {
        reject(new Error("Selected file exceeds the 25 MB limit."));
        return;
      }
      try {
        resolve({ name: file.name, text: await file.text() });
      } catch (err) {
        reject(err);
      }
    };
    input.click();
  });

export const pickAndImportLocalProviderFile = async (): Promise<
  LocalProviderImportResult | undefined
> => {
  if (!isTauriRuntime()) {
    const picked = await pickWebJsonFile();
    if (!picked) return undefined;
    return importLocalProviderBundle(picked.text, picked.name);
  }

  const { open } = await import("@tauri-apps/plugin-dialog");
  const { readTextFile, stat } = await import("@tauri-apps/plugin-fs");
  const selected = await open({
    multiple: false,
    filters: [{ name: "Provider JSON", extensions: ["json"] }],
  });
  if (!selected || typeof selected !== "string") {
    return undefined;
  }
  const info = await stat(selected).catch(() => null);
  if (info && typeof info.size === "number" && info.size > MAX_BUNDLE_FILE_BYTES) {
    throw new Error("Selected file exceeds the 25 MB limit.");
  }
  const text = await readTextFile(selected);
  const fileName = selected.split(/[\\/]/).pop();
  return importLocalProviderBundle(text, fileName);
};
