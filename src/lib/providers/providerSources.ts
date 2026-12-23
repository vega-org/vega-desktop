import type { ProviderSource } from "../storage/extensionStorage";

const PROVIDER_CAPABILITIES = ["catalog", "stream", "search"] as const;
export type ProviderCapability = (typeof PROVIDER_CAPABILITIES)[number];
type CapabilityDeclaration = { capabilities?: readonly ProviderCapability[] };

export function parseProviderCapabilities(value: unknown): ProviderCapability[] | undefined {
  if (!Array.isArray(value)) return;
  const values = new Set(
    value.filter((entry): entry is string => typeof entry === "string")
      .map(entry => entry.trim().toLowerCase()),
  );
  const capabilities = PROVIDER_CAPABILITIES.filter(capability => values.has(capability));
  return capabilities.length ? capabilities : undefined;
}

export function hasProviderCapability(
  provider: CapabilityDeclaration | null | undefined,
  capability: ProviderCapability,
): boolean {
  const capabilities = provider?.capabilities;
  return !capabilities?.length || capabilities.includes(capability);
}

export function canBrowseProviderOnHome(provider: CapabilityDeclaration): boolean {
  return hasProviderCapability(provider, "catalog") && hasProviderCapability(provider, "stream");
}

export function isCatalogOnlyProvider(
  provider: CapabilityDeclaration | null | undefined,
): boolean {
  return hasProviderCapability(provider, "catalog") && !hasProviderCapability(provider, "stream");
}

export function requiredProviderModules(capabilities?: readonly ProviderCapability[]) {
  if (!capabilities?.length) return ["posts", "meta", "stream", "catalog"] as const;
  if (capabilities.includes("stream")) {
    return capabilities.includes("catalog")
      ? ["posts", "meta", "stream", "catalog"] as const
      : ["posts", "meta", "stream"] as const;
  }
  return capabilities.includes("catalog") ? ["catalog"] as const : ["posts"] as const;
}

export interface LinkIdentity {
  titleField: string;
  titlePrefix: string;
  episodeField?: string;
  episodePrefix?: string;
  seriesSeparator?: string;
}

export function parseLinkIdentity(value: unknown): LinkIdentity | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const raw = value as Record<string, unknown>;
  const validField = (field: unknown): field is string =>
    typeof field === "string" && /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(field);
  const validPrefix = (prefix: unknown): prefix is string =>
    typeof prefix === "string" && prefix.length > 0 && prefix.length <= 64;
  const { titleField, titlePrefix, episodeField, episodePrefix, seriesSeparator } = raw;
  if (!validField(titleField) || !validPrefix(titlePrefix)) return;
  if (!validField(episodeField) || !validPrefix(episodePrefix)) return { titleField, titlePrefix };
  return {
    titleField,
    titlePrefix,
    episodeField,
    episodePrefix,
    seriesSeparator: typeof seriesSeparator === "string" && seriesSeparator.length === 1
      ? seriesSeparator
      : undefined,
  };
}

/** Returns a trimmed non-empty source name, or undefined when absent. */
export const normalizeSourceName = (name: unknown): string | undefined => {
  if (typeof name !== "string") {
    return undefined;
  }
  const trimmed = name.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

/** Returns the display label for a provider source, falling back to author or URL. */
export const getProviderSourceDisplayName = (
  source?: Pick<ProviderSource, "name" | "author" | "url"> | null,
): string =>
  normalizeSourceName(source?.name) ||
  source?.author?.trim() ||
  source?.url?.trim() ||
  "";

/** Formats selected provider sources as a comma-separated label for display. */
export const formatSelectedProviderSourcesLabel = (
  selectedSources: readonly Pick<ProviderSource, "name" | "author" | "url">[],
  hasAnySources: boolean,
): string => {
  const names = selectedSources
    .map((source) => getProviderSourceDisplayName(source))
    .filter(Boolean);
  if (names.length > 0) {
    return names.join(", ");
  }
  return hasAnySources ? "Choose sources" : "Add a source to begin";
};

/** Returns true when a manifest array entry holds source metadata rather than a provider. */
export const isManifestSourceMetadataEntry = (
  entry: unknown,
): entry is Record<string, unknown> => {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return false;
  }
  const record = entry as Record<string, unknown>;
  const hasProviderValue =
    typeof record.value === "string" && record.value.trim().length > 0;
  return (
    !hasProviderValue &&
    typeof record.type === "string" &&
    record.type.trim().toLowerCase() === "source"
  );
};

/** Splits provider items from any source metadata entries in a manifest array. */
export const extractManifestArrayItems = (
  entries: unknown[],
): { items: unknown[]; name?: string } => {
  const items: unknown[] = [];
  let name: string | undefined;
  for (const entry of entries) {
    if (isManifestSourceMetadataEntry(entry)) {
      name ??= normalizeSourceName(entry.name);
      continue;
    }
    items.push(entry);
  }
  return {
    items,
    ...(name ? { name } : {}),
  };
};

/** Parses legacy array manifests and object manifests with an optional display name. */
export const parseManifestPayload = (
  data: unknown,
): { items: unknown[]; name?: string } => {
  if (Array.isArray(data)) {
    return extractManifestArrayItems(data);
  }
  if (
    data &&
    typeof data === "object" &&
    !Array.isArray(data) &&
    Array.isArray((data as Record<string, unknown>).providers)
  ) {
    const raw = data as Record<string, unknown>;
    const nestedSource =
      raw.source && typeof raw.source === "object" && !Array.isArray(raw.source)
        ? (raw.source as Record<string, unknown>)
        : undefined;
    const { items, name: metaName } = extractManifestArrayItems(
      raw.providers as unknown[],
    );
    const name =
      normalizeSourceName(raw.name) ??
      normalizeSourceName(nestedSource?.name) ??
      metaName;
    return {
      items,
      ...(name ? { name } : {}),
    };
  }
  throw new Error("Invalid manifest format");
};
