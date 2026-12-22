use crate::{hlc, schema, StoreMeta, SyncStore};
use rusqlite::{params_from_iter, types::Value, OptionalExtension, TransactionBehavior};
use serde_json::{Map, Value as Json};
use std::collections::BTreeMap;

pub type BackupRows = BTreeMap<String, Vec<Map<String, Json>>>;

fn check_table(table: &str) -> Result<(), String> {
    match table {
        "titles" | "title_aliases" | "episodes" | "progress" | "history" | "watchlist"
        | "collections" | "memberships" | "assets" | "deletions" | "clear_markers"
        | "feed_catalogs" | "feed_settings" | "provider_states" => Ok(()),
        _ => Err("Invalid backup table".into()),
    }
}

fn table_category(table: &str) -> Option<(&'static str, &'static str)> {
    match table {
        "history" => Some(("history", "history")),
        "progress" => Some(("history", "progress")),
        "clear_markers" => Some(("history", "clear_marker")),
        "watchlist" => Some(("watchlist", "watchlist")),
        "collections" => Some(("watchlist", "collection")),
        "memberships" => Some(("watchlist", "membership")),
        "assets" => Some(("assets", "asset")),
        "feed_catalogs" => Some(("feed", "feed_catalog")),
        "feed_settings" => Some(("feed", "feed_settings")),
        "provider_states" => Some(("providers", "provider_state")),
        _ => None,
    }
}

fn table_pk_columns(table: &str) -> &'static [&'static str] {
    match table {
        "titles" => &["title_key"],
        "title_aliases" => &["alias_key"],
        "episodes" => &["episode_key"],
        "progress" => &["playable_key"],
        "history" => &["entry_key"],
        "watchlist" => &["link"],
        "collections" => &["id"],
        "memberships" => &["watchlist_link", "collection_id"],
        "assets" => &["media_key"],
        "deletions" => &["entity_kind", "entity_key"],
        "clear_markers" => &["scope"],
        "feed_catalogs" => &["id"],
        "feed_settings" => &["scope"],
        "provider_states" => &["provider_key"],
        _ => &[],
    }
}

fn snake_to_camel(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut upper = false;
    for ch in s.chars() {
        if ch == '_' {
            upper = true;
        } else if upper {
            out.push(ch.to_ascii_uppercase());
            upper = false;
        } else {
            out.push(ch);
        }
    }
    out
}

fn row_entity_key(table: &str, row: &Map<String, Json>) -> String {
    if table == "memberships" {
        let wl = row.get("watchlist_link").and_then(|v| v.as_str()).unwrap_or("");
        let cid = row.get("collection_id").and_then(|v| v.as_str()).unwrap_or("");
        return serde_json::json!([wl, cid]).to_string();
    }
    let pk = table_pk_columns(table);
    pk.first()
        .and_then(|k| row.get(*k))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

impl SyncStore {
    pub fn export_backup_rows(&self, tables: &[String]) -> Result<BackupRows, String> {
        let tx = self
            .conn
            .unchecked_transaction()
            .map_err(|e| e.to_string())?;
        let mut data = BackupRows::new();
        for table in tables {
            check_table(table)?;
            let mut stmt = tx
                .prepare(&format!("SELECT * FROM {table}"))
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |row| {
                    let mut record = Map::new();
                    for (i, name) in row.as_ref().column_names().iter().enumerate() {
                        let value = match row.get::<_, Value>(i)? {
                            Value::Text(v) => Json::from(v),
                            Value::Integer(v) => Json::from(v),
                            Value::Real(v) => Json::from(v),
                            Value::Null => Json::Null,
                            Value::Blob(_) => return Err(rusqlite::Error::InvalidQuery),
                        };
                        record.insert(name.to_string(), value);
                    }
                    Ok(record)
                })
                .map_err(|e| e.to_string())?;
            data.insert(
                table.clone(),
                rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?,
            );
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(data)
    }

    pub fn restore_backup_rows(
        &mut self,
        rows: BackupRows,
        rotate: bool,
        replace: &[String],
    ) -> Result<StoreMeta, String> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let mut clock = schema::load_hlc_state(&tx)?;
        let device_id = schema::read_meta_value(&tx, "installation_id")?;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_millis() as i64;
        tx.execute_batch("DROP TABLE IF EXISTS private_snapshot_cursors")
            .map_err(|e| e.to_string())?;
        let mut replace_set = std::collections::BTreeSet::new();
        for table in replace {
            check_table(table)?;
            // Preserve omitted tables; only replace when explicitly present in the payload.
            if rows.contains_key(table) {
                replace_set.insert(table.clone());
            }
        }
        let mut applied_changes: Vec<(&'static str, &'static str, String, &'static str, String, String)> = Vec::new();
        let mut compact_categories = std::collections::BTreeSet::new();
        let mut validated_tables: Vec<(String, Vec<(String, String, bool)>, Vec<(Map<String, Json>, Vec<Value>)>)> = Vec::new();
        for (table, records) in &rows {
            check_table(table)?;
            let mut info = tx
                .prepare(&format!("PRAGMA table_info({table})"))
                .map_err(|e| e.to_string())?;
            let cols = info
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, bool>(3)?,
                    ))
                })
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            drop(info);
            let mut validated_rows = Vec::with_capacity(records.len());
            for row in records {
                if row.len() != cols.len() {
                    return Err("Invalid backup row".into());
                }
                let mut values = Vec::with_capacity(cols.len());
                for (name, kind, required) in &cols {
                    let value = row.get(name).ok_or("Missing backup field")?;
                    values.push(match (kind.as_str(), value) {
                        (_, Json::Null) if !required => Value::Null,
                        ("TEXT", Json::String(s)) => {
                            if name.ends_with("_json") {
                                serde_json::from_str::<Json>(s).map_err(|e| e.to_string())?;
                            }
                            if name == "version_hlc" {
                                let h = hlc::parse_hlc(s).map_err(|e| e.to_string())?;
                                if h.physical_ms > now + hlc::MAX_CLOCK_DRIFT_MS {
                                    return Err("Invalid backup clock".into());
                                }
                                if (h.physical_ms, h.logical) > (clock.physical_ms, clock.logical) {
                                    clock.physical_ms = h.physical_ms;
                                    clock.logical = h.logical;
                                }
                            }
                            Value::Text(s.clone())
                        }
                        ("INTEGER", Json::Number(n)) => {
                            Value::Integer(n.as_i64().ok_or("Invalid integer")?)
                        }
                        ("REAL", Json::Number(n)) => {
                            Value::Real(n.as_f64().ok_or("Invalid number")?)
                        }
                        _ => return Err(format!("Invalid backup field {table}.{name}")),
                    });
                }
                validated_rows.push((row.clone(), values));
            }
            validated_tables.push((table.clone(), cols, validated_rows));
        }

        let is_deletable_kind = |kind: &str| {
            matches!(
                kind,
                "history" | "progress" | "watchlist" | "collection" | "membership" | "asset" | "feed_catalog"
            )
        };
        for table in &replace_set {
            if !rotate {
                if let Some((cat, kind)) = table_category(table) {
                    let pk_cols = table_pk_columns(table);
                    if !pk_cols.is_empty() {
                        let incoming_keys: std::collections::BTreeSet<String> = rows
                            .get(table)
                            .into_iter()
                            .flatten()
                            .map(|r| row_entity_key(table, r))
                            .collect();
                        let select_cols = pk_cols.join(", ");
                        let mut stmt = tx
                            .prepare(&format!("SELECT {select_cols} FROM {table}"))
                            .map_err(|e| e.to_string())?;
                        let existing_rows = stmt
                            .query_map([], |r| {
                                let mut map = Map::new();
                                for (i, col) in pk_cols.iter().enumerate() {
                                    let v = r.get::<_, String>(i)?;
                                    map.insert((*col).to_string(), Json::String(v));
                                }
                                Ok(map)
                            })
                            .map_err(|e| e.to_string())?
                            .collect::<Result<Vec<_>, _>>()
                            .map_err(|e| e.to_string())?;
                        drop(stmt);
                        for existing in existing_rows {
                            let ekey = row_entity_key(table, &existing);
                            if incoming_keys.contains(&ekey) {
                                continue;
                            }
                            if is_deletable_kind(kind) {
                                let del_ver = hlc::tick(&mut clock, now, &device_id)
                                    .map_err(|e| e.to_string())?;
                                let mut payload = Map::new();
                                payload.insert("deletedAtMs".into(), Json::from(now.max(0)));
                                if table == "memberships" {
                                    payload.insert(
                                        "watchlistLink".into(),
                                        existing.get("watchlist_link").cloned().unwrap_or(Json::String(String::new())),
                                    );
                                    payload.insert(
                                        "collectionId".into(),
                                        existing.get("collection_id").cloned().unwrap_or(Json::String(String::new())),
                                    );
                                }
                                applied_changes.push((cat, kind, ekey.clone(), "delete", del_ver.clone(), Json::Object(payload).to_string()));
                                tx.execute(
                                    "INSERT OR REPLACE INTO deletions (entity_kind, entity_key, deleted_at_ms, version_hlc)
                                     VALUES (?1, ?2, ?3, ?4)",
                                    rusqlite::params![kind, ekey, now.max(0), del_ver],
                                )
                                .map_err(|e| e.to_string())?;
                            } else {
                                compact_categories.insert(cat);
                            }
                        }
                    }
                }
            }
            tx.execute(&format!("DELETE FROM {table}"), [])
                .map_err(|e| e.to_string())?;
        }
        if rotate {
            tx.execute_batch(
                "DELETE FROM devices; DELETE FROM peer_state; DELETE FROM snapshot_pushes;
                 DELETE FROM changes; DELETE FROM applied_ops; DELETE FROM rejected_ops;
                 DELETE FROM category_state; DELETE FROM transfers; DELETE FROM verified_ranges;
                 DELETE FROM pending_upload_assets; DELETE FROM incoming_snapshot_staging;
                 DELETE FROM local_locators; DELETE FROM peer_shared_assets;",
            )
            .map_err(|e| e.to_string())?;
        }
        for (table, cols, records) in validated_tables {
            let is_replace = replace_set.contains(&table);
            let mode = if is_replace { "" } else { "OR REPLACE" };
            let marks = vec!["?"; cols.len()].join(",");
            let mut stmt = tx
                .prepare(&format!("INSERT {mode} INTO {table} VALUES ({marks})"))
                .map_err(|e| e.to_string())?;
            let pk_cols = table_pk_columns(&table);
            for (mut row, mut values) in records {
                let mut should_insert = true;
                if !is_replace && row.contains_key("version_hlc") && !pk_cols.is_empty() {
                    let incoming_hlc = row
                        .get("version_hlc")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let cond = pk_cols
                        .iter()
                        .enumerate()
                        .map(|(i, c)| format!("{c} = ?{}", i + 1))
                        .collect::<Vec<_>>()
                        .join(" AND ");
                    let pk_vals: Vec<Value> = pk_cols
                        .iter()
                        .map(|c| match row.get(*c) {
                            Some(Json::String(s)) => Value::Text(s.clone()),
                            Some(Json::Number(n)) => Value::Integer(n.as_i64().unwrap_or(0)),
                            _ => Value::Null,
                        })
                        .collect();
                    let existing_hlc: Option<String> = tx
                        .query_row(
                            &format!("SELECT version_hlc FROM {table} WHERE {cond}"),
                            params_from_iter(pk_vals),
                            |r| r.get(0),
                        )
                        .optional()
                        .map_err(|e| e.to_string())?;
                    if let Some(ex) = existing_hlc {
                        if ex.as_str() >= incoming_hlc {
                            should_insert = false;
                        }
                    }
                }
                if !should_insert {
                    continue;
                }
                if !rotate {
                    if let Some((cat, kind)) = table_category(&table) {
                        let new_ver = hlc::tick(&mut clock, now, &device_id)
                            .map_err(|e| e.to_string())?;
                        if let Some((idx, _)) = cols.iter().enumerate().find(|(_, (n, _, _))| n == "version_hlc") {
                            values[idx] = Value::Text(new_ver.clone());
                            row.insert("version_hlc".into(), Json::String(new_ver.clone()));
                        }
                        let mut camel = Map::new();
                        for (k, v) in &row {
                            let ck = snake_to_camel(k);
                            let cv = match (k.as_str(), v) {
                                ("completed" | "visible" | "progress_only" | "is_series" | "is_subtitle" | "hidden" | "show_hero" | "show_search" | "installed" | "disabled", Json::Number(n)) => {
                                    Json::Bool(n.as_i64().unwrap_or(0) != 0)
                                }
                                _ => v.clone(),
                            };
                            camel.insert(ck, cv);
                        }
                        let ekey = row_entity_key(&table, &row);
                        let op_type = if kind == "clear_marker" { "clear" } else { "upsert" };
                        applied_changes.push((cat, kind, ekey, op_type, new_ver, Json::Object(camel).to_string()));
                    }
                }
                stmt.execute(params_from_iter(values))
                    .map_err(|e| e.to_string())?;
            }
        }
        schema::save_hlc_state(&tx, &clock)?;
        if !rotate {
            for (cat, kind, ekey, op_type, ver, payload_json) in applied_changes {
                let op_id = format!("{kind}:{op_type}:{ver}");
                tx.execute(
                    "INSERT INTO changes (op_id, category, entity_kind, entity_key, op_type, version_hlc, payload_json, created_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    rusqlite::params![op_id, cat, kind, ekey, op_type, ver, payload_json, now.max(0)],
                )
                .map_err(|e| e.to_string())?;
                let seq = tx.last_insert_rowid();
                tx.execute(
                    "INSERT INTO category_state (category, latest_seq, compacted_through_seq, view_revision, hydrated_revision)
                     VALUES (?1, ?2, 0, 1, 0)
                     ON CONFLICT(category) DO UPDATE SET
                        latest_seq = MAX(category_state.latest_seq, excluded.latest_seq),
                        view_revision = category_state.view_revision + 1",
                    rusqlite::params![cat, seq],
                )
                .map_err(|e| e.to_string())?;
            }
            for cat in compact_categories {
                tx.execute(
                    "INSERT INTO category_state (category, latest_seq, compacted_through_seq, view_revision, hydrated_revision)
                     VALUES (?1, 0, 0, 1, 0)
                     ON CONFLICT(category) DO UPDATE SET
                        compacted_through_seq = MAX(category_state.compacted_through_seq, category_state.latest_seq),
                        view_revision = category_state.view_revision + 1",
                    rusqlite::params![cat],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        if rotate {
            tx.execute(
                "UPDATE meta SET value = lower(hex(randomblob(16))) WHERE key IN ('installation_id','db_generation')",
                [],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        self.get_meta()
    }
}
