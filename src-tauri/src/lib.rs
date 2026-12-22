mod hls_playlist;
#[macro_use]
mod app_log;
mod byedpi_relay;
mod discord_rpc;
mod nat64;
mod cookie_manager;
mod doh_client;
mod public_network;
mod download_manager;
mod ffmpeg_resolver;
mod local_content;
mod media_probe;
mod parallel_download;
pub mod proxy_manager;
mod stream_server;
mod subtitle_encoding;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod sync_credentials;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod sync_history_baseline;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod sync_lan;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod sync_store;
mod sync_manifest;
mod torrent;
mod tracker_credentials;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod anime_mapping;
pub mod process_guard;

use std::{
    collections::{HashMap, VecDeque},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};
#[cfg(not(target_os = "android"))]
use std::hash::{Hash, Hasher};
use tauri::Manager;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri_plugin_window_state::StateFlags;
#[cfg(target_os = "windows")]
use windows::Win32::{
    Foundation::{HWND, RECT},
    Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST},
    UI::WindowsAndMessaging::{
        GetWindowLongPtrW, GetWindowRect, SetWindowLongPtrW, SetWindowPos, GWL_STYLE, HWND_TOPMOST,
        SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOZORDER, WS_MAXIMIZE,
    },
};

struct ProxyState {
    port: Mutex<Option<u16>>,
    local_files: stream_server::LocalFileRegistry,
    /// Registration order of local_files tokens, oldest first.
    local_file_order: Mutex<VecDeque<String>>,
    /// Outstanding registrations per token; a token is dropped when it reaches 0.
    local_file_refs: Mutex<HashMap<String, usize>>,
}

static NEXT_LOCAL_FILE_TOKEN: AtomicU64 = AtomicU64::new(1);

#[cfg(not(any(target_os = "android", target_os = "ios")))]
static THUMBNAIL_GENERATION_LOCK: Mutex<()> = Mutex::new(());

#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

#[tauri::command]
async fn restart_app(app: tauri::AppHandle) -> Result<(), String> {
    discord_rpc::shutdown_discord_rpc();
    stream_server::kill_all_active_sessions();
    media_probe::cancel_all_active_extractions();
    proxy_manager::stop_all_proxies().await;
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    sync_lan::shutdown_lan_sync_server().await;
    app.state::<torrent::TorrentManager>().shutdown().await;
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        app.restart();
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = app;
        Err("Restart is not supported on mobile platforms".to_string())
    }
}

#[tauri::command]
fn get_stream_proxy_port(state: tauri::State<'_, ProxyState>) -> Option<u16> {
    *state.port.lock().unwrap()
}

fn generate_local_file_token() -> String {
    // Imported here: the module-level `Hash`/`Hasher` import is desktop-only.
    use std::hash::{BuildHasher, Hash, Hasher};
    let seq = NEXT_LOCAL_FILE_TOKEN.fetch_add(1, Ordering::Relaxed);
    let mut h1 = std::collections::hash_map::RandomState::new().build_hasher();
    let mut h2 = std::collections::hash_map::RandomState::new().build_hasher();
    seq.hash(&mut h1);
    std::time::SystemTime::now().hash(&mut h2);
    std::process::id().hash(&mut h2);
    format!("{:016x}{:016x}", h1.finish(), h2.finish())
}

fn insert_local_file_entry(
    state: &ProxyState,
    path: std::path::PathBuf,
) -> Result<String, String> {
    let port = state
        .port
        .lock()
        .map_err(|_| "Stream proxy is unavailable".to_string())?
        .ok_or_else(|| "Stream proxy has not started".to_string())?;
    let file_name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("media")
        .to_string();
    let mut files = state
        .local_files
        .lock()
        .map_err(|_| "Stream proxy is unavailable".to_string())?;
    let mut order = state
        .local_file_order
        .lock()
        .map_err(|_| "Stream proxy is unavailable".to_string())?;
    let token = register_local_file_token(&mut files, &mut order, path);
    let mut refs = state
        .local_file_refs
        .lock()
        .map_err(|_| "Stream proxy is unavailable".to_string())?;
    refs.retain(|existing, _| files.contains_key(existing));
    *refs.entry(token.clone()).or_insert(0) += 1;
    Ok(format!(
        "http://127.0.0.1:{port}/local/{token}/{}",
        urlencoding::encode(&file_name)
    ))
}

const MAX_LOCAL_FILE_TOKENS: usize = 64;

/// Registers `path`, reusing (and refreshing) the token of an identical path.
/// When full, evicts the least recently registered token.
fn register_local_file_token(
    files: &mut HashMap<String, std::path::PathBuf>,
    order: &mut VecDeque<String>,
    path: std::path::PathBuf,
) -> String {
    // Drop order entries whose tokens were removed elsewhere.
    order.retain(|token| files.contains_key(token));
    if let Some(existing) = files
        .iter()
        .find(|(_, existing)| **existing == path)
        .map(|(token, _)| token.clone())
    {
        order.retain(|token| token != &existing);
        order.push_back(existing.clone());
        return existing;
    }
    while files.len() >= MAX_LOCAL_FILE_TOKENS {
        match order.pop_front() {
            Some(oldest) => {
                files.remove(&oldest);
            }
            None => {
                // Entries not tracked in `order` (should not happen): fall back.
                if let Some(key) = files.keys().next().cloned() {
                    files.remove(&key);
                } else {
                    break;
                }
            }
        }
    }
    let token = generate_local_file_token();
    files.insert(token.clone(), path);
    order.push_back(token.clone());
    token
}

/// Extracts a registry token from a bare token, `local://<token>` or a
/// `http://127.0.0.1:<port>/local/<token>/<name>` URL.
fn local_file_token_from_input(input: &str) -> String {
    let trimmed = input.trim();
    let raw = if let Some(rest) = trimmed.strip_prefix("local://") {
        rest.split(['/', '?', '#']).next().unwrap_or(rest).to_string()
    } else if let Ok(parsed) = url::Url::parse(trimmed) {
        let mut segments = parsed.path_segments().into_iter().flatten();
        match (segments.next(), segments.next()) {
            (Some("local"), Some(token)) => token.to_string(),
            _ => trimmed.to_string(),
        }
    } else {
        trimmed.to_string()
    };
    urlencoding::decode(&raw)
        .map(|value| value.into_owned())
        .unwrap_or(raw)
}

#[tauri::command]
fn unregister_local_stream_file(
    state: tauri::State<'_, ProxyState>,
    token: String,
) -> Result<bool, String> {
    let token = local_file_token_from_input(&token);
    let mut files = state
        .local_files
        .lock()
        .map_err(|_| "Stream proxy is unavailable".to_string())?;
    let mut order = state
        .local_file_order
        .lock()
        .map_err(|_| "Stream proxy is unavailable".to_string())?;
    let mut refs = state
        .local_file_refs
        .lock()
        .map_err(|_| "Stream proxy is unavailable".to_string())?;
    Ok(release_local_file_ref(&mut files, &mut order, &mut refs, &token))
}

/// Drops one registration of 	oken; the token is removed once none remain.
/// Returns true when the token was removed from the registry.
fn release_local_file_ref(
    files: &mut HashMap<String, std::path::PathBuf>,
    order: &mut VecDeque<String>,
    refs: &mut HashMap<String, usize>,
    token: &str,
) -> bool {
    if let Some(count) = refs.get_mut(token) {
        *count = count.saturating_sub(1);
        if *count > 0 {
            return false;
        }
    }
    refs.remove(token);
    order.retain(|existing| existing != token);
    files.remove(token).is_some()
}

#[tauri::command]
fn get_local_stream_url(
    state: tauri::State<'_, ProxyState>,
    base_dir: String,
    file_path: String,
) -> Result<String, String> {
    let path = download_manager::validate_download_path(&base_dir, &file_path)?;
    if !path.is_file() {
        return Err("Downloaded media file does not exist".into());
    }
    let path = std::fs::canonicalize(path).map_err(|error| error.to_string())?;
    insert_local_file_entry(&state, path)
}

#[tauri::command]
fn register_local_stream_file(
    state: tauri::State<'_, ProxyState>,
    file_path: String,
) -> Result<String, String> {
    let cleaned = ffmpeg_resolver::clean_source(&file_path);
    let path = std::path::PathBuf::from(&cleaned);
    if !path.is_file() {
        return Err("Local media file does not exist".into());
    }
    let path = std::fs::canonicalize(path).map_err(|error| error.to_string())?;
    // Checked on the canonical path so a symlink cannot smuggle in another type.
    if !stream_server::is_allowed_local_stream_file(&path) {
        return Err("Unsupported local media or subtitle file type".into());
    }
    insert_local_file_entry(&state, path)
}

#[tauri::command]
async fn get_torrent_api_port(
    state: tauri::State<'_, torrent::TorrentManager>,
) -> Result<u16, String> {
    state.get_api_port().await
}

#[tauri::command]
async fn set_torrent_config(
    state: tauri::State<'_, torrent::TorrentManager>,
    enabled: bool,
    disable_upload: bool,
) -> Result<Option<u16>, String> {
    state.configure(enabled, disable_upload).await
}

#[tauri::command]
async fn probe_media_info(
    _app: tauri::AppHandle,
    source: String,
    headers: Option<HashMap<String, String>>,
) -> Result<media_probe::MediaProbeResult, String> {
    media_probe::probe_media(&source, headers).await
}

#[tauri::command]
async fn extract_subtitles(
    app: tauri::AppHandle,
    source: String,
    track_index: u32,
    headers: Option<HashMap<String, String>>,
) -> Result<String, String> {
    media_probe::extract_subtitles_to_string(Some(app), &source, track_index, headers).await
}

#[tauri::command]
async fn extract_subtitle_window(
    source: String,
    track_index: u32,
    start_time: f64,
    headers: Option<HashMap<String, String>>,
    max_cues: Option<u32>,
) -> Result<String, String> {
    media_probe::extract_subtitle_window(&source, track_index, start_time, headers, max_cues).await
}

#[tauri::command]
async fn cancel_subtitle_extractions(source: Option<String>) -> Result<(), String> {
    media_probe::cancel_subtitle_extractions_internal(source).await
}

#[tauri::command]
async fn get_seek_keyframe(
    _app: tauri::AppHandle,
    source: String,
    target_time: f64,
    headers: Option<HashMap<String, String>>,
) -> Result<f64, String> {
    media_probe::find_seek_keyframe(&source, target_time, headers)
        .await
        .ok_or_else(|| "Keyframe not found".to_string())
}

/// Decodes a single frame in an isolated MPV core. This deliberately does not
/// seek the visible player, so hovering and dragging the timeline cannot
/// interrupt playback.
#[tauri::command]
async fn generate_video_thumbnail(
    app: tauri::AppHandle,
    proxy_state: tauri::State<'_, ProxyState>,
    source: String,
    timestamp: f64,
    headers: Option<HashMap<String, String>>,
) -> Result<String, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, proxy_state, source, timestamp, headers);
        return Err("Video thumbnails are only available in the desktop app".into());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let local_files = proxy_state.local_files.clone();
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    tauri::async_runtime::spawn_blocking(move || {
        use base64::Engine;

        let trimmed_lower = source.trim().to_ascii_lowercase();
        if trimmed_lower.starts_with("magnet:")
            || trimmed_lower
                .split(['?', '#'])
                .next()
                .unwrap_or("")
                .ends_with(".torrent")
        {
            return Err("Thumbnails are unavailable for unresolved torrent URLs".into());
        }

        let safe_timestamp = if timestamp.is_finite() {
            timestamp.max(0.0)
        } else {
            0.0
        };
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        source.hash(&mut hasher);
        ((safe_timestamp * 1000.0).round() as u64).hash(&mut hasher);
        if let Some(values) = headers.as_ref() {
            let mut entries: Vec<_> = values.iter().collect();
            entries.sort_by(|left, right| left.0.cmp(right.0));
            for (name, value) in entries {
                name.to_ascii_lowercase().hash(&mut hasher);
                value.hash(&mut hasher);
            }
        }
        let cache_key = format!("{:016x}", hasher.finish());
        let cache_dir = app
            .path()
            .app_cache_dir()
            .unwrap_or_else(|_| std::env::temp_dir())
            .join("seek-thumbnails");
        std::fs::create_dir_all(&cache_dir).map_err(|error| error.to_string())?;
        let cache_file = cache_dir.join(format!("{cache_key}.jpg"));

        let encode_file = |path: &std::path::Path| -> Result<String, String> {
            let bytes = std::fs::read(path).map_err(|error| error.to_string())?;
            Ok(format!(
                "data:image/jpeg;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(bytes)
            ))
        };
        if cache_file
            .metadata()
            .map(|meta| meta.len() > 0)
            .unwrap_or(false)
        {
            return encode_file(&cache_file);
        }

        let _generation_guard = THUMBNAIL_GENERATION_LOCK
            .lock()
            .map_err(|_| "Thumbnail generator is unavailable".to_string())?;

        if cache_file
            .metadata()
            .map(|meta| meta.len() > 0)
            .unwrap_or(false)
        {
            return encode_file(&cache_file);
        }

        let mut clean_source = ffmpeg_resolver::clean_source(&source);
        if let Some(resolved) = stream_server::resolve_local_token_path(&local_files, &clean_source) {
            clean_source = resolved;
        }
        let ffmpeg_input = stream_server::ffmpeg_input_url(&clean_source, headers.as_ref());

        let ffmpeg_path = ffmpeg_resolver::get_ffmpeg_path()?;
        let temp_file = cache_dir.join(format!("tmp-{cache_key}-{}.jpg", std::process::id()));
        if temp_file.exists() {
            let _ = std::fs::remove_file(&temp_file);
        }

        let is_network = ffmpeg_input.starts_with("http://") || ffmpeg_input.starts_with("https://");
        let mut cmd = std::process::Command::new(&ffmpeg_path);

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }

        if let Some(parent) = ffmpeg_path.parent().filter(|p| !p.as_os_str().is_empty()) {
            cmd.current_dir(parent);
            ffmpeg_resolver::prepend_to_path_env(&mut cmd, parent);
        }

        cmd.arg("-v").arg("error");
        cmd.arg("-nostdin");

        if is_network {
            cmd.arg("-reconnect")
                .arg("1")
                .arg("-reconnect_at_eof")
                .arg("1")
                .arg("-reconnect_streamed")
                .arg("1")
                .arg("-reconnect_delay_max")
                .arg("5");
            cmd.arg("-rw_timeout").arg("5000000");
        }

        cmd.arg("-analyzeduration").arg("3000000");
        cmd.arg("-probesize").arg("3000000");

        if ffmpeg_input == clean_source && (clean_source.starts_with("http://") || clean_source.starts_with("https://")) {
            if let Some(ref h) = headers {
                let mut lines = Vec::new();
                for (k, v) in h {
                    if !k.is_empty() && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
                        let sanitized = v.replace('\r', "").replace('\n', "");
                        lines.push(format!("{}: {}", k, sanitized));
                    }
                }
                if !lines.is_empty() {
                    lines.push(String::new());
                    cmd.arg("-headers").arg(lines.join("\r\n"));
                }
            }
        }

        cmd.arg("-ss").arg(format!("{safe_timestamp:.3}"));
        cmd.arg("-i").arg(&ffmpeg_input);
        cmd.arg("-frames:v").arg("1");
        cmd.arg("-an");
        cmd.arg("-sn");
        cmd.arg("-vf").arg("scale=320:-2");
        cmd.arg("-q:v").arg("3");
        cmd.arg("-f").arg("image2");
        cmd.arg("-update").arg("1");
        cmd.arg("-y").arg(&temp_file);

        let mut child = cmd.spawn().map_err(|e| format!("Failed to spawn ffmpeg: {e}"))?;
        let start = std::time::Instant::now();
        let timeout = std::time::Duration::from_secs(6);
        let mut finished = false;
        while start.elapsed() < timeout {
            match child.try_wait() {
                Ok(Some(s)) => {
                    finished = s.success();
                    break;
                }
                Ok(None) => {
                    std::thread::sleep(std::time::Duration::from_millis(25));
                }
                Err(e) => {
                    let _ = child.kill();
                    return Err(format!("Error waiting for ffmpeg: {e}"));
                }
            }
        }

        if !finished {
            let _ = child.kill();
            let _ = child.wait();
            let _ = std::fs::remove_file(&temp_file);

            // Fallback: retry with output seeking in case container doesn't support fast input seek
            let mut fallback_cmd = std::process::Command::new(&ffmpeg_path);
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                fallback_cmd.creation_flags(0x08000000);
            }
            if let Some(parent) = ffmpeg_path.parent().filter(|p| !p.as_os_str().is_empty()) {
                fallback_cmd.current_dir(parent);
                ffmpeg_resolver::prepend_to_path_env(&mut fallback_cmd, parent);
            }
            fallback_cmd.arg("-v").arg("error").arg("-nostdin");
            if is_network {
                fallback_cmd.arg("-reconnect").arg("1").arg("-reconnect_delay_max").arg("5");
                fallback_cmd.arg("-rw_timeout").arg("5000000");
            }
            fallback_cmd.arg("-analyzeduration").arg("3000000");
            fallback_cmd.arg("-probesize").arg("3000000");
            if ffmpeg_input == clean_source && (clean_source.starts_with("http://") || clean_source.starts_with("https://")) {
                if let Some(ref h) = headers {
                    let mut lines = Vec::new();
                    for (k, v) in h {
                        if !k.is_empty() && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
                            let sanitized = v.replace('\r', "").replace('\n', "");
                            lines.push(format!("{}: {}", k, sanitized));
                        }
                    }
                    if !lines.is_empty() {
                        lines.push(String::new());
                        fallback_cmd.arg("-headers").arg(lines.join("\r\n"));
                    }
                }
            }
            fallback_cmd.arg("-i").arg(&ffmpeg_input);
            fallback_cmd.arg("-ss").arg(format!("{safe_timestamp:.3}"));
            fallback_cmd.arg("-frames:v").arg("1");
            fallback_cmd.arg("-an").arg("-sn");
            fallback_cmd.arg("-vf").arg("scale=320:-2");
            fallback_cmd.arg("-q:v").arg("3");
            fallback_cmd.arg("-f").arg("image2");
            fallback_cmd.arg("-update").arg("1");
            fallback_cmd.arg("-y").arg(&temp_file);

            if let Ok(mut fb_child) = fallback_cmd.spawn() {
                let fb_start = std::time::Instant::now();
                let fb_timeout = std::time::Duration::from_secs(6);
                while fb_start.elapsed() < fb_timeout {
                    match fb_child.try_wait() {
                        Ok(Some(s)) => {
                            finished = s.success();
                            break;
                        }
                        Ok(None) => std::thread::sleep(std::time::Duration::from_millis(25)),
                        Err(_) => {
                            let _ = fb_child.kill();
                            break;
                        }
                    }
                }
                if !finished {
                    let _ = fb_child.kill();
                    let _ = fb_child.wait();
                }
            }
        }

        let mut used_fallback_start_frame = false;
        if (!temp_file.exists() || temp_file.metadata().map(|m| m.len() == 0).unwrap_or(true)) && safe_timestamp > 2.0 {
            let mut start_cmd = std::process::Command::new(&ffmpeg_path);
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                start_cmd.creation_flags(0x08000000);
            }
            if let Some(parent) = ffmpeg_path.parent().filter(|p| !p.as_os_str().is_empty()) {
                start_cmd.current_dir(parent);
                ffmpeg_resolver::prepend_to_path_env(&mut start_cmd, parent);
            }
            start_cmd.arg("-v").arg("error").arg("-nostdin");
            if is_network {
                start_cmd
                    .arg("-rw_timeout")
                    .arg("8000000")
                    .arg("-reconnect")
                    .arg("1")
                    .arg("-reconnect_streamed")
                    .arg("1")
                    .arg("-reconnect_delay_max")
                    .arg("2");
                if ffmpeg_input == clean_source && (clean_source.starts_with("http://") || clean_source.starts_with("https://")) {
                    if let Some(ref h) = headers {
                        let mut lines = Vec::new();
                        for (k, v) in h {
                            if !k.is_empty()
                                && k.chars()
                                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                            {
                                let sanitized = v.replace('\r', "").replace('\n', "");
                                lines.push(format!("{}: {}", k, sanitized));
                            }
                        }
                        if !lines.is_empty() {
                            lines.push(String::new());
                            start_cmd.arg("-headers").arg(lines.join("\r\n"));
                        }
                    }
                }
            }
            start_cmd.arg("-ss").arg("1.000");
            start_cmd.arg("-i").arg(&ffmpeg_input);
            start_cmd.arg("-frames:v").arg("1");
            start_cmd.arg("-an").arg("-sn");
            start_cmd.arg("-vf").arg("scale=320:-2");
            start_cmd.arg("-q:v").arg("3");
            start_cmd.arg("-f").arg("image2");
            start_cmd.arg("-update").arg("1");
            start_cmd.arg("-y").arg(&temp_file);
            if let Ok(mut c) = start_cmd.spawn() {
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(12);
                let mut finished = false;
                while std::time::Instant::now() < deadline {
                    match c.try_wait() {
                        Ok(Some(_)) => {
                            finished = true;
                            break;
                        }
                        Ok(None) => std::thread::sleep(std::time::Duration::from_millis(25)),
                        Err(_) => {
                            let _ = c.kill();
                            break;
                        }
                    }
                }
                if !finished {
                    let _ = c.kill();
                    let _ = c.wait();
                }
            }
            used_fallback_start_frame = temp_file.exists() && temp_file.metadata().map(|m| m.len() > 0).unwrap_or(false);
        }

        if !temp_file.exists() || temp_file.metadata().map(|m| m.len() == 0).unwrap_or(true) {
            let _ = std::fs::remove_file(&temp_file);
            return Err("FFmpeg did not produce a valid thumbnail".to_string());
        }

        if used_fallback_start_frame {
            let encoded = encode_file(&temp_file);
            let _ = std::fs::remove_file(&temp_file);
            return encoded;
        }

        let _ = std::fs::rename(&temp_file, &cache_file)
            .or_else(|_| std::fs::copy(&temp_file, &cache_file).map(|_| ()));
        let _ = std::fs::remove_file(&temp_file);

        // Keep the persistent preview cache bounded.
        if let Ok(entries) = std::fs::read_dir(&cache_dir) {
            let mut files: Vec<_> = entries
                .filter_map(Result::ok)
                .filter_map(|entry| {
                    let path = entry.path();
                    let modified = entry.metadata().ok()?.modified().ok()?;
                    (path.extension().and_then(|value| value.to_str()) == Some("jpg"))
                        .then_some((modified, path))
                })
                .collect();
            if files.len() > 240 {
                files.sort_by_key(|(modified, _)| *modified);
                let remove_count = files.len() - 200;
                for (_, path) in files.into_iter().take(remove_count) {
                    let _ = std::fs::remove_file(path);
                }
            }
        }

        encode_file(&cache_file)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
fn open_external_player(
    url: String,
    player_path: Option<String>,
    headers: Option<HashMap<String, String>>,
) -> Result<(), String> {
    let default_path = if cfg!(target_os = "windows") {
        let primary = r"C:\Program Files\VideoLAN\VLC\vlc.exe";
        let fallback_x86 = r"C:\Program Files (x86)\VideoLAN\VLC\vlc.exe";
        if std::path::Path::new(primary).is_file() {
            primary
        } else if std::path::Path::new(fallback_x86).is_file() {
            fallback_x86
        } else {
            primary
        }
    } else if cfg!(target_os = "macos") {
        "/Applications/VLC.app/Contents/MacOS/VLC"
    } else {
        "/usr/bin/vlc"
    };
    #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
    let mut path = player_path
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| default_path.to_string());

    #[cfg(target_os = "macos")]
    {
        let p = std::path::Path::new(&path);
        if p.is_dir() && path.ends_with(".app") {
            let bundle_bin = p.join("Contents").join("MacOS").join("VLC");
            if bundle_bin.is_file() {
                path = bundle_bin.to_string_lossy().into_owned();
            }
        }
    }

    if !std::path::Path::new(&path).is_file() {
        return Err(format!(
            "VLC was not found at '{}'. Change its path in Settings.",
            path
        ));
    }

    let mut args = vec!["--fullscreen".to_string()];
    if let Some(headers) = headers {
        for (name, value) in headers {
            match name.to_ascii_lowercase().as_str() {
                "user-agent" => {
                    args.push(format!("--http-user-agent={value}"));
                }
                "referer" | "referrer" => {
                    args.push(format!("--http-referrer={value}"));
                }
                _ => {}
            }
        }
    }
    // End of options so stream URLs or filenames cannot inject VLC CLI flags.
    args.push("--".to_string());

    let trimmed_url = url.trim();
    let local_path = std::path::Path::new(trimmed_url);
    if local_path.is_absolute() {
        if !local_path.is_file() {
            return Err(format!(
                "The downloaded media file does not exist: '{}'",
                local_path.display()
            ));
        }
        let canonical_path = std::fs::canonicalize(local_path)
            .map_err(|error| format!("Failed to resolve local media path: {error}"))?;
        // On Windows, canonicalize() produces \\?\C:\... verbatim paths that VLC fails to open.
        #[cfg(target_os = "windows")]
        let resolved_arg = {
            let s = canonical_path.to_string_lossy();
            if let Some(unc) = s.strip_prefix(r"\\?\UNC\") {
                format!(r"\\{unc}")
            } else if let Some(stripped) = s.strip_prefix(r"\\?\") {
                stripped.to_string()
            } else {
                s.into_owned()
            }
        };
        #[cfg(not(target_os = "windows"))]
        let resolved_arg = canonical_path.to_string_lossy().into_owned();
        args.push(resolved_arg);
    } else {
        let lower = trimmed_url.to_ascii_lowercase();
        if !(lower.starts_with("http://")
            || lower.starts_with("https://")
            || lower.starts_with("file://"))
        {
            return Err("Unsupported stream URL scheme for VLC".to_string());
        }
        args.push(trimmed_url.to_string());
    }

    let spawn_vlc = |breakaway: bool| {
        let mut command = std::process::Command::new(&path);
        #[cfg(target_os = "windows")]
        if breakaway {
            use std::os::windows::process::CommandExt;
            // Break away from Vega's Job Object so closing Vega does not kill VLC.
            const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x01000000;
            command.creation_flags(CREATE_BREAKAWAY_FROM_JOB);
        }
        #[cfg(not(target_os = "windows"))]
        let _ = breakaway;
        command.args(&args);
        command.spawn()
    };

    match spawn_vlc(cfg!(target_os = "windows")) {
        Ok(_) => Ok(()),
        #[cfg(target_os = "windows")]
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => spawn_vlc(false)
            .map(|_| ())
            .map_err(|retry_error| format!("Failed to launch VLC: {retry_error}")),
        Err(error) => Err(format!("Failed to launch VLC: {error}")),
    }
}

#[tauri::command]
fn toggle_devtools(window: tauri::WebviewWindow) {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        if window.is_devtools_open() {
            window.close_devtools();
        } else {
            window.open_devtools();
        }
    }

    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = window;
    }
}

#[tauri::command]
fn set_player_fullscreen(window: tauri::WebviewWindow, fullscreen: bool) -> Result<(), String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        #[cfg(target_os = "windows")]
        let was_maximized = window.is_maximized().map_err(|error| error.to_string())?;
        window
            .set_fullscreen(fullscreen)
            .map_err(|error| error.to_string())?;

        #[cfg(target_os = "windows")]
        if fullscreen && was_maximized {
            let hwnd_value = window.hwnd().map_err(|error| error.to_string())?.0 as isize;
            window
                .run_on_main_thread(move || unsafe {
                    let hwnd = HWND(hwnd_value as _);
                    let style = GetWindowLongPtrW(hwnd, GWL_STYLE);

                    // Clear only the native maximized bit without calling
                    // SW_RESTORE, which would visibly shrink the window first.
                    SetWindowLongPtrW(hwnd, GWL_STYLE, style & !(WS_MAXIMIZE.0 as isize));

                    let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
                    let mut monitor_info = MONITORINFO {
                        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                        ..Default::default()
                    };

                    if GetMonitorInfoW(monitor, &mut monitor_info).as_bool() {
                        let bounds = monitor_info.rcMonitor;
                        let _ = SetWindowPos(
                            hwnd,
                            Some(HWND_TOPMOST),
                            bounds.left,
                            bounds.top,
                            bounds.right - bounds.left,
                            bounds.bottom - bounds.top,
                            SWP_FRAMECHANGED | SWP_NOACTIVATE,
                        );
                    }
                })
                .map_err(|error| error.to_string())?;
        }
    }

    #[cfg(any(target_os = "android", target_os = "ios"))]
    let _ = (window, fullscreen);

    Ok(())
}

#[tauri::command]
fn ensure_window_in_work_area(window: tauri::WebviewWindow, maximized: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let hwnd_value = window.hwnd().map_err(|error| error.to_string())?.0 as isize;
        window
            .run_on_main_thread(move || unsafe {
                let hwnd = HWND(hwnd_value as _);
                let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
                let mut monitor_info = MONITORINFO {
                    cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                    ..Default::default()
                };
                let mut window_rect = RECT::default();

                if !GetMonitorInfoW(monitor, &mut monitor_info).as_bool()
                    || GetWindowRect(hwnd, &mut window_rect).is_err()
                {
                    return;
                }

                let work = monitor_info.rcWork;
                let work_width = work.right - work.left;
                let work_height = work.bottom - work.top;
                let (x, y, width, height) = if maximized {
                    (work.left, work.top, work_width, work_height)
                } else {
                    let width = (window_rect.right - window_rect.left)
                        .min(work_width)
                        .max(1);
                    let height = (window_rect.bottom - window_rect.top)
                        .min(work_height)
                        .max(1);
                    let x = window_rect
                        .left
                        .clamp(work.left, work.right.saturating_sub(width));
                    let y = window_rect
                        .top
                        .clamp(work.top, work.bottom.saturating_sub(height));
                    (x, y, width, height)
                };

                let _ = SetWindowPos(
                    hwnd,
                    None,
                    x,
                    y,
                    width,
                    height,
                    SWP_FRAMECHANGED | SWP_NOACTIVATE | SWP_NOZORDER,
                );
            })
            .map_err(|error| error.to_string())?;
    }

    #[cfg(not(target_os = "windows"))]
    let _ = (window, maximized);

    Ok(())
}

/// Lets the mpv plugin find libmpv-2.dll and libmpv-wrapper.dll, which the
/// installer puts in `<install dir>/lib`.
#[cfg(target_os = "windows")]
fn configure_bundled_dll_search_path() {
    use std::os::windows::ffi::OsStrExt;
    use windows::{core::PCWSTR, Win32::System::LibraryLoader::SetDllDirectoryW};

    let Some(lib_dir) = std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(|parent| parent.join("lib")))
        .filter(|path| path.is_dir())
    else {
        return;
    };

    let wide_path: Vec<u16> = lib_dir
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    if let Err(error) = unsafe { SetDllDirectoryW(PCWSTR(wide_path.as_ptr())) } {
        vlog_warn!(
            "[libmpv] Failed to add bundled library directory '{}': {}",
            lib_dir.display(),
            error
        );
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Custom player overlays can temporarily occlude video. WebKit's MSE
    // suspension path can leave GStreamer unable to push subsequent buffers.
    // Keep the media pipeline running under our controls; retain GPU decoding.
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_GST_ALLOW_PLAYBACK_OF_INVISIBLE_VIDEOS").is_none() {
        std::env::set_var("WEBKIT_GST_ALLOW_PLAYBACK_OF_INVISIBLE_VIDEOS", "1");
    }

    // Configure librqbit CORS allowlist before spawning any background threads.
    // Restrict to Tauri app origins and local dev servers rather than allowing every website.
    if std::env::var_os("CORS_ALLOW_REGEXP").is_none() {
        std::env::set_var(
            "CORS_ALLOW_REGEXP",
            r"^(http|https|tauri)://(tauri\.localhost|localhost(:[0-9]+)?|127\.0\.0\.1(:[0-9]+)?)$",
        );
    }

    #[cfg(target_os = "windows")]
    configure_bundled_dll_search_path();

    let local_files = Arc::new(Mutex::new(HashMap::new()));
    // Single instance must be the first plugin. A second launch (for example
    // from a vega:// link) hands its URL to the deep-link plugin of the
    // running app and exits, so focus the existing window.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_deep_link::init());
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let builder = tauri::Builder::default();

    let builder = builder
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_upload::init());

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri_plugin_window_state::Builder::new()
                // Fullscreen belongs to a playback session, not the next launch.
                .with_state_flags(
                    StateFlags::all() & !(StateFlags::DECORATIONS | StateFlags::FULLSCREEN),
                )
                .build(),
        );

    #[cfg(target_os = "windows")]
    let builder = builder.plugin(tauri_plugin_libmpv::init());

    builder
        .manage(ProxyState {
            port: Mutex::new(None),
            local_files: local_files.clone(),
            local_file_order: Mutex::new(VecDeque::new()),
            local_file_refs: Mutex::new(HashMap::new()),
        })
        .manage(download_manager::DownloadState::new())
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                if window.label() == "main" {
                    discord_rpc::shutdown_discord_rpc();
                    stream_server::kill_all_active_sessions();
                    media_probe::cancel_all_active_extractions();
                    tauri::async_runtime::block_on(proxy_manager::stop_all_proxies());
                    #[cfg(not(any(target_os = "android", target_os = "ios")))]
                    tauri::async_runtime::block_on(sync_lan::shutdown_lan_sync_server());
                    tauri::async_runtime::block_on(
                        window.app_handle().state::<torrent::TorrentManager>().shutdown(),
                    );
                }
            }
        })
        .setup(|app| {
            ffmpeg_resolver::init_resource_dir(app.path().resource_dir()?);
            if let Ok(dir) = app.path().app_log_dir() {
                app_log::init(dir);
            }
            app_log::record(
                app_log::Level::Info,
                "Vega",
                &format!("Started Vega {}", app.package_info().version),
            );
            process_guard::init_process_guard();
            for (tool, result) in [
                ("FFmpeg", ffmpeg_resolver::get_ffmpeg_path()),
                ("FFprobe", ffmpeg_resolver::get_ffprobe_path()),
            ] {
                match result {
                    Ok(path) => app_log::record(
                        app_log::Level::Info,
                        "media_tools",
                        &format!("{}: {}", tool, path.display()),
                    ),
                    Err(error) => vlog_warn!("[media_tools] {}: {}", tool, error),
                }
            }

            // Installers register vega:// on Windows and Linux. This also
            // covers dev runs and portable copies. macOS uses Info.plist.
            #[cfg(any(target_os = "windows", target_os = "linux"))]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                if let Err(e) = app.deep_link().register_all() {
                    vlog_warn!("[deep_link] Failed to register vega:// scheme: {}", e);
                }
            }

            #[cfg(target_os = "windows")]
            if let Some(window) = app.get_webview_window("main") {
                window.set_decorations(false)?;
            }

            #[cfg(not(any(target_os = "windows", target_os = "android", target_os = "ios")))]
            if let Some(window) = app.get_webview_window("main") {
                window.set_decorations(true)?;
            }

            // Launch with --devtools (or VEGA_DEVTOOLS=1) to open the inspector
            // when the UI is too broken to reach the settings toggle.
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            if std::env::args().any(|a| a == "--devtools")
                || std::env::var_os("VEGA_DEVTOOLS").is_some()
            {
                if let Some(window) = app.get_webview_window("main") {
                    window.open_devtools();
                }
            }

            let app_handle = app.handle().clone();
            let app_handle_for_server = app_handle.clone();
            tauri::async_runtime::spawn(async move {
                vlog_debug!("[stream_proxy] Starting proxy server...");
                match stream_server::start_server(local_files, Some(app_handle_for_server)).await {
                    Ok(port) => {
                        vlog_debug!("[stream_proxy] Server started on port {}", port);
                        let state: tauri::State<ProxyState> = app_handle.state();
                        *state.port.lock().unwrap() = Some(port);
                    }
                    Err(e) => {
                        vlog_warn!("[stream_proxy] Failed to start server: {}", e);
                    }
                }
            });

            let torrent_cache_dir = app
                .path()
                .app_cache_dir()
                .unwrap_or_else(|_| std::env::temp_dir())
                .join("vega-torrents");
            app.manage(torrent::TorrentManager::new(torrent_cache_dir));

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            greet,
            restart_app,
            app_log::log_write_batch,
            app_log::log_set_detailed,
            app_log::log_clear,
            app_log::log_export,
            get_stream_proxy_port,
            get_local_stream_url,
            register_local_stream_file,
            unregister_local_stream_file,
            generate_video_thumbnail,
            local_content::list_local_directory,
            local_content::check_local_paths,
            local_content::delete_local_video_file,
            get_torrent_api_port,
            set_torrent_config,
            download_manager::start_download,
            download_manager::pause_download,
            download_manager::cancel_download,
            download_manager::save_subtitle,
            download_manager::list_download_subtitles,
            cookie_manager::get_cookies_for_url,
            cookie_manager::clear_cookies_for_url,
            cookie_manager::clear_webview_data,
            cookie_manager::waf_eval,
            open_external_player,
            toggle_devtools,
            set_player_fullscreen,
            ensure_window_in_work_area,
            doh_client::doh_fetch,
            stream_server::set_stream_doh,
            sync_manifest::read_sync_manifests,
            sync_manifest::write_sync_manifest,
            sync_manifest::resolve_sync_media_path,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_history_baseline::replace_sync_history_baseline,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_history_baseline::read_sync_history_baseline_page,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_get_meta,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_get_counts,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_get_migration_state,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_upsert_history,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_upsert_history_and_progress,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_delete_history,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_hide_history,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_hide_title,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_upsert_progress,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_clear_progress,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_upsert_watchlist,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_delete_watchlist,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_upsert_collection,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_delete_collection,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_add_membership,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_remove_membership,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_upsert_asset,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_upsert_asset_and_local_file,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_delete_asset,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_upsert_local_file,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_remove_local_file,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_upsert_feed_catalog,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_delete_feed_catalog,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_upsert_feed_settings,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_read_feed_catalogs,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_read_feed_settings,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_upsert_provider_state,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_read_provider_sources,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_read_provider_states,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_list_rejected_ops,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_clear_rejected_ops,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_read_dirty_hydration_categories,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_mark_category_hydrated,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_count_pending_changes,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_read_clear_markers,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_read_progress_updated_since,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_upsert_local_locators,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_get_local_locators,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_get_meta_value,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_set_meta_value,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_touch_device_sync,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_set_device_asset_share_mode,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_set_peer_shared_asset,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_list_peer_shared_assets,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_read_history_page,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_read_continue_watching,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_read_watchlist_page,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_read_collections,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_read_progress_for_keys,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_read_progress_page,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_read_assets_page,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_read_changes_since,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_read_snapshot_page,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_apply_remote_changes,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_update_peer_ack,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_compact_changes,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_commit_migration_batch,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_finalize_migration,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_upsert_device,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_get_device,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_list_devices,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_remove_device,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_touch_device_contact,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_get_peer_state,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_set_peer_receive_state,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_export_backup_rows,
            sync_store::sync_v2_reset_for_backup_restore,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_erase_all_data,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_get_asset_with_local_file,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_list_subtitles_for_asset,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_find_local_file_by_digest,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_update_asset_local_digest,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_upsert_transfer,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_get_transfer,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_list_transfers,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_delete_transfer,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_record_verified_range,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_list_verified_ranges,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_clear_verified_ranges,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_add_network_usage,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_store::sync_v2_list_network_usage,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_lan::sync_v2_lan_start,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_lan::sync_v2_lan_stop,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_lan::sync_v2_lan_status,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_lan::sync_v2_lan_create_pairing_invite,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_lan::sync_v2_lan_list_pending_pairings,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_lan::sync_v2_lan_approve_pairing,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_lan::sync_v2_lan_reject_pairing,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_lan::sync_v2_lan_unpair_device,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_lan::sync_v2_lan_update_device_categories,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_lan::sync_v2_lan_set_categories,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_lan::sync_v2_lan_set_download_root,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_lan::sync_v2_lan_cancel_transfer,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_lan::sync_v2_lan_get_p2p_room_descriptor,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_lan::sync_v2_lan_set_internet_enabled,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            sync_lan::sync_v2_lan_dispatch_p2p,
            tracker_credentials::read_tracker_credential,
            tracker_credentials::write_tracker_credential,
            tracker_credentials::delete_tracker_credential,
            discord_rpc::discord_set_activity,
            discord_rpc::discord_clear_activity,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            anime_mapping::anime_mapping_status,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            anime_mapping::refresh_anime_mapping,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            anime_mapping::clear_anime_mapping,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            anime_mapping::anime_mapping_rows,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            anime_mapping::anime_mapping_tmdb_id,
            probe_media_info,
            extract_subtitles,
            extract_subtitle_window,
            cancel_subtitle_extractions,
            get_seek_keyframe,
            proxy_manager::start_byedpi,
            proxy_manager::stop_byedpi,
            proxy_manager::get_byedpi_status,
            proxy_manager::start_warp,
            proxy_manager::stop_warp,
            proxy_manager::get_warp_status,
            proxy_manager::get_active_proxy_status
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                discord_rpc::shutdown_discord_rpc();
                stream_server::kill_all_active_sessions();
                media_probe::cancel_all_active_extractions();
                tauri::async_runtime::block_on(proxy_manager::stop_all_proxies());
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                tauri::async_runtime::block_on(sync_lan::shutdown_lan_sync_server());
                tauri::async_runtime::block_on(
                    app_handle.state::<torrent::TorrentManager>().shutdown(),
                );
            }
        });
}

#[cfg(all(test, not(any(target_os = "android", target_os = "ios"))))]
mod local_registry_tests {
    use super::*;

    #[test]
    fn token_survives_until_last_registration_is_released() {
        let mut files = HashMap::new();
        let mut order = VecDeque::new();
        let mut refs: HashMap<String, usize> = HashMap::new();
        let token = register_local_file_token(&mut files, &mut order, "/m/a.mkv".into());
        *refs.entry(token.clone()).or_insert(0) += 1;
        let again = register_local_file_token(&mut files, &mut order, "/m/a.mkv".into());
        *refs.entry(again.clone()).or_insert(0) += 1;
        assert_eq!(token, again);
        assert!(!release_local_file_ref(&mut files, &mut order, &mut refs, &token));
        assert!(files.contains_key(&token));
        assert!(release_local_file_ref(&mut files, &mut order, &mut refs, &token));
        assert!(!files.contains_key(&token));
        assert!(order.is_empty());
    }

    #[test]
    fn reuses_token_for_same_path_and_evicts_oldest() {
        let mut files = HashMap::new();
        let mut order = VecDeque::new();
        let first = register_local_file_token(&mut files, &mut order, "/m/0.mkv".into());
        assert_eq!(register_local_file_token(&mut files, &mut order, "/m/0.mkv".into()), first);
        assert_eq!(files.len(), 1);
        let second = register_local_file_token(&mut files, &mut order, "/m/1.mkv".into());
        for i in 2..MAX_LOCAL_FILE_TOKENS {
            register_local_file_token(&mut files, &mut order, format!("/m/{i}.mkv").into());
        }
        assert_eq!(files.len(), MAX_LOCAL_FILE_TOKENS);
        // Re-registering refreshes recency, so `second` becomes the oldest.
        assert_eq!(register_local_file_token(&mut files, &mut order, "/m/0.mkv".into()), first);
        register_local_file_token(&mut files, &mut order, "/m/new.mkv".into());
        assert_eq!(files.len(), MAX_LOCAL_FILE_TOKENS);
        assert!(files.contains_key(&first));
        assert!(!files.contains_key(&second));
    }

    #[test]
    fn extracts_token_from_url_forms() {
        assert_eq!(local_file_token_from_input("abc"), "abc");
        assert_eq!(local_file_token_from_input("local://abc/x.mkv"), "abc");
        assert_eq!(local_file_token_from_input("http://127.0.0.1:9000/local/abc/x.mkv"), "abc");
    }

    #[test]
    fn local_stream_allowlist_requires_regular_files() {
        let dir = tempfile::tempdir().unwrap();
        let media = dir.path().join("a.m2ts");
        let bare = dir.path().join("noext");
        let bad = dir.path().join("a.exe");
        for p in [&media, &bare, &bad] {
            std::fs::write(p, b"x").unwrap();
        }
        assert!(stream_server::is_allowed_local_stream_file(&media));
        assert!(stream_server::is_allowed_local_stream_file(&bare));
        assert!(!stream_server::is_allowed_local_stream_file(&bad));
        assert!(!stream_server::is_allowed_local_stream_file(dir.path()));
    }
}
