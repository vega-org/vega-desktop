import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from '../../../platform/host';
import type { SyncLibraryRepository } from './types';

function assertDesktopRuntime(): void {
  if (!isTauriRuntime()) {
    throw new Error('Sync V2 SQLite store requires Vega Desktop');
  }
}

export function createDesktopSyncRepository(): SyncLibraryRepository {
  return {
    getMeta: () => {
      assertDesktopRuntime();
      return invoke('sync_v2_get_meta');
    },
    getLibraryCounts: () => {
      assertDesktopRuntime();
      return invoke('sync_v2_get_counts');
    },
    getMigrationState: (migrationId) => {
      assertDesktopRuntime();
      return invoke('sync_v2_get_migration_state', { migrationId });
    },
    upsertHistory: (input) => {
      assertDesktopRuntime();
      return invoke('sync_v2_upsert_history', { input });
    },
    upsertHistoryAndProgress: (history, progress = null, locators = [], title = null, episode = null) => {
      assertDesktopRuntime();
      return invoke('sync_v2_upsert_history_and_progress', { history, progress, locators, title, episode });
    },
    deleteHistory: (entryKey) => {
      assertDesktopRuntime();
      return invoke('sync_v2_delete_history', { entryKey });
    },
    hideHistoryFromContinueWatching: (entryKey) => {
      assertDesktopRuntime();
      return invoke('sync_v2_hide_history', { entryKey });
    },
    hideTitleFromContinueWatching: (titleKey) => {
      assertDesktopRuntime();
      return invoke('sync_v2_hide_title', { titleKey });
    },
    upsertProgress: (input) => {
      assertDesktopRuntime();
      return invoke('sync_v2_upsert_progress', { input });
    },
    clearProgress: () => {
      assertDesktopRuntime();
      return invoke('sync_v2_clear_progress');
    },
    upsertWatchlist: (input) => {
      assertDesktopRuntime();
      return invoke('sync_v2_upsert_watchlist', { input });
    },
    deleteWatchlist: (link) => {
      assertDesktopRuntime();
      return invoke('sync_v2_delete_watchlist', { link });
    },
    upsertCollection: (input) => {
      assertDesktopRuntime();
      return invoke('sync_v2_upsert_collection', { input });
    },
    deleteCollection: (id) => {
      assertDesktopRuntime();
      return invoke('sync_v2_delete_collection', { id });
    },
    addMembership: (watchlistLink, collectionId) => {
      assertDesktopRuntime();
      return invoke('sync_v2_add_membership', { watchlistLink, collectionId });
    },
    removeMembership: (watchlistLink, collectionId) => {
      assertDesktopRuntime();
      return invoke('sync_v2_remove_membership', { watchlistLink, collectionId });
    },
    upsertAsset: (input) => {
      assertDesktopRuntime();
      return invoke('sync_v2_upsert_asset', { input });
    },
    upsertAssetAndLocalFile: (asset, localFile = null, locators = []) => {
      assertDesktopRuntime();
      return invoke('sync_v2_upsert_asset_and_local_file', { asset, localFile, locators });
    },
    deleteAsset: (mediaKey) => {
      assertDesktopRuntime();
      return invoke('sync_v2_delete_asset', { mediaKey });
    },
    upsertLocalFile: (input) => {
      assertDesktopRuntime();
      return invoke('sync_v2_upsert_local_file', { input });
    },
    removeLocalFile: (mediaKey) => {
      assertDesktopRuntime();
      return invoke('sync_v2_remove_local_file', { mediaKey });
    },
    upsertFeedCatalog: (input) => {
      assertDesktopRuntime();
      return invoke('sync_v2_upsert_feed_catalog', { input });
    },
    deleteFeedCatalog: (id) => {
      assertDesktopRuntime();
      return invoke('sync_v2_delete_feed_catalog', { id });
    },
    upsertFeedSettings: (input) => {
      assertDesktopRuntime();
      return invoke('sync_v2_upsert_feed_settings', { input });
    },
    readFeedCatalogs: () => {
      assertDesktopRuntime();
      return invoke('sync_v2_read_feed_catalogs');
    },
    readFeedSettings: () => {
      assertDesktopRuntime();
      return invoke('sync_v2_read_feed_settings');
    },
    upsertProviderState: (input) => {
      assertDesktopRuntime();
      return invoke('sync_v2_upsert_provider_state', { input });
    },
    readProviderSources: () => {
      assertDesktopRuntime();
      return invoke('sync_v2_read_provider_sources');
    },
    readProviderStates: () => {
      assertDesktopRuntime();
      return invoke('sync_v2_read_provider_states');
    },
    readHistoryPage: (options = {}) => {
      assertDesktopRuntime();
      return invoke('sync_v2_read_history_page', { options });
    },
    readContinueWatching: (limit) => {
      assertDesktopRuntime();
      return invoke('sync_v2_read_continue_watching', { limit });
    },
    readWatchlistPage: (after, limit, collectionId) => {
      assertDesktopRuntime();
      return invoke('sync_v2_read_watchlist_page', { after, limit, collectionId });
    },
    readCollections: () => {
      assertDesktopRuntime();
      return invoke('sync_v2_read_collections');
    },
    readProgressForKeys: (playableKeys) => {
      assertDesktopRuntime();
      return invoke('sync_v2_read_progress_for_keys', { playableKeys });
    },
    readProgressPage: (afterKey, limit) => {
      assertDesktopRuntime();
      return invoke('sync_v2_read_progress_page', { afterKey, limit });
    },
    readAssetsPage: (afterKey, limit) => {
      assertDesktopRuntime();
      return invoke('sync_v2_read_assets_page', { afterKey, limit });
    },
    readChangesSince: (category, afterSeq, limit, maxBytes) => {
      assertDesktopRuntime();
      return invoke('sync_v2_read_changes_since', { category, afterSeq, limit, maxBytes });
    },
    readSnapshotPage: (category, afterKey, limit, maxBytes) => {
      assertDesktopRuntime();
      return invoke('sync_v2_read_snapshot_page', { category, afterKey, limit, maxBytes });
    },
    applyRemoteChanges: (peerDeviceId, category, changes, nextCursor, maxDriftMs) => {
      assertDesktopRuntime();
      return invoke('sync_v2_apply_remote_changes', {
        peerDeviceId,
        category,
        changes,
        nextCursor,
        maxDriftMs,
      });
    },
    updatePeerAck: (peerDeviceId, category, ackedSeq) => {
      assertDesktopRuntime();
      return invoke('sync_v2_update_peer_ack', { peerDeviceId, category, ackedSeq });
    },
    compactChanges: (category) => {
      assertDesktopRuntime();
      return invoke('sync_v2_compact_changes', { category });
    },
    upsertDevice: (input) => {
      assertDesktopRuntime();
      return invoke('sync_v2_upsert_device', { input });
    },
    getDevice: (deviceId) => {
      assertDesktopRuntime();
      return invoke('sync_v2_get_device', { deviceId });
    },
    listDevices: () => {
      assertDesktopRuntime();
      return invoke('sync_v2_list_devices');
    },
    removeDevice: (deviceId) => {
      assertDesktopRuntime();
      return invoke('sync_v2_remove_device', { deviceId });
    },
    touchDeviceContact: (deviceId) => {
      assertDesktopRuntime();
      return invoke('sync_v2_touch_device_contact', { deviceId });
    },
    getPeerState: (peerDeviceId, category) => {
      assertDesktopRuntime();
      return invoke('sync_v2_get_peer_state', { peerDeviceId, category });
    },
    setPeerReceiveState: (peerDeviceId, category, dbGeneration, receiveCursor) => {
      assertDesktopRuntime();
      return invoke('sync_v2_set_peer_receive_state', {
        peerDeviceId,
        category,
        dbGeneration,
        receiveCursor,
      });
    },
    commitMigrationBatch: (migrationId, sourceKind, checkpointJson, inventoryJson, batch, meta) => {
      assertDesktopRuntime();
      return invoke('sync_v2_commit_migration_batch', {
        migrationId,
        sourceKind,
        checkpointJson,
        inventoryJson,
        batch,
        sourceFingerprint: meta?.sourceFingerprint ?? null,
        schemaVersion: meta?.schemaVersion ?? null,
        baselineJson: meta?.baselineJson ?? null,
      });
    },
    finalizeMigration: (migrationId, validationJson, status) => {
      assertDesktopRuntime();
      return invoke('sync_v2_finalize_migration', { migrationId, validationJson, status });
    },
    exportBackupRows: tables => {
      assertDesktopRuntime();
      return invoke('sync_v2_export_backup_rows', {tables});
    },
    resetForBackupRestore: (rows = {}, rotate = true, replace = []) => {
      assertDesktopRuntime();
      return invoke('sync_v2_reset_for_backup_restore', {rows, rotate, replace});
    },
    eraseAllData: () => {
      assertDesktopRuntime();
      return invoke('sync_v2_erase_all_data');
    },
    getAssetWithLocalFile: (mediaKey) => {
      assertDesktopRuntime();
      return invoke('sync_v2_get_asset_with_local_file', { mediaKey });
    },
    listSubtitlesForAsset: (parentMediaKey) => {
      assertDesktopRuntime();
      return invoke('sync_v2_list_subtitles_for_asset', { parentMediaKey });
    },
    findLocalFileByDigest: (digestSha256) => {
      assertDesktopRuntime();
      return invoke('sync_v2_find_local_file_by_digest', { digestSha256 });
    },
    updateAssetLocalDigest: (mediaKey, digestSha256, totalBytes, verifiedAtMs) => {
      assertDesktopRuntime();
      return invoke('sync_v2_update_asset_local_digest', {
        mediaKey,
        digestSha256,
        totalBytes,
        verifiedAtMs,
      });
    },
    upsertTransfer: (input) => {
      assertDesktopRuntime();
      return invoke('sync_v2_upsert_transfer', { input });
    },
    getTransfer: (transferId) => {
      assertDesktopRuntime();
      return invoke('sync_v2_get_transfer', { transferId });
    },
    listTransfers: (peerDeviceId, states) => {
      assertDesktopRuntime();
      return invoke('sync_v2_list_transfers', { peerDeviceId, states });
    },
    deleteTransfer: (transferId) => {
      assertDesktopRuntime();
      return invoke('sync_v2_delete_transfer', { transferId });
    },
    recordVerifiedRange: (input) => {
      assertDesktopRuntime();
      return invoke('sync_v2_record_verified_range', { input });
    },
    listVerifiedRanges: (transferId) => {
      assertDesktopRuntime();
      return invoke('sync_v2_list_verified_ranges', { transferId });
    },
    clearVerifiedRanges: (transferId) => {
      assertDesktopRuntime();
      return invoke('sync_v2_clear_verified_ranges', { transferId });
    },
    addNetworkUsage: (input) => {
      assertDesktopRuntime();
      return invoke('sync_v2_add_network_usage', { input });
    },
    listNetworkUsage: (periodKey) => {
      assertDesktopRuntime();
      return invoke('sync_v2_list_network_usage', { periodKey });
    },
    readProgressUpdatedSince: (sinceMs) => {
      assertDesktopRuntime();
      return invoke('sync_v2_read_progress_updated_since', { sinceMs });
    },
    readClearMarkers: () => {
      assertDesktopRuntime();
      return invoke('sync_v2_read_clear_markers');
    },
    listRejectedOps: (peerDeviceId) => {
      assertDesktopRuntime();
      return invoke('sync_v2_list_rejected_ops', { peerDeviceId });
    },
    clearRejectedOps: (peerDeviceId) => {
      assertDesktopRuntime();
      return invoke('sync_v2_clear_rejected_ops', { peerDeviceId });
    },
    readDirtyHydrationCategories: () => {
      assertDesktopRuntime();
      return invoke('sync_v2_read_dirty_hydration_categories');
    },
    markCategoryHydrated: (category, revision) => {
      assertDesktopRuntime();
      return invoke('sync_v2_mark_category_hydrated', { category, revision });
    },
    countPendingChanges: (peerDeviceId) => {
      assertDesktopRuntime();
      return invoke('sync_v2_count_pending_changes', { peerDeviceId });
    },
    upsertLocalLocators: (locators) => {
      assertDesktopRuntime();
      return invoke('sync_v2_upsert_local_locators', { locators });
    },
    getLocalLocators: (portableKeys) => {
      assertDesktopRuntime();
      return invoke('sync_v2_get_local_locators', { portableKeys });
    },
    touchDeviceSync: (deviceId) => {
      assertDesktopRuntime();
      return invoke('sync_v2_touch_device_sync', { deviceId });
    },
    getMetaValue: (key) => {
      assertDesktopRuntime();
      return invoke('sync_v2_get_meta_value', { key });
    },
    setMetaValue: (key, value) => {
      assertDesktopRuntime();
      return invoke('sync_v2_set_meta_value', { key, value });
    },
    setDeviceAssetShareMode: (deviceId, mode) => {
      assertDesktopRuntime();
      return invoke('sync_v2_set_device_asset_share_mode', { deviceId, mode });
    },
    setPeerSharedAsset: (peerDeviceId, mediaKey, shared) => {
      assertDesktopRuntime();
      return invoke('sync_v2_set_peer_shared_asset', { peerDeviceId, mediaKey, shared });
    },
    listPeerSharedAssets: (peerDeviceId) => {
      assertDesktopRuntime();
      return invoke('sync_v2_list_peer_shared_assets', { peerDeviceId });
    },
  };
}
