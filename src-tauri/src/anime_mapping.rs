use flate2::read::GzDecoder;
use rusqlite::{params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, WebviewWindow};

const CDN: &str = "https://cdn.jsdelivr.net/gh/vega-org/vega-app@";
const DAY_MS: u64 = 86_400_000;
const METADATA_LIMIT: usize = 4096;
static CACHE_WRITE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Clone, Deserialize, Serialize)]
struct Manifest {
    schema: u32,
    sha256: String,
    bytes: usize,
    unpacked: usize,
    rows: u32,
    commit: Option<String>,
}

impl Manifest {
    fn validate(&self) -> Result<(), String> {
        if self.schema != 1
            || !lower_hex(&self.sha256, 64)
            || self
                .commit
                .as_ref()
                .is_some_and(|value| !lower_hex(value, 40))
            || !(1..=2_000_000).contains(&self.bytes)
            || !(1..=8_000_000).contains(&self.unpacked)
            || self.rows < 30_000
        {
            return Err("Invalid anime mapping manifest.".into());
        }
        Ok(())
    }
}

fn lower_hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[derive(Deserialize, Serialize)]
struct Cache {
    manifest: Manifest,
    checked_at: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MappingStatus {
    rows: u32,
    checked_at: u64,
}

impl From<&Cache> for MappingStatus {
    fn from(value: &Cache) -> Self {
        Self {
            rows: value.manifest.rows,
            checked_at: value.checked_at,
        }
    }
}

#[derive(Serialize)]
pub struct MappingRow {
    season: i32,
    service: String,
    target: i64,
    input: String,
    output: String,
}

fn cache_directory(app: &AppHandle, window: &WebviewWindow) -> Result<PathBuf, String> {
    if window.label() != "main" {
        return Err("Anime mappings are available in the main window only.".into());
    }
    app.path()
        .app_cache_dir()
        .map(|path| path.join("anime-mapping-v1"))
        .map_err(|_| "Unable to locate the anime mapping cache.".into())
}

fn db_path(directory: &Path, hash: &str) -> PathBuf {
    directory.join(format!("anime-{hash}.sqlite"))
}

fn read_cache(directory: &Path) -> Option<Cache> {
    let file = fs::File::open(directory.join("current.json")).ok()?;
    let cache: Cache = serde_json::from_reader(file.take(METADATA_LIMIT as u64)).ok()?;
    cache.manifest.validate().ok()?;
    let metadata = fs::metadata(db_path(directory, &cache.manifest.sha256)).ok()?;
    if metadata.len() != cache.manifest.unpacked as u64 {
        return None;
    }
    Some(cache)
}

fn read_only_database(path: &Path) -> Result<Connection, String> {
    let open = || {
        let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        connection.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")?;
        Ok::<_, rusqlite::Error>(connection)
    };
    open().map_err(|_| "Unable to open the anime mapping database.".into())
}

fn validate_database(path: &Path, manifest: &Manifest) -> Result<(), String> {
    let connection = read_only_database(path)?;
    let check = || {
        let schema: u32 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        let kind: String = connection.query_row(
            "SELECT type FROM sqlite_schema WHERE name='mappings'",
            [],
            |row| row.get(0),
        )?;
        connection.prepare(
            "SELECT season,service,target,input,output FROM mappings WHERE db=? AND source=?",
        )?;
        let rows: u32 =
            connection.query_row("SELECT count(*) FROM mappings", [], |row| row.get(0))?;
        let integrity: String = connection.query_row("PRAGMA quick_check", [], |row| row.get(0))?;
        Ok::<_, rusqlite::Error>(
            schema == manifest.schema
                && kind == "table"
                && rows == manifest.rows
                && integrity == "ok",
        )
    };
    if matches!(check(), Ok(true)) {
        return Ok(());
    }
    Err("Invalid anime mapping database.".into())
}

async fn download(client: &reqwest::Client, path: &str, limit: usize) -> Result<Vec<u8>, String> {
    use futures_util::StreamExt;
    let response = client
        .get(format!("{CDN}{path}"))
        .send()
        .await
        .map_err(|_| "Unable to download anime mappings.".to_owned())?
        .error_for_status()
        .map_err(|_| "The anime mapping download failed.".to_owned())?;
    let mut data = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| "Incomplete anime mapping download.".to_owned())?;
        if data.len() + chunk.len() > limit {
            return Err("The anime mapping download exceeded its expected size.".into());
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}

fn write_cache(directory: &Path, record: &Cache) -> Result<(), String> {
    let save = || -> Result<(), Box<dyn std::error::Error>> {
        let mut file = tempfile::NamedTempFile::new_in(directory)?;
        serde_json::to_writer(&mut file, record)?;
        file.flush()?;
        file.persist(directory.join("current.json"))?;
        Ok(())
    };
    save().map_err(|_| "Unable to save the anime mapping cache.".into())
}

fn install_database(
    directory: &Path,
    manifest: &Manifest,
    compressed: &[u8],
) -> Result<(), String> {
    if compressed.len() != manifest.bytes
        || hex::encode(Sha256::digest(compressed)) != manifest.sha256
    {
        return Err("Anime mapping checksum or download size mismatch.".into());
    }
    let mut file = tempfile::NamedTempFile::new_in(directory)
        .map_err(|_| "Unable to create the anime mapping cache.".to_owned())?;
    let unpacked = io::copy(
        &mut GzDecoder::new(compressed).take(manifest.unpacked as u64 + 1),
        &mut file,
    )
    .map_err(|_| "Unable to unpack the anime mapping database.".to_owned())?;
    if unpacked != manifest.unpacked as u64 {
        return Err("The unpacked anime mapping database has the wrong size.".into());
    }
    file.flush()
        .map_err(|_| "Unable to save the anime mapping database.".to_owned())?;
    validate_database(file.path(), manifest)?;
    file.persist(db_path(directory, &manifest.sha256))
        .map_err(|_| "Unable to replace the anime mapping database.".to_owned())?;
    Ok(())
}

#[tauri::command]
pub async fn anime_mapping_status(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<Option<MappingStatus>, String> {
    let directory = cache_directory(&app, &window)?;
    Ok(read_cache(&directory).as_ref().map(MappingStatus::from))
}

#[tauri::command]
pub async fn refresh_anime_mapping(
    app: AppHandle,
    window: WebviewWindow,
    force: bool,
) -> Result<MappingStatus, String> {
    let directory = cache_directory(&app, &window)?;
    let _guard = CACHE_WRITE.lock().await;
    let previous = read_cache(&directory);
    let checked_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let valid_previous = previous.as_ref().filter(|cache| {
        validate_database(
            &db_path(&directory, &cache.manifest.sha256),
            &cache.manifest,
        )
        .is_ok()
    });
    if let Some(cache) = valid_previous {
        if !force && checked_at.saturating_sub(cache.checked_at) < DAY_MS {
            return Ok(MappingStatus::from(cache));
        }
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(25))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "Unable to start the anime mapping download.".to_owned())?;
    let data = download(&client, "main/mappings/manifest.json", METADATA_LIMIT).await?;
    let manifest: Manifest =
        serde_json::from_slice(&data).map_err(|_| "Invalid anime mapping manifest.".to_owned())?;
    manifest.validate()?;
    if !valid_previous.is_some_and(|cache| {
        cache.manifest.sha256 == manifest.sha256
            && cache.manifest.rows == manifest.rows
            && cache.manifest.unpacked == manifest.unpacked
    }) {
        let revision = manifest.commit.as_deref().unwrap_or("main");
        let bytes = download(
            &client,
            &format!("{revision}/mappings/anime.sqlite.gz"),
            manifest.bytes,
        )
        .await?;
        fs::create_dir_all(&directory)
            .map_err(|_| "Unable to create the anime mapping cache.".to_owned())?;
        install_database(&directory, &manifest, &bytes)?;
    }
    let record = Cache {
        manifest,
        checked_at,
    };
    write_cache(&directory, &record)?;
    if let Some(previous) = previous {
        if previous.manifest.sha256 != record.manifest.sha256 {
            let _ = fs::remove_file(db_path(&directory, &previous.manifest.sha256));
        }
    }
    Ok(MappingStatus::from(&record))
}

#[tauri::command]
pub async fn clear_anime_mapping(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    let directory = cache_directory(&app, &window)?;
    let _guard = CACHE_WRITE.lock().await;
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err("Unable to access the anime mapping cache.".into()),
    };
    for entry in entries {
        let entry =
            entry.map_err(|_| "Unable to access an anime mapping cache file.".to_owned())?;
        let filename = entry.file_name();
        let name = filename.to_string_lossy();
        if name == "current.json"
            || name
                .strip_prefix("anime-")
                .and_then(|s| s.strip_suffix(".sqlite"))
                .is_some_and(|hash| lower_hex(hash, 64))
        {
            fs::remove_file(entry.path())
                .map_err(|_| "Unable to clear the anime mapping cache.".to_owned())?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn anime_mapping_rows(
    app: AppHandle,
    window: WebviewWindow,
    tmdb: Option<String>,
    imdb: Option<String>,
    movie: bool,
) -> Result<Vec<MappingRow>, String> {
    let directory = cache_directory(&app, &window)?;
    let Some(cache) = read_cache(&directory) else {
        return Ok(Vec::new());
    };
    let connection = read_only_database(&db_path(&directory, &cache.manifest.sha256))?;
    let scope = if movie { "season=-1" } else { "season>=0" };
    let sql = format!(
        "SELECT season,service,target,input,output FROM mappings
         WHERE db=?1 AND source=?2 AND {scope} AND service IN ('anilist','mal') ORDER BY season,target LIMIT 1025"
    );
    let mut query = connection
        .prepare(&sql)
        .map_err(|_| "Invalid anime mapping database.".to_owned())?;
    let tmdb = tmdb.filter(|id| {
        !id.is_empty() && id.len() <= 15 && id.bytes().all(|byte| byte.is_ascii_digit())
    });
    let imdb = imdb.filter(|id| {
        id.strip_prefix("tt").is_some_and(|value| {
            !value.is_empty()
                && value.len() <= 16
                && value.bytes().all(|byte| byte.is_ascii_digit())
        })
    });
    for (source, id) in [("tmdb", tmdb), ("imdb", imdb)] {
        let Some(id) = id else {
            continue;
        };
        let rows = query
            .query_map(params![source, id], |row| {
                Ok(MappingRow {
                    season: row.get(0)?,
                    service: row.get(1)?,
                    target: row.get(2)?,
                    input: row.get(3)?,
                    output: row.get(4)?,
                })
            })
            .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())
            .map_err(|_| "Unable to read anime mapping entries.".to_owned())?;
        if !rows.is_empty() {
            if rows.len() > 1024 {
                return Err("Too many mappings for this title.".into());
            }
            return Ok(rows);
        }
    }
    Ok(Vec::new())
}

fn lookup_tmdb_id(
    connection: &Connection,
    service: &str,
    target: i64,
    movie: bool,
) -> Result<Option<i64>, String> {
    if target <= 0 {
        return Ok(None);
    }
    let db_service = match service {
        "myanimelist" | "mal" => "mal",
        "anilist" => "anilist",
        _ => return Ok(None),
    };
    let scope = if movie { "season=-1" } else { "season>=0" };
    let sql = format!(
        "SELECT DISTINCT source FROM mappings
         WHERE db='tmdb' AND service=?1 AND target=?2 AND {scope} LIMIT 2"
    );
    let mut query = connection
        .prepare(&sql)
        .map_err(|_| "Invalid anime mapping database.".to_owned())?;
    let rows = query
        .query_map(params![db_service, target], |row| row.get::<_, String>(0))
        .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())
        .map_err(|_| "Unable to read anime mapping entries.".to_owned())?;
    if rows.len() != 1 {
        return Ok(None);
    }
    match rows[0].parse::<i64>() {
        Ok(id) if id > 0 => Ok(Some(id)),
        _ => Ok(None),
    }
}

#[tauri::command]
pub async fn anime_mapping_tmdb_id(
    app: AppHandle,
    window: WebviewWindow,
    service: String,
    target: i64,
    movie: bool,
) -> Result<Option<i64>, String> {
    if target <= 0 {
        return Ok(None);
    }
    let directory = cache_directory(&app, &window)?;
    let Some(cache) = read_cache(&directory) else {
        return Ok(None);
    };
    let connection = read_only_database(&db_path(&directory, &cache.manifest.sha256))?;
    lookup_tmdb_id(&connection, &service, target, movie)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{write::GzEncoder, Compression};

    #[test]
    fn verified_database_replaces_cache_only_after_integrity_and_row_checks() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("fixture.sqlite");
        let connection = Connection::open(&source).unwrap();
        connection.execute_batch(
            "PRAGMA user_version=1;
             CREATE TABLE mappings(db TEXT, source TEXT, season INTEGER, service TEXT, target INTEGER, input TEXT, output TEXT);
             INSERT INTO mappings VALUES ('tmdb', '1234', 1, 'mal', 42, '1-12', '1-12');",
        ).unwrap();
        drop(connection);
        let raw = fs::read(&source).unwrap();
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&raw).unwrap();
        let compressed = encoder.finish().unwrap();
        let manifest = Manifest {
            schema: 1,
            sha256: hex::encode(Sha256::digest(&compressed)),
            bytes: compressed.len(),
            unpacked: raw.len(),
            rows: 1,
            commit: None,
        };
        install_database(directory.path(), &manifest, &compressed).unwrap();
        let db = db_path(directory.path(), &manifest.sha256);
        let mut corrupt = compressed.clone();
        corrupt[0] ^= 1;
        assert!(install_database(directory.path(), &manifest, &corrupt)
            .unwrap_err()
            .contains("checksum"));
        let bad_count = Manifest {
            rows: 2,
            ..manifest
        };
        assert_eq!(
            install_database(directory.path(), &bad_count, &compressed).unwrap_err(),
            "Invalid anime mapping database."
        );
        assert_eq!(fs::read(db).unwrap(), raw);
    }

    #[test]
    fn lookup_tmdb_id_handles_unique_kind_separation_and_ambiguity() {
        let connection = Connection::open_in_memory().unwrap();
        connection.execute_batch(
            "CREATE TABLE mappings(db TEXT, source TEXT, season INTEGER, service TEXT, target INTEGER, input TEXT, output TEXT);
             INSERT INTO mappings VALUES
               ('tmdb', '100', 1, 'anilist', 501, '1-12', '1-12'),
               ('tmdb', '100', 2, 'anilist', 501, '1-12', '13-24'),
               ('tmdb', '200', -1, 'mal', 501, '1', '1'),
               ('tmdb', '300', 1, 'anilist', 999, '1-12', '1-12'),
               ('tmdb', '301', 1, 'anilist', 999, '1-12', '1-12'),
               ('imdb', 'tt1234', 1, 'anilist', 777, '1-12', '1-12');",
        ).unwrap();

        assert_eq!(lookup_tmdb_id(&connection, "anilist", 501, false).unwrap(), Some(100));
        assert_eq!(lookup_tmdb_id(&connection, "anilist", 501, true).unwrap(), None);
        assert_eq!(lookup_tmdb_id(&connection, "myanimelist", 501, true).unwrap(), Some(200));
        assert_eq!(lookup_tmdb_id(&connection, "mal", 501, false).unwrap(), None);
        assert_eq!(lookup_tmdb_id(&connection, "anilist", 999, false).unwrap(), None);
        assert_eq!(lookup_tmdb_id(&connection, "anilist", 777, false).unwrap(), None);
        assert_eq!(lookup_tmdb_id(&connection, "unknown", 501, false).unwrap(), None);
        assert_eq!(lookup_tmdb_id(&connection, "anilist", 0, false).unwrap(), None);
    }
}
