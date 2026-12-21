import { mainStorage } from "../storage/StorageService";
import useExternalListStore from "../zustand/externalListStore";
import {
  importedTargetKey,
  type ExternalItemAttachment,
  type ExternalListService,
  type ImportedListConfig,
  type ImportedListTarget,
} from "./externalListTypes";

const IMPORTED_LISTS_KEY = "library-imported-lists";
const EXTERNAL_ATTACHMENTS_KEY = "library-external-attachments";

const VALID_SERVICES = new Set<ExternalListService>([
  "trakt",
  "myanimelist",
  "anilist",
]);

export interface ExternalListsBackup {
  importedLists: ImportedListConfig[];
  attachments?: Record<string, ExternalItemAttachment>;
}

const isLocalAttachment = (item: ExternalItemAttachment): boolean =>
  item.provider === "local" || item.link.startsWith("local:");

function isValidTarget(target: unknown): target is ImportedListTarget {
  if (!target || typeof target !== "object" || Array.isArray(target)) return false;
  const t = target as ImportedListTarget;
  switch (t.type) {
    case "anilist-user":
      return (
        typeof t.username === "string" &&
        t.username.length > 0 &&
        (t.listFilter === undefined || typeof t.listFilter === "string")
      );
    case "mal-user":
    case "trakt-user":
      return typeof t.username === "string" && t.username.length > 0;
    case "trakt-user-list":
      return (
        typeof t.username === "string" &&
        t.username.length > 0 &&
        typeof t.listSlug === "string" &&
        t.listSlug.length > 0
      );
    case "trakt-list-id":
      return typeof t.listId === "string" && t.listId.length > 0;
    default:
      return false;
  }
}

function isValidImportedList(value: unknown): value is ImportedListConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as ImportedListConfig;
  return (
    typeof item.id === "string" &&
    item.id.length > 0 &&
    typeof item.service === "string" &&
    VALID_SERVICES.has(item.service) &&
    typeof item.name === "string" &&
    item.name.trim().length > 0 &&
    (item.subtitle === undefined || typeof item.subtitle === "string") &&
    isValidTarget(item.target) &&
    item.target.type.startsWith(item.service === "myanimelist" ? "mal-" : item.service + "-") &&
    typeof item.createdAt === "number" &&
    Number.isFinite(item.createdAt)
  );
}

function isValidAttachment(value: unknown): value is ExternalItemAttachment {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as ExternalItemAttachment;
  return (
    typeof item.provider === "string" &&
    item.provider.length > 0 &&
    typeof item.link === "string" &&
    item.link.length > 0 &&
    typeof item.title === "string" &&
    (item.poster === undefined || typeof item.poster === "string") &&
    typeof item.attachedAt === "number" &&
    Number.isFinite(item.attachedAt)
  );
}

function readImportedLists(): ImportedListConfig[] {
  const list = mainStorage.getArray<ImportedListConfig>(IMPORTED_LISTS_KEY);
  return Array.isArray(list) ? list.filter(isValidImportedList) : [];
}

function readAttachments(): Record<string, ExternalItemAttachment> {
  const saved = mainStorage.getObject<Record<string, ExternalItemAttachment>>(
    EXTERNAL_ATTACHMENTS_KEY,
  );
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
  return Object.fromEntries(
    Object.entries(saved).filter(([, item]) => isValidAttachment(item)),
  );
}

export function getExistingExternalListsCount(): number {
  return readImportedLists().length;
}

export function hasExistingExternalListsData(): boolean {
  if (readImportedLists().length > 0) return true;
  return Object.values(readAttachments()).some(item => !isLocalAttachment(item));
}

export function createExternalListsBackup(): ExternalListsBackup {
  const importedLists = readImportedLists();
  const attachments: Record<string, ExternalItemAttachment> = {};
  for (const [key, item] of Object.entries(readAttachments())) {
    if (isLocalAttachment(item)) continue;
    attachments[key] = { ...item };
  }
  return {
    importedLists: importedLists.map(item => ({ ...item, target: { ...item.target } })),
    attachments,
  };
}

export function validateExternalListsBackup(value: unknown): void {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("This backup contains invalid external lists");
  }
  const backup = value as ExternalListsBackup;
  if (
    !Array.isArray(backup.importedLists) ||
    !backup.importedLists.every(isValidImportedList) ||
    new Set(backup.importedLists.map(item => item.id)).size !== backup.importedLists.length
  ) {
    throw new Error("This backup contains invalid external lists");
  }
  if (backup.attachments !== undefined) {
    if (
      !backup.attachments ||
      typeof backup.attachments !== "object" ||
      Array.isArray(backup.attachments) ||
      !Object.entries(backup.attachments).every(
        ([key, item]) => typeof key === "string" && key.length > 0 && isValidAttachment(item),
      )
    ) {
      throw new Error("This backup contains invalid external list links");
    }
  }
}

export function restoreExternalListsBackup(
  backup?: ExternalListsBackup,
  mode: "merge" | "replace" = "replace",
): Map<string, string> {
  const remapped = new Map<string, string>();
  if (backup === undefined) return remapped;
  validateExternalListsBackup(backup);

  const localAttachments = readAttachments();
  if (mode === "replace") {
    mainStorage.setArray(
      IMPORTED_LISTS_KEY,
      backup.importedLists.map(item => ({ ...item, target: { ...item.target } })),
    );
    if (backup.attachments !== undefined) {
      const nextAttachments: Record<string, ExternalItemAttachment> = {};
      // Preserve device-local file links; replace only remote/provider links.
      for (const [key, item] of Object.entries(localAttachments)) {
        if (isLocalAttachment(item)) nextAttachments[key] = item;
      }
      for (const [key, item] of Object.entries(backup.attachments)) {
        if (!isLocalAttachment(item) && !nextAttachments[key]) nextAttachments[key] = { ...item };
      }
      mainStorage.setObject(EXTERNAL_ATTACHMENTS_KEY, nextAttachments);
    }
    useExternalListStore.getState().reloadFromStorage();
    return remapped;
  }

  const existingLists = readImportedLists();
  const seenTargets = new Map(
    existingLists.map(item => [importedTargetKey(item.service, item.target), item.id]),
  );
  const seenIds = new Set(existingLists.map(item => item.id));
  const mergedLists = [...existingLists];
  for (const item of backup.importedLists) {
    const targetKey = importedTargetKey(item.service, item.target);
    const existingId = seenTargets.get(targetKey);
    if (existingId) {
      remapped.set(item.id, existingId);
      continue;
    }
    let id = item.id;
    let suffix = 1;
    while (seenIds.has(id)) id = item.id + "-" + suffix++;
    seenTargets.set(targetKey, id);
    seenIds.add(id);
    remapped.set(item.id, id);
    mergedLists.push({ ...item, id, target: { ...item.target } });
  }
  mainStorage.setArray(IMPORTED_LISTS_KEY, mergedLists);

  if (backup.attachments !== undefined) {
    const nextAttachments = { ...localAttachments };
    for (const [key, incoming] of Object.entries(backup.attachments)) {
      if (isLocalAttachment(incoming)) continue;
      const current = nextAttachments[key];
      if (!current || (!isLocalAttachment(current) && incoming.attachedAt > current.attachedAt)) {
        nextAttachments[key] = { ...incoming };
      }
    }
    mainStorage.setObject(EXTERNAL_ATTACHMENTS_KEY, nextAttachments);
  }

  useExternalListStore.getState().reloadFromStorage();
  return remapped;
}
