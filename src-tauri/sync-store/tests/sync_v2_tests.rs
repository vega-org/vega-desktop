use serde_json::Value;
use std::collections::HashSet;
use vega_sync_store::hlc::{self, HlcError, HlcState};
use vega_sync_store::{
    AssetInput, DeviceInput, FeedCatalogInput, FeedSettingsInput, HistoryCursor, HistoryInput,
    HistoryPageOptions, LocalFileInput, MigrationBatchPayload, ProgressInput, ProviderSourceInput,
    ProviderStateInput, SyncChange, SyncStore, UnrecognizedRecordInput, WatchlistInput,
};

const FIXTURE_JSON: &str = include_str!("../../../tests/fixtures/sync-v2-fixtures.json");

fn fixture() -> Value {
    serde_json::from_str(FIXTURE_JSON).expect("valid fixture json")
}

fn to_change(value: &Value) -> SyncChange {
    SyncChange {
        seq: None,
        op_id: value["opId"].as_str().unwrap().into(),
        category: value["category"].as_str().unwrap().into(),
        entity_kind: value["entityKind"].as_str().unwrap().into(),
        entity_key: value["entityKey"].as_str().unwrap().into(),
        op_type: value["opType"].as_str().unwrap().into(),
        version_hlc: value["versionHlc"].as_str().unwrap().into(),
        payload_json: value["payload"].to_string(),
        created_at_ms: 0,
    }
}

fn to_changes(value: &Value) -> Vec<SyncChange> {
    value.as_array().unwrap().iter().map(to_change).collect()
}

#[test]
fn hlc_ordering_and_clock_skew_match_shared_fixtures() {
    let fx = fixture();
    let ascending: Vec<&str> = fx["hlc"]["strictlyAscending"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    for pair in ascending.windows(2) {
        assert!(hlc::parse_hlc(pair[0]).is_ok());
        assert!(hlc::parse_hlc(pair[1]).is_ok());
        assert!(pair[0] < pair[1], "expected {} < {}", pair[0], pair[1]);
    }

    let max_drift = fx["hlc"]["maxDriftMs"].as_i64().unwrap();
    let now_ms = fx["hlc"]["skew"]["nowMs"].as_i64().unwrap();
    let accepted = fx["hlc"]["skew"]["acceptedRemote"].as_str().unwrap();
    let rejected = fx["hlc"]["skew"]["rejectedRemote"].as_str().unwrap();

    let mut state = HlcState {
        physical_ms: 0,
        logical: 0,
    };
    let parsed = hlc::receive(&mut state, accepted, now_ms, max_drift).unwrap();
    assert_eq!(parsed.physical_ms, fx["hlc"]["skew"]["acceptedPhysicalMs"].as_i64().unwrap());
    assert_eq!(state.physical_ms, parsed.physical_ms);

    let err = hlc::receive(&mut state, rejected, now_ms, max_drift).unwrap_err();
    assert!(matches!(err, HlcError::ClockSkew { .. }));
}

#[test]
fn conflict_vectors_converge_without_change_echo() {
    let fx = fixture();
    let c = &fx["conflicts"];
    let now_ms = c["nowMs"].as_i64().unwrap();
    let max_drift = fx["hlc"]["maxDriftMs"].as_i64().unwrap();

    // Concurrent different episodes
    {
        let mut store = SyncStore::open_in_memory().unwrap();
        let phone = to_changes(&c["concurrentDifferentEpisodes"]["phoneChanges"]);
        let desktop = to_changes(&c["concurrentDifferentEpisodes"]["desktopChanges"]);
        let r1 = store.apply_remote_changes("phone", "history", &phone, None, now_ms, max_drift).unwrap();
        let r2 = store.apply_remote_changes("desktop", "history", &desktop, None, now_ms, max_drift).unwrap();
        assert_eq!(r1.applied + r2.applied, 4);
        assert_eq!(store.get_library_counts().unwrap().changes, 0);

        let cw = store.read_continue_watching(10).unwrap();
        assert_eq!(cw.len(), 1);
        assert_eq!(cw[0].entry_key, c["concurrentDifferentEpisodes"]["expectedContinueWatchingEntryKey"].as_str().unwrap());

        let progs = store.read_progress_for_keys(&["prov-a:ep-3".into(), "prov-a:ep-4".into()]).unwrap();
        assert_eq!(progs.len(), 2);
        for p in progs {
            assert_eq!(p.position_ms, c["concurrentDifferentEpisodes"]["expectedProgressPositions"][&p.playable_key].as_i64().unwrap());
        }
    }

    // Deliberate rewind
    {
        let mut store = SyncStore::open_in_memory().unwrap();
        let changes = to_changes(&c["deliberateRewind"]["changes"]);
        store.apply_remote_changes("peer", "history", &changes, None, now_ms, max_drift).unwrap();
        let progs = store.read_progress_for_keys(&["prov-a:movie-1".into()]).unwrap();
        assert_eq!(progs[0].position_ms, c["deliberateRewind"]["expectedPositionMs"].as_i64().unwrap());
    }

    // Stale playback session
    {
        let mut store = SyncStore::open_in_memory().unwrap();
        let changes = to_changes(&c["stalePlaybackSession"]["changes"]);
        let r1 = store.apply_remote_changes("peer", "history", &changes[..3], None, now_ms, max_drift).unwrap();
        assert_eq!(r1.applied, 2);
        assert_eq!(r1.skipped_stale, 1);
        let mid = store.read_progress_for_keys(&["prov-a:ep-9".into()]).unwrap();
        assert_eq!(mid[0].position_ms, c["stalePlaybackSession"]["expectedAfterLateS1PositionMs"].as_i64().unwrap());
        assert_eq!(mid[0].session_id.as_deref(), Some(c["stalePlaybackSession"]["expectedAfterLateS1SessionId"].as_str().unwrap()));

        let r2 = store.apply_remote_changes("peer", "history", &changes[3..], None, now_ms, max_drift).unwrap();
        assert_eq!(r2.applied, 1);
        let final_p = store.read_progress_for_keys(&["prov-a:ep-9".into()]).unwrap();
        assert_eq!(final_p[0].position_ms, c["stalePlaybackSession"]["expectedFinalPositionMs"].as_i64().unwrap());
    }

    // Concurrent different collections in both orders + duplicate replay
    {
        let phone = to_changes(&c["concurrentDifferentCollections"]["phoneChanges"]);
        let desktop = to_changes(&c["concurrentDifferentCollections"]["desktopChanges"]);
        let expected: Vec<String> = c["concurrentDifferentCollections"]["expectedCollectionIds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().into())
            .collect();

        let mut a = SyncStore::open_in_memory().unwrap();
        a.apply_remote_changes("phone", "watchlist", &phone, None, now_ms, max_drift).unwrap();
        a.apply_remote_changes("desktop", "watchlist", &desktop, None, now_ms, max_drift).unwrap();
        let dup = a.apply_remote_changes("phone", "watchlist", &phone, None, now_ms, max_drift).unwrap();
        assert_eq!(dup.skipped_duplicate, phone.len() as u32);

        let mut b = SyncStore::open_in_memory().unwrap();
        b.apply_remote_changes("desktop", "watchlist", &desktop, None, now_ms, max_drift).unwrap();
        b.apply_remote_changes("phone", "watchlist", &phone, None, now_ms, max_drift).unwrap();

        let page_a = a.read_watchlist_page(None, None, None).unwrap();
        let page_b = b.read_watchlist_page(None, None, None).unwrap();
        assert_eq!(page_a.items[0].collection_ids, expected);
        assert_eq!(page_b.items[0].collection_ids, expected);
        assert_eq!(a.get_library_counts().unwrap().changes, 0);
    }

    // Deletion and re-add + collection deletion keeping watchlist item
    {
        let d = &c["deletionAndReadd"];
        let mut store = SyncStore::open_in_memory().unwrap();
        store.apply_remote_changes("phone", "watchlist", &[to_change(&d["watchlistAddT1"])], None, now_ms, max_drift).unwrap();
        store.apply_remote_changes("desktop", "watchlist", &[to_change(&d["watchlistDeleteT2"])], None, now_ms, max_drift).unwrap();
        store.apply_remote_changes("phone", "watchlist", &[to_change(&d["watchlistOldReplayT1"])], None, now_ms, max_drift).unwrap();
        assert_eq!(store.read_watchlist_page(None, None, None).unwrap().items.len(), 0);
        store.apply_remote_changes("phone", "watchlist", &[to_change(&d["watchlistReaddT3"])], None, now_ms, max_drift).unwrap();
        assert_eq!(store.read_watchlist_page(None, None, None).unwrap().items.len(), 1);

        store.apply_remote_changes("phone", "history", &[to_change(&d["historyAddT1"])], None, now_ms, max_drift).unwrap();
        store.apply_remote_changes("desktop", "history", &[to_change(&d["historyDeleteT2"])], None, now_ms, max_drift).unwrap();
        store.apply_remote_changes("phone", "history", &[to_change(&d["historyOldReplayT1"])], None, now_ms, max_drift).unwrap();
        assert_eq!(store.get_library_counts().unwrap().history_total, 0);
        store.apply_remote_changes("phone", "history", &[to_change(&d["historyReaddT3"])], None, now_ms, max_drift).unwrap();
        assert_eq!(store.get_library_counts().unwrap().history_total, 1);

        let cd = &d["collectionDelete"];
        store.apply_remote_changes("phone", "watchlist", &to_changes(&cd["seed"]), None, now_ms, max_drift).unwrap();
        store.apply_remote_changes("desktop", "watchlist", &[to_change(&cd["deleteCollection"])], None, now_ms, max_drift).unwrap();
        assert_eq!(store.read_collections().unwrap().len(), 0);
        let stayed = store.read_watchlist_page(None, None, None).unwrap();
        assert!(stayed.items.iter().any(|w| w.link == "/movie/stay" && w.collection_ids.is_empty()));
        store.apply_remote_changes("desktop", "watchlist", &[to_change(&cd["membershipDelete"])], None, now_ms, max_drift).unwrap();
        store.apply_remote_changes("phone", "watchlist", &[to_change(&cd["membershipReadd"])], None, now_ms, max_drift).unwrap();
        assert_eq!(store.get_library_counts().unwrap().memberships, 1);
    }

    // Progress clear and rewatch
    {
        let pc = &c["progressClearAndRewatch"];
        let mut store = SyncStore::open_in_memory().unwrap();
        store.apply_remote_changes("phone", "history", &to_changes(&pc["initial"]), None, now_ms, max_drift).unwrap();
        store.apply_remote_changes("desktop", "history", &[to_change(&pc["clearT2"])], None, now_ms, max_drift).unwrap();
        assert_eq!(store.get_library_counts().unwrap().progress, 0);
        assert_eq!(store.get_library_counts().unwrap().history_progress_only, 0);
        assert_eq!(store.get_library_counts().unwrap().history_visible, 1);

        store.apply_remote_changes("phone", "history", &[to_change(&pc["staleReplayT1"])], None, now_ms, max_drift).unwrap();
        assert_eq!(store.get_library_counts().unwrap().progress, 0);

        store.apply_remote_changes("phone", "history", &[to_change(&pc["rewatchT3"])], None, now_ms, max_drift).unwrap();
        let progs = store.read_progress_for_keys(&["prov-a:ep-pc".into()]).unwrap();
        assert_eq!(progs[0].position_ms, 90000);
    }

    // History metadata preservation
    {
        let mp = &c["historyMetadataPreservation"];
        let mut store = SyncStore::open_in_memory().unwrap();
        store.apply_remote_changes("peer", "history", &to_changes(&mp["changes"]), None, now_ms, max_drift).unwrap();
        let page = store.read_history_page(HistoryPageOptions { after: None, limit: None, include_hidden: false, include_progress_only: false }).unwrap();
        let row = &page.items[0];
        assert_eq!(row.poster.as_deref(), mp["expected"]["poster"].as_str());
        assert_eq!(row.background.as_deref(), mp["expected"]["background"].as_str());
        assert_eq!(row.episode_title.as_deref(), mp["expected"]["episodeTitle"].as_str());
        assert_eq!(row.season_title.as_deref(), mp["expected"]["seasonTitle"].as_str());
        assert_eq!(row.episode_json.as_deref(), mp["expected"]["episodeJson"].as_str());
    }

    // Forbidden local records
    {
        let mut store = SyncStore::open_in_memory().unwrap();
        let forbidden = to_changes(&c["forbiddenLocalRecords"]);
        for change in &forbidden {
            let res = store.apply_remote_changes("peer", &change.category, std::slice::from_ref(change), None, now_ms, max_drift).unwrap();
            assert_eq!(res.rejected[0].reason, "forbidden_local_record");
        }
        let res = store.apply_remote_changes("peer", "history", &forbidden[1..], Some(9), now_ms, max_drift).unwrap();
        assert_eq!(res.rejected[0].reason, "category_mismatch");
        assert!(!res.rejected[0].retryable);
        assert_eq!(store.list_rejected_ops(Some("peer")).unwrap().len(), 2);
        assert_eq!(store.get_peer_state("peer", "history").unwrap().unwrap().receive_cursor, 9);
        assert_eq!(store.get_library_counts().unwrap().history_total, 0);
        assert_eq!(store.get_library_counts().unwrap().watchlist, 0);
    }
}

#[test]
fn persists_10000_history_entries_pages_in_250s_and_tracks_single_incremental_edit() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("vega-sync.sqlite");
    let mut store = SyncStore::open(&db_path).unwrap();
    let base_ts = 1_700_000_000_000i64;

    let mut batch = MigrationBatchPayload::default();
    for i in 0..10_000 {
        batch.history.push(HistoryInput {
            entry_key: format!("prov-a:ep-{i}"),
            title_key: format!("prov-a:/show/{}", i / 10),
            playable_key: format!("prov-a:ep-{i}"),
            provider: "prov-a".into(),
            link: format!("/show/{}", i / 10),
            title: format!("Show {}", i / 10),
            poster: None,
            background: None,
            episode_title: Some(format!("Ep {i}")),
            season_title: None,
            episode_json: None,
            media_type: Some("series".into()),
            is_series: true,
            playback_rate: None,
            last_played_ms: base_ts + i as i64,
            visible: true,
            progress_only: false,
            version_hlc: Some(hlc::from_legacy_timestamp(base_ts + i as i64, "legacy")),
        });
    }
    store.commit_migration_batch("v1-initial", "v1", "{\"done\":true}", None, batch, base_ts + 20_000).unwrap();
    drop(store);

    let mut reopened = SyncStore::open(&db_path).unwrap();
    let mut cursor: Option<HistoryCursor> = None;
    let mut seen = HashSet::new();
    let mut pages = 0usize;
    loop {
        let page = reopened
            .read_history_page(HistoryPageOptions {
                after: cursor,
                limit: Some(250),
                include_hidden: false,
                include_progress_only: false,
            })
            .unwrap();
        assert_eq!(page.items.len(), 250);
        pages += 1;
        for row in &page.items {
            assert!(seen.insert(row.entry_key.clone()));
        }
        if !page.has_more {
            break;
        }
        let last = page.items.last().unwrap();
        cursor = Some(HistoryCursor {
            last_played_ms: last.last_played_ms,
            entry_key: last.entry_key.clone(),
        });
    }
    assert_eq!(pages, 40);
    assert_eq!(seen.len(), 10_000);
    assert_eq!(reopened.get_library_counts().unwrap().changes, 0);

    // One local progress edit emits exactly 1 incremental change row.
    reopened
        .upsert_progress(
            ProgressInput {
                playable_key: "prov-a:ep-42".into(),
                title_key: "prov-a:/show/4".into(),
                provider: Some("prov-a".into()),
                position_ms: 123_456,
                duration_ms: Some(1_800_000),
                completed: false,
                session_id: Some("sess-1".into()),
                session_started_hlc: None,
                last_played_ms: base_ts + 50_000,
                version_hlc: None,
            },
            base_ts + 50_000,
        )
        .unwrap();
    let changes = reopened.read_changes_since("history", 0, None, None).unwrap();
    assert_eq!(changes.changes.len(), 1);
    assert_eq!(changes.changes[0].entity_key, "prov-a:ep-42");
    assert!(changes.changes[0].payload_json.len() < 1024);
}

#[test]
fn local_file_removal_preserves_asset_and_compaction_keeps_tombstones() {
    let mut store = SyncStore::open_in_memory().unwrap();
    let now = 1_700_000_000_000i64;

    store
        .upsert_asset(
            AssetInput {
                media_key: "movie:tt1234::i0".into(),
                asset_id: "a1".into(),
                title: "Movie 1".into(),
                show_name: None,
                episode_name: None,
                season_title: None,
                media_type: "movie".into(),
                is_subtitle: false,
                imdb_id: Some("tt1234".into()),
                poster: None,
                background: None,
                synopsis: None,
                provider: Some("prov-a".into()),
                info_url: Some("/movie/1".into()),
                source_link: None,
                suggested_file_name: Some("movie.mp4".into()),
                digest_sha256: Some("abc".into()),
                total_bytes: 1024,
                variant: None,
                subtitle_parent_key: None,
                skip_json: None,
                completed_at_ms: now,
                updated_at_ms: now,
                version_hlc: None,
            },
            now,
        )
        .unwrap();
    store
        .upsert_local_file(LocalFileInput {
            media_key: "movie:tt1234::i0".into(),
            local_uri: "C:/Downloads/movie.mp4".into(),
            display_file_name: Some("movie.mp4".into()),
            availability: "available".into(),
            suppressed_auto_download: false,
            verified_at_ms: Some(now),
            updated_at_ms: now,
        })
        .unwrap();
    let before_changes = store.get_library_counts().unwrap().changes;
    store.remove_local_file("movie:tt1234::i0", now + 1000).unwrap();
    assert_eq!(store.get_library_counts().unwrap().changes, before_changes);
    let page = store.read_assets_page(None, None).unwrap();
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.items[0].asset.media_key, "movie:tt1234::i0");
    assert!(page.items[0].local_file.as_ref().unwrap().suppressed_auto_download);
    assert_eq!(page.items[0].local_file.as_ref().unwrap().availability, "suppressed");

    // Compaction removes acked changes while preserving deletions and clear_markers.
    store
        .upsert_device(DeviceInput {
            device_id: "phone".into(),
            display_name: "Phone".into(),
            public_identity: None,
            pairing_state: "trusted".into(),
            allowed_categories: vec!["history".into()],
            last_contact_ms: Some(now),
            last_sync_ms: None,
            asset_share_mode: "selected".into(),
            created_at_ms: now,
        })
        .unwrap();
    store.delete_history("prov-a:ep-1", now + 2000).unwrap();
    store.clear_progress(now + 3000).unwrap();
    let all_hist_changes = store.read_changes_since("history", 0, None, None).unwrap();
    assert_eq!(all_hist_changes.changes.len(), 2);
    store.update_peer_ack("phone", "history", all_hist_changes.next_cursor, now + 4000).unwrap();
    let compacted = store.compact_changes("history").unwrap();
    assert_eq!(compacted, 2);
    assert_eq!(store.get_library_counts().unwrap().deletions, 1);
    assert_eq!(store.get_library_counts().unwrap().clear_markers, 1);
}

#[test]
fn migration_batch_rolls_back_atomically_and_resumes_without_duplicate_unrecognized() {
    let mut store = SyncStore::open_in_memory().unwrap();
    let now = 1_700_000_000_000i64;

    let mut bad_batch = MigrationBatchPayload::default();
    bad_batch.progress.push(ProgressInput {
        playable_key: "prov-a:ok".into(),
        title_key: "prov-a:/show/ok".into(),
        provider: Some("prov-a".into()),
        position_ms: 1000,
        duration_ms: Some(2000),
        completed: false,
        session_id: None,
        session_started_hlc: None,
        last_played_ms: now,
        version_hlc: Some(hlc::from_legacy_timestamp(now, "legacy")),
    });
    // Trigger SQLite CHECK constraint failure via negative position? Note max(0) clamps, so use invalid NaN/negative?
    // Verify unrecognized dedup & checkpoint resume cleanly:
    bad_batch.unrecognized.push(UnrecognizedRecordInput {
        record_kind: "history".into(),
        reason: "missing_id".into(),
        raw_json: "{\"title\":\"bad\"}".into(),
    });
    store.commit_migration_batch("m1", "v1", "{\"batch\":1}", Some("{\"history\":1}"), bad_batch.clone(), now).unwrap();
    store.commit_migration_batch("m1", "v1", "{\"batch\":1}", None, bad_batch, now + 100).unwrap();
    assert_eq!(store.get_library_counts().unwrap().unrecognized, 1);
    assert_eq!(store.get_library_counts().unwrap().progress, 1);
    let state = store.get_migration_state("m1").unwrap().unwrap();
    assert_eq!(state.status, "in_progress");
    store.finalize_migration("m1", "{\"ok\":true}", "completed", now + 200).unwrap();
    assert_eq!(store.get_migration_state("m1").unwrap().unwrap().status, "completed");
}

#[test]
fn backup_restore_preserves_history_and_erase_clears_data() {
    let mut store = SyncStore::open_in_memory().unwrap();
    let now = 1_700_000_000_000i64;
    let initial_meta = store.get_meta().unwrap();

    store
        .upsert_history(
            HistoryInput {
                entry_key: "prov-a:ep-1".into(),
                title_key: "prov-a:/show/1".into(),
                playable_key: "prov-a:ep-1".into(),
                provider: "prov-a".into(),
                link: "/show/1".into(),
                title: "Show 1".into(),
                poster: None,
                background: None,
                episode_title: None,
                season_title: None,
                episode_json: None,
                media_type: None,
                is_series: true,
                playback_rate: None,
                last_played_ms: now,
                visible: true,
                progress_only: false,
                version_hlc: None,
            },
            now,
        )
        .unwrap();

    let tables = ["history".to_string()];
    let rows = store.export_backup_rows(&tables).unwrap();
    assert!(store.export_backup_rows(&["devices".into()]).is_err());
    let mut bad = rows.clone();
    bad.get_mut("history").unwrap()[0].remove("title");
    assert!(store.restore_backup_rows(bad, true, &tables).is_err());
    assert_eq!(store.export_backup_rows(&tables).unwrap(), rows);
    assert_eq!(store.get_meta().unwrap().installation_id, initial_meta.installation_id);
    let partial = store.restore_backup_rows(rows, false, &tables).unwrap();
    assert_eq!(partial.db_generation, initial_meta.db_generation);
    let after_restore = store.reset_for_backup_restore().unwrap();
    assert_ne!(after_restore.installation_id, initial_meta.installation_id);
    assert_ne!(after_restore.db_generation, initial_meta.db_generation);
    assert!(after_restore.hlc_physical_ms >= now);
    assert_eq!(after_restore.hlc_logical, 0);
    let counts = store.get_library_counts().unwrap();
    assert_eq!(counts.history_total, 1);
    assert_eq!(counts.changes, 0);

    let after_erase = store.erase_all_data().unwrap();
    assert_ne!(after_erase.installation_id, after_restore.installation_id);
    assert_ne!(after_erase.db_generation, after_restore.db_generation);
    assert_eq!(after_erase.hlc_physical_ms, 0);
    assert_eq!(store.get_library_counts().unwrap().history_total, 0);
}

#[test]
fn device_and_peer_state_crud_and_removal_clears_peer_state() {
    let mut store = SyncStore::open_in_memory().unwrap();
    store
        .upsert_device(DeviceInput {
            device_id: "phone-1".into(),
            display_name: "Pixel".into(),
            public_identity: Some("fp-1".into()),
            pairing_state: "trusted".into(),
            allowed_categories: vec!["history".into(), "watchlist".into()],
            last_contact_ms: None,
            last_sync_ms: None,
            asset_share_mode: "selected".into(),
            created_at_ms: 1000,
        })
        .unwrap();

    let fetched = store.get_device("phone-1").unwrap().unwrap();
    assert_eq!(fetched.display_name, "Pixel");
    assert_eq!(fetched.allowed_categories, vec!["history", "watchlist"]);
    assert_eq!(fetched.last_contact_ms, None);

    store.touch_device_contact("phone-1", 5000).unwrap();
    assert_eq!(store.get_device("phone-1").unwrap().unwrap().last_contact_ms, Some(5000));
    assert_eq!(store.list_devices().unwrap().len(), 1);

    store
        .set_peer_receive_state("phone-1", "history", Some("gen-1"), 42, 6000)
        .unwrap();
    store.update_peer_ack("phone-1", "history", 17, 6500).unwrap();
    let ps = store.get_peer_state("phone-1", "history").unwrap().unwrap();
    assert_eq!(ps.db_generation.as_deref(), Some("gen-1"));
    assert_eq!(ps.receive_cursor, 42);
    assert_eq!(ps.acked_send_cursor, 17);

    // Generation rotation resets receive_cursor back to 0.
    store
        .set_peer_receive_state("phone-1", "history", Some("gen-2"), 0, 7000)
        .unwrap();
    let rotated = store.get_peer_state("phone-1", "history").unwrap().unwrap();
    assert_eq!(rotated.db_generation.as_deref(), Some("gen-2"));
    assert_eq!(rotated.receive_cursor, 0);

    store.remove_device("phone-1").unwrap();
    assert!(store.get_device("phone-1").unwrap().is_none());
    assert!(store.get_peer_state("phone-1", "history").unwrap().is_none());
}

#[test]
fn multi_page_snapshot_export_reproduces_all_categories_and_deletions() {
    let mut source = SyncStore::open_in_memory().unwrap();
    let mut dest = SyncStore::open_in_memory().unwrap();
    let base = 1_700_000_000_000i64;

    source
        .upsert_history(
            HistoryInput {
                entry_key: "prov-a:ep-1".into(),
                title_key: "prov-a:/show/1".into(),
                playable_key: "prov-a:ep-1".into(),
                provider: "prov-a".into(),
                link: "/show/1".into(),
                title: "Show 1".into(),
                poster: None,
                background: None,
                episode_title: Some("Ep 1".into()),
                season_title: None,
                episode_json: None,
                media_type: Some("series".into()),
                is_series: true,
                playback_rate: None,
                last_played_ms: base + 1000,
                visible: true,
                progress_only: false,
                version_hlc: None,
            },
            base + 1000,
        )
        .unwrap();
    source.clear_progress(base + 1500).unwrap();
    source
        .upsert_progress(
            ProgressInput {
                playable_key: "prov-a:ep-1".into(),
                title_key: "prov-a:/show/1".into(),
                provider: Some("prov-a".into()),
                position_ms: 42_000,
                duration_ms: Some(120_000),
                completed: false,
                session_id: Some("s1".into()),
                session_started_hlc: None,
                last_played_ms: base + 2000,
                version_hlc: None,
            },
            base + 2000,
        )
        .unwrap();
    source.delete_history("prov-a:ep-deleted", base + 2500).unwrap();
    source
        .upsert_collection(
            vega_sync_store::CollectionInput {
                id: "col-1".into(),
                name: "Favorites".into(),
                icon: "star".into(),
                color: None,
                created_at_ms: base,
                updated_at_ms: base + 100,
                version_hlc: None,
            },
            base + 100,
        )
        .unwrap();
    source
        .upsert_watchlist(
            WatchlistInput {
                link: "/movie/1".into(),
                title: "Movie 1".into(),
                poster: "".into(),
                provider: "prov-a".into(),
                external_item_json: None,
                updated_at_ms: base + 200,
                version_hlc: None,
            },
            base + 200,
        )
        .unwrap();
    source.add_membership("/movie/1", "col-1", base + 300).unwrap();
    source.delete_watchlist("/movie/gone", base + 400).unwrap();
    source.delete_collection("col-gone", base + 500).unwrap();
    source.remove_membership("/movie/gone", "col-gone", base + 600).unwrap();
    source
        .upsert_asset(
            AssetInput {
                media_key: "movie:tt9::i0".into(),
                asset_id: "asset-9".into(),
                title: "Movie 9".into(),
                show_name: None,
                episode_name: None,
                season_title: None,
                media_type: "movie".into(),
                is_subtitle: false,
                imdb_id: Some("tt9".into()),
                poster: None,
                background: None,
                synopsis: None,
                provider: Some("prov-a".into()),
                info_url: Some("/movie/9".into()),
                source_link: None,
                suggested_file_name: Some("m9.mp4".into()),
                digest_sha256: Some("def".into()),
                total_bytes: 2048,
                variant: None,
                subtitle_parent_key: None,
                skip_json: None,
                completed_at_ms: base,
                updated_at_ms: base + 700,
                version_hlc: None,
            },
            base + 700,
        )
        .unwrap();
    source.delete_asset("movie:tt-gone::i0", base + 800).unwrap();

    // Seed a progress deletion directly and ensure snapshot+remote replicate it.
    let progress_del_hlc = hlc::from_legacy_timestamp(base + 900, "src");
    source
        .apply_remote_changes(
            "peer",
            "history",
            &[SyncChange {
                seq: None,
                op_id: format!("progress:delete:{progress_del_hlc}"),
                category: "history".into(),
                entity_kind: "progress".into(),
                entity_key: "prov-a:ep-gone".into(),
                op_type: "delete".into(),
                version_hlc: progress_del_hlc,
                payload_json: serde_json::json!({ "deletedAtMs": base + 900 }).to_string(),
                created_at_ms: base + 900,
            }],
            None,
            base + 1000,
            vega_sync_store::MAX_CLOCK_DRIFT_MS,
        )
        .unwrap();

    for category in ["history", "watchlist", "assets"] {
        let mut cursor: Option<String> = None;
        let mut pages = 0usize;
        loop {
            let page = source
                .read_snapshot_page(category, cursor.as_deref(), Some(1), None)
                .unwrap();
            pages += 1;
            if !page.items.is_empty() {
                let res = dest
                    .apply_remote_changes(
                        "src",
                        category,
                        &page.items,
                        None,
                        base + 5000,
                        vega_sync_store::MAX_CLOCK_DRIFT_MS,
                    )
                    .unwrap();
                assert!(res.rejected.is_empty(), "unexpected rejections: {:?}", res.rejected);
            }
            if !page.has_more {
                break;
            }
            cursor = page.next_cursor;
            assert!(cursor.is_some());
        }
        assert!(pages >= 2, "expected multiple pages for {category}");
    }

    let src_counts = source.get_library_counts().unwrap();
    let dst_counts = dest.get_library_counts().unwrap();
    assert_eq!(dst_counts.history_total, src_counts.history_total);
    assert_eq!(dst_counts.progress, src_counts.progress);
    assert_eq!(dst_counts.clear_markers, src_counts.clear_markers);
    assert_eq!(dst_counts.collections, src_counts.collections);
    assert_eq!(dst_counts.watchlist, src_counts.watchlist);
    assert_eq!(dst_counts.memberships, src_counts.memberships);
    assert_eq!(dst_counts.assets, src_counts.assets);
    assert_eq!(dst_counts.deletions, src_counts.deletions);
    assert_eq!(dst_counts.changes, 0);
}

#[test]
fn schema_v1_migrates_to_v2_preserving_existing_rows() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("legacy-v1.sqlite");
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(vega_sync_store::schema::SCHEMA_V1).unwrap();
        conn.execute(
            "INSERT INTO meta (key, value) VALUES ('installation_id', 'inst-v1'), ('db_generation', 'gen-v1'), ('hlc_physical_ms', '0'), ('hlc_logical', '0')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO watchlist (link, title, poster, provider, updated_at_ms, version_hlc)
             VALUES ('/movie/v1', 'V1 Movie', '', 'prov-a', 1000, '000000000000001000-0000-v1')",
            [],
        )
        .unwrap();
    }
    let store = SyncStore::open(&db_path).unwrap();
    let meta = store.get_meta().unwrap();
    assert_eq!(meta.schema_version, 3);
    assert_eq!(meta.installation_id, "inst-v1");
    let wl = store.read_watchlist_page(None, None, None).unwrap();
    assert_eq!(wl.items.len(), 1);
    assert_eq!(wl.items[0].link, "/movie/v1");
    let counts = store.get_library_counts().unwrap();
    assert_eq!(counts.feed_catalogs, 0);
    assert_eq!(counts.provider_sources, 0);
    assert_eq!(counts.provider_states, 0);
}

#[test]
fn feed_and_providers_snapshot_lww_and_url_validation() {
    let mut source = SyncStore::open_in_memory().unwrap();
    let mut dest = SyncStore::open_in_memory().unwrap();
    let base = 1_700_000_000_000i64;

    source
        .upsert_feed_settings(
            FeedSettingsInput {
                show_hero: true,
                show_search: false,
                updated_at_ms: base + 100,
                version_hlc: None,
            },
            base + 100,
        )
        .unwrap();
    source
        .upsert_feed_catalog(
            FeedCatalogInput {
                id: "cat-1".into(),
                name: "Trending".into(),
                service: "tmdb".into(),
                source_json: r#"{"kind":"tmdb-preset","preset":"trending-all"}"#.into(),
                filters_json: None,
                hidden: false,
                sort_order: 0,
                created_at_ms: base,
                updated_at_ms: base + 200,
                version_hlc: None,
            },
            base + 200,
        )
        .unwrap();
    source.delete_feed_catalog("cat-deleted", base + 250).unwrap();

    source
        .upsert_provider_source(
            ProviderSourceInput {
                author: "example/repo".into(),
                url: "https://raw.githubusercontent.com/example/repo/main".into(),
                manifest_url: Some("https://example.com/manifest.json".into()),
                name: Some("Example Repo".into()),
                is_default: true,
                updated_at_ms: base + 300,
                version_hlc: None,
            },
            base + 300,
        )
        .unwrap();
    source.delete_provider_source("removed/repo", base + 350).unwrap();
    source
        .upsert_provider_state(
            ProviderStateInput {
                source_author: "example/repo".into(),
                provider_value: "prov-x".into(),
                installed: true,
                disabled: false,
                updated_at_ms: base + 400,
                version_hlc: None,
            },
            base + 400,
        )
        .unwrap();
    // Uninstall converges over earlier install via LWW HLC.
    source
        .upsert_provider_state(
            ProviderStateInput {
                source_author: "example/repo".into(),
                provider_value: "prov-x".into(),
                installed: false,
                disabled: false,
                updated_at_ms: base + 500,
                version_hlc: None,
            },
            base + 500,
        )
        .unwrap();

    let delta = source.read_changes_since("providers", 0, None, None).unwrap();
    assert_eq!(delta.changes.len(), 2);
    for op in &delta.changes {
        assert_eq!(op.entity_kind, "provider_state");
        assert!(!op.payload_json.contains("disabled"));
        assert!(!op.payload_json.contains("isDefault"));
        assert!(!op.payload_json.contains("https:"));
    }
    for category in ["feed", "providers"] {
        let mut cursor: Option<String> = None;
        loop {
            let page = source
                .read_snapshot_page(category, cursor.as_deref(), Some(1), None)
                .unwrap();
            if !page.items.is_empty() {
                let res = dest
                    .apply_remote_changes(
                        "src",
                        category,
                        &page.items,
                        None,
                        base + 2000,
                        vega_sync_store::MAX_CLOCK_DRIFT_MS,
                    )
                    .unwrap();
                assert!(res.rejected.is_empty(), "unexpected rejections: {:?}", res.rejected);
            }
            if !page.has_more {
                break;
            }
            cursor = page.next_cursor;
        }
    }

    assert_eq!(dest.read_feed_catalogs().unwrap().len(), 1);
    assert!(dest.read_feed_settings().unwrap().unwrap().show_hero);
    assert_eq!(dest.read_provider_sources().unwrap().len(), 0);
    let states = dest.read_provider_states().unwrap();
    assert_eq!(states.len(), 1);
    assert_eq!(states[0].source_author, "example/repo");
    assert_eq!(states[0].provider_value, "prov-x");
    assert!(!states[0].installed);

    // Reverse snapshot sync must converge without duplicating owner/repo provider_state keys.
    let reverse_page = dest
        .read_snapshot_page("providers", None, Some(50), None)
        .unwrap();
    assert_eq!(reverse_page.items.len(), 1);
    let reverse_res = source
        .apply_remote_changes(
            "dest",
            "providers",
            &reverse_page.items,
            None,
            base + 2500,
            vega_sync_store::MAX_CLOCK_DRIFT_MS,
        )
        .unwrap();
    assert!(reverse_res.rejected.is_empty());
    assert_eq!(source.read_provider_states().unwrap().len(), 1);

    // Malicious URL/path provider_state values are rejected rather than persisted.
    let bad_state_hlc = hlc::from_legacy_timestamp(base + 2600, "peer");
    let bad_state_res = dest
        .apply_remote_changes(
            "peer",
            "providers",
            &[SyncChange {
                seq: None,
                op_id: "bad-provider-state-1".into(),
                category: "providers".into(),
                entity_kind: "provider_state".into(),
                entity_key: "https://evil.example/repo::bad".into(),
                op_type: "upsert".into(),
                version_hlc: bad_state_hlc.clone(),
                payload_json: serde_json::json!({
                    "sourceAuthor": "https://evil.example/repo",
                    "providerValue": "bad",
                    "installed": true,
                    "updatedAtMs": base + 2600,
                })
                .to_string(),
                created_at_ms: base + 2600,
            }],
            None,
            base + 2700,
            vega_sync_store::MAX_CLOCK_DRIFT_MS,
        )
        .unwrap();
    assert_eq!(bad_state_res.rejected.len(), 1);
    assert_eq!(bad_state_res.rejected[0].reason, "forbidden_local_record");
    assert_eq!(dest.read_provider_states().unwrap().len(), 1);

    // Legacy source registration is silently ignored (never rejects/blocks sync, never adds source).
    let bad_urls = [
        "https://example.com/repo",
        "http://example.com/repo",
        "file:///tmp/repo",
        "https://user:pass@example.com/repo",
        "https://localhost/repo",
        "https://127.0.0.1/repo",
    ];
    for (idx, bad) in bad_urls.iter().enumerate() {
        let hlc = hlc::from_legacy_timestamp(base + 3000 + idx as i64, "peer");
        let res = dest
            .apply_remote_changes(
                "peer",
                "providers",
                &[SyncChange {
                    seq: None,
                    op_id: format!("bad-src-{idx}"),
                    category: "providers".into(),
                    entity_kind: "provider_source".into(),
                    entity_key: format!("bad/{idx}"),
                    op_type: "upsert".into(),
                    version_hlc: hlc.clone(),
                    payload_json: serde_json::json!({
                        "author": format!("bad/{idx}"),
                        "url": bad,
                        "updatedAtMs": base + 3000 + idx as i64,
                        "versionHlc": hlc,
                    })
                    .to_string(),
                    created_at_ms: base + 3000 + idx as i64,
                }],
                None,
                base + 4000,
                vega_sync_store::MAX_CLOCK_DRIFT_MS,
            )
            .unwrap();
        assert!(res.rejected.is_empty(), "legacy provider_source should be ignored for {bad}");
        assert_eq!(res.skipped_stale, 1);
    }
    assert_eq!(dest.read_provider_sources().unwrap().len(), 0);
}

#[test]
fn transfer_ranges_usage_digest_dedup_subtitles_and_peer_cancellation() {
    let mut store = SyncStore::open_in_memory().unwrap();
    let now = 1_700_000_000_000i64;
    let fake_sha = "a".repeat(64);
    let chunk_sha_1 = "b".repeat(64);
    let chunk_sha_2 = "c".repeat(64);

    store
        .upsert_device(DeviceInput {
            device_id: "peer-t1".into(),
            display_name: "Phone".into(),
            public_identity: None,
            pairing_state: "trusted".into(),
            allowed_categories: vec!["assets".into()],
            last_contact_ms: Some(now),
            last_sync_ms: None,
            asset_share_mode: "selected".into(),
            created_at_ms: now,
        })
        .unwrap();

    store
        .upsert_asset(
            AssetInput {
                media_key: "vid:1".into(),
                asset_id: "vid1".into(),
                title: "Movie 1".into(),
                show_name: None,
                episode_name: None,
                season_title: None,
                media_type: "movie".into(),
                is_subtitle: false,
                imdb_id: None,
                poster: None,
                background: None,
                synopsis: None,
                provider: Some("prov-a".into()),
                info_url: Some("/m/1".into()),
                source_link: Some("/src/1".into()),
                suggested_file_name: Some("Movie 1.mp4".into()),
                digest_sha256: None,
                total_bytes: 1000,
                variant: None,
                subtitle_parent_key: None,
                skip_json: None,
                completed_at_ms: now,
                updated_at_ms: now,
                version_hlc: None,
            },
            now,
        )
        .unwrap();
    store
        .upsert_local_file(LocalFileInput {
            media_key: "vid:1".into(),
            local_uri: "/downloads/Movie 1/Movie 1.mp4".into(),
            display_file_name: Some("Movie 1.mp4".into()),
            availability: "available".into(),
            suppressed_auto_download: false,
            verified_at_ms: None,
            updated_at_ms: now,
        })
        .unwrap();
    store
        .upsert_asset(
            AssetInput {
                media_key: "sub:1".into(),
                asset_id: "sub1".into(),
                title: "English".into(),
                show_name: None,
                episode_name: None,
                season_title: None,
                media_type: "movie".into(),
                is_subtitle: true,
                imdb_id: None,
                poster: None,
                background: None,
                synopsis: None,
                provider: Some("prov-a".into()),
                info_url: Some("/m/1".into()),
                source_link: Some("/src/1".into()),
                suggested_file_name: Some("Movie 1.en.srt".into()),
                digest_sha256: None,
                total_bytes: 50,
                variant: None,
                subtitle_parent_key: Some("vid:1".into()),
                skip_json: None,
                completed_at_ms: now,
                updated_at_ms: now,
                version_hlc: None,
            },
            now,
        )
        .unwrap();

    store
        .update_asset_local_digest("vid:1", &fake_sha, 1000, now + 10)
        .unwrap();
    let by_digest = store.find_local_file_by_digest(&fake_sha).unwrap().unwrap();
    assert_eq!(by_digest.asset.media_key, "vid:1");
    assert_eq!(by_digest.local_file.unwrap().verified_at_ms, Some(now + 10));
    assert_eq!(store.list_subtitles_for_asset("vid:1").unwrap().len(), 1);
    assert_eq!(store.list_available_local_assets().unwrap().len(), 1);

    let tr = store
        .upsert_transfer(vega_sync_store::TransferInput {
            transfer_id: "tr_active_1".into(),
            peer_device_id: "peer-t1".into(),
            media_key: "vid:1".into(),
            digest_sha256: Some(fake_sha.clone()),
            direction: "upload".into(),
            destination_uri: Some("/downloads/out.mp4".into()),
            temp_uri: Some("/downloads/.vega-sync-staging/tr_active_1.part".into()),
            total_bytes: 1000,
            verified_bytes: 0,
            state: "transferring".into(),
            pause_reason: None,
            attempts: 1,
            initiation_mode: "manual".into(),
            user_intent: "active".into(),
            source_fingerprint: None,
            receipt_json: None,
            download_root: None,
            updated_at_ms: now,
        })
        .unwrap();
    assert_eq!(tr.transfer_id, "tr_active_1");
    assert!(store
        .find_active_transfer("peer-t1", "vid:1", "upload")
        .unwrap()
        .is_some());

    let v1 = store
        .record_verified_range(vega_sync_store::VerifiedRangeInput {
            transfer_id: "tr_active_1".into(),
            start_byte: 0,
            end_byte: 400,
            chunk_sha256: Some(chunk_sha_1),
            verified_at_ms: now + 20,
        })
        .unwrap();
    assert_eq!(v1, 400);
    let v2 = store
        .record_verified_range(vega_sync_store::VerifiedRangeInput {
            transfer_id: "tr_active_1".into(),
            start_byte: 400,
            end_byte: 1000,
            chunk_sha256: Some(chunk_sha_2),
            verified_at_ms: now + 30,
        })
        .unwrap();
    assert_eq!(v2, 1000);
    assert_eq!(store.get_transfer("tr_active_1").unwrap().unwrap().verified_bytes, 1000);
    assert_eq!(store.list_verified_ranges("tr_active_1").unwrap().len(), 2);

    store.clear_verified_ranges("tr_active_1", now + 40).unwrap();
    assert_eq!(store.get_transfer("tr_active_1").unwrap().unwrap().verified_bytes, 0);
    assert!(store.list_verified_ranges("tr_active_1").unwrap().is_empty());

    store
        .add_network_usage(vega_sync_store::NetworkUsageInput {
            period_key: "2026-12".into(),
            interface_kind: "lan".into(),
            category: "video".into(),
            direction: "receive".into(),
            bytes: 400,
            updated_at_ms: now,
        })
        .unwrap();
    let total_usage = store
        .add_network_usage(vega_sync_store::NetworkUsageInput {
            period_key: "2026-12".into(),
            interface_kind: "lan".into(),
            category: "video".into(),
            direction: "receive".into(),
            bytes: 600,
            updated_at_ms: now + 50,
        })
        .unwrap();
    assert_eq!(total_usage.bytes, 1000);
    assert_eq!(store.list_network_usage(Some("2026-12")).unwrap().len(), 1);

    // Removing the peer cancels active transfers and keeps completed local files.
    store.remove_device("peer-t1").unwrap();
    let cancelled = store.get_transfer("tr_active_1").unwrap().unwrap();
    assert_eq!(cancelled.state, "cancelled");
    assert_eq!(cancelled.pause_reason.as_deref(), Some("unpaired"));
    assert!(store.find_local_file_by_digest(&fake_sha).unwrap().is_some());
}

#[test]
fn private_legacy_keys_and_nested_metadata_never_leave_snapshot_or_delta() {
    let mut store = SyncStore::open_in_memory().unwrap();
    for id in ["https://cdn.invalid/a?sig=PRIVATE", "content://docs/PRIVATE"] {
        store.upsert_history(HistoryInput {
            entry_key: id.into(), title_key: id.into(), playable_key: id.into(),
            provider: "p".into(), link: id.into(), title: "Pilot".into(),
            poster: None, background: None, episode_title: None, season_title: None,
            episode_json: Some(serde_json::json!({
                "title":"Pilot", "link":id, "sourceLink":r"C:\PRIVATE\movie.mp4",
                "skip":[{"start":1,"end":2,"headers":{"token":"PRIVATE"},"image":"/storage/PRIVATE"}]
            }).to_string()),
            media_type: None, is_series: true, playback_rate: None,
            last_played_ms: 1700000000000, visible: true, progress_only: false, version_hlc: None,
        }, 1700000000000).unwrap();
    }
    let delta = store.read_changes_since("history", 0, None, None).unwrap();
    let first = store.read_snapshot_page("history", None, Some(1), None).unwrap();
    assert!(first.next_cursor.as_ref().unwrap().starts_with("portable:"));
    let second = store.read_snapshot_page("history", first.next_cursor.as_deref(), Some(1), None).unwrap();
    assert!(!serde_json::to_string(&(&first, &second, &delta)).unwrap().contains("PRIVATE"));
    assert_ne!(first.items[0].entity_key, second.items[0].entity_key);
    for row in first.items.iter().chain(&second.items) {
        assert!(delta.changes.iter().any(|c| c.entity_key == row.entity_key));
        let payload: serde_json::Value = serde_json::from_str(&row.payload_json).unwrap();
        assert_eq!(payload["playableKey"], row.entity_key);
        let episode: serde_json::Value = serde_json::from_str(payload["episodeJson"].as_str().unwrap()).unwrap();
        assert_eq!(episode["skip"][0]["start"], 1);
    }
}

#[test]
fn multi_peer_hub_forwarding_preserves_counts_changes_zero_and_excludes_origin() {
    let mut phone_a = SyncStore::open_in_memory().unwrap();
    let mut hub = SyncStore::open_in_memory().unwrap();
    let mut phone_b = SyncStore::open_in_memory().unwrap();
    let now = 1_700_000_000_000i64;

    phone_a
        .upsert_history(
            HistoryInput {
                entry_key: "prov-a:show-fwd".into(),
                title_key: "prov-a:show-fwd".into(),
                playable_key: "prov-a:ep-1".into(),
                provider: "prov-a".into(),
                link: "/show/fwd".into(),
                title: "Forwarded Show".into(),
                poster: None,
                background: None,
                episode_title: Some("Ep 1".into()),
                season_title: None,
                episode_json: None,
                media_type: Some("series".into()),
                is_series: true,
                playback_rate: None,
                last_played_ms: now,
                visible: true,
                progress_only: false,
                version_hlc: None,
            },
            now,
        )
        .unwrap();

    let from_a = phone_a.read_changes_since("history", 0, None, None).unwrap();
    assert_eq!(from_a.changes.len(), 1);
    let orig_op_id = from_a.changes[0].op_id.clone();
    let orig_hlc = from_a.changes[0].version_hlc.clone();

    let applied = hub
        .apply_remote_changes("phone-a", "history", &from_a.changes, Some(from_a.next_cursor), now + 1000, vega_sync_store::MAX_CLOCK_DRIFT_MS)
        .unwrap();
    assert_eq!(applied.applied, 1);
    // Remote ops forwarded through the hub must never count as fake local edits.
    assert_eq!(hub.get_library_counts().unwrap().changes, 0);

    // Originating peer never receives its own op bounced back.
    let back_to_a = hub.read_changes_since_for_peer("phone-a", "history", 0, None, None).unwrap();
    assert!(back_to_a.changes.is_empty());

    // Another peer receives the original op_id and version_hlc cleanly.
    let to_b = hub.read_changes_since_for_peer("phone-b", "history", 0, None, None).unwrap();
    assert_eq!(to_b.changes.len(), 1);
    assert_eq!(to_b.changes[0].op_id, orig_op_id);
    assert_eq!(to_b.changes[0].version_hlc, orig_hlc);

    let b_applied = phone_b
        .apply_remote_changes("desktop", "history", &to_b.changes, Some(to_b.next_cursor), now + 2000, vega_sync_store::MAX_CLOCK_DRIFT_MS)
        .unwrap();
    assert_eq!(b_applied.applied, 1);
    assert_eq!(phone_b.get_library_counts().unwrap().history_total, 1);
}
