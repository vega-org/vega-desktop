use rusqlite::{params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

const SYNC_DIRECTORY: &str = ".vega-sync";

// Keep the snapshot layout compatible with mobile's sqliteSnapshot.ts.
const SCHEMA: &str = "
CREATE TABLE snapshot (
    device_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    generated_at INTEGER NOT NULL,
    progress_cleared_at INTEGER
);
CREATE TABLE records (
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    payload BLOB NOT NULL,
    PRIMARY KEY (kind, id)
) WITHOUT ROWID;
PRAGMA user_version = 1;";
const KINDS: [&str; 5] = [
    "downloads",
    "history",
    "watchlist",
    "collections",
    "tombstones",
];

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    schema_version: u32,
    device_id: String,
    revision: i64,
    generated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    progress_cleared_at: Option<i64>,
    #[serde(flatten)]
    records: BTreeMap<String, BTreeMap<String, Value>>,
}

#[derive(Default, Serialize)]
pub struct SnapshotFiles {
    legacy: Vec<String>,
    snapshots: Vec<Snapshot>,
}

fn read_snapshot(path: &Path) -> Result<Snapshot, String> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|error| error.to_string())?;
    db.execute_batch("PRAGMA trusted_schema = OFF;")
        .map_err(|error| error.to_string())?;
    let version: i64 = db
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(|error| error.to_string())?;
    if version != 1 {
        return Err("Unsupported Vega sync snapshot version".into());
    }
    let mut snapshot = db
        .query_row(
            "SELECT device_id, revision, generated_at, progress_cleared_at FROM snapshot",
            [],
            |row| {
                Ok(Snapshot {
                    schema_version: 1,
                    device_id: row.get(0)?,
                    revision: row.get(1)?,
                    generated_at: row.get(2)?,
                    progress_cleared_at: row.get(3)?,
                    records: KINDS
                        .into_iter()
                        .map(|kind| (kind.into(), BTreeMap::new()))
                        .collect(),
                })
            },
        )
        .map_err(|error| error.to_string())?;
    let mut statement = db
        .prepare("SELECT kind, id, payload FROM records")
        .map_err(|error| error.to_string())?;
    let mut rows = statement.query([]).map_err(|error| error.to_string())?;
    while let Some(row) = rows.next().map_err(|error| error.to_string())? {
        let kind: String = row.get(0).map_err(|error| error.to_string())?;
        if let Some(group) = snapshot.records.get_mut(&kind) {
            let id: String = row.get(1).map_err(|error| error.to_string())?;
            let payload = row
                .get_ref(2)
                .and_then(|value| Ok(value.as_blob()?))
                .map_err(|error| error.to_string())?;
            let record = rmp_serde::from_slice(payload).map_err(|error| error.to_string())?;
            group.insert(id, record);
        }
    }
    Ok(snapshot)
}

fn write_snapshot(directory: &Path, snapshot: Snapshot) -> Result<(), String> {
    let temp = tempfile::Builder::new()
        .suffix(".tmp")
        .tempfile_in(directory)
        .map_err(|error| error.to_string())?;
    let mut db = Connection::open(temp.path()).map_err(|error| error.to_string())?;
    let transaction = db.transaction().map_err(|error| error.to_string())?;
    transaction
        .execute_batch(SCHEMA)
        .map_err(|error| error.to_string())?;
    transaction
        .execute(
            "INSERT INTO snapshot VALUES (?1, ?2, ?3, ?4)",
            params![
                snapshot.device_id,
                snapshot.revision,
                snapshot.generated_at,
                snapshot.progress_cleared_at
            ],
        )
        .map_err(|error| error.to_string())?;
    {
        let mut insert = transaction
            .prepare("INSERT INTO records VALUES (?1, ?2, ?3)")
            .map_err(|error| error.to_string())?;
        for (kind, records) in snapshot.records {
            if KINDS.contains(&kind.as_str()) {
                for (id, record) in records {
                    let payload =
                        rmp_serde::to_vec_named(&record).map_err(|error| error.to_string())?;
                    insert
                        .execute(params![kind, id, payload])
                        .map_err(|error| error.to_string())?;
                }
            }
        }
    }
    transaction.commit().map_err(|error| error.to_string())?;
    db.close().map_err(|(_, error)| error.to_string())?;
    temp.persist(directory.join(format!("vega-{}.sqlite", snapshot.device_id)))
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn is_video_extension(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.to_ascii_lowercase())
            .as_deref(),
        Some("mp4" | "mkv" | "webm" | "ts" | "m4v" | "avi" | "mov" | "flv" | "wmv")
    )
}

fn safe_relative_path(relative_path: &str) -> Result<PathBuf, String> {
    let path = Path::new(relative_path);
    if path.is_absolute()
        || path.components().any(|component| {
            matches!(
                component,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return Err("Invalid relative media path".into());
    }
    Ok(path.to_path_buf())
}

fn resolve_existing_media_path(base_dir: &Path, relative: &Path) -> Option<PathBuf> {
    let path = base_dir.join(relative);
    // 1. Direct exact file match
    if path.is_file() {
        return Some(path);
    }

    // 2. Fallback strictly in the SAME show/season folder (e.g. extension difference like .mp4 vs .mkv)
    let parent = path.parent()?;
    let expected_stem = path.file_stem()?;
    std::fs::read_dir(parent)
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .find(|candidate| {
            candidate.is_file()
                && candidate.file_stem() == Some(expected_stem)
                && is_video_extension(candidate)
        })
}

#[tauri::command]
pub async fn read_sync_manifests(base_dir: String) -> Result<SnapshotFiles, String> {
    tokio::task::spawn_blocking(move || {
        let sync_dir = Path::new(&base_dir).join(SYNC_DIRECTORY);
        let mut files = SnapshotFiles::default();
        let entries = match std::fs::read_dir(sync_dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(files),
            Err(error) => return Err(error.to_string()),
        };
        for entry in entries {
            let entry = entry.map_err(|error| error.to_string())?;
            if !entry
                .file_type()
                .map_err(|error| error.to_string())?
                .is_file()
            {
                continue;
            }
            let path = entry.path();
            match path.extension().and_then(|extension| extension.to_str()) {
                Some("sqlite") => files.snapshots.extend(read_snapshot(&path).ok()),
                Some("json") => files.legacy.extend(std::fs::read_to_string(&path).ok()),
                _ => (),
            }
        }
        Ok(files)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn write_sync_manifest(base_dir: String, snapshot: Snapshot) -> Result<(), String> {
    if snapshot.device_id.is_empty()
        || !snapshot
            .device_id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-')
    {
        return Err("Invalid sync device id".into());
    }
    tokio::task::spawn_blocking(move || {
        let sync_dir = Path::new(&base_dir).join(SYNC_DIRECTORY);
        std::fs::create_dir_all(&sync_dir).map_err(|error| error.to_string())?;
        write_snapshot(&sync_dir, snapshot)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn resolve_sync_media_path(
    base_dir: String,
    relative_path: String,
) -> Result<Option<String>, String> {
    let relative = safe_relative_path(&relative_path)?;
    Ok(resolve_existing_media_path(Path::new(&base_dir), &relative)
        .map(|path| path.to_string_lossy().into_owned()))
}

#[cfg(test)]
mod tests {
    use super::{read_snapshot, resolve_existing_media_path, write_snapshot, Connection, SCHEMA};
    use std::path::Path;

    #[test]
    fn reads_mobile_messagepack_and_replaces_a_sqlite_snapshot() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("vega-phone.sqlite");
        let db = Connection::open(&path).unwrap();
        db.execute_batch(SCHEMA).unwrap();
        db.execute(
            "INSERT INTO snapshot VALUES ('phone', 1, 1760000000000, NULL)",
            [],
        )
        .unwrap();
        // Produced by mobile's MessagePack encoder.
        let payload = hex::decode(concat!(
            "83a57469746c65a8c3897069736f6465a9757064617465644174cf00000199c82cc000",
            "a7657069736f646582a46c696e6ba32fc3a9a4736b69709182a57374617274cb3ff8000000000000a3656e6409",
        )).unwrap();
        db.execute(
            "INSERT INTO records VALUES ('history', 'episode', ?1)",
            [payload],
        )
        .unwrap();
        db.close().unwrap();

        let mut snapshot = read_snapshot(&path).unwrap();
        let episode = snapshot.records["history"]["episode"].clone();
        assert_eq!(episode["title"], "Épisode");
        assert_eq!(episode["episode"]["skip"][0]["start"], 1.5);
        snapshot.revision = 2;
        write_snapshot(directory.path(), snapshot).unwrap();

        let snapshot = read_snapshot(&path).unwrap();
        assert_eq!(snapshot.revision, 2);
        assert_eq!(snapshot.records["history"]["episode"], episode);
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[test]
    fn resolves_same_stem_when_manifest_extension_is_stale() {
        let root = std::env::temp_dir().join(format!(
            "vega-sync-resolver-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let season = root.join("show").join("season_1");
        std::fs::create_dir_all(&season).unwrap();
        let actual = season.join("Episode_1.mp4");
        std::fs::write(&actual, b"video").unwrap();

        let resolved = resolve_existing_media_path(&root, Path::new("show/season_1/Episode_1.mkv"));

        assert_eq!(resolved.as_deref(), Some(actual.as_path()));
        std::fs::remove_dir_all(root).unwrap();
    }
}
