use serde::Serialize;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use tauri::{Emitter, Manager};
use tokio::sync::Mutex as AsyncMutex;
use vega_sync_lan::{
    normalize_categories, start_lan_sync_server, CredentialVault, LanSyncServerConfig,
    PairingInviteView, PendingPairingView, ReceivedFileEvent, RunningLanSyncServer,
};
use vega_sync_store::DeviceRecord;

use crate::sync_credentials::OsKeyringCredentialVault;
use crate::sync_store::{shared_store_for_app, DB_FILE_NAME};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanSyncStatus {
    pub running: bool,
    pub device_id: String,
    pub display_name: String,
    pub local_addr: Option<String>,
    pub tls_fingerprint: Option<String>,
    pub endpoints: Vec<String>,
    pub pending_pairings: Vec<PendingPairingView>,
}

struct LanRuntime {
    server: RunningLanSyncServer,
    device_id: String,
    display_name: String,
    download_root: Option<PathBuf>,
    categories: Vec<String>,
}

fn runtime_slot() -> &'static AsyncMutex<Option<LanRuntime>> {
    static SLOT: OnceLock<AsyncMutex<Option<LanRuntime>>> = OnceLock::new();
    SLOT.get_or_init(|| AsyncMutex::new(None))
}

fn default_display_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Vega Desktop".to_string())
}

fn build_status(slot: &Option<LanRuntime>, fallback_device_id: String) -> LanSyncStatus {
    match slot {
        Some(rt) => LanSyncStatus {
            running: true,
            device_id: rt.device_id.clone(),
            display_name: rt.display_name.clone(),
            local_addr: Some(rt.server.local_addr().to_string()),
            tls_fingerprint: Some(rt.server.tls_fingerprint().to_string()),
            endpoints: rt.server.lan_endpoints(),
            pending_pairings: rt.server.list_pending_pairings(),
        },
        None => LanSyncStatus {
            running: false,
            device_id: fallback_device_id,
            display_name: default_display_name(),
            local_addr: None,
            tls_fingerprint: None,
            endpoints: Vec::new(),
            pending_pairings: Vec::new(),
        },
    }
}

pub async fn with_lan_stopped<T>(
    app: tauri::AppHandle,
    operation: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    let _guard = LAN_MAINTENANCE.lock().await;
    let previous = runtime_slot().lock().await.take();
    let restart = if let Some(rt) = previous {
        let port = rt.server.local_addr().port();
        rt.server.revoke_all_sessions();
        rt.server.shutdown().await;
        Some((rt.display_name, port, rt.download_root, rt.categories))
    } else {
        None
    };
    let result = operation.await;
    if let Some((name, port, root, categories)) = restart {
        start_listener(app, Some(name), Some(port), root.map(|p| p.to_string_lossy().into_owned()), categories).await?;
    }
    result
}

static LAN_MAINTENANCE: AsyncMutex<()> = AsyncMutex::const_new(());

pub fn delete_pair_keys(device_ids: &[String]) -> Result<(), String> {
    let vault = OsKeyringCredentialVault::new();
    for id in device_ids {
        vault.delete_pair_key(id)?;
    }
    Ok(())
}

pub async fn shutdown_lan_sync_server() {
    let existing = runtime_slot().lock().await.take();
    if let Some(rt) = existing {
        rt.server.shutdown().await;
    }
}

#[tauri::command]
pub async fn sync_v2_lan_start(
    app: tauri::AppHandle,
    display_name: Option<String>,
    port: Option<u16>,
    enabled_categories: Vec<String>,
    download_root: Option<String>,
) -> Result<LanSyncStatus, String> {
    let _guard = LAN_MAINTENANCE.lock().await;
    start_listener(app, display_name, port, download_root, enabled_categories).await
}

async fn start_listener(
    app: tauri::AppHandle,
    display_name: Option<String>,
    port: Option<u16>,
    download_root: Option<String>,
    categories: Vec<String>,
) -> Result<LanSyncStatus, String> {
    let store = shared_store_for_app(&app)?;
    let device_id = {
        let guard = store
            .lock()
            .map_err(|_| "Sync store lock poisoned".to_string())?;
        guard.get_meta()?.installation_id
    };
    let name = display_name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(default_display_name);

    let resolved_root = download_root
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| app.path().document_dir().ok().map(|d| d.join("VegaDownloads")));

    let mut slot = runtime_slot().lock().await;
    if let Some(ref mut existing) = *slot {
        existing.server.set_enabled_categories(&categories)?;
        existing.categories = categories;
        if let Some(root) = resolved_root {
            existing.download_root = Some(root.clone());
            existing.server.set_download_root(root);
        }
        return Ok(build_status(&slot, device_id));
    }

    let requested_port = port.unwrap_or(47832);
    let tls_cert_path = app
        .path()
        .app_data_dir()
        .ok()
        .map(|d| d.join("sync-lan-tls-cert.der"));
    let vault: Arc<dyn CredentialVault> = Arc::new(OsKeyringCredentialVault::new());
    let make_config = |bind_port: u16| {
        let app_for_event = app.clone();
        let app_for_file = app.clone();
        LanSyncServerConfig {
            bind_addr: SocketAddr::from(([0, 0, 0, 0], bind_port)),
            desktop_device_id: device_id.clone(),
            desktop_name: name.clone(),
            endpoints_override: None,
            enabled_categories: Some(categories.clone()),
            discovery_port: Some(vega_sync_lan::DISCOVERY_DEFAULT_PORT),
            clock_ms: None,
            on_remote_push: Some(Arc::new(move |category: &str| {
                let _ = app_for_event.emit("vega-sync-v2-remote-applied", category.to_string());
            })),
            download_root: resolved_root.clone(),
            min_free_space_bytes: 512 * 1024 * 1024,
            available_space_fn: None,
            on_file_received: Some(Arc::new(move |event: ReceivedFileEvent| {
                let _ = app_for_file.emit("vega-sync-v2-file-received", event);
            })),
            tls_cert_path: tls_cert_path.clone(),
        }
    };
    let server = match start_lan_sync_server(store.clone(), vault.clone(), make_config(requested_port)).await {
        Ok(srv) => srv,
        Err(err) if requested_port != 0 && err.to_lowercase().contains("in use") => {
            start_lan_sync_server(store, vault, make_config(0)).await?
        }
        Err(err) => return Err(err),
    };

    *slot = Some(LanRuntime {
        download_root: resolved_root,
        categories,
        server,
        device_id: device_id.clone(),
        display_name: name,
    });
    Ok(build_status(&slot, device_id))
}

#[tauri::command]
pub async fn sync_v2_lan_set_categories(categories: Vec<String>) -> Result<(), String> {
    if let Some(rt) = runtime_slot().lock().await.as_mut() {
        rt.server.set_enabled_categories(&categories)?;
        rt.categories = categories;
    }
    Ok(())
}

#[tauri::command]
pub async fn sync_v2_lan_set_download_root(download_root: String) -> Result<(), String> {
    let trimmed = download_root.trim();
    if trimmed.is_empty() {
        return Err("Download root path is required".into());
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err("Download root path must be absolute".into());
    }
    let mut slot = runtime_slot().lock().await;
    if let Some(ref mut rt) = *slot {
        rt.download_root = Some(path.clone());
        rt.server.set_download_root(path);
    }
    Ok(())
}

#[tauri::command]
pub async fn sync_v2_lan_stop(app: tauri::AppHandle) -> Result<LanSyncStatus, String> {
    let existing = runtime_slot().lock().await.take();
    if let Some(rt) = existing {
        rt.server.shutdown().await;
    }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let device_id = if dir.join(DB_FILE_NAME).exists() {
        let store = shared_store_for_app(&app)?;
        let guard = store
            .lock()
            .map_err(|_| "Sync store lock poisoned".to_string())?;
        guard.get_meta()?.installation_id
    } else {
        String::new()
    };
    Ok(build_status(&None, device_id))
}

#[tauri::command]
pub async fn sync_v2_lan_status(app: tauri::AppHandle) -> Result<LanSyncStatus, String> {
    let store = shared_store_for_app(&app)?;
    let device_id = {
        let guard = store
            .lock()
            .map_err(|_| "Sync store lock poisoned".to_string())?;
        guard.get_meta()?.installation_id
    };
    let slot = runtime_slot().lock().await;
    Ok(build_status(&slot, device_id))
}

#[tauri::command]
pub async fn sync_v2_lan_create_pairing_invite() -> Result<PairingInviteView, String> {
    let slot = runtime_slot().lock().await;
    let rt = slot
        .as_ref()
        .ok_or_else(|| "LAN sync server is not running".to_string())?;
    rt.server.create_pairing_invite(None)
}

#[tauri::command]
pub async fn sync_v2_lan_list_pending_pairings() -> Result<Vec<PendingPairingView>, String> {
    let slot = runtime_slot().lock().await;
    Ok(match slot.as_ref() {
        Some(rt) => rt.server.list_pending_pairings(),
        None => Vec::new(),
    })
}

#[tauri::command]
pub async fn sync_v2_lan_approve_pairing(
    request_id: String,
    allowed_categories: Vec<String>,
) -> Result<DeviceRecord, String> {
    let slot = runtime_slot().lock().await;
    let rt = slot
        .as_ref()
        .ok_or_else(|| "LAN sync server is not running".to_string())?;
    rt.server.approve_pairing(&request_id, Some(allowed_categories))
}

#[tauri::command]
pub async fn sync_v2_lan_reject_pairing(request_id: String) -> Result<(), String> {
    let slot = runtime_slot().lock().await;
    let rt = slot
        .as_ref()
        .ok_or_else(|| "LAN sync server is not running".to_string())?;
    rt.server.reject_pairing(&request_id)
}

#[tauri::command]
pub async fn sync_v2_lan_unpair_device(
    app: tauri::AppHandle,
    device_id: String,
) -> Result<(), String> {
    let slot = runtime_slot().lock().await;
    if let Some(rt) = slot.as_ref() {
        return rt.server.revoke_device(&device_id);
    }
    drop(slot);
    let _ = OsKeyringCredentialVault::new().delete_pair_key(&device_id);
    let store = shared_store_for_app(&app)?;
    let mut guard = store
        .lock()
        .map_err(|_| "Sync store lock poisoned".to_string())?;
    guard.remove_device(&device_id)
}

#[tauri::command]
pub async fn sync_v2_lan_update_device_categories(
    app: tauri::AppHandle,
    device_id: String,
    allowed_categories: Vec<String>,
) -> Result<DeviceRecord, String> {
    let normalized = normalize_categories(&allowed_categories);
    if normalized.is_empty() {
        return Err("At least one valid sync category is required".to_string());
    }
    let store = shared_store_for_app(&app)?;
    let updated = {
        let mut guard = store
            .lock()
            .map_err(|_| "Sync store lock poisoned".to_string())?;
        let existing = guard
            .get_device(&device_id)?
            .ok_or_else(|| "Device not found".to_string())?;
        guard.upsert_device(vega_sync_store::DeviceInput {
            device_id: existing.device_id,
            display_name: existing.display_name,
            public_identity: existing.public_identity,
            pairing_state: existing.pairing_state,
            allowed_categories: normalized,
            last_contact_ms: existing.last_contact_ms,
            last_sync_ms: existing.last_sync_ms,
            asset_share_mode: existing.asset_share_mode,
            created_at_ms: existing.created_at_ms,
        })?;
        guard
            .get_device(&device_id)?
            .ok_or_else(|| "Device missing after update".to_string())?
    };
    if let Some(rt) = runtime_slot().lock().await.as_ref() {
        rt.server.revoke_all_sessions();
    }
    Ok(updated)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct P2pRoomDescriptor {
    pub desktop_device_id: String,
    pub peer_device_id: String,
    pub room_id: String,
    pub signal_token: String,
}

#[tauri::command]
pub async fn sync_v2_lan_get_p2p_room_descriptor(
    app: tauri::AppHandle,
    device_id: String,
) -> Result<P2pRoomDescriptor, String> {
    let store = shared_store_for_app(&app)?;
    let (desktop_device_id, trusted) = {
        let guard = store
            .lock()
            .map_err(|_| "Sync store lock poisoned".to_string())?;
        let meta = guard.get_meta()?;
        let dev = guard
            .get_device(&device_id)?
            .ok_or_else(|| "Device not found".to_string())?;
        (meta.installation_id, dev.pairing_state == "trusted")
    };
    if !trusted {
        return Err("Device is not paired".to_string());
    }
    let pair_key = OsKeyringCredentialVault::new()
        .get_pair_key(&device_id)?
        .ok_or_else(|| "Missing pairing key for device".to_string())?;
    let signal_key = vega_sync_lan::derive_signal_key(&pair_key, &desktop_device_id, &device_id)?;
    Ok(P2pRoomDescriptor {
        desktop_device_id,
        peer_device_id: device_id,
        room_id: vega_sync_lan::derive_room_id(&signal_key),
        signal_token: vega_sync_lan::derive_signal_token(&signal_key),
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct P2pDispatchResponse {
    pub status: u16,
    pub headers: std::collections::HashMap<String, String>,
    pub body_base64: String,
}

static P2P_DISPATCH_ENABLED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[tauri::command]
pub async fn sync_v2_lan_set_internet_enabled(enabled: bool) -> Result<(), String> {
    P2P_DISPATCH_ENABLED.store(enabled, std::sync::atomic::Ordering::Release);
    Ok(())
}

#[tauri::command]
pub async fn sync_v2_lan_dispatch_p2p(
    channel: String,
    method: String,
    path: String,
    headers: Option<std::collections::HashMap<String, String>>,
    body_base64: Option<String>,
) -> Result<P2pDispatchResponse, String> {
    use base64::Engine;
    if !P2P_DISPATCH_ENABLED.load(std::sync::atomic::Ordering::Acquire) {
        return Err("Internet P2P sync is disabled".to_string());
    }
    let upper_method = method.trim().to_ascii_uppercase();
    let trimmed_path = path.trim();
    // Internet P2P carries library metadata only; file downloads/uploads stay on local Wi-Fi/LAN.
    let route_allowed = match channel.as_str() {
        "control" => matches!(
            (upper_method.as_str(), trimmed_path),
            ("GET", "/vega-sync/v2/health")
                | ("POST", "/vega-sync/v2/session/hello")
                | ("POST", "/vega-sync/v2/rpc")
        ),
        _ => false,
    };
    if !route_allowed {
        return Err("Route is not permitted on this P2P channel".to_string());
    }
    let body_bytes = match body_base64.as_deref() {
        Some(encoded) if !encoded.is_empty() => base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|_| "Invalid base64 request body".to_string())?,
        _ => Vec::new(),
    };
    let header_pairs: Vec<(String, String)> = headers
        .unwrap_or_default()
        .into_iter()
        .collect();
    // Clone the router dispatcher and release the runtime mutex before awaiting dispatch.
    let dispatcher = {
        let slot = runtime_slot().lock().await;
        let rt = slot
            .as_ref()
            .ok_or_else(|| "LAN sync server is not running".to_string())?;
        rt.server.local_p2p_dispatcher()
    };
    let (status, resp_headers, resp_bytes) = dispatcher
        .dispatch(&upper_method, trimmed_path, header_pairs, body_bytes)
        .await?;
    let mut header_map = std::collections::HashMap::with_capacity(resp_headers.len());
    for (k, v) in resp_headers {
        header_map.insert(k, v);
    }
    Ok(P2pDispatchResponse {
        status,
        headers: header_map,
        body_base64: base64::engine::general_purpose::STANDARD.encode(&resp_bytes),
    })
}

#[tauri::command]
pub async fn sync_v2_lan_cancel_transfer(
    app: tauri::AppHandle,
    transfer_id: String,
) -> Result<(), String> {
    let slot = runtime_slot().lock().await;
    if let Some(rt) = slot.as_ref() {
        return rt.server.cancel_transfer(&transfer_id);
    }
    drop(slot);
    let store = shared_store_for_app(&app)?;
    let mut guard = store
        .lock()
        .map_err(|_| "Sync store lock poisoned".to_string())?;
    if let Some(rec) = guard.get_transfer(&transfer_id)? {
        if rec.state != "completed" {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            let _ = guard.clear_verified_ranges(&transfer_id, now);
            let _ = guard.upsert_transfer(vega_sync_store::TransferInput {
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
                download_root: rec.download_root,
                updated_at_ms: now,
            });
        }
    }
    Ok(())
}
