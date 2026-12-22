use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use serde::Serialize;

use crate::hlc::{self, HlcState};
use crate::schema::{load_hlc_state, read_meta_value, save_hlc_state};
use crate::types::{
    AssetInput, ClearMarkerInput, CollectionInput, DeletionInput, DeviceInput, FeedCatalogInput,
    FeedSettingsInput, HistoryInput, LocalFileInput, MembershipInput, NetworkUsageInput,
    NetworkUsageRecord, ProgressInput, ProviderSourceInput, ProviderStateInput, TransferInput,
    TransferRecord, VerifiedRangeInput, WatchlistInput,
};
use crate::SyncStore;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApplyOutcome {
    Applied,
    Stale,
    RejectedForbidden,
}

pub fn is_forbidden_local(provider: Option<&str>, link: &str) -> bool {
    if let Some(p) = provider {
        if p.trim().eq_ignore_ascii_case("local") {
            return true;
        }
    }
    link.trim().starts_with("vega-local:")
}

pub fn membership_entity_key(watchlist_link: &str, collection_id: &str) -> String {
    serde_json::to_string(&[watchlist_link, collection_id]).unwrap_or_default()
}

pub fn provider_state_key(source_author: &str, provider_value: &str) -> String {
    format!("{source_author}::{provider_value}")
}

pub fn is_valid_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn cancel_transfers_for_peer_tx(
    tx: &Transaction<'_>,
    peer_device_id: &str,
    pause_reason: Option<&str>,
    now_ms: i64,
) -> Result<Vec<TransferRecord>, String> {
    let mut stmt = tx
        .prepare(
            "SELECT transfer_id, peer_device_id, media_key, digest_sha256, direction,
                    destination_uri, temp_uri, total_bytes, verified_bytes, state,
                    pause_reason, attempts, initiation_mode, user_intent,
                    source_fingerprint, receipt_json, download_root, updated_at_ms
             FROM transfers
             WHERE peer_device_id = ?1 AND state NOT IN ('completed', 'cancelled')",
        )
        .map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query_map([peer_device_id], |row| {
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
        })
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())?;
    drop(stmt);

    let ts = now_ms.max(0);
    for rec in &mut rows {
        tx.execute(
            "DELETE FROM verified_ranges WHERE transfer_id = ?1",
            [&rec.transfer_id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE transfers
             SET state = 'cancelled', user_intent = 'user_cancelled', pause_reason = ?2, updated_at_ms = ?3
             WHERE transfer_id = ?1",
            params![rec.transfer_id, pause_reason, ts],
        )
        .map_err(|e| e.to_string())?;
        rec.state = "cancelled".into();
        rec.user_intent = "user_cancelled".into();
        rec.pause_reason = pause_reason.map(str::to_string);
        rec.updated_at_ms = ts;
    }
    Ok(rows)
}

fn is_private_or_local_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    if lower.is_empty()
        || lower == "localhost"
        || lower == "0.0.0.0"
        || lower == "::1"
        || lower.ends_with(".local")
        || lower.ends_with(".internal")
        || lower.ends_with(".localhost")
    {
        return true;
    }
    if let Ok(ip) = lower.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => {
                let [a, b, _, _] = v4.octets();
                v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    || v4.is_unspecified()
                    || v4.is_broadcast()
                    || v4.is_multicast()
                    || (a == 100 && (64..=127).contains(&b))
            }
            std::net::IpAddr::V6(v6) => {
                if let Some(mapped) = v6.to_ipv4_mapped() {
                    let [a, b, _, _] = mapped.octets();
                    return mapped.is_loopback()
                        || mapped.is_private()
                        || mapped.is_link_local()
                        || mapped.is_unspecified()
                        || (a == 100 && (64..=127).contains(&b));
                }
                let seg0 = v6.segments()[0];
                v6.is_loopback()
                    || v6.is_unspecified()
                    || v6.is_multicast()
                    || (seg0 & 0xfe00) == 0xfc00
                    || (seg0 & 0xffc0) == 0xfe80
            }
        };
    }
    !lower.contains('.')
}

pub fn is_allowed_provider_source_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix("https://") else {
        return false;
    };
    if trimmed.contains('?') || trimmed.contains('#') {
        return false;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    let host = if let Some(after_bracket) = authority.strip_prefix('[') {
        let Some((ipv6, _)) = after_bracket.split_once(']') else {
            return false;
        };
        ipv6
    } else {
        authority.split(':').next().unwrap_or("")
    };
    !is_private_or_local_host(host)
}

fn is_forbidden_provider_id(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower == "local" || lower.starts_with("vega-local:") {
        return true;
    }
    if trimmed.starts_with('/')
        || trimmed.contains("..")
        || trimmed.contains(['\\', '?', '#'])
        || trimmed.matches('/').count() > 1
        || lower.contains("file:")
        || lower.contains("content:")
        || lower.contains("data:")
        || lower.contains("blob:")
        || lower.contains("http:")
        || lower.contains("https:")
        || lower.contains("ph:")
        || lower.contains("assets-library:")
    {
        return true;
    }
    lower.as_bytes().windows(3).any(|w| {
        w[0] == b'%' && w[1].is_ascii_hexdigit() && w[2].is_ascii_hexdigit()
    })
}

fn non_empty<'a>(value: &'a Option<String>) -> Option<&'a str> {
    value.as_deref().filter(|s| !s.is_empty())
}

fn get_deletion_hlc(
    tx: &Transaction<'_>,
    entity_kind: &str,
    entity_key: &str,
) -> Result<Option<String>, String> {
    tx.query_row(
        "SELECT version_hlc FROM deletions WHERE entity_kind = ?1 AND entity_key = ?2",
        params![entity_kind, entity_key],
        |row| row.get(0),
    )
    .optional()
    .map_err(|e| e.to_string())
}

fn upsert_deletion(
    tx: &Transaction<'_>,
    input: &DeletionInput,
) -> Result<ApplyOutcome, String> {
    if let Some(existing_hlc) = get_deletion_hlc(tx, &input.entity_kind, &input.entity_key)? {
        if existing_hlc.as_str() >= input.version_hlc.as_str() {
            return Ok(ApplyOutcome::Stale);
        }
    }
    tx.execute(
        "INSERT INTO deletions (entity_kind, entity_key, deleted_at_ms, version_hlc, extra_json)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(entity_kind, entity_key) DO UPDATE SET
            deleted_at_ms = excluded.deleted_at_ms,
            version_hlc = excluded.version_hlc,
            extra_json = COALESCE(excluded.extra_json, deletions.extra_json)
         WHERE excluded.version_hlc > deletions.version_hlc",
        params![
            input.entity_kind,
            input.entity_key,
            input.deleted_at_ms.max(0),
            input.version_hlc,
            input.extra_json
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(ApplyOutcome::Applied)
}

fn get_clear_marker_hlc(tx: &Transaction<'_>, scope: &str) -> Result<Option<String>, String> {
    tx.query_row(
        "SELECT version_hlc FROM clear_markers WHERE scope = ?1",
        [scope],
        |row| row.get(0),
    )
    .optional()
    .map_err(|e| e.to_string())
}

pub fn apply_progress_clear(
    tx: &Transaction<'_>,
    input: &ClearMarkerInput,
) -> Result<ApplyOutcome, String> {
    if let Some(existing_hlc) = get_clear_marker_hlc(tx, &input.scope)? {
        if existing_hlc.as_str() >= input.version_hlc.as_str() {
            return Ok(ApplyOutcome::Stale);
        }
    }
    tx.execute(
        "INSERT INTO clear_markers (scope, cleared_at_ms, version_hlc)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(scope) DO UPDATE SET
            cleared_at_ms = excluded.cleared_at_ms,
            version_hlc = excluded.version_hlc
         WHERE excluded.version_hlc > clear_markers.version_hlc",
        params![input.scope, input.cleared_at_ms.max(0), input.version_hlc],
    )
    .map_err(|e| e.to_string())?;

    if input.scope == "progress" {
        tx.execute(
            "DELETE FROM progress WHERE version_hlc <= ?1",
            [&input.version_hlc],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM history WHERE progress_only = 1 AND version_hlc <= ?1",
            [&input.version_hlc],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(ApplyOutcome::Applied)
}

pub fn apply_progress_upsert(
    tx: &Transaction<'_>,
    input: &ProgressInput,
    version_hlc: &str,
) -> Result<ApplyOutcome, String> {
    if is_forbidden_local(input.provider.as_deref(), &input.playable_key)
        || is_forbidden_local(input.provider.as_deref(), &input.title_key)
    {
        return Ok(ApplyOutcome::RejectedForbidden);
    }
    if let Some(cleared_hlc) = get_clear_marker_hlc(tx, "progress")? {
        if cleared_hlc.as_str() >= version_hlc {
            return Ok(ApplyOutcome::Stale);
        }
    }
    if let Some(deleted_hlc) = get_deletion_hlc(tx, "progress", &input.playable_key)? {
        if deleted_hlc.as_str() >= version_hlc {
            return Ok(ApplyOutcome::Stale);
        }
    }

    let existing: Option<(String, Option<String>, Option<String>)> = tx
        .query_row(
            "SELECT version_hlc, session_id, session_started_hlc FROM progress WHERE playable_key = ?1",
            [&input.playable_key],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    if let Some((existing_hlc, existing_sess, existing_start)) = existing {
        let incoming_sess = non_empty(&input.session_id);
        let incoming_start = non_empty(&input.session_started_hlc);
        let cur_sess = non_empty(&existing_sess);
        let cur_start = non_empty(&existing_start);

        if let (Some(i_sess), Some(i_start), Some(e_sess), Some(e_start)) =
            (incoming_sess, incoming_start, cur_sess, cur_start)
        {
            if i_sess != e_sess {
                if i_start < e_start {
                    return Ok(ApplyOutcome::Stale);
                }
                if i_start == e_start && version_hlc <= existing_hlc.as_str() {
                    return Ok(ApplyOutcome::Stale);
                }
            } else if version_hlc <= existing_hlc.as_str() {
                return Ok(ApplyOutcome::Stale);
            }
        } else if version_hlc <= existing_hlc.as_str() {
            return Ok(ApplyOutcome::Stale);
        }
    }

    tx.execute(
        "INSERT INTO progress (
            playable_key, title_key, provider, position_ms, duration_ms,
            completed, session_id, session_started_hlc, last_played_ms, version_hlc
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(playable_key) DO UPDATE SET
            title_key = excluded.title_key,
            provider = COALESCE(NULLIF(excluded.provider, ''), progress.provider),
            position_ms = excluded.position_ms,
            duration_ms = excluded.duration_ms,
            completed = excluded.completed,
            session_id = excluded.session_id,
            session_started_hlc = excluded.session_started_hlc,
            last_played_ms = excluded.last_played_ms,
            version_hlc = excluded.version_hlc",
        params![
            input.playable_key,
            input.title_key,
            input.provider,
            input.position_ms.max(0),
            input.duration_ms.map(|d| d.max(0)),
            i32::from(input.completed),
            non_empty(&input.session_id),
            non_empty(&input.session_started_hlc),
            input.last_played_ms.max(0),
            version_hlc
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(ApplyOutcome::Applied)
}

pub fn apply_history_upsert(
    tx: &Transaction<'_>,
    input: &HistoryInput,
    version_hlc: &str,
) -> Result<ApplyOutcome, String> {
    if is_forbidden_local(Some(&input.provider), &input.link)
        || is_forbidden_local(None, &input.entry_key)
        || is_forbidden_local(None, &input.title_key)
    {
        return Ok(ApplyOutcome::RejectedForbidden);
    }
    if let Some(deleted_hlc) = get_deletion_hlc(tx, "history", &input.entry_key)? {
        if deleted_hlc.as_str() >= version_hlc {
            return Ok(ApplyOutcome::Stale);
        }
    }
    if input.progress_only {
        if let Some(cleared_hlc) = get_clear_marker_hlc(tx, "progress")? {
            if cleared_hlc.as_str() >= version_hlc {
                return Ok(ApplyOutcome::Stale);
            }
        }
    }

    let existing_hlc: Option<String> = tx
        .query_row(
            "SELECT version_hlc FROM history WHERE entry_key = ?1",
            [&input.entry_key],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    if let Some(ref cur_hlc) = existing_hlc {
        if cur_hlc.as_str() >= version_hlc {
            return Ok(ApplyOutcome::Stale);
        }
    }

    tx.execute(
        "INSERT INTO history (
            entry_key, title_key, playable_key, provider, link, title,
            poster, background, episode_title, season_title, episode_json,
            media_type, is_series, playback_rate, last_played_ms, visible,
            progress_only, version_hlc
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
         ON CONFLICT(entry_key) DO UPDATE SET
            title_key = excluded.title_key,
            playable_key = excluded.playable_key,
            provider = CASE WHEN excluded.provider <> '' THEN excluded.provider ELSE history.provider END,
            link = CASE WHEN excluded.link <> '' THEN excluded.link ELSE history.link END,
            title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE history.title END,
            poster = COALESCE(NULLIF(excluded.poster, ''), history.poster),
            background = COALESCE(NULLIF(excluded.background, ''), history.background),
            episode_title = COALESCE(NULLIF(excluded.episode_title, ''), history.episode_title),
            season_title = COALESCE(NULLIF(excluded.season_title, ''), history.season_title),
            episode_json = COALESCE(NULLIF(excluded.episode_json, ''), history.episode_json),
            media_type = COALESCE(NULLIF(excluded.media_type, ''), history.media_type),
            is_series = excluded.is_series,
            playback_rate = COALESCE(excluded.playback_rate, history.playback_rate),
            last_played_ms = excluded.last_played_ms,
            visible = excluded.visible,
            progress_only = excluded.progress_only,
            version_hlc = excluded.version_hlc
         WHERE excluded.version_hlc > history.version_hlc",
        params![
            input.entry_key,
            input.title_key,
            input.playable_key,
            input.provider,
            input.link,
            input.title,
            non_empty(&input.poster),
            non_empty(&input.background),
            non_empty(&input.episode_title),
            non_empty(&input.season_title),
            non_empty(&input.episode_json),
            non_empty(&input.media_type),
            i32::from(input.is_series),
            input.playback_rate,
            input.last_played_ms.max(0),
            i32::from(input.visible),
            i32::from(input.progress_only),
            version_hlc
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(ApplyOutcome::Applied)
}

pub fn apply_history_delete(
    tx: &Transaction<'_>,
    entry_key: &str,
    deleted_at_ms: i64,
    version_hlc: &str,
) -> Result<ApplyOutcome, String> {
    let outcome = upsert_deletion(
        tx,
        &DeletionInput {
            entity_kind: "history".into(),
            entity_key: entry_key.into(),
            deleted_at_ms,
            version_hlc: version_hlc.into(),
            extra_json: None,
        },
    )?;
    if outcome == ApplyOutcome::Stale {
        return Ok(ApplyOutcome::Stale);
    }
    tx.execute(
        "DELETE FROM history WHERE entry_key = ?1 AND version_hlc <= ?2",
        params![entry_key, version_hlc],
    )
    .map_err(|e| e.to_string())?;
    Ok(ApplyOutcome::Applied)
}

pub fn apply_watchlist_upsert(
    tx: &Transaction<'_>,
    input: &WatchlistInput,
    version_hlc: &str,
) -> Result<ApplyOutcome, String> {
    if is_forbidden_local(Some(&input.provider), &input.link) {
        return Ok(ApplyOutcome::RejectedForbidden);
    }
    if let Some(deleted_hlc) = get_deletion_hlc(tx, "watchlist", &input.link)? {
        if deleted_hlc.as_str() >= version_hlc {
            return Ok(ApplyOutcome::Stale);
        }
    }
    let existing_hlc: Option<String> = tx
        .query_row(
            "SELECT version_hlc FROM watchlist WHERE link = ?1",
            [&input.link],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(ref cur_hlc) = existing_hlc {
        if cur_hlc.as_str() >= version_hlc {
            return Ok(ApplyOutcome::Stale);
        }
    }

    tx.execute(
        "INSERT INTO watchlist (link, title, poster, provider, external_item_json, updated_at_ms, version_hlc)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(link) DO UPDATE SET
            title = excluded.title,
            poster = excluded.poster,
            provider = excluded.provider,
            external_item_json = COALESCE(excluded.external_item_json, watchlist.external_item_json),
            updated_at_ms = excluded.updated_at_ms,
            version_hlc = excluded.version_hlc
         WHERE excluded.version_hlc > watchlist.version_hlc",
        params![
            input.link,
            input.title,
            input.poster,
            input.provider,
            non_empty(&input.external_item_json),
            input.updated_at_ms.max(0),
            version_hlc
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(ApplyOutcome::Applied)
}

pub fn apply_watchlist_delete(
    tx: &Transaction<'_>,
    link: &str,
    deleted_at_ms: i64,
    version_hlc: &str,
) -> Result<ApplyOutcome, String> {
    let outcome = upsert_deletion(
        tx,
        &DeletionInput {
            entity_kind: "watchlist".into(),
            entity_key: link.into(),
            deleted_at_ms,
            version_hlc: version_hlc.into(),
            extra_json: None,
        },
    )?;
    if outcome == ApplyOutcome::Stale {
        return Ok(ApplyOutcome::Stale);
    }
    tx.execute(
        "DELETE FROM watchlist WHERE link = ?1 AND version_hlc <= ?2",
        params![link, version_hlc],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM memberships WHERE watchlist_link = ?1 AND version_hlc <= ?2",
        params![link, version_hlc],
    )
    .map_err(|e| e.to_string())?;
    Ok(ApplyOutcome::Applied)
}

pub fn apply_collection_upsert(
    tx: &Transaction<'_>,
    input: &CollectionInput,
    version_hlc: &str,
) -> Result<ApplyOutcome, String> {
    if let Some(deleted_hlc) = get_deletion_hlc(tx, "collection", &input.id)? {
        if deleted_hlc.as_str() >= version_hlc {
            return Ok(ApplyOutcome::Stale);
        }
    }
    let existing_hlc: Option<String> = tx
        .query_row(
            "SELECT version_hlc FROM collections WHERE id = ?1",
            [&input.id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(ref cur_hlc) = existing_hlc {
        if cur_hlc.as_str() >= version_hlc {
            return Ok(ApplyOutcome::Stale);
        }
    }

    tx.execute(
        "INSERT INTO collections (id, name, icon, color, created_at_ms, updated_at_ms, version_hlc)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            icon = excluded.icon,
            color = excluded.color,
            created_at_ms = MIN(collections.created_at_ms, excluded.created_at_ms),
            updated_at_ms = excluded.updated_at_ms,
            version_hlc = excluded.version_hlc
         WHERE excluded.version_hlc > collections.version_hlc",
        params![
            input.id,
            input.name,
            input.icon,
            non_empty(&input.color),
            input.created_at_ms.max(0),
            input.updated_at_ms.max(0),
            version_hlc
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(ApplyOutcome::Applied)
}

pub fn apply_collection_delete(
    tx: &Transaction<'_>,
    id: &str,
    deleted_at_ms: i64,
    version_hlc: &str,
) -> Result<ApplyOutcome, String> {
    let outcome = upsert_deletion(
        tx,
        &DeletionInput {
            entity_kind: "collection".into(),
            entity_key: id.into(),
            deleted_at_ms,
            version_hlc: version_hlc.into(),
            extra_json: None,
        },
    )?;
    if outcome == ApplyOutcome::Stale {
        return Ok(ApplyOutcome::Stale);
    }
    tx.execute(
        "DELETE FROM collections WHERE id = ?1 AND version_hlc <= ?2",
        params![id, version_hlc],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM memberships WHERE collection_id = ?1 AND version_hlc <= ?2",
        params![id, version_hlc],
    )
    .map_err(|e| e.to_string())?;
    Ok(ApplyOutcome::Applied)
}

pub fn apply_membership_upsert(
    tx: &Transaction<'_>,
    input: &MembershipInput,
    version_hlc: &str,
) -> Result<ApplyOutcome, String> {
    if is_forbidden_local(None, &input.watchlist_link) {
        return Ok(ApplyOutcome::RejectedForbidden);
    }
    let key = membership_entity_key(&input.watchlist_link, &input.collection_id);
    if let Some(deleted_hlc) = get_deletion_hlc(tx, "membership", &key)? {
        if deleted_hlc.as_str() >= version_hlc {
            return Ok(ApplyOutcome::Stale);
        }
    }
    let existing_hlc: Option<String> = tx
        .query_row(
            "SELECT version_hlc FROM memberships WHERE watchlist_link = ?1 AND collection_id = ?2",
            params![input.watchlist_link, input.collection_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(ref cur_hlc) = existing_hlc {
        if cur_hlc.as_str() >= version_hlc {
            return Ok(ApplyOutcome::Stale);
        }
    }

    tx.execute(
        "INSERT INTO memberships (watchlist_link, collection_id, version_hlc)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(watchlist_link, collection_id) DO UPDATE SET
            version_hlc = excluded.version_hlc
         WHERE excluded.version_hlc > memberships.version_hlc",
        params![input.watchlist_link, input.collection_id, version_hlc],
    )
    .map_err(|e| e.to_string())?;
    Ok(ApplyOutcome::Applied)
}

pub fn apply_membership_delete(
    tx: &Transaction<'_>,
    watchlist_link: &str,
    collection_id: &str,
    deleted_at_ms: i64,
    version_hlc: &str,
) -> Result<ApplyOutcome, String> {
    let key = membership_entity_key(watchlist_link, collection_id);
    let outcome = upsert_deletion(
        tx,
        &DeletionInput {
            entity_kind: "membership".into(),
            entity_key: key,
            deleted_at_ms,
            version_hlc: version_hlc.into(),
            extra_json: None,
        },
    )?;
    if outcome == ApplyOutcome::Stale {
        return Ok(ApplyOutcome::Stale);
    }
    tx.execute(
        "DELETE FROM memberships WHERE watchlist_link = ?1 AND collection_id = ?2 AND version_hlc <= ?3",
        params![watchlist_link, collection_id, version_hlc],
    )
    .map_err(|e| e.to_string())?;
    Ok(ApplyOutcome::Applied)
}

pub fn apply_asset_upsert(
    tx: &Transaction<'_>,
    input: &AssetInput,
    version_hlc: &str,
) -> Result<ApplyOutcome, String> {
    if is_forbidden_local(
        input.provider.as_deref(),
        input.info_url.as_deref().unwrap_or(""),
    ) {
        return Ok(ApplyOutcome::RejectedForbidden);
    }
    if let Some(deleted_hlc) = get_deletion_hlc(tx, "asset", &input.media_key)? {
        if deleted_hlc.as_str() >= version_hlc {
            return Ok(ApplyOutcome::Stale);
        }
    }
    let existing_hlc: Option<String> = tx
        .query_row(
            "SELECT version_hlc FROM assets WHERE media_key = ?1",
            [&input.media_key],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(ref cur_hlc) = existing_hlc {
        if cur_hlc.as_str() >= version_hlc {
            return Ok(ApplyOutcome::Stale);
        }
    }

    tx.execute(
        "INSERT INTO assets (
            media_key, asset_id, title, show_name, episode_name, season_title,
            media_type, is_subtitle, imdb_id, poster, background, synopsis,
            provider, info_url, source_link, suggested_file_name, digest_sha256,
            total_bytes, variant, subtitle_parent_key, skip_json,
            completed_at_ms, updated_at_ms, version_hlc
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6,
            ?7, ?8, ?9, ?10, ?11, ?12,
            ?13, ?14, ?15, ?16, ?17,
            ?18, ?19, ?20, ?21,
            ?22, ?23, ?24
         )
         ON CONFLICT(media_key) DO UPDATE SET
            asset_id = excluded.asset_id,
            title = excluded.title,
            show_name = COALESCE(NULLIF(excluded.show_name, ''), assets.show_name),
            episode_name = COALESCE(NULLIF(excluded.episode_name, ''), assets.episode_name),
            season_title = COALESCE(NULLIF(excluded.season_title, ''), assets.season_title),
            media_type = excluded.media_type,
            is_subtitle = excluded.is_subtitle,
            imdb_id = COALESCE(NULLIF(excluded.imdb_id, ''), assets.imdb_id),
            poster = COALESCE(NULLIF(excluded.poster, ''), assets.poster),
            background = COALESCE(NULLIF(excluded.background, ''), assets.background),
            synopsis = COALESCE(NULLIF(excluded.synopsis, ''), assets.synopsis),
            provider = COALESCE(NULLIF(excluded.provider, ''), assets.provider),
            info_url = COALESCE(NULLIF(excluded.info_url, ''), assets.info_url),
            source_link = COALESCE(NULLIF(excluded.source_link, ''), assets.source_link),
            suggested_file_name = COALESCE(NULLIF(excluded.suggested_file_name, ''), assets.suggested_file_name),
            digest_sha256 = COALESCE(NULLIF(excluded.digest_sha256, ''), assets.digest_sha256),
            total_bytes = excluded.total_bytes,
            variant = COALESCE(NULLIF(excluded.variant, ''), assets.variant),
            subtitle_parent_key = COALESCE(NULLIF(excluded.subtitle_parent_key, ''), assets.subtitle_parent_key),
            skip_json = COALESCE(NULLIF(excluded.skip_json, ''), assets.skip_json),
            completed_at_ms = excluded.completed_at_ms,
            updated_at_ms = excluded.updated_at_ms,
            version_hlc = excluded.version_hlc
         WHERE excluded.version_hlc > assets.version_hlc",
        params![
            input.media_key,
            input.asset_id,
            input.title,
            non_empty(&input.show_name),
            non_empty(&input.episode_name),
            non_empty(&input.season_title),
            input.media_type,
            i32::from(input.is_subtitle),
            non_empty(&input.imdb_id),
            non_empty(&input.poster),
            non_empty(&input.background),
            non_empty(&input.synopsis),
            non_empty(&input.provider),
            non_empty(&input.info_url),
            non_empty(&input.source_link),
            non_empty(&input.suggested_file_name),
            non_empty(&input.digest_sha256),
            input.total_bytes.max(0),
            non_empty(&input.variant),
            non_empty(&input.subtitle_parent_key),
            non_empty(&input.skip_json),
            input.completed_at_ms.max(0),
            input.updated_at_ms.max(0),
            version_hlc
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(ApplyOutcome::Applied)
}

pub fn apply_asset_delete(
    tx: &Transaction<'_>,
    media_key: &str,
    deleted_at_ms: i64,
    version_hlc: &str,
) -> Result<ApplyOutcome, String> {
    let outcome = upsert_deletion(
        tx,
        &DeletionInput {
            entity_kind: "asset".into(),
            entity_key: media_key.into(),
            deleted_at_ms,
            version_hlc: version_hlc.into(),
            extra_json: None,
        },
    )?;
    if outcome == ApplyOutcome::Stale {
        return Ok(ApplyOutcome::Stale);
    }
    tx.execute(
        "DELETE FROM assets WHERE media_key = ?1 AND version_hlc <= ?2",
        params![media_key, version_hlc],
    )
    .map_err(|e| e.to_string())?;
    Ok(ApplyOutcome::Applied)
}

pub fn apply_feed_catalog_upsert(
    tx: &Transaction<'_>,
    input: &FeedCatalogInput,
    version_hlc: &str,
) -> Result<ApplyOutcome, String> {
    if input.id.trim().is_empty() || input.name.trim().is_empty() || input.service.trim().is_empty() {
        return Ok(ApplyOutcome::RejectedForbidden);
    }
    if let Some(deleted_hlc) = get_deletion_hlc(tx, "feed_catalog", &input.id)? {
        if deleted_hlc.as_str() >= version_hlc {
            return Ok(ApplyOutcome::Stale);
        }
    }
    let existing_hlc: Option<String> = tx
        .query_row(
            "SELECT version_hlc FROM feed_catalogs WHERE id = ?1",
            [&input.id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(ref cur_hlc) = existing_hlc {
        if cur_hlc.as_str() >= version_hlc {
            return Ok(ApplyOutcome::Stale);
        }
    }
    tx.execute(
        "INSERT INTO feed_catalogs (
            id, name, service, source_json, filters_json, hidden,
            sort_order, created_at_ms, updated_at_ms, version_hlc
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            service = excluded.service,
            source_json = excluded.source_json,
            filters_json = excluded.filters_json,
            hidden = excluded.hidden,
            sort_order = excluded.sort_order,
            created_at_ms = MIN(feed_catalogs.created_at_ms, excluded.created_at_ms),
            updated_at_ms = excluded.updated_at_ms,
            version_hlc = excluded.version_hlc
         WHERE excluded.version_hlc > feed_catalogs.version_hlc",
        params![
            input.id,
            input.name,
            input.service,
            input.source_json,
            non_empty(&input.filters_json),
            i32::from(input.hidden),
            input.sort_order,
            input.created_at_ms.max(0),
            input.updated_at_ms.max(0),
            version_hlc
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(ApplyOutcome::Applied)
}

pub fn apply_feed_catalog_delete(
    tx: &Transaction<'_>,
    id: &str,
    deleted_at_ms: i64,
    version_hlc: &str,
) -> Result<ApplyOutcome, String> {
    let outcome = upsert_deletion(
        tx,
        &DeletionInput {
            entity_kind: "feed_catalog".into(),
            entity_key: id.into(),
            deleted_at_ms,
            version_hlc: version_hlc.into(),
            extra_json: None,
        },
    )?;
    if outcome == ApplyOutcome::Stale {
        return Ok(ApplyOutcome::Stale);
    }
    tx.execute(
        "DELETE FROM feed_catalogs WHERE id = ?1 AND version_hlc <= ?2",
        params![id, version_hlc],
    )
    .map_err(|e| e.to_string())?;
    Ok(ApplyOutcome::Applied)
}

pub fn apply_feed_settings_upsert(
    tx: &Transaction<'_>,
    input: &FeedSettingsInput,
    version_hlc: &str,
) -> Result<ApplyOutcome, String> {
    let existing_hlc: Option<String> = tx
        .query_row(
            "SELECT version_hlc FROM feed_settings WHERE scope = 'display'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(ref cur_hlc) = existing_hlc {
        if cur_hlc.as_str() >= version_hlc {
            return Ok(ApplyOutcome::Stale);
        }
    }
    tx.execute(
        "INSERT INTO feed_settings (scope, show_hero, show_search, updated_at_ms, version_hlc)
         VALUES ('display', ?1, ?2, ?3, ?4)
         ON CONFLICT(scope) DO UPDATE SET
            show_hero = excluded.show_hero,
            show_search = excluded.show_search,
            updated_at_ms = excluded.updated_at_ms,
            version_hlc = excluded.version_hlc
         WHERE excluded.version_hlc > feed_settings.version_hlc",
        params![
            i32::from(input.show_hero),
            i32::from(input.show_search),
            input.updated_at_ms.max(0),
            version_hlc
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(ApplyOutcome::Applied)
}

pub fn apply_provider_source_upsert(
    tx: &Transaction<'_>,
    input: &ProviderSourceInput,
    version_hlc: &str,
) -> Result<ApplyOutcome, String> {
    if is_forbidden_provider_id(&input.author) || !is_allowed_provider_source_url(&input.url) {
        return Ok(ApplyOutcome::RejectedForbidden);
    }
    if let Some(ref manifest_url) = input.manifest_url {
        if !manifest_url.trim().is_empty() && !is_allowed_provider_source_url(manifest_url) {
            return Ok(ApplyOutcome::RejectedForbidden);
        }
    }
    if let Some(deleted_hlc) = get_deletion_hlc(tx, "provider_source", &input.author)? {
        if deleted_hlc.as_str() >= version_hlc {
            return Ok(ApplyOutcome::Stale);
        }
    }
    let existing_hlc: Option<String> = tx
        .query_row(
            "SELECT version_hlc FROM provider_sources WHERE author = ?1",
            [&input.author],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(ref cur_hlc) = existing_hlc {
        if cur_hlc.as_str() >= version_hlc {
            return Ok(ApplyOutcome::Stale);
        }
    }
    tx.execute(
        "INSERT INTO provider_sources (
            author, url, manifest_url, name, is_default, updated_at_ms, version_hlc
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(author) DO UPDATE SET
            url = excluded.url,
            manifest_url = excluded.manifest_url,
            name = excluded.name,
            is_default = excluded.is_default,
            updated_at_ms = excluded.updated_at_ms,
            version_hlc = excluded.version_hlc
         WHERE excluded.version_hlc > provider_sources.version_hlc",
        params![
            input.author.trim(),
            input.url.trim().trim_end_matches('/'),
            input.manifest_url.as_deref().map(str::trim).filter(|s| !s.is_empty()),
            non_empty(&input.name),
            i32::from(input.is_default),
            input.updated_at_ms.max(0),
            version_hlc
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(ApplyOutcome::Applied)
}

pub fn apply_provider_source_delete(
    tx: &Transaction<'_>,
    author: &str,
    deleted_at_ms: i64,
    version_hlc: &str,
) -> Result<ApplyOutcome, String> {
    if is_forbidden_provider_id(author) {
        return Ok(ApplyOutcome::RejectedForbidden);
    }
    let outcome = upsert_deletion(
        tx,
        &DeletionInput {
            entity_kind: "provider_source".into(),
            entity_key: author.into(),
            deleted_at_ms,
            version_hlc: version_hlc.into(),
            extra_json: None,
        },
    )?;
    if outcome == ApplyOutcome::Stale {
        return Ok(ApplyOutcome::Stale);
    }
    tx.execute(
        "DELETE FROM provider_sources WHERE author = ?1 AND version_hlc <= ?2",
        params![author, version_hlc],
    )
    .map_err(|e| e.to_string())?;
    Ok(ApplyOutcome::Applied)
}

pub fn apply_provider_state_upsert(
    tx: &Transaction<'_>,
    input: &ProviderStateInput,
    version_hlc: &str,
) -> Result<ApplyOutcome, String> {
    if is_forbidden_provider_id(&input.source_author)
        || is_forbidden_provider_id(&input.provider_value)
    {
        return Ok(ApplyOutcome::RejectedForbidden);
    }
    let key = provider_state_key(input.source_author.trim(), input.provider_value.trim());
    let existing_hlc: Option<String> = tx
        .query_row(
            "SELECT version_hlc FROM provider_states WHERE provider_key = ?1",
            [&key],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(ref cur_hlc) = existing_hlc {
        if cur_hlc.as_str() >= version_hlc {
            return Ok(ApplyOutcome::Stale);
        }
    }
    tx.execute(
        "INSERT INTO provider_states (
            provider_key, source_author, provider_value, installed, disabled, updated_at_ms, version_hlc
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(provider_key) DO UPDATE SET
            source_author = excluded.source_author,
            provider_value = excluded.provider_value,
            installed = excluded.installed,
            disabled = excluded.disabled,
            updated_at_ms = excluded.updated_at_ms,
            version_hlc = excluded.version_hlc
         WHERE excluded.version_hlc > provider_states.version_hlc",
        params![
            key,
            input.source_author.trim(),
            input.provider_value.trim(),
            i32::from(input.installed),
            i32::from(input.disabled),
            input.updated_at_ms.max(0),
            version_hlc
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(ApplyOutcome::Applied)
}

pub fn apply_raw_deletion(
    tx: &Transaction<'_>,
    input: &DeletionInput,
) -> Result<ApplyOutcome, String> {
    match input.entity_kind.as_str() {
        "history" => apply_history_delete(tx, &input.entity_key, input.deleted_at_ms, &input.version_hlc),
        "watchlist" => apply_watchlist_delete(tx, &input.entity_key, input.deleted_at_ms, &input.version_hlc),
        "collection" => apply_collection_delete(tx, &input.entity_key, input.deleted_at_ms, &input.version_hlc),
        "asset" => apply_asset_delete(tx, &input.entity_key, input.deleted_at_ms, &input.version_hlc),
        "feed_catalog" => apply_feed_catalog_delete(tx, &input.entity_key, input.deleted_at_ms, &input.version_hlc),
        "provider_source" => apply_provider_source_delete(tx, &input.entity_key, input.deleted_at_ms, &input.version_hlc),
        "membership" => {
            if let Ok(pair) = serde_json::from_str::<[String; 2]>(&input.entity_key) {
                apply_membership_delete(tx, &pair[0], &pair[1], input.deleted_at_ms, &input.version_hlc)
            } else {
                upsert_deletion(tx, input)
            }
        }
        "progress" => {
            let outcome = upsert_deletion(tx, input)?;
            if outcome == ApplyOutcome::Applied {
                tx.execute(
                    "DELETE FROM progress WHERE playable_key = ?1 AND version_hlc <= ?2",
                    params![input.entity_key, input.version_hlc],
                )
                .map_err(|e| e.to_string())?;
            }
            Ok(outcome)
        }
        _ => upsert_deletion(tx, input),
    }
}

pub fn apply_local_file_upsert(
    tx: &Transaction<'_>,
    input: &LocalFileInput,
) -> Result<(), String> {
    tx.execute(
        "INSERT INTO local_files (
            media_key, local_uri, display_file_name, availability,
            suppressed_auto_download, verified_at_ms, updated_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(media_key) DO UPDATE SET
            local_uri = excluded.local_uri,
            display_file_name = COALESCE(NULLIF(excluded.display_file_name, ''), local_files.display_file_name),
            availability = excluded.availability,
            suppressed_auto_download = excluded.suppressed_auto_download,
            verified_at_ms = COALESCE(excluded.verified_at_ms, local_files.verified_at_ms),
            updated_at_ms = excluded.updated_at_ms",
        params![
            input.media_key,
            input.local_uri,
            non_empty(&input.display_file_name),
            input.availability,
            i32::from(input.suppressed_auto_download),
            input.verified_at_ms.map(|v| v.max(0)),
            input.updated_at_ms.max(0),
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn next_local_hlc(tx: &Transaction<'_>, now_ms: i64) -> Result<(String, HlcState), String> {
    let device_id = read_meta_value(tx, "installation_id")?;
    let mut state = load_hlc_state(tx)?;
    let version = hlc::tick(&mut state, now_ms, &device_id).map_err(|e| e.to_string())?;
    save_hlc_state(tx, &state)?;
    Ok((version, state))
}

fn record_change<T: Serialize>(
    tx: &Transaction<'_>,
    category: &str,
    entity_kind: &str,
    entity_key: &str,
    op_type: &str,
    version_hlc: &str,
    payload: &T,
    now_ms: i64,
) -> Result<(), String> {
    let op_id = format!("{entity_kind}:{op_type}:{version_hlc}");
    let payload_json = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO changes (op_id, category, entity_kind, entity_key, op_type, version_hlc, payload_json, created_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![op_id, category, entity_kind, entity_key, op_type, version_hlc, payload_json, now_ms.max(0)],
    )
    .map_err(|e| e.to_string())?;
    let seq = tx.last_insert_rowid();
    tx.execute(
        "INSERT INTO category_state (category, latest_seq, compacted_through_seq, view_revision, hydrated_revision)
         VALUES (?1, ?2, 0, 0, 0)
         ON CONFLICT(category) DO UPDATE SET latest_seq = MAX(category_state.latest_seq, excluded.latest_seq)",
        params![category, seq],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

impl SyncStore {
    fn run_local_tx<T>(
        &mut self,
        f: impl FnOnce(&Transaction<'_>) -> Result<T, String>,
    ) -> Result<T, String> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let out = f(&tx)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(out)
    }

    pub fn upsert_history_and_progress(
        &mut self,
        mut history: HistoryInput,
        progress: Option<ProgressInput>,
        locators: Vec<crate::types::LocalLocatorInput>,
        title: Option<crate::types::TitleInput>,
        episode: Option<crate::types::EpisodeInput>,
        now_ms: i64,
    ) -> Result<String, String> {
        self.run_local_tx(|tx| {
            let (hist_ver, _) = next_local_hlc(tx, now_ms)?;
            history.version_hlc = Some(hist_ver.clone());
            match apply_history_upsert(tx, &history, &hist_ver)? {
                ApplyOutcome::RejectedForbidden => {
                    return Err("Local folder items cannot be stored in sync library".into());
                }
                ApplyOutcome::Applied => {
                    record_change(tx, "history", "history", &history.entry_key, "upsert", &hist_ver, &history, now_ms)?;
                }
                ApplyOutcome::Stale => {}
            }
            if let Some(mut prog) = progress {
                let (prog_ver, _) = next_local_hlc(tx, now_ms)?;
                prog.version_hlc = Some(prog_ver.clone());
                match apply_progress_upsert(tx, &prog, &prog_ver)? {
                    ApplyOutcome::RejectedForbidden => {
                        return Err("Local folder progress cannot be stored in sync library".into());
                    }
                    ApplyOutcome::Applied => {
                        record_change(tx, "history", "progress", &prog.playable_key, "upsert", &prog_ver, &prog, now_ms)?;
                    }
                    ApplyOutcome::Stale => {}
                }
            }
            if let Some(t) = title {
                let (tv, _) = next_local_hlc(tx, now_ms)?;
                let ver = t.version_hlc.unwrap_or(tv);
                tx.execute(
                    "INSERT INTO titles (title_key, media_type, provider, link, external_ids_json, display_title, poster, background, updated_at_ms, version_hlc)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                     ON CONFLICT(title_key) DO UPDATE SET
                        display_title = excluded.display_title,
                        poster = COALESCE(excluded.poster, titles.poster),
                        background = COALESCE(excluded.background, titles.background),
                        updated_at_ms = excluded.updated_at_ms,
                        version_hlc = excluded.version_hlc
                     WHERE excluded.version_hlc > titles.version_hlc",
                    params![t.title_key, t.media_type, t.provider, t.link, t.external_ids_json, t.display_title, t.poster, t.background, t.updated_at_ms.max(0), ver],
                )
                .map_err(|e| e.to_string())?;
            }
            if let Some(ep) = episode {
                let (ev, _) = next_local_hlc(tx, now_ms)?;
                let ver = ep.version_hlc.unwrap_or(ev);
                tx.execute(
                    "INSERT INTO episodes (episode_key, title_key, season_number, episode_number, season_title, episode_title, provider_episode_id, edition, version_hlc)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                     ON CONFLICT(episode_key) DO UPDATE SET
                        season_number = COALESCE(excluded.season_number, episodes.season_number),
                        episode_number = COALESCE(excluded.episode_number, episodes.episode_number),
                        season_title = COALESCE(excluded.season_title, episodes.season_title),
                        episode_title = COALESCE(excluded.episode_title, episodes.episode_title),
                        provider_episode_id = COALESCE(excluded.provider_episode_id, episodes.provider_episode_id),
                        edition = COALESCE(excluded.edition, episodes.edition),
                        version_hlc = excluded.version_hlc
                     WHERE excluded.version_hlc > episodes.version_hlc",
                    params![ep.episode_key, ep.title_key, ep.season_number, ep.episode_number, ep.season_title, ep.episode_title, ep.provider_episode_id, ep.edition, ver],
                )
                .map_err(|e| e.to_string())?;
            }
            for loc in locators {
                tx.execute(
                    "INSERT INTO local_locators (portable_key, kind, provider, local_value, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(portable_key) DO UPDATE SET
                        local_value = excluded.local_value,
                        updated_at_ms = MAX(local_locators.updated_at_ms, excluded.updated_at_ms)",
                    params![loc.portable_key, loc.kind, loc.provider, loc.local_value, loc.updated_at_ms.max(0)],
                )
                .map_err(|e| e.to_string())?;
            }
            Ok(hist_ver)
        })
    }

    pub fn hide_title_from_continue_watching(
        &mut self,
        title_key: &str,
        now_ms: i64,
    ) -> Result<u32, String> {
        self.run_local_tx(|tx| {
            let mut stmt = tx
                .prepare(
                    "SELECT entry_key, title_key, playable_key, provider, link, title, is_series, progress_only, last_played_ms
                     FROM history WHERE title_key = ?1 AND visible = 1",
                )
                .map_err(|e| e.to_string())?;
            let rows: Vec<_> = stmt
                .query_map([title_key], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, String>(5)?,
                        row.get::<_, i32>(6)? != 0,
                        row.get::<_, i32>(7)? != 0,
                        row.get::<_, i64>(8)?,
                    ))
                })
                .map_err(|e| e.to_string())?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|e| e.to_string())?;
            drop(stmt);
            let mut hidden_count = 0u32;
            for (entry_key, tk, playable_key, provider, link, title, is_series, progress_only, last_played_ms) in rows {
                let (version, _) = next_local_hlc(tx, now_ms)?;
                let input = HistoryInput {
                    entry_key: entry_key.clone(),
                    title_key: tk,
                    playable_key,
                    provider,
                    link,
                    title,
                    poster: None,
                    background: None,
                    episode_title: None,
                    season_title: None,
                    episode_json: None,
                    media_type: None,
                    is_series,
                    playback_rate: None,
                    last_played_ms,
                    visible: false,
                    progress_only,
                    version_hlc: Some(version.clone()),
                };
                if apply_history_upsert(tx, &input, &version)? == ApplyOutcome::Applied {
                    record_change(tx, "history", "history", &entry_key, "upsert", &version, &input, now_ms)?;
                    hidden_count += 1;
                }
            }
            Ok(hidden_count)
        })
    }

    pub fn upsert_history(&mut self, mut input: HistoryInput, now_ms: i64) -> Result<String, String> {
        self.run_local_tx(|tx| {
            let (version, _) = next_local_hlc(tx, now_ms)?;
            input.version_hlc = Some(version.clone());
            match apply_history_upsert(tx, &input, &version)? {
                ApplyOutcome::RejectedForbidden => {
                    return Err("Local folder items cannot be stored in sync library".into());
                }
                ApplyOutcome::Applied => {
                    record_change(tx, "history", "history", &input.entry_key, "upsert", &version, &input, now_ms)?;
                }
                ApplyOutcome::Stale => {}
            }
            Ok(version)
        })
    }

    pub fn delete_history(&mut self, entry_key: &str, now_ms: i64) -> Result<String, String> {
        self.run_local_tx(|tx| {
            let (version, _) = next_local_hlc(tx, now_ms)?;
            apply_history_delete(tx, entry_key, now_ms, &version)?;
            let payload = serde_json::json!({
                "entryKey": entry_key,
                "deletedAtMs": now_ms.max(0),
                "versionHlc": version,
            });
            record_change(tx, "history", "history", entry_key, "delete", &version, &payload, now_ms)?;
            Ok(version)
        })
    }

    pub fn hide_history_from_continue_watching(
        &mut self,
        entry_key: &str,
        now_ms: i64,
    ) -> Result<Option<String>, String> {
        self.run_local_tx(|tx| {
            let existing: Option<(String, String, String, String, String, bool, bool, i64)> = tx
                .query_row(
                    "SELECT title_key, playable_key, provider, link, title, is_series, progress_only, last_played_ms
                     FROM history WHERE entry_key = ?1",
                    [entry_key],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                            row.get::<_, i32>(5)? != 0,
                            row.get::<_, i32>(6)? != 0,
                            row.get(7)?,
                        ))
                    },
                )
                .optional()
                .map_err(|e| e.to_string())?;
            let Some((title_key, playable_key, provider, link, title, is_series, progress_only, last_played_ms)) = existing else {
                return Ok(None);
            };
            let (version, _) = next_local_hlc(tx, now_ms)?;
            let input = HistoryInput {
                entry_key: entry_key.to_string(),
                title_key,
                playable_key,
                provider,
                link,
                title,
                poster: None,
                background: None,
                episode_title: None,
                season_title: None,
                episode_json: None,
                media_type: None,
                is_series,
                playback_rate: None,
                last_played_ms,
                visible: false,
                progress_only,
                version_hlc: Some(version.clone()),
            };
            if apply_history_upsert(tx, &input, &version)? == ApplyOutcome::Applied {
                record_change(tx, "history", "history", entry_key, "upsert", &version, &input, now_ms)?;
            }
            Ok(Some(version))
        })
    }

    pub fn upsert_progress(&mut self, mut input: ProgressInput, now_ms: i64) -> Result<String, String> {
        self.run_local_tx(|tx| {
            let (version, _) = next_local_hlc(tx, now_ms)?;
            input.version_hlc = Some(version.clone());
            match apply_progress_upsert(tx, &input, &version)? {
                ApplyOutcome::RejectedForbidden => {
                    return Err("Local folder progress cannot be stored in sync library".into());
                }
                ApplyOutcome::Applied => {
                    record_change(tx, "history", "progress", &input.playable_key, "upsert", &version, &input, now_ms)?;
                }
                ApplyOutcome::Stale => {}
            }
            Ok(version)
        })
    }

    pub fn clear_progress(&mut self, now_ms: i64) -> Result<String, String> {
        self.run_local_tx(|tx| {
            let (version, _) = next_local_hlc(tx, now_ms)?;
            let marker = ClearMarkerInput {
                scope: "progress".into(),
                cleared_at_ms: now_ms.max(0),
                version_hlc: version.clone(),
            };
            if apply_progress_clear(tx, &marker)? == ApplyOutcome::Applied {
                record_change(tx, "history", "clear_marker", "progress", "clear", &version, &marker, now_ms)?;
            }
            Ok(version)
        })
    }

    pub fn upsert_watchlist(&mut self, mut input: WatchlistInput, now_ms: i64) -> Result<String, String> {
        self.run_local_tx(|tx| {
            let (version, _) = next_local_hlc(tx, now_ms)?;
            input.version_hlc = Some(version.clone());
            match apply_watchlist_upsert(tx, &input, &version)? {
                ApplyOutcome::RejectedForbidden => {
                    return Err("Local folder items cannot be stored in sync watchlist".into());
                }
                ApplyOutcome::Applied => {
                    record_change(tx, "watchlist", "watchlist", &input.link, "upsert", &version, &input, now_ms)?;
                }
                ApplyOutcome::Stale => {}
            }
            Ok(version)
        })
    }

    pub fn delete_watchlist(&mut self, link: &str, now_ms: i64) -> Result<String, String> {
        self.run_local_tx(|tx| {
            let (version, _) = next_local_hlc(tx, now_ms)?;
            apply_watchlist_delete(tx, link, now_ms, &version)?;
            let payload = serde_json::json!({
                "link": link,
                "deletedAtMs": now_ms.max(0),
                "versionHlc": version,
            });
            record_change(tx, "watchlist", "watchlist", link, "delete", &version, &payload, now_ms)?;
            Ok(version)
        })
    }

    pub fn upsert_collection(&mut self, mut input: CollectionInput, now_ms: i64) -> Result<String, String> {
        self.run_local_tx(|tx| {
            let (version, _) = next_local_hlc(tx, now_ms)?;
            input.version_hlc = Some(version.clone());
            if apply_collection_upsert(tx, &input, &version)? == ApplyOutcome::Applied {
                record_change(tx, "watchlist", "collection", &input.id, "upsert", &version, &input, now_ms)?;
            }
            Ok(version)
        })
    }

    pub fn delete_collection(&mut self, id: &str, now_ms: i64) -> Result<String, String> {
        self.run_local_tx(|tx| {
            let (version, _) = next_local_hlc(tx, now_ms)?;
            apply_collection_delete(tx, id, now_ms, &version)?;
            let payload = serde_json::json!({
                "id": id,
                "deletedAtMs": now_ms.max(0),
                "versionHlc": version,
            });
            record_change(tx, "watchlist", "collection", id, "delete", &version, &payload, now_ms)?;
            Ok(version)
        })
    }

    pub fn add_membership(
        &mut self,
        watchlist_link: &str,
        collection_id: &str,
        now_ms: i64,
    ) -> Result<String, String> {
        self.run_local_tx(|tx| {
            let (version, _) = next_local_hlc(tx, now_ms)?;
            let input = MembershipInput {
                watchlist_link: watchlist_link.to_string(),
                collection_id: collection_id.to_string(),
                version_hlc: Some(version.clone()),
            };
            match apply_membership_upsert(tx, &input, &version)? {
                ApplyOutcome::RejectedForbidden => {
                    return Err("Local folder items cannot have sync memberships".into());
                }
                ApplyOutcome::Applied => {
                    let key = membership_entity_key(watchlist_link, collection_id);
                    record_change(tx, "watchlist", "membership", &key, "upsert", &version, &input, now_ms)?;
                }
                ApplyOutcome::Stale => {}
            }
            Ok(version)
        })
    }

    pub fn remove_membership(
        &mut self,
        watchlist_link: &str,
        collection_id: &str,
        now_ms: i64,
    ) -> Result<String, String> {
        self.run_local_tx(|tx| {
            let (version, _) = next_local_hlc(tx, now_ms)?;
            apply_membership_delete(tx, watchlist_link, collection_id, now_ms, &version)?;
            let key = membership_entity_key(watchlist_link, collection_id);
            let payload = serde_json::json!({
                "watchlistLink": watchlist_link,
                "collectionId": collection_id,
                "deletedAtMs": now_ms.max(0),
                "versionHlc": version,
            });
            record_change(tx, "watchlist", "membership", &key, "delete", &version, &payload, now_ms)?;
            Ok(version)
        })
    }

    pub fn stage_upload_asset(&mut self, id: &str, asset: &AssetInput) -> Result<(), String> {
        if is_forbidden_local(asset.provider.as_deref(), asset.info_url.as_deref().unwrap_or("")) {
            return Err("Local folder items cannot be stored as sync assets".into());
        }
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        self.run_local_tx(|tx| {
            tx.execute(
                "INSERT INTO pending_upload_assets (transfer_id, asset_json, updated_at_ms)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(transfer_id) DO UPDATE SET
                    asset_json = excluded.asset_json,
                    updated_at_ms = excluded.updated_at_ms",
                params![id, serde_json::to_string(asset).map_err(|e| e.to_string())?, now_ms.max(0)],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
    }

    pub fn upsert_asset_and_local_file(
        &mut self,
        mut asset: AssetInput,
        local_file: Option<LocalFileInput>,
        locators: Vec<crate::types::LocalLocatorInput>,
        now_ms: i64,
    ) -> Result<String, String> {
        self.run_local_tx(|tx| {
            let (version, _) = next_local_hlc(tx, now_ms)?;
            asset.version_hlc = Some(version.clone());
            match apply_asset_upsert(tx, &asset, &version)? {
                ApplyOutcome::RejectedForbidden => {
                    return Err("Local folder items cannot be stored as sync assets".into());
                }
                ApplyOutcome::Applied => {
                    record_change(tx, "assets", "asset", &asset.media_key, "upsert", &version, &asset, now_ms)?;
                }
                ApplyOutcome::Stale => {}
            }
            if let Some(lf) = local_file {
                apply_local_file_upsert(tx, &lf)?;
            }
            for loc in locators {
                tx.execute(
                    "INSERT INTO local_locators (portable_key, kind, provider, local_value, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(portable_key) DO UPDATE SET
                        local_value = excluded.local_value,
                        updated_at_ms = MAX(local_locators.updated_at_ms, excluded.updated_at_ms)",
                    params![loc.portable_key, loc.kind, loc.provider, loc.local_value, loc.updated_at_ms.max(0)],
                )
                .map_err(|e| e.to_string())?;
            }
            Ok(version)
        })
    }

    pub fn pending_upload_asset(&self, id: &str) -> Result<AssetInput, String> {
        let json: String = self.conn.query_row(
            "SELECT asset_json FROM pending_upload_assets WHERE transfer_id = ?1",
            [id], |row| row.get(0),
        ).map_err(|e| e.to_string())?;
        serde_json::from_str(&json).map_err(|e| e.to_string())
    }

    pub fn register_verified_upload(&mut self, mut asset: AssetInput, file: LocalFileInput) -> Result<(), String> {
        self.run_local_tx(|tx| {
            let (version, _) = next_local_hlc(tx, file.updated_at_ms)?;
            asset.version_hlc = Some(version.clone());
            if asset.media_key != file.media_key ||
                !matches!(apply_asset_upsert(tx, &asset, &version)?, ApplyOutcome::Applied) {
                return Err("Invalid or stale upload asset".into());
            }
            apply_local_file_upsert(tx, &file)?;
            record_change(tx, "assets", "asset", &asset.media_key, "upsert", &version, &asset, file.updated_at_ms)?;
            Ok(())
        })
    }

    pub fn upsert_asset(&mut self, mut input: AssetInput, now_ms: i64) -> Result<String, String> {
        self.run_local_tx(|tx| {
            let (version, _) = next_local_hlc(tx, now_ms)?;
            input.version_hlc = Some(version.clone());
            match apply_asset_upsert(tx, &input, &version)? {
                ApplyOutcome::RejectedForbidden => {
                    return Err("Local folder items cannot be stored as sync assets".into());
                }
                ApplyOutcome::Applied => {
                    record_change(tx, "assets", "asset", &input.media_key, "upsert", &version, &input, now_ms)?;
                }
                ApplyOutcome::Stale => {}
            }
            Ok(version)
        })
    }

    pub fn delete_asset(&mut self, media_key: &str, now_ms: i64) -> Result<String, String> {
        self.run_local_tx(|tx| {
            let (version, _) = next_local_hlc(tx, now_ms)?;
            apply_asset_delete(tx, media_key, now_ms, &version)?;
            let payload = serde_json::json!({
                "mediaKey": media_key,
                "deletedAtMs": now_ms.max(0),
                "versionHlc": version,
            });
            record_change(tx, "assets", "asset", media_key, "delete", &version, &payload, now_ms)?;
            Ok(version)
        })
    }

    pub fn upsert_local_file(&mut self, input: LocalFileInput) -> Result<(), String> {
        self.run_local_tx(|tx| apply_local_file_upsert(tx, &input))
    }

    pub fn remove_local_file(&mut self, media_key: &str, now_ms: i64) -> Result<(), String> {
        self.run_local_tx(|tx| {
            tx.execute(
                "INSERT INTO local_files (
                    media_key, local_uri, display_file_name, availability,
                    suppressed_auto_download, verified_at_ms, updated_at_ms
                 ) VALUES (?1, '', NULL, 'suppressed', 1, NULL, ?2)
                 ON CONFLICT(media_key) DO UPDATE SET
                    availability = 'suppressed',
                    suppressed_auto_download = 1,
                    updated_at_ms = excluded.updated_at_ms",
                params![media_key, now_ms.max(0)],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
    }

    pub fn upsert_device(&mut self, input: DeviceInput) -> Result<(), String> {
        let categories_json =
            serde_json::to_string(&input.allowed_categories).map_err(|e| e.to_string())?;
        let share_mode = if input.asset_share_mode == "all" { "all" } else { "selected" };
        self.run_local_tx(|tx| {
            tx.execute(
                "INSERT INTO devices (
                    device_id, display_name, public_identity, pairing_state,
                    allowed_categories_json, last_contact_ms, last_sync_ms, asset_share_mode, created_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(device_id) DO UPDATE SET
                    display_name = excluded.display_name,
                    public_identity = COALESCE(excluded.public_identity, devices.public_identity),
                    pairing_state = excluded.pairing_state,
                    allowed_categories_json = excluded.allowed_categories_json,
                    last_contact_ms = COALESCE(excluded.last_contact_ms, devices.last_contact_ms),
                    last_sync_ms = COALESCE(excluded.last_sync_ms, devices.last_sync_ms),
                    asset_share_mode = excluded.asset_share_mode",
                params![
                    input.device_id,
                    input.display_name,
                    non_empty(&input.public_identity),
                    input.pairing_state,
                    categories_json,
                    input.last_contact_ms.map(|v| v.max(0)),
                    input.last_sync_ms.map(|v| v.max(0)),
                    share_mode,
                    input.created_at_ms.max(0),
                ],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
    }

    pub fn set_device_asset_share_mode(&mut self, device_id: &str, mode: &str) -> Result<(), String> {
        if mode != "selected" && mode != "all" {
            return Err("Invalid asset_share_mode".into());
        }
        self.run_local_tx(|tx| {
            tx.execute(
                "UPDATE devices SET asset_share_mode = ?2 WHERE device_id = ?1",
                params![device_id, mode],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
    }

    pub fn set_peer_shared_asset(
        &mut self,
        peer_device_id: &str,
        media_key: &str,
        shared: bool,
        now_ms: i64,
    ) -> Result<(), String> {
        self.run_local_tx(|tx| {
            tx.execute(
                "INSERT INTO peer_shared_assets (peer_device_id, media_key, shared, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(peer_device_id, media_key) DO UPDATE SET
                    shared = excluded.shared,
                    updated_at_ms = excluded.updated_at_ms",
                params![peer_device_id, media_key, i32::from(shared), now_ms.max(0)],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
    }

    pub fn remove_device(&mut self, device_id: &str) -> Result<(), String> {
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        self.run_local_tx(|tx| {
            let _ = cancel_transfers_for_peer_tx(tx, device_id, Some("unpaired"), now_ms)?;
            tx.execute("DELETE FROM devices WHERE device_id = ?1", [device_id])
                .map_err(|e| e.to_string())?;
            tx.execute(
                "DELETE FROM peer_state WHERE peer_device_id = ?1",
                [device_id],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
    }

    pub fn update_asset_local_digest(
        &mut self,
        media_key: &str,
        digest_sha256: &str,
        total_bytes: i64,
        verified_at_ms: i64,
    ) -> Result<(), String> {
        let digest_lower = digest_sha256.trim().to_ascii_lowercase();
        if !is_valid_sha256_hex(&digest_lower) {
            return Err("Invalid SHA-256 hex digest".into());
        }
        if total_bytes < 0 {
            return Err("total_bytes must be non-negative".into());
        }
        self.run_local_tx(|tx| {
            tx.execute(
                "UPDATE assets SET digest_sha256 = ?2, total_bytes = ?3 WHERE media_key = ?1",
                params![media_key, digest_lower, total_bytes],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "UPDATE local_files SET verified_at_ms = ?2, updated_at_ms = ?2 WHERE media_key = ?1",
                params![media_key, verified_at_ms.max(0)],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
    }

    pub fn upsert_transfer(&mut self, input: TransferInput) -> Result<TransferRecord, String> {
        if input.transfer_id.trim().is_empty() {
            return Err("transfer_id is required".into());
        }
        if input.direction != "download" && input.direction != "upload" {
            return Err(format!("Unsupported transfer direction: {}", input.direction));
        }
        if input.total_bytes < 0 || input.verified_bytes < 0 {
            return Err("Transfer byte counts must be non-negative".into());
        }
        let digest = input
            .digest_sha256
            .as_deref()
            .map(|d| d.trim().to_ascii_lowercase())
            .filter(|d| !d.is_empty());
        if let Some(ref d) = digest {
            if !is_valid_sha256_hex(d) {
                return Err("Invalid transfer SHA-256 digest".into());
            }
        }
        let record = TransferRecord {
            transfer_id: input.transfer_id,
            peer_device_id: input.peer_device_id,
            media_key: input.media_key,
            digest_sha256: digest,
            direction: input.direction,
            destination_uri: non_empty(&input.destination_uri).map(str::to_string),
            temp_uri: non_empty(&input.temp_uri).map(str::to_string),
            total_bytes: input.total_bytes,
            verified_bytes: input.verified_bytes,
            state: input.state,
            pause_reason: non_empty(&input.pause_reason).map(str::to_string),
            attempts: input.attempts.max(0),
            initiation_mode: if input.initiation_mode == "automatic" { "automatic".into() } else { "manual".into() },
            user_intent: match input.user_intent.as_str() {
                "user_paused" | "user_cancelled" => input.user_intent,
                _ => "active".into(),
            },
            source_fingerprint: non_empty(&input.source_fingerprint).map(str::to_string),
            receipt_json: non_empty(&input.receipt_json).map(str::to_string),
            download_root: non_empty(&input.download_root).map(str::to_string),
            updated_at_ms: input.updated_at_ms.max(0),
        };
        self.run_local_tx(|tx| {
            let existing_state: Option<String> = tx
                .query_row(
                    "SELECT state FROM transfers WHERE transfer_id = ?1",
                    [&record.transfer_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            if let Some(ref ex) = existing_state {
                if (ex == "completed" || ex == "cancelled") && ex != &record.state {
                    return Err(format!("Cannot transition terminal transfer state from {ex} to {}", record.state));
                }
            }
            tx.execute(
                "INSERT INTO transfers (
                    transfer_id, peer_device_id, media_key, digest_sha256, direction,
                    destination_uri, temp_uri, total_bytes, verified_bytes, state,
                    pause_reason, attempts, initiation_mode, user_intent,
                    source_fingerprint, receipt_json, download_root, updated_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
                 ON CONFLICT(transfer_id) DO UPDATE SET
                    peer_device_id = excluded.peer_device_id,
                    media_key = excluded.media_key,
                    digest_sha256 = excluded.digest_sha256,
                    direction = excluded.direction,
                    destination_uri = excluded.destination_uri,
                    temp_uri = excluded.temp_uri,
                    total_bytes = excluded.total_bytes,
                    verified_bytes = excluded.verified_bytes,
                    state = excluded.state,
                    pause_reason = excluded.pause_reason,
                    attempts = excluded.attempts,
                    initiation_mode = excluded.initiation_mode,
                    user_intent = excluded.user_intent,
                    source_fingerprint = COALESCE(excluded.source_fingerprint, transfers.source_fingerprint),
                    receipt_json = COALESCE(excluded.receipt_json, transfers.receipt_json),
                    download_root = COALESCE(excluded.download_root, transfers.download_root),
                    updated_at_ms = excluded.updated_at_ms",
                params![
                    record.transfer_id,
                    record.peer_device_id,
                    record.media_key,
                    record.digest_sha256,
                    record.direction,
                    record.destination_uri,
                    record.temp_uri,
                    record.total_bytes,
                    record.verified_bytes,
                    record.state,
                    record.pause_reason,
                    record.attempts,
                    record.initiation_mode,
                    record.user_intent,
                    record.source_fingerprint,
                    record.receipt_json,
                    record.download_root,
                    record.updated_at_ms,
                ],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })?;
        Ok(record)
    }

    pub fn delete_transfer(&mut self, transfer_id: &str) -> Result<(), String> {
        self.run_local_tx(|tx| {
            tx.execute(
                "DELETE FROM verified_ranges WHERE transfer_id = ?1",
                [transfer_id],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "DELETE FROM transfers WHERE transfer_id = ?1",
                [transfer_id],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
    }

    pub fn cancel_transfers_for_peer(
        &mut self,
        peer_device_id: &str,
        pause_reason: Option<&str>,
        now_ms: i64,
    ) -> Result<Vec<TransferRecord>, String> {
        self.run_local_tx(|tx| cancel_transfers_for_peer_tx(tx, peer_device_id, pause_reason, now_ms))
    }

    pub fn record_verified_range(&mut self, input: VerifiedRangeInput) -> Result<i64, String> {
        if input.start_byte < 0 || input.end_byte <= input.start_byte {
            return Err("Invalid verified byte range".into());
        }
        let chunk_sha = input
            .chunk_sha256
            .as_deref()
            .map(|d| d.trim().to_ascii_lowercase())
            .filter(|d| !d.is_empty());
        if let Some(ref d) = chunk_sha {
            if !is_valid_sha256_hex(d) {
                return Err("Invalid chunk SHA-256 digest".into());
            }
        }
        self.run_local_tx(|tx| {
            let state: Option<String> = tx
                .query_row(
                    "SELECT state FROM transfers WHERE transfer_id = ?1",
                    [&input.transfer_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            match state.as_deref() {
                None => return Err("Transfer not found".into()),
                Some("completed") | Some("cancelled") => {
                    return Err("Cannot record verified range on terminal transfer".into());
                }
                _ => {}
            }
            tx.execute(
                "INSERT INTO verified_ranges (transfer_id, start_byte, end_byte, chunk_sha256, verified_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(transfer_id, start_byte) DO UPDATE SET
                    end_byte = MAX(verified_ranges.end_byte, excluded.end_byte),
                    chunk_sha256 = COALESCE(excluded.chunk_sha256, verified_ranges.chunk_sha256),
                    verified_at_ms = excluded.verified_at_ms",
                params![
                    input.transfer_id,
                    input.start_byte,
                    input.end_byte,
                    chunk_sha,
                    input.verified_at_ms.max(0),
                ],
            )
            .map_err(|e| e.to_string())?;
            let total_verified: i64 = tx
                .query_row(
                    "SELECT COALESCE(SUM(end_byte - start_byte), 0) FROM verified_ranges WHERE transfer_id = ?1",
                    [&input.transfer_id],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())?;
            tx.execute(
                "UPDATE transfers SET verified_bytes = ?2, updated_at_ms = ?3 WHERE transfer_id = ?1",
                params![input.transfer_id, total_verified, input.verified_at_ms.max(0)],
            )
            .map_err(|e| e.to_string())?;
            Ok(total_verified)
        })
    }

    pub fn clear_verified_ranges(&mut self, transfer_id: &str, now_ms: i64) -> Result<(), String> {
        self.run_local_tx(|tx| {
            tx.execute(
                "DELETE FROM verified_ranges WHERE transfer_id = ?1",
                [transfer_id],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "UPDATE transfers SET verified_bytes = 0, updated_at_ms = ?2 WHERE transfer_id = ?1",
                params![transfer_id, now_ms.max(0)],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
    }

    pub fn add_network_usage(&mut self, input: NetworkUsageInput) -> Result<NetworkUsageRecord, String> {
        if input.bytes < 0 {
            return Err("bytes must be non-negative".into());
        }
        let ts = input.updated_at_ms.max(0);
        self.run_local_tx(|tx| {
            tx.execute(
                "INSERT INTO network_usage (period_key, interface_kind, category, direction, bytes, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(period_key, interface_kind, category, direction) DO UPDATE SET
                    bytes = network_usage.bytes + excluded.bytes,
                    updated_at_ms = excluded.updated_at_ms",
                params![
                    input.period_key,
                    input.interface_kind,
                    input.category,
                    input.direction,
                    input.bytes,
                    ts,
                ],
            )
            .map_err(|e| e.to_string())?;
            tx.query_row(
                "SELECT period_key, interface_kind, category, direction, bytes, updated_at_ms
                 FROM network_usage
                 WHERE period_key = ?1 AND interface_kind = ?2 AND category = ?3 AND direction = ?4",
                params![
                    input.period_key,
                    input.interface_kind,
                    input.category,
                    input.direction,
                ],
                |row| {
                    Ok(NetworkUsageRecord {
                        period_key: row.get(0)?,
                        interface_kind: row.get(1)?,
                        category: row.get(2)?,
                        direction: row.get(3)?,
                        bytes: row.get(4)?,
                        updated_at_ms: row.get(5)?,
                    })
                },
            )
            .map_err(|e| e.to_string())
        })
    }

    pub fn touch_device_contact(&mut self, device_id: &str, now_ms: i64) -> Result<(), String> {
        self.run_local_tx(|tx| {
            tx.execute(
                "UPDATE devices SET last_contact_ms = ?2 WHERE device_id = ?1",
                params![device_id, now_ms.max(0)],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
    }

    pub fn touch_device_sync(&mut self, device_id: &str, now_ms: i64) -> Result<(), String> {
        self.run_local_tx(|tx| {
            tx.execute(
                "UPDATE devices SET last_contact_ms = ?2, last_sync_ms = ?2 WHERE device_id = ?1",
                params![device_id, now_ms.max(0)],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
    }

    pub fn mark_category_hydrated(&mut self, category: &str, revision: i64) -> Result<(), String> {
        self.run_local_tx(|tx| {
            tx.execute(
                "INSERT INTO category_state (category, latest_seq, compacted_through_seq, view_revision, hydrated_revision)
                 VALUES (?1, 0, 0, ?2, ?2)
                 ON CONFLICT(category) DO UPDATE SET
                    hydrated_revision = MAX(category_state.hydrated_revision, excluded.hydrated_revision)",
                params![category, revision.max(0)],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
    }

    pub fn clear_rejected_ops(&mut self, peer_device_id: Option<&str>) -> Result<(), String> {
        self.run_local_tx(|tx| {
            match peer_device_id {
                Some(peer) => tx.execute("DELETE FROM rejected_ops WHERE peer_device_id = ?1", [peer]),
                None => tx.execute("DELETE FROM rejected_ops", []),
            }
            .map_err(|e| e.to_string())?;
            Ok(())
        })
    }

    pub fn upsert_local_locators(&mut self, locators: Vec<crate::types::LocalLocatorInput>) -> Result<(), String> {
        self.run_local_tx(|tx| {
            for loc in locators {
                tx.execute(
                    "INSERT INTO local_locators (portable_key, kind, provider, local_value, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(portable_key) DO UPDATE SET
                        local_value = excluded.local_value,
                        updated_at_ms = MAX(local_locators.updated_at_ms, excluded.updated_at_ms)",
                    params![loc.portable_key, loc.kind, loc.provider, loc.local_value, loc.updated_at_ms.max(0)],
                )
                .map_err(|e| e.to_string())?;
            }
            Ok(())
        })
    }

    pub fn set_meta_value(&mut self, key: &str, value: &str) -> Result<(), String> {
        self.run_local_tx(|tx| crate::schema::write_meta_value(tx, key, value))
    }

    pub fn register_verified_upload_and_complete_transfer(
        &mut self,
        transfer_id: &str,
        mut asset: AssetInput,
        file: LocalFileInput,
        receipt_json: &str,
        now_ms: i64,
    ) -> Result<TransferRecord, String> {
        self.run_local_tx(|tx| {
            let state: Option<String> = tx
                .query_row(
                    "SELECT state FROM transfers WHERE transfer_id = ?1",
                    [transfer_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            match state.as_deref() {
                Some("cancelled") => return Err("Transfer cancelled".into()),
                None => return Err("Transfer not found".into()),
                _ => {}
            }
            let (version, _) = next_local_hlc(tx, file.updated_at_ms)?;
            asset.version_hlc = Some(version.clone());
            if asset.media_key != file.media_key
                || !matches!(apply_asset_upsert(tx, &asset, &version)?, ApplyOutcome::Applied)
            {
                return Err("Invalid or stale upload asset".into());
            }
            apply_local_file_upsert(tx, &file)?;
            record_change(tx, "assets", "asset", &asset.media_key, "upsert", &version, &asset, file.updated_at_ms)?;
            tx.execute(
                "UPDATE transfers
                 SET state = 'completed',
                     destination_uri = ?2,
                     temp_uri = NULL,
                     verified_bytes = total_bytes,
                     pause_reason = NULL,
                     receipt_json = ?3,
                     updated_at_ms = ?4
                 WHERE transfer_id = ?1",
                params![transfer_id, file.local_uri, receipt_json, now_ms.max(0)],
            )
            .map_err(|e| e.to_string())?;
            tx.execute("DELETE FROM pending_upload_assets WHERE transfer_id = ?1", [transfer_id])
                .map_err(|e| e.to_string())?;
            tx.query_row(
                "SELECT transfer_id, peer_device_id, media_key, digest_sha256, direction,
                        destination_uri, temp_uri, total_bytes, verified_bytes, state,
                        pause_reason, attempts, initiation_mode, user_intent,
                        source_fingerprint, receipt_json, download_root, updated_at_ms
                 FROM transfers WHERE transfer_id = ?1",
                [transfer_id],
                |row| {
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
                },
            )
            .map_err(|e| e.to_string())
        })
    }

    pub fn stage_snapshot_page(
        &mut self,
        batch_id: &str,
        peer_device_id: &str,
        category: &str,
        db_generation: &str,
        page_index: i64,
        changes: &[crate::types::SyncChange],
        now_ms: i64,
    ) -> Result<(), String> {
        let json = serde_json::to_string(changes).map_err(|e| e.to_string())?;
        self.run_local_tx(|tx| {
            tx.execute(
                "INSERT INTO incoming_snapshot_staging (
                    batch_id, peer_device_id, category, db_generation, page_index, changes_json, created_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(batch_id, page_index) DO UPDATE SET
                    changes_json = excluded.changes_json,
                    created_at_ms = excluded.created_at_ms",
                params![batch_id, peer_device_id, category, db_generation, page_index, json, now_ms.max(0)],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
    }

    pub fn discard_staged_snapshot(&mut self, batch_id: &str) -> Result<(), String> {
        self.run_local_tx(|tx| {
            tx.execute("DELETE FROM incoming_snapshot_staging WHERE batch_id = ?1", [batch_id])
                .map_err(|e| e.to_string())?;
            Ok(())
        })
    }

    pub fn commit_staged_snapshot(
        &mut self,
        batch_id: &str,
        peer_device_id: &str,
        category: &str,
        db_generation: &str,
        expected_pages: usize,
        now_ms: i64,
        max_drift_ms: i64,
    ) -> Result<crate::types::ApplyBatchResult, String> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let mut stmt = tx
            .prepare(
                "SELECT page_index, changes_json FROM incoming_snapshot_staging
                 WHERE batch_id = ?1 AND peer_device_id = ?2 AND category = ?3 AND db_generation = ?4
                 ORDER BY page_index ASC",
            )
            .map_err(|e| e.to_string())?;
        let pages: Vec<(i64, String)> = stmt
            .query_map(params![batch_id, peer_device_id, category, db_generation], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?;
        drop(stmt);
        if pages.len() != expected_pages {
            return Err("Incomplete staged snapshot".into());
        }
        let mut total = crate::types::ApplyBatchResult {
            applied: 0,
            skipped_duplicate: 0,
            skipped_stale: 0,
            rejected: Vec::new(),
        };
        for (idx, (page_idx, json)) in pages.iter().enumerate() {
            if *page_idx != idx as i64 {
                return Err("Missing snapshot page index".into());
            }
            let changes: Vec<crate::types::SyncChange> =
                serde_json::from_str(json).map_err(|e| e.to_string())?;
            let res = SyncStore::apply_remote_changes_in_tx(
                &tx,
                peer_device_id,
                category,
                &changes,
                None,
                now_ms,
                max_drift_ms,
            )?;
            total.applied += res.applied;
            total.skipped_duplicate += res.skipped_duplicate;
            total.skipped_stale += res.skipped_stale;
            total.rejected.extend(res.rejected);
        }
        tx.execute("DELETE FROM incoming_snapshot_staging WHERE batch_id = ?1", [batch_id])
            .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE devices SET last_contact_ms = ?2, last_sync_ms = ?2 WHERE device_id = ?1",
            params![peer_device_id, now_ms.max(0)],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(total)
    }

    pub fn set_peer_receive_state(
        &mut self,
        peer_device_id: &str,
        category: &str,
        db_generation: Option<&str>,
        receive_cursor: i64,
        now_ms: i64,
    ) -> Result<(), String> {
        self.run_local_tx(|tx| {
            tx.execute(
                "INSERT INTO peer_state (
                    peer_device_id, category, db_generation, receive_cursor, acked_send_cursor, updated_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, 0, ?5)
                 ON CONFLICT(peer_device_id, category) DO UPDATE SET
                    db_generation = excluded.db_generation,
                    receive_cursor = excluded.receive_cursor,
                    updated_at_ms = excluded.updated_at_ms",
                params![
                    peer_device_id,
                    category,
                    db_generation,
                    receive_cursor.max(0),
                    now_ms.max(0),
                ],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
    }

    pub fn upsert_feed_catalog(
        &mut self,
        mut input: FeedCatalogInput,
        now_ms: i64,
    ) -> Result<String, String> {
        self.run_local_tx(|tx| {
            let (version, _) = next_local_hlc(tx, now_ms)?;
            input.version_hlc = Some(version.clone());
            match apply_feed_catalog_upsert(tx, &input, &version)? {
                ApplyOutcome::RejectedForbidden => {
                    return Err("Invalid feed catalog".into());
                }
                ApplyOutcome::Applied => {
                    record_change(
                        tx,
                        "feed",
                        "feed_catalog",
                        &input.id,
                        "upsert",
                        &version,
                        &input,
                        now_ms,
                    )?;
                }
                ApplyOutcome::Stale => {}
            }
            Ok(version)
        })
    }

    pub fn delete_feed_catalog(&mut self, id: &str, now_ms: i64) -> Result<String, String> {
        self.run_local_tx(|tx| {
            let (version, _) = next_local_hlc(tx, now_ms)?;
            apply_feed_catalog_delete(tx, id, now_ms, &version)?;
            let payload = serde_json::json!({
                "id": id,
                "deletedAtMs": now_ms.max(0),
                "versionHlc": version,
            });
            record_change(tx, "feed", "feed_catalog", id, "delete", &version, &payload, now_ms)?;
            Ok(version)
        })
    }

    pub fn upsert_feed_settings(
        &mut self,
        mut input: FeedSettingsInput,
        now_ms: i64,
    ) -> Result<String, String> {
        self.run_local_tx(|tx| {
            let (version, _) = next_local_hlc(tx, now_ms)?;
            input.version_hlc = Some(version.clone());
            if apply_feed_settings_upsert(tx, &input, &version)? == ApplyOutcome::Applied {
                record_change(
                    tx,
                    "feed",
                    "feed_settings",
                    "display",
                    "upsert",
                    &version,
                    &input,
                    now_ms,
                )?;
            }
            Ok(version)
        })
    }

    pub fn upsert_provider_source(
        &mut self,
        mut input: ProviderSourceInput,
        now_ms: i64,
    ) -> Result<String, String> {
        self.run_local_tx(|tx| {
            let (version, _) = next_local_hlc(tx, now_ms)?;
            input.version_hlc = Some(version.clone());
            match apply_provider_source_upsert(tx, &input, &version)? {
                ApplyOutcome::RejectedForbidden => {
                    return Err("Provider source must be a valid remote HTTPS URL".into());
                }
                ApplyOutcome::Applied => {
                    record_change(
                        tx,
                        "providers",
                        "provider_source",
                        input.author.trim(),
                        "upsert",
                        &version,
                        &input,
                        now_ms,
                    )?;
                }
                ApplyOutcome::Stale => {}
            }
            Ok(version)
        })
    }

    pub fn delete_provider_source(&mut self, author: &str, now_ms: i64) -> Result<String, String> {
        self.run_local_tx(|tx| {
            let (version, _) = next_local_hlc(tx, now_ms)?;
            if apply_provider_source_delete(tx, author, now_ms, &version)?
                == ApplyOutcome::RejectedForbidden
            {
                return Err("Invalid provider source author".into());
            }
            let payload = serde_json::json!({
                "author": author.trim(),
                "deletedAtMs": now_ms.max(0),
                "versionHlc": version,
            });
            record_change(
                tx,
                "providers",
                "provider_source",
                author.trim(),
                "delete",
                &version,
                &payload,
                now_ms,
            )?;
            Ok(version)
        })
    }

    pub fn upsert_provider_state(
        &mut self,
        mut input: ProviderStateInput,
        now_ms: i64,
    ) -> Result<String, String> {
        self.run_local_tx(|tx| {
            let (version, _) = next_local_hlc(tx, now_ms)?;
            input.version_hlc = Some(version.clone());
            match apply_provider_state_upsert(tx, &input, &version)? {
                ApplyOutcome::RejectedForbidden => {
                    return Err("Invalid provider state identifier".into());
                }
                ApplyOutcome::Applied => {
                    let key = provider_state_key(input.source_author.trim(), input.provider_value.trim());
                    record_change(
                        tx,
                        "providers",
                        "provider_state",
                        &key,
                        "upsert",
                        &version,
                        &input,
                        now_ms,
                    )?;
                }
                ApplyOutcome::Stale => {}
            }
            Ok(version)
        })
    }

    pub fn reset_for_backup_restore(&mut self) -> Result<crate::types::StoreMeta, String> {
        self.restore_backup_rows(Default::default(), true, &[])
    }

    pub fn erase_all_data(&mut self) -> Result<crate::types::StoreMeta, String> {
        self.run_local_tx(reset_all_tables_tx)?;
        let _ = self.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        self.get_meta()
    }
}

const RESET_TABLES: &[&str] = &[
    "devices",
    "titles",
    "title_aliases",
    "episodes",
    "progress",
    "history",
    "watchlist",
    "collections",
    "memberships",
    "feed_catalogs",
    "feed_settings",
    "provider_sources",
    "provider_states",
    "assets",
    "local_files",
    "deletions",
    "clear_markers",
    "changes",
    "applied_ops",
    "rejected_ops",
    "category_state",
    "peer_state",
    "snapshot_pushes",
    "transfers",
    "verified_ranges",
    "pending_upload_assets",
    "incoming_snapshot_staging",
    "local_locators",
    "peer_shared_assets",
    "network_usage",
    "migration_state",
    "migration_unrecognized",
];

fn reset_all_tables_tx(tx: &Transaction<'_>) -> Result<(), String> {
    tx.execute_batch("DROP TABLE IF EXISTS private_snapshot_cursors").map_err(|e| e.to_string())?;
    for table in RESET_TABLES {
        tx.execute(&format!("DELETE FROM {table}"), [])
            .map_err(|e| e.to_string())?;
    }
    tx.execute(
        "UPDATE meta SET value = lower(hex(randomblob(16))) WHERE key = 'installation_id'",
        [],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE meta SET value = lower(hex(randomblob(16))) WHERE key = 'db_generation'",
        [],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE meta SET value = '0' WHERE key = 'hlc_physical_ms'",
        [],
    )
    .map_err(|e| e.to_string())?;
    tx.execute("UPDATE meta SET value = '0' WHERE key = 'hlc_logical'", [])
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restore_rotates_trust_with_library_preserved_and_erase_removes_it() {
        let mut store = SyncStore::open_in_memory().unwrap();
        let before = store.get_meta().unwrap();
        store
            .conn
            .execute(
                "INSERT INTO devices (device_id, display_name, pairing_state, created_at_ms)
                 VALUES ('peer-1', 'Phone', 'trusted', 1000)",
                [],
            )
            .unwrap();
        store
            .upsert_watchlist(
                WatchlistInput {
                    link: "/movie/1".into(),
                    title: "Movie".into(),
                    poster: "".into(),
                    provider: "prov-a".into(),
                    external_item_json: None,
                    updated_at_ms: 1000,
                    version_hlc: None,
                },
                1000,
            )
            .unwrap();

        let before_restore = store.get_meta().unwrap();
        let after_restore = store.reset_for_backup_restore().unwrap();
        assert_ne!(after_restore.installation_id, before.installation_id);
        assert_ne!(after_restore.db_generation, before.db_generation);
        assert_ne!(after_restore.installation_id, after_restore.db_generation);
        assert_eq!(after_restore.hlc_physical_ms, before_restore.hlc_physical_ms);
        assert_eq!(after_restore.hlc_logical, before_restore.hlc_logical);
        let devices: u32 = store
            .conn
            .query_row("SELECT COUNT(*) FROM devices", [], |r| r.get(0))
            .unwrap();
        assert_eq!(devices, 0);
        assert_eq!(store.get_library_counts().unwrap().watchlist, 1);

        store
            .conn
            .execute(
                "INSERT INTO devices (device_id, display_name, pairing_state, created_at_ms)
                 VALUES ('peer-2', 'Phone 2', 'trusted', 2000)",
                [],
            )
            .unwrap();
        let after_erase = store.erase_all_data().unwrap();
        assert_ne!(after_erase.installation_id, after_restore.installation_id);
        assert_ne!(after_erase.db_generation, after_restore.db_generation);
        assert_ne!(after_erase.installation_id, after_erase.db_generation);
        let devices_after_erase: u32 = store
            .conn
            .query_row("SELECT COUNT(*) FROM devices", [], |r| r.get(0))
            .unwrap();
        assert_eq!(devices_after_erase, 0);
        assert_eq!(store.get_library_counts().unwrap().watchlist, 0);
        assert_eq!(after_erase.hlc_physical_ms, 0);
        assert_eq!(after_erase.hlc_logical, 0);
    }
}
