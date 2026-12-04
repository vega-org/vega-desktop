import useContentStore from "../zustand/contentStore";
import { extensionStorage, type ProviderExtension } from "../storage/extensionStorage";
import { settingsStorage } from "../storage/SettingsStorage";

function getInstalledProviders(): ProviderExtension[] {
  const inMemory = useContentStore.getState().installedProviders;
  if (Array.isArray(inMemory) && inMemory.length > 0) {
    return inMemory;
  }
  const stored = extensionStorage.getInstalledProviders();
  return Array.isArray(stored) ? stored : [];
}

/**
 * Returns the set of installed provider values marked as 18+ / NSFW.
 */
export function getAdultProviderValues(): Set<string> {
  const adultValues = new Set<string>();
  for (const provider of getInstalledProviders()) {
    if (provider?.adult === true && provider.value) {
      adultValues.add(provider.value);
    }
  }
  return adultValues;
}

/**
 * Returns true when the given provider is marked as an 18+ / NSFW extension.
 */
export function isAdultProvider(providerValue?: string | null): boolean {
  if (!providerValue) {
    return false;
  }
  return getAdultProviderValues().has(providerValue);
}

export function isAdultHiddenFromContinueWatching(): boolean {
  return settingsStorage.hideAdultFromContinueWatching();
}

export function shouldExcludeAdultHistory(providerValue?: string | null): boolean {
  return isAdultHiddenFromContinueWatching() && isAdultProvider(providerValue);
}
