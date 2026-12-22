use rusqlite::{params, TransactionBehavior};

use crate::hlc::{self, HlcState, MAX_CLOCK_DRIFT_MS};
use crate::mutations::{
    apply_asset_upsert, apply_collection_upsert, apply_history_upsert, apply_local_file_upsert,
    apply_membership_upsert, apply_progress_clear, apply_progress_upsert, apply_raw_deletion,
    apply_watchlist_upsert,
};
use crate::schema::{load_hlc_state, read_meta_value, save_hlc_state};
use crate::types::MigrationBatchPayload;
use crate::SyncStore;

fn advance_hlc_safely(state: &mut HlcState, candidate_hlc: &str, now_ms: i64) {
    if let Ok(parsed) = hlc::parse_hlc(candidate_hlc) {
        let max_allowed = now_ms.saturating_add(MAX_CLOCK_DRIFT_MS);
        if parsed.physical_ms <= max_allowed {
            if parsed.physical_ms > state.physical_ms {
                state.physical_ms = parsed.physical_ms;
                state.logical = parsed.logical;
            } else if parsed.physical_ms == state.physical_ms && parsed.logical > state.logical {
                state.logical = parsed.logical;
            }
        }
    }
}

fn ensure_version_hlc(explicit: &Option<String>, fallback_ms: i64, device_id: &str) -> String {
    if let Some(v) = explicit.as_deref() {
        if !v.is_empty() {
            return v.to_string();
        }
    }
    hlc::from_legacy_timestamp(fallback_ms, device_id)
}

impl SyncStore {
    pub fn commit_migration_batch(
        &mut self,
        migration_id: &str,
        source_kind: &str,
        checkpoint_json: &str,
        inventory_json: Option<&str>,
        batch: MigrationBatchPayload,
        now_ms: i64,
    ) -> Result<(), String> {
        self.commit_migration_batch_with_meta(
            migration_id,
            source_kind,
            checkpoint_json,
            inventory_json,
            batch,
            None,
            None,
            None,
            now_ms,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn commit_migration_batch_with_meta(
        &mut self,
        migration_id: &str,
        source_kind: &str,
        checkpoint_json: &str,
        inventory_json: Option<&str>,
        batch: MigrationBatchPayload,
        source_fingerprint: Option<&str>,
        schema_version: Option<u32>,
        baseline_json: Option<&str>,
        now_ms: i64,
    ) -> Result<(), String> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let device_id = read_meta_value(&tx, "installation_id")?;
        let mut hlc_state = load_hlc_state(&tx)?;

        for marker in &batch.clear_markers {
            apply_progress_clear(&tx, marker)?;
            advance_hlc_safely(&mut hlc_state, &marker.version_hlc, now_ms);
        }

        for deletion in &batch.deletions {
            apply_raw_deletion(&tx, deletion)?;
            advance_hlc_safely(&mut hlc_state, &deletion.version_hlc, now_ms);
        }

        for title in &batch.titles {
            let version = ensure_version_hlc(&title.version_hlc, title.updated_at_ms, &device_id);
            tx.execute(
                "INSERT INTO titles (title_key, media_type, provider, link, external_ids_json, display_title, poster, background, updated_at_ms, version_hlc)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                 ON CONFLICT(title_key) DO UPDATE SET
                    media_type = COALESCE(excluded.media_type, titles.media_type),
                    provider = COALESCE(excluded.provider, titles.provider),
                    link = COALESCE(excluded.link, titles.link),
                    external_ids_json = COALESCE(excluded.external_ids_json, titles.external_ids_json),
                    display_title = excluded.display_title,
                    poster = COALESCE(excluded.poster, titles.poster),
                    background = COALESCE(excluded.background, titles.background),
                    updated_at_ms = excluded.updated_at_ms,
                    version_hlc = excluded.version_hlc
                 WHERE excluded.version_hlc > titles.version_hlc",
                params![title.title_key, title.media_type, title.provider, title.link, title.external_ids_json, title.display_title, title.poster, title.background, title.updated_at_ms.max(0), version],
            )
            .map_err(|e| e.to_string())?;
            advance_hlc_safely(&mut hlc_state, &version, now_ms);
        }

        for alias in &batch.title_aliases {
            tx.execute(
                "INSERT OR IGNORE INTO title_aliases (alias_key, title_key, provider, created_at_ms)
                 VALUES (?1, ?2, ?3, ?4)",
                params![alias.alias_key, alias.title_key, alias.provider, alias.created_at_ms.max(0)],
            )
            .map_err(|e| e.to_string())?;
        }

        for ep in &batch.episodes {
            let version = ensure_version_hlc(&ep.version_hlc, now_ms, &device_id);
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
                params![ep.episode_key, ep.title_key, ep.season_number, ep.episode_number, ep.season_title, ep.episode_title, ep.provider_episode_id, ep.edition, version],
            )
            .map_err(|e| e.to_string())?;
            advance_hlc_safely(&mut hlc_state, &version, now_ms);
        }

        for collection in &batch.collections {
            let version = ensure_version_hlc(&collection.version_hlc, collection.updated_at_ms, &device_id);
            apply_collection_upsert(&tx, collection, &version)?;
            advance_hlc_safely(&mut hlc_state, &version, now_ms);
        }

        for item in &batch.watchlist {
            let version = ensure_version_hlc(&item.version_hlc, item.updated_at_ms, &device_id);
            apply_watchlist_upsert(&tx, item, &version)?;
            advance_hlc_safely(&mut hlc_state, &version, now_ms);
        }

        for membership in &batch.memberships {
            let version = ensure_version_hlc(&membership.version_hlc, 0, &device_id);
            apply_membership_upsert(&tx, membership, &version)?;
            advance_hlc_safely(&mut hlc_state, &version, now_ms);
        }

        for entry in &batch.history {
            let version = ensure_version_hlc(&entry.version_hlc, entry.last_played_ms, &device_id);
            apply_history_upsert(&tx, entry, &version)?;
            advance_hlc_safely(&mut hlc_state, &version, now_ms);
        }

        for prog in &batch.progress {
            let version = ensure_version_hlc(&prog.version_hlc, prog.last_played_ms, &device_id);
            apply_progress_upsert(&tx, prog, &version)?;
            advance_hlc_safely(&mut hlc_state, &version, now_ms);
        }

        for asset in &batch.assets {
            let version = ensure_version_hlc(&asset.version_hlc, asset.updated_at_ms, &device_id);
            apply_asset_upsert(&tx, asset, &version)?;
            advance_hlc_safely(&mut hlc_state, &version, now_ms);
        }

        for local_file in &batch.local_files {
            apply_local_file_upsert(&tx, local_file)?;
        }

        for loc in &batch.local_locators {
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

        for bad in &batch.unrecognized {
            tx.execute(
                "INSERT OR IGNORE INTO migration_unrecognized (migration_id, record_kind, reason, raw_json, created_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![migration_id, bad.record_kind, bad.reason, bad.raw_json, now_ms.max(0)],
            )
            .map_err(|e| e.to_string())?;
        }

        save_hlc_state(&tx, &hlc_state)?;

        tx.execute(
            "INSERT INTO migration_state (
                migration_id, source_kind, status, checkpoint_json, inventory_json,
                source_fingerprint, schema_version, baseline_json, updated_at_ms
             ) VALUES (?1, ?2, 'in_progress', ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(migration_id) DO UPDATE SET
                source_kind = excluded.source_kind,
                status = 'in_progress',
                checkpoint_json = excluded.checkpoint_json,
                inventory_json = COALESCE(excluded.inventory_json, migration_state.inventory_json),
                source_fingerprint = COALESCE(excluded.source_fingerprint, migration_state.source_fingerprint),
                schema_version = COALESCE(excluded.schema_version, migration_state.schema_version),
                baseline_json = COALESCE(excluded.baseline_json, migration_state.baseline_json),
                updated_at_ms = excluded.updated_at_ms",
            params![
                migration_id,
                source_kind,
                checkpoint_json,
                inventory_json,
                source_fingerprint,
                schema_version.map(|v| v as i64),
                baseline_json,
                now_ms.max(0)
            ],
        )
        .map_err(|e| e.to_string())?;

        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn finalize_migration(
        &mut self,
        migration_id: &str,
        validation_json: &str,
        status: &str,
        now_ms: i64,
    ) -> Result<(), String> {
        if status != "completed" && status != "failed" {
            return Err(format!("Invalid migration final status: {status}"));
        }
        let completed_at = if status == "completed" {
            Some(now_ms.max(0))
        } else {
            None
        };
        let updated = self
            .conn
            .execute(
                "UPDATE migration_state
                 SET status = ?2, validation_json = ?3, updated_at_ms = ?4, completed_at_ms = ?5
                 WHERE migration_id = ?1",
                params![migration_id, status, validation_json, now_ms.max(0), completed_at],
            )
            .map_err(|e| e.to_string())?;
        if updated == 0 {
            self.conn
                .execute(
                    "INSERT INTO migration_state (
                        migration_id, source_kind, status, checkpoint_json, validation_json, updated_at_ms, completed_at_ms
                     ) VALUES (?1, 'v1', ?2, '{}', ?3, ?4, ?5)",
                    params![migration_id, status, validation_json, now_ms.max(0), completed_at],
                )
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}
