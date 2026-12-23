#![cfg(not(any(target_os = "android", target_os = "ios")))]

use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

use base64::Engine;
use sha2::{Digest, Sha256};
use vega_app_lib::vega_ota::{
    acquire_instance_lock_with_retry, begin_boot_marker, clear_restart_marker,
    compute_effective_sequence, extract_raw_minisign_pubkey, is_replayed_manifest,
    is_restart_marker_fresh, mark_boot_reached_setup, parse_and_verify_pointer,
    prepare_before_hotswap_init, prune_unused_bundles, reconcile_after_hotswap_init,
    record_accepted_manifest, recover_lost_trial, try_acquire_instance_lock,
    validate_desktop_manifest, verify_manifest_signature, write_restart_marker,
    DesktopOtaManifest, ExpectedOtaRecord, StagedOtaRecord, VegaOtaPersistedState,
};

fn sample_manifest() -> DesktopOtaManifest {
    DesktopOtaManifest {
        schema: 1,
        id: "ota-test-1".to_string(),
        version: "3.0.2-ota.5".to_string(),
        sequence: 5,
        runtime_version: "desktop-native-1".to_string(),
        min_binary_version: "3.0.2".to_string(),
        app_version: "3.0.2".to_string(),
        channel: "stable".to_string(),
        created_at: "2026-12-23T06:00:00Z".to_string(),
        bundle_url: "https://github.com/vega-org/vega-ota/releases/download/ota-desktop-stable-desktop-native-1-abcdef1-5/vega-desktop-ota-abcdef1.tar.gz".to_string(),
        bundle_signature: "sig".to_string(),
        bundle_sha256: "a".repeat(64),
        bundle_size: 1024,
        commit_sha: "abcdef1234567890abcdef1234567890abcdef12".to_string(),
        short_sha: "abcdef1".to_string(),
        commit_url: "https://github.com/vega-org/vega-desktop/commit/abcdef1234567890abcdef1234567890abcdef12".to_string(),
        run_id: "123".to_string(),
        run_url: "https://github.com/vega-org/vega-desktop/actions/runs/123".to_string(),
        release_tag: "ota-desktop-stable-desktop-native-1-abcdef1-5".to_string(),
        release_url: "https://github.com/vega-org/vega-ota/releases/tag/ota-desktop-stable-desktop-native-1-abcdef1-5".to_string(),
        release_notes: "Test notes".to_string(),
    }
}

fn tauri_cli_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("node_modules")
        .join("@tauri-apps")
        .join("cli")
        .join("tauri.js")
}

fn write_state(base_dir: &std::path::Path, state: &VegaOtaPersistedState) {
    std::fs::create_dir_all(base_dir).expect("create base dir");
    std::fs::write(
        base_dir.join("vega-ota-state.json"),
        serde_json::to_vec_pretty(state).expect("serialize state"),
    )
    .expect("write state");
}

fn read_state(base_dir: &std::path::Path) -> VegaOtaPersistedState {
    let bytes = std::fs::read(base_dir.join("vega-ota-state.json")).expect("read state");
    serde_json::from_slice(&bytes).expect("parse state")
}

fn write_hotswap_meta(
    dir: &std::path::Path,
    sequence: u64,
    min_binary_version: &str,
    confirmed: bool,
) {
    std::fs::create_dir_all(dir).expect("create seq dir");
    std::fs::write(
        dir.join("hotswap-meta.json"),
        serde_json::json!({
            "version": format!("3.0.2-ota.{sequence}"),
            "sequence": sequence,
            "min_binary_version": min_binary_version,
            "confirmed": confirmed
        })
        .to_string(),
    )
    .expect("write hotswap-meta.json");
}

#[test]
fn extracts_minisign_pubkey_from_all_supported_formats() {
    let pub_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("certs")
        .join("desktop-ota.pub");
    let raw_file = std::fs::read_to_string(&pub_path).expect("read desktop-ota.pub");
    let extracted_from_file =
        extract_raw_minisign_pubkey(&raw_file).expect("extract from 2-line pub file");
    assert!(extracted_from_file.starts_with("RW"));

    let b64_wrapped = base64::engine::general_purpose::STANDARD.encode(raw_file.as_bytes());
    assert_eq!(
        extract_raw_minisign_pubkey(&b64_wrapped).expect("extract from base64 pub"),
        extracted_from_file
    );
    assert_eq!(
        extract_raw_minisign_pubkey(&extracted_from_file).expect("extract from bare RW line"),
        extracted_from_file
    );
    assert!(extract_raw_minisign_pubkey("not-a-key").is_err());
}

#[test]
fn verifies_real_tauri_minisign_signatures_and_rejects_tampering() {
    let temp = tempfile::tempdir().expect("tempdir");
    let cli = tauri_cli_path();
    let key1 = temp.path().join("ota1.key");
    let key2 = temp.path().join("ota2.key");

    for key in [&key1, &key2] {
        let status = Command::new("node")
            .arg(&cli)
            .args(["signer", "generate", "--ci", "-f", "-w"])
            .arg(key)
            .env("CI", "1")
            .status()
            .expect("run tauri signer generate");
        assert!(status.success(), "signer generate failed for {key:?}");
    }

    let payload_path = temp.path().join("ota-manifest.json");
    let payload_bytes = br#"{"schema":1,"id":"test"}"#;
    std::fs::write(&payload_path, payload_bytes).expect("write manifest");

    let sign_status = Command::new("node")
        .arg(&cli)
        .args(["signer", "sign", "-f"])
        .arg(&key1)
        .arg(&payload_path)
        .env("TAURI_SIGNING_PRIVATE_KEY_PASSWORD", "")
        .status()
        .expect("run tauri signer sign");
    assert!(sign_status.success(), "signer sign failed");

    let sig_b64 = std::fs::read_to_string(temp.path().join("ota-manifest.json.sig"))
        .expect("read signature");
    let pub1 = extract_raw_minisign_pubkey(
        &std::fs::read_to_string(temp.path().join("ota1.key.pub")).expect("read pub1"),
    )
    .expect("extract pub1");
    let pub2 = extract_raw_minisign_pubkey(
        &std::fs::read_to_string(temp.path().join("ota2.key.pub")).expect("read pub2"),
    )
    .expect("extract pub2");

    verify_manifest_signature(payload_bytes, &sig_b64, &pub1)
        .expect("valid signature must verify");
    assert!(
        verify_manifest_signature(br#"{"schema":1,"id":"evil"}"#, &sig_b64, &pub1).is_err(),
        "tampered payload must fail verification"
    );
    assert!(
        verify_manifest_signature(payload_bytes, &sig_b64, &pub2).is_err(),
        "wrong public key must fail verification"
    );
}

#[test]
fn validates_manifest_security_and_compatibility_rules() {
    let manifest = sample_manifest();
    assert_eq!(
        validate_desktop_manifest(&manifest, "desktop-native-1", "stable", "3.0.2").unwrap(),
        true
    );
    assert_eq!(
        validate_desktop_manifest(&manifest, "desktop-native-2", "stable", "3.0.2").unwrap(),
        false
    );
    assert_eq!(
        validate_desktop_manifest(&manifest, "desktop-native-1", "stable", "3.0.1").unwrap(),
        false
    );
    // Stale OTA built for 3.0.2 must not overwrite a newer 3.0.3 native binary.
    assert_eq!(
        validate_desktop_manifest(&manifest, "desktop-native-1", "stable", "3.0.3").unwrap(),
        false
    );

    // An OTA built for 3.0.3 with minBinaryVersion 3.0.2 is valid for both 3.0.2 and 3.0.3.
    let mut newer_ota = manifest.clone();
    newer_ota.app_version = "3.0.3".to_string();
    assert_eq!(
        validate_desktop_manifest(&newer_ota, "desktop-native-1", "stable", "3.0.2").unwrap(),
        true
    );
    assert_eq!(
        validate_desktop_manifest(&newer_ota, "desktop-native-1", "stable", "3.0.3").unwrap(),
        true
    );

    let mut bad_app_version = manifest.clone();
    bad_app_version.app_version = "not-semver".to_string();
    assert!(
        validate_desktop_manifest(&bad_app_version, "desktop-native-1", "stable", "3.0.2").is_err()
    );

    let mut bad_schema = manifest.clone();
    bad_schema.schema = 2;
    assert!(validate_desktop_manifest(&bad_schema, "desktop-native-1", "stable", "3.0.2").is_err());

    let mut bad_id = manifest.clone();
    bad_id.id = "../escape".to_string();
    assert!(validate_desktop_manifest(&bad_id, "desktop-native-1", "stable", "3.0.2").is_err());

    let mut bad_channel = manifest.clone();
    bad_channel.channel = "beta".to_string();
    assert!(
        validate_desktop_manifest(&bad_channel, "desktop-native-1", "stable", "3.0.2").is_err()
    );

    let mut bad_url = manifest.clone();
    bad_url.bundle_url = "https://evil.example.com/bundle.tar.gz".to_string();
    assert!(validate_desktop_manifest(&bad_url, "desktop-native-1", "stable", "3.0.2").is_err());

    let mut bad_commit = manifest.clone();
    bad_commit.commit_url = "https://evil.example.com/commit/123".to_string();
    assert!(
        validate_desktop_manifest(&bad_commit, "desktop-native-1", "stable", "3.0.2").is_err()
    );
}

#[test]
fn computes_monotonic_effective_sequence_for_channel_downgrades() {
    assert_eq!(compute_effective_sequence(5, 0), 5);
    assert_eq!(compute_effective_sequence(5, 12), 13);
    assert_eq!(compute_effective_sequence(20, 12), 20);
}

#[test]
fn promotes_staged_bundle_detects_rollback_and_clears_incompatible_runtime() {
    let temp = tempfile::tempdir().expect("tempdir");
    let base_dir = temp.path();
    let manifest = sample_manifest();

    // 1. Deferred staged bundle promotes current pointer before Hotswap init.
    write_hotswap_meta(&base_dir.join("seq-5"), 5, "3.0.2", false);
    let mut initial = VegaOtaPersistedState {
        runtime_version: "desktop-native-1".to_string(),
        binary_version: "3.0.2".to_string(),
        staged_for_next_launch: Some(StagedOtaRecord {
            effective_sequence: 5,
            manifest: manifest.clone(),
        }),
        ..Default::default()
    };
    write_state(base_dir, &initial);

    prepare_before_hotswap_init(base_dir, "3.0.2", "desktop-native-1");
    assert_eq!(
        std::fs::read_to_string(base_dir.join("current")).expect("read current"),
        "seq-5"
    );
    let (seq, active, staged) =
        reconcile_after_hotswap_init(base_dir, "3.0.2", "desktop-native-1");
    assert_eq!(seq, 5);
    assert_eq!(active.expect("active manifest").id, manifest.id);
    assert!(staged.is_none());

    // 2. If Hotswap rolled back expected bundle, its id is recorded in failed_ids.
    std::fs::write(base_dir.join("current"), "seq-2").expect("write rolled back current");
    write_hotswap_meta(&base_dir.join("seq-2"), 2, "3.0.2", true);
    initial = read_state(base_dir);
    initial.last_activated = Some(ExpectedOtaRecord {
        effective_sequence: 5,
        id: manifest.id.clone(),
    });
    write_state(base_dir, &initial);

    let (rolled_seq, rolled_active, _) =
        reconcile_after_hotswap_init(base_dir, "3.0.2", "desktop-native-1");
    assert_eq!(rolled_seq, 2);
    assert!(rolled_active.is_none());
    assert!(read_state(base_dir).failed_ids.contains(&manifest.id));

    // 3. Binary version upgrade clears failed_ids, staged bundle, and all old seq-* dirs.
    std::fs::create_dir_all(base_dir.join("seq-1")).expect("create seq-1");
    std::fs::write(base_dir.join("vega-ota.lock"), b"").expect("create lock file");
    prepare_before_hotswap_init(base_dir, "3.0.3", "desktop-native-1");
    let after_upgrade = read_state(base_dir);
    assert!(after_upgrade.failed_ids.is_empty());
    assert!(after_upgrade.last_activated.is_none());
    assert!(after_upgrade.installed_by_seq.is_empty());
    assert!(!base_dir.join("current").exists());
    assert!(!base_dir.join("seq-5").exists());
    assert!(!base_dir.join("seq-2").exists());
    assert!(!base_dir.join("seq-1").exists());
    assert!(base_dir.join("vega-ota.lock").exists());

    // 4. Runtime version change removes incompatible seq-* dirs and current pointer.
    std::fs::create_dir_all(base_dir.join("seq-9")).expect("create seq-9");
    std::fs::write(base_dir.join("current"), "seq-9").expect("write current seq-9");
    prepare_before_hotswap_init(base_dir, "3.0.3", "desktop-native-2");
    assert!(!base_dir.join("current").exists());
    assert!(!base_dir.join("seq-9").exists());
    assert!(base_dir.join("vega-ota.lock").exists());
    assert_eq!(read_state(base_dir).runtime_version, "desktop-native-2");
}

#[test]
fn instance_lock_prevents_concurrent_secondary_process_mutation() {
    let temp = tempfile::tempdir().expect("tempdir");
    let base_dir = temp.path();

    let lock = try_acquire_instance_lock(base_dir)
        .expect("lock acquisition should succeed")
        .expect("first lock should be acquired");
    let second = try_acquire_instance_lock(base_dir)
        .expect("second lock check should succeed");
    assert!(second.is_none(), "concurrent second acquisition must fail");

    drop(lock);
    let reacquired = try_acquire_instance_lock(base_dir)
        .expect("reacquire should succeed")
        .expect("lock should be available after drop");
    drop(reacquired);
}

#[test]
fn prunes_unused_bundles_while_keeping_active_staged_and_latest_confirmed() {
    let temp = tempfile::tempdir().expect("tempdir");
    let base_dir = temp.path();

    for (seq, confirmed) in [(1, true), (2, true), (3, false), (4, true), (5, false)] {
        let dir = base_dir.join(format!("seq-{seq}"));
        std::fs::create_dir_all(&dir).expect("create seq dir");
        std::fs::write(
            dir.join("hotswap-meta.json"),
            serde_json::json!({ "confirmed": confirmed }).to_string(),
        )
        .expect("write meta");
    }
    std::fs::create_dir_all(base_dir.join(".tmp-seq-6")).expect("create tmp dir");

    prune_unused_bundles(base_dir, 4, Some(5));
    assert!(!base_dir.join(".tmp-seq-6").exists());
    assert!(!base_dir.join("seq-1").exists());
    assert!(!base_dir.join("seq-3").exists());
    assert!(base_dir.join("seq-2").exists(), "latest confirmed rollback must remain");
    assert!(base_dir.join("seq-4").exists(), "active bundle must remain");
    assert!(base_dir.join("seq-5").exists(), "staged bundle must remain");

    prune_unused_bundles(base_dir, 4, None);
    assert!(!base_dir.join("seq-5").exists());
    assert!(base_dir.join("seq-2").exists());
    assert!(base_dir.join("seq-4").exists());
}

#[test]
fn acquire_instance_lock_with_retry_waits_for_exiting_process() {
    let temp = tempfile::tempdir().expect("tempdir");
    let base_dir = temp.path().to_path_buf();

    let lock = try_acquire_instance_lock(&base_dir)
        .expect("lock acquisition should succeed")
        .expect("initial lock should be acquired");
    assert!(
        acquire_instance_lock_with_retry(&base_dir, Duration::ZERO, Duration::from_millis(10))
            .expect("zero timeout check should succeed")
            .is_none(),
        "cold duplicate launch must not wait"
    );

    let releaser = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(150));
        drop(lock);
    });

    let reacquired = acquire_instance_lock_with_retry(
        &base_dir,
        Duration::from_secs(2),
        Duration::from_millis(20),
    )
    .expect("retry acquisition should succeed")
    .expect("restarting process should acquire lock once old process drops it");
    drop(reacquired);
    releaser.join().expect("releaser thread finished");
}

#[test]
fn verifies_self_contained_pointer_desktop_json_and_rejects_tampering() {
    let temp = tempfile::tempdir().expect("tempdir");
    let cli = tauri_cli_path();
    let key1 = temp.path().join("ota1.key");
    let key2 = temp.path().join("ota2.key");

    for key in [&key1, &key2] {
        let status = Command::new("node")
            .arg(&cli)
            .args(["signer", "generate", "--ci", "-f", "-w"])
            .arg(key)
            .env("CI", "1")
            .status()
            .expect("run tauri signer generate");
        assert!(status.success(), "signer generate failed for {key:?}");
    }

    let manifest = sample_manifest();
    let manifest_json = format!("{}\n", serde_json::to_string_pretty(&manifest).expect("serialize"));
    let manifest_path = temp.path().join("ota-manifest.json");
    std::fs::write(&manifest_path, manifest_json.as_bytes()).expect("write manifest");

    let sign_status = Command::new("node")
        .arg(&cli)
        .args(["signer", "sign", "-f"])
        .arg(&key1)
        .arg(&manifest_path)
        .env("TAURI_SIGNING_PRIVATE_KEY_PASSWORD", "")
        .status()
        .expect("run tauri signer sign");
    assert!(sign_status.success(), "signer sign failed");

    let sig_b64 = std::fs::read_to_string(temp.path().join("ota-manifest.json.sig"))
        .expect("read signature");
    let pub1 = extract_raw_minisign_pubkey(
        &std::fs::read_to_string(temp.path().join("ota1.key.pub")).expect("read pub1"),
    )
    .expect("extract pub1");
    let pub2 = extract_raw_minisign_pubkey(
        &std::fs::read_to_string(temp.path().join("ota2.key.pub")).expect("read pub2"),
    )
    .expect("extract pub2");
    let manifest_sha256 = hex::encode(Sha256::digest(manifest_json.as_bytes()));

    let valid_pointer = serde_json::to_vec(&serde_json::json!({
        "schema": 1,
        "manifest": manifest_json,
        "signature": sig_b64.trim(),
        "manifestSha256": manifest_sha256,
    }))
    .expect("serialize valid pointer");
    let verified = parse_and_verify_pointer(&valid_pointer, &pub1)
        .expect("valid pointer-desktop.json must verify");
    assert_eq!(verified.id, manifest.id);

    let mut tampered = manifest.clone();
    tampered.release_notes = "tampered".to_string();
    let tampered_json = serde_json::to_string(&tampered).expect("serialize tampered");
    let tampered_pointer = serde_json::to_vec(&serde_json::json!({
        "schema": 1,
        "manifest": tampered_json,
        "signature": sig_b64.trim(),
        "manifestSha256": hex::encode(Sha256::digest(tampered_json.as_bytes())),
    }))
    .expect("serialize tampered pointer");
    assert!(parse_and_verify_pointer(&tampered_pointer, &pub1).is_err());

    let wrong_hash = serde_json::to_vec(&serde_json::json!({
        "schema": 1,
        "manifest": manifest_json,
        "signature": sig_b64.trim(),
        "manifestSha256": "0".repeat(64),
    }))
    .expect("serialize wrong hash pointer");
    assert!(parse_and_verify_pointer(&wrong_hash, &pub1).is_err());

    let wrong_schema = serde_json::to_vec(&serde_json::json!({
        "schema": 2,
        "manifest": manifest_json,
        "signature": sig_b64.trim(),
        "manifestSha256": manifest_sha256,
    }))
    .expect("serialize wrong schema pointer");
    assert!(parse_and_verify_pointer(&wrong_schema, &pub1).is_err());

    assert!(parse_and_verify_pointer(&valid_pointer, &pub2).is_err());
}

#[test]
fn native_downgrade_and_missing_meta_report_embedded_not_active_ota() {
    let temp = tempfile::tempdir().expect("tempdir");
    let base_dir = temp.path();
    let mut manifest = sample_manifest();
    manifest.min_binary_version = "3.0.3".to_string();
    manifest.app_version = "3.0.3".to_string();

    write_hotswap_meta(&base_dir.join("seq-5"), 5, "3.0.3", true);
    std::fs::write(base_dir.join("current"), "seq-5").expect("write current seq-5");
    let mut state = VegaOtaPersistedState {
        runtime_version: "desktop-native-1".to_string(),
        binary_version: "3.0.3".to_string(),
        ..Default::default()
    };
    state.installed_by_seq.insert("5".to_string(), manifest);
    write_state(base_dir, &state);

    let (downgraded_seq, downgraded_active, _) =
        reconcile_after_hotswap_init(base_dir, "3.0.2", "desktop-native-1");
    assert_eq!(downgraded_seq, 0);
    assert!(downgraded_active.is_none());
    assert!(read_state(base_dir).failed_ids.is_empty());
    assert!(!base_dir.join("current").exists());

    std::fs::create_dir_all(base_dir.join("seq-6")).expect("create seq-6 without meta");
    std::fs::write(base_dir.join("current"), "seq-6").expect("write current seq-6");
    let (missing_meta_seq, missing_meta_active, _) =
        reconcile_after_hotswap_init(base_dir, "3.0.2", "desktop-native-1");
    assert_eq!(missing_meta_seq, 0);
    assert!(missing_meta_active.is_none());
    assert!(!base_dir.join("current").exists());
}

fn write_trial_meta(dir: &std::path::Path, sequence: u64, confirmed: bool, trial_started: bool) {
    std::fs::create_dir_all(dir).expect("create seq dir");
    std::fs::write(
        dir.join("hotswap-meta.json"),
        serde_json::json!({
            "version": format!("3.0.2-ota.{sequence}"),
            "sequence": sequence,
            "min_binary_version": "3.0.2",
            "confirmed": confirmed,
            "unconfirmed_launch_count": 0,
            "trial_started": trial_started
        })
        .to_string(),
    )
    .expect("write hotswap-meta.json");
}

fn read_trial_started(dir: &std::path::Path) -> bool {
    let bytes = std::fs::read(dir.join("hotswap-meta.json")).expect("read meta");
    let value: serde_json::Value = serde_json::from_slice(&bytes).expect("parse meta");
    value["trial_started"].as_bool().expect("trial_started bool")
}

#[test]
fn trial_started_by_a_process_that_lost_single_instance_is_undone() {
    let temp = tempfile::tempdir().expect("tempdir");
    let base_dir = temp.path();
    let seq_dir = base_dir.join("seq-7");
    write_trial_meta(&seq_dir, 7, false, false);
    std::fs::write(base_dir.join("current"), "seq-7").expect("write current");

    // Lost launch: records the trial it is about to start, hotswap starts it,
    // then the process exits before `setup`.
    begin_boot_marker(base_dir);
    write_trial_meta(&seq_dir, 7, false, true);

    recover_lost_trial(base_dir);
    assert!(
        !read_trial_started(&seq_dir),
        "trial from a process that never reached setup must be undone"
    );
    assert!(!base_dir.join("vega-ota-boot.json").exists());

    // Surviving launch: reached setup, so a genuine unconfirmed trial stays.
    begin_boot_marker(base_dir);
    write_trial_meta(&seq_dir, 7, false, true);
    mark_boot_reached_setup(base_dir);
    recover_lost_trial(base_dir);
    assert!(read_trial_started(&seq_dir), "genuine trial must be kept");

    // A launch that did not start the trial (it was already started by an
    // earlier surviving launch) must not undo it either.
    begin_boot_marker(base_dir);
    recover_lost_trial(base_dir);
    assert!(read_trial_started(&seq_dir));

    // Confirmed bundles are never touched.
    write_trial_meta(&seq_dir, 7, true, true);
    begin_boot_marker(base_dir);
    recover_lost_trial(base_dir);
    assert!(read_trial_started(&seq_dir));
}

#[test]
fn restart_marker_is_fresh_until_cleared_and_ignores_stale_values() {
    let temp = tempfile::tempdir().expect("tempdir");
    let base_dir = temp.path();
    assert!(!is_restart_marker_fresh(base_dir));

    write_restart_marker(base_dir).expect("write restart marker");
    assert!(is_restart_marker_fresh(base_dir));
    clear_restart_marker(base_dir);
    assert!(!is_restart_marker_fresh(base_dir));

    std::fs::write(base_dir.join("vega-ota-restarting"), "1000").expect("write stale marker");
    assert!(!is_restart_marker_fresh(base_dir), "stale marker must be ignored");
    std::fs::write(base_dir.join("vega-ota-restarting"), "garbage").expect("write bad marker");
    assert!(!is_restart_marker_fresh(base_dir));
}

#[test]
fn rejects_older_signed_pointer_replays_per_channel() {
    let mut state = VegaOtaPersistedState::default();
    let mut newer = sample_manifest();
    newer.id = "ota-newer".to_string();
    newer.sequence = 20;
    let mut older = sample_manifest();
    older.id = "ota-older".to_string();
    older.sequence = 10;

    assert!(!is_replayed_manifest(&state, &older));
    record_accepted_manifest(&mut state, &newer);
    assert!(is_replayed_manifest(&state, &older), "older pointer must be rejected");
    assert!(!is_replayed_manifest(&state, &newer), "same id is not a replay");

    let mut same_seq_other_id = newer.clone();
    same_seq_other_id.id = "ota-conflict".to_string();
    assert!(is_replayed_manifest(&state, &same_seq_other_id));

    let mut beta_old = older.clone();
    beta_old.channel = "beta".to_string();
    assert!(
        !is_replayed_manifest(&state, &beta_old),
        "channels are tracked independently"
    );

    record_accepted_manifest(&mut state, &older);
    assert_eq!(state.highest_accepted_by_channel["stable"].sequence, 20);
}
