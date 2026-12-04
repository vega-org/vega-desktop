import {mainStorage} from './storage/StorageService';
import {
  DEFAULT_COLLECTION,
  DEFAULT_COLLECTION_ID,
  watchListStorage,
  WatchListKeys,
  type LibraryCollection,
  type WatchListItem,
} from './storage/WatchListStorage';
import useWatchListStore from './zustand/watchListStore';

export interface LibraryBackup {
  items: WatchListItem[];
  collections: LibraryCollection[];
}

export type LibraryRestoreMode = 'merge' | 'replace';

export const createLibraryBackup = (): LibraryBackup => ({
  items: watchListStorage.getWatchList(),
  collections: watchListStorage.getCollections(),
});

export const getExistingLibraryItemCount = (): number =>
  watchListStorage.getWatchList().length;

export const hasExistingLibraryData = (): boolean => {
  if (watchListStorage.getWatchList().length > 0) {
    return true;
  }
  const collections = (
    mainStorage.getArray<LibraryCollection>(WatchListKeys.COLLECTIONS) || []
  ).filter(c => Boolean(c?.id && c.name));
  if (collections.length > 1) {
    return true;
  }
  if (collections.length === 1) {
    const [only] = collections;
    return (
      only.id !== DEFAULT_COLLECTION_ID ||
      only.name !== DEFAULT_COLLECTION.name ||
      only.icon !== DEFAULT_COLLECTION.icon ||
      only.createdAt !== 0 ||
      only.updatedAt !== 0 ||
      Boolean(only.color)
    );
  }
  return false;
};

export const validateLibraryBackup = (value: unknown): void => {
  if (value === undefined) return;
  const library = value as LibraryBackup;
  const strings = (input: unknown) => Array.isArray(input) && input.every(id => typeof id === 'string');
  const timestamp = (input: unknown) => typeof input === 'number' && Number.isFinite(input);
  if (!library || !Array.isArray(library.items) || !Array.isArray(library.collections) ||
    !library.items.every(item => item && typeof item.title === 'string' && typeof item.link === 'string' &&
      typeof item.provider === 'string' && typeof item.poster === 'string' &&
      (item.collections === undefined || strings(item.collections)) &&
      (item.updatedAt === undefined || timestamp(item.updatedAt))) ||
    !library.collections.every(collection => collection && typeof collection.id === 'string' &&
      typeof collection.name === 'string' && typeof collection.icon === 'string' &&
      (collection.color === undefined || typeof collection.color === 'string') &&
      timestamp(collection.createdAt) && timestamp(collection.updatedAt))) {
    throw new Error('This backup contains an invalid library');
  }
};

const mergeCollections = (
  existing: LibraryCollection[],
  imported: LibraryCollection[],
): LibraryCollection[] => {
  const byId = new Map<string, LibraryCollection>();
  for (const collection of existing) {
    if (collection?.id && collection.name) {
      byId.set(collection.id, collection);
    }
  }
  for (const collection of imported) {
    const current = byId.get(collection.id);
    if (!current) {
      byId.set(collection.id, collection);
      continue;
    }
    const newer = collection.updatedAt > current.updatedAt ? collection : current;
    byId.set(collection.id, {
      ...newer,
      createdAt: Math.min(current.createdAt, collection.createdAt),
      updatedAt: Math.max(current.updatedAt, collection.updatedAt),
    });
  }
  return Array.from(byId.values()).sort((a, b) => a.createdAt - b.createdAt);
};

const mergeItems = (
  existing: WatchListItem[],
  imported: WatchListItem[],
): WatchListItem[] => {
  const byLink = new Map<string, WatchListItem>();
  for (const item of existing) {
    if (item?.link) {
      byLink.set(item.link, item);
    }
  }
  for (const item of imported) {
    const current = byLink.get(item.link);
    if (!current) {
      byLink.set(item.link, item);
      continue;
    }
    const currentTime = current.updatedAt ?? 0;
    const importedTime = item.updatedAt ?? 0;
    const newer = importedTime > currentTime ? item : current;
    const mergedUpdatedAt = Math.max(currentTime, importedTime);
    const collections = Array.from(
      new Set([...(current.collections || []), ...(item.collections || [])]),
    );
    byLink.set(item.link, {
      ...newer,
      ...(collections.length > 0 ? {collections} : {}),
      ...(mergedUpdatedAt > 0 ? {updatedAt: mergedUpdatedAt} : {}),
    });
  }
  return Array.from(byLink.values());
};

export const restoreLibraryBackup = (
  library?: LibraryBackup,
  mode: LibraryRestoreMode = 'replace',
): void => {
  if (library === undefined) return;
  validateLibraryBackup(library);
  const nextCollections =
    mode === 'merge'
      ? mergeCollections(watchListStorage.getCollections(), library.collections)
      : library.collections;
  const nextItems =
    mode === 'merge'
      ? mergeItems(watchListStorage.getWatchList(), library.items)
      : library.items;
  mainStorage.setArray(WatchListKeys.WATCH_LIST, nextItems);
  mainStorage.setArray(WatchListKeys.COLLECTIONS, nextCollections);
  // Preserve an intentionally deleted default category, including an empty library.
  mainStorage.setBool(WatchListKeys.DEFAULT_COLLECTION_ADDED, true);
  useWatchListStore.setState({watchList: nextItems, collections: nextCollections});
};
