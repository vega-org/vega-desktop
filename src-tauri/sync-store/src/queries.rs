use crate::wire_privacy::{portable, wire_change};
use rusqlite::{params, OptionalExtension, Row};
use std::collections::HashMap;

use crate::mutations::membership_entity_key;
use crate::schema::SCHEMA_VERSION;
use crate::types::{
    AssetRecord, AssetWithLocalFile, ChangePage, CollectionRecord, ContinueWatchingRecord,
    DeviceRecord, FeedCatalogRecord, FeedSettingsRecord, HistoryCursor, HistoryPageOptions,
    HistoryRecord, LibraryCounts, LocalFileRecord, MigrationStateRecord, NetworkUsageRecord,
    PageResult, PeerStateRecord, ProgressRecord, ProviderSourceRecord, ProviderStateRecord,
    SnapshotPage, StoreMeta, SyncChange, TransferRecord, VerifiedRangeRecord, WatchlistCursor,
    WatchlistRecord,
};
use crate::SyncStore;

pub const DEFAULT_PAGE_SIZE: u32 = 250;
pub const DEFAULT_MAX_BATCH_BYTES: usize = 262_144;

fn clamp_page_size(limit: Option<u32>) -> u32 {
    limit.unwrap_or(DEFAULT_PAGE_SIZE).clamp(1, DEFAULT_PAGE_SIZE)
}

fn read_history_row(row: &Row<'_>) -> rusqlite::Result<HistoryRecord> {
    Ok(HistoryRecord {
        entry_key: row.get(0)?,
        title_key: row.get(1)?,
        playable_key: row.get(2)?,
        provider: row.get(3)?,
        link: row.get(4)?,
        title: row.get(5)?,
        poster: row.get(6)?,
        background: row.get(7)?,
        episode_title: row.get(8)?,
        season_title: row.get(9)?,
        episode_json: row.get(10)?,
        media_type: row.get(11)?,
        is_series: row.get::<_, i32>(12)? != 0,
        playback_rate: row.get(13)?,
        last_played_ms: row.get(14)?,
        visible: row.get::<_, i32>(15)? != 0,
        progress_only: row.get::<_, i32>(16)? != 0,
        version_hlc: row.get(17)?,
        position_ms: row.get(18)?,
        duration_ms: row.get(19)?,
        completed: row.get::<_, Option<i32>>(20)?.map(|v| v != 0),
    })
}

fn read_progress_row(row: &Row<'_>) -> rusqlite::Result<ProgressRecord> {
    Ok(ProgressRecord {
        playable_key: row.get(0)?,
        title_key: row.get(1)?,
        provider: row.get(2)?,
        position_ms: row.get(3)?,
        duration_ms: row.get(4)?,
        completed: row.get::<_, i32>(5)? != 0,
        session_id: row.get(6)?,
        session_started_hlc: row.get(7)?,
        last_played_ms: row.get(8)?,
        version_hlc: row.get(9)?,
    })
}

fn read_collection_row(row: &Row<'_>) -> rusqlite::Result<CollectionRecord> {
    Ok(CollectionRecord {
        id: row.get(0)?,
        name: row.get(1)?,
        icon: row.get(2)?,
        color: row.get(3)?,
        created_at_ms: row.get(4)?,
        updated_at_ms: row.get(5)?,
        version_hlc: row.get(6)?,
    })
}

fn read_asset_with_local_row(row: &Row<'_>) -> rusqlite::Result<AssetWithLocalFile> {
    let asset = AssetRecord {
        media_key: row.get(0)?,
        asset_id: row.get(1)?,
        title: row.get(2)?,
        show_name: row.get(3)?,
        episode_name: row.get(4)?,
        season_title: row.get(5)?,
        media_type: row.get(6)?,
        is_subtitle: row.get::<_, i32>(7)? != 0,
        imdb_id: row.get(8)?,
        poster: row.get(9)?,
        background: row.get(10)?,
        synopsis: row.get(11)?,
        provider: row.get(12)?,
        info_url: row.get(13)?,
        source_link: row.get(14)?,
        suggested_file_name: row.get(15)?,
        digest_sha256: row.get(16)?,
        total_bytes: row.get(17)?,
        variant: row.get(18)?,
        subtitle_parent_key: row.get(19)?,
        skip_json: row.get(20)?,
        completed_at_ms: row.get(21)?,
        updated_at_ms: row.get(22)?,
        version_hlc: row.get(23)?,
    };
    let local_uri: Option<String> = row.get(24)?;
    let local_file = local_uri.map(|uri| LocalFileRecord {
        media_key: asset.media_key.clone(),
        local_uri: uri,
        display_file_name: row.get(25).unwrap_or(None),
        availability: row.get(26).unwrap_or_else(|_| "available".into()),
        suppressed_auto_download: row.get::<_, Option<i32>>(27).unwrap_or(None).unwrap_or(0) != 0,
        verified_at_ms: row.get(28).unwrap_or(None),
        updated_at_ms: row.get::<_, Option<i64>>(29).unwrap_or(None).unwrap_or(0),
    });
    Ok(AssetWithLocalFile { asset, local_file })
}

fn sub_cursor<'a>(cursor: &'a str, prefix: &str) -> Option<&'a str> {
    if cursor.is_empty() || cursor < prefix {
        Some("")
    } else if let Some(rest) = cursor.strip_prefix(prefix) {
        Some(rest)
    } else {
        None
    }
}

fn read_transfer_row(row: &Row<'_>) -> rusqlite::Result<TransferRecord> {
    Ok(TransferRecord {
        transfer_id: row.get(0)?,
        peer_device_id: row.get(1)?,
        media_key: row.get(2)?,
        digest_sha256: row.get(3)?,
        direction: row.get(4)?,
        destination_uri: row.get(5)?,
        temp_uri: row.get(6)?,
        total_bytes: row.get(7)?,
        verified_bytes: row.get(8)?,
        state: row.get(9)?,
        pause_reason: row.get(10)?,
        attempts: row.get(11)?,
        initiation_mode: row.get::<_, Option<String>>(12)?.unwrap_or_else(|| "manual".into()),
        user_intent: row.get::<_, Option<String>>(13)?.unwrap_or_else(|| "active".into()),
        source_fingerprint: row.get(14)?,
        receipt_json: row.get(15)?,
        download_root: row.get(16)?,
        updated_at_ms: row.get(17)?,
    })
}

const TRANSFER_COLS: &str =
    "transfer_id, peer_device_id, media_key, digest_sha256, direction,
     destination_uri, temp_uri, total_bytes, verified_bytes, state,
     pause_reason, attempts, initiation_mode, user_intent,
     source_fingerprint, receipt_json, download_root, updated_at_ms";

const ASSET_WITH_LOCAL_COLS: &str =
    "a.media_key, a.asset_id, a.title, a.show_name, a.episode_name, a.season_title,
     a.media_type, a.is_subtitle, a.imdb_id, a.poster, a.background, a.synopsis,
     a.provider, a.info_url, a.source_link, a.suggested_file_name, a.digest_sha256,
     a.total_bytes, a.variant, a.subtitle_parent_key, a.skip_json,
     a.completed_at_ms, a.updated_at_ms, a.version_hlc,
     l.local_uri, l.display_file_name, l.availability,
     l.suppressed_auto_download, l.verified_at_ms, l.updated_at_ms";

fn read_device_row(row: &Row<'_>) -> rusqlite::Result<DeviceRecord> {
    let categories_json: String = row.get(4)?;
    let allowed_categories =
        serde_json::from_str::<Vec<String>>(&categories_json).unwrap_or_default();
    Ok(DeviceRecord {
        device_id: row.get(0)?,
        display_name: row.get(1)?,
        public_identity: row.get(2)?,
        pairing_state: row.get(3)?,
        allowed_categories,
        last_contact_ms: row.get(5)?,
        last_sync_ms: row.get(6)?,
        asset_share_mode: row.get::<_, Option<String>>(7)?.unwrap_or_else(|| "selected".into()),
        created_at_ms: row.get(8)?,
    })
}

const DEVICE_COLS: &str =
    "device_id, display_name, public_identity, pairing_state,
     allowed_categories_json, last_contact_ms, last_sync_ms, asset_share_mode, created_at_ms";

fn snapshot_op(
    category: &str,
    entity_kind: &str,
    op_type: &str,
    entity_key: String,
    version_hlc: String,
    payload: serde_json::Value,
    created_at_ms: i64,
    cursor_key: String,
) -> (String, SyncChange) {
    let op_id = format!("snap:{entity_kind}:{op_type}:{entity_key}:{version_hlc}");
    (
        cursor_key,
        SyncChange {
            seq: None,
            op_id,
            category: category.into(),
            entity_kind: entity_kind.into(),
            entity_key,
            op_type: op_type.into(),
            version_hlc,
            payload_json: payload.to_string(),
            created_at_ms,
        },
    )
}

struct SnapshotAccumulator {
    items: Vec<SyncChange>,
    last_cursor: Option<String>,
    bytes_used: usize,
    has_more: bool,
    limit: usize,
    budget: usize,
}

impl SnapshotAccumulator {
    fn new(limit: usize, budget: usize) -> Self {
        Self {
            items: Vec::new(),
            last_cursor: None,
            bytes_used: 0,
            has_more: false,
            limit,
            budget,
        }
    }

    fn remaining_limit(&self) -> i64 {
        (self.limit.saturating_sub(self.items.len()) + 1) as i64
    }

    fn emit(&mut self, entries: Vec<(String, SyncChange)>) -> Result<(), String> {
        for (cursor_key, item) in entries {
            if self.items.len() >= self.limit {
                self.has_more = true;
                return Ok(());
            }
            let wired = wire_change(item);
            let serialized_bytes = serde_json::to_string(&wired)
                .map_err(|e| e.to_string())?
                .len()
                + 1;
            if serialized_bytes > self.budget {
                return Err("Sync record exceeds the page byte limit".into());
            }
            if !self.items.is_empty() && self.bytes_used + serialized_bytes > self.budget {
                self.has_more = true;
                return Ok(());
            }
            self.bytes_used += serialized_bytes;
            self.last_cursor = Some(cursor_key);
            self.items.push(wired);
        }
        Ok(())
    }
}

impl SyncStore {
    pub fn get_meta(&self) -> Result<StoreMeta, String> {
        let get = |key: &str| -> Result<String, String> {
            self.conn
                .query_row("SELECT value FROM meta WHERE key = ?1", [key], |row| row.get(0))
                .map_err(|e| e.to_string())
        };
        Ok(StoreMeta {
            schema_version: SCHEMA_VERSION,
            installation_id: get("installation_id")?,
            db_generation: get("db_generation")?,
            hlc_physical_ms: get("hlc_physical_ms")?.parse::<i64>().map_err(|e| e.to_string())?,
            hlc_logical: get("hlc_logical")?.parse::<u16>().map_err(|e| e.to_string())?,
        })
    }

    pub fn read_history_page(&self, options: HistoryPageOptions) -> Result<PageResult<HistoryRecord>, String> {
        let limit = clamp_page_size(options.limit);
        let fetch_limit = limit + 1;
        let mut conditions = Vec::new();
        if !options.include_hidden {
            conditions.push("h.visible = 1");
        }
        if !options.include_progress_only {
            conditions.push("h.progress_only = 0");
        }
        if options.after.is_some() {
            conditions.push("(h.last_played_ms, h.entry_key) < (?2, ?3)");
        }
        let where_clause = if conditions.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", conditions.join(" AND "))
        };
        let sql = format!(
            "SELECT h.entry_key, h.title_key, h.playable_key, h.provider, h.link, h.title,
                    h.poster, h.background, h.episode_title, h.season_title, h.episode_json,
                    h.media_type, h.is_series, h.playback_rate, h.last_played_ms, h.visible,
                    h.progress_only, h.version_hlc, p.position_ms, p.duration_ms, p.completed
             FROM history h
             LEFT JOIN progress p ON p.playable_key = h.playable_key
             {where_clause}
             ORDER BY h.last_played_ms DESC, h.entry_key DESC
             LIMIT ?1"
        );
        let mut stmt = self.conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mut items: Vec<HistoryRecord> = match options.after {
            Some(HistoryCursor {
                last_played_ms,
                entry_key,
            }) => stmt
                .query_map(params![fetch_limit, last_played_ms, entry_key], read_history_row)
                .map_err(|e| e.to_string())?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|e| e.to_string())?,
            None => stmt
                .query_map([fetch_limit], read_history_row)
                .map_err(|e| e.to_string())?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|e| e.to_string())?,
        };
        let has_more = items.len() > limit as usize;
        if has_more {
            items.truncate(limit as usize);
        }
        Ok(PageResult { items, has_more })
    }

    pub fn read_continue_watching(&self, limit: u32) -> Result<Vec<ContinueWatchingRecord>, String> {
        let clamped = limit.clamp(1, DEFAULT_PAGE_SIZE);
        let mut stmt = self
            .conn
            .prepare(
                "WITH ranked AS (
                    SELECT h.entry_key, h.title_key, h.playable_key, h.provider, h.link, h.title,
                           h.poster, h.background, h.episode_title, h.season_title, h.episode_json,
                           h.media_type, h.is_series, h.playback_rate, h.last_played_ms, h.visible,
                           h.progress_only, h.version_hlc, p.position_ms, p.duration_ms, p.completed,
                           ROW_NUMBER() OVER (
                               PARTITION BY h.title_key
                               ORDER BY h.last_played_ms DESC, h.entry_key DESC
                           ) AS rn
                    FROM history h
                    LEFT JOIN progress p ON p.playable_key = h.playable_key
                    WHERE h.visible = 1 AND h.progress_only = 0
                )
                SELECT entry_key, title_key, playable_key, provider, link, title,
                       poster, background, episode_title, season_title, episode_json,
                       media_type, is_series, playback_rate, last_played_ms, visible,
                       progress_only, version_hlc, position_ms, duration_ms, completed
                FROM ranked
                WHERE rn = 1
                ORDER BY last_played_ms DESC, entry_key DESC
                LIMIT ?1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([clamped], read_history_row)
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    pub fn read_collections(&self) -> Result<Vec<CollectionRecord>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, name, icon, color, created_at_ms, updated_at_ms, version_hlc
                 FROM collections
                 ORDER BY created_at_ms ASC, id ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], read_collection_row)
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string());
        rows
    }

    pub fn read_watchlist_page(
        &self,
        after: Option<WatchlistCursor>,
        limit: Option<u32>,
        collection_id: Option<&str>,
    ) -> Result<PageResult<WatchlistRecord>, String> {
        let limit = clamp_page_size(limit);
        let fetch_limit = limit + 1;
        let mut rows: Vec<WatchlistRecord> = match (collection_id, after) {
            (Some(cid), Some(cursor)) => {
                let mut stmt = self
                    .conn
                    .prepare(
                        "SELECT w.link, w.title, w.poster, w.provider, w.external_item_json,
                                w.updated_at_ms, w.version_hlc
                         FROM watchlist w
                         INNER JOIN memberships m ON m.watchlist_link = w.link AND m.collection_id = ?1
                         WHERE (w.updated_at_ms, w.link) < (?2, ?3)
                         ORDER BY w.updated_at_ms DESC, w.link DESC
                         LIMIT ?4",
                    )
                    .map_err(|e| e.to_string())?;
                let mapped = stmt
                    .query_map(params![cid, cursor.updated_at_ms, cursor.link, fetch_limit], |row| {
                        Ok(WatchlistRecord {
                            link: row.get(0)?,
                            title: row.get(1)?,
                            poster: row.get(2)?,
                            provider: row.get(3)?,
                            external_item_json: row.get(4)?,
                            updated_at_ms: row.get(5)?,
                            version_hlc: row.get(6)?,
                            collection_ids: Vec::new(),
                        })
                    })
                    .map_err(|e| e.to_string())?;
                mapped.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?
            }
            (Some(cid), None) => {
                let mut stmt = self
                    .conn
                    .prepare(
                        "SELECT w.link, w.title, w.poster, w.provider, w.external_item_json,
                                w.updated_at_ms, w.version_hlc
                         FROM watchlist w
                         INNER JOIN memberships m ON m.watchlist_link = w.link AND m.collection_id = ?1
                         ORDER BY w.updated_at_ms DESC, w.link DESC
                         LIMIT ?2",
                    )
                    .map_err(|e| e.to_string())?;
                let mapped = stmt
                    .query_map(params![cid, fetch_limit], |row| {
                        Ok(WatchlistRecord {
                            link: row.get(0)?,
                            title: row.get(1)?,
                            poster: row.get(2)?,
                            provider: row.get(3)?,
                            external_item_json: row.get(4)?,
                            updated_at_ms: row.get(5)?,
                            version_hlc: row.get(6)?,
                            collection_ids: Vec::new(),
                        })
                    })
                    .map_err(|e| e.to_string())?;
                mapped.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?
            }
            (None, Some(cursor)) => {
                let mut stmt = self
                    .conn
                    .prepare(
                        "SELECT link, title, poster, provider, external_item_json,
                                updated_at_ms, version_hlc
                         FROM watchlist
                         WHERE (updated_at_ms, link) < (?1, ?2)
                         ORDER BY updated_at_ms DESC, link DESC
                         LIMIT ?3",
                    )
                    .map_err(|e| e.to_string())?;
                let mapped = stmt
                    .query_map(params![cursor.updated_at_ms, cursor.link, fetch_limit], |row| {
                        Ok(WatchlistRecord {
                            link: row.get(0)?,
                            title: row.get(1)?,
                            poster: row.get(2)?,
                            provider: row.get(3)?,
                            external_item_json: row.get(4)?,
                            updated_at_ms: row.get(5)?,
                            version_hlc: row.get(6)?,
                            collection_ids: Vec::new(),
                        })
                    })
                    .map_err(|e| e.to_string())?;
                mapped.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?
            }
            (None, None) => {
                let mut stmt = self
                    .conn
                    .prepare(
                        "SELECT link, title, poster, provider, external_item_json,
                                updated_at_ms, version_hlc
                         FROM watchlist
                         ORDER BY updated_at_ms DESC, link DESC
                         LIMIT ?1",
                    )
                    .map_err(|e| e.to_string())?;
                let mapped = stmt
                    .query_map([fetch_limit], |row| {
                        Ok(WatchlistRecord {
                            link: row.get(0)?,
                            title: row.get(1)?,
                            poster: row.get(2)?,
                            provider: row.get(3)?,
                            external_item_json: row.get(4)?,
                            updated_at_ms: row.get(5)?,
                            version_hlc: row.get(6)?,
                            collection_ids: Vec::new(),
                        })
                    })
                    .map_err(|e| e.to_string())?;
                mapped.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?
            }
        };

        let has_more = rows.len() > limit as usize;
        if has_more {
            rows.truncate(limit as usize);
        }

        if !rows.is_empty() {
            let mut mem_map: HashMap<String, Vec<String>> = HashMap::new();
            let mut mem_stmt = self
                .conn
                .prepare(
                    "SELECT collection_id FROM memberships WHERE watchlist_link = ?1 ORDER BY collection_id ASC",
                )
                .map_err(|e| e.to_string())?;
            for item in &rows {
                let ids = mem_stmt
                    .query_map([&item.link], |r| r.get::<_, String>(0))
                    .map_err(|e| e.to_string())?
                    .collect::<rusqlite::Result<Vec<_>>>()
                    .map_err(|e| e.to_string())?;
                mem_map.insert(item.link.clone(), ids);
            }
            for item in &mut rows {
                if let Some(ids) = mem_map.remove(&item.link) {
                    item.collection_ids = ids;
                }
            }
        }

        Ok(PageResult {
            items: rows,
            has_more,
        })
    }

    pub fn read_progress_for_keys(&self, playable_keys: &[String]) -> Result<Vec<ProgressRecord>, String> {
        let mut out = Vec::new();
        let mut stmt = self
            .conn
            .prepare(
                "SELECT playable_key, title_key, provider, position_ms, duration_ms,
                        completed, session_id, session_started_hlc, last_played_ms, version_hlc
                 FROM progress WHERE playable_key = ?1",
            )
            .map_err(|e| e.to_string())?;
        for key in playable_keys {
            if let Some(record) = stmt
                .query_row([key], read_progress_row)
                .optional()
                .map_err(|e| e.to_string())?
            {
                out.push(record);
            }
        }
        Ok(out)
    }

    pub fn read_progress_page(
        &self,
        after_key: Option<&str>,
        limit: Option<u32>,
    ) -> Result<PageResult<ProgressRecord>, String> {
        let limit = clamp_page_size(limit);
        let fetch_limit = limit + 1;
        let mut items = match after_key {
            Some(key) => {
                let mut stmt = self
                    .conn
                    .prepare(
                        "SELECT playable_key, title_key, provider, position_ms, duration_ms,
                                completed, session_id, session_started_hlc, last_played_ms, version_hlc
                         FROM progress WHERE playable_key > ?1
                         ORDER BY playable_key ASC LIMIT ?2",
                    )
                    .map_err(|e| e.to_string())?;
                let mapped = stmt
                    .query_map(params![key, fetch_limit], read_progress_row)
                    .map_err(|e| e.to_string())?;
                mapped.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?
            }
            None => {
                let mut stmt = self
                    .conn
                    .prepare(
                        "SELECT playable_key, title_key, provider, position_ms, duration_ms,
                                completed, session_id, session_started_hlc, last_played_ms, version_hlc
                         FROM progress ORDER BY playable_key ASC LIMIT ?1",
                    )
                    .map_err(|e| e.to_string())?;
                let mapped = stmt
                    .query_map([fetch_limit], read_progress_row)
                    .map_err(|e| e.to_string())?;
                mapped.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?
            }
        };
        let has_more = items.len() > limit as usize;
        if has_more {
            items.truncate(limit as usize);
        }
        Ok(PageResult { items, has_more })
    }

    pub fn read_assets_page(
        &self,
        after_key: Option<&str>,
        limit: Option<u32>,
    ) -> Result<PageResult<AssetWithLocalFile>, String> {
        let limit = clamp_page_size(limit);
        let fetch_limit = limit + 1;
        let select_cols = "a.media_key, a.asset_id, a.title, a.show_name, a.episode_name, a.season_title,
                           a.media_type, a.is_subtitle, a.imdb_id, a.poster, a.background, a.synopsis,
                           a.provider, a.info_url, a.source_link, a.suggested_file_name, a.digest_sha256,
                           a.total_bytes, a.variant, a.subtitle_parent_key, a.skip_json,
                           a.completed_at_ms, a.updated_at_ms, a.version_hlc,
                           l.local_uri, l.display_file_name, l.availability,
                           l.suppressed_auto_download, l.verified_at_ms, l.updated_at_ms";
        let mut items = match after_key {
            Some(key) => {
                let sql = format!(
                    "SELECT {select_cols} FROM assets a
                     LEFT JOIN local_files l ON l.media_key = a.media_key
                     WHERE a.media_key > ?1 ORDER BY a.media_key ASC LIMIT ?2"
                );
                let mut stmt = self.conn.prepare(&sql).map_err(|e| e.to_string())?;
                let mapped = stmt
                    .query_map(params![key, fetch_limit], read_asset_with_local_row)
                    .map_err(|e| e.to_string())?;
                mapped.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?
            }
            None => {
                let sql = format!(
                    "SELECT {select_cols} FROM assets a
                     LEFT JOIN local_files l ON l.media_key = a.media_key
                     ORDER BY a.media_key ASC LIMIT ?1"
                );
                let mut stmt = self.conn.prepare(&sql).map_err(|e| e.to_string())?;
                let mapped = stmt
                    .query_map([fetch_limit], read_asset_with_local_row)
                    .map_err(|e| e.to_string())?;
                mapped.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?
            }
        };
        let has_more = items.len() > limit as usize;
        if has_more {
            items.truncate(limit as usize);
        }
        Ok(PageResult { items, has_more })
    }

    pub fn get_category_latest_seq(&self, category: &str) -> Result<i64, String> {
        let from_state: Option<i64> = self
            .conn
            .query_row(
                "SELECT latest_seq FROM category_state WHERE category = ?1",
                [category],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let from_changes: i64 = self
            .conn
            .query_row(
                "SELECT COALESCE(MAX(seq), 0) FROM changes WHERE category = ?1",
                [category],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(from_state.unwrap_or(0).max(from_changes))
    }

    pub fn read_changes_since(
        &self,
        category: &str,
        after_seq: i64,
        limit: Option<u32>,
        max_bytes: Option<usize>,
    ) -> Result<ChangePage, String> {
        self.read_changes_since_filtered(category, after_seq, limit, max_bytes, None)
    }

    pub fn read_changes_since_for_peer(
        &self,
        peer_device_id: &str,
        category: &str,
        after_seq: i64,
        limit: Option<u32>,
        max_bytes: Option<usize>,
    ) -> Result<ChangePage, String> {
        self.read_changes_since_filtered(
            category,
            after_seq,
            limit,
            max_bytes,
            Some(peer_device_id),
        )
    }

    fn read_changes_since_filtered(
        &self,
        category: &str,
        after_seq: i64,
        limit: Option<u32>,
        max_bytes: Option<usize>,
        exclude_origin_peer: Option<&str>,
    ) -> Result<ChangePage, String> {
        let limit = clamp_page_size(limit);
        let budget = max_bytes
            .unwrap_or(DEFAULT_MAX_BATCH_BYTES)
            .clamp(1, DEFAULT_MAX_BATCH_BYTES);
        let (state_latest, compacted_through): (i64, i64) = self
            .conn
            .query_row(
                "SELECT latest_seq, compacted_through_seq FROM category_state WHERE category = ?1",
                [category],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .unwrap_or((0, 0));
        let max_change_seq: i64 = self
            .conn
            .query_row(
                "SELECT COALESCE(MAX(seq), 0) FROM changes WHERE category = ?1",
                [category],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        let latest_seq = state_latest.max(max_change_seq);
        if after_seq < compacted_through || after_seq > latest_seq {
            return Ok(ChangePage {
                changes: Vec::new(),
                next_cursor: latest_seq,
                has_more: false,
                baseline_required: true,
                latest_seq: Some(latest_seq),
            });
        }
        let mut stmt = self
            .conn
            .prepare(
                "SELECT seq, op_id, category, entity_kind, entity_key, op_type, version_hlc, payload_json, created_at_ms
                 FROM changes
                 WHERE category = ?1 AND seq > ?2
                   AND entity_kind <> 'provider_source'
                   AND (category <> 'providers' OR entity_kind = 'provider_state')
                   AND (?3 IS NULL OR origin_peer_id IS NULL OR origin_peer_id <> ?3)
                 ORDER BY seq ASC
                 LIMIT ?4",
            )
            .map_err(|e| e.to_string())?;
        let raw = stmt
            .query_map(params![category, after_seq, exclude_origin_peer, limit + 1], |row| {
                Ok(SyncChange {
                    seq: Some(row.get(0)?),
                    op_id: row.get(1)?,
                    category: row.get(2)?,
                    entity_kind: row.get(3)?,
                    entity_key: row.get(4)?,
                    op_type: row.get(5)?,
                    version_hlc: row.get(6)?,
                    payload_json: row.get(7)?,
                    created_at_ms: row.get(8)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?;

        let mut changes = Vec::new();
        let mut bytes_used = 1usize;
        let mut has_more = false;
        let mut next_cursor = after_seq;

        for (index, mut item) in raw.into_iter().enumerate() {
            if index >= limit as usize {
                has_more = true;
                break;
            }
            if item.entity_kind == "provider_state" {
                let state: crate::types::ProviderStateInput =
                    serde_json::from_str(&item.payload_json).map_err(|e| e.to_string())?;
                item.payload_json = serde_json::json!({
                    "sourceAuthor": state.source_author,
                    "providerValue": state.provider_value,
                    "installed": state.installed,
                    "updatedAtMs": state.updated_at_ms,
                }).to_string();
            }
            let seq = item.seq;
            let wired = wire_change(item);
            let serialized_bytes = serde_json::to_string(&wired)
                .map_err(|e| e.to_string())?
                .len()
                + 1;
            if serialized_bytes > budget {
                return Err("Sync record exceeds the page byte limit".into());
            }
            if !changes.is_empty() && bytes_used + serialized_bytes > budget {
                has_more = true;
                break;
            }
            bytes_used += serialized_bytes;
            if let Some(s) = seq {
                next_cursor = s;
            }
            changes.push(wired);
        }

        Ok(ChangePage {
            changes,
            next_cursor,
            has_more,
            baseline_required: false,
            latest_seq: Some(latest_seq),
        })
    }

    pub fn read_snapshot_page(
        &self,
        category: &str,
        after_key: Option<&str>,
        limit: Option<u32>,
        max_bytes: Option<usize>,
    ) -> Result<SnapshotPage, String> {
        let limit = clamp_page_size(limit) as usize;
        let budget = max_bytes
            .unwrap_or(DEFAULT_MAX_BATCH_BYTES)
            .clamp(1, DEFAULT_MAX_BATCH_BYTES);
        let meta = self.get_meta()?;
        let watermark_seq = self.get_category_latest_seq(category)?;

        let mut cursor = after_key.unwrap_or("");
        let resolved: String;
        if cursor.starts_with("portable:") {
            resolved = self.conn.query_row(
                "SELECT raw FROM private_snapshot_cursors WHERE category = ?1 AND token = ?2",
                params![category, cursor], |row| row.get(0),
            ).map_err(|_| "Unknown snapshot cursor".to_string())?;
            cursor = &resolved;
        }
        let mut acc = SnapshotAccumulator::new(limit, budget);

        match category {
            "history" => {
                if (cursor.is_empty() || cursor < "0:progress") && !acc.has_more {
                    let entry = self
                        .conn
                        .query_row(
                            "SELECT cleared_at_ms, version_hlc FROM clear_markers WHERE scope = 'progress'",
                            [],
                            |row| {
                                let cleared_at_ms: i64 = row.get(0)?;
                                let version_hlc: String = row.get(1)?;
                                let payload = serde_json::json!({
                                    "scope": "progress",
                                    "clearedAtMs": cleared_at_ms,
                                    "versionHlc": version_hlc,
                                });
                                Ok(snapshot_op(
                                    "history",
                                    "clear_marker",
                                    "clear",
                                    "progress".into(),
                                    version_hlc,
                                    payload,
                                    cleared_at_ms,
                                    "0:progress".into(),
                                ))
                            },
                        )
                        .optional()
                        .map_err(|e| e.to_string())?;
                    if let Some(op) = entry {
                        acc.emit(vec![op])?;
                    }
                }
                if let Some(sub) = sub_cursor(cursor, "1:") {
                    if !acc.has_more {
                        let fetch = acc.remaining_limit();
                        let mut stmt = self
                            .conn
                            .prepare(
                                "SELECT entity_kind, entity_key, deleted_at_ms, version_hlc
                                 FROM deletions
                                 WHERE entity_kind IN ('history', 'progress')
                                   AND (entity_kind || ':' || entity_key) > ?1
                                 ORDER BY (entity_kind || ':' || entity_key) ASC
                                 LIMIT ?2",
                            )
                            .map_err(|e| e.to_string())?;
                        let rows = stmt
                            .query_map(params![sub, fetch], |row| {
                                let kind: String = row.get(0)?;
                                let key: String = row.get(1)?;
                                let deleted_at_ms: i64 = row.get(2)?;
                                let version_hlc: String = row.get(3)?;
                                let cursor_key = format!("1:{kind}:{key}");
                                let payload = serde_json::json!({
                                    "deletedAtMs": deleted_at_ms,
                                    "versionHlc": version_hlc,
                                });
                                Ok(snapshot_op(
                                    "history",
                                    &kind,
                                    "delete",
                                    key,
                                    version_hlc,
                                    payload,
                                    deleted_at_ms,
                                    cursor_key,
                                ))
                            })
                            .map_err(|e| e.to_string())?
                            .collect::<rusqlite::Result<Vec<_>>>()
                            .map_err(|e| e.to_string())?;
                        acc.emit(rows)?;
                    }
                }
                if let Some(sub) = sub_cursor(cursor, "2:") {
                    if !acc.has_more {
                        let fetch = acc.remaining_limit();
                        let mut stmt = self
                            .conn
                            .prepare(
                                "SELECT entry_key, title_key, playable_key, provider, link, title,
                                        poster, background, episode_title, season_title, episode_json,
                                        media_type, is_series, playback_rate, last_played_ms, visible,
                                        progress_only, version_hlc
                                 FROM history WHERE entry_key > ?1
                                 ORDER BY entry_key ASC LIMIT ?2",
                            )
                            .map_err(|e| e.to_string())?;
                        let rows = stmt
                            .query_map(params![sub, fetch], |row| {
                                let entry_key: String = row.get(0)?;
                                let version_hlc: String = row.get(17)?;
                                let last_played_ms: i64 = row.get(14)?;
                                let cursor_key = format!("2:{entry_key}");
                                let payload = serde_json::json!({
                                    "entryKey": entry_key,
                                    "titleKey": row.get::<_, String>(1)?,
                                    "playableKey": row.get::<_, String>(2)?,
                                    "provider": row.get::<_, String>(3)?,
                                    "link": row.get::<_, String>(4)?,
                                    "title": row.get::<_, String>(5)?,
                                    "poster": row.get::<_, Option<String>>(6)?,
                                    "background": row.get::<_, Option<String>>(7)?,
                                    "episodeTitle": row.get::<_, Option<String>>(8)?,
                                    "seasonTitle": row.get::<_, Option<String>>(9)?,
                                    "episodeJson": row.get::<_, Option<String>>(10)?,
                                    "mediaType": row.get::<_, Option<String>>(11)?,
                                    "isSeries": row.get::<_, i32>(12)? != 0,
                                    "playbackRate": row.get::<_, Option<f64>>(13)?,
                                    "lastPlayedMs": last_played_ms,
                                    "visible": row.get::<_, i32>(15)? != 0,
                                    "progressOnly": row.get::<_, i32>(16)? != 0,
                                    "versionHlc": version_hlc,
                                });
                                Ok(snapshot_op(
                                    "history",
                                    "history",
                                    "upsert",
                                    entry_key,
                                    version_hlc,
                                    payload,
                                    last_played_ms,
                                    cursor_key,
                                ))
                            })
                            .map_err(|e| e.to_string())?
                            .collect::<rusqlite::Result<Vec<_>>>()
                            .map_err(|e| e.to_string())?;
                        acc.emit(rows)?;
                    }
                }
                if let Some(sub) = sub_cursor(cursor, "3:") {
                    if !acc.has_more {
                        let fetch = acc.remaining_limit();
                        let mut stmt = self
                            .conn
                            .prepare(
                                "SELECT playable_key, title_key, provider, position_ms, duration_ms,
                                        completed, session_id, session_started_hlc, last_played_ms, version_hlc
                                 FROM progress WHERE playable_key > ?1
                                 ORDER BY playable_key ASC LIMIT ?2",
                            )
                            .map_err(|e| e.to_string())?;
                        let rows = stmt
                            .query_map(params![sub, fetch], |row| {
                                let playable_key: String = row.get(0)?;
                                let last_played_ms: i64 = row.get(8)?;
                                let version_hlc: String = row.get(9)?;
                                let cursor_key = format!("3:{playable_key}");
                                let payload = serde_json::json!({
                                    "playableKey": playable_key,
                                    "titleKey": row.get::<_, String>(1)?,
                                    "provider": row.get::<_, Option<String>>(2)?,
                                    "positionMs": row.get::<_, i64>(3)?,
                                    "durationMs": row.get::<_, Option<i64>>(4)?,
                                    "completed": row.get::<_, i32>(5)? != 0,
                                    "sessionId": row.get::<_, Option<String>>(6)?,
                                    "sessionStartedHlc": row.get::<_, Option<String>>(7)?,
                                    "lastPlayedMs": last_played_ms,
                                    "versionHlc": version_hlc,
                                });
                                Ok(snapshot_op(
                                    "history",
                                    "progress",
                                    "upsert",
                                    playable_key,
                                    version_hlc,
                                    payload,
                                    last_played_ms,
                                    cursor_key,
                                ))
                            })
                            .map_err(|e| e.to_string())?
                            .collect::<rusqlite::Result<Vec<_>>>()
                            .map_err(|e| e.to_string())?;
                        acc.emit(rows)?;
                    }
                }
            }
            "watchlist" => {
                if let Some(sub) = sub_cursor(cursor, "0:") {
                    if !acc.has_more {
                        let fetch = acc.remaining_limit();
                        let mut stmt = self
                            .conn
                            .prepare(
                                "SELECT entity_kind, entity_key, deleted_at_ms, version_hlc
                                 FROM deletions
                                 WHERE entity_kind IN ('watchlist', 'collection', 'membership')
                                   AND (entity_kind || ':' || entity_key) > ?1
                                 ORDER BY (entity_kind || ':' || entity_key) ASC
                                 LIMIT ?2",
                            )
                            .map_err(|e| e.to_string())?;
                        let rows = stmt
                            .query_map(params![sub, fetch], |row| {
                                let kind: String = row.get(0)?;
                                let key: String = row.get(1)?;
                                let deleted_at_ms: i64 = row.get(2)?;
                                let version_hlc: String = row.get(3)?;
                                let cursor_key = format!("0:{kind}:{key}");
                                let payload = if kind == "membership" {
                                    if let Ok(pair) = serde_json::from_str::<[String; 2]>(&key) {
                                        serde_json::json!({
                                            "watchlistLink": pair[0],
                                            "collectionId": pair[1],
                                            "deletedAtMs": deleted_at_ms,
                                            "versionHlc": version_hlc,
                                        })
                                    } else {
                                        serde_json::json!({
                                            "deletedAtMs": deleted_at_ms,
                                            "versionHlc": version_hlc,
                                        })
                                    }
                                } else {
                                    serde_json::json!({
                                        "deletedAtMs": deleted_at_ms,
                                        "versionHlc": version_hlc,
                                    })
                                };
                                Ok(snapshot_op(
                                    "watchlist",
                                    &kind,
                                    "delete",
                                    key,
                                    version_hlc,
                                    payload,
                                    deleted_at_ms,
                                    cursor_key,
                                ))
                            })
                            .map_err(|e| e.to_string())?
                            .collect::<rusqlite::Result<Vec<_>>>()
                            .map_err(|e| e.to_string())?;
                        acc.emit(rows)?;
                    }
                }
                if let Some(sub) = sub_cursor(cursor, "1:") {
                    if !acc.has_more {
                        let fetch = acc.remaining_limit();
                        let mut stmt = self
                            .conn
                            .prepare(
                                "SELECT id, name, icon, color, created_at_ms, updated_at_ms, version_hlc
                                 FROM collections WHERE id > ?1
                                 ORDER BY id ASC LIMIT ?2",
                            )
                            .map_err(|e| e.to_string())?;
                        let rows = stmt
                            .query_map(params![sub, fetch], |row| {
                                let id: String = row.get(0)?;
                                let updated_at_ms: i64 = row.get(5)?;
                                let version_hlc: String = row.get(6)?;
                                let cursor_key = format!("1:{id}");
                                let payload = serde_json::json!({
                                    "id": id,
                                    "name": row.get::<_, String>(1)?,
                                    "icon": row.get::<_, String>(2)?,
                                    "color": row.get::<_, Option<String>>(3)?,
                                    "createdAtMs": row.get::<_, i64>(4)?,
                                    "updatedAtMs": updated_at_ms,
                                    "versionHlc": version_hlc,
                                });
                                Ok(snapshot_op(
                                    "watchlist",
                                    "collection",
                                    "upsert",
                                    id,
                                    version_hlc,
                                    payload,
                                    updated_at_ms,
                                    cursor_key,
                                ))
                            })
                            .map_err(|e| e.to_string())?
                            .collect::<rusqlite::Result<Vec<_>>>()
                            .map_err(|e| e.to_string())?;
                        acc.emit(rows)?;
                    }
                }
                if let Some(sub) = sub_cursor(cursor, "2:") {
                    if !acc.has_more {
                        let fetch = acc.remaining_limit();
                        let mut stmt = self
                            .conn
                            .prepare(
                                "SELECT link, title, poster, provider, external_item_json, updated_at_ms, version_hlc
                                 FROM watchlist WHERE link > ?1
                                 ORDER BY link ASC LIMIT ?2",
                            )
                            .map_err(|e| e.to_string())?;
                        let rows = stmt
                            .query_map(params![sub, fetch], |row| {
                                let link: String = row.get(0)?;
                                let updated_at_ms: i64 = row.get(5)?;
                                let version_hlc: String = row.get(6)?;
                                let cursor_key = format!("2:{link}");
                                let payload = serde_json::json!({
                                    "link": link,
                                    "title": row.get::<_, String>(1)?,
                                    "poster": row.get::<_, String>(2)?,
                                    "provider": row.get::<_, String>(3)?,
                                    "externalItemJson": row.get::<_, Option<String>>(4)?,
                                    "updatedAtMs": updated_at_ms,
                                    "versionHlc": version_hlc,
                                });
                                Ok(snapshot_op(
                                    "watchlist",
                                    "watchlist",
                                    "upsert",
                                    link,
                                    version_hlc,
                                    payload,
                                    updated_at_ms,
                                    cursor_key,
                                ))
                            })
                            .map_err(|e| e.to_string())?
                            .collect::<rusqlite::Result<Vec<_>>>()
                            .map_err(|e| e.to_string())?;
                        acc.emit(rows)?;
                    }
                }
                if let Some(sub) = sub_cursor(cursor, "3:") {
                    if !acc.has_more {
                        let fetch = acc.remaining_limit();
                        let (after_wl, after_col) = if sub.is_empty() {
                            (None, None)
                        } else if let Ok(pair) = serde_json::from_str::<[String; 2]>(sub) {
                            (Some(pair[0].clone()), Some(pair[1].clone()))
                        } else if let Some((w, c)) = sub.split_once('\u{0000}') {
                            (Some(w.to_string()), Some(c.to_string()))
                        } else {
                            (None, None)
                        };
                        let rows = match (after_wl, after_col) {
                            (Some(wl), Some(col)) => {
                                let mut stmt = self
                                    .conn
                                    .prepare(
                                        "SELECT watchlist_link, collection_id, version_hlc
                                         FROM memberships
                                         WHERE watchlist_link > ?1 OR (watchlist_link = ?1 AND collection_id > ?2)
                                         ORDER BY watchlist_link ASC, collection_id ASC
                                         LIMIT ?3",
                                    )
                                    .map_err(|e| e.to_string())?;
                                let out = stmt.query_map(params![wl, col, fetch], |row| {
                                    let watchlist_link: String = row.get(0)?;
                                    let collection_id: String = row.get(1)?;
                                    let version_hlc: String = row.get(2)?;
                                    let entity_key = membership_entity_key(&watchlist_link, &collection_id);
                                    let cursor_key = format!("3:{entity_key}");
                                    let payload = serde_json::json!({
                                        "watchlistLink": watchlist_link,
                                        "collectionId": collection_id,
                                        "versionHlc": version_hlc,
                                    });
                                    Ok(snapshot_op(
                                        "watchlist",
                                        "membership",
                                        "upsert",
                                        entity_key,
                                        version_hlc,
                                        payload,
                                        0,
                                        cursor_key,
                                    ))
                                })
                                .map_err(|e| e.to_string())?
                                .collect::<rusqlite::Result<Vec<_>>>()
                                .map_err(|e| e.to_string())?;
                                out
                            }
                            _ => {
                                let mut stmt = self
                                    .conn
                                    .prepare(
                                        "SELECT watchlist_link, collection_id, version_hlc
                                         FROM memberships
                                         ORDER BY watchlist_link ASC, collection_id ASC
                                         LIMIT ?1",
                                    )
                                    .map_err(|e| e.to_string())?;
                                let out = stmt.query_map(params![fetch], |row| {
                                    let watchlist_link: String = row.get(0)?;
                                    let collection_id: String = row.get(1)?;
                                    let version_hlc: String = row.get(2)?;
                                    let entity_key = membership_entity_key(&watchlist_link, &collection_id);
                                    let cursor_key = format!("3:{entity_key}");
                                    let payload = serde_json::json!({
                                        "watchlistLink": watchlist_link,
                                        "collectionId": collection_id,
                                        "versionHlc": version_hlc,
                                    });
                                    Ok(snapshot_op(
                                        "watchlist",
                                        "membership",
                                        "upsert",
                                        entity_key,
                                        version_hlc,
                                        payload,
                                        0,
                                        cursor_key,
                                    ))
                                })
                                .map_err(|e| e.to_string())?
                                .collect::<rusqlite::Result<Vec<_>>>()
                                .map_err(|e| e.to_string())?;
                                out
                            }
                        };
                        acc.emit(rows)?;
                    }
                }
            }
            "assets" => {
                if let Some(sub) = sub_cursor(cursor, "0:") {
                    if !acc.has_more {
                        let fetch = acc.remaining_limit();
                        let mut stmt = self
                            .conn
                            .prepare(
                                "SELECT entity_key, deleted_at_ms, version_hlc
                                 FROM deletions
                                 WHERE entity_kind = 'asset' AND entity_key > ?1
                                 ORDER BY entity_key ASC LIMIT ?2",
                            )
                            .map_err(|e| e.to_string())?;
                        let rows = stmt
                            .query_map(params![sub, fetch], |row| {
                                let key: String = row.get(0)?;
                                let deleted_at_ms: i64 = row.get(1)?;
                                let version_hlc: String = row.get(2)?;
                                let cursor_key = format!("0:{key}");
                                let payload = serde_json::json!({
                                    "deletedAtMs": deleted_at_ms,
                                    "versionHlc": version_hlc,
                                });
                                Ok(snapshot_op(
                                    "assets",
                                    "asset",
                                    "delete",
                                    key,
                                    version_hlc,
                                    payload,
                                    deleted_at_ms,
                                    cursor_key,
                                ))
                            })
                            .map_err(|e| e.to_string())?
                            .collect::<rusqlite::Result<Vec<_>>>()
                            .map_err(|e| e.to_string())?;
                        acc.emit(rows)?;
                    }
                }
                if let Some(sub) = sub_cursor(cursor, "1:") {
                    if !acc.has_more {
                        let fetch = acc.remaining_limit();
                        let mut stmt = self
                            .conn
                            .prepare(
                                "SELECT media_key, asset_id, title, show_name, episode_name, season_title,
                                        media_type, is_subtitle, imdb_id, poster, background, synopsis,
                                        provider, info_url, source_link, suggested_file_name, digest_sha256,
                                        total_bytes, variant, subtitle_parent_key, skip_json,
                                        completed_at_ms, updated_at_ms, version_hlc
                                 FROM assets WHERE media_key > ?1
                                 ORDER BY media_key ASC LIMIT ?2",
                            )
                            .map_err(|e| e.to_string())?;
                        let rows = stmt
                            .query_map(params![sub, fetch], |row| {
                                let media_key: String = row.get(0)?;
                                let updated_at_ms: i64 = row.get(22)?;
                                let version_hlc: String = row.get(23)?;
                                let cursor_key = format!("1:{media_key}");
                                let payload = serde_json::json!({
                                    "mediaKey": media_key,
                                    "assetId": row.get::<_, String>(1)?,
                                    "title": row.get::<_, String>(2)?,
                                    "showName": row.get::<_, Option<String>>(3)?,
                                    "episodeName": row.get::<_, Option<String>>(4)?,
                                    "seasonTitle": row.get::<_, Option<String>>(5)?,
                                    "mediaType": row.get::<_, String>(6)?,
                                    "isSubtitle": row.get::<_, i32>(7)? != 0,
                                    "imdbId": row.get::<_, Option<String>>(8)?,
                                    "poster": row.get::<_, Option<String>>(9)?,
                                    "background": row.get::<_, Option<String>>(10)?,
                                    "synopsis": row.get::<_, Option<String>>(11)?,
                                    "provider": row.get::<_, Option<String>>(12)?,
                                    "infoUrl": row.get::<_, Option<String>>(13)?,
                                    "sourceLink": row.get::<_, Option<String>>(14)?,
                                    "suggestedFileName": row.get::<_, Option<String>>(15)?,
                                    "digestSha256": row.get::<_, Option<String>>(16)?,
                                    "totalBytes": row.get::<_, i64>(17)?,
                                    "variant": row.get::<_, Option<String>>(18)?,
                                    "subtitleParentKey": row.get::<_, Option<String>>(19)?,
                                    "skipJson": row.get::<_, Option<String>>(20)?,
                                    "completedAtMs": row.get::<_, i64>(21)?,
                                    "updatedAtMs": updated_at_ms,
                                    "versionHlc": version_hlc,
                                });
                                Ok(snapshot_op(
                                    "assets",
                                    "asset",
                                    "upsert",
                                    media_key,
                                    version_hlc,
                                    payload,
                                    updated_at_ms,
                                    cursor_key,
                                ))
                            })
                            .map_err(|e| e.to_string())?
                            .collect::<rusqlite::Result<Vec<_>>>()
                            .map_err(|e| e.to_string())?;
                        acc.emit(rows)?;
                    }
                }
            }
            "feed" => {
                if (cursor.is_empty() || cursor < "0:display") && !acc.has_more {
                    let entry = self
                        .conn
                        .query_row(
                            "SELECT show_hero, show_search, updated_at_ms, version_hlc
                             FROM feed_settings WHERE scope = 'display'",
                            [],
                            |row| {
                                let updated_at_ms: i64 = row.get(2)?;
                                let version_hlc: String = row.get(3)?;
                                let payload = serde_json::json!({
                                    "showHero": row.get::<_, i32>(0)? != 0,
                                    "showSearch": row.get::<_, i32>(1)? != 0,
                                    "updatedAtMs": updated_at_ms,
                                    "versionHlc": version_hlc,
                                });
                                Ok(snapshot_op(
                                    "feed",
                                    "feed_settings",
                                    "upsert",
                                    "display".into(),
                                    version_hlc,
                                    payload,
                                    updated_at_ms,
                                    "0:display".into(),
                                ))
                            },
                        )
                        .optional()
                        .map_err(|e| e.to_string())?;
                    if let Some(op) = entry {
                        acc.emit(vec![op])?;
                    }
                }
                if let Some(sub) = sub_cursor(cursor, "1:") {
                    if !acc.has_more {
                        let fetch = acc.remaining_limit();
                        let mut stmt = self
                            .conn
                            .prepare(
                                "SELECT entity_key, deleted_at_ms, version_hlc
                                 FROM deletions
                                 WHERE entity_kind = 'feed_catalog' AND entity_key > ?1
                                 ORDER BY entity_key ASC LIMIT ?2",
                            )
                            .map_err(|e| e.to_string())?;
                        let rows = stmt
                            .query_map(params![sub, fetch], |row| {
                                let key: String = row.get(0)?;
                                let deleted_at_ms: i64 = row.get(1)?;
                                let version_hlc: String = row.get(2)?;
                                let cursor_key = format!("1:{key}");
                                let payload = serde_json::json!({
                                    "id": key,
                                    "deletedAtMs": deleted_at_ms,
                                    "versionHlc": version_hlc,
                                });
                                Ok(snapshot_op(
                                    "feed",
                                    "feed_catalog",
                                    "delete",
                                    key,
                                    version_hlc,
                                    payload,
                                    deleted_at_ms,
                                    cursor_key,
                                ))
                            })
                            .map_err(|e| e.to_string())?
                            .collect::<rusqlite::Result<Vec<_>>>()
                            .map_err(|e| e.to_string())?;
                        acc.emit(rows)?;
                    }
                }
                if let Some(sub) = sub_cursor(cursor, "2:") {
                    if !acc.has_more {
                        let fetch = acc.remaining_limit();
                        let mut stmt = self
                            .conn
                            .prepare(
                                "SELECT id, name, service, source_json, filters_json, hidden,
                                        sort_order, created_at_ms, updated_at_ms, version_hlc
                                 FROM feed_catalogs WHERE id > ?1
                                 ORDER BY id ASC LIMIT ?2",
                            )
                            .map_err(|e| e.to_string())?;
                        let rows = stmt
                            .query_map(params![sub, fetch], |row| {
                                let id: String = row.get(0)?;
                                let updated_at_ms: i64 = row.get(8)?;
                                let version_hlc: String = row.get(9)?;
                                let cursor_key = format!("2:{id}");
                                let payload = serde_json::json!({
                                    "id": id,
                                    "name": row.get::<_, String>(1)?,
                                    "service": row.get::<_, String>(2)?,
                                    "sourceJson": row.get::<_, String>(3)?,
                                    "filtersJson": row.get::<_, Option<String>>(4)?,
                                    "hidden": row.get::<_, i32>(5)? != 0,
                                    "sortOrder": row.get::<_, i64>(6)?,
                                    "createdAtMs": row.get::<_, i64>(7)?,
                                    "updatedAtMs": updated_at_ms,
                                    "versionHlc": version_hlc,
                                });
                                Ok(snapshot_op(
                                    "feed",
                                    "feed_catalog",
                                    "upsert",
                                    id,
                                    version_hlc,
                                    payload,
                                    updated_at_ms,
                                    cursor_key,
                                ))
                            })
                            .map_err(|e| e.to_string())?
                            .collect::<rusqlite::Result<Vec<_>>>()
                            .map_err(|e| e.to_string())?;
                        acc.emit(rows)?;
                    }
                }
            }
            "providers" => {
                if let Some(sub) = sub_cursor(cursor, "2:") {
                    if !acc.has_more {
                        let fetch = acc.remaining_limit();
                        let mut stmt = self
                            .conn
                            .prepare(
                                "SELECT provider_key, source_author, provider_value, installed,
                                        disabled, updated_at_ms, version_hlc
                                 FROM provider_states WHERE provider_key > ?1
                                 ORDER BY provider_key ASC LIMIT ?2",
                            )
                            .map_err(|e| e.to_string())?;
                        let rows = stmt
                            .query_map(params![sub, fetch], |row| {
                                let provider_key: String = row.get(0)?;
                                let updated_at_ms: i64 = row.get(5)?;
                                let version_hlc: String = row.get(6)?;
                                let cursor_key = format!("2:{provider_key}");
                                let payload = serde_json::json!({
                                    "sourceAuthor": row.get::<_, String>(1)?,
                                    "providerValue": row.get::<_, String>(2)?,
                                    "installed": row.get::<_, i32>(3)? != 0,
                                    "updatedAtMs": updated_at_ms,
                                    "versionHlc": version_hlc,
                                });
                                Ok(snapshot_op(
                                    "providers",
                                    "provider_state",
                                    "upsert",
                                    provider_key,
                                    version_hlc,
                                    payload,
                                    updated_at_ms,
                                    cursor_key,
                                ))
                            })
                            .map_err(|e| e.to_string())?
                            .collect::<rusqlite::Result<Vec<_>>>()
                            .map_err(|e| e.to_string())?;
                        acc.emit(rows)?;
                    }
                }
            }
            _ => return Err(format!("Unsupported snapshot category: {category}")),
        }

        if let Some(raw) = &acc.last_cursor {
            let token = portable(raw);
            if &token != raw {
                self.conn.execute_batch("CREATE TABLE IF NOT EXISTS private_snapshot_cursors (category TEXT, token TEXT, raw TEXT, PRIMARY KEY(category, token))").map_err(|e| e.to_string())?;
                self.conn.execute("INSERT OR IGNORE INTO private_snapshot_cursors VALUES (?1, ?2, ?3)", params![category, token, raw]).map_err(|e| e.to_string())?;
                acc.last_cursor = Some(token);
            }
        }
        Ok(SnapshotPage {
            category: category.into(),
            db_generation: meta.db_generation,
            watermark_seq,
            items: acc.items,
            next_cursor: acc.last_cursor,
            has_more: acc.has_more,
        })
    }

    pub fn get_device(&self, device_id: &str) -> Result<Option<DeviceRecord>, String> {
        self.conn
            .query_row(
                &format!("SELECT {DEVICE_COLS} FROM devices WHERE device_id = ?1"),
                [device_id],
                read_device_row,
            )
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn list_devices(&self) -> Result<Vec<DeviceRecord>, String> {
        let mut stmt = self
            .conn
            .prepare(&format!("SELECT {DEVICE_COLS} FROM devices ORDER BY created_at_ms ASC, device_id ASC"))
            .map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map([], read_device_row)
            .map_err(|e| e.to_string())?;
        mapped
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())
    }

    pub fn get_peer_state(
        &self,
        peer_device_id: &str,
        category: &str,
    ) -> Result<Option<PeerStateRecord>, String> {
        self.conn
            .query_row(
                "SELECT peer_device_id, category, db_generation, receive_cursor, acked_send_cursor, updated_at_ms
                 FROM peer_state WHERE peer_device_id = ?1 AND category = ?2",
                params![peer_device_id, category],
                |row| {
                    Ok(PeerStateRecord {
                        peer_device_id: row.get(0)?,
                        category: row.get(1)?,
                        db_generation: row.get(2)?,
                        receive_cursor: row.get(3)?,
                        acked_send_cursor: row.get(4)?,
                        updated_at_ms: row.get(5)?,
                    })
                },
            )
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn update_peer_ack(
        &mut self,
        peer_device_id: &str,
        category: &str,
        acked_seq: i64,
        now_ms: i64,
    ) -> Result<(), String> {
        self.conn
            .execute(
                "INSERT INTO peer_state (peer_device_id, category, receive_cursor, acked_send_cursor, updated_at_ms)
                 VALUES (?1, ?2, 0, ?3, ?4)
                 ON CONFLICT(peer_device_id, category) DO UPDATE SET
                    acked_send_cursor = MAX(peer_state.acked_send_cursor, excluded.acked_send_cursor),
                    updated_at_ms = excluded.updated_at_ms",
                params![peer_device_id, category, acked_seq.max(0), now_ms.max(0)],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn compact_changes(&mut self, category: &str) -> Result<u32, String> {
        let devices = self.list_devices()?;
        let eligible_peers: Vec<String> = devices
            .into_iter()
            .filter(|d| {
                d.pairing_state == "trusted"
                    && d.allowed_categories.iter().any(|c| c == category)
            })
            .map(|d| d.device_id)
            .collect();
        let cutoff = if eligible_peers.is_empty() {
            let max_keep = 1000i64;
            let keep_floor: Option<i64> = self
                .conn
                .query_row(
                    "SELECT seq FROM changes WHERE category = ?1 ORDER BY seq DESC LIMIT 1 OFFSET ?2",
                    params![category, max_keep],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            keep_floor
        } else {
            let mut min_ack: Option<i64> = None;
            for peer_id in &eligible_peers {
                let ack: Option<i64> = self
                    .conn
                    .query_row(
                        "SELECT acked_send_cursor FROM peer_state WHERE peer_device_id = ?1 AND category = ?2",
                        params![peer_id, category],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(|e| e.to_string())?;
                match ack {
                    None => {
                        min_ack = None;
                        break;
                    }
                    Some(v) => {
                        min_ack = Some(min_ack.map_or(v, |m| m.min(v)));
                    }
                }
            }
            min_ack
        };
        let mut deleted = 0usize;
        if let Some(c) = cutoff.filter(|v| *v > 0) {
            deleted = self
                .conn
                .execute(
                    "DELETE FROM changes WHERE category = ?1 AND seq <= ?2",
                    params![category, c],
                )
                .map_err(|e| e.to_string())?;
            self.conn
                .execute(
                    "INSERT INTO category_state (category, latest_seq, compacted_through_seq, view_revision, hydrated_revision)
                     VALUES (?1, 0, ?2, 0, 0)
                     ON CONFLICT(category) DO UPDATE SET
                        compacted_through_seq = MAX(category_state.compacted_through_seq, excluded.compacted_through_seq)",
                    params![category, c],
                )
                .map_err(|e| e.to_string())?;
        }
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let applied_cutoff = (now_ms - 30i64 * 86_400 * 1000).max(0);
        let _ = self.conn.execute(
            "DELETE FROM applied_ops WHERE applied_at_ms < ?1",
            [applied_cutoff],
        );
        Ok(deleted as u32)
    }

    pub fn list_rejected_ops(
        &self,
        peer_device_id: Option<&str>,
    ) -> Result<Vec<crate::types::RejectedOpRecord>, String> {
        let map_row = |row: &Row<'_>| {
            Ok(crate::types::RejectedOpRecord {
                peer_device_id: row.get(0)?,
                category: row.get(1)?,
                op_id: row.get(2)?,
                entity_kind: row.get(3)?,
                entity_key: row.get(4)?,
                reason: row.get(5)?,
                retryable: row.get::<_, i32>(6)? != 0,
                rejected_at_ms: row.get(7)?,
            })
        };
        match peer_device_id {
            Some(peer) => {
                let mut stmt = self
                    .conn
                    .prepare(
                        "SELECT peer_device_id, category, op_id, entity_kind, entity_key, reason, retryable, rejected_at_ms
                         FROM rejected_ops WHERE peer_device_id = ?1 ORDER BY rejected_at_ms DESC",
                    )
                    .map_err(|e| e.to_string())?;
                let out = stmt.query_map([peer], map_row)
                    .map_err(|e| e.to_string())?
                    .collect::<rusqlite::Result<Vec<_>>>()
                    .map_err(|e| e.to_string());
                out
            }
            None => {
                let mut stmt = self
                    .conn
                    .prepare(
                        "SELECT peer_device_id, category, op_id, entity_kind, entity_key, reason, retryable, rejected_at_ms
                         FROM rejected_ops ORDER BY rejected_at_ms DESC",
                    )
                    .map_err(|e| e.to_string())?;
                let out = stmt.query_map([], map_row)
                    .map_err(|e| e.to_string())?
                    .collect::<rusqlite::Result<Vec<_>>>()
                    .map_err(|e| e.to_string());
                out
            }
        }
    }

    pub fn read_dirty_hydration_categories(&self) -> Result<Vec<crate::types::DirtyCategoryRevision>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT category, view_revision, hydrated_revision
                 FROM category_state WHERE view_revision > hydrated_revision
                 ORDER BY category ASC",
            )
            .map_err(|e| e.to_string())?;
        let out = stmt.query_map([], |row| {
            Ok(crate::types::DirtyCategoryRevision {
                category: row.get(0)?,
                view_revision: row.get(1)?,
                hydrated_revision: row.get(2)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string());
        out
    }

    pub fn count_pending_changes(&self, peer_device_id: Option<&str>) -> Result<u32, String> {
        let count: i64 = match peer_device_id {
            Some(peer) => self
                .conn
                .query_row(
                    "SELECT COUNT(*) FROM changes c
                     LEFT JOIN peer_state p ON p.peer_device_id = ?1 AND p.category = c.category
                     WHERE c.seq > COALESCE(p.acked_send_cursor, 0)",
                    [peer],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())?,
            None => self
                .conn
                .query_row("SELECT COUNT(*) FROM changes", [], |row| row.get(0))
                .map_err(|e| e.to_string())?,
        };
        Ok(count.max(0) as u32)
    }

    pub fn read_clear_markers(&self) -> Result<Vec<crate::types::ClearMarkerRecord>, String> {
        let mut stmt = self
            .conn
            .prepare("SELECT scope, cleared_at_ms, version_hlc FROM clear_markers ORDER BY scope ASC")
            .map_err(|e| e.to_string())?;
        let out = stmt.query_map([], |row| {
            Ok(crate::types::ClearMarkerRecord {
                scope: row.get(0)?,
                cleared_at_ms: row.get(1)?,
                version_hlc: row.get(2)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string());
        out
    }

    pub fn read_progress_updated_since(&self, since_ms: i64) -> Result<Vec<ProgressRecord>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT playable_key, title_key, provider, position_ms, duration_ms,
                        completed, session_id, session_started_hlc, last_played_ms, version_hlc
                 FROM progress WHERE last_played_ms >= ?1 ORDER BY last_played_ms DESC",
            )
            .map_err(|e| e.to_string())?;
        let out = stmt.query_map([since_ms], read_progress_row)
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string());
        out
    }

    pub fn get_local_locators(&self, portable_keys: &[String]) -> Result<HashMap<String, String>, String> {
        let mut map = HashMap::new();
        if portable_keys.is_empty() {
            return Ok(map);
        }
        let placeholders = (1..=portable_keys.len()).map(|i| format!("?{i}")).collect::<Vec<_>>().join(",");
        let mut stmt = self
            .conn
            .prepare(&format!(
                "SELECT portable_key, local_value FROM local_locators WHERE portable_key IN ({placeholders})"
            ))
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(portable_keys.iter()), |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?;
        for r in rows {
            let (k, v) = r.map_err(|e| e.to_string())?;
            map.insert(k, v);
        }
        Ok(map)
    }

    pub fn get_meta_value(&self, key: &str) -> Result<Option<String>, String> {
        self.conn
            .query_row("SELECT value FROM meta WHERE key = ?1", [key], |row| row.get(0))
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn list_peer_shared_assets(&self, peer_device_id: &str) -> Result<Vec<String>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT media_key FROM peer_shared_assets
                 WHERE peer_device_id = ?1 AND shared = 1 ORDER BY media_key ASC",
            )
            .map_err(|e| e.to_string())?;
        let out = stmt.query_map([peer_device_id], |row| row.get(0))
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string());
        out
    }

    pub fn is_asset_shared_with_peer(
        &self,
        peer_device_id: &str,
        media_key: &str,
        subtitle_parent_key: Option<&str>,
    ) -> Result<bool, String> {
        let device = self.get_device(peer_device_id)?;
        let Some(dev) = device else {
            return Ok(false);
        };
        if dev.pairing_state != "trusted" {
            return Ok(false);
        }
        if dev.asset_share_mode == "all" {
            return Ok(true);
        }
        let direct: Option<i32> = self
            .conn
            .query_row(
                "SELECT shared FROM peer_shared_assets WHERE peer_device_id = ?1 AND media_key = ?2",
                params![peer_device_id, media_key],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if direct == Some(1) {
            return Ok(true);
        }
        if let Some(parent) = subtitle_parent_key {
            let parent_shared: Option<i32> = self
                .conn
                .query_row(
                    "SELECT shared FROM peer_shared_assets WHERE peer_device_id = ?1 AND media_key = ?2",
                    params![peer_device_id, parent],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            if parent_shared == Some(1) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub fn read_feed_catalogs(&self) -> Result<Vec<FeedCatalogRecord>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, name, service, source_json, filters_json, hidden,
                        sort_order, created_at_ms, updated_at_ms, version_hlc
                 FROM feed_catalogs
                 ORDER BY sort_order ASC, id ASC",
            )
            .map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map([], |row| {
                Ok(FeedCatalogRecord {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    service: row.get(2)?,
                    source_json: row.get(3)?,
                    filters_json: row.get(4)?,
                    hidden: row.get::<_, i32>(5)? != 0,
                    sort_order: row.get(6)?,
                    created_at_ms: row.get(7)?,
                    updated_at_ms: row.get(8)?,
                    version_hlc: row.get(9)?,
                })
            })
            .map_err(|e| e.to_string())?;
        mapped
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())
    }

    pub fn read_feed_settings(&self) -> Result<Option<FeedSettingsRecord>, String> {
        self.conn
            .query_row(
                "SELECT scope, show_hero, show_search, updated_at_ms, version_hlc
                 FROM feed_settings WHERE scope = 'display'",
                [],
                |row| {
                    Ok(FeedSettingsRecord {
                        scope: row.get(0)?,
                        show_hero: row.get::<_, i32>(1)? != 0,
                        show_search: row.get::<_, i32>(2)? != 0,
                        updated_at_ms: row.get(3)?,
                        version_hlc: row.get(4)?,
                    })
                },
            )
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn read_provider_sources(&self) -> Result<Vec<ProviderSourceRecord>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT author, url, manifest_url, name, is_default, updated_at_ms, version_hlc
                 FROM provider_sources
                 ORDER BY author ASC",
            )
            .map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map([], |row| {
                Ok(ProviderSourceRecord {
                    author: row.get(0)?,
                    url: row.get(1)?,
                    manifest_url: row.get(2)?,
                    name: row.get(3)?,
                    is_default: row.get::<_, i32>(4)? != 0,
                    updated_at_ms: row.get(5)?,
                    version_hlc: row.get(6)?,
                })
            })
            .map_err(|e| e.to_string())?;
        mapped
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())
    }

    pub fn read_provider_states(&self) -> Result<Vec<ProviderStateRecord>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT provider_key, source_author, provider_value, installed,
                        disabled, updated_at_ms, version_hlc
                 FROM provider_states
                 ORDER BY source_author ASC, provider_value ASC",
            )
            .map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map([], |row| {
                Ok(ProviderStateRecord {
                    provider_key: row.get(0)?,
                    source_author: row.get(1)?,
                    provider_value: row.get(2)?,
                    installed: row.get::<_, i32>(3)? != 0,
                    disabled: row.get::<_, i32>(4)? != 0,
                    updated_at_ms: row.get(5)?,
                    version_hlc: row.get(6)?,
                })
            })
            .map_err(|e| e.to_string())?;
        mapped
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())
    }

    pub fn get_library_counts(&self) -> Result<LibraryCounts, String> {
        let count = |sql: &str| -> Result<u32, String> {
            self.conn
                .query_row(sql, [], |row| row.get(0))
                .map_err(|e| e.to_string())
        };
        Ok(LibraryCounts {
            history_total: count("SELECT COUNT(*) FROM history")?,
            history_visible: count("SELECT COUNT(*) FROM history WHERE visible = 1 AND progress_only = 0")?,
            history_progress_only: count("SELECT COUNT(*) FROM history WHERE progress_only = 1")?,
            progress: count("SELECT COUNT(*) FROM progress")?,
            watchlist: count("SELECT COUNT(*) FROM watchlist")?,
            collections: count("SELECT COUNT(*) FROM collections")?,
            memberships: count("SELECT COUNT(*) FROM memberships")?,
            assets: count("SELECT COUNT(*) FROM assets")?,
            local_files: count("SELECT COUNT(*) FROM local_files")?,
            deletions: count("SELECT COUNT(*) FROM deletions")?,
            clear_markers: count("SELECT COUNT(*) FROM clear_markers")?,
            changes: count("SELECT COUNT(*) FROM changes WHERE is_remote = 0")?,
            unrecognized: count("SELECT COUNT(*) FROM migration_unrecognized")?,
            feed_catalogs: count("SELECT COUNT(*) FROM feed_catalogs")?,
            provider_sources: count("SELECT COUNT(*) FROM provider_sources")?,
            provider_states: count("SELECT COUNT(*) FROM provider_states")?,
        })
    }

    pub fn get_migration_state(&self, migration_id: &str) -> Result<Option<MigrationStateRecord>, String> {
        self.conn
            .query_row(
                "SELECT migration_id, source_kind, status, checkpoint_json, inventory_json,
                        validation_json, source_fingerprint, schema_version, baseline_json,
                        updated_at_ms, completed_at_ms
                 FROM migration_state WHERE migration_id = ?1",
                [migration_id],
                |row| {
                    Ok(MigrationStateRecord {
                        migration_id: row.get(0)?,
                        source_kind: row.get(1)?,
                        status: row.get(2)?,
                        checkpoint_json: row.get(3)?,
                        inventory_json: row.get(4)?,
                        validation_json: row.get(5)?,
                        source_fingerprint: row.get(6)?,
                        schema_version: row.get::<_, Option<i64>>(7)?.map(|v| v as u32),
                        baseline_json: row.get(8)?,
                        updated_at_ms: row.get(9)?,
                        completed_at_ms: row.get(10)?,
                    })
                },
            )
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn get_asset_with_local_file(
        &self,
        media_key: &str,
    ) -> Result<Option<AssetWithLocalFile>, String> {
        let sql = format!(
            "SELECT {ASSET_WITH_LOCAL_COLS} FROM assets a
             LEFT JOIN local_files l ON l.media_key = a.media_key
             WHERE a.media_key = ?1"
        );
        self.conn
            .query_row(&sql, [media_key], read_asset_with_local_row)
            .optional()
            .map_err(|e| e.to_string())
    }

    // Legacy rows may still use the original private locator as a key.
    pub fn get_offered_asset(&self, key: &str) -> Result<Option<AssetWithLocalFile>, String> {
        let direct = self.get_asset_with_local_file(key)?;
        if !key.starts_with("portable:") || direct.as_ref().is_some_and(|v| v.local_file.is_some()) {
            return Ok(direct);
        }
        Ok(self.list_available_local_assets()?.into_iter()
            .find(|v| portable(&v.asset.media_key) == key))
    }

    pub fn list_available_local_assets(&self) -> Result<Vec<AssetWithLocalFile>, String> {
        let sql = format!(
            "SELECT {ASSET_WITH_LOCAL_COLS} FROM assets a
             INNER JOIN local_files l ON l.media_key = a.media_key
             WHERE l.availability = 'available' AND l.local_uri <> ''
             ORDER BY a.media_key ASC"
        );
        let mut stmt = self.conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map([], read_asset_with_local_row)
            .map_err(|e| e.to_string())?;
        mapped
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())
    }

    pub fn list_available_local_assets_page(
        &self,
        after_key: Option<&str>,
        limit: u32,
    ) -> Result<PageResult<AssetWithLocalFile>, String> {
        let page_limit = clamp_page_size(Some(limit)) as usize;
        let fetch = page_limit + 1;
        let after = after_key.unwrap_or("");
        let sql = format!(
            "SELECT {ASSET_WITH_LOCAL_COLS} FROM assets a
             INNER JOIN local_files l ON l.media_key = a.media_key
             WHERE l.availability = 'available' AND l.local_uri <> ''
               AND a.media_key > ?1
             ORDER BY a.media_key ASC
             LIMIT ?2"
        );
        let mut stmt = self.conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mut items = stmt
            .query_map(params![after, fetch as i64], read_asset_with_local_row)
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?;
        let has_more = items.len() > page_limit;
        if has_more {
            items.truncate(page_limit);
        }
        Ok(PageResult { items, has_more })
    }

    pub fn list_subtitles_for_asset(
        &self,
        parent_media_key: &str,
    ) -> Result<Vec<AssetWithLocalFile>, String> {
        let parent_links: Option<(Option<String>, Option<String>)> = self
            .conn
            .query_row(
                "SELECT info_url, source_link FROM assets WHERE media_key = ?1",
                [parent_media_key],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;

        let (info_url, source_link) = match parent_links {
            Some((Some(i), Some(s))) if !i.is_empty() && !s.is_empty() => (Some(i), Some(s)),
            _ => (None, None),
        };

        let sql = format!(
            "SELECT {ASSET_WITH_LOCAL_COLS} FROM assets a
             LEFT JOIN local_files l ON l.media_key = a.media_key
             WHERE a.is_subtitle = 1
               AND (
                    a.subtitle_parent_key = ?1
                    OR (?2 IS NOT NULL AND ?3 IS NOT NULL AND a.info_url = ?2 AND a.source_link = ?3)
               )
             ORDER BY a.media_key ASC"
        );
        let mut stmt = self.conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map(params![parent_media_key, info_url, source_link], read_asset_with_local_row)
            .map_err(|e| e.to_string())?;
        mapped
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())
    }

    pub fn find_local_file_by_digest(
        &self,
        digest_sha256: &str,
    ) -> Result<Option<AssetWithLocalFile>, String> {
        let normalized = digest_sha256.trim().to_ascii_lowercase();
        let sql = format!(
            "SELECT {ASSET_WITH_LOCAL_COLS} FROM assets a
             INNER JOIN local_files l ON l.media_key = a.media_key
             WHERE a.digest_sha256 = ?1 AND l.availability = 'available' AND l.local_uri <> ''
             LIMIT 1"
        );
        self.conn
            .query_row(&sql, [normalized], read_asset_with_local_row)
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn get_transfer(&self, transfer_id: &str) -> Result<Option<TransferRecord>, String> {
        self.conn
            .query_row(
                &format!("SELECT {TRANSFER_COLS} FROM transfers WHERE transfer_id = ?1"),
                [transfer_id],
                read_transfer_row,
            )
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn find_active_transfer(
        &self,
        peer_device_id: &str,
        media_key: &str,
        direction: &str,
    ) -> Result<Option<TransferRecord>, String> {
        self.conn
            .query_row(
                &format!(
                    "SELECT {TRANSFER_COLS} FROM transfers
                     WHERE peer_device_id = ?1 AND media_key = ?2 AND direction = ?3
                       AND state NOT IN ('completed', 'cancelled')
                     ORDER BY updated_at_ms DESC, transfer_id ASC
                     LIMIT 1"
                ),
                params![peer_device_id, media_key, direction],
                read_transfer_row,
            )
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn list_transfers(
        &self,
        peer_device_id: Option<&str>,
        states: Option<&[String]>,
    ) -> Result<Vec<TransferRecord>, String> {
        let mut conditions: Vec<String> = Vec::new();
        let mut values: Vec<rusqlite::types::Value> = Vec::new();
        if let Some(peer) = peer_device_id {
            values.push(rusqlite::types::Value::Text(peer.to_string()));
            conditions.push(format!("peer_device_id = ?{}", values.len()));
        }
        if let Some(state_list) = states {
            if !state_list.is_empty() {
                let mut placeholders = Vec::with_capacity(state_list.len());
                for s in state_list {
                    values.push(rusqlite::types::Value::Text(s.clone()));
                    placeholders.push(format!("?{}", values.len()));
                }
                conditions.push(format!("state IN ({})", placeholders.join(", ")));
            }
        }
        let where_clause = if conditions.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", conditions.join(" AND "))
        };
        let sql = format!(
            "SELECT {TRANSFER_COLS} FROM transfers {where_clause} ORDER BY updated_at_ms DESC, transfer_id ASC"
        );
        let mut stmt = self.conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map(rusqlite::params_from_iter(values), read_transfer_row)
            .map_err(|e| e.to_string())?;
        mapped
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())
    }

    pub fn list_verified_ranges(
        &self,
        transfer_id: &str,
    ) -> Result<Vec<VerifiedRangeRecord>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT transfer_id, start_byte, end_byte, chunk_sha256, verified_at_ms
                 FROM verified_ranges
                 WHERE transfer_id = ?1
                 ORDER BY start_byte ASC",
            )
            .map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map([transfer_id], |row| {
                Ok(VerifiedRangeRecord {
                    transfer_id: row.get(0)?,
                    start_byte: row.get(1)?,
                    end_byte: row.get(2)?,
                    chunk_sha256: row.get(3)?,
                    verified_at_ms: row.get(4)?,
                })
            })
            .map_err(|e| e.to_string())?;
        mapped
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())
    }

    pub fn list_network_usage(
        &self,
        period_key: Option<&str>,
    ) -> Result<Vec<NetworkUsageRecord>, String> {
        match period_key {
            Some(period) => {
                let mut stmt = self
                    .conn
                    .prepare(
                        "SELECT period_key, interface_kind, category, direction, bytes, updated_at_ms
                         FROM network_usage
                         WHERE period_key = ?1
                         ORDER BY interface_kind ASC, category ASC, direction ASC",
                    )
                    .map_err(|e| e.to_string())?;
                let mapped = stmt
                    .query_map([period], |row| {
                        Ok(NetworkUsageRecord {
                            period_key: row.get(0)?,
                            interface_kind: row.get(1)?,
                            category: row.get(2)?,
                            direction: row.get(3)?,
                            bytes: row.get(4)?,
                            updated_at_ms: row.get(5)?,
                        })
                    })
                    .map_err(|e| e.to_string())?;
                mapped
                    .collect::<rusqlite::Result<Vec<_>>>()
                    .map_err(|e| e.to_string())
            }
            None => {
                let mut stmt = self
                    .conn
                    .prepare(
                        "SELECT period_key, interface_kind, category, direction, bytes, updated_at_ms
                         FROM network_usage
                         ORDER BY period_key DESC, interface_kind ASC, category ASC, direction ASC",
                    )
                    .map_err(|e| e.to_string())?;
                let mapped = stmt
                    .query_map([], |row| {
                        Ok(NetworkUsageRecord {
                            period_key: row.get(0)?,
                            interface_kind: row.get(1)?,
                            category: row.get(2)?,
                            direction: row.get(3)?,
                            bytes: row.get(4)?,
                            updated_at_ms: row.get(5)?,
                        })
                    })
                    .map_err(|e| e.to_string())?;
                mapped
                    .collect::<rusqlite::Result<Vec<_>>>()
                    .map_err(|e| e.to_string())
            }
        }
    }
}
