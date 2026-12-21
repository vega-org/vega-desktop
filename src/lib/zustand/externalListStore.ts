import { create } from "zustand";
import { client } from "../client";
import { clearImportedExternalListCache } from "../library/externalListCache";
import {
  importedTargetKey,
  type ExternalItemAttachment,
  type ExternalListRouteContext,
  type ImportedListConfig,
  type LibrarySourceSelection,
} from "../library/externalListTypes";
import { localContentId } from "../localContent/library";
import { providerTitleIdentity } from "../providers/linkIdentity";
import { mainStorage } from "../storage/StorageService";
import type { ProviderExtension } from "../storage/extensionStorage";
import {
  buildLocalTrackingScope,
  buildProviderTrackingScope,
  savedMatch,
  saveMatch,
} from "../tracking/manualTracking";
import { getTrackerConnection, supportsTrackerAccounts } from "../tracking/trackerAccounts";
import type { TrackerId } from "../tracking/trackerAuth";
import { validTrackerId, type TrackingMatch, type TrackingTitle } from "../tracking/types";

const ACTIVE_SOURCE_KEY = "library-active-source";
const IMPORTED_LISTS_KEY = "library-imported-lists";
const EXTERNAL_ATTACHMENTS_KEY = "library-external-attachments";
const DEFAULT_SOURCE: LibrarySourceSelection = { type: "local" };

function readActiveSource(): LibrarySourceSelection {
  const saved = mainStorage.getObject<LibrarySourceSelection>(ACTIVE_SOURCE_KEY);
  if (!saved || typeof saved !== "object") return DEFAULT_SOURCE;
  if (
    saved.type === "connected" &&
    (saved.service === "trakt" || saved.service === "myanimelist" || saved.service === "anilist")
  ) {
    return saved;
  }
  if (saved.type === "imported" && typeof saved.id === "string" && saved.id) {
    return saved;
  }
  return DEFAULT_SOURCE;
}

function readImportedLists(): ImportedListConfig[] {
  const list = mainStorage.getArray<ImportedListConfig>(IMPORTED_LISTS_KEY);
  return Array.isArray(list)
    ? list.filter((item) => Boolean(item?.id && item?.name && item?.target))
    : [];
}

function readAttachments(): Record<string, ExternalItemAttachment> {
  const saved = mainStorage.getObject<Record<string, ExternalItemAttachment>>(
    EXTERNAL_ATTACHMENTS_KEY,
  );
  return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
}

function createImportedListId(): string {
  return `imp_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

interface ExternalListStore {
  activeSource: LibrarySourceSelection;
  importedLists: ImportedListConfig[];
  attachments: Record<string, ExternalItemAttachment>;
  setActiveSource: (source: LibrarySourceSelection) => void;
  addImportedList: (draft: Omit<ImportedListConfig, "id" | "createdAt">) => ImportedListConfig;
  removeImportedList: (id: string) => void;
  attachItem: (
    itemKey: string,
    attachment: Omit<ExternalItemAttachment, "attachedAt">,
    aliasKeys?: readonly string[],
  ) => void;
  detachItem: (itemKey: string, aliasKeys?: readonly string[]) => void;
  reloadFromStorage: () => void;
}

const useExternalListStore = create<ExternalListStore>()((set, get) => ({
  activeSource: readActiveSource(),
  importedLists: readImportedLists(),
  attachments: readAttachments(),

  setActiveSource: (source) => {
    mainStorage.setObject(ACTIVE_SOURCE_KEY, source);
    set({ activeSource: source });
  },

  addImportedList: (draft) => {
    const targetKey = importedTargetKey(draft.service, draft.target);
    const current = get().importedLists;
    const existing = current.find(
      (item) => importedTargetKey(item.service, item.target) === targetKey,
    );
    if (existing) {
      const updated: ImportedListConfig = {
        ...existing,
        name: draft.name,
        subtitle: draft.subtitle,
        target: draft.target,
      };
      const next = current.map((item) => (item.id === existing.id ? updated : item));
      mainStorage.setArray(IMPORTED_LISTS_KEY, next);
      set({ importedLists: next });
      return updated;
    }

    const created: ImportedListConfig = {
      ...draft,
      id: createImportedListId(),
      createdAt: Date.now(),
    };
    const next = [...current, created];
    mainStorage.setArray(IMPORTED_LISTS_KEY, next);
    set({ importedLists: next });
    return created;
  },

  removeImportedList: (id) => {
    const next = get().importedLists.filter((item) => item.id !== id);
    mainStorage.setArray(IMPORTED_LISTS_KEY, next);
    clearImportedExternalListCache(id);
    client.removeQueries({ queryKey: ["external-list", `imported:${id}`] });
    client.removeQueries({ queryKey: ["external-list-tab", `imported:${id}`] });
    const active = get().activeSource;
    if (active.type === "imported" && active.id === id) {
      mainStorage.setObject(ACTIVE_SOURCE_KEY, DEFAULT_SOURCE);
      set({ importedLists: next, activeSource: DEFAULT_SOURCE });
    } else {
      set({ importedLists: next });
    }
  },

  attachItem: (itemKey, attachment, aliasKeys = []) => {
    const record: ExternalItemAttachment = {
      ...attachment,
      attachedAt: Date.now(),
    };
    const next = { ...get().attachments };
    for (const key of new Set([itemKey, ...aliasKeys])) {
      if (key) next[key] = record;
    }
    mainStorage.setObject(EXTERNAL_ATTACHMENTS_KEY, next);
    set({ attachments: next });
  },

  detachItem: (itemKey, aliasKeys = []) => {
    const current = get().attachments;
    const keys = new Set([itemKey, ...aliasKeys]);
    let changed = false;
    const next = { ...current };
    for (const key of keys) {
      if (key && next[key]) {
        delete next[key];
        changed = true;
      }
    }
    if (!changed) return;
    mainStorage.setObject(EXTERNAL_ATTACHMENTS_KEY, next);
    set({ attachments: next });
  },

  reloadFromStorage: () => {
    set({
      activeSource: readActiveSource(),
      importedLists: readImportedLists(),
      attachments: readAttachments(),
    });
  },
}));

function matchUrlForService(service: TrackerId, item: ExternalListRouteContext, id: string): string {
  if (item.service === service && item.url) return item.url;
  if (service === "anilist") return `https://anilist.co/anime/${id}`;
  if (service === "myanimelist") return `https://myanimelist.net/anime/${id}`;
  return `https://trakt.tv/search/trakt/${id}?id_type=${item.kind === "movie" ? "movie" : "show"}`;
}

/**
 * Store external IDs as manual tracking matches for a linked provider or local
 * title when a tracker is connected and has no saved match (or explicit unlink).
 */
export async function linkExternalItemToTracker(
  item: ExternalListRouteContext,
  attachment: { provider: string; link: string },
  installedProviders: readonly ProviderExtension[],
): Promise<void> {
  if (!supportsTrackerAccounts()) return;
  const candidates = new Map<TrackerId, string>();
  if (item.service === "trakt" || item.service === "anilist" || item.service === "myanimelist") {
    const id = validTrackerId(item.remoteId);
    if (id) candidates.set(item.service, id);
  }
  const anilistId = validTrackerId(item.anilistId);
  if (anilistId && !candidates.has("anilist")) candidates.set("anilist", anilistId);
  const malId = validTrackerId(item.malId);
  if (malId && !candidates.has("myanimelist")) candidates.set("myanimelist", malId);
  if (candidates.size === 0) return;

  const localId = attachment.provider === "local" ? localContentId(attachment.link) : undefined;
  const matchedProvider = localId
    ? undefined
    : installedProviders.find((provider) => provider.value === attachment.provider);
  const scope = localId
    ? buildLocalTrackingScope(localId)
    : buildProviderTrackingScope(
        matchedProvider?.source?.author,
        attachment.provider,
        providerTitleIdentity(attachment.link, matchedProvider?.linkIdentity),
      );

  const trackingTitle: TrackingTitle = {
    scope,
    title: item.title,
    kind: item.kind,
    isAnime:
      item.service === "anilist" ||
      item.service === "myanimelist" ||
      Boolean(item.anilistId || item.malId),
    imdbId: item.imdbId,
    tmdbId: item.tmdbId,
  };

  for (const [service, id] of candidates) {
    const connection = await getTrackerConnection(service).catch(() => undefined);
    if (!connection) continue;
    if (savedMatch(connection, trackingTitle) !== undefined) continue;
    const match: TrackingMatch = {
      id,
      kind: item.kind,
      title: item.title,
      year: item.year,
      url: matchUrlForService(service, item, id),
    };
    saveMatch(connection, trackingTitle, match);
  }
}

export default useExternalListStore;
