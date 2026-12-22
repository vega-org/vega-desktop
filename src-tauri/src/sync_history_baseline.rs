use rusqlite::{params, Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::{path::Path, time::Duration};
use tauri::Manager;

const PAGE_SIZE: u32 = 250;
const SCHEMA: &str = "
    CREATE TABLE history_baseline (
        provider TEXT NOT NULL,
        id TEXT NOT NULL,
        title TEXT NOT NULL,
        updated_at INTEGER NOT NULL CHECK(updated_at >= 0),
        position_ms INTEGER CHECK(position_ms >= 0),
        duration_ms INTEGER CHECK(duration_ms >= 0),
        progress_only INTEGER NOT NULL CHECK(progress_only IN (0, 1)),
        PRIMARY KEY (provider, id)
    ) WITHOUT ROWID;
    CREATE INDEX history_baseline_recency ON history_baseline(updated_at DESC, provider DESC, id DESC);
    PRAGMA user_version = 1;";

const UPSERT: &str = "INSERT INTO history_baseline VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
    ON CONFLICT(provider, id) DO UPDATE SET title = excluded.title,
        updated_at = excluded.updated_at, position_ms = excluded.position_ms,
        duration_ms = excluded.duration_ms, progress_only = excluded.progress_only
    WHERE excluded.updated_at >= history_baseline.updated_at";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryRow {
    provider: String,
    id: String,
    title: String,
    updated_at: i64,
    position_ms: Option<i64>,
    duration_ms: Option<i64>,
    progress_only: u8,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryCursor {
    provider: String,
    id: String,
    updated_at: i64,
}

fn open(path: &Path) -> Result<Connection, String> {
    let mut db = Connection::open(path).map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_secs(5))
        .map_err(|e| e.to_string())?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let version: u32 = tx
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(|e| e.to_string())?;
    match version {
        0 => tx.execute_batch(SCHEMA).map_err(|e| e.to_string())?,
        1 => (),
        _ => return Err("Unsupported sync history baseline version".into()),
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(db)
}

fn replace(db: &mut Connection, rows: Vec<HistoryRow>) -> rusqlite::Result<u32> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute("DELETE FROM history_baseline", [])?;
    {
        let mut insert = tx.prepare(UPSERT)?;
        for row in rows {
            insert.execute(params![
                row.provider,
                row.id,
                row.title,
                row.updated_at,
                row.position_ms,
                row.duration_ms,
                row.progress_only
            ])?;
        }
    }
    let count = tx.query_row("SELECT count(*) FROM history_baseline", [], |row| {
        row.get(0)
    })?;
    tx.commit()?;
    Ok(count)
}

fn page(db: &Connection, after: Option<HistoryCursor>) -> rusqlite::Result<Vec<HistoryRow>> {
    let filter = if after.is_some() {
        "WHERE (updated_at, provider, id) < (?2, ?3, ?4)"
    } else {
        ""
    };
    let query = format!(
        "SELECT provider, id, title, updated_at, position_ms, duration_ms, progress_only
        FROM history_baseline {filter} ORDER BY updated_at DESC, provider DESC, id DESC LIMIT ?1"
    );
    let mut statement = db.prepare(&query)?;
    let read_row = |row: &rusqlite::Row<'_>| {
        Ok(HistoryRow {
            provider: row.get(0)?,
            id: row.get(1)?,
            title: row.get(2)?,
            updated_at: row.get(3)?,
            position_ms: row.get(4)?,
            duration_ms: row.get(5)?,
            progress_only: row.get(6)?,
        })
    };
    match after {
        Some(cursor) => statement
            .query_map(
                params![PAGE_SIZE, cursor.updated_at, cursor.provider, cursor.id],
                read_row,
            )?
            .collect(),
        None => statement.query_map([PAGE_SIZE], read_row)?.collect(),
    }
}

async fn with_database<T: Send + 'static>(
    app: tauri::AppHandle,
    operation: impl FnOnce(&mut Connection) -> rusqlite::Result<T> + Send + 'static,
) -> Result<T, String> {
    let directory = app.path().app_data_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
        let mut db = open(&directory.join("sync-history-baseline.sqlite"))?;
        operation(&mut db).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn replace_sync_history_baseline(
    app: tauri::AppHandle,
    rows: Vec<HistoryRow>,
) -> Result<u32, String> {
    with_database(app, |db| replace(db, rows)).await
}

#[tauri::command]
pub async fn read_sync_history_baseline_page(
    app: tauri::AppHandle,
    after: Option<HistoryCursor>,
) -> Result<Vec<HistoryRow>, String> {
    with_database(app, |db| page(db, after)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn history_row(index: usize) -> HistoryRow {
        HistoryRow {
            provider: "test-provider".into(),
            id: format!("episode-{index}"),
            title: "Test episode".into(),
            updated_at: 123,
            position_ms: Some(15_000),
            duration_ms: Some(30_000),
            progress_only: 0,
        }
    }

    #[test]
    fn stages_and_pages_history_after_reopen_and_preserves_it_on_failure() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("history.sqlite");
        let mut db = open(&path).unwrap();
        for _ in 0..2 {
            let mut input: Vec<_> = (0..10_000).map(history_row).collect();
            let mut older_duplicate = history_row(0);
            older_duplicate.updated_at -= 1;
            older_duplicate.position_ms = Some(0);
            input.push(older_duplicate);
            assert_eq!(replace(&mut db, input).unwrap(), 10_000);
        }

        let mut invalid = history_row(10_001);
        invalid.position_ms = Some(-1);
        assert!(replace(&mut db, vec![history_row(10_000), invalid]).is_err());
        drop(db);

        let db = open(&path).unwrap();
        let mut cursor = None;
        let mut seen = HashSet::new();
        loop {
            let batch = page(&db, cursor).unwrap();
            let Some(last) = batch.last() else { break };
            assert_eq!(batch.len(), PAGE_SIZE as usize);
            cursor = Some(HistoryCursor {
                provider: last.provider.clone(),
                id: last.id.clone(),
                updated_at: last.updated_at,
            });
            for row in batch {
                assert_eq!(row.position_ms, Some(15_000));
                assert!(seen.insert(row.id));
            }
        }
        assert_eq!(seen.len(), 10_000);
    }
}
