use rusqlite::{params, Connection, Transaction, TransactionBehavior};
use std::path::Path;
use std::time::Duration;

use crate::hlc::HlcState;

pub const SCHEMA_VERSION: u32 = 3;

pub const SCHEMA_V1: &str = "
CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE devices (
    device_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    public_identity TEXT,
    pairing_state TEXT NOT NULL DEFAULT 'unpaired',
    allowed_categories_json TEXT NOT NULL DEFAULT '[]',
    last_contact_ms INTEGER,
    created_at_ms INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE titles (
    title_key TEXT PRIMARY KEY,
    media_type TEXT,
    provider TEXT,
    link TEXT,
    external_ids_json TEXT,
    display_title TEXT NOT NULL,
    poster TEXT,
    background TEXT,
    updated_at_ms INTEGER NOT NULL,
    version_hlc TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE title_aliases (
    alias_key TEXT PRIMARY KEY,
    title_key TEXT NOT NULL,
    provider TEXT,
    created_at_ms INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE episodes (
    episode_key TEXT PRIMARY KEY,
    title_key TEXT NOT NULL,
    season_number INTEGER,
    episode_number INTEGER,
    season_title TEXT,
    episode_title TEXT,
    provider_episode_id TEXT,
    edition TEXT,
    version_hlc TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE progress (
    playable_key TEXT PRIMARY KEY,
    title_key TEXT NOT NULL,
    provider TEXT,
    position_ms INTEGER NOT NULL CHECK(position_ms >= 0),
    duration_ms INTEGER CHECK(duration_ms >= 0),
    completed INTEGER NOT NULL CHECK(completed IN (0, 1)) DEFAULT 0,
    session_id TEXT,
    session_started_hlc TEXT,
    last_played_ms INTEGER NOT NULL CHECK(last_played_ms >= 0),
    version_hlc TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX progress_title_idx ON progress(title_key, last_played_ms DESC);

CREATE TABLE history (
    entry_key TEXT PRIMARY KEY,
    title_key TEXT NOT NULL,
    playable_key TEXT NOT NULL,
    provider TEXT NOT NULL,
    link TEXT NOT NULL,
    title TEXT NOT NULL,
    poster TEXT,
    background TEXT,
    episode_title TEXT,
    season_title TEXT,
    episode_json TEXT,
    media_type TEXT,
    is_series INTEGER NOT NULL CHECK(is_series IN (0, 1)) DEFAULT 0,
    playback_rate REAL,
    last_played_ms INTEGER NOT NULL CHECK(last_played_ms >= 0),
    visible INTEGER NOT NULL CHECK(visible IN (0, 1)) DEFAULT 1,
    progress_only INTEGER NOT NULL CHECK(progress_only IN (0, 1)) DEFAULT 0,
    version_hlc TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX history_recency_idx ON history(last_played_ms DESC, entry_key DESC);
CREATE INDEX history_visible_title_idx ON history(visible, progress_only, title_key, last_played_ms DESC);
CREATE INDEX history_playable_idx ON history(playable_key);

CREATE TABLE watchlist (
    link TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    poster TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL,
    external_item_json TEXT,
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0),
    version_hlc TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX watchlist_updated_idx ON watchlist(updated_at_ms DESC, link DESC);

CREATE TABLE collections (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    icon TEXT NOT NULL,
    color TEXT,
    created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0),
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0),
    version_hlc TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX collections_created_idx ON collections(created_at_ms ASC, id ASC);

CREATE TABLE memberships (
    watchlist_link TEXT NOT NULL,
    collection_id TEXT NOT NULL,
    version_hlc TEXT NOT NULL,
    PRIMARY KEY (watchlist_link, collection_id)
) WITHOUT ROWID;
CREATE INDEX memberships_collection_idx ON memberships(collection_id, watchlist_link);

CREATE TABLE assets (
    media_key TEXT PRIMARY KEY,
    asset_id TEXT NOT NULL,
    title TEXT NOT NULL,
    show_name TEXT,
    episode_name TEXT,
    season_title TEXT,
    media_type TEXT NOT NULL,
    is_subtitle INTEGER NOT NULL CHECK(is_subtitle IN (0, 1)) DEFAULT 0,
    imdb_id TEXT,
    poster TEXT,
    background TEXT,
    synopsis TEXT,
    provider TEXT,
    info_url TEXT,
    source_link TEXT,
    suggested_file_name TEXT,
    digest_sha256 TEXT,
    total_bytes INTEGER NOT NULL CHECK(total_bytes >= 0) DEFAULT 0,
    variant TEXT,
    subtitle_parent_key TEXT,
    skip_json TEXT,
    completed_at_ms INTEGER NOT NULL CHECK(completed_at_ms >= 0),
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0),
    version_hlc TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX assets_digest_idx ON assets(digest_sha256);
CREATE INDEX assets_updated_idx ON assets(updated_at_ms DESC, media_key DESC);

CREATE TABLE local_files (
    media_key TEXT PRIMARY KEY,
    local_uri TEXT NOT NULL,
    display_file_name TEXT,
    availability TEXT NOT NULL DEFAULT 'available',
    suppressed_auto_download INTEGER NOT NULL CHECK(suppressed_auto_download IN (0, 1)) DEFAULT 0,
    verified_at_ms INTEGER,
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0)
) WITHOUT ROWID;

CREATE TABLE deletions (
    entity_kind TEXT NOT NULL,
    entity_key TEXT NOT NULL,
    deleted_at_ms INTEGER NOT NULL CHECK(deleted_at_ms >= 0),
    version_hlc TEXT NOT NULL,
    extra_json TEXT,
    PRIMARY KEY (entity_kind, entity_key)
) WITHOUT ROWID;

CREATE TABLE clear_markers (
    scope TEXT PRIMARY KEY,
    cleared_at_ms INTEGER NOT NULL CHECK(cleared_at_ms >= 0),
    version_hlc TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    op_id TEXT NOT NULL UNIQUE,
    category TEXT NOT NULL,
    entity_kind TEXT NOT NULL,
    entity_key TEXT NOT NULL,
    op_type TEXT NOT NULL,
    version_hlc TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0)
);
CREATE INDEX changes_cat_seq_idx ON changes(category, seq);

CREATE TABLE applied_ops (
    op_id TEXT PRIMARY KEY,
    peer_device_id TEXT NOT NULL,
    applied_at_ms INTEGER NOT NULL CHECK(applied_at_ms >= 0)
) WITHOUT ROWID;

CREATE TABLE peer_state (
    peer_device_id TEXT NOT NULL,
    category TEXT NOT NULL,
    db_generation TEXT,
    receive_cursor INTEGER NOT NULL DEFAULT 0,
    acked_send_cursor INTEGER NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0),
    PRIMARY KEY (peer_device_id, category)
) WITHOUT ROWID;

CREATE TABLE transfers (
    transfer_id TEXT PRIMARY KEY,
    peer_device_id TEXT NOT NULL,
    media_key TEXT NOT NULL,
    digest_sha256 TEXT,
    direction TEXT NOT NULL,
    destination_uri TEXT,
    temp_uri TEXT,
    total_bytes INTEGER NOT NULL CHECK(total_bytes >= 0) DEFAULT 0,
    verified_bytes INTEGER NOT NULL CHECK(verified_bytes >= 0) DEFAULT 0,
    state TEXT NOT NULL,
    pause_reason TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0)
) WITHOUT ROWID;
CREATE INDEX transfers_state_idx ON transfers(state, updated_at_ms);

CREATE TABLE verified_ranges (
    transfer_id TEXT NOT NULL,
    start_byte INTEGER NOT NULL CHECK(start_byte >= 0),
    end_byte INTEGER NOT NULL CHECK(end_byte > start_byte),
    chunk_sha256 TEXT,
    verified_at_ms INTEGER NOT NULL CHECK(verified_at_ms >= 0),
    PRIMARY KEY (transfer_id, start_byte)
) WITHOUT ROWID;

CREATE TABLE network_usage (
    period_key TEXT NOT NULL,
    interface_kind TEXT NOT NULL,
    category TEXT NOT NULL,
    direction TEXT NOT NULL,
    bytes INTEGER NOT NULL CHECK(bytes >= 0) DEFAULT 0,
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0),
    PRIMARY KEY (period_key, interface_kind, category, direction)
) WITHOUT ROWID;

CREATE TABLE migration_state (
    migration_id TEXT PRIMARY KEY,
    source_kind TEXT NOT NULL,
    status TEXT NOT NULL,
    checkpoint_json TEXT NOT NULL,
    inventory_json TEXT,
    validation_json TEXT,
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0),
    completed_at_ms INTEGER
) WITHOUT ROWID;

CREATE TABLE migration_unrecognized (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    migration_id TEXT NOT NULL,
    record_kind TEXT NOT NULL,
    reason TEXT NOT NULL,
    raw_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0),
    UNIQUE (migration_id, record_kind, raw_json)
);

PRAGMA user_version = 1;
";

pub const SCHEMA_V2_ADDITIONS: &str = "
CREATE TABLE feed_catalogs (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    service TEXT NOT NULL,
    source_json TEXT NOT NULL,
    filters_json TEXT,
    hidden INTEGER NOT NULL CHECK(hidden IN (0, 1)) DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0),
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0),
    version_hlc TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX feed_catalogs_order_idx ON feed_catalogs(sort_order ASC, id ASC);

CREATE TABLE feed_settings (
    scope TEXT PRIMARY KEY,
    show_hero INTEGER NOT NULL CHECK(show_hero IN (0, 1)) DEFAULT 0,
    show_search INTEGER NOT NULL CHECK(show_search IN (0, 1)) DEFAULT 0,
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0),
    version_hlc TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE provider_sources (
    author TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    manifest_url TEXT,
    name TEXT,
    is_default INTEGER NOT NULL CHECK(is_default IN (0, 1)) DEFAULT 0,
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0),
    version_hlc TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE provider_states (
    provider_key TEXT PRIMARY KEY,
    source_author TEXT NOT NULL,
    provider_value TEXT NOT NULL,
    installed INTEGER NOT NULL CHECK(installed IN (0, 1)) DEFAULT 1,
    disabled INTEGER NOT NULL CHECK(disabled IN (0, 1)) DEFAULT 0,
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0),
    version_hlc TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX provider_states_author_idx ON provider_states(source_author, provider_value);

PRAGMA user_version = 2;
";

pub const SCHEMA_V3_MIGRATIONS: &[&str] = &[
    "ALTER TABLE devices ADD COLUMN last_sync_ms INTEGER",
    "ALTER TABLE devices ADD COLUMN asset_share_mode TEXT NOT NULL DEFAULT 'selected'",
    "ALTER TABLE transfers ADD COLUMN initiation_mode TEXT NOT NULL DEFAULT 'manual'",
    "ALTER TABLE transfers ADD COLUMN user_intent TEXT NOT NULL DEFAULT 'active'",
    "ALTER TABLE transfers ADD COLUMN source_fingerprint TEXT",
    "ALTER TABLE transfers ADD COLUMN receipt_json TEXT",
    "ALTER TABLE transfers ADD COLUMN download_root TEXT",
    "ALTER TABLE migration_state ADD COLUMN source_fingerprint TEXT",
    "ALTER TABLE migration_state ADD COLUMN schema_version INTEGER",
    "ALTER TABLE migration_state ADD COLUMN baseline_json TEXT",
    "ALTER TABLE changes ADD COLUMN is_remote INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE changes ADD COLUMN origin_peer_id TEXT",
];

pub const SCHEMA_V3_ADDITIONS: &str = "
CREATE TABLE IF NOT EXISTS category_state (
    category TEXT PRIMARY KEY,
    latest_seq INTEGER NOT NULL DEFAULT 0,
    compacted_through_seq INTEGER NOT NULL DEFAULT 0,
    view_revision INTEGER NOT NULL DEFAULT 0,
    hydrated_revision INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS rejected_ops (
    peer_device_id TEXT NOT NULL,
    category TEXT NOT NULL,
    op_id TEXT NOT NULL,
    entity_kind TEXT NOT NULL,
    entity_key TEXT NOT NULL,
    reason TEXT NOT NULL,
    retryable INTEGER NOT NULL CHECK(retryable IN (0, 1)) DEFAULT 0,
    rejected_at_ms INTEGER NOT NULL CHECK(rejected_at_ms >= 0),
    PRIMARY KEY (peer_device_id, op_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS local_locators (
    portable_key TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT '',
    local_value TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS peer_shared_assets (
    peer_device_id TEXT NOT NULL,
    media_key TEXT NOT NULL,
    shared INTEGER NOT NULL CHECK(shared IN (0, 1)) DEFAULT 1,
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0),
    PRIMARY KEY (peer_device_id, media_key)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS snapshot_pushes (
    peer_device_id TEXT NOT NULL,
    category TEXT NOT NULL,
    db_generation TEXT NOT NULL,
    PRIMARY KEY (peer_device_id, category),
    FOREIGN KEY (peer_device_id, category) REFERENCES peer_state(peer_device_id, category) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS pending_upload_assets (
    transfer_id TEXT PRIMARY KEY,
    asset_json TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0) DEFAULT 0
) WITHOUT ROWID;

DROP TRIGGER IF EXISTS clear_pending_upload;
CREATE TRIGGER clear_pending_upload AFTER UPDATE OF state ON transfers
WHEN NEW.state IN ('completed', 'cancelled', 'failed') BEGIN
    DELETE FROM pending_upload_assets WHERE transfer_id = NEW.transfer_id;
END;

DROP TRIGGER IF EXISTS clear_pending_upload_on_delete;
CREATE TRIGGER clear_pending_upload_on_delete AFTER DELETE ON transfers BEGIN
    DELETE FROM pending_upload_assets WHERE transfer_id = OLD.transfer_id;
END;

CREATE TABLE IF NOT EXISTS incoming_snapshot_staging (
    batch_id TEXT NOT NULL,
    peer_device_id TEXT NOT NULL,
    category TEXT NOT NULL,
    db_generation TEXT NOT NULL,
    page_index INTEGER NOT NULL,
    changes_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0),
    PRIMARY KEY (batch_id, page_index)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS applied_ops_applied_at_idx ON applied_ops(applied_at_ms);

INSERT INTO category_state (category, latest_seq, compacted_through_seq, view_revision, hydrated_revision)
SELECT category, COALESCE(MAX(seq), 0), 0, 0, 0 FROM changes GROUP BY category
ON CONFLICT(category) DO UPDATE SET latest_seq = MAX(category_state.latest_seq, excluded.latest_seq);

PRAGMA user_version = 3;
";

fn apply_v3_migrations(tx: &Transaction<'_>) -> Result<(), String> {
    for stmt in SCHEMA_V3_MIGRATIONS {
        if let Err(err) = tx.execute(stmt, []) {
            let msg = err.to_string();
            if !msg.contains("duplicate column name") {
                return Err(msg);
            }
        }
    }
    tx.execute_batch(SCHEMA_V3_ADDITIONS).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn configure_and_migrate(db: &mut Connection, enable_wal: bool) -> Result<(), String> {
    db.busy_timeout(Duration::from_secs(5))
        .map_err(|e| e.to_string())?;
    let pragmas = if enable_wal {
        "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;"
    } else {
        "PRAGMA foreign_keys = ON;"
    };
    db.execute_batch(pragmas).map_err(|e| e.to_string())?;

    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let version: u32 = tx
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(|e| e.to_string())?;
    match version {
        0 => {
            tx.execute_batch(SCHEMA_V1).map_err(|e| e.to_string())?;
            tx.execute_batch(SCHEMA_V2_ADDITIONS)
                .map_err(|e| e.to_string())?;
            apply_v3_migrations(&tx)?;
        }
        1 => {
            tx.execute_batch(SCHEMA_V2_ADDITIONS)
                .map_err(|e| e.to_string())?;
            apply_v3_migrations(&tx)?;
        }
        2 => {
            apply_v3_migrations(&tx)?;
        }
        SCHEMA_VERSION => {
            for stmt in [
                "ALTER TABLE changes ADD COLUMN is_remote INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE changes ADD COLUMN origin_peer_id TEXT",
            ] {
                if let Err(err) = tx.execute(stmt, []) {
                    let msg = err.to_string();
                    if !msg.contains("duplicate column name") {
                        return Err(msg);
                    }
                }
            }
        }
        _ => return Err(format!("Unsupported sync store schema version: {version}")),
    }

    tx.execute(
        "INSERT OR IGNORE INTO meta (key, value) VALUES ('installation_id', lower(hex(randomblob(16))))",
        [],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT OR IGNORE INTO meta (key, value) VALUES ('db_generation', lower(hex(randomblob(16))))",
        [],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT OR IGNORE INTO meta (key, value) VALUES ('hlc_physical_ms', '0')",
        [],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT OR IGNORE INTO meta (key, value) VALUES ('hlc_logical', '0')",
        [],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

pub fn open_path(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
    }
    let mut db = Connection::open(path).map_err(|e| e.to_string())?;
    configure_and_migrate(&mut db, true)?;
    Ok(db)
}

pub fn open_in_memory() -> Result<Connection, String> {
    let mut db = Connection::open_in_memory().map_err(|e| e.to_string())?;
    configure_and_migrate(&mut db, false)?;
    Ok(db)
}

pub fn read_meta_value(tx: &Transaction<'_>, key: &str) -> Result<String, String> {
    tx.query_row("SELECT value FROM meta WHERE key = ?1", [key], |row| row.get(0))
        .map_err(|e| e.to_string())
}

pub fn write_meta_value(tx: &Transaction<'_>, key: &str, value: &str) -> Result<(), String> {
    tx.execute(
        "INSERT INTO meta (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn load_hlc_state(tx: &Transaction<'_>) -> Result<HlcState, String> {
    let physical_raw = read_meta_value(tx, "hlc_physical_ms")?;
    let logical_raw = read_meta_value(tx, "hlc_logical")?;
    let physical_ms = physical_raw.parse::<i64>().map_err(|e| e.to_string())?;
    let logical = logical_raw.parse::<u16>().map_err(|e| e.to_string())?;
    Ok(HlcState {
        physical_ms,
        logical,
    })
}

pub fn save_hlc_state(tx: &Transaction<'_>, state: &HlcState) -> Result<(), String> {
    write_meta_value(tx, "hlc_physical_ms", &state.physical_ms.to_string())?;
    write_meta_value(tx, "hlc_logical", &state.logical.to_string())?;
    Ok(())
}
