use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde::Deserialize;

use crate::hlc::{self, HlcError};
use crate::mutations::{
    apply_asset_delete, apply_asset_upsert, apply_collection_delete, apply_collection_upsert,
    apply_feed_catalog_delete, apply_feed_catalog_upsert, apply_feed_settings_upsert,
    apply_history_delete, apply_history_upsert, apply_membership_delete, apply_membership_upsert,
    apply_progress_clear, apply_progress_upsert,
    apply_provider_state_upsert, apply_raw_deletion,
    apply_watchlist_delete, apply_watchlist_upsert, is_forbidden_local, ApplyOutcome,
};
use crate::schema::{load_hlc_state, save_hlc_state};
use crate::types::{
    ApplyBatchResult, AssetInput, ClearMarkerInput, CollectionInput, DeletionInput,
    FeedCatalogInput, FeedSettingsInput, HistoryInput, MembershipInput, ProgressInput,
    ProviderStateInput, RejectedOp, SyncChange, WatchlistInput,
};
use crate::SyncStore;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeletePayload {
    #[serde(default)]
    deleted_at_ms: Option<i64>,
    #[serde(default)]
    watchlist_link: Option<String>,
    #[serde(default)]
    collection_id: Option<String>,
}

fn dispatch_change(
    tx: &rusqlite::Transaction<'_>,
    change: &SyncChange,
    now_ms: i64,
) -> Result<ApplyOutcome, String> {
    match (change.entity_kind.as_str(), change.op_type.as_str()) {
        ("history", "upsert") => {
            let input: HistoryInput =
                serde_json::from_str(&change.payload_json).map_err(|e| e.to_string())?;
            if change.entity_key != input.entry_key {
                return Err("entity_key_mismatch".into());
            }
            apply_history_upsert(tx, &input, &change.version_hlc)
        }
        ("history", "delete") => {
            let payload: DeletePayload =
                serde_json::from_str(&change.payload_json).map_err(|e| e.to_string())?;
            apply_history_delete(
                tx,
                &change.entity_key,
                payload.deleted_at_ms.unwrap_or(now_ms),
                &change.version_hlc,
            )
        }
        ("progress", "upsert") => {
            let input: ProgressInput =
                serde_json::from_str(&change.payload_json).map_err(|e| e.to_string())?;
            if change.entity_key != input.playable_key {
                return Err("entity_key_mismatch".into());
            }
            apply_progress_upsert(tx, &input, &change.version_hlc)
        }
        ("progress", "delete") => {
            let payload: DeletePayload =
                serde_json::from_str(&change.payload_json).map_err(|e| e.to_string())?;
            apply_raw_deletion(
                tx,
                &DeletionInput {
                    entity_kind: "progress".into(),
                    entity_key: change.entity_key.clone(),
                    deleted_at_ms: payload.deleted_at_ms.unwrap_or(now_ms),
                    version_hlc: change.version_hlc.clone(),
                    extra_json: None,
                },
            )
        }
        ("clear_marker", "clear") => {
            let mut input: ClearMarkerInput =
                serde_json::from_str(&change.payload_json).map_err(|e| e.to_string())?;
            if change.entity_key != "progress" || input.scope != "progress" {
                return Err("entity_key_mismatch".into());
            }
            input.version_hlc = change.version_hlc.clone();
            apply_progress_clear(tx, &input)
        }
        ("watchlist", "upsert") => {
            let input: WatchlistInput =
                serde_json::from_str(&change.payload_json).map_err(|e| e.to_string())?;
            if change.entity_key != input.link {
                return Err("entity_key_mismatch".into());
            }
            apply_watchlist_upsert(tx, &input, &change.version_hlc)
        }
        ("watchlist", "delete") => {
            if is_forbidden_local(None, &change.entity_key) {
                return Ok(ApplyOutcome::RejectedForbidden);
            }
            let payload: DeletePayload =
                serde_json::from_str(&change.payload_json).map_err(|e| e.to_string())?;
            apply_watchlist_delete(
                tx,
                &change.entity_key,
                payload.deleted_at_ms.unwrap_or(now_ms),
                &change.version_hlc,
            )
        }
        ("collection", "upsert") => {
            let input: CollectionInput =
                serde_json::from_str(&change.payload_json).map_err(|e| e.to_string())?;
            if change.entity_key != input.id {
                return Err("entity_key_mismatch".into());
            }
            apply_collection_upsert(tx, &input, &change.version_hlc)
        }
        ("collection", "delete") => {
            let payload: DeletePayload =
                serde_json::from_str(&change.payload_json).map_err(|e| e.to_string())?;
            apply_collection_delete(
                tx,
                &change.entity_key,
                payload.deleted_at_ms.unwrap_or(now_ms),
                &change.version_hlc,
            )
        }
        ("membership", "upsert") => {
            let input: MembershipInput =
                serde_json::from_str(&change.payload_json).map_err(|e| e.to_string())?;
            if change.entity_key != crate::mutations::membership_entity_key(&input.watchlist_link, &input.collection_id) {
                return Err("entity_key_mismatch".into());
            }
            apply_membership_upsert(tx, &input, &change.version_hlc)
        }
        ("membership", "delete") => {
            let payload: DeletePayload =
                serde_json::from_str(&change.payload_json).map_err(|e| e.to_string())?;
            let (wl_link, col_id) = match (payload.watchlist_link, payload.collection_id) {
                (Some(w), Some(c)) => (w, c),
                _ => {
                    let pair: [String; 2] =
                        serde_json::from_str(&change.entity_key).map_err(|e| e.to_string())?;
                    (pair[0].clone(), pair[1].clone())
                }
            };
            if change.entity_key != crate::mutations::membership_entity_key(&wl_link, &col_id) {
                return Err("entity_key_mismatch".into());
            }
            apply_membership_delete(
                tx,
                &wl_link,
                &col_id,
                payload.deleted_at_ms.unwrap_or(now_ms),
                &change.version_hlc,
            )
        }
        ("asset", "upsert") => {
            let input: AssetInput =
                serde_json::from_str(&change.payload_json).map_err(|e| e.to_string())?;
            if change.entity_key != input.media_key {
                return Err("entity_key_mismatch".into());
            }
            apply_asset_upsert(tx, &input, &change.version_hlc)
        }
        ("asset", "delete") => {
            let payload: DeletePayload =
                serde_json::from_str(&change.payload_json).map_err(|e| e.to_string())?;
            apply_asset_delete(
                tx,
                &change.entity_key,
                payload.deleted_at_ms.unwrap_or(now_ms),
                &change.version_hlc,
            )
        }
        ("feed_catalog", "upsert") => {
            let input: FeedCatalogInput =
                serde_json::from_str(&change.payload_json).map_err(|e| e.to_string())?;
            if change.entity_key != input.id {
                return Err("entity_key_mismatch".into());
            }
            apply_feed_catalog_upsert(tx, &input, &change.version_hlc)
        }
        ("feed_catalog", "delete") => {
            let payload: DeletePayload =
                serde_json::from_str(&change.payload_json).map_err(|e| e.to_string())?;
            apply_feed_catalog_delete(
                tx,
                &change.entity_key,
                payload.deleted_at_ms.unwrap_or(now_ms),
                &change.version_hlc,
            )
        }
        ("feed_settings", "upsert") => {
            let input: FeedSettingsInput =
                serde_json::from_str(&change.payload_json).map_err(|e| e.to_string())?;
            if change.entity_key != "display" {
                return Err("entity_key_mismatch".into());
            }
            apply_feed_settings_upsert(tx, &input, &change.version_hlc)
        }
        ("provider_source", _) => Ok(ApplyOutcome::Stale),
        ("provider_state", "upsert") => {
            let input: ProviderStateInput =
                serde_json::from_str(&change.payload_json).map_err(|e| e.to_string())?;
            if change.entity_key != crate::mutations::provider_state_key(&input.source_author, &input.provider_value) {
                return Err("entity_key_mismatch".into());
            }
            apply_provider_state_upsert(tx, &input, &change.version_hlc)
        }
        _ => Err(format!(
            "unsupported_op: {}:{}",
            change.entity_kind, change.op_type
        )),
    }
}

fn is_retryable_rejection(reason: &str) -> bool {
    reason == "clock_skew"
}

fn record_rejected_op(
    tx: &rusqlite::Transaction<'_>,
    peer_device_id: &str,
    category: &str,
    change: &SyncChange,
    reason: &str,
    retryable: bool,
    now_ms: i64,
) -> Result<(), String> {
    tx.execute(
        "INSERT INTO rejected_ops (
            peer_device_id, category, op_id, entity_kind, entity_key,
            reason, retryable, rejected_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(peer_device_id, op_id) DO UPDATE SET
            reason = excluded.reason,
            retryable = excluded.retryable,
            rejected_at_ms = excluded.rejected_at_ms",
        params![
            peer_device_id,
            category,
            change.op_id,
            change.entity_kind,
            change.entity_key,
            reason,
            i32::from(retryable),
            now_ms.max(0),
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

impl SyncStore {
    pub fn apply_remote_changes(
        &mut self,
        peer_device_id: &str,
        category: &str,
        changes: &[SyncChange],
        next_cursor: Option<i64>,
        now_ms: i64,
        max_drift_ms: i64,
    ) -> Result<ApplyBatchResult, String> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        Self::apply_remote_changes_in_tx(&tx, peer_device_id, category, changes, next_cursor, now_ms, max_drift_ms)
            .and_then(|res| {
                tx.commit().map_err(|e| e.to_string())?;
                Ok(res)
            })
    }

    pub(crate) fn apply_remote_changes_in_tx(
        tx: &rusqlite::Transaction<'_>,
        peer_device_id: &str,
        category: &str,
        changes: &[SyncChange],
        next_cursor: Option<i64>,
        now_ms: i64,
        max_drift_ms: i64,
    ) -> Result<ApplyBatchResult, String> {
        let mut hlc_state = load_hlc_state(tx)?;
        let mut result = ApplyBatchResult {
            applied: 0,
            skipped_duplicate: 0,
            skipped_stale: 0,
            rejected: Vec::new(),
        };

        for change in changes {
            if change.op_id.trim().is_empty()
                || change.category.trim().is_empty()
                || change.entity_kind.trim().is_empty()
                || change.entity_key.trim().is_empty()
                || change.op_type.trim().is_empty()
                || change.version_hlc.trim().is_empty()
            {
                let reason = "missing_required_field".to_string();
                record_rejected_op(tx, peer_device_id, category, change, &reason, false, now_ms)?;
                if !change.op_id.trim().is_empty() {
                    tx.execute(
                        "INSERT OR IGNORE INTO applied_ops (op_id, peer_device_id, applied_at_ms) VALUES (?1, ?2, ?3)",
                        params![change.op_id, peer_device_id, now_ms.max(0)],
                    )
                    .map_err(|e| e.to_string())?;
                }
                result.rejected.push(RejectedOp {
                    op_id: change.op_id.clone(),
                    reason,
                    retryable: false,
                });
                continue;
            }

            let expected_category = match change.entity_kind.as_str() {
                "history" | "progress" | "clear_marker" => "history",
                "watchlist" | "collection" | "membership" => "watchlist",
                "asset" => "assets",
                "feed_catalog" | "feed_settings" => "feed",
                "provider_state" | "provider_source" => "providers",
                _ => "",
            };
            if change.category != category || category != expected_category {
                let reason = "category_mismatch".to_string();
                record_rejected_op(tx, peer_device_id, category, change, &reason, false, now_ms)?;
                tx.execute(
                    "INSERT OR IGNORE INTO applied_ops (op_id, peer_device_id, applied_at_ms) VALUES (?1, ?2, ?3)",
                    params![change.op_id, peer_device_id, now_ms.max(0)],
                )
                .map_err(|e| e.to_string())?;
                result.rejected.push(RejectedOp {
                    op_id: change.op_id.clone(),
                    reason,
                    retryable: false,
                });
                continue;
            }

            let already_applied: Option<i32> = tx
                .query_row(
                    "SELECT 1 FROM applied_ops WHERE op_id = ?1",
                    [&change.op_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            if already_applied.is_some() {
                result.skipped_duplicate += 1;
                continue;
            }

            if change.entity_kind == "provider_source" {
                tx.execute(
                    "INSERT INTO applied_ops (op_id, peer_device_id, applied_at_ms) VALUES (?1, ?2, ?3)",
                    params![change.op_id, peer_device_id, now_ms.max(0)],
                )
                .map_err(|e| e.to_string())?;
                result.skipped_stale += 1;
                continue;
            }

            if let Err(err) = hlc::receive(&mut hlc_state, &change.version_hlc, now_ms, max_drift_ms)
            {
                let reason = match err {
                    HlcError::ClockSkew { .. } => "clock_skew".into(),
                    other => other.to_string(),
                };
                let retryable = is_retryable_rejection(&reason);
                record_rejected_op(tx, peer_device_id, category, change, &reason, retryable, now_ms)?;
                if !retryable {
                    tx.execute(
                        "INSERT OR IGNORE INTO applied_ops (op_id, peer_device_id, applied_at_ms) VALUES (?1, ?2, ?3)",
                        params![change.op_id, peer_device_id, now_ms.max(0)],
                    )
                    .map_err(|e| e.to_string())?;
                }
                result.rejected.push(RejectedOp {
                    op_id: change.op_id.clone(),
                    reason,
                    retryable,
                });
                continue;
            }

            let outcome = match dispatch_change(tx, change, now_ms) {
                Ok(o) => o,
                Err(reason) => {
                    record_rejected_op(tx, peer_device_id, category, change, &reason, false, now_ms)?;
                    tx.execute(
                        "INSERT OR IGNORE INTO applied_ops (op_id, peer_device_id, applied_at_ms) VALUES (?1, ?2, ?3)",
                        params![change.op_id, peer_device_id, now_ms.max(0)],
                    )
                    .map_err(|e| e.to_string())?;
                    result.rejected.push(RejectedOp {
                        op_id: change.op_id.clone(),
                        reason,
                        retryable: false,
                    });
                    continue;
                }
            };

            if outcome == ApplyOutcome::RejectedForbidden {
                let reason = "forbidden_local_record".to_string();
                record_rejected_op(tx, peer_device_id, category, change, &reason, false, now_ms)?;
                tx.execute(
                    "INSERT OR IGNORE INTO applied_ops (op_id, peer_device_id, applied_at_ms) VALUES (?1, ?2, ?3)",
                    params![change.op_id, peer_device_id, now_ms.max(0)],
                )
                .map_err(|e| e.to_string())?;
                result.rejected.push(RejectedOp {
                    op_id: change.op_id.clone(),
                    reason,
                    retryable: false,
                });
                continue;
            }

            tx.execute(
                "INSERT INTO applied_ops (op_id, peer_device_id, applied_at_ms) VALUES (?1, ?2, ?3)",
                params![change.op_id, peer_device_id, now_ms.max(0)],
            )
            .map_err(|e| e.to_string())?;

            tx.execute(
                "DELETE FROM rejected_ops WHERE peer_device_id = ?1 AND op_id = ?2",
                params![peer_device_id, change.op_id],
            )
            .map_err(|e| e.to_string())?;

            match outcome {
                ApplyOutcome::Applied => {
                    result.applied += 1;
                    // Forward applied remote ops with original op_id/version_hlc (is_remote = 1)
                    // so multi-peer hubs converge without minting fake local edits or echoing back.
                    if change.entity_kind != "provider_source" {
                        tx.execute(
                            "INSERT OR IGNORE INTO changes (
                                op_id, category, entity_kind, entity_key, op_type,
                                version_hlc, payload_json, created_at_ms, is_remote, origin_peer_id
                             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9)",
                            params![
                                change.op_id,
                                category,
                                change.entity_kind,
                                change.entity_key,
                                change.op_type,
                                change.version_hlc,
                                change.payload_json,
                                now_ms.max(0),
                                peer_device_id,
                            ],
                        )
                        .map_err(|e| e.to_string())?;
                        let seq: Option<i64> = tx
                            .query_row(
                                "SELECT seq FROM changes WHERE op_id = ?1",
                                params![change.op_id],
                                |r| r.get(0),
                            )
                            .optional()
                            .map_err(|e| e.to_string())?;
                        if let Some(seq) = seq {
                            tx.execute(
                                "INSERT INTO category_state (category, latest_seq, compacted_through_seq, view_revision, hydrated_revision)
                                 VALUES (?1, ?2, 0, 0, 0)
                                 ON CONFLICT(category) DO UPDATE SET
                                    latest_seq = MAX(category_state.latest_seq, excluded.latest_seq)",
                                params![category, seq],
                            )
                            .map_err(|e| e.to_string())?;
                        }
                    }
                }
                ApplyOutcome::Stale => result.skipped_stale += 1,
                ApplyOutcome::RejectedForbidden => {}
            }
        }

        save_hlc_state(tx, &hlc_state)?;

        if result.applied > 0 {
            tx.execute(
                "INSERT INTO category_state (category, latest_seq, compacted_through_seq, view_revision, hydrated_revision)
                 VALUES (?1, 0, 0, 1, 0)
                 ON CONFLICT(category) DO UPDATE SET view_revision = category_state.view_revision + 1",
                [category],
            )
            .map_err(|e| e.to_string())?;
        }

        let has_retryable = result.rejected.iter().any(|r| r.retryable);
        if let Some(cursor) = next_cursor.filter(|_| !has_retryable) {
            tx.execute(
                "INSERT INTO peer_state (peer_device_id, category, receive_cursor, acked_send_cursor, updated_at_ms)
                 VALUES (?1, ?2, ?3, 0, ?4)
                 ON CONFLICT(peer_device_id, category) DO UPDATE SET
                    receive_cursor = MAX(peer_state.receive_cursor, excluded.receive_cursor),
                    updated_at_ms = excluded.updated_at_ms",
                params![peer_device_id, category, cursor.max(0), now_ms.max(0)],
            )
            .map_err(|e| e.to_string())?;
        }

        Ok(result)
    }
}
