import { extensionManager } from '../services/ExtensionManager';
import { extensionStorage } from '../storage/extensionStorage';
import {
  AccountApiError,
  acknowledgeSync,
  clearSyncCategory,
  fetchMe,
  fetchSyncSnapshot,
  fetchSyncSummary,
  logoutCurrentSession,
  pullSyncCategory,
  pushSyncOperations,
  requestLiveTicket,
  setSessionRevokedHandler,
  updateCategoryPreference,
  updateSyncSelection,
} from './apiClient';
import {
  applyRemoteCategoryRecords,
  exportLocalCategoryRecords,
} from './categoryAdapters';
import { accountBackendEnabled } from './config';
import {
  buildMediaBundleForOps,
  ingestRemoteMediaBundle,
  setMediaRegistryScope,
} from './mediaRegistry';
import {
  getAccountSession,
  getActiveAccountKey,
  removeAccountSession,
  setActiveAccountKey,
  updateAccountTokens,
} from './secureStore';
import {
  cacheProfileForScope,
  useAccountSyncStore,
} from './syncStateStore';
import {
  SYNC_SCHEMA_VERSION,
  VISIBLE_SYNC_CATEGORIES,
  type PendingProviderRef,
  type PendingSourceRef,
  type SyncCategory,
  type SyncOperation,
  type SyncRecord,
} from './types';

function makeOpId(): string {
  return `op_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

class AccountSyncEngine {
  private applyingRemote = false;
  private resyncRequested = false;
  private initialized = false;
  private syncInFlight: Promise<void> | null = null;
  private pushDebounceTimer: number | null = null;
  private pendingCategories = new Set<SyncCategory>();
  private liveSocket: WebSocket | null = null;
  private liveReconnectTimer: number | null = null;
  private pollTimer: number | null = null;
  private lastProfileRefreshAt = 0;

  initialize(): void {
    if (this.initialized || !accountBackendEnabled) return;
    this.initialized = true;

    setSessionRevokedHandler((scopeKey, reason) => {
      const active = getActiveAccountKey();
      if (!active || active === scopeKey) {
        this.disconnectLiveSync();
        useAccountSyncStore.getState().switchProfileScope('guest');
        setMediaRegistryScope('guest');
        useAccountSyncStore.getState().addDiagnostic({
          level: 'warn',
          code: 'session_revoked',
          message: `Session ended (${reason}). Please sign in again.`,
        });
        window.dispatchEvent(new Event('vega-account-changed'));
      }
    });

    const activeScope = getActiveAccountKey();
    if (activeScope && getAccountSession(activeScope)) {
      useAccountSyncStore.getState().switchProfileScope(activeScope);
      setMediaRegistryScope(activeScope);
      void this.refreshProfile(false);
      if (useAccountSyncStore.getState().onboardingComplete) {
        void this.syncNow('startup');
        this.connectLiveSync();
      }
    }

    window.addEventListener('online', this.handleOnline);
    document.addEventListener('visibilitychange', this.handleVisibilityChange);
  }

  private handleOnline = () => {
    if (!getActiveAccountKey()) return;
    if (useAccountSyncStore.getState().onboardingComplete) {
      void this.syncNow('online');
      this.connectLiveSync();
    }
  };

  private handleVisibilityChange = () => {
    if (document.visibilityState !== 'visible') return;
    if (!getActiveAccountKey()) return;
    if (Date.now() - this.lastProfileRefreshAt > 5 * 60_000) {
      void this.refreshProfile(false);
    }
    if (useAccountSyncStore.getState().onboardingComplete) {
      void this.syncNow('foreground');
      if (!this.liveSocket || this.liveSocket.readyState !== WebSocket.OPEN) {
        this.connectLiveSync();
      }
    }
  };

  async onSignedIn(scopeKey: string): Promise<{ needsOnboarding: boolean }> {
    setActiveAccountKey(scopeKey);
    useAccountSyncStore.getState().switchProfileScope(scopeKey);
    setMediaRegistryScope(scopeKey);
    window.dispatchEvent(new Event('vega-account-changed'));

    await this.refreshProfile(true).catch(() => {});

    const session = getAccountSession(scopeKey);
    if (session) {
      try {
        const summary = await fetchSyncSummary(session.primaryProfileId, scopeKey);
        for (const cat of summary.categories) {
          useAccountSyncStore.getState().updateCategoryMeta(cat.category, {
            recordCount: cat.recordCount,
            ...(!useAccountSyncStore.getState().onboardingComplete && { enabled: cat.device.enabled }),
          });
        }
      } catch {
        // Non-fatal: onboarding can still complete
      }
    }

    const needsOnboarding = !useAccountSyncStore.getState().onboardingComplete;
    if (!needsOnboarding) {
      void this.syncNow('sign_in');
      this.connectLiveSync();
    }
    return { needsOnboarding };
  }

  async completeOnboarding(options: {
    enabledCategories: SyncCategory[];
    mergeLocalData: boolean;
  }): Promise<void> {
    const scopeKey = getActiveAccountKey();
    const session = getAccountSession(scopeKey);
    if (!scopeKey || !session) return;

    const enabledSet = new Set(options.enabledCategories);
    for (const cat of VISIBLE_SYNC_CATEGORIES) {
      const enabled = enabledSet.has(cat);
      useAccountSyncStore.getState().setCategoryEnabled(cat, enabled);
    }

    useAccountSyncStore.getState().setOnboardingComplete(true);
    if (options.mergeLocalData) {
      for (const cat of options.enabledCategories) {
        this.enqueueCategoryExport(cat);
      }
    }
    await this.syncNow('onboarding');
    this.connectLiveSync();
  }

  async onSignedOut(scopeKey?: string): Promise<void> {
    this.pendingCategories.clear();
    const targetScope = scopeKey ?? getActiveAccountKey();
    this.disconnectLiveSync();
    if (targetScope) {
      await logoutCurrentSession(targetScope);
      removeAccountSession(targetScope);
    }
    const nextScope = getActiveAccountKey() || 'guest';
    useAccountSyncStore.getState().switchProfileScope(nextScope);
    setMediaRegistryScope(nextScope);
    window.dispatchEvent(new Event('vega-account-changed'));
  }

  async refreshProfile(force = false): Promise<void> {
    const scopeKey = getActiveAccountKey();
    const session = getAccountSession(scopeKey);
    if (!scopeKey || !session) return;
    if (!force && Date.now() - this.lastProfileRefreshAt < 15_000) return;
    this.lastProfileRefreshAt = Date.now();
    try {
      const me = await fetchMe(scopeKey);
      if (getActiveAccountKey() !== scopeKey) return;
      updateAccountTokens(scopeKey, {
        username: me.account.username,
        primaryProfileId: me.primaryProfile.id,
      });
      cacheProfileForScope(scopeKey, {
        profile: me.primaryProfile,
        verifiedEmail: me.verifiedEmail,
        twoFactorEnabled: me.twoFactorEnabled,
      });
      useAccountSyncStore.getState().setSyncStatus({
        storageFull: me.quotas.maxBytes > 0 && me.usage.bytes >= me.quotas.maxBytes,
      });
      window.dispatchEvent(new Event('vega-account-changed'));
    } catch (err) {
      if (err instanceof AccountApiError) {
        useAccountSyncStore.getState().addDiagnostic({
          level: 'warn',
          code: err.code,
          message: `Profile refresh failed: ${err.message}`,
        });
      }
    }
  }

  async setCategoryEnabled(category: SyncCategory, enabled: boolean): Promise<void> {
    const scopeKey = getActiveAccountKey();
    const session = getAccountSession(scopeKey);
    useAccountSyncStore.getState().setCategoryEnabled(category, enabled);
    if (!scopeKey || !session) return;
    await updateCategoryPreference(session.primaryProfileId, category, enabled, scopeKey);
    this.disconnectLiveSync();
    this.connectLiveSync();
    if (enabled) {
      this.enqueueCategoryExport(category);
      await this.syncNow(`enable_${category}`);
    }
  }

  async toggleSyncAll(enabled: boolean): Promise<void> {
    const scopeKey = getActiveAccountKey();
    const session = getAccountSession(scopeKey);
    useAccountSyncStore.getState().setAllVisibleCategoriesEnabled(enabled);
    if (!scopeKey || !session) return;

    if (!enabled) await updateSyncSelection(session.primaryProfileId, Object.fromEntries(VISIBLE_SYNC_CATEGORIES.map(c => [c, false])), scopeKey);
    if (enabled) {
      for (const cat of VISIBLE_SYNC_CATEGORIES) {
        this.enqueueCategoryExport(cat);
      }
      await this.syncNow('toggle_sync_all');
    }
  }

  schedulePush(category: SyncCategory, delayMs = 2_000): void {
    if (this.applyingRemote) return;
    const scopeKey = getActiveAccountKey();
    if (!scopeKey) return;
    const state = useAccountSyncStore.getState();
    if (!state.onboardingComplete || !state.categories[category]?.enabled) return;

    this.pendingCategories.add(category);
    if (this.pushDebounceTimer !== null) {
      window.clearTimeout(this.pushDebounceTimer);
    }
    this.pushDebounceTimer = window.setTimeout(() => {
      this.pushDebounceTimer = null;
      if (getActiveAccountKey() !== scopeKey) return;
      const categories = Array.from(this.pendingCategories);
      this.pendingCategories.clear();
      for (const cat of categories) {
        this.enqueueCategoryExport(cat);
      }
      void this.syncNow('debounced_push');
    }, delayMs);
  }

  enqueueCategoryExport(category: SyncCategory, records?: ReturnType<typeof exportLocalCategoryRecords>): void {
    const state = useAccountSyncStore.getState();
    const catState = state.categories[category];
    if (!catState?.enabled) return;

    const exported = records ?? exportLocalCategoryRecords(category);
    for (const item of exported) {
      const revKey = `${item.kind}:${item.recordId}`;
      const baseRevision = catState.revisions[revKey] ?? 0;
      state.enqueueOp({
        opId: makeOpId(),
        category,
        generation: catState.generation || 1,
        cursor: catState.cursor || 0,
        kind: item.kind,
        recordId: item.recordId,
        baseRevision,
        schemaVersion: SYNC_SCHEMA_VERSION,
        titleId: item.titleId ?? null,
        episodeId: item.episodeId ?? null,
        payload: item.payload,
        deleted: false,
      });
    }
  }

  async clearCloudCategory(category: SyncCategory): Promise<void> {
    const scopeKey = getActiveAccountKey();
    const session = getAccountSession(scopeKey);
    if (!scopeKey || !session) return;
    useAccountSyncStore.getState().clearCategoryOutbox(category);
    const result = await clearSyncCategory(session.primaryProfileId, category, scopeKey);
    if (getActiveAccountKey() !== scopeKey) return;
    useAccountSyncStore.getState().updateCategoryMeta(category, {
      generation: result.generation,
      cursor: result.head,
      recordCount: 0,
      revisions: {},
      lastKnownIds: [],
    });
  }

  async syncNow(reason = 'manual'): Promise<void> {
    if (this.syncInFlight) {
      this.resyncRequested = true;
      return this.syncInFlight;
    }
    const scopeKey = getActiveAccountKey();
    const session = getAccountSession(scopeKey);
    if (!scopeKey || !session) return;

    const task = (async () => {
      useAccountSyncStore.getState().setSyncStatus({ syncing: true, lastError: null });
      try {
        const summary = await fetchSyncSummary(session.primaryProfileId, scopeKey);
        if (getActiveAccountKey() !== scopeKey) return;

        const desired: Partial<Record<SyncCategory, boolean>> = {};
        for (const remoteCat of summary.categories) {
          const local = useAccountSyncStore.getState().categories[remoteCat.category];
          if (!VISIBLE_SYNC_CATEGORIES.includes(remoteCat.category)) continue;
          if (remoteCat.device.enabled !== local.enabled) desired[remoteCat.category] = local.enabled;
          // Old web builds sent an invalid envelope. Rebuild pending exports from
          // current local data before pulling, excluding device-only media.
          if ((local.wireVersion ?? 0) < 2 && local.enabled) {
            const store = useAccountSyncStore.getState();
            const pending = store.outbox.filter(op => op.category === remoteCat.category);
            const rebuilt = pending.length ? exportLocalCategoryRecords(remoteCat.category).filter(item =>
              pending.some(old => old.titleId && old.titleId === item.titleId ||
                old.kind === item.kind && (
                  old.recordId === item.recordId || old.payload?.id === item.recordId ||
                  (item.kind === 'source_ref' && old.payload?.sourceId === item.recordId) ||
                  (item.kind === 'provider_ref' && old.payload?.sourceRef === item.payload.sourceRef &&
                    old.payload?.providerValue === item.payload.providerValue)
                )),
            ) : [];
            store.clearCategoryOutbox(remoteCat.category);
            store.updateCategoryMeta(remoteCat.category, { cursor: 0, revisions: {}, wireVersion: 2 });
            if (rebuilt.length) this.enqueueCategoryExport(remoteCat.category, rebuilt);
          }
          if (remoteCat.category === 'progress' && local.enabled && local.wireVersion !== 3) {
            this.enqueueCategoryExport('progress');
            useAccountSyncStore.getState().updateCategoryMeta('progress', {wireVersion: 3});
          }
          if (remoteCat.generation !== local.generation || local.cursor < remoteCat.cursorFloor || local.cursor > remoteCat.head) {
            useAccountSyncStore.getState().updateCategoryMeta(remoteCat.category, {
              generation: remoteCat.generation || 1, cursor: 0, revisions: {},
            });
          }
          useAccountSyncStore.getState().updateCategoryMeta(remoteCat.category, {
            recordCount: remoteCat.recordCount,
          });
        }

        if (Object.keys(desired).length) {
          await updateSyncSelection(session.primaryProfileId, desired, scopeKey);
          if (getActiveAccountKey() !== scopeKey) return;
          this.disconnectLiveSync();
          this.connectLiveSync();
        }
        // Read library artwork before applying playback checkpoints.
        for (const cat of [...VISIBLE_SYNC_CATEGORIES.filter(c => c !== 'progress'), 'progress' as const]) {
          if (getActiveAccountKey() !== scopeKey) return;
          const localCat = useAccountSyncStore.getState().categories[cat];
          if (!localCat?.enabled) continue;
          const remote = summary.categories.find(r => r.category === cat);
          if (!remote || localCat.cursor !== remote.head || !localCat.lastSyncAt || localCat.generation !== remote.generation) {
            await this.pullCategory(scopeKey, session.primaryProfileId, cat);
          }
          if (getActiveAccountKey() !== scopeKey) return;
          const applied = useAccountSyncStore.getState().categories[cat];
          if (applied.generation && (remote?.device.cursor !== applied.cursor || remote.device.generation !== applied.generation)) {
            await acknowledgeSync(session.primaryProfileId, cat, applied.generation, applied.cursor, scopeKey);
          }
        }

        // 2. Push queued outbox operations
        if (getActiveAccountKey() !== scopeKey) return;
        await this.flushOutbox(scopeKey, session.primaryProfileId);

        if (getActiveAccountKey() !== scopeKey) return;
        useAccountSyncStore.getState().setSyncStatus({
          syncing: false,
          lastError: null,
          lastFullSyncAt: Date.now(),
        });
        useAccountSyncStore.getState().addDiagnostic({
          level: 'info',
          code: 'sync_ok',
          message: `Sync completed (${reason})`,
        });
      } catch (err) {
        if (getActiveAccountKey() !== scopeKey) return;
        const message = err instanceof Error ? err.message : 'Sync failed';
        const isStorageFull =
          err instanceof AccountApiError && err.code === 'storage_quota_exceeded';
        useAccountSyncStore.getState().setSyncStatus({
          syncing: false,
          lastError: message,
          ...(isStorageFull ? { storageFull: true } : {}),
        });
        useAccountSyncStore.getState().addDiagnostic({
          level: 'error',
          code: err instanceof AccountApiError ? err.code : 'sync_error',
          message,
        });
      }
    })().finally(() => {
      this.syncInFlight = null;
      if (this.resyncRequested) {
        this.resyncRequested = false;
        void this.syncNow('pending');
      }
    });

    this.syncInFlight = task;
    return task;
  }

  private applyRecords(category: SyncCategory, records: SyncRecord[]) {
    this.applyingRemote = true;
    try {
      applyRemoteCategoryRecords(category, records);
    } finally {
      this.applyingRemote = false;
    }
  }

  private async pullCategory(
    scopeKey: string,
    profileId: string,
    category: SyncCategory,
  ): Promise<void> {
    const localCat = useAccountSyncStore.getState().categories[category];
    let cursor = localCat.cursor || 0;
    let generation = localCat.generation || 1;

    // Pair resume pointers with checkpoints even across snapshot page boundaries.
    if (cursor === 0 || category === 'progress') {
      const progress: SyncRecord[] = [];
      let after: string | undefined;
      let hasMore = true;
      let latestHead = 0;
      let latestGen = generation;
      const revisions = { ...localCat.revisions };

      while (hasMore) {
        const snap = await fetchSyncSnapshot(profileId, category, after, 200, scopeKey);
        if (getActiveAccountKey() !== scopeKey) return;
        if (snap.hasMore && snap.nextCursor <= Number(after ?? 0)) throw new Error("Sync snapshot cursor did not advance");
        latestHead = snap.head;
        latestGen = snap.generation;
        ingestRemoteMediaBundle(snap.media);
        if (category === 'progress') progress.push(...snap.records);
        else this.applyRecords(category, snap.records);
        for (const rec of snap.records) {
          revisions[`${rec.kind}:${rec.recordId}`] = rec.revision;
        }
        hasMore = snap.hasMore;
        after = String(snap.nextCursor);
      }

      if (category === 'progress') this.applyRecords(category, progress);
      useAccountSyncStore.getState().updateCategoryMeta(category, {
        generation: latestGen,
        cursor: latestHead,
        lastSyncAt: Date.now(),
        revisions,
      });
      return;
    }

    let hasMore = true;
    const revisions = { ...localCat.revisions };
    while (hasMore) {
      const pulled = await pullSyncCategory(profileId, category, cursor, generation, 200, scopeKey);
      if (getActiveAccountKey() !== scopeKey) return;
      if (pulled.generation !== generation) {
        useAccountSyncStore.getState().updateCategoryMeta(category, {
          generation: pulled.generation,
          cursor: 0,
          revisions: {},
        });
        return this.pullCategory(scopeKey, profileId, category);
      }
      ingestRemoteMediaBundle(pulled.media);
      this.applyRecords(category, pulled.records);
      for (const rec of pulled.records) {
        revisions[`${rec.kind}:${rec.recordId}`] = rec.revision;
      }
      cursor = pulled.nextCursor;
      generation = pulled.generation;
      hasMore = pulled.hasMore;
    }

    useAccountSyncStore.getState().updateCategoryMeta(category, {
      generation,
      cursor,
      lastSyncAt: Date.now(),
      revisions,
    });
  }

  private async flushOutbox(scopeKey: string, profileId: string): Promise<void> {
    const state = useAccountSyncStore.getState();
    const outbox = state.outbox.filter(op => state.categories[op.category].enabled);
    if (outbox.length === 0) return;

    const batch = outbox.slice(0, 50);
    const ops: SyncOperation[] = batch.map((item) => {
      const cat = state.categories[item.category];
      return {
        opId: item.opId,
        category: item.category,
        generation: cat?.generation || item.generation || 1,
        cursor: cat?.cursor || item.cursor || 0,
        kind: item.kind,
        recordId: item.recordId,
        baseRevision: item.baseRevision,
        schemaVersion: SYNC_SCHEMA_VERSION,
        titleId: item.titleId ?? null,
        episodeId: item.episodeId ?? null,
        payload: item.payload ?? null,
        deleted: Boolean(item.deleted),
      };
    });

    const media = buildMediaBundleForOps(ops);
    const res = await pushSyncOperations(profileId, ops, media, scopeKey);
    if (getActiveAccountKey() !== scopeKey) return;

    const removeIds: string[] = [];
    for (const outcome of res.results) {
      if (outcome.status === 'accepted') {
        removeIds.push(outcome.opId);
        if (typeof outcome.revision === 'number') {
          useAccountSyncStore
            .getState()
            .setRecordRevision(
              outcome.category,
              `${outcome.kind}:${outcome.recordId}`,
              outcome.revision,
            );
        }
      } else if (outcome.status === 'conflict') {
        removeIds.push(outcome.opId);
        if (outcome.current) {
          useAccountSyncStore
            .getState()
            .setRecordRevision(
              outcome.category,
              `${outcome.kind}:${outcome.recordId}`,
              outcome.current.revision,
            );
          if (outcome.category === 'progress') {
            useAccountSyncStore.getState().updateCategoryMeta('progress', { cursor: 0, lastSyncAt: null });
            this.resyncRequested = true;
          } else this.applyRecords(outcome.category, [
            {
              kind: outcome.kind,
              recordId: outcome.recordId,
              revision: outcome.current.revision,
              schemaVersion: SYNC_SCHEMA_VERSION,
              titleId: outcome.current.titleId,
              episodeId: outcome.current.episodeId,
              payload: outcome.current.payload,
              deleted: outcome.current.deleted,
              updatedAt: outcome.current.updatedAt,
            },
          ]);
        }
      } else if (
        outcome.status === 'op_id_conflict'
      ) {
        removeIds.push(outcome.opId);
      }
    }
    useAccountSyncStore.getState().removeOutboxOps(removeIds);
    if (removeIds.length !== batch.length) throw new Error('Some sync changes were rejected. Please retry sync.');
    if (outbox.length > batch.length) await this.flushOutbox(scopeKey, profileId);
  }

  /**
   * Explicitly restores ONLY the sources and providers the user selected and
   * confirmed in ProviderRestoreReviewDialog. Never called automatically.
   */
  async restorePendingInventory(selection: {
    sources: PendingSourceRef[];
    providers: PendingProviderRef[];
  }): Promise<{ addedSources: number; installedProviders: number; errors: string[] }> {
    let addedSources = 0;
    let installedProviders = 0;
    const errors: string[] = [];

    for (const source of selection.sources) {
      try {
        const baseUrl = source.manifestUrl.replace(/\/manifest\.json(?:\?.*)?$/i, '');
        extensionStorage.addProviderSources(
          source.author,
          baseUrl,
          source.manifestUrl,
          source.displayName,
        );
        addedSources += 1;
      } catch (err) {
        errors.push(
          `Source ${source.displayName}: ${err instanceof Error ? err.message : 'Failed'}`,
        );
      }
    }

    const configuredSources = extensionStorage.getProviderSources();
    for (const provider of selection.providers) {
      try {
        const source = configuredSources.find(
          (s) => s.author.toLowerCase() === provider.sourceRef.toLowerCase(),
        );
        if (!source) {
          errors.push(
            `${provider.displayName || provider.providerValue}: source "${provider.sourceRef}" is not configured`,
          );
          continue;
        }
        const manifestProviders = await extensionManager.fetchManifest(source, true);
        const target = manifestProviders.find((p) => p.value === provider.providerValue);
        if (!target) {
          errors.push(
            `${provider.displayName || provider.providerValue}: not found in source manifest`,
          );
          continue;
        }
        await extensionManager.installProvider(target);
        if (!provider.enabled) {
          const all = extensionStorage.getInstalledProviders();
          extensionStorage.setInstalledProviders(
            all.map((item) =>
              item.value === target.value && item.source?.author === source.author
                ? { ...item, disabled: true }
                : item,
            ),
          );
        }
        installedProviders += 1;
      } catch (err) {
        errors.push(
          `${provider.displayName || provider.providerValue}: ${
            err instanceof Error ? err.message : 'Install failed'
          }`,
        );
      }
    }

    // Refresh pending flags after explicit restore
    const current = useAccountSyncStore.getState().pendingProviderInventory;
    const configuredAuthors = new Set(
      extensionStorage.getProviderSources().map((s) => s.author.toLowerCase()),
    );
    const installedKeys = new Set(
      extensionStorage
        .getInstalledProviders()
        .map((p) => `${(p.source?.author || '').toLowerCase()}::${p.value.toLowerCase()}`),
    );
    useAccountSyncStore.getState().replacePendingProviderInventory({
      sources: current.sources.map((s) => ({
        ...s,
        alreadyConfigured: configuredAuthors.has(s.author.toLowerCase()),
      })),
      providers: current.providers.map((p) => ({
        ...p,
        alreadyInstalled: installedKeys.has(
          `${p.sourceRef.toLowerCase()}::${p.providerValue.toLowerCase()}`,
        ),
      })),
    });

    return { addedSources, installedProviders, errors };
  }

  connectLiveSync(): void {
    const scopeKey = getActiveAccountKey();
    const session = getAccountSession(scopeKey);
    if (!scopeKey || !session || !useAccountSyncStore.getState().onboardingComplete) return;
    if (this.liveSocket && this.liveSocket.readyState <= WebSocket.OPEN) return;

    void (async () => {
      try {
        const { ticket, wsUrl } = await requestLiveTicket(session.primaryProfileId, scopeKey);
        if (getActiveAccountKey() !== scopeKey) return;
        const ws = new WebSocket(wsUrl, ['vega-sync-v1', `vega-ticket.${ticket}`]);
        this.liveSocket = ws;

        ws.onopen = () => {
          useAccountSyncStore.getState().setSyncStatus({ liveConnected: true });
        };

        ws.onmessage = (event) => {
          try {
            const msg = JSON.parse(String(event.data)) as { type?: string };
            if (msg.type === 'category_changed' || msg.type === 'sync_needed') {
              void this.syncNow('live_event');
            }
          } catch {
            // ignore non-JSON frames
          }
        };

        ws.onclose = () => {
          if (this.liveSocket === ws) {
            this.liveSocket = null;
          }
          useAccountSyncStore.getState().setSyncStatus({ liveConnected: false });
          if (getActiveAccountKey() === scopeKey && document.visibilityState === 'visible') {
            this.scheduleLiveReconnect();
          }
        };

        ws.onerror = () => {
          useAccountSyncStore.getState().setSyncStatus({ liveConnected: false });
        };
      } catch {
        useAccountSyncStore.getState().setSyncStatus({ liveConnected: false });
        this.ensureFallbackPolling();
      }
    })();
  }

  private scheduleLiveReconnect(): void {
    if (this.liveReconnectTimer !== null) return;
    this.liveReconnectTimer = window.setTimeout(() => {
      this.liveReconnectTimer = null;
      this.connectLiveSync();
    }, 15_000);
    this.ensureFallbackPolling();
  }

  private ensureFallbackPolling(): void {
    if (this.pollTimer !== null) return;
    this.pollTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible' && getActiveAccountKey()) {
        if (useAccountSyncStore.getState().onboardingComplete) {
          void this.syncNow('poll');
        }
      }
    }, 60_000);
  }

  disconnectLiveSync(): void {
    if (this.liveReconnectTimer !== null) {
      window.clearTimeout(this.liveReconnectTimer);
      this.liveReconnectTimer = null;
    }
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.liveSocket) {
      this.liveSocket.onclose = null;
      try {
        this.liveSocket.close();
      } catch {
        // ignore
      }
      this.liveSocket = null;
    }
    useAccountSyncStore.getState().setSyncStatus({ liveConnected: false });
  }
}

export const accountSyncEngine = new AccountSyncEngine();
