import { create } from 'zustand';
import { mainStorage } from '../storage/StorageService';
import {
  SYNC_CATEGORIES,
  VISIBLE_SYNC_CATEGORIES,
  type HandoffCheckpoint,
  type PendingProviderRef,
  type PendingSourceRef,
  type ProfileSummary,
  type SyncCategory,
  type SyncConflict,
  type SyncDiagnosticEntry,
  type SyncOperation,
} from './types';

export interface CategorySyncState {
  wireVersion?: number;
  enabled: boolean;
  generation: number;
  cursor: number;
  lastSyncAt: number | null;
  recordCount: number;
  revisions: Record<string, number>;
  lastKnownIds: string[];
}

export interface QueuedSyncOp extends SyncOperation {
  enqueuedAt: number;
  attempts: number;
}

export interface PendingProviderInventory {
  sources: PendingSourceRef[];
  providers: PendingProviderRef[];
}

interface PersistedSyncState {
  onboardingComplete: boolean;
  syncAllEnabled: boolean;
  cachedProfile: ProfileSummary | null;
  cachedVerifiedEmail: string | null;
  cachedTwoFactorEnabled: boolean;
  categories: Record<SyncCategory, CategorySyncState>;
  outbox: QueuedSyncOp[];
  conflicts: SyncConflict[];
  diagnostics: SyncDiagnosticEntry[];
  pendingProviderInventory: PendingProviderInventory;
  lastFullSyncAt: number | null;
}

export interface AccountSyncState extends PersistedSyncState {
  profileScope: string;
  syncing: boolean;
  liveConnected: boolean;
  lastError: string | null;
  storageFull: boolean;
  handoffCheckpoints: Record<string, HandoffCheckpoint>;
  switchProfileScope: (scope: string) => void;
  setCachedProfile: (
    profile: ProfileSummary | null,
    extras?: { verifiedEmail?: string | null; twoFactorEnabled?: boolean },
  ) => void;
  setOnboardingComplete: (complete: boolean) => void;
  setCategoryEnabled: (category: SyncCategory, enabled: boolean) => void;
  setAllVisibleCategoriesEnabled: (enabled: boolean) => void;
  updateCategoryMeta: (
    category: SyncCategory,
    patch: Partial<CategorySyncState>,
  ) => void;
  setRecordRevision: (category: SyncCategory, key: string, revision: number) => void;
  enqueueOp: (op: Omit<QueuedSyncOp, 'enqueuedAt' | 'attempts'>) => void;
  removeOutboxOps: (opIds: string[]) => void;
  clearCategoryOutbox: (category: SyncCategory) => void;
  replacePendingProviderInventory: (inventory: PendingProviderInventory) => void;
  addConflict: (conflict: SyncConflict) => void;
  resolveConflict: (id: string) => void;
  addDiagnostic: (entry: Omit<SyncDiagnosticEntry, 'id' | 'atMs'>) => void;
  clearDiagnostics: () => void;
  setHandoffCheckpoint: (checkpoint: HandoffCheckpoint) => void;
  setSyncStatus: (patch: {
    syncing?: boolean;
    liveConnected?: boolean;
    lastError?: string | null;
    storageFull?: boolean;
    lastFullSyncAt?: number | null;
  }) => void;
  resetScopeState: () => void;
}

function makeDefaultCategoryState(): CategorySyncState {
  return {
    wireVersion: 2,
    enabled: false,
    generation: 1,
    cursor: 0,
    lastSyncAt: null,
    recordCount: 0,
    revisions: {},
    lastKnownIds: [],
  };
}

function makeDefaultCategories(): Record<SyncCategory, CategorySyncState> {
  const result = {} as Record<SyncCategory, CategorySyncState>;
  for (const cat of SYNC_CATEGORIES) {
    result[cat] = makeDefaultCategoryState();
  }
  return result;
}

function makeDefaultPersisted(): PersistedSyncState {
  return {
    onboardingComplete: false,
    syncAllEnabled: false,
    cachedProfile: null,
    cachedVerifiedEmail: null,
    cachedTwoFactorEnabled: false,
    categories: makeDefaultCategories(),
    outbox: [],
    conflicts: [],
    diagnostics: [],
    pendingProviderInventory: { sources: [], providers: [] },
    lastFullSyncAt: null,
  };
}

function storageKeyForScope(scope: string): string {
  return `vega_account_sync_state_v1:${scope || 'guest'}`;
}

function readPersistedState(scope: string): PersistedSyncState {
  const defaults = makeDefaultPersisted();
  const raw = mainStorage.getObject<Partial<PersistedSyncState>>(storageKeyForScope(scope));
  if (!raw || typeof raw !== 'object') {
    return defaults;
  }
  const mergedCategories = makeDefaultCategories();
  if (raw.categories && typeof raw.categories === 'object') {
    for (const cat of SYNC_CATEGORIES) {
      const existing = raw.categories[cat];
      if (existing && typeof existing === 'object') {
        mergedCategories[cat] = {
          ...makeDefaultCategoryState(),
          ...existing,
          wireVersion: existing.wireVersion ?? 1,
          revisions:
            existing.revisions && typeof existing.revisions === 'object'
              ? existing.revisions
              : {},
          lastKnownIds: Array.isArray(existing.lastKnownIds) ? existing.lastKnownIds : [],
        };
      }
    }
  }
  return {
    onboardingComplete: Boolean(raw.onboardingComplete),
    syncAllEnabled: Boolean(raw.syncAllEnabled),
    cachedProfile: raw.cachedProfile ?? null,
    cachedVerifiedEmail:
      typeof raw.cachedVerifiedEmail === 'string' ? raw.cachedVerifiedEmail : null,
    cachedTwoFactorEnabled: Boolean(raw.cachedTwoFactorEnabled),
    categories: mergedCategories,
    outbox: Array.isArray(raw.outbox) ? raw.outbox : [],
    conflicts: Array.isArray(raw.conflicts) ? raw.conflicts : [],
    diagnostics: Array.isArray(raw.diagnostics) ? raw.diagnostics.slice(-80) : [],
    pendingProviderInventory:
      raw.pendingProviderInventory && typeof raw.pendingProviderInventory === 'object'
        ? {
            sources: Array.isArray(raw.pendingProviderInventory.sources)
              ? raw.pendingProviderInventory.sources
              : [],
            providers: Array.isArray(raw.pendingProviderInventory.providers)
              ? raw.pendingProviderInventory.providers
              : [],
          }
        : { sources: [], providers: [] },
    lastFullSyncAt: typeof raw.lastFullSyncAt === 'number' ? raw.lastFullSyncAt : null,
  };
}

function persistState(scope: string, state: PersistedSyncState): void {
  mainStorage.setObject(storageKeyForScope(scope), {
    onboardingComplete: state.onboardingComplete,
    syncAllEnabled: state.syncAllEnabled,
    cachedProfile: state.cachedProfile,
    cachedVerifiedEmail: state.cachedVerifiedEmail,
    cachedTwoFactorEnabled: state.cachedTwoFactorEnabled,
    categories: state.categories,
    outbox: state.outbox,
    conflicts: state.conflicts,
    diagnostics: state.diagnostics.slice(-80),
    pendingProviderInventory: state.pendingProviderInventory,
    lastFullSyncAt: state.lastFullSyncAt,
  });
}

function computeSyncAllEnabled(categories: Record<SyncCategory, CategorySyncState>): boolean {
  return VISIBLE_SYNC_CATEGORIES.every((cat) => categories[cat]?.enabled);
}

export function cacheProfileForScope(
  scope: string,
  data: {
    profile?: ProfileSummary | null;
    verifiedEmail?: string | null;
    twoFactorEnabled?: boolean;
  },
): void {
  const existing = readPersistedState(scope);
  const next: PersistedSyncState = {
    ...existing,
    cachedProfile: data.profile !== undefined ? data.profile : existing.cachedProfile,
    cachedVerifiedEmail:
      data.verifiedEmail !== undefined ? data.verifiedEmail : existing.cachedVerifiedEmail,
    cachedTwoFactorEnabled:
      data.twoFactorEnabled !== undefined
        ? data.twoFactorEnabled
        : existing.cachedTwoFactorEnabled,
  };
  persistState(scope, next);

  const current = useAccountSyncStore.getState();
  if (current.profileScope === scope) {
    useAccountSyncStore.setState({
      cachedProfile: next.cachedProfile,
      cachedVerifiedEmail: next.cachedVerifiedEmail,
      cachedTwoFactorEnabled: next.cachedTwoFactorEnabled,
    });
  }
}

const initialPersisted = readPersistedState('guest');

export const useAccountSyncStore = create<AccountSyncState>((set, get) => ({
  profileScope: 'guest',
  ...initialPersisted,
  syncing: false,
  liveConnected: false,
  lastError: null,
  storageFull: false,
  handoffCheckpoints: {},

  switchProfileScope: (scope) => {
    const normalized = scope || 'guest';
    const loaded = readPersistedState(normalized);
    set({
      profileScope: normalized,
      ...loaded,
      syncing: false,
      liveConnected: false,
      lastError: null,
      storageFull: false,
      handoffCheckpoints: {},
    });
  },

  setCachedProfile: (profile, extras) => {
    const state = get();
    const next: PersistedSyncState = {
      onboardingComplete: state.onboardingComplete,
      syncAllEnabled: state.syncAllEnabled,
      cachedProfile: profile,
      cachedVerifiedEmail:
        extras?.verifiedEmail !== undefined
          ? extras.verifiedEmail
          : state.cachedVerifiedEmail,
      cachedTwoFactorEnabled:
        extras?.twoFactorEnabled !== undefined
          ? extras.twoFactorEnabled
          : state.cachedTwoFactorEnabled,
      categories: state.categories,
      outbox: state.outbox,
      conflicts: state.conflicts,
      diagnostics: state.diagnostics,
      pendingProviderInventory: state.pendingProviderInventory,
      lastFullSyncAt: state.lastFullSyncAt,
    };
    persistState(state.profileScope, next);
    set({
      cachedProfile: next.cachedProfile,
      cachedVerifiedEmail: next.cachedVerifiedEmail,
      cachedTwoFactorEnabled: next.cachedTwoFactorEnabled,
    });
  },

  setOnboardingComplete: (complete) => {
    const state = get();
    const next = { ...state, onboardingComplete: complete };
    persistState(state.profileScope, next);
    set({ onboardingComplete: complete });
  },

  setCategoryEnabled: (category, enabled) => {
    const state = get();
    const categories = {
      ...state.categories,
      [category]: {
        ...state.categories[category],
        enabled,
      },
    };
    const syncAllEnabled = computeSyncAllEnabled(categories);
    const next = { ...state, categories, syncAllEnabled };
    persistState(state.profileScope, next);
    set({ categories, syncAllEnabled });
  },

  setAllVisibleCategoriesEnabled: (enabled) => {
    const state = get();
    const categories = { ...state.categories };
    for (const cat of VISIBLE_SYNC_CATEGORIES) {
      categories[cat] = { ...categories[cat], enabled };
    }
    const next = { ...state, categories, syncAllEnabled: enabled };
    persistState(state.profileScope, next);
    set({ categories, syncAllEnabled: enabled });
  },

  updateCategoryMeta: (category, patch) => {
    const state = get();
    const categories = {
      ...state.categories,
      [category]: {
        ...state.categories[category],
        ...patch,
      },
    };
    const syncAllEnabled = computeSyncAllEnabled(categories);
    const next = { ...state, categories, syncAllEnabled };
    persistState(state.profileScope, next);
    set({ categories, syncAllEnabled });
  },

  setRecordRevision: (category, key, revision) => {
    const state = get();
    const cat = state.categories[category];
    const categories = {
      ...state.categories,
      [category]: {
        ...cat,
        revisions: { ...cat.revisions, [key]: revision },
      },
    };
    const next = { ...state, categories };
    persistState(state.profileScope, next);
    set({ categories });
  },

  enqueueOp: (op) => {
    const state = get();
    const filtered = state.outbox.filter(
      (item) =>
        !(
          item.category === op.category &&
          item.kind === op.kind &&
          item.recordId === op.recordId
        ),
    );
    const outbox: QueuedSyncOp[] = [
      ...filtered,
      { ...op, enqueuedAt: Date.now(), attempts: 0 },
    ];
    const next = { ...state, outbox };
    persistState(state.profileScope, next);
    set({ outbox });
  },

  removeOutboxOps: (opIds) => {
    if (opIds.length === 0) return;
    const removeSet = new Set(opIds);
    const state = get();
    const outbox = state.outbox.filter((item) => !removeSet.has(item.opId));
    const next = { ...state, outbox };
    persistState(state.profileScope, next);
    set({ outbox });
  },

  clearCategoryOutbox: (category) => {
    const state = get();
    const outbox = state.outbox.filter((item) => item.category !== category);
    const next = { ...state, outbox };
    persistState(state.profileScope, next);
    set({ outbox });
  },

  replacePendingProviderInventory: (inventory) => {
    const state = get();
    const next = { ...state, pendingProviderInventory: inventory };
    persistState(state.profileScope, next);
    set({ pendingProviderInventory: inventory });
  },

  addConflict: (conflict) => {
    const state = get();
    const filtered = state.conflicts.filter((c) => c.id !== conflict.id);
    const conflicts = [...filtered, conflict].slice(-50);
    const next = { ...state, conflicts };
    persistState(state.profileScope, next);
    set({ conflicts });
  },

  resolveConflict: (id) => {
    const state = get();
    const conflicts = state.conflicts.filter((c) => c.id !== id);
    const next = { ...state, conflicts };
    persistState(state.profileScope, next);
    set({ conflicts });
  },

  addDiagnostic: (entry) => {
    const state = get();
    const item: SyncDiagnosticEntry = {
      ...entry,
      id: `diag_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      atMs: Date.now(),
    };
    const diagnostics = [...state.diagnostics, item].slice(-80);
    const next = { ...state, diagnostics };
    persistState(state.profileScope, next);
    set({ diagnostics });
  },

  clearDiagnostics: () => {
    const state = get();
    const next = { ...state, diagnostics: [] };
    persistState(state.profileScope, next);
    set({ diagnostics: [] });
  },

  setHandoffCheckpoint: (checkpoint) => {
    set((state) => ({
      handoffCheckpoints: {
        ...state.handoffCheckpoints,
        [checkpoint.titleId]: checkpoint,
      },
    }));
  },

  setSyncStatus: (patch) => {
    const state = get();
    const lastFullSyncAt =
      patch.lastFullSyncAt !== undefined ? patch.lastFullSyncAt : state.lastFullSyncAt;
    if (patch.lastFullSyncAt !== undefined) {
      persistState(state.profileScope, { ...state, lastFullSyncAt });
    }
    set({
      syncing: patch.syncing !== undefined ? patch.syncing : state.syncing,
      liveConnected:
        patch.liveConnected !== undefined ? patch.liveConnected : state.liveConnected,
      lastError: patch.lastError !== undefined ? patch.lastError : state.lastError,
      storageFull: patch.storageFull !== undefined ? patch.storageFull : state.storageFull,
      lastFullSyncAt,
    });
  },

  resetScopeState: () => {
    const state = get();
    const fresh = makeDefaultPersisted();
    persistState(state.profileScope, fresh);
    set({
      ...fresh,
      syncing: false,
      liveConnected: false,
      lastError: null,
      storageFull: false,
      handoffCheckpoints: {},
    });
  },
}));
