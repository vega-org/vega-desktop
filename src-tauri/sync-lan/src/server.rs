use vega_sync_store::wire_privacy::portable;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, DefaultBodyLimit, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use network_interface::{NetworkInterface, NetworkInterfaceConfig};
use serde::de::DeserializeOwned;
use socket2::{Domain, Protocol, Socket, Type};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::{oneshot, Semaphore};
use tokio::task::JoinHandle;
use tokio_rustls::TlsAcceptor;
use tower::ServiceExt;
use vega_sync_store::{
    AssetInput, AssetWithLocalFile, DeviceInput, DeviceRecord, LocalFileInput, NetworkUsageInput,
    SyncStore, TransferInput, VerifiedRangeInput, MAX_CLOCK_DRIFT_MS,
};

use crate::crypto::{
    constant_time_hex_eq, derive_hello_key, derive_session_key, encode_uri_component,
    file_c2s_aad, file_s2c_aad, hello_c2s_aad, hello_s2c_aad, is_valid_sha256_hex,
    open_binary_frame, open_json, random_hex, rpc_c2s_aad, rpc_s2c_aad, seal_binary_frame,
    seal_json, sha256_bytes,
};
use crate::discovery::{is_private_lan_ip, DiscoveryResponder};
use crate::pairing::{PairingError, PairingManager};
use crate::tls::{build_rustls_server_config, load_or_create_tls_identity};
use crate::protocol::{
    is_valid_category, normalize_categories, ByteRange, ClientHelloPayload, DownloadChunkRequest,
    ErrorResponse, HealthResponse, PairRequestBody, PairStatusRequest, PairStatusResponse,
    PairingInviteView,
    PendingPairingView, ReceivedFileEvent, RemoteFileOffer, RpcEnvelopeRequest,
    RpcEnvelopeResponse, RpcRequest, RpcResponse, ServerHelloPayload, SessionHelloRequest,
    SessionHelloResponse, UploadChunkAck, DEFAULT_TRANSFER_CHUNK_BYTES, MAX_BATCH_BYTES,
    MAX_BODY_BYTES, MAX_CHUNK_BODY_BYTES, MAX_TRANSFER_CHUNK_BYTES, PROTOCOL_VERSION,
};
use crate::transfer::{
    build_safe_destination_path, default_available_space_bytes, file_modified_ms,
    file_modified_nanos, hash_file_streaming, is_fully_covered,
    promote_part_to_destination_verified, read_file_chunk, remove_staging_part, staging_part_path,
    validate_existing_file_under_root, validate_extension, validate_suggested_file_name,
    validate_transfer_id, write_staging_chunk,
};

const SESSION_IDLE_TTL_MS: i64 = 15 * 60 * 1000;
const MAX_ACTIVE_SESSIONS: usize = 32;

pub trait CredentialVault: Send + Sync {
    fn get_pair_key(&self, device_id: &str) -> Result<Option<[u8; 32]>, String>;
    fn set_pair_key(&self, device_id: &str, key: &[u8; 32]) -> Result<(), String>;
    fn delete_pair_key(&self, device_id: &str) -> Result<(), String>;
    fn list_device_ids(&self) -> Result<Vec<String>, String> {
        Ok(Vec::new())
    }
    fn get_tls_key(&self) -> Result<Option<Vec<u8>>, String> {
        Ok(None)
    }
    fn set_tls_key(&self, _pkcs8_der: &[u8]) -> Result<(), String> {
        Ok(())
    }
    fn delete_tls_key(&self) -> Result<(), String> {
        Ok(())
    }
}

#[derive(Default)]
pub struct MemoryCredentialVault {
    keys: Mutex<HashMap<String, [u8; 32]>>,
    tls_key: Mutex<Option<Vec<u8>>>,
}

impl MemoryCredentialVault {
    pub fn new() -> Self {
        Self::default()
    }
}

impl CredentialVault for MemoryCredentialVault {
    fn get_pair_key(&self, device_id: &str) -> Result<Option<[u8; 32]>, String> {
        let guard = self.keys.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        Ok(guard.get(device_id).copied())
    }

    fn set_pair_key(&self, device_id: &str, key: &[u8; 32]) -> Result<(), String> {
        let mut guard = self.keys.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        guard.insert(device_id.to_string(), *key);
        Ok(())
    }

    fn delete_pair_key(&self, device_id: &str) -> Result<(), String> {
        let mut guard = self.keys.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        if let Some(mut old) = guard.remove(device_id) {
            old.fill(0);
        }
        Ok(())
    }

    fn list_device_ids(&self) -> Result<Vec<String>, String> {
        let guard = self.keys.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        Ok(guard.keys().cloned().collect())
    }

    fn get_tls_key(&self) -> Result<Option<Vec<u8>>, String> {
        let guard = self.tls_key.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        Ok(guard.clone())
    }

    fn set_tls_key(&self, pkcs8_der: &[u8]) -> Result<(), String> {
        let mut guard = self.tls_key.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        *guard = Some(pkcs8_der.to_vec());
        Ok(())
    }

    fn delete_tls_key(&self) -> Result<(), String> {
        let mut guard = self.tls_key.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        if let Some(mut old) = guard.take() {
            old.fill(0);
        }
        Ok(())
    }
}

pub struct LanSyncServerConfig {
    pub bind_addr: SocketAddr,
    pub desktop_device_id: String,
    pub desktop_name: String,
    pub endpoints_override: Option<Vec<String>>,
    pub enabled_categories: Option<Vec<String>>,
    pub discovery_port: Option<u16>,
    pub clock_ms: Option<Arc<dyn Fn() -> i64 + Send + Sync>>,
    pub on_remote_push: Option<Arc<dyn Fn(&str) + Send + Sync>>,
    pub download_root: Option<PathBuf>,
    pub min_free_space_bytes: u64,
    pub available_space_fn: Option<Arc<dyn Fn(&Path) -> Option<u64> + Send + Sync>>,
    pub on_file_received: Option<Arc<dyn Fn(ReceivedFileEvent) + Send + Sync>>,
    pub tls_cert_path: Option<PathBuf>,
}

struct StagedSnapshotPush {
    batch_id: String,
    next_page_index: i64,
}

struct ActiveSession {
    peer_device_id: String,
    session_key: [u8; 32],
    categories: Vec<String>,
    last_client_seq: u64,
    last_used_ms: i64,
    staged_pushes: HashMap<(String, String), StagedSnapshotPush>,
}

struct ServerState {
    store: Arc<Mutex<SyncStore>>,
    vault: Arc<dyn CredentialVault>,
    pairing: Mutex<PairingManager>,
    enabled_categories: RwLock<Vec<String>>,
    sessions: Mutex<HashMap<String, ActiveSession>>,
    desktop_device_id: String,
    desktop_name: String,
    clock_ms: Arc<dyn Fn() -> i64 + Send + Sync>,
    on_remote_push: Option<Arc<dyn Fn(&str) + Send + Sync>>,
    download_root: RwLock<Option<PathBuf>>,
    min_free_space_bytes: u64,
    available_space_fn: Arc<dyn Fn(&Path) -> Option<u64> + Send + Sync>,
    on_file_received: Option<Arc<dyn Fn(ReceivedFileEvent) + Send + Sync>>,
    hash_semaphore: Arc<Semaphore>,
}

impl ServerState {
    fn now_ms(&self) -> i64 {
        (self.clock_ms)()
    }

    fn current_download_root(&self) -> Option<PathBuf> {
        self.download_root.read().ok().and_then(|g| g.clone())
    }

    fn discard_batches(&self, batches: Vec<String>) {
        if batches.is_empty() {
            return;
        }
        if let Ok(mut store) = self.store.lock() {
            for batch_id in batches {
                let _ = store.discard_staged_snapshot(&batch_id);
            }
        }
    }

    fn drop_sessions_for_device(&self, device_id: &str) {
        let mut stale_batches = Vec::new();
        if let Ok(mut sessions) = self.sessions.lock() {
            sessions.retain(|_, s| {
                if s.peer_device_id == device_id {
                    stale_batches.extend(s.staged_pushes.values().map(|p| p.batch_id.clone()));
                    false
                } else {
                    true
                }
            });
        }
        self.discard_batches(stale_batches);
    }

    fn drop_session_by_id(&self, session_id: &str) {
        let mut stale_batches = Vec::new();
        if let Ok(mut sessions) = self.sessions.lock() {
            if let Some(removed) = sessions.remove(session_id) {
                stale_batches.extend(removed.staged_pushes.values().map(|p| p.batch_id.clone()));
            }
        }
        self.discard_batches(stale_batches);
    }

    fn prune_expired_sessions(&self, now_ms: i64) {
        let mut stale_batches = Vec::new();
        if let Ok(mut sessions) = self.sessions.lock() {
            sessions.retain(|_, s| {
                if now_ms.saturating_sub(s.last_used_ms) > SESSION_IDLE_TTL_MS {
                    stale_batches.extend(s.staged_pushes.values().map(|p| p.batch_id.clone()));
                    false
                } else {
                    true
                }
            });
        }
        self.discard_batches(stale_batches);
    }

    fn cancel_active_transfers_for_all_peers(&self, reason: &str) {
        let now = self.now_ms();
        let root_default = self.current_download_root();
        let cancelled = {
            let Ok(mut store) = self.store.lock() else { return; };
            let Ok(devices) = store.list_devices() else { return; };
            let mut out = Vec::new();
            for dev in devices {
                if let Ok(list) = store.cancel_transfers_for_peer(&dev.device_id, Some(reason), now) {
                    out.extend(list);
                }
            }
            out
        };
        for rec in cancelled {
            let root = rec.download_root.as_deref().map(PathBuf::from).or_else(|| root_default.clone());
            if let Some(r) = root {
                remove_staging_part(&r, &rec.transfer_id);
            }
        }
    }
}

fn utc_period_key(now_ms: i64) -> String {
    let secs = (now_ms.max(0)) / 1000;
    let days = secs / 86_400;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}")
}

fn asset_to_offer(item: &AssetWithLocalFile) -> RemoteFileOffer {
    let a = &item.asset;
    RemoteFileOffer {
        media_key: portable(&a.media_key),
        asset_id: portable(&a.asset_id),
        title: portable(&a.title),
        show_name: a.show_name.as_deref().map(portable),
        episode_name: a.episode_name.as_deref().map(portable),
        season_title: a.season_title.as_deref().map(portable),
        media_type: portable(&a.media_type),
        is_subtitle: a.is_subtitle,
        subtitle_parent_key: a.subtitle_parent_key.as_deref().map(portable),
        suggested_file_name: a.suggested_file_name.as_deref().map(portable),
        digest_sha256: a.digest_sha256.as_deref().map(portable),
        total_bytes: a.total_bytes.max(0) as u64,
        variant: a.variant.as_deref().map(portable),
        completed_at_ms: a.completed_at_ms,
        updated_at_ms: a.updated_at_ms,
    }
}

fn check_private_peer(peer: SocketAddr) -> Result<(), Response> {
    if is_private_lan_ip(peer.ip()) {
        Ok(())
    } else {
        Err(json_error(
            StatusCode::FORBIDDEN,
            "forbidden_network",
            "LAN sync accepts private local network peers only",
        ))
    }
}

fn resolve_offer_path(
    download_root: Option<&Path>,
    local_uri: &str,
) -> Result<PathBuf, (StatusCode, &'static str, String)> {
    let raw = PathBuf::from(local_uri);
    if !raw.is_absolute() {
        return Err((StatusCode::NOT_FOUND, "file_missing", "Local file path is invalid".into()));
    }
    if let Some(root) = download_root {
        validate_existing_file_under_root(root, &raw)
            .map_err(|_| (StatusCode::FORBIDDEN, "path_forbidden", "File path is outside the shared download folder".into()))
    } else if raw.is_file() {
        Ok(raw)
    } else {
        Err((StatusCode::NOT_FOUND, "file_missing", "Local file does not exist".into()))
    }
}

async fn ensure_digest_for_local_asset(
    state: &Arc<ServerState>,
    item: &mut AssetWithLocalFile,
    allow_chunk_cache: bool,
) -> Result<PathBuf, (StatusCode, &'static str, String)> {
    let local_uri = item
        .local_file
        .as_ref()
        .map(|l| l.local_uri.clone())
        .filter(|u| !u.is_empty())
        .ok_or_else(|| (StatusCode::NOT_FOUND, "file_missing", "Asset has no local file".into()))?;
    let root = state.current_download_root();
    let path = resolve_offer_path(root.as_deref(), &local_uri)?;
    let (disk_len, modified_ms) =
        file_modified_ms(&path).map_err(|_| (StatusCode::NOT_FOUND, "file_missing", "Local file is unavailable".into()))?;
    let (_, modified_nanos_before) =
        file_modified_nanos(&path).map_err(|_| (StatusCode::NOT_FOUND, "file_missing", "Local file is unavailable".into()))?;

    let cached_digest = item
        .asset
        .digest_sha256
        .as_deref()
        .filter(|d| is_valid_sha256_hex(d));
    let verified_at = item.local_file.as_ref().and_then(|l| l.verified_at_ms);
    let cache_fresh = cached_digest.is_some()
        && item.asset.total_bytes.max(0) as u64 == disk_len
        && verified_at.is_some_and(|v| v > modified_ms);

    if allow_chunk_cache && cache_fresh {
        return Ok(path);
    }

    let _permit = state
        .hash_semaphore
        .acquire()
        .await
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "internal", "Hash limiter unavailable".into()))?;
    let path_for_hash = path.clone();
    let (digest, hashed_len) = tokio::task::spawn_blocking(move || hash_file_streaming(&path_for_hash))
        .await
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "io_join", "Hashing task failed".into()))?
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "hash_error", "Failed to hash local file".into()))?;

    if file_modified_nanos(&path).ok() != Some((disk_len, modified_nanos_before)) || hashed_len != disk_len {
        return Err((StatusCode::CONFLICT, "file_changed", "File changed while hashing".into()));
    }
    let verified_now = state.now_ms().max(modified_ms.saturating_add(1));
    {
        let mut store = state
            .store
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "internal", "Store lock poisoned".into()))?;
        store
            .update_asset_local_digest(&item.asset.media_key, &digest, hashed_len as i64, verified_now)
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", "Failed to store file digest".into()))?;
    }
    item.asset.digest_sha256 = Some(digest);
    item.asset.total_bytes = hashed_len as i64;
    if let Some(ref mut lf) = item.local_file {
        lf.verified_at_ms = Some(verified_now);
    }
    Ok(path)
}

fn check_session_and_trust(
    state: &Arc<ServerState>,
    session_id: &str,
    seq: u64,
) -> Result<(String, [u8; 32], Vec<String>, Vec<String>), Response> {
    if seq == 0 {
        return Err(json_error(
            StatusCode::UNAUTHORIZED,
            "invalid_seq",
            "Sequence number must be >= 1",
        ));
    }
    let now = state.now_ms();
    state.prune_expired_sessions(now);
    let (peer_device_id, session_key, session_categories, last_seq) = {
        let guard = match state.sessions.lock() {
            Ok(g) => g,
            Err(_) => {
                return Err(json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal",
                    "Session lock poisoned",
                ));
            }
        };
        let Some(sess) = guard.get(session_id) else {
            return Err(json_error(
                StatusCode::UNAUTHORIZED,
                "invalid_session",
                "Unknown or revoked session",
            ));
        };
        (
            sess.peer_device_id.clone(),
            sess.session_key,
            sess.categories.clone(),
            sess.last_client_seq,
        )
    };
    if seq <= last_seq {
        return Err(json_error(
            StatusCode::UNAUTHORIZED,
            "replayed_seq",
            "Sequence number already used",
        ));
    }
    let device_opt = {
        let guard = match state.store.lock() {
            Ok(g) => g,
            Err(_) => {
                return Err(json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal",
                    "Store lock poisoned",
                ));
            }
        };
        match guard.get_device(&peer_device_id) {
            Ok(d) => d,
            Err(_) => return Err(json_error(StatusCode::INTERNAL_SERVER_ERROR, "store_error", "Store error")),
        }
    };
    let Some(device) = device_opt.filter(|d| d.pairing_state == "trusted") else {
        state.drop_sessions_for_device(&peer_device_id);
        return Err(json_error(
            StatusCode::UNAUTHORIZED,
            "revoked",
            "Device access revoked",
        ));
    };
    let has_key = matches!(state.vault.get_pair_key(&peer_device_id), Ok(Some(_)));
    if !has_key {
        state.drop_sessions_for_device(&peer_device_id);
        return Err(json_error(
            StatusCode::UNAUTHORIZED,
            "revoked",
            "Device access revoked",
        ));
    }
    let live_enabled = state.enabled_categories.read().map(|g| g.clone()).unwrap_or_default();
    let live_allowed: Vec<String> = session_categories
        .into_iter()
        .filter(|cat| live_enabled.contains(cat) && device.allowed_categories.contains(cat))
        .collect();
    Ok((peer_device_id, session_key, live_allowed, normalize_categories(&device.allowed_categories)))
}

fn commit_session_seq(
    state: &Arc<ServerState>,
    session_id: &str,
    seq: u64,
) -> Result<(), Response> {
    let now = state.now_ms();
    let mut guard = match state.sessions.lock() {
        Ok(g) => g,
        Err(_) => {
            return Err(json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal",
                "Session lock poisoned",
            ));
        }
    };
    let Some(sess) = guard.get_mut(session_id) else {
        return Err(json_error(
            StatusCode::UNAUTHORIZED,
            "invalid_session",
            "Session revoked",
        ));
    };
    if seq <= sess.last_client_seq {
        return Err(json_error(
            StatusCode::UNAUTHORIZED,
            "replayed_seq",
            "Sequence number already used",
        ));
    }
    sess.last_client_seq = seq;
    sess.last_used_ms = now;
    Ok(())
}

pub struct RunningLanSyncServer {
    state: Arc<ServerState>,
    router: Router,
    local_addr: SocketAddr,
    tls_fingerprint: String,
    endpoints_override: Option<Vec<String>>,
    discovery: Option<DiscoveryResponder>,
    shutdown_tx: Option<oneshot::Sender<()>>,
    join_handle: Option<JoinHandle<()>>,
}

fn system_now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn detect_lan_addresses() -> Vec<String> {
    let mut v4_found = Vec::new();
    let mut v6_found = Vec::new();
    if let Ok(ifaces) = NetworkInterface::show() {
        for iface in ifaces {
            for addr in iface.addr {
                match addr.ip() {
                    IpAddr::V4(v4) => {
                        let [a, b, _, _] = v4.octets();
                        let private = a == 10
                            || (a == 172 && (16..=31).contains(&b))
                            || (a == 192 && b == 168);
                        if private && !v4.is_loopback() && !v4.is_link_local() {
                            let s = v4.to_string();
                            if !v4_found.contains(&s) {
                                v4_found.push(s);
                            }
                        }
                    }
                    IpAddr::V6(v6) => {
                        let seg0 = v6.segments()[0];
                        if (seg0 & 0xfe00) == 0xfc00 && !v6.is_loopback() {
                            let s = format!("[{v6}]");
                            if !v6_found.contains(&s) {
                                v6_found.push(s);
                            }
                        }
                    }
                }
            }
        }
    }
    v4_found.extend(v6_found);
    if v4_found.is_empty() {
        v4_found.push("127.0.0.1".to_string());
    }
    v4_found
}

pub fn detect_lan_ipv4_addresses() -> Vec<String> {
    detect_lan_addresses()
        .into_iter()
        .filter(|addr| !addr.starts_with('['))
        .collect()
}

fn json_error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    (
        status,
        Json(ErrorResponse {
            code: code.to_string(),
            error: message.into(),
        }),
    )
        .into_response()
}

fn parse_body<T: DeserializeOwned>(bytes: &Bytes) -> Result<T, Response> {
    serde_json::from_slice(bytes)
        .map_err(|e| json_error(StatusCode::BAD_REQUEST, "invalid_json", e.to_string()))
}

fn map_pairing_error(err: PairingError) -> Response {
    match err {
        PairingError::RateLimited => {
            json_error(StatusCode::TOO_MANY_REQUESTS, "rate_limited", "Too many failed pairing attempts")
        }
        PairingError::Expired => json_error(StatusCode::GONE, "invite_expired", "Pairing invite expired"),
        PairingError::InvalidInvite => {
            json_error(StatusCode::UNAUTHORIZED, "invalid_invite", "Unknown pairing invite")
        }
        PairingError::InvalidProof => {
            json_error(StatusCode::UNAUTHORIZED, "invalid_proof", "Invalid pairing proof")
        }
        PairingError::AlreadyUsed => {
            json_error(StatusCode::CONFLICT, "invite_used", "Pairing invite was already used")
        }
        PairingError::NotFound => {
            json_error(StatusCode::NOT_FOUND, "not_found", "Pairing request not found")
        }
        PairingError::BadRequest(msg) => json_error(StatusCode::BAD_REQUEST, "bad_request", msg),
    }
}

async fn handle_health(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<Arc<ServerState>>,
) -> Response {
    if let Err(resp) = check_private_peer(peer) {
        return resp;
    }
    (
        StatusCode::OK,
        Json(HealthResponse {
            protocol_version: PROTOCOL_VERSION,
            device_id: state.desktop_device_id.clone(),
            display_name: state.desktop_name.clone(),
            server_time_ms: state.now_ms(),
        }),
    )
        .into_response()
}

async fn handle_pair_request(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<Arc<ServerState>>,
    body: Bytes,
) -> Response {
    if let Err(resp) = check_private_peer(peer) {
        return resp;
    }
    let req: PairRequestBody = match parse_body(&body) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let now = state.now_ms();
    let result = match state.pairing.lock() {
        Ok(mut mgr) => mgr.handle_pair_request(req, now),
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Pairing lock poisoned"),
    };
    match result {
        Ok(resp) => (StatusCode::OK, Json(resp)).into_response(),
        Err(err) => map_pairing_error(err),
    }
}

async fn handle_pair_status(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<Arc<ServerState>>,
    body: Bytes,
) -> Response {
    if let Err(resp) = check_private_peer(peer) {
        return resp;
    }
    let req: PairStatusRequest = match parse_body(&body) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let now = state.now_ms();
    let result = match state.pairing.lock() {
        Ok(mut mgr) => {
            mgr.handle_pair_status(req, &state.desktop_device_id, &state.desktop_name, now)
        }
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Pairing lock poisoned"),
    };
    match result {
        Ok(resp) => (StatusCode::OK, Json(resp)).into_response(),
        Err(err) => map_pairing_error(err),
    }
}

async fn handle_pair_confirm(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<Arc<ServerState>>,
    body: Bytes,
) -> Response {
    if let Err(resp) = check_private_peer(peer) {
        return resp;
    }
    let req: PairStatusRequest = match parse_body(&body) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let now = state.now_ms();
    let approved = match state.pairing.lock() {
        Ok(mut mgr) => match mgr.confirm_request(req, now) {
            Ok(a) => a,
            Err(err) => return map_pairing_error(err),
        },
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Pairing lock poisoned"),
    };
    // Only commit durable trust after both desktop and phone have confirmed.
    let prev_key = state.vault.get_pair_key(&approved.phone_device_id).ok().flatten();
    if let Err(err) = state.vault.set_pair_key(&approved.phone_device_id, &approved.pair_key) {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "vault_error", err);
    }
    let device_input = DeviceInput {
        device_id: approved.phone_device_id.clone(),
        display_name: approved.phone_name,
        public_identity: Some(approved.key_fingerprint.clone()),
        pairing_state: "trusted".to_string(),
        allowed_categories: approved.allowed_categories.clone(),
        last_contact_ms: Some(now),
        last_sync_ms: None,
        asset_share_mode: "selected".to_string(),
        created_at_ms: now,
    };
    let upsert_res = match state.store.lock() {
        Ok(mut store) => store.upsert_device(device_input),
        Err(_) => Err("Store lock poisoned".to_string()),
    };
    if let Err(err) = upsert_res {
        match prev_key {
            Some(old) => {
                let _ = state.vault.set_pair_key(&approved.phone_device_id, &old);
            }
            None => {
                let _ = state.vault.delete_pair_key(&approved.phone_device_id);
            }
        }
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "store_error", err);
    }
    (
        StatusCode::OK,
        Json(PairStatusResponse {
            status: "confirmed".to_string(),
            desktop_device_id: state.desktop_device_id.clone(),
            desktop_name: state.desktop_name.clone(),
            key_fingerprint: Some(approved.key_fingerprint),
            allowed_categories: approved.allowed_categories,
        }),
    )
        .into_response()
}

async fn handle_pair_cancel(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<Arc<ServerState>>,
    body: Bytes,
) -> Response {
    if let Err(resp) = check_private_peer(peer) {
        return resp;
    }
    let req: PairStatusRequest = match parse_body(&body) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let now = state.now_ms();
    let result = match state.pairing.lock() {
        Ok(mut mgr) => mgr.cancel_request(req, now),
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Pairing lock poisoned"),
    };
    match result {
        Ok(()) => (StatusCode::OK, Json(serde_json::json!({ "status": "cancelled" }))).into_response(),
        Err(err) => map_pairing_error(err),
    }
}

async fn handle_session_hello(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<Arc<ServerState>>,
    body: Bytes,
) -> Response {
    if let Err(resp) = check_private_peer(peer) {
        return resp;
    }
    let req: SessionHelloRequest = match parse_body(&body) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if req.protocol_version != PROTOCOL_VERSION {
        return json_error(
            StatusCode::UPGRADE_REQUIRED,
            "version_mismatch",
            format!("Expected protocol version {PROTOCOL_VERSION}"),
        );
    }
    if req.peer_device_id.trim().is_empty() || req.client_nonce.trim().is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "bad_request", "Missing peerDeviceId or clientNonce");
    }

    let device = {
        let guard = match state.store.lock() {
            Ok(g) => g,
            Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Store lock poisoned"),
        };
        match guard.get_device(&req.peer_device_id) {
            Ok(Some(d)) => d,
            Ok(None) => return json_error(StatusCode::UNAUTHORIZED, "untrusted_device", "Device is not paired"),
            Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "store_error", e),
        }
    };
    if device.pairing_state != "trusted" {
        return json_error(StatusCode::UNAUTHORIZED, "untrusted_device", "Device is not trusted");
    }

    let Some(pair_key) = (match state.vault.get_pair_key(&req.peer_device_id) {
        Ok(k) => k,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "vault_error", e),
    }) else {
        return json_error(StatusCode::UNAUTHORIZED, "missing_key", "Pairing key not found");
    };

    let hello_key = match derive_hello_key(
        &pair_key,
        &req.peer_device_id,
        &state.desktop_device_id,
        &req.client_nonce,
    ) {
        Ok(k) => k,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "crypto_error", e),
    };

    let c2s_aad = hello_c2s_aad(&req.peer_device_id, &req.client_nonce);
    let client_payload: ClientHelloPayload = match open_json(&hello_key, &c2s_aad, &req.envelope) {
        Ok(p) => p,
        Err(_) => return json_error(StatusCode::UNAUTHORIZED, "invalid_envelope", "Hello authentication failed"),
    };
    if client_payload.protocol_version != PROTOCOL_VERSION {
        return json_error(
            StatusCode::UPGRADE_REQUIRED,
            "version_mismatch",
            format!("Expected protocol version {PROTOCOL_VERSION}"),
        );
    }
    if client_payload.peer_device_id != req.peer_device_id {
        return json_error(StatusCode::UNAUTHORIZED, "device_mismatch", "Peer device mismatch");
    }

    let requested = normalize_categories(&client_payload.categories);
    let allowed = normalize_categories(&device.allowed_categories);
    let enabled = match state.enabled_categories.read() {
        Ok(enabled) => enabled,
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Category lock unavailable"),
    };
    let negotiated: Vec<String> = requested
        .into_iter()
        .filter(|cat| enabled.contains(cat) && allowed.contains(cat))
        .collect();
    if negotiated.is_empty() {
        return json_error(
            StatusCode::FORBIDDEN,
            "category_forbidden",
            "No allowed sync categories negotiated",
        );
    }

    let db_generation = {
        let guard = match state.store.lock() {
            Ok(g) => g,
            Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Store lock poisoned"),
        };
        match guard.get_meta() {
            Ok(meta) => meta.db_generation,
            Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "store_error", e),
        }
    };

    let (session_id, server_nonce) = match (random_hex(16), random_hex(16)) {
        (Ok(s), Ok(n)) => (s, n),
        _ => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "rng_error", "RNG failure"),
    };
    let session_key = match derive_session_key(
        &pair_key,
        &session_id,
        &req.peer_device_id,
        &state.desktop_device_id,
        &req.client_nonce,
        &server_nonce,
    ) {
        Ok(k) => k,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "crypto_error", e),
    };

    let server_payload = ServerHelloPayload {
        protocol_version: PROTOCOL_VERSION,
        session_id: session_id.clone(),
        server_nonce: server_nonce.clone(),
        db_generation,
        categories: negotiated.clone(),
        device_allowed_categories: allowed,
        max_body_bytes: Some(MAX_BODY_BYTES),
        max_batch_bytes: Some(MAX_BATCH_BYTES),
        capabilities: vec![
            "staged_snapshot_push".to_string(),
            "paged_inventory".to_string(),
            "close_session".to_string(),
        ],
    };
    let s2c_aad = hello_s2c_aad(&req.peer_device_id, &req.client_nonce, &server_nonce);
    let envelope = match seal_json(&hello_key, &s2c_aad, &server_payload) {
        Ok(env) => env,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "crypto_error", e),
    };

    let now = state.now_ms();
    state.prune_expired_sessions(now);
    let mut evicted_batches = Vec::new();
    match state.sessions.lock() {
        Ok(mut sessions) => {
            if sessions.len() >= MAX_ACTIVE_SESSIONS {
                if let Some(oldest_id) = sessions
                    .iter()
                    .min_by_key(|(_, s)| s.last_used_ms)
                    .map(|(k, _)| k.clone())
                {
                    if let Some(evicted) = sessions.remove(&oldest_id) {
                        evicted_batches.extend(evicted.staged_pushes.values().map(|p| p.batch_id.clone()));
                    }
                }
            }
            sessions.insert(
                session_id,
                ActiveSession {
                    peer_device_id: req.peer_device_id,
                    session_key,
                    categories: negotiated,
                    last_client_seq: 0,
                    last_used_ms: now,
                    staged_pushes: HashMap::new(),
                },
            );
        }
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Session lock poisoned"),
    }
    state.discard_batches(evicted_batches);

    (
        StatusCode::OK,
        Json(SessionHelloResponse {
            protocol_version: PROTOCOL_VERSION,
            server_nonce,
            envelope,
        }),
    )
        .into_response()
}

fn peer_shares_all_assets(store: &SyncStore, peer_device_id: &str) -> bool {
    store
        .get_device(peer_device_id)
        .ok()
        .flatten()
        .is_some_and(|d| d.asset_share_mode == "all")
}

fn filter_asset_changes_for_peer(
    store: &SyncStore,
    peer_device_id: &str,
    changes: Vec<vega_sync_store::SyncChange>,
) -> Vec<vega_sync_store::SyncChange> {
    if peer_shares_all_assets(store, peer_device_id) {
        return changes;
    }
    changes
        .into_iter()
        .filter(|change| {
            if change.entity_kind != "asset" || change.op_type != "upsert" {
                return true;
            }
            let parent_key = serde_json::from_str::<serde_json::Value>(&change.payload_json)
                .ok()
                .and_then(|v| v.get("subtitleParentKey").and_then(|s| s.as_str()).map(str::to_owned));
            store
                .is_asset_shared_with_peer(peer_device_id, &change.entity_key, parent_key.as_deref())
                .unwrap_or(false)
        })
        .collect()
}

fn dispatch_rpc(
    store: &mut SyncStore,
    peer_device_id: &str,
    rpc: RpcRequest,
    now_ms: i64,
) -> Result<RpcResponse, (StatusCode, &'static str, String)> {
    match rpc {
        RpcRequest::GetCategoryState { category } => {
            let meta = store
                .get_meta()
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", e))?;
            let page = store
                .read_snapshot_page(&category, Some("9:"), Some(1), None)
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", e))?;
            Ok(RpcResponse::CategoryState {
                category,
                db_generation: meta.db_generation,
                latest_seq: page.watermark_seq,
            })
        }
        RpcRequest::SnapshotPage {
            category,
            after_key,
            limit,
            max_bytes,
        } => {
            if category == "assets" && !peer_shares_all_assets(store, peer_device_id) {
                let target = limit.unwrap_or(50).clamp(1, 250) as usize;
                let mut cursor = after_key;
                let mut collected = Vec::new();
                let mut watermark_seq = 0;
                let mut db_generation = String::new();
                let mut has_more = false;
                let mut next_cursor = None;
                let mut first = true;
                while collected.len() < target {
                    let page = store
                        .read_snapshot_page(&category, cursor.as_deref(), limit, max_bytes)
                        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", e))?;
                    if first {
                        watermark_seq = page.watermark_seq;
                        db_generation = page.db_generation.clone();
                        first = false;
                    } else if page.watermark_seq != watermark_seq {
                        return Err((StatusCode::CONFLICT, "snapshot_changed", "Snapshot changed during transfer".into()));
                    }
                    let filtered = filter_asset_changes_for_peer(store, peer_device_id, page.items);
                    collected.extend(filtered);
                    has_more = page.has_more;
                    next_cursor = page.next_cursor.clone();
                    if !has_more || page.next_cursor.is_none() || page.next_cursor == cursor {
                        break;
                    }
                    cursor = page.next_cursor;
                }
                return Ok(RpcResponse::SnapshotPage {
                    page: vega_sync_store::SnapshotPage {
                        category,
                        db_generation,
                        watermark_seq,
                        items: collected,
                        has_more,
                        next_cursor,
                    },
                });
            }
            let page = store
                .read_snapshot_page(&category, after_key.as_deref(), limit, max_bytes)
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", e))?;
            Ok(RpcResponse::SnapshotPage { page })
        }
        RpcRequest::PullChanges {
            category,
            after_seq,
            limit,
            max_bytes,
        } => {
            if category == "assets" && !peer_shares_all_assets(store, peer_device_id) {
                let mut cursor = after_seq;
                loop {
                    let mut page = store
                        .read_changes_since_for_peer(peer_device_id, &category, cursor, limit, max_bytes)
                        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", e))?;
                    if page.baseline_required {
                        return Ok(RpcResponse::Changes { page });
                    }
                    page.changes = filter_asset_changes_for_peer(store, peer_device_id, page.changes);
                    if !page.changes.is_empty() || !page.has_more || page.next_cursor <= cursor {
                        return Ok(RpcResponse::Changes { page });
                    }
                    cursor = page.next_cursor;
                }
            }
            let page = store
                .read_changes_since_for_peer(peer_device_id, &category, after_seq, limit, max_bytes)
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", e))?;
            Ok(RpcResponse::Changes { page })
        }
        RpcRequest::PushChanges {
            category,
            changes,
            next_cursor,
            prev_cursor,
        } => {
            if let Some(expected_prev) = prev_cursor.filter(|v| *v > 0) {
                let current_recv = store
                    .get_peer_state(peer_device_id, &category)
                    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", e))?
                    .map(|p| p.receive_cursor)
                    .unwrap_or(0);
                if expected_prev > current_recv {
                    return Err((
                        StatusCode::CONFLICT,
                        "cursor_gap",
                        format!("Missing prior batch: expected cursor >= {expected_prev}, have {current_recv}"),
                    ));
                }
            }
            let result = store
                .apply_remote_changes(
                    peer_device_id,
                    &category,
                    &changes,
                    next_cursor,
                    now_ms,
                    MAX_CLOCK_DRIFT_MS,
                )
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", e))?;
            Ok(RpcResponse::PushResult { result })
        }
        RpcRequest::AckChanges {
            category,
            acked_seq,
        } => {
            store
                .update_peer_ack(peer_device_id, &category, acked_seq, now_ms)
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", e))?;
            let _ = store.compact_changes(&category);
            Ok(RpcResponse::Acked {
                category,
                acked_seq,
            })
        }
        _ => Err((StatusCode::BAD_REQUEST, "bad_request", "Handled asynchronously".into())),
    }
}

async fn dispatch_file_rpc(
    state: &Arc<ServerState>,
    peer_device_id: &str,
    rpc: RpcRequest,
    now_ms: i64,
) -> Result<RpcResponse, (StatusCode, &'static str, String)> {
    match rpc {
        RpcRequest::ListAvailableFiles => {
            let items = {
                let store = state.store.lock().map_err(|_| {
                    (StatusCode::INTERNAL_SERVER_ERROR, "internal", "Store lock poisoned".into())
                })?;
                store
                    .list_available_local_assets()
                    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", "Store error".into()))?
            };
            let files = filter_shared_file_offers(&state, peer_device_id, &items);
            Ok(RpcResponse::AvailableFiles {
                files,
                max_chunk_bytes: MAX_TRANSFER_CHUNK_BYTES as u32,
                recommended_chunk_bytes: DEFAULT_TRANSFER_CHUNK_BYTES as u32,
                has_more: false,
                next_cursor: None,
            })
        }
        RpcRequest::ListAvailableFilesPage { after_key, limit } => {
            let page_limit = limit.unwrap_or(50).clamp(1, 200) as usize;
            let mut cursor = after_key;
            let mut files: Vec<RemoteFileOffer> = Vec::new();
            let mut has_more = false;
            let scan_limit = (page_limit as u32).max(50).min(200);
            while files.len() <= page_limit {
                let page = {
                    let store = state.store.lock().map_err(|_| {
                        (StatusCode::INTERNAL_SERVER_ERROR, "internal", "Store lock poisoned".into())
                    })?;
                    store
                        .list_available_local_assets_page(cursor.as_deref(), scan_limit)
                        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", "Store error".into()))?
                };
                if page.items.is_empty() {
                    has_more = false;
                    break;
                }
                let last_key = page.items.last().map(|i| i.asset.media_key.clone());
                let shared_batch = filter_shared_file_offers(&state, peer_device_id, &page.items);
                files.extend(shared_batch);
                has_more = page.has_more;
                if !page.has_more || last_key.is_none() || last_key == cursor {
                    break;
                }
                cursor = last_key;
            }
            if files.len() > page_limit {
                has_more = true;
                files.truncate(page_limit);
            }
            let next_cursor = if has_more {
                files.last().map(|f| f.media_key.clone())
            } else {
                None
            };
            Ok(RpcResponse::AvailableFiles {
                files,
                max_chunk_bytes: MAX_TRANSFER_CHUNK_BYTES as u32,
                recommended_chunk_bytes: DEFAULT_TRANSFER_CHUNK_BYTES as u32,
                has_more,
                next_cursor,
            })
        }
        RpcRequest::PrepareDownload { media_key } => {
            let (mut target, mut subs) = {
                let store = state.store.lock().map_err(|_| {
                    (StatusCode::INTERNAL_SERVER_ERROR, "internal", "Store lock poisoned".into())
                })?;
                let asset = store
                    .get_offered_asset(&media_key)
                    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", "Store error".into()))?
                    .ok_or_else(|| (StatusCode::NOT_FOUND, "not_found", "Asset not found".into()))?;
                let shared = store
                    .is_asset_shared_with_peer(
                        peer_device_id,
                        &asset.asset.media_key,
                        asset.asset.subtitle_parent_key.as_deref(),
                    )
                    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", "Store error".into()))?;
                if !shared {
                    return Err((
                        StatusCode::FORBIDDEN,
                        "asset_not_shared",
                        "Asset is not shared with this device".into(),
                    ));
                }
                let related = if asset.asset.is_subtitle {
                    Vec::new()
                } else {
                    store
                        .list_subtitles_for_asset(&asset.asset.media_key)
                        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", "Store error".into()))?
                        .into_iter()
                        .filter(|s| {
                            s.local_file
                                .as_ref()
                                .is_some_and(|lf| lf.availability == "available" && !lf.local_uri.is_empty())
                        })
                        .collect()
                };
                (asset, related)
            };
            if let Some(ref lf) = target.local_file {
                if validate_extension(&lf.local_uri, target.asset.is_subtitle).is_err() {
                    return Err((StatusCode::FORBIDDEN, "asset_not_shared", "Disallowed file type".into()));
                }
            }
            let _ = ensure_digest_for_local_asset(state, &mut target, false).await?;
            let mut related_subtitles = Vec::new();
            let mut missing_subtitles = Vec::new();
            for sub in &mut subs {
                let valid_ext = sub
                    .local_file
                    .as_ref()
                    .is_some_and(|lf| validate_extension(&lf.local_uri, true).is_ok());
                if !valid_ext {
                    missing_subtitles.push(portable(&sub.asset.media_key));
                    continue;
                }
                if ensure_digest_for_local_asset(state, sub, false).await.is_ok() {
                    related_subtitles.push(asset_to_offer(sub));
                } else {
                    missing_subtitles.push(portable(&sub.asset.media_key));
                }
            }
            Ok(RpcResponse::DownloadPrepared {
                offer: asset_to_offer(&target),
                related_subtitles,
                missing_subtitles,
                max_chunk_bytes: MAX_TRANSFER_CHUNK_BYTES as u32,
                recommended_chunk_bytes: DEFAULT_TRANSFER_CHUNK_BYTES as u32,
            })
        }
        RpcRequest::InitUpload {
            asset,
            digest_sha256,
            total_bytes,
            suggested_file_name,
            transfer_id,
        } => {
            let root = state.current_download_root().ok_or_else(|| {
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    "download_root_unconfigured",
                    "Desktop download folder is not configured".into(),
                )
            })?;
            let digest = digest_sha256.trim().to_ascii_lowercase();
            if !is_valid_sha256_hex(&digest) {
                return Err((StatusCode::BAD_REQUEST, "invalid_digest", "Invalid SHA-256 digest".into()));
            }
            if total_bytes == 0 {
                return Err((StatusCode::BAD_REQUEST, "invalid_size", "File size must be > 0".into()));
            }
            let safe_name = validate_suggested_file_name(&suggested_file_name, asset.is_subtitle)
                .map_err(|e| (StatusCode::BAD_REQUEST, "invalid_filename", e))?;
            let show_or_title = asset
                .show_name
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(&asset.title);
            let desired_dest = build_safe_destination_path(
                &root,
                show_or_title,
                asset.season_title.as_deref(),
                &safe_name,
                asset.is_subtitle,
            )
            .map_err(|e| (StatusCode::BAD_REQUEST, "invalid_filename", e))?;

            let req_transfer_id = match transfer_id {
                Some(ref raw) if !raw.trim().is_empty() => {
                    validate_transfer_id(raw)
                        .map_err(|e| (StatusCode::BAD_REQUEST, "invalid_transfer_id", e))?
                        .to_string()
                }
                _ => format!(
                    "up_{}",
                    random_hex(12)
                        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "rng_error", e))?
                ),
            };

            let mut sanitized_asset: AssetInput = asset;
            sanitized_asset.digest_sha256 = Some(digest.clone());
            sanitized_asset.total_bytes = total_bytes as i64;
            sanitized_asset.suggested_file_name = Some(safe_name.clone());

            let dedup_candidate = {
                let store = state.store.lock().map_err(|_| {
                    (StatusCode::INTERNAL_SERVER_ERROR, "internal", "Store lock poisoned".into())
                })?;
                store
                    .find_local_file_by_digest(&digest)
                    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", e))?
            };
            if let Some(existing) = dedup_candidate {
                if let Some(ref lf) = existing.local_file {
                    if let Ok(existing_path) = resolve_offer_path(Some(&root), &lf.local_uri) {
                        let hash = tokio::task::spawn_blocking(move || hash_file_streaming(&existing_path)).await;
                        if matches!(hash, Ok(Ok((ref sha, len))) if len == total_bytes && sha == &digest) {
                            if existing.asset.media_key != sanitized_asset.media_key {
                                let name = lf.display_file_name.clone().unwrap_or(safe_name);
                                let key = sanitized_asset.media_key.clone();
                                let registered = {
                                    let mut store = state.store.lock().map_err(|_| (
                                        StatusCode::INTERNAL_SERVER_ERROR, "internal", "Store lock poisoned".into()
                                    ))?;
                                    store.register_verified_upload(sanitized_asset, LocalFileInput {
                                        media_key: key.clone(), local_uri: lf.local_uri.clone(),
                                        display_file_name: Some(name.clone()), availability: "available".into(),
                                        suppressed_auto_download: false, verified_at_ms: Some(now_ms), updated_at_ms: now_ms,
                                    }).map_err(|e| (StatusCode::BAD_REQUEST, "invalid_asset", e))?;
                                    store.get_asset_with_local_file(&key)
                                        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", e))?
                                };
                                if let (Some(cb), Some(item)) = (&state.on_file_received, registered) {
                                    cb(ReceivedFileEvent {
                                        media_key: key, asset: item.asset, file_path: lf.local_uri.clone(),
                                        display_file_name: name, total_bytes, digest_sha256: digest.clone(),
                                    });
                                }
                            }
                            return Ok(RpcResponse::UploadSession {
                                transfer_id: req_transfer_id,
                                status: "completed".into(),
                                already_present: true,
                                verified_ranges: vec![ByteRange {
                                    start_byte: 0,
                                    end_byte: total_bytes,
                                }],
                                verified_bytes: total_bytes,
                                max_chunk_bytes: MAX_TRANSFER_CHUNK_BYTES as u32,
                            });
                        }
                    }
                }
            }

            let existing_transfer = {
                let store = state.store.lock().map_err(|_| {
                    (StatusCode::INTERNAL_SERVER_ERROR, "internal", "Store lock poisoned".into())
                })?;
                if let Some(by_id) = store
                    .get_transfer(&req_transfer_id)
                    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", e))?
                {
                    if by_id.peer_device_id != peer_device_id {
                        return Err((StatusCode::FORBIDDEN, "transfer_forbidden", "Transfer belongs to another peer".into()));
                    }
                    Some(by_id)
                } else {
                    store
                        .find_active_transfer(peer_device_id, &sanitized_asset.media_key, "upload")
                        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", e))?
                }
            };

            let active_id = existing_transfer
                .as_ref()
                .filter(|t| t.state != "completed" && t.state != "cancelled")
                .map(|t| t.transfer_id.clone())
                .unwrap_or(req_transfer_id);

            let part_path = staging_part_path(&root, &active_id)
                .map_err(|e| (StatusCode::BAD_REQUEST, "invalid_transfer_id", e))?;
            let mut can_resume = existing_transfer.as_ref().is_some_and(|t| {
                t.state != "completed"
                    && t.state != "cancelled"
                    && t.digest_sha256.as_deref() == Some(digest.as_str())
                    && t.total_bytes.max(0) as u64 == total_bytes
                    && part_path.is_file()
            });

            let mut prechecked_ranges = Vec::new();
            let mut prechecked_verified = 0u64;
            if can_resume {
                let saved = {
                    let store = state.store.lock().map_err(|_| {
                        (StatusCode::INTERNAL_SERVER_ERROR, "internal", "Store lock poisoned".into())
                    })?;
                    store
                        .list_verified_ranges(&active_id)
                        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", "Store error".into()))?
                };
                let part_len = std::fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);
                let max_end = saved.iter().map(|r| r.end_byte.max(0) as u64).max().unwrap_or(0);
                if part_len > total_bytes || max_end > part_len {
                    can_resume = false;
                } else if let Some(last_range) = saved.iter().max_by_key(|r| r.end_byte) {
                    if let Some(ref expected_chunk_sha) = last_range.chunk_sha256 {
                        let start = last_range.start_byte.max(0) as u64;
                        let len = (last_range.end_byte - last_range.start_byte).max(0) as usize;
                        if len > 0 && len <= MAX_TRANSFER_CHUNK_BYTES {
                            let p = part_path.clone();
                            let read_res = tokio::task::spawn_blocking(move || read_file_chunk(&p, start, len)).await;
                            match read_res {
                                Ok(Ok(bytes)) => {
                                    let actual = hex::encode(sha256_bytes(&bytes));
                                    if !constant_time_hex_eq(&actual, expected_chunk_sha) {
                                        can_resume = false;
                                    }
                                }
                                _ => can_resume = false,
                            }
                        }
                    }
                }
                if can_resume {
                    prechecked_verified = saved
                        .iter()
                        .map(|r| r.end_byte.saturating_sub(r.start_byte).max(0) as u64)
                        .sum();
                    prechecked_ranges = saved
                        .into_iter()
                        .map(|r| ByteRange {
                            start_byte: r.start_byte as u64,
                            end_byte: r.end_byte as u64,
                        })
                        .collect();
                }
            }

            let remaining_bytes = if can_resume {
                total_bytes.saturating_sub(prechecked_verified)
            } else {
                total_bytes
            };
            let required = remaining_bytes.saturating_add(state.min_free_space_bytes);
            if let Some(avail) = (state.available_space_fn)(&root) {
                if avail < required {
                    return Err((
                        StatusCode::INSUFFICIENT_STORAGE,
                        "insufficient_storage",
                        format!("Need {required} bytes free, only {avail} available"),
                    ));
                }
            }
            if !can_resume {
                remove_staging_part(&root, &active_id);
            }

            let asset_media_key = sanitized_asset.media_key.clone();
            let pinned_root = root.to_string_lossy().into_owned();
            let (verified_ranges, verified_bytes) = {
                let mut store = state.store.lock().map_err(|_| {
                    (StatusCode::INTERNAL_SERVER_ERROR, "internal", "Store lock poisoned".into())
                })?;
                store
                    .stage_upload_asset(&active_id, &sanitized_asset)
                    .map_err(|_| (StatusCode::BAD_REQUEST, "invalid_asset", "Invalid upload asset metadata".into()))?;
                if !can_resume {
                    store
                        .clear_verified_ranges(&active_id, now_ms)
                        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", "Store error".into()))?;
                }
                let attempts = existing_transfer.as_ref().map(|t| t.attempts + 1).unwrap_or(1);
                store
                    .upsert_transfer(TransferInput {
                        transfer_id: active_id.clone(),
                        peer_device_id: peer_device_id.to_string(),
                        media_key: asset_media_key,
                        digest_sha256: Some(digest.clone()),
                        direction: "upload".into(),
                        destination_uri: Some(desired_dest.to_string_lossy().into_owned()),
                        temp_uri: Some(part_path.to_string_lossy().into_owned()),
                        total_bytes: total_bytes as i64,
                        verified_bytes: prechecked_verified as i64,
                        state: "transferring".into(),
                        pause_reason: None,
                        attempts,
                        initiation_mode: "manual".into(),
                        user_intent: "active".into(),
                        source_fingerprint: Some(format!("{digest}:{total_bytes}")),
                        receipt_json: None,
                        download_root: Some(pinned_root),
                        updated_at_ms: now_ms,
                    })
                    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", "Store error".into()))?;
                (prechecked_ranges, prechecked_verified)
            };

            Ok(RpcResponse::UploadSession {
                transfer_id: active_id,
                status: "transferring".into(),
                already_present: false,
                verified_ranges,
                verified_bytes,
                max_chunk_bytes: MAX_TRANSFER_CHUNK_BYTES as u32,
            })
        }
        RpcRequest::FinalizeUpload { transfer_id } => {
            let id = validate_transfer_id(&transfer_id)
                .map_err(|e| (StatusCode::BAD_REQUEST, "invalid_transfer_id", e))?;
            let default_root = state.current_download_root();
            let (transfer, ranges, asset_meta) = {
                let store = state.store.lock().map_err(|_| {
                    (StatusCode::INTERNAL_SERVER_ERROR, "internal", "Store lock poisoned".into())
                })?;
                let rec = store
                    .get_transfer(id)
                    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", "Store error".into()))?
                    .ok_or_else(|| (StatusCode::NOT_FOUND, "not_found", "Transfer not found".into()))?;
                if rec.peer_device_id != peer_device_id {
                    return Err((StatusCode::FORBIDDEN, "transfer_forbidden", "Transfer belongs to another peer".into()));
                }
                if rec.direction != "upload" {
                    return Err((StatusCode::BAD_REQUEST, "bad_direction", "Not an upload transfer".into()));
                }
                if rec.state == "cancelled" {
                    return Err((StatusCode::CONFLICT, "cancelled", "Transfer was cancelled".into()));
                }
                let r = store
                    .list_verified_ranges(id)
                    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", "Store error".into()))?;
                let asset = store
                    .pending_upload_asset(id)
                    .map_err(|_| (StatusCode::CONFLICT, "missing_upload_metadata", "Upload metadata missing".into()))?;
                if asset.media_key != rec.media_key || asset.digest_sha256 != rec.digest_sha256
                    || asset.total_bytes != rec.total_bytes {
                    return Err((StatusCode::CONFLICT, "upload_changed", "Restart upload".into()));
                }
                (rec, r, asset)
            };
            let root = transfer
                .download_root
                .as_deref()
                .map(PathBuf::from)
                .or(default_root)
                .ok_or_else(|| {
                    (
                        StatusCode::SERVICE_UNAVAILABLE,
                        "download_root_unconfigured",
                        "Desktop download folder is not configured".into(),
                    )
                })?;

            let expected_digest = transfer
                .digest_sha256
                .clone()
                .filter(|d| is_valid_sha256_hex(d))
                .ok_or_else(|| (StatusCode::BAD_REQUEST, "invalid_digest", "Missing transfer digest".into()))?;
            let total_bytes = transfer.total_bytes.max(0) as u64;
            let byte_ranges: Vec<ByteRange> = ranges
                .into_iter()
                .map(|r| ByteRange {
                    start_byte: r.start_byte.max(0) as u64,
                    end_byte: r.end_byte.max(0) as u64,
                })
                .collect();
            if !is_fully_covered(total_bytes, &byte_ranges) {
                return Err((
                    StatusCode::CONFLICT,
                    "incomplete_transfer",
                    "Upload does not yet cover all byte ranges".into(),
                ));
            }
            let part_path = staging_part_path(&root, id)
                .map_err(|e| (StatusCode::BAD_REQUEST, "invalid_transfer_id", e))?;
            let safe_name = asset_meta
                .suggested_file_name
                .as_deref()
                .unwrap_or(if asset_meta.is_subtitle { "subtitle.srt" } else { "video.mp4" });
            let show_or_title = asset_meta
                .show_name
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(&asset_meta.title);
            let desired_dest = build_safe_destination_path(
                &root,
                show_or_title,
                asset_meta.season_title.as_deref(),
                safe_name,
                asset_meta.is_subtitle,
            )
            .map_err(|e| (StatusCode::BAD_REQUEST, "invalid_filename", e))?;

            let part_for_hash = part_path.clone();
            let (actual_digest, actual_len) = {
                let _permit = state
                    .hash_semaphore
                    .acquire()
                    .await
                    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "internal", "Hash limiter unavailable".into()))?;
                tokio::task::spawn_blocking(move || hash_file_streaming(&part_for_hash))
                    .await
                    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "io_join", "Hashing task failed".into()))?
                    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "hash_error", "Failed to hash staged upload".into()))?
            };

            if actual_len != total_bytes || !constant_time_hex_eq(&actual_digest, &expected_digest) {
                remove_staging_part(&root, id);
                if let Ok(mut store) = state.store.lock() {
                    let _ = store.clear_verified_ranges(id, now_ms);
                    let _ = store.upsert_transfer(TransferInput {
                        transfer_id: transfer.transfer_id,
                        peer_device_id: transfer.peer_device_id,
                        media_key: transfer.media_key,
                        digest_sha256: transfer.digest_sha256,
                        direction: transfer.direction,
                        destination_uri: transfer.destination_uri,
                        temp_uri: transfer.temp_uri,
                        total_bytes: transfer.total_bytes,
                        verified_bytes: 0,
                        state: "failed".into(),
                        pause_reason: Some("checksum_mismatch".into()),
                        attempts: transfer.attempts,
                        initiation_mode: transfer.initiation_mode,
                        user_intent: transfer.user_intent,
                        source_fingerprint: transfer.source_fingerprint,
                        receipt_json: None,
                        download_root: transfer.download_root,
                        updated_at_ms: now_ms,
                    });
                }
                return Err((
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "checksum_mismatch",
                    "Final file digest or length mismatch".into(),
                ));
            }

            // Re-check trust, category permission, and cancellation after hashing and before promotion.
            {
                let live_enabled = state.enabled_categories.read().map(|g| g.clone()).unwrap_or_default();
                let store = state.store.lock().map_err(|_| {
                    (StatusCode::INTERNAL_SERVER_ERROR, "internal", "Store lock poisoned".into())
                })?;
                let dev_ok = matches!(
                    store.get_device(peer_device_id),
                    Ok(Some(d)) if d.pairing_state == "trusted" && d.allowed_categories.iter().any(|c| c == "assets")
                );
                if !dev_ok || !live_enabled.iter().any(|c| c == "assets") {
                    drop(store);
                    remove_staging_part(&root, id);
                    return Err((StatusCode::UNAUTHORIZED, "revoked", "Device or category access revoked".into()));
                }
                let active_now = matches!(
                    store.get_transfer(id),
                    Ok(Some(r)) if r.state != "cancelled"
                );
                if !active_now {
                    drop(store);
                    remove_staging_part(&root, id);
                    return Err((StatusCode::CONFLICT, "cancelled", "Transfer was cancelled".into()));
                }
            }

            let part_for_move = part_path.clone();
            let dest_for_move = desired_dest.clone();
            let expected_for_move = expected_digest.clone();
            let pre_receipt = serde_json::json!({
                "transferId": id,
                "mediaKey": transfer.media_key,
                "digestSha256": expected_digest,
                "totalBytes": total_bytes,
                "targetPath": desired_dest.to_string_lossy(),
            })
            .to_string();
            {
                let mut store = state.store.lock().map_err(|_| {
                    (StatusCode::INTERNAL_SERVER_ERROR, "internal", "Store lock poisoned".into())
                })?;
                let _ = store.upsert_transfer(TransferInput {
                    transfer_id: id.to_string(),
                    peer_device_id: transfer.peer_device_id.clone(),
                    media_key: transfer.media_key.clone(),
                    digest_sha256: Some(expected_digest.clone()),
                    direction: "upload".into(),
                    destination_uri: Some(desired_dest.to_string_lossy().into_owned()),
                    temp_uri: Some(part_path.to_string_lossy().into_owned()),
                    total_bytes: total_bytes as i64,
                    verified_bytes: total_bytes as i64,
                    state: "finalizing".into(),
                    pause_reason: None,
                    attempts: transfer.attempts,
                    initiation_mode: transfer.initiation_mode.clone(),
                    user_intent: transfer.user_intent.clone(),
                    source_fingerprint: transfer.source_fingerprint.clone(),
                    receipt_json: Some(pre_receipt),
                    download_root: transfer.download_root.clone(),
                    updated_at_ms: now_ms,
                });
            }

            let final_path = tokio::task::spawn_blocking(move || {
                promote_part_to_destination_verified(&part_for_move, &dest_for_move, Some(&expected_for_move))
            })
            .await
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "io_join", "Finalize task failed".into()))?
            .map_err(|e| {
                if e.starts_with("storage_full:") {
                    (StatusCode::INSUFFICIENT_STORAGE, "insufficient_storage", "Insufficient storage to save file".into())
                } else if e.starts_with("checksum_mismatch:") {
                    (StatusCode::UNPROCESSABLE_ENTITY, "checksum_mismatch", "Copied file failed verification".into())
                } else {
                    (StatusCode::INTERNAL_SERVER_ERROR, "finalize_error", "Failed to save transferred file".into())
                }
            })?;

            let display_file_name = final_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(safe_name)
                .to_string();
            let final_uri = final_path.to_string_lossy().into_owned();

            let (finalized_asset, receipt_json) = {
                let mut store = state.store.lock().map_err(|_| {
                    (StatusCode::INTERNAL_SERVER_ERROR, "internal", "Store lock poisoned".into())
                })?;
                let mut final_asset_input = asset_meta.clone();
                final_asset_input.digest_sha256 = Some(expected_digest.clone());
                final_asset_input.total_bytes = total_bytes as i64;
                let placeholder_receipt = serde_json::json!({
                    "mediaKey": transfer.media_key,
                    "filePath": final_uri,
                    "displayFileName": display_file_name,
                    "totalBytes": total_bytes,
                    "digestSha256": expected_digest,
                })
                .to_string();
                store
                    .register_verified_upload_and_complete_transfer(
                        id,
                        final_asset_input,
                        LocalFileInput {
                            media_key: transfer.media_key.clone(),
                            local_uri: final_uri.clone(),
                            display_file_name: Some(display_file_name.clone()),
                            availability: "available".into(),
                            suppressed_auto_download: false,
                            verified_at_ms: Some(now_ms),
                            updated_at_ms: now_ms,
                        },
                        &placeholder_receipt,
                        now_ms,
                    )
                    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", "Failed to register finalized upload".into()))?;
                let _ = store.update_asset_local_digest(
                    &transfer.media_key,
                    &expected_digest,
                    total_bytes as i64,
                    now_ms,
                );
                let rec = store
                    .get_asset_with_local_file(&transfer.media_key)
                    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", "Store error".into()))?
                    .map(|item| item.asset)
                    .ok_or_else(|| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", "Missing registered asset".into()))?;
                (rec, placeholder_receipt)
            };
            let _ = receipt_json;

            if let Some(ref cb) = state.on_file_received {
                cb(ReceivedFileEvent {
                    media_key: transfer.media_key.clone(),
                    asset: finalized_asset,
                    file_path: final_uri,
                    display_file_name: display_file_name.clone(),
                    total_bytes,
                    digest_sha256: expected_digest.clone(),
                });
            }

            Ok(RpcResponse::UploadFinalized {
                transfer_id: id.to_string(),
                media_key: portable(&transfer.media_key),
                digest_sha256: expected_digest,
                total_bytes,
                display_file_name: portable(&display_file_name),
            })
        }
        RpcRequest::CancelUpload { transfer_id } => {
            let id = validate_transfer_id(&transfer_id)
                .map_err(|e| (StatusCode::BAD_REQUEST, "invalid_transfer_id", e))?;
            let default_root = state.current_download_root();
            {
                let mut store = state.store.lock().map_err(|_| {
                    (StatusCode::INTERNAL_SERVER_ERROR, "internal", "Store lock poisoned".into())
                })?;
                if let Some(rec) = store
                    .get_transfer(id)
                    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", "Store error".into()))?
                {
                    if rec.peer_device_id != peer_device_id {
                        return Err((StatusCode::FORBIDDEN, "transfer_forbidden", "Transfer belongs to another peer".into()));
                    }
                    if rec.state != "completed" {
                        let _ = store.clear_verified_ranges(id, now_ms);
                        let _ = store.upsert_transfer(TransferInput {
                            transfer_id: rec.transfer_id,
                            peer_device_id: rec.peer_device_id,
                            media_key: rec.media_key,
                            digest_sha256: rec.digest_sha256,
                            direction: rec.direction,
                            destination_uri: rec.destination_uri,
                            temp_uri: None,
                            total_bytes: rec.total_bytes,
                            verified_bytes: 0,
                            state: "cancelled".into(),
                            pause_reason: Some("user_cancelled".into()),
                            attempts: rec.attempts,
                            initiation_mode: rec.initiation_mode,
                            user_intent: "user_cancelled".into(),
                            source_fingerprint: rec.source_fingerprint,
                            receipt_json: rec.receipt_json,
                            download_root: rec.download_root.clone(),
                            updated_at_ms: now_ms,
                        });
                        if let Some(r) = rec.download_root.as_deref().map(PathBuf::from).or(default_root) {
                            remove_staging_part(&r, id);
                        }
                    }
                }
            }
            Ok(RpcResponse::UploadCancelled {
                transfer_id: id.to_string(),
            })
        }
        _ => Err((StatusCode::BAD_REQUEST, "bad_request", "Unexpected file RPC variant".into())),
    }
}

fn filter_shared_file_offers(
    state: &Arc<ServerState>,
    peer_device_id: &str,
    items: &[AssetWithLocalFile],
) -> Vec<RemoteFileOffer> {
    let root = state.current_download_root();
    let Ok(store) = state.store.lock() else { return Vec::new(); };
    let mut out = Vec::new();
    for item in items {
        let Some(ref lf) = item.local_file else { continue; };
        if lf.availability != "available" || lf.local_uri.is_empty() {
            continue;
        }
        if validate_extension(&lf.local_uri, item.asset.is_subtitle).is_err() {
            continue;
        }
        if resolve_offer_path(root.as_deref(), &lf.local_uri).is_err() {
            continue;
        }
        let shared = store
            .is_asset_shared_with_peer(
                peer_device_id,
                &item.asset.media_key,
                item.asset.subtitle_parent_key.as_deref(),
            )
            .unwrap_or(false);
        if shared {
            out.push(asset_to_offer(item));
        }
    }
    out
}

async fn handle_rpc(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<Arc<ServerState>>,
    body: Bytes,
) -> Response {
    if let Err(resp) = check_private_peer(peer) {
        return resp;
    }
    let req: RpcEnvelopeRequest = match parse_body(&body) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (peer_device_id, session_key, session_categories, _device_allowed) =
        match check_session_and_trust(&state, &req.session_id, req.seq) {
            Ok(v) => v,
            Err(resp) => return resp,
        };

    let c2s_aad = rpc_c2s_aad(&req.session_id, req.seq);
    let rpc_req: RpcRequest = match open_json(&session_key, &c2s_aad, &req.envelope) {
        Ok(r) => r,
        Err(_) => {
            return json_error(
                StatusCode::UNAUTHORIZED,
                "invalid_envelope",
                "RPC authentication failed",
            );
        }
    };
    if let Err(resp) = commit_session_seq(&state, &req.session_id, req.seq) {
        return resp;
    }

    if matches!(rpc_req, RpcRequest::CloseSession) {
        state.drop_session_by_id(&req.session_id);
        let s2c_aad = rpc_s2c_aad(&req.session_id, req.seq);
        let envelope = match seal_json(&session_key, &s2c_aad, &RpcResponse::SessionClosed) {
            Ok(env) => env,
            Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "crypto_error", e),
        };
        return (
            StatusCode::OK,
            Json(RpcEnvelopeResponse {
                session_id: req.session_id,
                seq: req.seq,
                envelope,
            }),
        )
            .into_response();
    }

    let category = rpc_req.category().to_string();
    if !is_valid_category(&category) || !session_categories.iter().any(|c| c == &category) {
        return json_error(
            StatusCode::FORBIDDEN,
            "category_forbidden",
            format!("Category '{category}' is not permitted for this session"),
        );
    }

    let is_file_rpc = matches!(
        rpc_req,
        RpcRequest::ListAvailableFiles
            | RpcRequest::ListAvailableFilesPage { .. }
            | RpcRequest::PrepareDownload { .. }
            | RpcRequest::InitUpload { .. }
            | RpcRequest::FinalizeUpload { .. }
            | RpcRequest::CancelUpload { .. }
    );
    let is_staged_push = matches!(
        rpc_req,
        RpcRequest::BeginSnapshotPush { .. }
            | RpcRequest::PushSnapshotPage { .. }
            | RpcRequest::CommitSnapshotPush { .. }
    );
    let now = state.now_ms();
    let rpc_res = if is_file_rpc {
        let out = dispatch_file_rpc(&state, &peer_device_id, rpc_req, now).await;
        if out.is_ok() {
            if let Ok(mut store) = state.store.lock() {
                let _ = store.touch_device_contact(&peer_device_id, now);
            }
        }
        out
    } else if is_staged_push {
        match rpc_req {
            RpcRequest::BeginSnapshotPush { category: push_cat, generation } => {
                let batch_id = match random_hex(12) {
                    Ok(id) => format!("snap_{id}"),
                    Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "rng_error", e),
                };
                let old_batch = state.sessions.lock().ok().and_then(|mut sessions| {
                    let sess = sessions.get_mut(&req.session_id)?;
                    sess.staged_pushes
                        .insert(
                            (push_cat, generation.clone()),
                            StagedSnapshotPush { batch_id, next_page_index: 0 },
                        )
                        .map(|old| old.batch_id)
                });
                if let Some(old) = old_batch {
                    state.discard_batches(vec![old]);
                }
                Ok(RpcResponse::SnapshotPushStarted { generation })
            }
            RpcRequest::PushSnapshotPage { category: push_cat, generation, changes } => {
                let slot = state.sessions.lock().ok().and_then(|mut sessions| {
                    let sess = sessions.get_mut(&req.session_id)?;
                    let entry = sess.staged_pushes.get_mut(&(push_cat.clone(), generation.clone()))?;
                    let page_idx = entry.next_page_index;
                    entry.next_page_index += 1;
                    Some((entry.batch_id.clone(), page_idx))
                });
                let Some((batch_id, page_idx)) = slot else {
                    return json_error(StatusCode::CONFLICT, "snapshot_not_started", "Begin snapshot push first");
                };
                let staged = changes.len();
                let mut store = match state.store.lock() {
                    Ok(g) => g,
                    Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Store lock poisoned"),
                };
                store
                    .stage_snapshot_page(&batch_id, &peer_device_id, &push_cat, &generation, page_idx, &changes, now)
                    .map(|_| RpcResponse::SnapshotPageStaged { staged })
                    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", "Failed to stage snapshot page".into()))
            }
            RpcRequest::CommitSnapshotPush { category: push_cat, generation, watermark_seq: _ } => {
                let slot = state.sessions.lock().ok().and_then(|mut sessions| {
                    let sess = sessions.get_mut(&req.session_id)?;
                    sess.staged_pushes
                        .remove(&(push_cat.clone(), generation.clone()))
                        .map(|entry| (entry.batch_id, entry.next_page_index as usize))
                });
                let Some((batch_id, expected_pages)) = slot else {
                    return json_error(StatusCode::CONFLICT, "snapshot_not_started", "Begin snapshot push first");
                };
                let mut store = match state.store.lock() {
                    Ok(g) => g,
                    Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Store lock poisoned"),
                };
                let out = store
                    .commit_staged_snapshot(
                        &batch_id,
                        &peer_device_id,
                        &push_cat,
                        &generation,
                        expected_pages,
                        now,
                        MAX_CLOCK_DRIFT_MS,
                    )
                    .map(|result| RpcResponse::SnapshotPushCommitted { result })
                    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "store_error", "Failed to commit staged snapshot".into()));
                if out.is_ok() {
                    let _ = store.touch_device_contact(&peer_device_id, now);
                }
                out
            }
            _ => unreachable!(),
        }
    } else {
        let mut store = match state.store.lock() {
            Ok(g) => g,
            Err(_) => {
                return json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal",
                    "Store lock poisoned",
                );
            }
        };
        let out = dispatch_rpc(&mut store, &peer_device_id, rpc_req, now);
        if out.is_ok() {
            let _ = store.touch_device_contact(&peer_device_id, now);
        }
        out
    };

    let response_payload = match rpc_res {
        Ok(p) => p,
        Err((status, code, msg)) => return json_error(status, code, msg),
    };

    match response_payload {
        RpcResponse::PushResult { ref result } | RpcResponse::SnapshotPushCommitted { ref result } => {
            if result.applied > 0 {
                if let Some(ref callback) = state.on_remote_push {
                    callback(&category);
                }
            }
        }
        _ => {}
    }

    let s2c_aad = rpc_s2c_aad(&req.session_id, req.seq);
    let envelope = match seal_json(&session_key, &s2c_aad, &response_payload) {
        Ok(env) => env,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "crypto_error", e),
    };

    (
        StatusCode::OK,
        Json(RpcEnvelopeResponse {
            session_id: req.session_id,
            seq: req.seq,
            envelope,
        }),
    )
        .into_response()
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Result<&'a str, Response> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| json_error(StatusCode::BAD_REQUEST, "missing_header", format!("Missing header {name}")))
}

async fn handle_download_chunk(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<Arc<ServerState>>,
    body: Bytes,
) -> Response {
    if let Err(resp) = check_private_peer(peer) {
        return resp;
    }
    let req: RpcEnvelopeRequest = match parse_body(&body) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (peer_device_id, session_key, session_categories, _device_allowed) =
        match check_session_and_trust(&state, &req.session_id, req.seq) {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let c2s_aad = rpc_c2s_aad(&req.session_id, req.seq);
    let chunk_req: DownloadChunkRequest = match open_json(&session_key, &c2s_aad, &req.envelope) {
        Ok(r) => r,
        Err(_) => {
            return json_error(
                StatusCode::UNAUTHORIZED,
                "invalid_envelope",
                "Download chunk authentication failed",
            );
        }
    };
    if let Err(resp) = commit_session_seq(&state, &req.session_id, req.seq) {
        return resp;
    }
    if !session_categories.iter().any(|c| c == "assets") {
        return json_error(
            StatusCode::FORBIDDEN,
            "category_forbidden",
            "Category 'assets' is not permitted for this session",
        );
    }
    let length = chunk_req.length as usize;
    if length == 0 || length > MAX_TRANSFER_CHUNK_BYTES {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_chunk_length",
            format!("Chunk length must be between 1 and {MAX_TRANSFER_CHUNK_BYTES}"),
        );
    }
    if !is_valid_sha256_hex(&chunk_req.expected_digest_sha256) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_digest", "Invalid expected digest");
    }

    let mut item = {
        let store = match state.store.lock() {
            Ok(g) => g,
            Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Store lock poisoned"),
        };
        let found = match store.get_offered_asset(&chunk_req.media_key) {
            Ok(Some(found)) => found,
            Ok(None) => return json_error(StatusCode::NOT_FOUND, "not_found", "Asset not found"),
            Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "store_error", "Store error"),
        };
        let shared = store
            .is_asset_shared_with_peer(
                &peer_device_id,
                &found.asset.media_key,
                found.asset.subtitle_parent_key.as_deref(),
            )
            .unwrap_or(false);
        if !shared {
            return json_error(
                StatusCode::FORBIDDEN,
                "asset_not_shared",
                "Asset is not shared with this device",
            );
        }
        found
    };

    let path = match ensure_digest_for_local_asset(&state, &mut item, true).await {
        Ok(p) => p,
        Err((status, code, msg)) => return json_error(status, code, msg),
    };
    let current_digest = item.asset.digest_sha256.clone().unwrap_or_default();
    if !constant_time_hex_eq(&current_digest, &chunk_req.expected_digest_sha256) {
        return json_error(
            StatusCode::CONFLICT,
            "source_changed",
            "Source file digest changed since transfer started",
        );
    }
    let is_subtitle = item.asset.is_subtitle;
    let offset = chunk_req.offset;
    let plaintext = match tokio::task::spawn_blocking(move || read_file_chunk(&path, offset, length)).await {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(e)) => return json_error(StatusCode::RANGE_NOT_SATISFIABLE, "range_error", e),
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "io_join", e.to_string()),
    };

    let chunk_sha = hex::encode(sha256_bytes(&plaintext));
    let aad = file_s2c_aad(
        &req.session_id,
        req.seq,
        &chunk_req.media_key,
        offset,
        plaintext.len(),
        &chunk_sha,
    );
    let frame = match seal_binary_frame(&session_key, &aad, &plaintext) {
        Ok(f) => f,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "crypto_error", e),
    };

    let now = state.now_ms();
    if let Ok(mut store) = state.store.lock() {
        let _ = store.add_network_usage(NetworkUsageInput {
            period_key: utc_period_key(now),
            interface_kind: "lan".into(),
            category: if is_subtitle { "subtitle".into() } else { "video".into() },
            direction: "send".into(),
            bytes: plaintext.len() as i64,
            updated_at_ms: now,
        });
        let _ = store.touch_device_contact(&peer_device_id, now);
    }

    let mut resp_headers = HeaderMap::new();
    if let Ok(v) = HeaderValue::from_str("application/octet-stream") {
        resp_headers.insert("content-type", v);
    }
    if let Ok(v) = HeaderValue::from_str(&req.session_id) {
        resp_headers.insert("x-vega-session-id", v);
    }
    if let Ok(v) = HeaderValue::from_str(&req.seq.to_string()) {
        resp_headers.insert("x-vega-seq", v);
    }
    if let Ok(v) = HeaderValue::from_str(&encode_uri_component(&chunk_req.media_key)) {
        resp_headers.insert("x-vega-media-key", v);
    }
    if let Ok(v) = HeaderValue::from_str(&offset.to_string()) {
        resp_headers.insert("x-vega-offset", v);
    }
    if let Ok(v) = HeaderValue::from_str(&plaintext.len().to_string()) {
        resp_headers.insert("x-vega-length", v);
    }
    if let Ok(v) = HeaderValue::from_str(&chunk_sha) {
        resp_headers.insert("x-vega-chunk-sha256", v);
    }
    (StatusCode::OK, resp_headers, frame).into_response()
}

async fn handle_upload_chunk(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = check_private_peer(peer) {
        return resp;
    }
    let session_id = match header_str(&headers, "x-vega-session-id") {
        Ok(v) => v.to_string(),
        Err(resp) => return resp,
    };
    let seq_raw = match header_str(&headers, "x-vega-seq") {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let seq: u64 = match seq_raw.parse() {
        Ok(v) => v,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_seq", "Invalid x-vega-seq"),
    };
    let transfer_id_raw = match header_str(&headers, "x-vega-transfer-id") {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let transfer_id = match validate_transfer_id(transfer_id_raw) {
        Ok(v) => v.to_string(),
        Err(e) => return json_error(StatusCode::BAD_REQUEST, "invalid_transfer_id", e),
    };
    let offset: u64 = match header_str(&headers, "x-vega-offset").and_then(|s| {
        s.parse()
            .map_err(|_| json_error(StatusCode::BAD_REQUEST, "invalid_offset", "Invalid x-vega-offset"))
    }) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let length: usize = match header_str(&headers, "x-vega-length").and_then(|s| {
        s.parse()
            .map_err(|_| json_error(StatusCode::BAD_REQUEST, "invalid_length", "Invalid x-vega-length"))
    }) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if length == 0 || length > MAX_TRANSFER_CHUNK_BYTES {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_chunk_length",
            format!("Chunk length must be between 1 and {MAX_TRANSFER_CHUNK_BYTES}"),
        );
    }
    let chunk_sha = match header_str(&headers, "x-vega-chunk-sha256") {
        Ok(v) => v.to_ascii_lowercase(),
        Err(resp) => return resp,
    };
    if !is_valid_sha256_hex(&chunk_sha) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_digest", "Invalid chunk SHA-256 header");
    }

    let (peer_device_id, session_key, session_categories, _device_allowed) =
        match check_session_and_trust(&state, &session_id, seq) {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    if !session_categories.iter().any(|c| c == "assets") {
        return json_error(
            StatusCode::FORBIDDEN,
            "category_forbidden",
            "Category 'assets' is not permitted for this session",
        );
    }

    let aad = file_c2s_aad(&session_id, seq, &transfer_id, offset, length, &chunk_sha);
    let plaintext = match open_binary_frame(&session_key, &aad, &body) {
        Ok(bytes) => bytes,
        Err(_) => {
            return json_error(
                StatusCode::UNAUTHORIZED,
                "invalid_frame",
                "Upload chunk authentication failed",
            );
        }
    };
    if let Err(resp) = commit_session_seq(&state, &session_id, seq) {
        return resp;
    }

    let actual_sha = hex::encode(sha256_bytes(&plaintext));
    if plaintext.len() != length || !constant_time_hex_eq(&actual_sha, &chunk_sha) {
        return json_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "checksum_mismatch",
            "Uploaded chunk length or SHA-256 mismatch",
        );
    }

    let default_root = state.current_download_root();
    let (is_subtitle, root) = {
        let store = match state.store.lock() {
            Ok(g) => g,
            Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Store lock poisoned"),
        };
        let rec = match store.get_transfer(&transfer_id) {
            Ok(Some(r)) => r,
            Ok(None) => return json_error(StatusCode::NOT_FOUND, "not_found", "Upload transfer not found"),
            Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "store_error", "Store error"),
        };
        if rec.peer_device_id != peer_device_id {
            return json_error(StatusCode::FORBIDDEN, "transfer_forbidden", "Transfer belongs to another peer");
        }
        if rec.direction != "upload" {
            return json_error(StatusCode::BAD_REQUEST, "bad_direction", "Not an upload transfer");
        }
        if rec.state == "completed" || rec.state == "cancelled" {
            return json_error(StatusCode::CONFLICT, "transfer_inactive", "Transfer is not active");
        }
        match offset.checked_add(length as u64) {
            Some(e) if e <= rec.total_bytes.max(0) as u64 => {}
            _ => return json_error(StatusCode::BAD_REQUEST, "range_overflow", "Chunk exceeds declared file size"),
        }
        let is_sub = store
            .pending_upload_asset(&transfer_id)
            .map(|a| a.is_subtitle)
            .unwrap_or(false);
        let pinned = rec.download_root.as_deref().map(PathBuf::from).or(default_root);
        let Some(resolved_root) = pinned else {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "download_root_unconfigured",
                "Desktop download folder is not configured",
            );
        };
        (is_sub, resolved_root)
    };

    let part_path = match staging_part_path(&root, &transfer_id) {
        Ok(p) => p,
        Err(e) => return json_error(StatusCode::BAD_REQUEST, "invalid_transfer_id", e),
    };
    let part_for_write = part_path.clone();
    if let Err(err) = tokio::task::spawn_blocking(move || write_staging_chunk(&part_for_write, offset, &plaintext))
        .await
        .map_err(|e| e.to_string())
        .and_then(|r| r)
    {
        if err.starts_with("storage_full:") {
            return json_error(StatusCode::INSUFFICIENT_STORAGE, "insufficient_storage", "Insufficient storage to write chunk");
        }
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "write_error", "Failed to write staging chunk");
    }

    let now = state.now_ms();
    let verified_bytes = {
        let mut store = match state.store.lock() {
            Ok(g) => g,
            Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Store lock poisoned"),
        };
        let still_trusted = matches!(
            store.get_device(&peer_device_id),
            Ok(Some(d)) if d.pairing_state == "trusted"
        );
        let active_now = matches!(
            store.get_transfer(&transfer_id),
            Ok(Some(r)) if r.state != "cancelled" && r.state != "completed"
        );
        if !still_trusted {
            drop(store);
            remove_staging_part(&root, &transfer_id);
            return json_error(StatusCode::UNAUTHORIZED, "revoked", "Device access revoked");
        }
        if !active_now {
            drop(store);
            remove_staging_part(&root, &transfer_id);
            return json_error(StatusCode::CONFLICT, "cancelled", "Transfer cancelled");
        }
        let v = match store.record_verified_range(VerifiedRangeInput {
            transfer_id: transfer_id.clone(),
            start_byte: offset as i64,
            end_byte: (offset + length as u64) as i64,
            chunk_sha256: Some(chunk_sha),
            verified_at_ms: now,
        }) {
            Ok(total) => total,
            Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "store_error", e),
        };
        let _ = store.add_network_usage(NetworkUsageInput {
            period_key: utc_period_key(now),
            interface_kind: "lan".into(),
            category: if is_subtitle { "subtitle".into() } else { "video".into() },
            direction: "receive".into(),
            bytes: length as i64,
            updated_at_ms: now,
        });
        let _ = store.touch_device_contact(&peer_device_id, now);
        v
    };

    let response_payload = RpcResponse::UploadChunkAck(UploadChunkAck {
        transfer_id,
        offset,
        length: length as u32,
        verified_bytes: verified_bytes.max(0) as u64,
    });
    let s2c_aad = rpc_s2c_aad(&session_id, seq);
    let envelope = match seal_json(&session_key, &s2c_aad, &response_payload) {
        Ok(env) => env,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "crypto_error", e),
    };

    (
        StatusCode::OK,
        Json(RpcEnvelopeResponse {
            session_id,
            seq,
            envelope,
        }),
    )
        .into_response()
}

async fn bind_lan_listener(bind_addr: SocketAddr) -> Result<TcpListener, String> {
    if bind_addr.ip().is_unspecified() {
        if let Ok(socket) = Socket::new(Domain::IPV6, Type::STREAM, Some(Protocol::TCP)) {
            let _ = socket.set_reuse_address(true);
            let _ = socket.set_only_v6(false);
            let _ = socket.set_nonblocking(true);
            let v6_addr = SocketAddr::from((Ipv6Addr::UNSPECIFIED, bind_addr.port()));
            if socket.bind(&v6_addr.into()).is_ok() && socket.listen(128).is_ok() {
                let std_listener: std::net::TcpListener = socket.into();
                if let Ok(listener) = TcpListener::from_std(std_listener) {
                    return Ok(listener);
                }
            }
        }
    }
    TcpListener::bind(bind_addr)
        .await
        .map_err(|e| format!("Failed to bind LAN sync server: {e}"))
}

fn format_endpoint_for_host(host: &str, port: u16) -> String {
    if host.starts_with('[') && host.ends_with(']') {
        format!("https://{host}:{port}")
    } else if host.contains(':') {
        format!("https://[{host}]:{port}")
    } else {
        format!("https://{host}:{port}")
    }
}

pub async fn start_lan_sync_server(
    store: Arc<Mutex<SyncStore>>,
    vault: Arc<dyn CredentialVault>,
    config: LanSyncServerConfig,
) -> Result<RunningLanSyncServer, String> {
    let clock_ms = config
        .clock_ms
        .unwrap_or_else(|| Arc::new(system_now_ms));
    let available_space_fn = config
        .available_space_fn
        .unwrap_or_else(|| Arc::new(default_available_space_bytes));
    let initial_categories = match config.enabled_categories {
        Some(list) => normalize_categories(&list),
        None => crate::protocol::ALLOWED_CATEGORIES
            .iter()
            .map(|s| s.to_string())
            .collect(),
    };
    let state = Arc::new(ServerState {
        store,
        vault,
        pairing: Mutex::new(PairingManager::new()),
        enabled_categories: RwLock::new(initial_categories),
        sessions: Mutex::new(HashMap::new()),
        desktop_device_id: config.desktop_device_id,
        desktop_name: config.desktop_name,
        clock_ms,
        on_remote_push: config.on_remote_push,
        download_root: RwLock::new(config.download_root),
        min_free_space_bytes: config.min_free_space_bytes,
        available_space_fn,
        on_file_received: config.on_file_received,
        hash_semaphore: Arc::new(Semaphore::new(2)),
    });

    let json_routes = Router::new()
        .route("/vega-sync/v2/health", get(handle_health))
        .route("/vega-sync/v2/pair/request", post(handle_pair_request))
        .route("/vega-sync/v2/pair/status", post(handle_pair_status))
        .route("/vega-sync/v2/pair/confirm", post(handle_pair_confirm))
        .route("/vega-sync/v2/pair/cancel", post(handle_pair_cancel))
        .route("/vega-sync/v2/session/hello", post(handle_session_hello))
        .route("/vega-sync/v2/rpc", post(handle_rpc))
        .route("/vega-sync/v2/files/download-chunk", post(handle_download_chunk))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES));

    let upload_routes = Router::new()
        .route("/vega-sync/v2/files/upload-chunk", post(handle_upload_chunk))
        .layer(DefaultBodyLimit::max(MAX_CHUNK_BODY_BYTES));

    let router = json_routes.merge(upload_routes).with_state(state.clone());

    let listener = bind_lan_listener(config.bind_addr).await?;
    let local_addr = listener
        .local_addr()
        .map_err(|e| format!("Failed to read bound address: {e}"))?;
    let mut san_ips: Vec<IpAddr> = detect_lan_addresses()
        .into_iter()
        .filter_map(|s| s.parse::<IpAddr>().ok())
        .collect();
    if !local_addr.ip().is_unspecified() && !san_ips.contains(&local_addr.ip()) {
        san_ips.push(local_addr.ip());
    }
    let tls_identity = load_or_create_tls_identity(
        state.vault.as_ref(),
        config.tls_cert_path.as_deref(),
        &san_ips,
        state.now_ms(),
    )?;
    let tls_fingerprint = tls_identity.cert_sha256.clone();
    let tls_acceptor = TlsAcceptor::from(build_rustls_server_config(&tls_identity)?);

    let endpoints_override = config.endpoints_override.clone();
    let discovery = if let Some(disc_port) = config.discovery_port {
        let ep_override = endpoints_override.clone();
        let port = local_addr.port();
        let ip_for_disc = local_addr.ip();
        let ep_fn: Arc<dyn Fn() -> Vec<String> + Send + Sync> = Arc::new(move || {
            if let Some(ref custom) = ep_override {
                if !custom.is_empty() {
                    return custom.clone();
                }
            }
            if ip_for_disc.is_loopback() {
                return vec![format_endpoint_for_host(&ip_for_disc.to_string(), port)];
            }
            detect_lan_addresses()
                .into_iter()
                .map(|host| format_endpoint_for_host(&host, port))
                .collect()
        });
        DiscoveryResponder::start(
            disc_port,
            state.desktop_device_id.clone(),
            state.desktop_name.clone(),
            ep_fn,
            Some(tls_fingerprint.clone()),
        )
        .ok()
    } else {
        None
    };

    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
    let router_for_dispatch = router.clone();

    let join_handle = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => break,
                accepted = listener.accept() => {
                    let Ok((tcp_stream, peer_addr)) = accepted else { continue; };
                    if !is_private_lan_ip(peer_addr.ip()) {
                        continue;
                    }
                    let _ = tcp_stream.set_nodelay(true);
                    let acceptor = tls_acceptor.clone();
                    let router_for_conn = router.clone();
                    tokio::spawn(async move {
                        let Ok(Ok(tls_stream)) = tokio::time::timeout(
                            Duration::from_secs(10),
                            acceptor.accept(tcp_stream),
                        )
                        .await else {
                            return;
                        };
                        let svc = service_fn(move |mut req: hyper::Request<hyper::body::Incoming>| {
                            let app = router_for_conn.clone();
                            req.extensions_mut().insert(ConnectInfo(peer_addr));
                            let mapped = req.map(Body::new);
                            async move {
                                Ok::<_, std::convert::Infallible>(
                                    app.oneshot(mapped).await.into_response(),
                                )
                            }
                        });
                        let _ = http1::Builder::new()
                            .keep_alive(true)
                            .serve_connection(TokioIo::new(tls_stream), svc)
                            .await;
                    });
                }
            }
        }
    });

    Ok(RunningLanSyncServer {
        state,
        router: router_for_dispatch,
        local_addr,
        tls_fingerprint,
        endpoints_override,
        discovery,
        shutdown_tx: Some(shutdown_tx),
        join_handle: Some(join_handle),
    })
}

pub struct LocalP2pDispatcher {
    router: Router,
}

impl LocalP2pDispatcher {
    pub async fn dispatch(
        &self,
        method: &str,
        path: &str,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    ) -> Result<(u16, Vec<(String, String)>, Vec<u8>), String> {
        // Internet P2P carries library metadata only; file transfers remain on local Wi-Fi/LAN.
        let allowed = matches!(
            (method, path),
            ("GET", "/vega-sync/v2/health")
                | ("POST", "/vega-sync/v2/session/hello")
                | ("POST", "/vega-sync/v2/rpc")
        );
        if !allowed {
            return Err("Disallowed P2P RPC route".to_string());
        }
        if body.len() > MAX_CHUNK_BODY_BYTES + 1024 {
            return Err("P2P request body exceeds limit".to_string());
        }
        let mut builder = axum::http::Request::builder()
            .method(method)
            .uri(path);
        for (k, v) in headers {
            builder = builder.header(k.as_str(), v.as_str());
        }
        let mut req = builder
            .body(Body::from(body))
            .map_err(|e| format!("Invalid P2P request: {e}"))?;
        req.extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 0))));
        let resp = self
            .router
            .clone()
            .oneshot(req)
            .await
            .map_err(|e| format!("P2P router error: {e}"))?;
        let status = resp.status().as_u16();
        let mut out_headers = Vec::new();
        for (name, val) in resp.headers() {
            if let Ok(text) = val.to_str() {
                out_headers.push((name.as_str().to_string(), text.to_string()));
            }
        }
        let bytes = axum::body::to_bytes(resp.into_body(), MAX_CHUNK_BODY_BYTES + 1024)
            .await
            .map_err(|e| format!("P2P response body error: {e}"))?;
        Ok((status, out_headers, bytes.to_vec()))
    }
}

impl RunningLanSyncServer {
    /// Returns a lock-free cloned dispatcher so P2P requests never hold the runtime mutex.
    pub fn local_p2p_dispatcher(&self) -> LocalP2pDispatcher {
        LocalP2pDispatcher {
            router: self.router.clone(),
        }
    }

    /// Dispatches an authenticated P2P DataChannel request directly through the
    /// exact same Axum router, replay protection, encryption, and transfer guards.
    pub async fn dispatch_local_request(
        &self,
        method: &str,
        path: &str,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    ) -> Result<(u16, Vec<(String, String)>, Vec<u8>), String> {
        self.local_p2p_dispatcher()
            .dispatch(method, path, headers, body)
            .await
    }
    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn tls_fingerprint(&self) -> &str {
        &self.tls_fingerprint
    }

    pub fn lan_endpoints(&self) -> Vec<String> {
        if let Some(ref custom) = self.endpoints_override {
            if !custom.is_empty() {
                return custom.clone();
            }
        }
        let port = self.local_addr.port();
        if self.local_addr.ip().is_loopback() {
            return vec![format_endpoint_for_host(&self.local_addr.ip().to_string(), port)];
        }
        detect_lan_addresses()
            .into_iter()
            .map(|ip| format_endpoint_for_host(&ip, port))
            .collect()
    }

    pub fn create_pairing_invite(
        &self,
        endpoints_override: Option<Vec<String>>,
    ) -> Result<PairingInviteView, String> {
        let endpoints = endpoints_override
            .filter(|list| !list.is_empty())
            .unwrap_or_else(|| self.lan_endpoints());
        let now = self.state.now_ms();
        let mut mgr = self
            .state
            .pairing
            .lock()
            .map_err(|_| "Pairing lock poisoned".to_string())?;
        mgr.create_invite_with_tls(
            &self.state.desktop_device_id,
            &self.state.desktop_name,
            endpoints,
            Some(&self.tls_fingerprint),
            now,
        )
    }

    pub fn list_pending_pairings(&self) -> Vec<PendingPairingView> {
        let now = self.state.now_ms();
        match self.state.pairing.lock() {
            Ok(mut mgr) => mgr.list_pending(now),
            Err(_) => Vec::new(),
        }
    }

    pub fn approve_pairing(
        &self,
        request_id: &str,
        allowed_categories: Option<Vec<String>>,
    ) -> Result<DeviceRecord, String> {
        let now = self.state.now_ms();
        let approved = {
            let mut mgr = self
                .state
                .pairing
                .lock()
                .map_err(|_| "Pairing lock poisoned".to_string())?;
            let enabled = self.state.enabled_categories.read().map_err(|_| "Category lock unavailable")?;
            let mut grants = allowed_categories.unwrap_or_else(|| enabled.clone());
            grants.retain(|cat| enabled.contains(cat));
            mgr.approve_request(request_id, Some(grants), now)
                .map_err(|e| format!("{e:?}"))?
        };
        // Defer durable key and trust writes until the phone calls /pair/confirm.
        Ok(DeviceRecord {
            device_id: approved.phone_device_id,
            display_name: approved.phone_name,
            public_identity: Some(approved.key_fingerprint),
            pairing_state: "pending_phone_confirm".to_string(),
            allowed_categories: approved.allowed_categories,
            last_contact_ms: Some(now),
            last_sync_ms: None,
            asset_share_mode: "selected".to_string(),
            created_at_ms: now,
        })
    }

    pub fn reject_pairing(&self, request_id: &str) -> Result<(), String> {
        let now = self.state.now_ms();
        let mut mgr = self
            .state
            .pairing
            .lock()
            .map_err(|_| "Pairing lock poisoned".to_string())?;
        mgr.reject_request(request_id, now)
            .map_err(|e| format!("{e:?}"))
    }

    pub fn set_enabled_categories(&self, categories: &[String]) -> Result<(), String> {
        let next = normalize_categories(categories);
        let disabled_assets = {
            let mut enabled = self.state.enabled_categories.write().map_err(|_| "Category lock unavailable")?;
            if *enabled == next {
                return Ok(());
            }
            let had_assets = enabled.iter().any(|c| c == "assets");
            let has_assets = next.iter().any(|c| c == "assets");
            *enabled = next;
            had_assets && !has_assets
        };
        let stale_batches = if let Ok(mut sessions) = self.state.sessions.lock() {
            let batches: Vec<String> = sessions
                .values()
                .flat_map(|s| s.staged_pushes.values().map(|p| p.batch_id.clone()))
                .collect();
            sessions.clear();
            batches
        } else {
            Vec::new()
        };
        self.state.discard_batches(stale_batches);
        if disabled_assets {
            self.state.cancel_active_transfers_for_all_peers("category_disabled");
        }
        Ok(())
    }

    pub fn cancel_transfer(&self, transfer_id: &str) -> Result<(), String> {
        let id = validate_transfer_id(transfer_id)?;
        let now = self.state.now_ms();
        let default_root = self.state.current_download_root();
        let pinned_root = {
            let mut store = self
                .state
                .store
                .lock()
                .map_err(|_| "Store lock poisoned".to_string())?;
            let Some(rec) = store.get_transfer(id)? else {
                return Ok(());
            };
            if rec.state == "completed" {
                return Ok(());
            }
            let _ = store.clear_verified_ranges(id, now);
            let _ = store.upsert_transfer(TransferInput {
                transfer_id: rec.transfer_id,
                peer_device_id: rec.peer_device_id,
                media_key: rec.media_key,
                digest_sha256: rec.digest_sha256,
                direction: rec.direction,
                destination_uri: rec.destination_uri,
                temp_uri: None,
                total_bytes: rec.total_bytes,
                verified_bytes: 0,
                state: "cancelled".into(),
                pause_reason: Some("user_cancelled".into()),
                attempts: rec.attempts,
                initiation_mode: rec.initiation_mode,
                user_intent: "user_cancelled".into(),
                source_fingerprint: rec.source_fingerprint,
                receipt_json: rec.receipt_json,
                download_root: rec.download_root.clone(),
                updated_at_ms: now,
            });
            rec.download_root.map(PathBuf::from).or(default_root)
        };
        if let Some(root) = pinned_root {
            remove_staging_part(&root, id);
        }
        Ok(())
    }

    pub fn set_download_root(&self, root: PathBuf) {
        if let Ok(mut guard) = self.state.download_root.write() {
            *guard = Some(root);
        }
    }

    pub fn revoke_device(&self, device_id: &str) -> Result<(), String> {
        self.state.drop_sessions_for_device(device_id);
        let _ = self.state.vault.delete_pair_key(device_id);
        let now = self.state.now_ms();
        let cancelled = {
            let mut store = self
                .state
                .store
                .lock()
                .map_err(|_| "Store lock poisoned".to_string())?;
            let list = store.cancel_transfers_for_peer(device_id, Some("unpaired"), now)?;
            store.remove_device(device_id)?;
            list
        };
        if let Some(root) = self.state.current_download_root() {
            for rec in cancelled {
                remove_staging_part(&root, &rec.transfer_id);
            }
        }
        Ok(())
    }

    pub fn revoke_all_sessions(&self) {
        let stale_batches = if let Ok(mut sessions) = self.state.sessions.lock() {
            let batches: Vec<String> = sessions
                .values()
                .flat_map(|s| s.staged_pushes.values().map(|p| p.batch_id.clone()))
                .collect();
            sessions.clear();
            batches
        } else {
            Vec::new()
        };
        self.state.discard_batches(stale_batches);
        if let Ok(mut mgr) = self.state.pairing.lock() {
            mgr.clear_all();
        }
    }

    pub async fn shutdown(mut self) {
        self.revoke_all_sessions();
        if let Some(disc) = self.discovery.take() {
            disc.shutdown().await;
        }
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = self.join_handle.take() {
            let _ = handle.await;
        }
    }
}
