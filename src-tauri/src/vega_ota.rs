use std::collections::{HashMap, HashSet};
use std::fs::OpenOptions;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use base64::Engine;
use minisign_verify::{PublicKey, Signature};
use reqwest::redirect::Policy;
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, Runtime, State};
use tauri_plugin_hotswap::{
    BinaryCachePolicyKind, CheckContext, ConfirmationPolicyKind, Error as HotswapError,
    HotswapBuilder, HotswapManifest, HotswapPlugin, HotswapResolver, RollbackPolicyKind,
};

pub const OTA_REPO: &str = "vega-org/vega-ota";
pub const SOURCE_REPO: &str = "vega-org/vega-desktop";
pub const ALLOWED_OTA_DOWNLOAD_PREFIX: &str =
    "https://github.com/vega-org/vega-ota/releases/download/";
pub const ALLOWED_OTA_REPO_PREFIX: &str = "https://github.com/vega-org/vega-ota/";
pub const ALLOWED_SOURCE_REPO_PREFIX: &str = "https://github.com/vega-org/vega-desktop/";

pub const MAX_MANIFEST_BYTES: usize = 256 * 1024;
pub const MAX_SIG_BYTES: usize = 8 * 1024;
pub const MAX_POINTER_BYTES: usize = MAX_MANIFEST_BYTES * 2 + MAX_SIG_BYTES + 16 * 1024;
pub const MAX_BUNDLE_SIZE: u64 = 150 * 1024 * 1024;

const STATE_FILE_NAME: &str = "vega-ota-state.json";
const INSTANCE_LOCK_FILE_NAME: &str = "vega-ota.lock";
const RESTART_MARKER_FILE_NAME: &str = "vega-ota-restarting";
const BOOT_MARKER_FILE_NAME: &str = "vega-ota-boot.json";
const RESTART_MARKER_MAX_AGE: Duration = Duration::from_secs(30);
const RESTART_LOCK_TIMEOUT: Duration = Duration::from_secs(5);
const RESTART_LOCK_POLL_INTERVAL: Duration = Duration::from_millis(50);
const ALLOWED_CHANNELS: [&str; 3] = ["stable", "beta", "internal"];
const EMBEDDED_OTA_PUBKEY: &str = include_str!("../certs/desktop-ota.pub");

pub fn runtime_version() -> &'static str {
    env!("VEGA_OTA_RUNTIME_VERSION")
}

fn build_commit_sha() -> Option<String> {
    let sha = env!("VEGA_BUILD_COMMIT_SHA").trim();
    (!sha.is_empty()).then(|| sha.to_string())
}

fn is_ms_store_build() -> bool {
    env!("VEGA_IS_MS_STORE") == "true"
}

fn is_ota_env_disabled() -> bool {
    match std::env::var("VEGA_DISABLE_OTA") {
        Ok(value) => {
            let trimmed = value.trim().to_ascii_lowercase();
            !trimmed.is_empty() && trimmed != "0" && trimmed != "false"
        }
        Err(_) => false,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopOtaManifest {
    pub schema: u32,
    pub id: String,
    pub version: String,
    pub sequence: u64,
    pub runtime_version: String,
    pub min_binary_version: String,
    pub app_version: String,
    pub channel: String,
    pub created_at: String,
    pub bundle_url: String,
    pub bundle_signature: String,
    pub bundle_sha256: String,
    pub bundle_size: u64,
    #[serde(default)]
    pub commit_sha: String,
    #[serde(default)]
    pub short_sha: String,
    #[serde(default)]
    pub commit_url: String,
    #[serde(default)]
    pub run_id: String,
    #[serde(default)]
    pub run_url: String,
    #[serde(default)]
    pub release_tag: String,
    #[serde(default)]
    pub release_url: String,
    #[serde(default)]
    pub release_notes: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StagedOtaRecord {
    pub effective_sequence: u64,
    pub manifest: DesktopOtaManifest,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExpectedOtaRecord {
    pub effective_sequence: u64,
    pub id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcceptedOtaRecord {
    pub sequence: u64,
    pub id: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VegaOtaPersistedState {
    /// Highest published manifest sequence accepted per channel. Used to
    /// reject older signed pointers that are served again (replay or an
    /// out-of-order publish). Cleared with the rest of the state on reset,
    /// runtime change and native upgrade.
    #[serde(default)]
    pub highest_accepted_by_channel: HashMap<String, AcceptedOtaRecord>,
    #[serde(default)]
    pub runtime_version: String,
    #[serde(default)]
    pub binary_version: String,
    #[serde(default)]
    pub installed_by_seq: HashMap<String, DesktopOtaManifest>,
    #[serde(default)]
    pub staged_for_next_launch: Option<StagedOtaRecord>,
    #[serde(default)]
    pub last_activated: Option<ExpectedOtaRecord>,
    #[serde(default)]
    pub failed_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopOtaStatusPayload {
    pub enabled: bool,
    pub disabled_reason: Option<String>,
    pub runtime_version: String,
    pub app_version: String,
    pub build_commit_sha: Option<String>,
    pub active: Option<DesktopOtaManifest>,
    pub active_sequence: u64,
    pub staged: Option<DesktopOtaManifest>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopOtaPendingPayload {
    pub manifest: Option<DesktopOtaManifest>,
    pub effective_sequence: Option<u64>,
}

fn is_valid_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        && !value.contains("..")
}

fn is_valid_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn find_rw_line(text: &str) -> Option<String> {
    text.lines()
        .map(str::trim)
        .find(|line| line.starts_with("RW") && !line.contains(char::is_whitespace))
        .map(str::to_string)
}

pub fn extract_raw_minisign_pubkey(input: &str) -> Result<String, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err("Empty minisign public key".to_string());
    }

    let candidate = if !trimmed.contains('\n')
        && !trimmed.contains('\r')
        && !trimmed.contains(char::is_whitespace)
        && trimmed.starts_with("RW")
    {
        trimmed.to_string()
    } else if let Some(line) = find_rw_line(trimmed) {
        line
    } else {
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(trimmed)
            .map_err(|err| format!("Invalid base64 minisign public key: {err}"))?;
        let text = String::from_utf8(decoded)
            .map_err(|err| format!("Invalid UTF-8 minisign public key: {err}"))?;
        find_rw_line(&text)
            .ok_or_else(|| "Could not locate RW minisign public key line".to_string())?
    };

    PublicKey::from_base64(&candidate)
        .map_err(|err| format!("Invalid minisign public key: {err}"))?;
    Ok(candidate)
}

pub fn verify_manifest_signature(
    manifest_bytes: &[u8],
    signature_str: &str,
    raw_pubkey: &str,
) -> Result<(), String> {
    let pk = PublicKey::from_base64(raw_pubkey.trim())
        .map_err(|err| format!("Invalid minisign public key: {err}"))?;
    let trimmed_sig = signature_str.trim();
    let sig_text = if trimmed_sig.starts_with("untrusted comment:") {
        trimmed_sig.to_string()
    } else {
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(trimmed_sig)
            .map_err(|err| format!("Invalid base64 OTA manifest signature: {err}"))?;
        String::from_utf8(decoded)
            .map_err(|err| format!("OTA manifest signature is not valid UTF-8: {err}"))?
    };
    let sig = Signature::decode(&sig_text)
        .map_err(|err| format!("Invalid minisign signature format: {err}"))?;
    pk.verify(manifest_bytes, &sig, false)
        .map_err(|err| format!("OTA manifest signature verification failed: {err}"))
}

pub fn validate_desktop_manifest(
    manifest: &DesktopOtaManifest,
    expected_runtime: &str,
    expected_channel: &str,
    current_binary_version: &str,
) -> Result<bool, String> {
    if manifest.schema != 1 {
        return Err(format!("Unsupported OTA manifest schema: {}", manifest.schema));
    }
    if !is_valid_identifier(&manifest.id) {
        return Err("Invalid OTA manifest id".to_string());
    }
    if manifest.version.trim().is_empty() {
        return Err("OTA manifest version is empty".to_string());
    }
    if manifest.sequence == 0 {
        return Err("OTA manifest sequence must be greater than zero".to_string());
    }
    if !ALLOWED_CHANNELS.contains(&expected_channel) || manifest.channel != expected_channel {
        return Err(format!(
            "OTA channel mismatch: expected {expected_channel}, got {}",
            manifest.channel
        ));
    }
    let required_binary = Version::parse(&manifest.min_binary_version)
        .map_err(|err| format!("Invalid OTA minBinaryVersion: {err}"))?;
    let manifest_app_version = Version::parse(&manifest.app_version)
        .map_err(|err| format!("Invalid OTA appVersion: {err}"))?;
    let current_binary = Version::parse(current_binary_version)
        .map_err(|err| format!("Invalid app binary version: {err}"))?;
    if !is_valid_sha256_hex(&manifest.bundle_sha256) {
        return Err("Invalid OTA bundle SHA-256".to_string());
    }
    if manifest.bundle_size == 0 || manifest.bundle_size > MAX_BUNDLE_SIZE {
        return Err(format!("Invalid OTA bundle size: {}", manifest.bundle_size));
    }
    if manifest.bundle_signature.trim().is_empty() {
        return Err("OTA bundle signature is empty".to_string());
    }
    if !manifest.bundle_url.starts_with(ALLOWED_OTA_DOWNLOAD_PREFIX) {
        return Err(format!(
            "OTA bundle URL must originate from {ALLOWED_OTA_DOWNLOAD_PREFIX}"
        ));
    }
    if !manifest.release_url.is_empty() && !manifest.release_url.starts_with(ALLOWED_OTA_REPO_PREFIX)
    {
        return Err(format!(
            "OTA releaseUrl must originate from {ALLOWED_OTA_REPO_PREFIX}"
        ));
    }
    for (label, url) in [
        ("commitUrl", manifest.commit_url.as_str()),
        ("runUrl", manifest.run_url.as_str()),
    ] {
        if !url.is_empty() && !url.starts_with(ALLOWED_SOURCE_REPO_PREFIX) {
            return Err(format!(
                "OTA {label} must originate from {ALLOWED_SOURCE_REPO_PREFIX}"
            ));
        }
    }

    if manifest.runtime_version != expected_runtime
        || current_binary < required_binary
        || manifest_app_version < current_binary
    {
        return Ok(false);
    }

    Ok(true)
}

pub fn compute_effective_sequence(manifest_sequence: u64, current_sequence: u64) -> u64 {
    manifest_sequence.max(current_sequence.saturating_add(1))
}

/// Returns true when `manifest` is older than (or conflicts with) the newest
/// manifest already accepted on its channel. The same id is never a replay;
/// the active/staged/failed checks handle it.
pub fn is_replayed_manifest(state: &VegaOtaPersistedState, manifest: &DesktopOtaManifest) -> bool {
    let Some(accepted) = state.highest_accepted_by_channel.get(&manifest.channel) else {
        return false;
    };
    if accepted.id == manifest.id {
        return false;
    }
    manifest.sequence <= accepted.sequence
}

pub fn record_accepted_manifest(state: &mut VegaOtaPersistedState, manifest: &DesktopOtaManifest) {
    let newer = state
        .highest_accepted_by_channel
        .get(&manifest.channel)
        .map_or(true, |accepted| manifest.sequence > accepted.sequence);
    if newer {
        state.highest_accepted_by_channel.insert(
            manifest.channel.clone(),
            AcceptedOtaRecord {
                sequence: manifest.sequence,
                id: manifest.id.clone(),
            },
        );
    }
}

fn state_file_path(base_dir: &Path) -> PathBuf {
    base_dir.join(STATE_FILE_NAME)
}

fn load_persisted_state(base_dir: &Path) -> VegaOtaPersistedState {
    let Ok(bytes) = std::fs::read(state_file_path(base_dir)) else {
        return VegaOtaPersistedState::default();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn write_file_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|err| format!("Failed to create OTA directory: {err}"))?;
    }
    let tmp_path = path.with_extension("tmp");
    std::fs::write(&tmp_path, bytes)
        .map_err(|err| format!("Failed to write temporary OTA file: {err}"))?;
    if std::fs::rename(&tmp_path, path).is_err() {
        if path.exists() {
            let _ = std::fs::remove_file(path);
        }
        std::fs::rename(&tmp_path, path).map_err(|err| {
            let _ = std::fs::remove_file(&tmp_path);
            format!("Failed to finalize OTA file: {err}")
        })?;
    }
    Ok(())
}

fn save_persisted_state(base_dir: &Path, state: &VegaOtaPersistedState) -> Result<(), String> {
    let data = serde_json::to_vec_pretty(state)
        .map_err(|err| format!("Failed to serialize OTA state: {err}"))?;
    write_file_atomic(&state_file_path(base_dir), &data)
}

fn parse_seq_dir_name(name: &str) -> Option<u64> {
    let trimmed = name.trim();
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains("..") {
        return None;
    }
    trimmed.strip_prefix("seq-")?.parse::<u64>().ok()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopOtaPointer {
    schema: u32,
    manifest: String,
    signature: String,
    manifest_sha256: String,
}

#[derive(Deserialize)]
struct MinimalHotswapMeta {
    sequence: u64,
    min_binary_version: String,
}

fn parse_and_verify_pointer_inner(
    pointer_bytes: &[u8],
    raw_pubkey: &str,
) -> Result<DesktopOtaManifest, HotswapError> {
    let pointer: DesktopOtaPointer = serde_json::from_slice(pointer_bytes)
        .map_err(|err| HotswapError::InvalidManifest(format!("Invalid OTA pointer JSON: {err}")))?;
    if pointer.schema != 1 {
        return Err(HotswapError::InvalidManifest(format!(
            "Unsupported OTA pointer schema: {}",
            pointer.schema
        )));
    }
    if pointer.manifest.is_empty() || pointer.manifest.len() > MAX_MANIFEST_BYTES {
        return Err(HotswapError::InvalidManifest(
            "OTA pointer manifest size is invalid".to_string(),
        ));
    }
    if pointer.signature.trim().is_empty() || pointer.signature.len() > MAX_SIG_BYTES {
        return Err(HotswapError::Signature(
            "OTA pointer signature size is invalid".to_string(),
        ));
    }
    if !is_valid_sha256_hex(&pointer.manifest_sha256) {
        return Err(HotswapError::InvalidManifest(
            "Invalid OTA pointer manifestSha256".to_string(),
        ));
    }
    let actual_sha256 = hex::encode(Sha256::digest(pointer.manifest.as_bytes()));
    if !actual_sha256.eq_ignore_ascii_case(&pointer.manifest_sha256) {
        return Err(HotswapError::InvalidManifest(
            "OTA pointer manifestSha256 mismatch".to_string(),
        ));
    }
    verify_manifest_signature(pointer.manifest.as_bytes(), &pointer.signature, raw_pubkey)
        .map_err(HotswapError::Signature)?;
    serde_json::from_slice(pointer.manifest.as_bytes())
        .map_err(|err| HotswapError::InvalidManifest(err.to_string()))
}

pub fn parse_and_verify_pointer(
    pointer_bytes: &[u8],
    raw_pubkey: &str,
) -> Result<DesktopOtaManifest, String> {
    parse_and_verify_pointer_inner(pointer_bytes, raw_pubkey).map_err(|err| err.to_string())
}

fn read_served_sequence(base_dir: &Path, binary_version: &str) -> u64 {
    let Ok(raw) = std::fs::read_to_string(base_dir.join("current")) else {
        return 0;
    };
    let Some(seq) = parse_seq_dir_name(&raw) else {
        return 0;
    };
    let dir = base_dir.join(format!("seq-{seq}"));
    if !dir.is_dir() {
        return 0;
    }
    let Ok(meta_bytes) = std::fs::read(dir.join("hotswap-meta.json")) else {
        return 0;
    };
    let Ok(meta) = serde_json::from_slice::<MinimalHotswapMeta>(&meta_bytes) else {
        return 0;
    };
    if meta.sequence != seq {
        return 0;
    }
    let (Ok(required), Ok(current)) = (
        Version::parse(&meta.min_binary_version),
        Version::parse(binary_version),
    ) else {
        return 0;
    };
    if current < required {
        return 0;
    }
    seq
}

fn clear_hotswap_bundles(base_dir: &Path) {
    let current = base_dir.join("current");
    if current.exists() {
        let _ = std::fs::remove_file(&current);
    }
    let Ok(entries) = std::fs::read_dir(base_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if parse_seq_dir_name(&name_str).is_some() || name_str.starts_with(".tmp-seq-") {
            let path = entry.path();
            if path.is_dir() {
                let _ = std::fs::remove_dir_all(path);
            } else {
                let _ = std::fs::remove_file(path);
            }
        }
    }
}

fn is_bundle_confirmed(bundle_dir: &Path) -> bool {
    let Ok(bytes) = std::fs::read(bundle_dir.join("hotswap-meta.json")) else {
        return false;
    };
    let Ok(val) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return false;
    };
    val.get("confirmed")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false)
}

pub fn prune_unused_bundles(base_dir: &Path, active_seq: u64, staged_seq: Option<u64>) {
    let Ok(entries) = std::fs::read_dir(base_dir) else {
        return;
    };

    let mut seq_dirs: Vec<(u64, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.starts_with(".tmp-seq-") {
            let path = entry.path();
            if path.is_dir() {
                let _ = std::fs::remove_dir_all(path);
            } else {
                let _ = std::fs::remove_file(path);
            }
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            if let Some(seq) = parse_seq_dir_name(&name_str) {
                seq_dirs.push((seq, path));
            }
        }
    }

    let mut keep = HashSet::new();
    if active_seq > 0 {
        keep.insert(active_seq);
    }
    if let Some(seq) = staged_seq {
        if seq > 0 {
            keep.insert(seq);
        }
    }
    if active_seq > 0 || staged_seq.is_some() {
        if let Some((rollback_seq, _)) = seq_dirs
            .iter()
            .filter(|(seq, dir)| {
                *seq != active_seq && Some(*seq) != staged_seq && is_bundle_confirmed(dir)
            })
            .max_by_key(|(seq, _)| *seq)
        {
            keep.insert(*rollback_seq);
        }
    }

    for (seq, path) in seq_dirs {
        if !keep.contains(&seq) {
            let _ = std::fs::remove_dir_all(path);
        }
    }
}

pub struct OtaInstanceLock {
    _file: std::fs::File,
}

pub fn try_acquire_instance_lock(base_dir: &Path) -> Result<Option<OtaInstanceLock>, String> {
    std::fs::create_dir_all(base_dir)
        .map_err(|err| format!("Failed to create OTA directory: {err}"))?;
    let lock_path = base_dir.join(INSTANCE_LOCK_FILE_NAME);

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::fs::OpenOptionsExt;
        match OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&lock_path)
        {
            Ok(file) => Ok(Some(OtaInstanceLock { _file: file })),
            Err(err) if matches!(err.raw_os_error(), Some(32) | Some(33)) => Ok(None),
            Err(err) => Err(format!("Failed to acquire OTA instance lock: {err}")),
        }
    }

    #[cfg(unix)]
    {
        use std::os::unix::io::AsRawFd;
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(&lock_path)
            .map_err(|err| format!("Failed to open OTA instance lock: {err}"))?;
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc == 0 {
            Ok(Some(OtaInstanceLock { _file: file }))
        } else {
            let err = std::io::Error::last_os_error();
            let raw = err.raw_os_error();
            if err.kind() == std::io::ErrorKind::WouldBlock
                || raw == Some(libc::EWOULDBLOCK)
                || raw == Some(libc::EAGAIN)
            {
                Ok(None)
            } else {
                Err(format!("Failed to acquire OTA instance lock: {err}"))
            }
        }
    }

    #[cfg(not(any(target_os = "windows", unix)))]
    {
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(&lock_path)
            .map_err(|err| format!("Failed to open OTA instance lock: {err}"))?;
        Ok(Some(OtaInstanceLock { _file: file }))
    }
}

fn unix_now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Written by the exiting process right before `app.restart()`, so the new
/// process knows to wait for the OTA lock. A file is used instead of an
/// environment variable because `set_var` from a worker thread is unsound on
/// Unix. The process that next acquires the lock deletes it.
pub fn write_restart_marker(base_dir: &Path) -> Result<(), String> {
    write_file_atomic(
        &base_dir.join(RESTART_MARKER_FILE_NAME),
        unix_now_secs().to_string().as_bytes(),
    )
}

pub fn is_restart_marker_fresh(base_dir: &Path) -> bool {
    let Ok(raw) = std::fs::read_to_string(base_dir.join(RESTART_MARKER_FILE_NAME)) else {
        return false;
    };
    let Ok(written_at) = raw.trim().parse::<u64>() else {
        return false;
    };
    let now = unix_now_secs();
    let max_age = RESTART_MARKER_MAX_AGE.as_secs();
    written_at <= now.saturating_add(max_age) && now.saturating_sub(written_at) <= max_age
}

pub fn clear_restart_marker(base_dir: &Path) {
    let _ = std::fs::remove_file(base_dir.join(RESTART_MARKER_FILE_NAME));
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OtaBootMarker {
    /// Bundle sequence whose first trial this launch started, if any.
    #[serde(default)]
    pub trial_sequence: Option<u64>,
    /// Set from the app `setup` hook, which only runs in the instance that
    /// survives single-instance handling.
    #[serde(default)]
    pub reached_setup: bool,
}

fn boot_marker_path(base_dir: &Path) -> PathBuf {
    base_dir.join(BOOT_MARKER_FILE_NAME)
}

fn read_boot_marker(base_dir: &Path) -> Option<OtaBootMarker> {
    let bytes = std::fs::read(boot_marker_path(base_dir)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn read_meta_value(dir: &Path) -> Option<serde_json::Value> {
    let bytes = std::fs::read(dir.join("hotswap-meta.json")).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// If the previous lock holder started a bundle's first trial but exited
/// before `setup` (it lost single-instance handling to another process), the
/// trial never really ran. Undo the trial flag so hotswap gives the bundle
/// its first trial again instead of rolling it back and blacklisting it.
pub fn recover_lost_trial(base_dir: &Path) {
    let Some(marker) = read_boot_marker(base_dir) else {
        return;
    };
    let _ = std::fs::remove_file(boot_marker_path(base_dir));
    if marker.reached_setup {
        return;
    }
    let Some(seq) = marker.trial_sequence else {
        return;
    };
    let dir = base_dir.join(format!("seq-{seq}"));
    let Some(mut meta) = read_meta_value(&dir) else {
        return;
    };
    let confirmed = meta.get("confirmed").and_then(serde_json::Value::as_bool).unwrap_or(false);
    let trial_started = meta
        .get("trial_started")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(true);
    if confirmed || !trial_started {
        return;
    }
    if let Some(obj) = meta.as_object_mut() {
        obj.insert("trial_started".to_string(), serde_json::Value::Bool(false));
        obj.insert(
            "unconfirmed_launch_count".to_string(),
            serde_json::Value::from(0u32),
        );
    }
    if let Ok(bytes) = serde_json::to_vec_pretty(&meta) {
        let _ = write_file_atomic(&dir.join("hotswap-meta.json"), &bytes);
    }
}

/// Records, before hotswap initializes, whether this launch is about to start
/// a bundle's first trial.
pub fn begin_boot_marker(base_dir: &Path) {
    let trial_sequence = std::fs::read_to_string(base_dir.join("current"))
        .ok()
        .and_then(|raw| parse_seq_dir_name(&raw))
        .filter(|seq| {
            read_meta_value(&base_dir.join(format!("seq-{seq}")))
                .map(|meta| {
                    let confirmed =
                        meta.get("confirmed").and_then(serde_json::Value::as_bool).unwrap_or(false);
                    let trial_started = meta
                        .get("trial_started")
                        .and_then(serde_json::Value::as_bool)
                        .unwrap_or(true);
                    !confirmed && !trial_started
                })
                .unwrap_or(false)
        });
    let marker = OtaBootMarker {
        trial_sequence,
        reached_setup: false,
    };
    if let Ok(bytes) = serde_json::to_vec(&marker) {
        let _ = write_file_atomic(&boot_marker_path(base_dir), &bytes);
    }
}

pub fn mark_boot_reached_setup(base_dir: &Path) {
    let mut marker = read_boot_marker(base_dir).unwrap_or_default();
    marker.reached_setup = true;
    if let Ok(bytes) = serde_json::to_vec(&marker) {
        let _ = write_file_atomic(&boot_marker_path(base_dir), &bytes);
    }
}

pub fn acquire_instance_lock_with_retry(
    base_dir: &Path,
    timeout: Duration,
    poll_interval: Duration,
) -> Result<Option<OtaInstanceLock>, String> {
    if let Some(lock) = try_acquire_instance_lock(base_dir)? {
        return Ok(Some(lock));
    }
    if timeout.is_zero() {
        return Ok(None);
    }

    let deadline = Instant::now() + timeout;
    loop {
        let now = Instant::now();
        if now >= deadline {
            return Ok(None);
        }
        let sleep_for = poll_interval
            .max(Duration::from_millis(1))
            .min(deadline.saturating_duration_since(now));
        std::thread::sleep(sleep_for);
        if let Some(lock) = try_acquire_instance_lock(base_dir)? {
            return Ok(Some(lock));
        }
    }
}

fn push_failed_id(state: &mut VegaOtaPersistedState, id: String) {
    if !state.failed_ids.iter().any(|existing| existing == &id) {
        state.failed_ids.push(id);
    }
}

pub fn prepare_before_hotswap_init(base_dir: &Path, binary_version: &str, runtime_ver: &str) {
    let _ = std::fs::create_dir_all(base_dir);
    let mut state = load_persisted_state(base_dir);

    if !state.runtime_version.is_empty() && state.runtime_version != runtime_ver {
        clear_hotswap_bundles(base_dir);
        let reset = VegaOtaPersistedState {
            runtime_version: runtime_ver.to_string(),
            binary_version: binary_version.to_string(),
            ..Default::default()
        };
        let _ = save_persisted_state(base_dir, &reset);
        return;
    }

    if !state.binary_version.is_empty() {
        if let (Ok(current), Ok(previous)) = (
            Version::parse(binary_version),
            Version::parse(&state.binary_version),
        ) {
            if current > previous {
                clear_hotswap_bundles(base_dir);
                let reset = VegaOtaPersistedState {
                    runtime_version: runtime_ver.to_string(),
                    binary_version: binary_version.to_string(),
                    ..Default::default()
                };
                let _ = save_persisted_state(base_dir, &reset);
                return;
            }
        }
    }

    if let Some(staged) = state.staged_for_next_launch.take() {
        let dir_name = format!("seq-{}", staged.effective_sequence);
        let can_promote = base_dir.join(&dir_name).is_dir()
            && staged.manifest.runtime_version == runtime_ver
            && !state.failed_ids.iter().any(|id| id == &staged.manifest.id);

        if can_promote {
            if write_file_atomic(&base_dir.join("current"), dir_name.as_bytes()).is_ok() {
                state
                    .installed_by_seq
                    .insert(staged.effective_sequence.to_string(), staged.manifest.clone());
                state.last_activated = Some(ExpectedOtaRecord {
                    effective_sequence: staged.effective_sequence,
                    id: staged.manifest.id,
                });
            }
        }
        let _ = save_persisted_state(base_dir, &state);
    }
}

pub fn reconcile_after_hotswap_init(
    base_dir: &Path,
    binary_version: &str,
    runtime_ver: &str,
) -> (u64, Option<DesktopOtaManifest>, Option<DesktopOtaManifest>) {
    let active_seq = read_served_sequence(base_dir, binary_version);
    let mut state = load_persisted_state(base_dir);
    let mut dirty = false;

    if let Some(expected) = state.last_activated.clone() {
        if state.binary_version == binary_version
            && state.runtime_version == runtime_ver
            && active_seq != expected.effective_sequence
        {
            push_failed_id(&mut state, expected.id);
            state.last_activated = None;
            dirty = true;
        }
    }

    let staged_seq = state
        .staged_for_next_launch
        .as_ref()
        .map(|s| s.effective_sequence);
    prune_unused_bundles(base_dir, active_seq, staged_seq);

    if active_seq == 0 {
        let current_path = base_dir.join("current");
        if let Ok(raw) = std::fs::read_to_string(&current_path) {
            let dangling = parse_seq_dir_name(&raw)
                .map(|seq| !base_dir.join(format!("seq-{seq}")).is_dir())
                .unwrap_or(true);
            if dangling {
                let _ = std::fs::remove_file(&current_path);
            }
        }
    }

    let before_len = state.installed_by_seq.len();
    state
        .installed_by_seq
        .retain(|seq, _| base_dir.join(format!("seq-{seq}")).is_dir());
    if state.installed_by_seq.len() != before_len {
        dirty = true;
    }

    if let Some(ref staged) = state.staged_for_next_launch {
        if !base_dir
            .join(format!("seq-{}", staged.effective_sequence))
            .is_dir()
        {
            state.staged_for_next_launch = None;
            dirty = true;
        }
    }

    if state.binary_version != binary_version || state.runtime_version != runtime_ver {
        state.binary_version = binary_version.to_string();
        state.runtime_version = runtime_ver.to_string();
        dirty = true;
    }

    if dirty {
        let _ = save_persisted_state(base_dir, &state);
    }

    let active_manifest = (active_seq > 0)
        .then(|| state.installed_by_seq.get(&active_seq.to_string()).cloned())
        .flatten();
    let staged_manifest = state
        .staged_for_next_launch
        .as_ref()
        .map(|s| s.manifest.clone());

    (active_seq, active_manifest, staged_manifest)
}

#[derive(Default)]
struct VegaOtaInner {
    enabled: bool,
    disabled_reason: Option<String>,
    base_dir: Option<PathBuf>,
    binary_version: String,
    runtime_version: String,
    active_sequence: u64,
    active_manifest: Option<DesktopOtaManifest>,
    staged_manifest: Option<DesktopOtaManifest>,
    pending_check: Option<(u64, DesktopOtaManifest)>,
    manual_check: bool,
    _instance_lock: Option<OtaInstanceLock>,
}

#[derive(Clone, Default)]
pub struct VegaOtaState {
    inner: Arc<RwLock<VegaOtaInner>>,
}

impl VegaOtaState {
    fn lock_holder_base_dir(&self) -> Option<PathBuf> {
        let guard = self.inner.read().ok()?;
        if guard.enabled && guard._instance_lock.is_some() {
            guard.base_dir.clone()
        } else {
            None
        }
    }

    /// Call from the app `setup` hook. Only the instance that survives
    /// single-instance handling reaches it.
    pub fn mark_boot_reached_setup(&self) {
        if let Some(base_dir) = self.lock_holder_base_dir() {
            mark_boot_reached_setup(&base_dir);
        }
    }

    /// Call right before `app.restart()` so the new process waits for this
    /// process to release the OTA lock.
    pub fn mark_process_restarting(&self) {
        if let Some(base_dir) = self.lock_holder_base_dir() {
            if let Err(err) = write_restart_marker(&base_dir) {
                log::warn!("[vega-ota] Failed to write restart marker: {err}");
            }
        }
    }
}

struct VegaOtaResolver {
    shared: Arc<RwLock<VegaOtaInner>>,
    raw_pubkey: String,
    runtime_version: String,
    client: reqwest::Client,
}

impl VegaOtaResolver {
    fn new(
        shared: Arc<RwLock<VegaOtaInner>>,
        raw_pubkey: String,
        runtime_version: String,
    ) -> Result<Self, String> {
        let policy = Policy::custom(|attempt| {
            if attempt.previous().len() >= 10 {
                attempt.error("too many redirects")
            } else if attempt.url().scheme() != "https" {
                attempt.error("non-https redirect blocked")
            } else {
                attempt.follow()
            }
        });
        let client = reqwest::Client::builder()
            .https_only(true)
            .redirect(policy)
            .timeout(Duration::from_secs(30))
            .user_agent("VegaDesktop-OTA")
            .build()
            .map_err(|err| format!("Failed to build OTA HTTP client: {err}"))?;
        Ok(Self {
            shared,
            raw_pubkey,
            runtime_version,
            client,
        })
    }
}

async fn fetch_limited_bytes(
    client: &reqwest::Client,
    url: &str,
    max_bytes: usize,
) -> Result<Option<Vec<u8>>, HotswapError> {
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|err| HotswapError::Network(err.to_string()))?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !response.status().is_success() {
        return Err(HotswapError::Http {
            status: response.status().as_u16(),
            message: format!("OTA request failed with HTTP {}", response.status()),
        });
    }
    if let Some(len) = response.content_length() {
        if len > max_bytes as u64 {
            return Err(HotswapError::InvalidManifest(
                "OTA metadata exceeds maximum allowed size".to_string(),
            ));
        }
    }

    let mut buffer = Vec::new();
    let mut response = response;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|err| HotswapError::Network(err.to_string()))?
    {
        if buffer.len().saturating_add(chunk.len()) > max_bytes {
            return Err(HotswapError::InvalidManifest(
                "OTA metadata exceeds maximum allowed size".to_string(),
            ));
        }
        buffer.extend_from_slice(&chunk);
    }
    Ok(Some(buffer))
}

impl HotswapResolver for VegaOtaResolver {
    fn check(
        &self,
        ctx: &CheckContext,
    ) -> Pin<Box<dyn Future<Output = Result<Option<HotswapManifest>, HotswapError>> + Send>> {
        let shared = Arc::clone(&self.shared);
        let raw_pubkey = self.raw_pubkey.clone();
        let runtime_ver = self.runtime_version.clone();
        let client = self.client.clone();
        let binary_version = ctx.binary_version.clone();
        let current_sequence = ctx.current_sequence;
        let channel = ctx
            .channel
            .as_deref()
            .unwrap_or("stable")
            .trim()
            .to_ascii_lowercase();

        Box::pin(async move {
            if !ALLOWED_CHANNELS.contains(&channel.as_str()) {
                return Err(HotswapError::Config(format!("invalid OTA channel: {channel}")));
            }

            let pointer_tag = format!("ota-desktop-latest-{channel}-{runtime_ver}");
            let pointer_url =
                format!("{ALLOWED_OTA_DOWNLOAD_PREFIX}{pointer_tag}/pointer-desktop.json");

            let Some(pointer_bytes) =
                fetch_limited_bytes(&client, &pointer_url, MAX_POINTER_BYTES).await?
            else {
                if let Ok(mut state) = shared.write() {
                    state.pending_check = None;
                }
                return Ok(None);
            };

            let manifest = parse_and_verify_pointer_inner(&pointer_bytes, &raw_pubkey)?;
            let compatible =
                validate_desktop_manifest(&manifest, &runtime_ver, &channel, &binary_version)
                    .map_err(HotswapError::InvalidManifest)?;
            if !compatible {
                if let Ok(mut state) = shared.write() {
                    state.pending_check = None;
                }
                return Ok(None);
            }

            let (active_id, staged_id, is_manual, base_dir) = {
                let state = shared.read().map_err(|_| HotswapError::LockPoisoned)?;
                (
                    state.active_manifest.as_ref().map(|m| m.id.clone()),
                    state.staged_manifest.as_ref().map(|m| m.id.clone()),
                    state.manual_check,
                    state.base_dir.clone(),
                )
            };

            if active_id.as_deref() == Some(manifest.id.as_str())
                || staged_id.as_deref() == Some(manifest.id.as_str())
                || (active_id.is_none()
                    && staged_id.is_none()
                    && !manifest.commit_sha.is_empty()
                    && build_commit_sha().as_deref() == Some(manifest.commit_sha.as_str()))
            {
                if let Ok(mut state) = shared.write() {
                    state.pending_check = None;
                }
                return Ok(None);
            }

            if let Some(dir) = base_dir {
                let persisted = load_persisted_state(&dir);
                let blocked = is_replayed_manifest(&persisted, &manifest)
                    || (!is_manual && persisted.failed_ids.iter().any(|id| id == &manifest.id));
                if blocked {
                    if let Ok(mut state) = shared.write() {
                        state.pending_check = None;
                    }
                    return Ok(None);
                }
            }

            let effective_sequence = compute_effective_sequence(manifest.sequence, current_sequence);
            let hotswap_manifest: HotswapManifest = serde_json::from_value(serde_json::json!({
                "version": manifest.version,
                "sequence": effective_sequence,
                "url": manifest.bundle_url,
                "signature": manifest.bundle_signature,
                "min_binary_version": manifest.min_binary_version,
                "notes": manifest.release_notes,
                "pub_date": manifest.created_at,
                "mandatory": false,
                "bundle_size": manifest.bundle_size
            }))
            .map_err(|err| HotswapError::InvalidManifest(err.to_string()))?;

            if let Ok(mut state) = shared.write() {
                state.pending_check = Some((effective_sequence, manifest));
            }

            Ok(Some(hotswap_manifest))
        })
    }
}

pub fn init_hotswap<R: Runtime>(
    context: tauri::Context<R>,
) -> (Option<HotswapPlugin<R>>, tauri::Context<R>, VegaOtaState) {
    let binary_version = context
        .config()
        .version
        .clone()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());
    let app_id = context.config().identifier.clone();
    let runtime_ver = runtime_version().to_string();

    let disabled_reason = if cfg!(debug_assertions) {
        Some("OTA updates are only active in release builds.".to_string())
    } else if is_ms_store_build() {
        Some("Updates are managed automatically by the Microsoft Store.".to_string())
    } else if std::env::args().any(|arg| arg == "--no-ota") || is_ota_env_disabled() {
        Some("OTA updates are disabled for this launch.".to_string())
    } else {
        None
    };

    if let Some(reason) = disabled_reason {
        let state = VegaOtaState {
            inner: Arc::new(RwLock::new(VegaOtaInner {
                enabled: false,
                disabled_reason: Some(reason),
                binary_version,
                runtime_version: runtime_ver,
                ..Default::default()
            })),
        };
        return (None, context, state);
    }

    let raw_pubkey = match extract_raw_minisign_pubkey(EMBEDDED_OTA_PUBKEY) {
        Ok(key) => key,
        Err(err) => {
            let state = VegaOtaState {
                inner: Arc::new(RwLock::new(VegaOtaInner {
                    enabled: false,
                    disabled_reason: Some(err),
                    binary_version,
                    runtime_version: runtime_ver,
                    ..Default::default()
                })),
            };
            return (None, context, state);
        }
    };

    let base_dir = dirs::data_dir()
        .unwrap_or_else(|| PathBuf::from("/tmp"))
        .join(&app_id)
        .join("hotswap");
    let is_restarting = is_restart_marker_fresh(&base_dir);
    let lock_timeout = if is_restarting {
        RESTART_LOCK_TIMEOUT
    } else {
        Duration::ZERO
    };
    let instance_lock = match acquire_instance_lock_with_retry(
        &base_dir,
        lock_timeout,
        RESTART_LOCK_POLL_INTERVAL,
    ) {
        Ok(Some(lock)) => lock,
        Ok(None) => {
            let reason = if is_restarting {
                "OTA updates are paused for this session because the previous Vega window \
                 took too long to close. They will resume the next time you open Vega."
            } else {
                "Another Vega instance is already running."
            };
            let state = VegaOtaState {
                inner: Arc::new(RwLock::new(VegaOtaInner {
                    enabled: false,
                    disabled_reason: Some(reason.to_string()),
                    binary_version,
                    runtime_version: runtime_ver,
                    ..Default::default()
                })),
            };
            return (None, context, state);
        }
        Err(err) => {
            let state = VegaOtaState {
                inner: Arc::new(RwLock::new(VegaOtaInner {
                    enabled: false,
                    disabled_reason: Some(err),
                    binary_version,
                    runtime_version: runtime_ver,
                    ..Default::default()
                })),
            };
            return (None, context, state);
        }
    };
    clear_restart_marker(&base_dir);
    recover_lost_trial(&base_dir);
    prepare_before_hotswap_init(&base_dir, &binary_version, &runtime_ver);
    begin_boot_marker(&base_dir);

    let shared = Arc::new(RwLock::new(VegaOtaInner {
        enabled: true,
        base_dir: Some(base_dir.clone()),
        binary_version: binary_version.clone(),
        runtime_version: runtime_ver.clone(),
        _instance_lock: Some(instance_lock),
        ..Default::default()
    }));

    let resolver = match VegaOtaResolver::new(Arc::clone(&shared), raw_pubkey.clone(), runtime_ver.clone()) {
        Ok(resolver) => resolver,
        Err(err) => {
            let state = VegaOtaState {
                inner: Arc::new(RwLock::new(VegaOtaInner {
                    enabled: false,
                    disabled_reason: Some(err),
                    binary_version,
                    runtime_version: runtime_ver,
                    ..Default::default()
                })),
            };
            return (None, context, state);
        }
    };

    let (plugin, context) = HotswapBuilder::new(raw_pubkey)
        .resolver(resolver)
        .binary_cache_policy(BinaryCachePolicyKind::DiscardOnUpgrade)
        .confirmation_policy(ConfirmationPolicyKind::SingleLaunch)
        .rollback_policy(RollbackPolicyKind::LatestConfirmed)
        .max_bundle_size(MAX_BUNDLE_SIZE)
        .require_https(true)
        .channel("stable")
        .build(context)
        .expect("failed to initialize hotswap OTA plugin");

    let (active_seq, active_manifest, staged_manifest) =
        reconcile_after_hotswap_init(&base_dir, &binary_version, &runtime_ver);
    if let Ok(mut guard) = shared.write() {
        guard.active_sequence = active_seq;
        guard.active_manifest = active_manifest;
        guard.staged_manifest = staged_manifest;
    }

    (Some(plugin), context, VegaOtaState { inner: shared })
}

#[tauri::command]
pub fn ota_get_status(state: State<'_, VegaOtaState>) -> DesktopOtaStatusPayload {
    let Ok(guard) = state.inner.read() else {
        return DesktopOtaStatusPayload {
            enabled: false,
            disabled_reason: Some("OTA state unavailable.".to_string()),
            runtime_version: runtime_version().to_string(),
            app_version: env!("CARGO_PKG_VERSION").to_string(),
            build_commit_sha: build_commit_sha(),
            active: None,
            active_sequence: 0,
            staged: None,
        };
    };

    DesktopOtaStatusPayload {
        enabled: guard.enabled,
        disabled_reason: guard.disabled_reason.clone(),
        runtime_version: guard.runtime_version.clone(),
        app_version: guard.binary_version.clone(),
        build_commit_sha: build_commit_sha(),
        active: guard.active_manifest.clone(),
        active_sequence: guard.active_sequence,
        staged: guard.staged_manifest.clone(),
    }
}

#[tauri::command]
pub fn ota_get_pending_manifest(state: State<'_, VegaOtaState>) -> DesktopOtaPendingPayload {
    let Ok(guard) = state.inner.read() else {
        return DesktopOtaPendingPayload {
            manifest: None,
            effective_sequence: None,
        };
    };
    match guard.pending_check {
        Some((seq, ref manifest)) => DesktopOtaPendingPayload {
            manifest: Some(manifest.clone()),
            effective_sequence: Some(seq),
        },
        None => DesktopOtaPendingPayload {
            manifest: None,
            effective_sequence: None,
        },
    }
}

#[tauri::command]
pub fn ota_set_manual_check(state: State<'_, VegaOtaState>, manual: bool) -> Result<(), String> {
    let mut guard = state
        .inner
        .write()
        .map_err(|_| "OTA state unavailable.".to_string())?;
    guard.manual_check = manual;
    Ok(())
}

#[tauri::command]
pub fn ota_record_staged(state: State<'_, VegaOtaState>) -> Result<DesktopOtaManifest, String> {
    let (base_dir, binary_version, effective_seq, manifest) = {
        let guard = state
            .inner
            .read()
            .map_err(|_| "OTA state unavailable.".to_string())?;
        let base_dir = guard
            .base_dir
            .clone()
            .ok_or_else(|| "OTA storage directory unavailable.".to_string())?;
        let Some((seq, ref manifest)) = guard.pending_check else {
            return Err("No pending verified OTA update to record.".to_string());
        };
        (base_dir, guard.binary_version.clone(), seq, manifest.clone())
    };

    if !base_dir.join(format!("seq-{effective_seq}")).is_dir() {
        return Err("Downloaded OTA bundle directory is missing.".to_string());
    }

    let active_seq = read_served_sequence(&base_dir, &binary_version);
    prune_unused_bundles(&base_dir, active_seq, Some(effective_seq));

    let mut persisted = load_persisted_state(&base_dir);
    persisted
        .installed_by_seq
        .insert(effective_seq.to_string(), manifest.clone());
    persisted
        .installed_by_seq
        .retain(|seq, _| base_dir.join(format!("seq-{seq}")).is_dir());
    persisted.failed_ids.retain(|id| id != &manifest.id);
    record_accepted_manifest(&mut persisted, &manifest);
    persisted.staged_for_next_launch = Some(StagedOtaRecord {
        effective_sequence: effective_seq,
        manifest: manifest.clone(),
    });
    save_persisted_state(&base_dir, &persisted)?;

    if let Ok(mut guard) = state.inner.write() {
        guard.staged_manifest = Some(manifest.clone());
    }

    Ok(manifest)
}

#[tauri::command]
pub fn ota_confirm_boot(state: State<'_, VegaOtaState>) -> Result<(), String> {
    let base_dir = {
        let guard = state
            .inner
            .read()
            .map_err(|_| "OTA state unavailable.".to_string())?;
        guard.base_dir.clone()
    };
    let Some(base_dir) = base_dir else {
        return Ok(());
    };

    let mut persisted = load_persisted_state(&base_dir);
    if persisted.last_activated.take().is_some() {
        save_persisted_state(&base_dir, &persisted)?;
    }
    Ok(())
}

#[tauri::command]
pub fn ota_reset_to_embedded(state: State<'_, VegaOtaState>) -> Result<(), String> {
    let (base_dir, binary_version, runtime_ver) = {
        let guard = state
            .inner
            .read()
            .map_err(|_| "OTA state unavailable.".to_string())?;
        (
            guard.base_dir.clone(),
            guard.binary_version.clone(),
            guard.runtime_version.clone(),
        )
    };

    if let Some(base_dir) = base_dir {
        clear_hotswap_bundles(&base_dir);
        let reset = VegaOtaPersistedState {
            runtime_version: runtime_ver,
            binary_version,
            ..Default::default()
        };
        save_persisted_state(&base_dir, &reset)?;
    }

    if let Ok(mut guard) = state.inner.write() {
        guard.active_sequence = 0;
        guard.active_manifest = None;
        guard.staged_manifest = None;
        guard.pending_check = None;
    }

    Ok(())
}

#[allow(dead_code)]
fn _keep_types_used<R: Runtime>(_app: &AppHandle<R>) {
    let _ = _app.state::<VegaOtaState>();
}
