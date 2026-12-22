use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;
use vega_sync_store::{
    ApplyBatchResult, AssetInput, AssetWithLocalFile, ChangePage, ClearMarkerRecord,
    CollectionInput, CollectionRecord, ContinueWatchingRecord, DeviceInput, DeviceRecord,
    DirtyCategoryRevision, EpisodeInput, FeedCatalogInput, FeedCatalogRecord, FeedSettingsInput,
    FeedSettingsRecord, HistoryInput, HistoryPageOptions, HistoryRecord, LibraryCounts,
    LocalFileInput, LocalLocatorInput, MigrationBatchPayload, MigrationStateRecord,
    NetworkUsageInput, NetworkUsageRecord, PageResult, PeerStateRecord, ProgressInput,
    ProgressRecord, ProviderSourceRecord, ProviderStateInput, ProviderStateRecord,
    RejectedOpRecord, SnapshotPage, StoreMeta, SyncChange, SyncStore, TitleInput,
    TransferInput, TransferRecord, VerifiedRangeInput, VerifiedRangeRecord, WatchlistCursor,
    WatchlistInput, WatchlistRecord, MAX_CLOCK_DRIFT_MS,
};

pub(crate) const DB_FILE_NAME: &str = "vega-sync.sqlite";

fn store_handle() -> &'static Mutex<Option<(PathBuf, Arc<Mutex<SyncStore>>)>> {
    static STORE: OnceLock<Mutex<Option<(PathBuf, Arc<Mutex<SyncStore>>)>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(None))
}

pub(crate) fn shared_store_for_app(app: &tauri::AppHandle) -> Result<Arc<Mutex<SyncStore>>, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(DB_FILE_NAME);
    let mut guard = store_handle()
        .lock()
        .map_err(|_| "Sync store lock poisoned".to_string())?;
    let needs_open = match guard.as_ref() {
        Some((existing_path, _)) => existing_path != &path,
        None => true,
    };
    if needs_open {
        let store = SyncStore::open(&path)?;
        let shared = Arc::new(Mutex::new(store));
        *guard = Some((path, shared.clone()));
        return Ok(shared);
    }
    guard
        .as_ref()
        .map(|(_, shared)| shared.clone())
        .ok_or_else(|| "Sync store unavailable".to_string())
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

async fn with_store<T: Send + 'static>(
    app: tauri::AppHandle,
    operation: impl FnOnce(&mut SyncStore) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let shared = shared_store_for_app(&app)?;
        let mut guard = shared
            .lock()
            .map_err(|_| "Sync store lock poisoned".to_string())?;
        operation(&mut guard)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn sync_v2_get_meta(app: tauri::AppHandle) -> Result<StoreMeta, String> {
    with_store(app, |store| store.get_meta()).await
}

#[tauri::command]
pub async fn sync_v2_get_counts(app: tauri::AppHandle) -> Result<LibraryCounts, String> {
    with_store(app, |store| store.get_library_counts()).await
}

#[tauri::command]
pub async fn sync_v2_get_migration_state(
    app: tauri::AppHandle,
    migration_id: String,
) -> Result<Option<MigrationStateRecord>, String> {
    with_store(app, move |store| store.get_migration_state(&migration_id)).await
}

#[tauri::command]
pub async fn sync_v2_upsert_history(
    app: tauri::AppHandle,
    input: HistoryInput,
) -> Result<String, String> {
    with_store(app, move |store| store.upsert_history(input, now_ms())).await
}

#[tauri::command]
pub async fn sync_v2_delete_history(
    app: tauri::AppHandle,
    entry_key: String,
) -> Result<String, String> {
    with_store(app, move |store| store.delete_history(&entry_key, now_ms())).await
}

#[tauri::command]
pub async fn sync_v2_hide_history(
    app: tauri::AppHandle,
    entry_key: String,
) -> Result<Option<String>, String> {
    with_store(app, move |store| {
        store.hide_history_from_continue_watching(&entry_key, now_ms())
    })
    .await
}

#[tauri::command]
pub async fn sync_v2_upsert_progress(
    app: tauri::AppHandle,
    input: ProgressInput,
) -> Result<String, String> {
    with_store(app, move |store| store.upsert_progress(input, now_ms())).await
}

#[tauri::command]
pub async fn sync_v2_clear_progress(app: tauri::AppHandle) -> Result<String, String> {
    with_store(app, |store| store.clear_progress(now_ms())).await
}

#[tauri::command]
pub async fn sync_v2_upsert_watchlist(
    app: tauri::AppHandle,
    input: WatchlistInput,
) -> Result<String, String> {
    with_store(app, move |store| store.upsert_watchlist(input, now_ms())).await
}

#[tauri::command]
pub async fn sync_v2_delete_watchlist(
    app: tauri::AppHandle,
    link: String,
) -> Result<String, String> {
    with_store(app, move |store| store.delete_watchlist(&link, now_ms())).await
}

#[tauri::command]
pub async fn sync_v2_upsert_collection(
    app: tauri::AppHandle,
    input: CollectionInput,
) -> Result<String, String> {
    with_store(app, move |store| store.upsert_collection(input, now_ms())).await
}

#[tauri::command]
pub async fn sync_v2_delete_collection(
    app: tauri::AppHandle,
    id: String,
) -> Result<String, String> {
    with_store(app, move |store| store.delete_collection(&id, now_ms())).await
}

#[tauri::command]
pub async fn sync_v2_add_membership(
    app: tauri::AppHandle,
    watchlist_link: String,
    collection_id: String,
) -> Result<String, String> {
    with_store(app, move |store| {
        store.add_membership(&watchlist_link, &collection_id, now_ms())
    })
    .await
}

#[tauri::command]
pub async fn sync_v2_remove_membership(
    app: tauri::AppHandle,
    watchlist_link: String,
    collection_id: String,
) -> Result<String, String> {
    with_store(app, move |store| {
        store.remove_membership(&watchlist_link, &collection_id, now_ms())
    })
    .await
}

#[tauri::command]
pub async fn sync_v2_upsert_asset(
    app: tauri::AppHandle,
    input: AssetInput,
) -> Result<String, String> {
    with_store(app, move |store| store.upsert_asset(input, now_ms())).await
}

#[tauri::command]
pub async fn sync_v2_delete_asset(
    app: tauri::AppHandle,
    media_key: String,
) -> Result<String, String> {
    with_store(app, move |store| store.delete_asset(&media_key, now_ms())).await
}

#[tauri::command]
pub async fn sync_v2_upsert_local_file(
    app: tauri::AppHandle,
    input: LocalFileInput,
) -> Result<(), String> {
    with_store(app, move |store| store.upsert_local_file(input)).await
}

#[tauri::command]
pub async fn sync_v2_remove_local_file(
    app: tauri::AppHandle,
    media_key: String,
) -> Result<(), String> {
    with_store(app, move |store| store.remove_local_file(&media_key, now_ms())).await
}

#[tauri::command]
pub async fn sync_v2_read_history_page(
    app: tauri::AppHandle,
    options: HistoryPageOptions,
) -> Result<PageResult<HistoryRecord>, String> {
    with_store(app, move |store| store.read_history_page(options)).await
}

#[tauri::command]
pub async fn sync_v2_read_continue_watching(
    app: tauri::AppHandle,
    limit: u32,
) -> Result<Vec<ContinueWatchingRecord>, String> {
    with_store(app, move |store| store.read_continue_watching(limit)).await
}

#[tauri::command]
pub async fn sync_v2_read_watchlist_page(
    app: tauri::AppHandle,
    after: Option<WatchlistCursor>,
    limit: Option<u32>,
    collection_id: Option<String>,
) -> Result<PageResult<WatchlistRecord>, String> {
    with_store(app, move |store| {
        store.read_watchlist_page(after, limit, collection_id.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn sync_v2_read_collections(
    app: tauri::AppHandle,
) -> Result<Vec<CollectionRecord>, String> {
    with_store(app, |store| store.read_collections()).await
}

#[tauri::command]
pub async fn sync_v2_read_progress_for_keys(
    app: tauri::AppHandle,
    playable_keys: Vec<String>,
) -> Result<Vec<ProgressRecord>, String> {
    with_store(app, move |store| store.read_progress_for_keys(&playable_keys)).await
}

#[tauri::command]
pub async fn sync_v2_read_progress_page(
    app: tauri::AppHandle,
    after_key: Option<String>,
    limit: Option<u32>,
) -> Result<PageResult<ProgressRecord>, String> {
    with_store(app, move |store| {
        store.read_progress_page(after_key.as_deref(), limit)
    })
    .await
}

#[tauri::command]
pub async fn sync_v2_read_assets_page(
    app: tauri::AppHandle,
    after_key: Option<String>,
    limit: Option<u32>,
) -> Result<PageResult<AssetWithLocalFile>, String> {
    with_store(app, move |store| {
        store.read_assets_page(after_key.as_deref(), limit)
    })
    .await
}

#[tauri::command]
pub async fn sync_v2_read_changes_since(
    app: tauri::AppHandle,
    category: String,
    after_seq: i64,
    limit: Option<u32>,
    max_bytes: Option<usize>,
) -> Result<ChangePage, String> {
    with_store(app, move |store| {
        store.read_changes_since(&category, after_seq, limit, max_bytes)
    })
    .await
}

#[tauri::command]
pub async fn sync_v2_read_snapshot_page(
    app: tauri::AppHandle,
    category: String,
    after_key: Option<String>,
    limit: Option<u32>,
    max_bytes: Option<usize>,
) -> Result<SnapshotPage, String> {
    with_store(app, move |store| {
        store.read_snapshot_page(&category, after_key.as_deref(), limit, max_bytes)
    })
    .await
}

#[tauri::command]
pub async fn sync_v2_apply_remote_changes(
    app: tauri::AppHandle,
    peer_device_id: String,
    category: String,
    changes: Vec<SyncChange>,
    next_cursor: Option<i64>,
    max_drift_ms: Option<i64>,
) -> Result<ApplyBatchResult, String> {
    with_store(app, move |store| {
        store.apply_remote_changes(
            &peer_device_id,
            &category,
            &changes,
            next_cursor,
            now_ms(),
            max_drift_ms.unwrap_or(MAX_CLOCK_DRIFT_MS),
        )
    })
    .await
}

#[tauri::command]
pub async fn sync_v2_update_peer_ack(
    app: tauri::AppHandle,
    peer_device_id: String,
    category: String,
    acked_seq: i64,
) -> Result<(), String> {
    with_store(app, move |store| {
        store.update_peer_ack(&peer_device_id, &category, acked_seq, now_ms())
    })
    .await
}

#[tauri::command]
pub async fn sync_v2_compact_changes(
    app: tauri::AppHandle,
    category: String,
) -> Result<u32, String> {
    with_store(app, move |store| store.compact_changes(&category)).await
}

#[tauri::command]
pub async fn sync_v2_commit_migration_batch(
    app: tauri::AppHandle,
    migration_id: String,
    source_kind: String,
    checkpoint_json: String,
    inventory_json: Option<String>,
    batch: MigrationBatchPayload,
    source_fingerprint: Option<String>,
    schema_version: Option<u32>,
    baseline_json: Option<String>,
) -> Result<(), String> {
    with_store(app, move |store| {
        store.commit_migration_batch_with_meta(
            &migration_id,
            &source_kind,
            &checkpoint_json,
            inventory_json.as_deref(),
            batch,
            source_fingerprint.as_deref(),
            schema_version,
            baseline_json.as_deref(),
            now_ms(),
        )
    })
    .await
}

#[tauri::command]
pub async fn sync_v2_finalize_migration(
    app: tauri::AppHandle,
    migration_id: String,
    validation_json: String,
    status: String,
) -> Result<(), String> {
    with_store(app, move |store| {
        store.finalize_migration(&migration_id, &validation_json, &status, now_ms())
    })
    .await
}

#[tauri::command]
pub async fn sync_v2_upsert_feed_catalog(
    app: tauri::AppHandle,
    input: FeedCatalogInput,
) -> Result<String, String> {
    with_store(app, move |store| store.upsert_feed_catalog(input, now_ms())).await
}

#[tauri::command]
pub async fn sync_v2_delete_feed_catalog(
    app: tauri::AppHandle,
    id: String,
) -> Result<String, String> {
    with_store(app, move |store| store.delete_feed_catalog(&id, now_ms())).await
}

#[tauri::command]
pub async fn sync_v2_upsert_feed_settings(
    app: tauri::AppHandle,
    input: FeedSettingsInput,
) -> Result<String, String> {
    with_store(app, move |store| store.upsert_feed_settings(input, now_ms())).await
}

#[tauri::command]
pub async fn sync_v2_read_feed_catalogs(
    app: tauri::AppHandle,
) -> Result<Vec<FeedCatalogRecord>, String> {
    with_store(app, |store| store.read_feed_catalogs()).await
}

#[tauri::command]
pub async fn sync_v2_read_feed_settings(
    app: tauri::AppHandle,
) -> Result<Option<FeedSettingsRecord>, String> {
    with_store(app, |store| store.read_feed_settings()).await
}

#[tauri::command]
pub async fn sync_v2_upsert_history_and_progress(
    app: tauri::AppHandle,
    history: HistoryInput,
    progress: Option<ProgressInput>,
    locators: Option<Vec<LocalLocatorInput>>,
    title: Option<TitleInput>,
    episode: Option<EpisodeInput>,
) -> Result<String, String> {
    with_store(app, move |store| {
        store.upsert_history_and_progress(
            history,
            progress,
            locators.unwrap_or_default(),
            title,
            episode,
            now_ms(),
        )
    })
    .await
}

#[tauri::command]
pub async fn sync_v2_hide_title(
    app: tauri::AppHandle,
    title_key: String,
) -> Result<u32, String> {
    with_store(app, move |store| {
        store.hide_title_from_continue_watching(&title_key, now_ms())
    })
    .await
}

#[tauri::command]
pub async fn sync_v2_upsert_asset_and_local_file(
    app: tauri::AppHandle,
    asset: AssetInput,
    local_file: Option<LocalFileInput>,
    locators: Option<Vec<LocalLocatorInput>>,
) -> Result<String, String> {
    with_store(app, move |store| {
        store.upsert_asset_and_local_file(
            asset,
            local_file,
            locators.unwrap_or_default(),
            now_ms(),
        )
    })
    .await
}

#[tauri::command]
pub async fn sync_v2_list_rejected_ops(
    app: tauri::AppHandle,
    peer_device_id: Option<String>,
) -> Result<Vec<RejectedOpRecord>, String> {
    with_store(app, move |store| store.list_rejected_ops(peer_device_id.as_deref())).await
}

#[tauri::command]
pub async fn sync_v2_clear_rejected_ops(
    app: tauri::AppHandle,
    peer_device_id: Option<String>,
) -> Result<(), String> {
    with_store(app, move |store| store.clear_rejected_ops(peer_device_id.as_deref())).await
}

#[tauri::command]
pub async fn sync_v2_read_dirty_hydration_categories(
    app: tauri::AppHandle,
) -> Result<Vec<DirtyCategoryRevision>, String> {
    with_store(app, |store| store.read_dirty_hydration_categories()).await
}

#[tauri::command]
pub async fn sync_v2_mark_category_hydrated(
    app: tauri::AppHandle,
    category: String,
    revision: i64,
) -> Result<(), String> {
    with_store(app, move |store| store.mark_category_hydrated(&category, revision)).await
}

#[tauri::command]
pub async fn sync_v2_count_pending_changes(
    app: tauri::AppHandle,
    peer_device_id: Option<String>,
) -> Result<u32, String> {
    with_store(app, move |store| store.count_pending_changes(peer_device_id.as_deref())).await
}

#[tauri::command]
pub async fn sync_v2_read_clear_markers(
    app: tauri::AppHandle,
) -> Result<Vec<ClearMarkerRecord>, String> {
    with_store(app, |store| store.read_clear_markers()).await
}

#[tauri::command]
pub async fn sync_v2_read_progress_updated_since(
    app: tauri::AppHandle,
    since_ms: i64,
) -> Result<Vec<ProgressRecord>, String> {
    with_store(app, move |store| store.read_progress_updated_since(since_ms)).await
}

#[tauri::command]
pub async fn sync_v2_upsert_local_locators(
    app: tauri::AppHandle,
    locators: Vec<LocalLocatorInput>,
) -> Result<(), String> {
    with_store(app, move |store| store.upsert_local_locators(locators)).await
}

#[tauri::command]
pub async fn sync_v2_get_local_locators(
    app: tauri::AppHandle,
    portable_keys: Vec<String>,
) -> Result<std::collections::HashMap<String, String>, String> {
    with_store(app, move |store| store.get_local_locators(&portable_keys)).await
}

#[tauri::command]
pub async fn sync_v2_get_meta_value(
    app: tauri::AppHandle,
    key: String,
) -> Result<Option<String>, String> {
    with_store(app, move |store| store.get_meta_value(&key)).await
}

#[tauri::command]
pub async fn sync_v2_set_meta_value(
    app: tauri::AppHandle,
    key: String,
    value: String,
) -> Result<(), String> {
    with_store(app, move |store| store.set_meta_value(&key, &value)).await
}

#[tauri::command]
pub async fn sync_v2_touch_device_sync(
    app: tauri::AppHandle,
    device_id: String,
) -> Result<(), String> {
    with_store(app, move |store| store.touch_device_sync(&device_id, now_ms())).await
}

#[tauri::command]
pub async fn sync_v2_set_device_asset_share_mode(
    app: tauri::AppHandle,
    device_id: String,
    mode: String,
) -> Result<(), String> {
    with_store(app, move |store| store.set_device_asset_share_mode(&device_id, &mode)).await
}

#[tauri::command]
pub async fn sync_v2_set_peer_shared_asset(
    app: tauri::AppHandle,
    peer_device_id: String,
    media_key: String,
    shared: bool,
) -> Result<(), String> {
    with_store(app, move |store| {
        store.set_peer_shared_asset(&peer_device_id, &media_key, shared, now_ms())
    })
    .await
}

#[tauri::command]
pub async fn sync_v2_list_peer_shared_assets(
    app: tauri::AppHandle,
    peer_device_id: String,
) -> Result<Vec<String>, String> {
    with_store(app, move |store| store.list_peer_shared_assets(&peer_device_id)).await
}

#[tauri::command]
pub async fn sync_v2_upsert_provider_state(
    app: tauri::AppHandle,
    input: ProviderStateInput,
) -> Result<String, String> {
    with_store(app, move |store| store.upsert_provider_state(input, now_ms())).await
}

#[tauri::command]
pub async fn sync_v2_read_provider_sources(
    app: tauri::AppHandle,
) -> Result<Vec<ProviderSourceRecord>, String> {
    with_store(app, |store| store.read_provider_sources()).await
}

#[tauri::command]
pub async fn sync_v2_read_provider_states(
    app: tauri::AppHandle,
) -> Result<Vec<ProviderStateRecord>, String> {
    with_store(app, |store| store.read_provider_states()).await
}

#[tauri::command]
pub async fn sync_v2_upsert_device(
    app: tauri::AppHandle,
    input: DeviceInput,
) -> Result<(), String> {
    with_store(app, move |store| store.upsert_device(input)).await
}

#[tauri::command]
pub async fn sync_v2_get_device(
    app: tauri::AppHandle,
    device_id: String,
) -> Result<Option<DeviceRecord>, String> {
    with_store(app, move |store| store.get_device(&device_id)).await
}

#[tauri::command]
pub async fn sync_v2_list_devices(app: tauri::AppHandle) -> Result<Vec<DeviceRecord>, String> {
    with_store(app, |store| store.list_devices()).await
}

#[tauri::command]
pub async fn sync_v2_remove_device(
    app: tauri::AppHandle,
    device_id: String,
) -> Result<(), String> {
    with_store(app, move |store| store.remove_device(&device_id)).await
}

#[tauri::command]
pub async fn sync_v2_touch_device_contact(
    app: tauri::AppHandle,
    device_id: String,
) -> Result<(), String> {
    with_store(app, move |store| store.touch_device_contact(&device_id, now_ms())).await
}

#[tauri::command]
pub async fn sync_v2_get_peer_state(
    app: tauri::AppHandle,
    peer_device_id: String,
    category: String,
) -> Result<Option<PeerStateRecord>, String> {
    with_store(app, move |store| store.get_peer_state(&peer_device_id, &category)).await
}

#[tauri::command]
pub async fn sync_v2_set_peer_receive_state(
    app: tauri::AppHandle,
    peer_device_id: String,
    category: String,
    db_generation: Option<String>,
    receive_cursor: i64,
) -> Result<(), String> {
    with_store(app, move |store| {
        store.set_peer_receive_state(
            &peer_device_id,
            &category,
            db_generation.as_deref(),
            receive_cursor,
            now_ms(),
        )
    })
    .await
}

#[tauri::command]
pub async fn sync_v2_export_backup_rows(
    app: tauri::AppHandle,
    tables: Vec<String>,
) -> Result<vega_sync_store::backup::BackupRows, String> {
    with_store(app, move |store| store.export_backup_rows(&tables)).await
}

#[tauri::command]
pub async fn sync_v2_reset_for_backup_restore(
    app: tauri::AppHandle,
    rows: vega_sync_store::backup::BackupRows,
    rotate: bool,
    replace: Vec<String>,
) -> Result<StoreMeta, String> {
    crate::sync_lan::with_lan_stopped(app.clone(), with_store(app, move |store| {
        let ids = store.list_devices()?.into_iter().map(|d| d.device_id).collect::<Vec<_>>();
        let meta = store.restore_backup_rows(rows, rotate, &replace)?;
        if rotate {
            if let Err(err) = crate::sync_lan::delete_pair_keys(&ids) {
                return Err(format!(
                    "Backup restored, but clearing old pairing keys failed ({err}). Repair by unpairing stale devices or checking the system credential store."
                ));
            }
        }
        Ok(meta)
    })).await
}

#[tauri::command]
pub async fn sync_v2_erase_all_data(app: tauri::AppHandle) -> Result<StoreMeta, String> {
    crate::sync_lan::with_lan_stopped(app.clone(), with_store(app, |store| {
        let ids = store.list_devices()?.into_iter().map(|d| d.device_id).collect::<Vec<_>>();
        let meta = store.erase_all_data()?;
        crate::sync_lan::delete_pair_keys(&ids)?;
        Ok(meta)
    })).await
}

#[tauri::command]
pub async fn sync_v2_get_asset_with_local_file(
    app: tauri::AppHandle,
    media_key: String,
) -> Result<Option<AssetWithLocalFile>, String> {
    with_store(app, move |store| store.get_asset_with_local_file(&media_key)).await
}

#[tauri::command]
pub async fn sync_v2_list_subtitles_for_asset(
    app: tauri::AppHandle,
    parent_media_key: String,
) -> Result<Vec<AssetWithLocalFile>, String> {
    with_store(app, move |store| store.list_subtitles_for_asset(&parent_media_key)).await
}

#[tauri::command]
pub async fn sync_v2_find_local_file_by_digest(
    app: tauri::AppHandle,
    digest_sha256: String,
) -> Result<Option<AssetWithLocalFile>, String> {
    with_store(app, move |store| store.find_local_file_by_digest(&digest_sha256)).await
}

#[tauri::command]
pub async fn sync_v2_update_asset_local_digest(
    app: tauri::AppHandle,
    media_key: String,
    digest_sha256: String,
    total_bytes: i64,
    verified_at_ms: i64,
) -> Result<(), String> {
    with_store(app, move |store| {
        store.update_asset_local_digest(&media_key, &digest_sha256, total_bytes, verified_at_ms)
    })
    .await
}

#[tauri::command]
pub async fn sync_v2_upsert_transfer(
    app: tauri::AppHandle,
    input: TransferInput,
) -> Result<TransferRecord, String> {
    with_store(app, move |store| store.upsert_transfer(input)).await
}

#[tauri::command]
pub async fn sync_v2_get_transfer(
    app: tauri::AppHandle,
    transfer_id: String,
) -> Result<Option<TransferRecord>, String> {
    with_store(app, move |store| store.get_transfer(&transfer_id)).await
}

#[tauri::command]
pub async fn sync_v2_list_transfers(
    app: tauri::AppHandle,
    peer_device_id: Option<String>,
    states: Option<Vec<String>>,
) -> Result<Vec<TransferRecord>, String> {
    with_store(app, move |store| {
        store.list_transfers(peer_device_id.as_deref(), states.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn sync_v2_delete_transfer(
    app: tauri::AppHandle,
    transfer_id: String,
) -> Result<(), String> {
    with_store(app, move |store| store.delete_transfer(&transfer_id)).await
}

#[tauri::command]
pub async fn sync_v2_record_verified_range(
    app: tauri::AppHandle,
    input: VerifiedRangeInput,
) -> Result<i64, String> {
    with_store(app, move |store| store.record_verified_range(input)).await
}

#[tauri::command]
pub async fn sync_v2_list_verified_ranges(
    app: tauri::AppHandle,
    transfer_id: String,
) -> Result<Vec<VerifiedRangeRecord>, String> {
    with_store(app, move |store| store.list_verified_ranges(&transfer_id)).await
}

#[tauri::command]
pub async fn sync_v2_clear_verified_ranges(
    app: tauri::AppHandle,
    transfer_id: String,
) -> Result<(), String> {
    with_store(app, move |store| store.clear_verified_ranges(&transfer_id, now_ms())).await
}

#[tauri::command]
pub async fn sync_v2_add_network_usage(
    app: tauri::AppHandle,
    input: NetworkUsageInput,
) -> Result<NetworkUsageRecord, String> {
    with_store(app, move |store| store.add_network_usage(input)).await
}

#[tauri::command]
pub async fn sync_v2_list_network_usage(
    app: tauri::AppHandle,
    period_key: Option<String>,
) -> Result<Vec<NetworkUsageRecord>, String> {
    with_store(app, move |store| store.list_network_usage(period_key.as_deref())).await
}
