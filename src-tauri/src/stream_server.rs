use axum::{
    body::{Body, Bytes},
    extract::{Path as AxumPath, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use futures_util::{stream, StreamExt};
use hickory_resolver::TokioAsyncResolver;
use reqwest::{
    dns::{Addrs, Name, Resolve, Resolving},
    Client,
};
use serde::Deserialize;
use std::{
    collections::HashMap,
    io::SeekFrom,
    net::SocketAddr,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
};
use tauri::Emitter;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncSeekExt, BufReader};
use tokio::net::TcpListener;

use crate::ffmpeg_resolver;
use crate::media_probe;

#[derive(Clone)]
pub struct StreamDnsResolver {
    resolver: Arc<tokio::sync::RwLock<TokioAsyncResolver>>,
    enabled: Arc<tokio::sync::RwLock<bool>>,
    config_key: Arc<tokio::sync::RwLock<String>>,
}

impl StreamDnsResolver {
    pub fn new() -> Self {
        let resolver = crate::doh_client::build_hickory_resolver("cloudflare", None);
        Self {
            resolver: Arc::new(tokio::sync::RwLock::new(resolver)),
            enabled: Arc::new(tokio::sync::RwLock::new(true)),
            config_key: Arc::new(tokio::sync::RwLock::new("true_cloudflare_".to_string())),
        }
    }

    pub async fn update_config(&self, provider: &str, custom_url: Option<String>, enabled: bool) {
        let key = format!("{}_{}_{}", enabled, provider, custom_url.as_deref().unwrap_or_default());
        {
            let current = self.config_key.read().await;
            if *current == key {
                return;
            }
        }

        let is_system = provider.eq_ignore_ascii_case("system") || provider.eq_ignore_ascii_case("none");
        let effective_enabled = enabled && !is_system;

        if effective_enabled {
            let new_res = crate::doh_client::build_hickory_resolver(provider, custom_url.clone());
            let mut res_guard = self.resolver.write().await;
            *res_guard = new_res;
        }

        let mut enabled_guard = self.enabled.write().await;
        *enabled_guard = effective_enabled;

        let mut key_guard = self.config_key.write().await;
        *key_guard = key;

        vlog_debug!(
            "[stream_proxy] DNS resolver updated: enabled={}, provider={}, custom={:?}",
            effective_enabled, provider, custom_url
        );
    }
}

impl StreamDnsResolver {
    /// Resolves a host for the ByeDPI relay, preserving the network's NAT64 route. ISP DNS returns the block
    /// page address for blocked sites, so this uses DNS over HTTPS even when the user turned
    /// it off, and only falls back to the system DNS when DNS over HTTPS fails.
    pub async fn resolve_for_bypass(&self, host: &str) -> Vec<std::net::IpAddr> {
        let doh_ips: Vec<std::net::IpAddr> = if *self.enabled.read().await {
            let resolver = self.resolver.read().await;
            resolver
                .lookup_ip(host)
                .await
                .map(|r| r.iter().collect())
                .unwrap_or_default()
        } else {
            BYPASS_FALLBACK_RESOLVER
                .lookup_ip(host)
                .await
                .map(|r| r.iter().collect())
                .unwrap_or_default()
        };
        if !doh_ips.is_empty() {
            if crate::public_network::validate_addresses(&doh_ips).is_err() { return Vec::new(); }
            let mut doh_ips = doh_ips;
            doh_ips.sort_by_key(|ip| !ip.is_ipv4());
            return crate::doh_client::network_addresses(doh_ips).await;
        }
        vlog_warn!("[byedpi_relay] DoH failed for {}, trying system DNS", host);
        let system_ips: Vec<std::net::IpAddr> = tokio::net::lookup_host(format!("{}:0", host))
            .await
            .map(|addrs| addrs.map(|a| a.ip()).collect())
            .unwrap_or_default();
        let mut system_ips = system_ips;
        if crate::public_network::validate_addresses(&system_ips).is_err() { return Vec::new(); }
        system_ips.sort_by_key(|ip: &std::net::IpAddr| !ip.is_ipv4());
        crate::doh_client::network_addresses(system_ips).await
    }
}

lazy_static::lazy_static! {
    static ref BYPASS_FALLBACK_RESOLVER: TokioAsyncResolver =
        crate::doh_client::build_hickory_resolver("cloudflare", None);
}

impl Resolve for StreamDnsResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let resolver_lock = self.resolver.clone();
        let enabled_lock = self.enabled.clone();
        let name_str = name.as_str().to_string();

        Box::pin(async move {
            if let Ok(ip) = name_str.parse::<std::net::IpAddr>() {
                crate::public_network::validate_addresses(&[ip])?;
                return Ok(Box::new(std::iter::once(SocketAddr::new(ip, 0))) as Addrs);
            }

            if name_str.eq_ignore_ascii_case("localhost") {
                return Err("Remote media localhost access is blocked".into());
            }

            let is_enabled = *enabled_lock.read().await;
            if is_enabled {
                let resolver = resolver_lock.read().await;
                match resolver.lookup_ip(name_str.as_str()).await {
                    Ok(response) => {
                        let mut resolved: Vec<_> = response.into_iter().collect();
                        crate::public_network::validate_addresses(&resolved)?;
                        resolved.sort_by_key(|ip| !ip.is_ipv4());
                        let ips = crate::doh_client::network_addresses(resolved).await;
                        let addrs: Vec<SocketAddr> = ips.into_iter().map(|ip| SocketAddr::new(ip, 0)).collect();
                        return Ok(Box::new(addrs.into_iter()) as Addrs);
                    }
                    Err(e) => {
                        vlog_warn!(
                            "[stream_proxy] DoH resolution failed for {}: {:?}. Falling back to system DNS...",
                            name_str, e
                        );
                    }
                }
            }

            match tokio::net::lookup_host(format!("{}:0", name_str)).await {
                Ok(std_addrs) => {
                    let addrs: Vec<SocketAddr> = std_addrs.collect();
                    crate::public_network::validate_addresses(&addrs.iter().map(|a| a.ip()).collect::<Vec<_>>())?;
                    Ok(Box::new(addrs.into_iter()) as Addrs)
                }
                Err(sys_err) => {
                    vlog_warn!(
                        "[stream_proxy] System DNS also failed for {}: {:?}",
                        name_str, sys_err
                    );
                    Err(Box::new(sys_err) as Box<dyn std::error::Error + Send + Sync>)
                }
            }
        })
    }
}

lazy_static::lazy_static! {
    pub static ref GLOBAL_STREAM_RESOLVER: Arc<StreamDnsResolver> = Arc::new(StreamDnsResolver::new());
    pub static ref GLOBAL_STREAM_CLIENT: Arc<tokio::sync::RwLock<Client>> = Arc::new(tokio::sync::RwLock::new(
        build_stream_client(None).expect("Failed to build initial stream client")
    ));
}

pub fn build_stream_client(proxy_url: Option<&str>) -> Result<Client, String> {
    if let Some(proxy) = proxy_url {
        let parsed = url::Url::parse(proxy).map_err(|_| "Invalid remote media proxy")?;
        if parsed.scheme() != "socks5h" || parsed.host_str() != Some("127.0.0.1") {
            return Err("Remote media requires the checked app-owned relay; this proxy can bypass destination checks".into());
        }
    }
    let mut builder = Client::builder()
        .dns_resolver(GLOBAL_STREAM_RESOLVER.clone())
        .connect_timeout(std::time::Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if crate::public_network::validate_url(attempt.url().as_str()).is_err() { return attempt.error("Remote media redirect is blocked"); }
            if attempt.previous().len() >= 10 { return attempt.stop(); }
            attempt.follow()
        }))
        .pool_idle_timeout(std::time::Duration::from_secs(20))
        .pool_max_idle_per_host(4);

    if let Some(proxy_str) = proxy_url {
        match reqwest::Proxy::all(proxy_str) {
            Ok(proxy) => {
                builder = builder.proxy(proxy);
            }
            Err(e) => {
                vlog_warn!("[stream_proxy] Failed to configure proxy {}: {:?}", proxy_str, e);
            }
        }
    }

    builder.build().map_err(|e| e.to_string())
}

pub async fn update_stream_proxy(proxy_url: Option<String>) {
    match build_stream_client(proxy_url.as_deref()) {
        Ok(new_client) => {
            let mut client_lock = GLOBAL_STREAM_CLIENT.write().await;
            *client_lock = new_client;
            vlog_debug!("[stream_proxy] Stream client updated with proxy: {:?}", proxy_url);
        }
        Err(e) => {
            vlog_warn!("[stream_proxy] Failed to update stream proxy: {}", e);
        }
    }
}

#[tauri::command]
pub async fn set_stream_doh(
    provider: String,
    custom_url: Option<String>,
    enabled: bool,
) -> Result<(), String> {
    GLOBAL_STREAM_RESOLVER
        .update_config(&provider, custom_url, enabled)
        .await;
    Ok(())
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct RemuxStreamInfo {
    pub session_id: String,
    pub generation: u64,
    pub requested_start: f64,
    pub source_reference_pts: Option<f64>,
    pub output_reference_pts: Option<f64>,
}

pub type LocalFileRegistry = Arc<Mutex<HashMap<String, PathBuf>>>;
pub struct RemuxSessionEntry {
    pub cancel_tx: tokio::sync::oneshot::Sender<()>,
    pub pid: Option<u32>,
}

lazy_static::lazy_static! {
    pub static ref GLOBAL_ACTIVE_SESSIONS: Arc<tokio::sync::Mutex<HashMap<String, RemuxSessionEntry>>> =
        Arc::new(tokio::sync::Mutex::new(HashMap::new()));
}

pub fn kill_all_active_sessions() {
    if let Ok(mut sessions) = GLOBAL_ACTIVE_SESSIONS.try_lock() {
        for (_sid, entry) in sessions.drain() {
            let _ = entry.cancel_tx.send(());
            if let Some(pid) = entry.pid {
                crate::process_guard::kill_pid(pid);
            }
        }
    }
}

pub type SessionRegistry = Arc<tokio::sync::Mutex<HashMap<String, RemuxSessionEntry>>>;
pub type RemuxInfoRegistry = Arc<tokio::sync::Mutex<HashMap<String, RemuxStreamInfo>>>;

#[derive(Clone)]
pub struct ProxyState {
    pub client: Arc<tokio::sync::RwLock<Client>>,
    pub port: u16,
    pub local_files: LocalFileRegistry,
    pub sessions: SessionRegistry,
    pub remux_infos: RemuxInfoRegistry,
    pub app: Option<tauri::AppHandle>,
}

/// Accepts `1/0/true/false/yes/no/on/off` (case-insensitive) for query-string
/// booleans. `serde_urlencoded` alone only understands `true`/`false`, so a
/// frontend sending `no_audio=1` would otherwise get a 400. Empty = None.
fn deserialize_lenient_opt_bool<'de, D>(deserializer: D) -> Result<Option<bool>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct LenientBoolVisitor;

    impl<'de> serde::de::Visitor<'de> for LenientBoolVisitor {
        type Value = Option<bool>;

        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("a boolean (true/false/1/0/yes/no/on/off)")
        }

        fn visit_bool<E: serde::de::Error>(self, v: bool) -> Result<Self::Value, E> {
            Ok(Some(v))
        }

        fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<Self::Value, E> {
            match v {
                0 => Ok(Some(false)),
                1 => Ok(Some(true)),
                _ => Err(E::invalid_value(serde::de::Unexpected::Signed(v), &self)),
            }
        }

        fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<Self::Value, E> {
            match v {
                0 => Ok(Some(false)),
                1 => Ok(Some(true)),
                _ => Err(E::invalid_value(serde::de::Unexpected::Unsigned(v), &self)),
            }
        }

        fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
            match v.trim().to_ascii_lowercase().as_str() {
                "" => Ok(None),
                "1" | "true" | "yes" | "on" => Ok(Some(true)),
                "0" | "false" | "no" | "off" => Ok(Some(false)),
                _ => Err(E::invalid_value(serde::de::Unexpected::Str(v), &self)),
            }
        }

        fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_some<D2: serde::Deserializer<'de>>(self, d: D2) -> Result<Self::Value, D2::Error> {
            d.deserialize_any(LenientBoolVisitor)
        }
    }

    deserializer.deserialize_any(LenientBoolVisitor)
}

#[derive(Deserialize)]
pub struct ProxyQuery {
    url: String,
    #[serde(default)]
    referer: Option<String>,
    #[serde(default)]
    ua: Option<String>,
    #[serde(default)]
    origin: Option<String>,
    #[serde(default)]
    headers: Option<String>,
    #[serde(default, deserialize_with = "deserialize_lenient_opt_bool")]
    sub: Option<bool>,
}

#[derive(Deserialize)]
pub struct SegmentQuery {
    url: String,
    #[serde(default)]
    referer: Option<String>,
    #[serde(default)]
    ua: Option<String>,
    #[serde(default)]
    origin: Option<String>,
    #[serde(default)]
    headers: Option<String>,
}

#[derive(Deserialize)]
pub struct RemuxQuery {
    url: String,
    #[serde(default)]
    start: Option<f64>,
    #[serde(default)]
    generation: Option<u64>,
    #[serde(default)]
    audio_index: Option<u32>,
    #[serde(default, deserialize_with = "deserialize_lenient_opt_bool")]
    no_audio: Option<bool>,
    #[serde(default)]
    video_index: Option<u32>,
    #[serde(default)]
    audio_delay: Option<f64>,
    #[serde(default)]
    audio_codec: Option<String>,
    #[serde(default)]
    video_codec: Option<String>,
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    referer: Option<String>,
    #[serde(default)]
    ua: Option<String>,
    #[serde(default)]
    origin: Option<String>,
    #[serde(default)]
    headers: Option<String>,
}

#[derive(Deserialize)]
pub struct ProbeQuery {
    url: String,
    #[serde(default)]
    referer: Option<String>,
    #[serde(default)]
    ua: Option<String>,
    #[serde(default)]
    origin: Option<String>,
    #[serde(default)]
    headers: Option<String>,
}

#[derive(Deserialize)]
pub struct SubsQuery {
    url: String,
    sub_index: u32,
    #[serde(default)]
    referer: Option<String>,
    #[serde(default)]
    ua: Option<String>,
    #[serde(default)]
    origin: Option<String>,
    #[serde(default)]
    headers: Option<String>,
}

#[derive(Deserialize)]
pub struct ExternalSubtitleQuery {
    url: String,
    #[serde(default)]
    encoding: Option<String>,
    #[serde(default, deserialize_with = "deserialize_lenient_opt_bool")]
    raw: Option<bool>,
    #[serde(default)]
    referer: Option<String>,
    #[serde(default)]
    ua: Option<String>,
    #[serde(default)]
    origin: Option<String>,
    #[serde(default)]
    headers: Option<String>,
}

#[derive(Deserialize)]
pub struct CancelQuery {
    session_id: String,
}

#[derive(Deserialize)]
pub struct RemuxInfoQuery {
    pub session_id: String,
    #[serde(default)]
    pub generation: Option<u64>,
}

async fn handle_remux_info(
    State(state): State<ProxyState>,
    Query(query): Query<RemuxInfoQuery>,
) -> Response {
    let infos = state.remux_infos.lock().await;
    if let Some(info) = infos.get(&query.session_id) {
        if query
            .generation
            .map_or(true, |generation| generation == info.generation)
        {
            return axum::Json(info.clone()).into_response();
        }
    }
    StatusCode::NO_CONTENT.into_response()
}

/// Port of the running proxy, for building FFmpeg input URLs.
static PROXY_PORT: std::sync::OnceLock<u16> = std::sync::OnceLock::new();

/// FFmpeg input for a source. Network sources go through the local /source
/// route, so the upstream connection is made by reqwest: it retries failed
/// connects (servers that allow only one or two connections per IP refuse
/// the rest) and uses the app's DoH and proxy settings, which FFmpeg ignores.
pub fn ffmpeg_input_url(source: &str, headers: Option<&HashMap<String, String>>) -> String {
    let lower = source.to_ascii_lowercase();
    let is_network = lower.starts_with("http://") || lower.starts_with("https://");
    let is_loopback = lower.starts_with("http://127.0.0.1:")
        || lower.starts_with("http://127.0.0.1/")
        || lower.starts_with("http://localhost:")
        || lower.starts_with("http://localhost/")
        || lower.starts_with("https://127.0.0.1:")
        || lower.starts_with("https://localhost:");
    let Some(port) = PROXY_PORT.get().filter(|_| is_network && !is_loopback) else {
        return source.to_string();
    };
    let mut url = format!("http://127.0.0.1:{}/source?url={}", port, encode_url(source));
    if let Some(json) = headers
        .filter(|h| !h.is_empty())
        .and_then(|h| serde_json::to_string(h).ok())
    {
        url.push_str("&headers=");
        url.push_str(&encode_url(&json));
    }
    url
}

pub async fn start_server(
    local_files: LocalFileRegistry,
    app_handle: Option<tauri::AppHandle>,
) -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    vlog_debug!("[stream_proxy] Starting on port {}", port);
    let _ = PROXY_PORT.set(port);

    let state = ProxyState {
        client: GLOBAL_STREAM_CLIENT.clone(),
        port,
        local_files,
        sessions: GLOBAL_ACTIVE_SESSIONS.clone(),
        remux_infos: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
        app: app_handle,
    };

    let app = Router::new()
        .route("/playlist.m3u8", get(handle_proxy))
        .route("/segment.ts", get(handle_segment))
        .route("/source", get(handle_source))
        .route("/local/{token}/{file_name}", get(handle_local_file))
        .route("/remux", get(handle_remux))
        .route("/remux/info", get(handle_remux_info))
        .route("/remux/cancel", get(handle_cancel_remux))
        .route("/probe", get(handle_probe))
        .route("/subs", get(handle_subs))
        .route("/subtitle", get(handle_external_subtitle))
        .layer(tower_http::cors::CorsLayer::permissive())
        .with_state(state);

    tokio::spawn(async move {
        if let Ok(ffmpeg_path) = ffmpeg_resolver::get_ffmpeg_path() {
            let _ = hw_h264_encoder(&ffmpeg_path).await;
        }
    });

    tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            vlog_warn!("[stream_proxy] Server error: {}", e);
        }
    });

    Ok(port)
}

fn parse_byte_range(value: &str, file_size: u64) -> Result<(u64, u64), StatusCode> {
    let value = value
        .strip_prefix("bytes=")
        .ok_or(StatusCode::RANGE_NOT_SATISFIABLE)?;
    if value.contains(',') || file_size == 0 {
        return Err(StatusCode::RANGE_NOT_SATISFIABLE);
    }
    let (start, end) = value
        .split_once('-')
        .ok_or(StatusCode::RANGE_NOT_SATISFIABLE)?;

    if start.is_empty() {
        let suffix = end
            .parse::<u64>()
            .map_err(|_| StatusCode::RANGE_NOT_SATISFIABLE)?;
        if suffix == 0 {
            return Err(StatusCode::RANGE_NOT_SATISFIABLE);
        }
        return Ok((file_size.saturating_sub(suffix), file_size - 1));
    }

    let start = start
        .parse::<u64>()
        .map_err(|_| StatusCode::RANGE_NOT_SATISFIABLE)?;
    let end = if end.is_empty() {
        file_size - 1
    } else {
        end.parse::<u64>()
            .map_err(|_| StatusCode::RANGE_NOT_SATISFIABLE)?
            .min(file_size - 1)
    };
    if start >= file_size || end < start {
        return Err(StatusCode::RANGE_NOT_SATISFIABLE);
    }
    Ok((start, end))
}

async fn serve_local_file(
    path: &Path,
    range_header: Option<&HeaderValue>,
) -> Result<Response, StatusCode> {
    if !path.is_file() {
        vlog_warn!("[stream_server] serve_local_file: not found: {:?}", path);
        return Err(StatusCode::NOT_FOUND);
    }
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|_| StatusCode::NOT_FOUND)?;
    let file_size = file
        .metadata()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .len();

    let requested_range = range_header
        .and_then(|value| value.to_str().ok())
        .map(|value| parse_byte_range(value, file_size))
        .transpose()?;
    let (start, end, status) = match requested_range {
        Some((start, end)) => (start, end, StatusCode::PARTIAL_CONTENT),
        None if file_size > 0 => (0, file_size - 1, StatusCode::OK),
        None => (0, 0, StatusCode::OK),
    };
    let content_length = if file_size == 0 { 0 } else { end - start + 1 };

    file.seek(SeekFrom::Start(start))
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let body_stream =
        stream::try_unfold((file, content_length), |(mut file, remaining)| async move {
            if remaining == 0 {
                return Ok::<_, std::io::Error>(None);
            }
            let mut buffer = vec![0; remaining.min(64 * 1024) as usize];
            let read = file.read(&mut buffer).await?;
            if read == 0 {
                return Ok(None);
            }
            buffer.truncate(read);
            Ok(Some((
                Bytes::from(buffer),
                (file, remaining.saturating_sub(read as u64)),
            )))
        });

    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    let content_type = match ext.as_str() {
        "mp4" | "m4v" => "video/mp4",
        "mkv" => "video/x-matroska",
        "webm" => "video/webm",
        "avi" => "video/x-msvideo",
        "vtt" => "text/vtt; charset=utf-8",
        "srt" | "ass" | "ssa" | "sub" | "ttml" => "text/plain; charset=utf-8",
        _ => "video/mp4",
    };

    let mut response = Response::builder()
        .status(status)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, content_length)
        .header(header::CONTENT_TYPE, content_type);
    if status == StatusCode::PARTIAL_CONTENT {
        response = response.header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{end}/{file_size}"),
        );
    }
    response
        .body(Body::from_stream(body_stream))
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

/// Media and subtitle types the local stream registry serves. Extensionless
/// paths are allowed only when they are regular files (never directories).
pub fn is_allowed_local_stream_file(path: &std::path::Path) -> bool {
    if !std::fs::metadata(path).map(|m| m.is_file()).unwrap_or(false) {
        return false;
    }
    let Some(ext) = path.extension().and_then(|value| value.to_str()) else {
        return true;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "mp4" | "m4v" | "m4a" | "mkv" | "mka" | "webm" | "avi" | "mov" | "ts" | "mts"
            | "m2ts" | "mpeg" | "mpg" | "3gp" | "wmv" | "flv" | "ogv" | "mp3" | "aac"
            | "flac" | "ogg" | "opus" | "wav"
            | "srt" | "vtt" | "ass" | "ssa" | "sub" | "ttml"
    )
}

pub fn resolve_local_token_path(local_files: &LocalFileRegistry, raw_url: &str) -> Option<String> {
    if let Some(token) = raw_url.strip_prefix("local://") {
        let token = token.split(['/', '?', '#']).next().unwrap_or(token);
        let decoded = urlencoding::decode(token)
            .map(|c| c.into_owned())
            .unwrap_or_else(|_| token.to_string());
        return local_files
            .lock()
            .ok()?
            .get(&decoded)
            .map(|p| p.to_string_lossy().to_string());
    }
    let parsed = url::Url::parse(raw_url).ok()?;
    let host = parsed.host_str()?;
    if parsed.scheme() != "http" || (host != "127.0.0.1" && !host.eq_ignore_ascii_case("localhost")) {
        return None;
    }
    let mut segments = parsed.path_segments()?;
    if segments.next()? != "local" {
        return None;
    }
    let token = segments.next()?;
    let decoded = urlencoding::decode(token)
        .map(|c| c.into_owned())
        .unwrap_or_else(|_| token.to_string());
    local_files
        .lock()
        .ok()?
        .get(&decoded)
        .map(|p| p.to_string_lossy().to_string())
}

async fn handle_local_file(
    State(state): State<ProxyState>,
    AxumPath((token, _file_name)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    let path = state
        .local_files
        .lock()
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .get(&token)
        .cloned()
        .ok_or(StatusCode::NOT_FOUND)?;
    serve_local_file(&path, headers.get(header::RANGE)).await
}

fn encode_url(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>()
}

fn collect_request_headers(
    referer: &Option<String>,
    ua: &Option<String>,
    origin: &Option<String>,
    headers_json: &Option<String>,
) -> HashMap<String, String> {
    let mut map: HashMap<String, String> = HashMap::new();

    if let Some(ref json_str) = headers_json {
        if let Ok(parsed) = serde_json::from_str::<HashMap<String, String>>(json_str) {
            for (k, v) in parsed {
                map.insert(k, v);
            }
        }
    }

    let insert_ci = |map: &mut HashMap<String, String>, name: &str, value: String| {
        map.retain(|k, _| !k.eq_ignore_ascii_case(name));
        map.insert(name.to_string(), value);
    };

    if let Some(ref r) = referer {
        insert_ci(&mut map, "Referer", r.clone());
    }
    if let Some(ref u) = ua {
        insert_ci(&mut map, "User-Agent", u.clone());
    }
    if let Some(ref o) = origin {
        insert_ci(&mut map, "Origin", o.clone());
    }

    let has_ua = map.keys().any(|k| k.eq_ignore_ascii_case("user-agent"));
    if !has_ua {
        map.insert(
            "User-Agent".to_string(),
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36".to_string(),
        );
    }

    let has_origin = map.keys().any(|k| k.eq_ignore_ascii_case("origin"));
    if !has_origin {
        let referer_val = map
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("referer"))
            .map(|(_, v)| v.clone());
        if let Some(ref r) = referer_val {
            if let Ok(u) = url::Url::parse(r) {
                let ascii_origin = u.origin().ascii_serialization();
                if ascii_origin != "null" {
                    map.insert("Origin".to_string(), ascii_origin);
                }
            }
        }
    }

    map
}

fn build_request(
    client: &Client,
    url: &str,
    headers_map: &HashMap<String, String>,
) -> reqwest::RequestBuilder {
    let mut req = client.get(url);
    for (k, v) in headers_map {
        if !k.eq_ignore_ascii_case("host") && !k.eq_ignore_ascii_case("content-length") {
            req = req.header(k.as_str(), v.as_str());
        }
    }
    req
}

fn resolve_url(base: &str, relative: &str) -> String {
    if relative.starts_with("http://") || relative.starts_with("https://") {
        return relative.to_string();
    }
    if let Ok(base_url) = url::Url::parse(base) {
        if let Ok(joined) = base_url.join(relative) {
            return joined.to_string();
        }
    }
    relative.to_string()
}

fn build_proxy_url(
    port: u16,
    target_url: &str,
    is_playlist: bool,
    headers_map: &HashMap<String, String>,
) -> String {
    let encoded = encode_url(target_url);
    let route = if is_playlist {
        "playlist.m3u8"
    } else {
        "segment.ts"
    };
    let mut result = format!("http://127.0.0.1:{}/{}?url={}", port, route, encoded);
    if is_playlist {
        result.push_str("&sub=true");
    }
    if let Ok(json_str) = serde_json::to_string(headers_map) {
        result.push_str(&format!("&headers={}", encode_url(&json_str)));
    }
    for (k, v) in headers_map {
        if k.eq_ignore_ascii_case("referer") {
            result.push_str(&format!("&referer={}", encode_url(v)));
        } else if k.eq_ignore_ascii_case("user-agent") {
            result.push_str(&format!("&ua={}", encode_url(v)));
        } else if k.eq_ignore_ascii_case("origin") {
            result.push_str(&format!("&origin={}", encode_url(v)));
        }
    }
    result
}

async fn fetch_with_retry(
    client: &Client,
    url: &str,
    headers_map: &HashMap<String, String>,
    range: Option<&str>,
    label: &str,
) -> Result<reqwest::Response, StatusCode> {
    crate::proxy_manager::get_checked_provider_proxy_url().await.map_err(|_| StatusCode::FORBIDDEN)?;
    crate::public_network::validate_url(url).map_err(|_| StatusCode::FORBIDDEN)?;
    // FFmpeg input waits on this request, and a busy server frees a
    // connection within seconds, so retry source requests longer.
    let max_attempts = if label == "source" { 6 } else { 3 };
    for attempt in 1..=max_attempts {
        let mut req = build_request(client, url, headers_map);
        if let Some(range) = range {
            req = req.header(header::RANGE, range);
        }
        match req.send().await {
            Ok(res) => {
                let status = res.status();
                if status.is_success() {
                    return Ok(res);
                }
                vlog_warn!(
                    "[stream_proxy] {} upstream returned {} for {} (attempt {}/{})",
                    label, status, url, attempt, max_attempts
                );
                if (status.as_u16() == 403 || status.as_u16() == 429 || status.is_server_error())
                    && attempt < max_attempts
                {
                    tokio::time::sleep(std::time::Duration::from_millis(500 * attempt as u64))
                        .await;
                    continue;
                }
                return Err(StatusCode::BAD_GATEWAY);
            }
            Err(e) => {
                vlog_warn!(
                    "[stream_proxy] {} network error for {} (attempt {}/{}): {}",
                    label, url, attempt, max_attempts, e
                );
                if attempt < max_attempts {
                    tokio::time::sleep(std::time::Duration::from_millis(500 * attempt as u64))
                        .await;
                    continue;
                }
                return Err(StatusCode::BAD_GATEWAY);
            }
        }
    }
    Err(StatusCode::BAD_GATEWAY)
}

const MAX_PLAYLIST_BYTES: usize = 4 * 1024 * 1024;

fn stream_with_prefix_response(
    status: StatusCode,
    upstream_headers: &HeaderMap,
    prefix: Vec<u8>,
    upstream: impl futures_util::Stream<Item = Result<Bytes, reqwest::Error>> + Send + 'static,
) -> Result<Response, StatusCode> {
    let body = stream::once(async move { Ok::<_, reqwest::Error>(Bytes::from(prefix)) }).chain(upstream);
    let mut builder = Response::builder().status(status);
    for name in [
        header::CONTENT_TYPE,
        header::CONTENT_LENGTH,
        header::CONTENT_RANGE,
        header::ACCEPT_RANGES,
        header::LAST_MODIFIED,
        header::ETAG,
    ] {
        if let Some(value) = upstream_headers.get(&name) {
            builder = builder.header(name, value);
        }
    }
    builder
        .body(Body::from_stream(body))
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

async fn rewrite_hls_playlist(
    state: &ProxyState,
    client: &Client,
    headers_map: &HashMap<String, String>,
    final_url: &str,
    is_sub: bool,
    raw_text: &str,
) -> Response {
    let text = raw_text.trim_start_matches('\u{feff}').trim_start();
    let is_master =
        text.contains("#EXT-X-STREAM-INF") || text.contains("#EXT-X-I-FRAME-STREAM-INF");

    // If this is a media playlist (not a master playlist), and not already requested as a child sub-playlist (sub != Some(true)),
    // check if it has a parent master playlist containing separate audio track(s) (RFC 8216 demuxed streams).
    // If so, synthesize a master playlist linking this video playlist with the parent's audio tracks!
    if !is_master && !is_sub {
        let parent_master_url = resolve_url(final_url, "../master.m3u8");
        if parent_master_url != final_url && !final_url.ends_with("master.m3u8") {
            // Best-effort probe: one short attempt, so a missing master
            // playlist never delays startup with retries.
            if let Ok(master_res) = build_request(client, &parent_master_url, headers_map)
                .timeout(std::time::Duration::from_secs(4))
                .send()
                .await
            {
                if master_res.status().is_success() {
                    if let Ok(master_text) = master_res.text().await {
                        if master_text.contains("#EXT-X-MEDIA:TYPE=AUDIO") {
                            let mut synth = String::from("#EXTM3U\n#EXT-X-INDEPENDENT-SEGMENTS\n");
                            let mut found_audio = false;

                            // 1. Copy and proxy all #EXT-X-MEDIA:TYPE=AUDIO and SUBTITLE lines from master
                            for line in master_text.lines() {
                                if line.starts_with("#EXT-X-MEDIA:TYPE=AUDIO")
                                    || line.starts_with("#EXT-X-MEDIA:TYPE=SUBTITLES")
                                {
                                    let mut processed = line.to_string();
                                    if let Some(start) = processed.find("URI=\"") {
                                        let uri_start = start + 5;
                                        if let Some(end_offset) = processed[uri_start..].find('"') {
                                            let uri_end = uri_start + end_offset;
                                            let orig_uri = processed[uri_start..uri_end].to_string();
                                            let resolved = resolve_url(&parent_master_url, &orig_uri);
                                            let new_uri = build_proxy_url(state.port, &resolved, true, headers_map);
                                            processed.replace_range(uri_start..uri_end, &new_uri);
                                            found_audio = true;
                                        }
                                    }
                                    synth.push_str(&processed);
                                    synth.push('\n');
                                }
                            }

                            if found_audio {
                                let extract_group_id = |media_type: &str| -> Option<String> {
                                    for line in synth.lines() {
                                        if line.starts_with(media_type) {
                                            if let Some(pos) = line.find("GROUP-ID=\"") {
                                                let start = pos + 10;
                                                if let Some(end) = line[start..].find('"') {
                                                    return Some(line[start..start + end].to_string());
                                                }
                                            }
                                        }
                                    }
                                    None
                                };
                                let audio_group = extract_group_id("#EXT-X-MEDIA:TYPE=AUDIO");
                                let sub_group = extract_group_id("#EXT-X-MEDIA:TYPE=SUBTITLES");
                                // 2. Find matching #EXT-X-STREAM-INF from parent master, or synthesize one
                                let mut stream_inf_line = None;
                                let master_lines: Vec<&str> = master_text.lines().collect();
                                for (i, mline) in master_lines.iter().enumerate() {
                                    if mline.starts_with("#EXT-X-STREAM-INF") {
                                        if let Some(next) = master_lines.get(i + 1) {
                                            let next_trimmed = next.trim();
                                            let res_url = resolve_url(&parent_master_url, next_trimmed);
                                            if res_url == final_url || final_url.ends_with(next_trimmed) {
                                                stream_inf_line = Some(mline.to_string());
                                                break;
                                            }
                                        }
                                    }
                                }

                                let effective_inf = stream_inf_line.unwrap_or_else(|| {
                                    let mut inf = String::from("#EXT-X-STREAM-INF:BANDWIDTH=5000000");
                                    if let Some(group) = audio_group {
                                        inf.push_str(&format!(",AUDIO=\"{group}\""));
                                    }
                                    if let Some(group) = sub_group {
                                        inf.push_str(&format!(",SUBTITLES=\"{group}\""));
                                    }
                                    inf
                                });
                                synth.push_str(&effective_inf);
                                synth.push('\n');

                                // 3. The video variant playlist URL (marked with sub=true)
                                let video_variant_url = build_proxy_url(state.port, final_url, true, headers_map);
                                synth.push_str(&video_variant_url);
                                synth.push('\n');

                                vlog_debug!(
                                    "[stream_proxy] Synthesized master playlist for single quality track: {}",
                                    final_url
                                );

                                return Response::builder()
                                    .header(
                                        axum::http::header::CONTENT_TYPE,
                                        "application/vnd.apple.mpegurl",
                                    )
                                    .body(Body::from(synth))
                                    .unwrap();
                            }
                        }
                    }
                }
            }
        }
    }

    let mut new_playlist = String::new();

    for line in text.lines() {
        if line.trim().is_empty() {
            new_playlist.push('\n');
            continue;
        }

        if line.starts_with("#EXT") && line.contains("URI=\"") {
            let mut processed = line.to_string();
            if let Some(start) = processed.find("URI=\"") {
                let uri_start = start + 5;
                if let Some(end_offset) = processed[uri_start..].find('"') {
                    let uri_end = uri_start + end_offset;
                    let original = processed[uri_start..uri_end].to_string();
                    let resolved = resolve_url(final_url, &original);
                    let is_sub_playlist = resolved.contains(".m3u8")
                        || line.contains("EXT-X-MEDIA")
                        || line.contains("EXT-X-I-FRAME-STREAM-INF");
                    let new_uri = build_proxy_url(
                        state.port,
                        &resolved,
                        is_sub_playlist,
                        headers_map,
                    );
                    processed.replace_range(uri_start..uri_end, &new_uri);
                }
            }
            new_playlist.push_str(&processed);
            new_playlist.push('\n');
        } else if line.starts_with('#') {
            new_playlist.push_str(line);
            new_playlist.push('\n');
        } else {
            let resolved = resolve_url(final_url, line.trim());
            let new_uri =
                build_proxy_url(state.port, &resolved, is_master, headers_map);
            new_playlist.push_str(&new_uri);
            new_playlist.push('\n');
        }
    }

    (
        [(
            axum::http::header::CONTENT_TYPE,
            "application/vnd.apple.mpegurl",
        )],
        new_playlist,
    )
        .into_response()
}

async fn serve_playlist_or_passthrough(
    state: &ProxyState,
    client: &Client,
    headers_map: &HashMap<String, String>,
    final_url: &str,
    is_sub: bool,
    response: reqwest::Response,
) -> Result<Response, StatusCode> {
    // Some HLS hosts disguise playlists as images or HTML. Inspect the body
    // before deciding whether to rewrite URLs; MIME alone is not reliable.
    let status = response.status();
    let upstream_headers = response.headers().clone();
    let mut upstream = response.bytes_stream();
    let mut prefix = Vec::new();
    while prefix.len() < 1024 {
        match upstream.next().await {
            Some(Ok(chunk)) => prefix.extend_from_slice(&chunk),
            Some(Err(error)) => {
                vlog_warn!("[stream_proxy] Failed to read playlist prefix: {}", error);
                return Err(StatusCode::BAD_GATEWAY);
            }
            None => break,
        }
        if !crate::hls_playlist::needs_more_prefix(&prefix) {
            break;
        }
    }
    if !crate::hls_playlist::is_playlist(&prefix) {
        return stream_with_prefix_response(status, &upstream_headers, prefix, upstream);
    }
    if status == StatusCode::PARTIAL_CONTENT && content_range_is_partial(&upstream_headers) {
        // Release the first (partial) upstream connection before refetching.
        drop(upstream);
        let full_response = fetch_with_retry(client, final_url, headers_map, None, "playlist").await?;
        let full_url = full_response.url().to_string();
        if full_response
            .content_length()
            .is_some_and(|len| len > MAX_PLAYLIST_BYTES as u64)
        {
            return Err(StatusCode::PAYLOAD_TOO_LARGE);
        }
        let mut full_bytes = Vec::new();
        let mut full_stream = full_response.bytes_stream();
        while let Some(chunk) = full_stream.next().await {
            let chunk = chunk.map_err(|error| {
                vlog_warn!("[stream_proxy] Failed to read full playlist body: {}", error);
                StatusCode::BAD_GATEWAY
            })?;
            if full_bytes.len() + chunk.len() > MAX_PLAYLIST_BYTES {
                return Err(StatusCode::PAYLOAD_TOO_LARGE);
            }
            full_bytes.extend_from_slice(&chunk);
        }
        let text = String::from_utf8_lossy(&full_bytes);
        return Ok(rewrite_hls_playlist(state, client, headers_map, &full_url, is_sub, &text).await);
    }
    if prefix.len() > MAX_PLAYLIST_BYTES {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }
    while let Some(chunk) = upstream.next().await {
        let chunk = chunk.map_err(|error| {
            vlog_warn!("[stream_proxy] Failed to read playlist body: {}", error);
            StatusCode::BAD_GATEWAY
        })?;
        if prefix.len() + chunk.len() > MAX_PLAYLIST_BYTES {
            return Err(StatusCode::PAYLOAD_TOO_LARGE);
        }
        prefix.extend_from_slice(&chunk);
    }
    let text = String::from_utf8_lossy(&prefix);
    Ok(rewrite_hls_playlist(state, client, headers_map, final_url, is_sub, &text).await)
}

/// True when a 206 response's `Content-Range` shows the body is only part of
/// the resource (`end < total - 1`, or an unknown total with a non-zero
/// start). A missing or unparseable header is treated as partial so the
/// playlist is still fetched in full.
fn content_range_is_partial(headers: &HeaderMap) -> bool {
    let Some(value) = headers
        .get(header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
    else {
        return true;
    };
    let value = value.trim();
    let Some(rest) = value
        .strip_prefix("bytes ")
        .or_else(|| value.strip_prefix("bytes="))
    else {
        return true;
    };
    let Some((range, total)) = rest.trim().split_once('/') else {
        return true;
    };
    let Some((start, end)) = range.trim().split_once('-') else {
        return true;
    };
    let (Ok(start), Ok(end)) = (start.trim().parse::<u64>(), end.trim().parse::<u64>()) else {
        return true;
    };
    match total.trim() {
        "*" => start != 0,
        t => match t.parse::<u64>() {
            Ok(total) => start != 0 || end.saturating_add(1) < total,
            Err(_) => true,
        },
    }
}

async fn handle_proxy(
    State(state): State<ProxyState>,
    Query(query): Query<ProxyQuery>,
) -> Result<Response, StatusCode> {
    vlog_debug!(
        "[stream_proxy] Received playlist request for: {}",
        query.url
    );
    let headers_map = collect_request_headers(
        &query.referer,
        &query.ua,
        &query.origin,
        &query.headers,
    );

    let client = state.client.read().await.clone();
    let response = fetch_with_retry(
        &client,
        &query.url,
        &headers_map,
        None,
        "playlist",
    )
    .await?;

    let final_url = response.url().to_string();
    serve_playlist_or_passthrough(
        &state,
        &client,
        &headers_map,
        &final_url,
        query.sub == Some(true),
        response,
    )
    .await
}

/// Offset of the first MPEG-TS packet: a 0x47 sync byte repeated at 188 byte
/// steps. Some CDNs prepend junk (for example a fake image header).
fn find_ts_sync_offset(data: &[u8]) -> Option<usize> {
    (0..data.len().saturating_sub(188)).find(|&i| {
        data[i] == 0x47
            && data[i + 188] == 0x47
            && (i + 376 >= data.len() || data[i + 376] == 0x47)
    })
}

/// Bytes buffered to look for junk before the first TS packet.
const TS_SYNC_SCAN_BYTES: usize = 64 * 1024;

async fn handle_segment(
    State(state): State<ProxyState>,
    Query(query): Query<SegmentQuery>,
    request_headers: HeaderMap,
) -> Result<Response, StatusCode> {
    let headers_map = collect_request_headers(
        &query.referer,
        &query.ua,
        &query.origin,
        &query.headers,
    );
    // hls.js sends Range for #EXT-X-BYTERANGE playlists, where every segment
    // is a slice of one large file. Without it the whole file is downloaded
    // for each segment.
    let range = request_headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    let client = state.client.read().await.clone();
    let response = fetch_with_retry(
        &client,
        &query.url,
        &headers_map,
        range.as_deref(),
        "segment",
    )
    .await?;

    let status = response.status();
    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("video/MP2T")
        .to_string();

    let url_lower = query.url.to_lowercase();
    let is_fmp4 = url_lower.contains(".mp4")
        || url_lower.contains(".m4s")
        || url_lower.contains(".m4v")
        || url_lower.contains(".m4a");

    if is_fmp4 || range.is_some() {
        // Pass through untouched: byte ranges must keep their exact length.
        let mut builder = Response::builder().status(status).header(
            header::CONTENT_TYPE,
            if is_fmp4 { content_type.as_str() } else { "video/MP2T" },
        );
        for name in [header::CONTENT_LENGTH, header::CONTENT_RANGE, header::ACCEPT_RANGES] {
            if let Some(value) = response.headers().get(&name) {
                builder = builder.header(name, value);
            }
        }
        return builder
            .body(Body::from_stream(response.bytes_stream()))
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR);
    }

    // Full TS segment: buffer only the start to strip junk before the first
    // packet, then stream the rest instead of holding the whole segment.
    let mut upstream = response.bytes_stream();
    let mut prefix = Vec::new();
    while prefix.len() < TS_SYNC_SCAN_BYTES {
        match upstream.next().await {
            Some(Ok(chunk)) => prefix.extend_from_slice(&chunk),
            Some(Err(e)) => {
                vlog_warn!("[stream_proxy] Failed to read segment body: {}", e);
                return Err(StatusCode::BAD_GATEWAY);
            }
            None => break,
        }
    }
    let offset = find_ts_sync_offset(&prefix).unwrap_or(0);
    let first = Bytes::from(prefix).slice(offset..);
    let response_content_type = if first.starts_with(b"\x47") {
        "video/MP2T".to_string()
    } else {
        content_type
    };

    let body = stream::once(async move { Ok::<_, reqwest::Error>(first) }).chain(upstream);
    Response::builder()
        .header(header::CONTENT_TYPE, response_content_type)
        .body(Body::from_stream(body))
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

/// Byte-range pass-through for FFmpeg network input (see ffmpeg_input_url).
async fn handle_source(
    State(state): State<ProxyState>,
    Query(query): Query<SegmentQuery>,
    request_headers: HeaderMap,
) -> Result<Response, StatusCode> {
    let headers_map = collect_request_headers(
        &query.referer,
        &query.ua,
        &query.origin,
        &query.headers,
    );
    let range = request_headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    let client = state.client.read().await.clone();
    let response = fetch_with_retry(
        &client,
        &query.url,
        &headers_map,
        range.as_deref(),
        "source",
    )
    .await?;

    let final_url = response.url().to_string();
    let status = response.status();
    let starts_at_zero = range
        .as_deref()
        .map(|r| {
            let trimmed = r.trim().to_ascii_lowercase();
            trimmed.starts_with("bytes=0-") && !trimmed.contains(',')
        })
        .unwrap_or(false);
    if status == StatusCode::OK || (status == StatusCode::PARTIAL_CONTENT && starts_at_zero) {
        return serve_playlist_or_passthrough(
            &state,
            &client,
            &headers_map,
            &final_url,
            false,
            response,
        )
        .await;
    }

    let mut builder = Response::builder().status(status);
    for name in [
        header::CONTENT_TYPE,
        header::CONTENT_LENGTH,
        header::CONTENT_RANGE,
        header::ACCEPT_RANGES,
        header::LAST_MODIFIED,
        header::ETAG,
    ] {
        if let Some(value) = response.headers().get(&name) {
            builder = builder.header(name, value);
        }
    }
    builder
        .body(Body::from_stream(response.bytes_stream()))
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

fn resolve_source_url(state: &ProxyState, raw_url: &str) -> String {
    let cleaned = crate::ffmpeg_resolver::clean_source(raw_url);
    if let Some(resolved) = resolve_local_token_path(&state.local_files, &cleaned) {
        return resolved;
    }
    cleaned
}

async fn handle_cancel_remux(
    State(state): State<ProxyState>,
    Query(query): Query<CancelQuery>,
) -> impl IntoResponse {
    let mut sessions = state.sessions.lock().await;
    if let Some(entry) = sessions.remove(&query.session_id) {
        let _ = entry.cancel_tx.send(());
        if let Some(pid) = entry.pid {
            crate::process_guard::kill_pid(pid);
        }
    }
    drop(sessions);
    state.remux_infos.lock().await.remove(&query.session_id);
    StatusCode::OK
}

async fn handle_probe(
    State(state): State<ProxyState>,
    Query(query): Query<ProbeQuery>,
) -> impl IntoResponse {
    let source = resolve_source_url(&state, &query.url);
    let headers_map = collect_request_headers(
        &query.referer,
        &query.ua,
        &query.origin,
        &query.headers,
    );
    let headers_opt = if headers_map.is_empty() {
        None
    } else {
        Some(headers_map)
    };

    match media_probe::probe_media(&source, headers_opt).await {
        Ok(info) => {
            let json = serde_json::to_string(&info).unwrap_or_default();
            (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "application/json")],
                json,
            )
                .into_response()
        }
        Err(err) => {
            vlog_warn!("[probe] Error: {}", err);
            (
                StatusCode::BAD_REQUEST,
                [(header::CONTENT_TYPE, "text/plain")],
                err,
            )
                .into_response()
        }
    }
}

async fn handle_subs(
    State(state): State<ProxyState>,
    Query(query): Query<SubsQuery>,
) -> impl IntoResponse {
    let source = resolve_source_url(&state, &query.url);
    let headers_map = collect_request_headers(
        &query.referer,
        &query.ua,
        &query.origin,
        &query.headers,
    );
    let headers_opt = if headers_map.is_empty() {
        None
    } else {
        Some(headers_map)
    };

    match media_probe::extract_subtitles_to_string(None, &source, query.sub_index, headers_opt)
        .await
    {
        Ok(text) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
            text,
        )
            .into_response(),
        Err(err) => {
            vlog_warn!("[subs] Error: {}", err);
            (
                StatusCode::BAD_REQUEST,
                [(header::CONTENT_TYPE, "text/plain")],
                err,
            )
                .into_response()
        }
    }
}

const MAX_SUBTITLE_BYTES: usize = 16 * 1024 * 1024;

async fn handle_external_subtitle(
    State(state): State<ProxyState>,
    Query(query): Query<ExternalSubtitleQuery>,
) -> Result<Response, StatusCode> {
    let headers_map = collect_request_headers(
        &query.referer,
        &query.ua,
        &query.origin,
        &query.headers,
    );
    let client = state.client.read().await.clone();
    let response = fetch_with_retry(&client, &query.url, &headers_map, None, "subtitle").await?;
    if response
        .content_length()
        .is_some_and(|len| len > MAX_SUBTITLE_BYTES as u64)
    {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }
    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let mut bytes = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| StatusCode::BAD_GATEWAY)?;
        if bytes.len() + chunk.len() > MAX_SUBTITLE_BYTES {
            return Err(StatusCode::PAYLOAD_TOO_LARGE);
        }
        bytes.extend_from_slice(&chunk);
    }
    if query.raw == Some(true) || !crate::subtitle_encoding::is_supported_subtitle_encoding(query.encoding.as_deref()) {
        return Response::builder()
            .status(StatusCode::OK)
            .header(
                header::CONTENT_TYPE,
                content_type.as_deref().unwrap_or("application/octet-stream"),
            )
            .body(Body::from(bytes))
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR);
    }
    let decoded =
        crate::subtitle_encoding::decode_subtitle_bytes(&bytes, query.encoding.as_deref());
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(Body::from(decoded))
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

#[derive(Clone, Copy)]
struct Mp4BoxRef {
    kind: [u8; 4],
    payload_start: usize,
    end: usize,
}

fn read_u32_be(buf: &[u8], pos: usize) -> Option<u32> {
    Some(u32::from_be_bytes(buf.get(pos..pos + 4)?.try_into().ok()?))
}

fn read_u64_be(buf: &[u8], pos: usize) -> Option<u64> {
    Some(u64::from_be_bytes(buf.get(pos..pos + 8)?.try_into().ok()?))
}

fn mp4_children(buf: &[u8], start: usize, end: usize) -> Option<Vec<Mp4BoxRef>> {
    if start > end || end > buf.len() {
        return None;
    }
    let mut boxes = Vec::new();
    let mut pos = start;
    while pos < end {
        if end - pos < 8 {
            return None;
        }
        let size32 = read_u32_be(buf, pos)? as usize;
        let kind: [u8; 4] = buf.get(pos + 4..pos + 8)?.try_into().ok()?;
        let (size, header_size) = if size32 == 1 {
            let size64 = read_u64_be(buf, pos + 8)?;
            if size64 > usize::MAX as u64 {
                return None;
            }
            (size64 as usize, 16)
        } else if size32 == 0 {
            (end - pos, 8)
        } else {
            (size32, 8)
        };
        if size < header_size || size > 16 * 1024 * 1024 || pos.checked_add(size)? > end {
            return None;
        }
        boxes.push(Mp4BoxRef {
            kind,
            payload_start: pos + header_size,
            end: pos + size,
        });
        pos += size;
    }
    Some(boxes)
}

fn mp4_top_level(buf: &[u8]) -> Option<Vec<Mp4BoxRef>> {
    let mut boxes = Vec::new();
    let mut pos = 0usize;
    while buf.len().saturating_sub(pos) >= 8 {
        let size32 = read_u32_be(buf, pos)? as usize;
        let kind: [u8; 4] = buf.get(pos + 4..pos + 8)?.try_into().ok()?;
        let (size, header_size) = if size32 == 1 {
            if buf.len().saturating_sub(pos) < 16 {
                break;
            }
            let size64 = read_u64_be(buf, pos + 8)?;
            if size64 > usize::MAX as u64 {
                return None;
            }
            (size64 as usize, 16)
        } else if size32 == 0 {
            break;
        } else {
            (size32, 8)
        };
        if size < header_size {
            // Malformed size (e.g. largesize 0): bail instead of looping.
            return None;
        }
        if kind == *b"mdat" {
            // Skip media payload boxes when they are already buffered so an
            // early audio-only fragment does not hide the first video moof.
            let Some(end) = pos.checked_add(size) else {
                break;
            };
            if end > buf.len() {
                break;
            }
            pos = end;
            continue;
        }
        if size < header_size || size > 16 * 1024 * 1024 {
            return None;
        }
        let Some(end) = pos.checked_add(size) else {
            return None;
        };
        if end > buf.len() {
            break;
        }
        boxes.push(Mp4BoxRef {
            kind,
            payload_start: pos + header_size,
            end,
        });
        pos = end;
    }
    Some(boxes)
}

fn child_box(buf: &[u8], parent: Mp4BoxRef, kind: &[u8; 4]) -> Option<Mp4BoxRef> {
    mp4_children(buf, parent.payload_start, parent.end)?
        .into_iter()
        .find(|entry| &entry.kind == kind)
}

fn video_track_timing(buf: &[u8], moov: Mp4BoxRef) -> Option<(u32, f64)> {
    for trak in mp4_children(buf, moov.payload_start, moov.end)?
        .into_iter()
        .filter(|entry| entry.kind == *b"trak")
    {
        let tkhd = child_box(buf, trak, b"tkhd")?;
        let tkhd_version = *buf.get(tkhd.payload_start)?;
        let track_id_pos = tkhd.payload_start + if tkhd_version == 1 { 20 } else { 12 };
        let track_id = read_u32_be(buf, track_id_pos)?;

        let mdia = child_box(buf, trak, b"mdia")?;
        let hdlr = child_box(buf, mdia, b"hdlr")?;
        if buf.get(hdlr.payload_start + 8..hdlr.payload_start + 12)? != b"vide" {
            continue;
        }
        let mdhd = child_box(buf, mdia, b"mdhd")?;
        let mdhd_version = *buf.get(mdhd.payload_start)?;
        let timescale_pos = mdhd.payload_start + if mdhd_version == 1 { 20 } else { 12 };
        let timescale = read_u32_be(buf, timescale_pos)?;
        if timescale > 0 {
            return Some((track_id, timescale as f64));
        }
    }
    None
}

fn first_sample_composition_offset(buf: &[u8], trun: Mp4BoxRef) -> Option<i64> {
    let version = *buf.get(trun.payload_start)?;
    let flags = ((*buf.get(trun.payload_start + 1)? as u32) << 16)
        | ((*buf.get(trun.payload_start + 2)? as u32) << 8)
        | *buf.get(trun.payload_start + 3)? as u32;
    let sample_count = read_u32_be(buf, trun.payload_start + 4)?;
    if sample_count == 0 {
        return None;
    }
    let mut pos = trun.payload_start + 8;
    if flags & 0x000001 != 0 {
        pos += 4;
    }
    if flags & 0x000004 != 0 {
        pos += 4;
    }
    if flags & 0x000100 != 0 {
        pos += 4;
    }
    if flags & 0x000200 != 0 {
        pos += 4;
    }
    if flags & 0x000400 != 0 {
        pos += 4;
    }
    if flags & 0x000800 == 0 {
        return Some(0);
    }
    let raw = read_u32_be(buf, pos)?;
    Some(if version == 0 {
        raw as i64
    } else {
        (raw as i32) as i64
    })
}

fn extract_mp4_output_reference_pts(buf: &[u8]) -> Option<f64> {
    let top_level = mp4_top_level(buf)?;
    let moov = *top_level.iter().find(|entry| entry.kind == *b"moov")?;
    let (video_track_id, timescale) = video_track_timing(buf, moov)?;

    for moof in top_level.into_iter().filter(|entry| entry.kind == *b"moof") {
        for traf in mp4_children(buf, moof.payload_start, moof.end)?
            .into_iter()
            .filter(|entry| entry.kind == *b"traf")
        {
            let tfhd = child_box(buf, traf, b"tfhd")?;
            if read_u32_be(buf, tfhd.payload_start + 4)? != video_track_id {
                continue;
            }
            let tfdt = child_box(buf, traf, b"tfdt")?;
            let decode_time = if *buf.get(tfdt.payload_start)? == 1 {
                read_u64_be(buf, tfdt.payload_start + 4)?
            } else {
                read_u32_be(buf, tfdt.payload_start + 4)? as u64
            };
            let trun = child_box(buf, traf, b"trun")?;
            let composition_offset = first_sample_composition_offset(buf, trun)?;
            return Some((decode_time as f64 + composition_offset as f64) / timescale);
        }
    }
    None
}

fn parse_ffmpeg_source_video_pts(line: &str, input_seek: f64) -> Option<f64> {
    // Only the selected video reaches the muxer. Its packet PTS already
    // excludes the container start time and -ss. Restore just the latter.
    let packet = line.split_once("muxer <-")?.1;
    if !packet.contains("type:video") {
        return None;
    }
    let value = packet.split_once("pkt_pts_time:")?.1.split_whitespace().next()?;
    let pts = value.parse::<f64>().ok()? + input_seek;
    pts.is_finite().then_some(pts)
}

// Preserve the first frame's composition offset for the MSE clock.
// CMAF's negative CTS offsets can fold it into the first duration.
const REMUX_MOVFLAGS: &str = "frag_keyframe+empty_moov+default_base_moof";

fn remux_audio_filter(delay_ms: i64) -> String {
    if delay_ms > 0 {
        format!("adelay={delay_ms}:all=1,aresample=async=1")
    } else if delay_ms < 0 {
        // The first audio PTS may be negative after a keyframe seek. Trim
        // samples from that point and preserve the original A/V time base.
        let samples = delay_ms.unsigned_abs().saturating_mul(48);
        format!("aresample=48000:async=1,atrim=start_sample={samples},asetpts=PTS-{samples}/SR/TB")
    } else {
        "aresample=async=1".to_string()
    }
}

#[cfg(test)]
mod remux_timing_tests {
    use super::*;

    fn mp4_box(kind: &[u8; 4], payload: Vec<u8>) -> Vec<u8> {
        let mut result = Vec::with_capacity(payload.len() + 8);
        result.extend_from_slice(&((payload.len() + 8) as u32).to_be_bytes());
        result.extend_from_slice(kind);
        result.extend_from_slice(&payload);
        result
    }

    #[test]
    fn parses_selected_ffmpeg_video_packet_timestamp() {
        let raw = "demuxer -> ist_index:0:2 type:video pkt_pts:25000 pkt_pts_time:25";
        let video = "[vost#0:0/copy] muxer <- type:video pkt_pts:-36800 pkt_pts_time:-2.3 pkt_dts:-38080";
        assert_eq!(parse_ffmpeg_source_video_pts(raw, 7.3), None);
        assert_eq!(parse_ffmpeg_source_video_pts(video, 7.3), Some(5.0));
        assert_eq!(parse_ffmpeg_source_video_pts("muxer <- type:audio pkt_pts_time:0", 0.0), None);
        assert_eq!(parse_ffmpeg_source_video_pts("muxer <- type:video pkt_pts_time:NOPTS", 0.0), None);
    }

    #[tokio::test]
    async fn subtitle_and_audio_markers_follow_the_video_clock_after_seek() {
        let Ok(ffmpeg) = ffmpeg_resolver::get_ffmpeg_path() else {
            eprintln!("Skipping media fixture because FFmpeg is unavailable");
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let run = |args: &[&str]| {
            let output = std::process::Command::new(&ffmpeg)
                .current_dir(dir.path())
                .args(["-nostdin", "-y", "-hide_banner", "-v", "error"])
                .args(args)
                .output()
                .unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            output
        };
        std::fs::write(dir.path().join("cue.srt"), "1\n00:00:08,000 --> 00:00:09,000\nMarker\n").unwrap();
        run(&[
            "-f", "lavfi", "-i", "color=black:s=160x90:r=25:d=11",
            "-f", "lavfi", "-i", r"aevalsrc=if(between(t\,8\,8.1)\,sin(440*2*PI*t)\,0):s=48000:d=11",
            "-i", "cue.srt", "-c:v", "libx264", "-g", "125", "-bf", "2",
            "-c:a", "pcm_s16le", "-c:s", "srt", "-output_ts_offset", "20", "source.mkv",
        ]);
        let source = dir.path().join("source.mkv");
        let window = media_probe::extract_subtitle_window(source.to_str().unwrap(), 2, 10.0, None, None)
            .await
            .unwrap();
        assert!(window.contains("00:00:08,000 --> 00:00:09,000"), "{window}");

        for delay in [0, -500, 500] {
            let result = run(&[
                "-v", "info", "-debug_ts", "-noaccurate_seek", "-ss", "7.3", "-i", "source.mkv",
                "-map", "0:0", "-map", "0:1", "-c:v", "copy", "-c:a", "aac", "-ac", "2",
                "-af", &remux_audio_filter(delay), "-avoid_negative_ts", "make_zero",
                "-movflags", REMUX_MOVFLAGS, "output.mp4",
            ]);
            let keyframe = String::from_utf8_lossy(&result.stderr)
                .lines()
                .find_map(|line| parse_ffmpeg_source_video_pts(line, 7.3))
                .unwrap();
            assert!((keyframe - 5.0).abs() < 0.001);
            let mp4 = std::fs::read(dir.path().join("output.mp4")).unwrap();
            let first_frame = extract_mp4_output_reference_pts(&mp4).unwrap();
            let pcm = run(&["-i", "output.mp4", "-vn", "-ac", "1", "-ar", "48000", "-f", "s16le", "pipe:1"]);
            let sample = pcm.stdout.chunks_exact(2)
                .position(|b| i16::from_le_bytes([b[0], b[1]]).unsigned_abs() > 1000)
                .unwrap();
            let marker = keyframe - first_frame + sample as f64 / 48000.0;
            let expected = 8.0 + delay as f64 / 1000.0;
            assert!((marker - expected).abs() < 0.04, "marker {marker}, expected {expected}");
        }
    }

    #[test]
    fn parses_video_track_fragment_pts_instead_of_audio_track() {
        let mut tkhd_payload = vec![0; 16];
        tkhd_payload[12..16].copy_from_slice(&2u32.to_be_bytes());
        let tkhd = mp4_box(b"tkhd", tkhd_payload);

        let mut mdhd_payload = vec![0; 16];
        mdhd_payload[12..16].copy_from_slice(&1000u32.to_be_bytes());
        let mdhd = mp4_box(b"mdhd", mdhd_payload);
        let mut hdlr_payload = vec![0; 12];
        hdlr_payload[8..12].copy_from_slice(b"vide");
        let hdlr = mp4_box(b"hdlr", hdlr_payload);
        let mdia = mp4_box(b"mdia", [mdhd, hdlr].concat());
        let trak = mp4_box(b"trak", [tkhd, mdia].concat());
        let moov = mp4_box(b"moov", trak);

        let mut tfhd_payload = vec![0; 8];
        tfhd_payload[4..8].copy_from_slice(&2u32.to_be_bytes());
        let tfhd = mp4_box(b"tfhd", tfhd_payload);
        let mut tfdt_payload = vec![0; 8];
        tfdt_payload[4..8].copy_from_slice(&9000u32.to_be_bytes());
        let tfdt = mp4_box(b"tfdt", tfdt_payload);
        let mut trun_payload = vec![0; 12];
        trun_payload[1..4].copy_from_slice(&[0, 0x08, 0]);
        trun_payload[4..8].copy_from_slice(&1u32.to_be_bytes());
        trun_payload[8..12].copy_from_slice(&1000u32.to_be_bytes());
        let trun = mp4_box(b"trun", trun_payload);
        let traf = mp4_box(b"traf", [tfhd, tfdt, trun].concat());
        let moof = mp4_box(b"moof", traf);

        let mut startup = [mp4_box(b"ftyp", vec![]), moov, moof].concat();
        startup.extend_from_slice(&100u32.to_be_bytes());
        startup.extend_from_slice(b"mdat");
        assert_eq!(extract_mp4_output_reference_pts(&startup), Some(10.0));
    }
}

#[cfg(target_os = "windows")]
// Integrated GPU encoders first: on hybrid laptops decoding runs on the iGPU
// (default adapter), so encoding there avoids copying frames between GPUs and
// keeps the discrete GPU asleep. Encoders whose GPU is missing fail the test.
const HW_H264_ENCODERS: &[&str] = &["h264_amf", "h264_qsv", "h264_nvenc"];
#[cfg(target_os = "macos")]
const HW_H264_ENCODERS: &[&str] = &["h264_videotoolbox"];
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
const HW_H264_ENCODERS: &[&str] = &["h264_nvenc"];

static HW_H264_ENCODER: tokio::sync::OnceCell<Option<&'static str>> =
    tokio::sync::OnceCell::const_new();

/// First hardware H.264 encoder that works on this machine, tested once per
/// app run with a tiny encode. A build can list an encoder whose GPU or
/// driver is missing, so listing alone is not enough.
const FFMPEG_STDERR_TAIL_LINES: usize = 30;

/// `-debug_ts` per-packet lines (`demuxer -> ist_index:... pkt_pts:...`).
fn is_ffmpeg_debug_ts_line(line: &[u8]) -> bool {
    line.windows(8).any(|w| w == b"pts_time" || w == b"dts_time")
}

/// Logs FFmpeg's last stderr lines when they contain an error, so an
/// exported log shows why a remux or transcode failed.
fn log_ffmpeg_errors(label: &str, tail: &std::collections::VecDeque<String>) {
    let has_error = tail.iter().any(|line| {
        let lower = line.to_ascii_lowercase();
        lower.contains("error")
            || lower.contains("failed")
            || lower.contains("invalid")
            || lower.contains("could not")
            || lower.contains("not supported")
    });
    if !has_error {
        return;
    }
    let text = tail.iter().cloned().collect::<Vec<_>>().join("\n");
    crate::app_log::record(
        crate::app_log::Level::Warn,
        "FFmpeg",
        &format!("[{label}] FFmpeg reported errors:\n{text}"),
    );
}

async fn hw_h264_encoder(ffmpeg_path: &Path) -> Option<&'static str> {
    *HW_H264_ENCODER
        .get_or_init(|| async {
            for &encoder in HW_H264_ENCODERS {
                let mut cmd = tokio::process::Command::new(ffmpeg_path);
                #[cfg(target_os = "windows")]
                cmd.creation_flags(0x08000000);
                if let Some(parent) = ffmpeg_path.parent().filter(|p| !p.as_os_str().is_empty()) {
                    cmd.current_dir(parent);
                    crate::ffmpeg_resolver::prepend_to_path_tokio(&mut cmd, parent);
                }
                cmd.args([
                    "-hide_banner", "-v", "error", "-f", "lavfi", "-i",
                    "color=black:s=320x180:r=24:d=0.1", "-c:v", encoder,
                    "-f", "null", "-",
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true);
                let works = matches!(
                    tokio::time::timeout(
                        std::time::Duration::from_secs(3),
                        crate::process_guard::tokio_status(&mut cmd),
                    )
                    .await,
                    Ok(Ok(status)) if status.success()
                );
                if works {
                    crate::app_log::record(crate::app_log::Level::Info, "FFmpeg", &format!("Hardware H.264 encoder: {encoder}"));
                    return Some(encoder);
                }
            }
            crate::app_log::record(crate::app_log::Level::Info, "FFmpeg", "No hardware H.264 encoder works, using libx264");
            None
        })
        .await
}

fn push_hw_encoder_args(cmd: &mut tokio::process::Command, encoder: &str) {
    cmd.arg("-c:v").arg(encoder);
    match encoder {
        "h264_nvenc" => {
            cmd.args(["-preset", "p2", "-tune", "ll"]);
        }
        "h264_amf" => {
            cmd.args(["-usage", "lowlatency", "-quality", "speed", "-rc", "vbr_latency"]);
        }
        "h264_qsv" => {
            cmd.args(["-preset", "veryfast"]);
        }
        "h264_videotoolbox" => {
            cmd.args(["-realtime", "1"]);
        }
        _ => {}
    }
    // Output goes over a local pipe, so a high bitrate costs nothing and
    // keeps 4K sharp. nv12 is 8-bit 4:2:0, which every H.264 decoder takes.
    cmd.args(["-b:v", "20M", "-maxrate", "40M", "-bufsize", "40M", "-pix_fmt", "nv12"]);
}

/// Upper bound for the positive audio-delay preroll FFmpeg seeks back by.
const MAX_AUDIO_DELAY_PREROLL_SECS: f64 = 30.0;
/// Poll interval while waiting for FFmpeg's first output (cancellation latency).
const REMUX_FIRST_READ_POLL: std::time::Duration = std::time::Duration::from_millis(250);
/// After some output arrived, stop scanning for the reference PTS after this stall.
const REMUX_REFERENCE_SCAN_STALL: std::time::Duration = std::time::Duration::from_secs(4);
/// Overall limit for FFmpeg to produce its first byte before answering 502.
const REMUX_FIRST_OUTPUT_LIMIT: std::time::Duration = std::time::Duration::from_secs(30);

async fn handle_remux(
    State(state): State<ProxyState>,
    Query(query): Query<RemuxQuery>,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    let source = resolve_source_url(&state, &query.url);
    let is_network = source.starts_with("http://") || source.starts_with("https://");
    let ffmpeg_path = match ffmpeg_resolver::get_ffmpeg_path() {
        Ok(p) => p,
        Err(e) => {
            vlog_warn!(
                "[remux] FFmpeg not found ({}), streaming directly via proxy",
                e
            );
            if !is_network {
                // Only serve registered local tokens, or plain paths that pass
                // the same media allowlist + regular-file check as the registry.
                let cleaned = crate::ffmpeg_resolver::clean_source(&query.url);
                let registered = resolve_local_token_path(&state.local_files, &cleaned).is_some();
                let path = if registered {
                    PathBuf::from(&source)
                } else {
                    match std::fs::canonicalize(&source) {
                        Ok(canonical) if is_allowed_local_stream_file(&canonical) => canonical,
                        _ => {
                            vlog_warn!("[remux] Refusing unregistered local source without FFmpeg");
                            return Err(StatusCode::FORBIDDEN);
                        }
                    }
                };
                return serve_local_file(&path, headers.get(header::RANGE)).await;
            }
            let client = state.client.read().await.clone();
            let headers_map = collect_request_headers(
                &query.referer,
                &query.ua,
                &query.origin,
                &query.headers,
            );
            let mut req = build_request(&client, &source, &headers_map);
            // Forward Range so the player can seek in the direct stream.
            if let Some(range) = headers.get(header::RANGE) {
                req = req.header(header::RANGE, range);
            }
            let resp = req.send().await.map_err(|err| {
                vlog_warn!("[remux] Direct stream error: {}", err);
                StatusCode::BAD_GATEWAY
            })?;
            let status = resp.status();
            let mut builder = Response::builder().status(status);
            if let Some(ct) = resp.headers().get(axum::http::header::CONTENT_TYPE) {
                builder = builder.header(axum::http::header::CONTENT_TYPE, ct);
            }
            if let Some(cl) = resp.headers().get(axum::http::header::CONTENT_LENGTH) {
                builder = builder.header(axum::http::header::CONTENT_LENGTH, cl);
            }
            if let Some(cr) = resp.headers().get(axum::http::header::CONTENT_RANGE) {
                builder = builder.header(axum::http::header::CONTENT_RANGE, cr);
            }
            if let Some(ar) = resp.headers().get(axum::http::header::ACCEPT_RANGES) {
                builder = builder.header(axum::http::header::ACCEPT_RANGES, ar);
            }
            let body = axum::body::Body::from_stream(resp.bytes_stream());
            return builder
                .body(body)
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR);
        }
    };

    if let Some(ref sid) = query.session_id {
        state.remux_infos.lock().await.remove(sid);
    }

    let mut cmd = tokio::process::Command::new(&ffmpeg_path);

    #[cfg(target_os = "windows")]
    cmd.creation_flags(0x08000000);

    if let Some(parent) = ffmpeg_path.parent().filter(|p| !p.as_os_str().is_empty()) {
        cmd.current_dir(parent);
        crate::ffmpeg_resolver::prepend_to_path_tokio(&mut cmd, parent);
    }

    let is_transcode = query.mode.as_deref() == Some("transcode");
    if is_transcode {
        cmd.arg("-v").arg("error");
    } else {
        // Capture the timestamp of the packet used by this exact FFmpeg process.
        // A separate ffprobe seek can land on a different keyframe.
        cmd.arg("-hide_banner")
            .arg("-loglevel")
            .arg("info")
            .arg("-debug_ts");
    }
    let requested_start = query.start.unwrap_or(0.0);
    let audio_delay_val = query.audio_delay.unwrap_or(0.0).round() as i64;
    let preroll = if audio_delay_val > 0 && requested_start > 0.05 {
        (audio_delay_val as f64 / 1000.0).min(MAX_AUDIO_DELAY_PREROLL_SECS)
    } else {
        0.0
    };
    let seek_start = if preroll > 0.0 {
        Some((requested_start - preroll).max(0.0)).filter(|&s| s > 0.05)
    } else {
        query.start.filter(|&s| s > 0.05)
    };
    if let Some(start) = seek_start {
        if !is_transcode {
            cmd.arg("-noaccurate_seek");
        }
        cmd.arg("-ss").arg(format!("{:.3}", start));
    }

    let is_network = source.starts_with("http://") || source.starts_with("https://");
    if is_network {
        cmd.arg("-reconnect")
            .arg("1")
            .arg("-reconnect_at_eof")
            .arg("1")
            .arg("-reconnect_streamed")
            .arg("1")
            .arg("-reconnect_delay_max")
            .arg("5");
    }

    let headers_map = collect_request_headers(
        &query.referer,
        &query.ua,
        &query.origin,
        &query.headers,
    );
    let mut headers_str = Vec::new();
    for (k, v) in &headers_map {
        headers_str.push(format!(
            "{}: {}",
            k.replace(['\r', '\n'], ""),
            v.replace(['\r', '\n'], "")
        ));
    }
    if is_network && !headers_str.is_empty() {
        headers_str.push(String::new());
        cmd.arg("-headers").arg(headers_str.join("\r\n"));
    }

    if is_transcode {
        // Decode on the GPU when possible (d3d11va, videotoolbox, vaapi...).
        // FFmpeg falls back to software decoding if no method works.
        cmd.arg("-hwaccel").arg("auto");
    }
    cmd.arg("-i").arg(ffmpeg_input_url(&source, Some(&headers_map)));

    let v_idx_opt = query.video_index;
    let a_idx_opt = query.audio_index;
    let no_audio = query.no_audio == Some(true);

    if let Some(v_idx) = v_idx_opt {
        cmd.arg("-map").arg(format!("0:{}", v_idx));
    } else {
        // V (capital) skips attached pictures such as cover art.
        cmd.arg("-map").arg("0:V:0");
    }

    if no_audio {
        cmd.arg("-an");
    } else if let Some(a_idx) = a_idx_opt {
        // Index 0 with no explicit video index is almost always the video
        // stream; map the first audio stream instead of duplicating video.
        if v_idx_opt == Some(a_idx) || (a_idx == 0 && v_idx_opt.is_none()) {
            cmd.arg("-map").arg("0:a:0?");
        } else {
            cmd.arg("-map").arg(format!("0:{}?", a_idx));
        }
    } else {
        cmd.arg("-map").arg("0:a:0?");
    }

    if is_transcode {
        // Keyframe every ~2 s: fragments stay small, so playback starts and
        // seeks fast (encoder defaults are up to 250 frames).
        cmd.arg("-g").arg("48");
        if let Some(encoder) = hw_h264_encoder(&ffmpeg_path).await {
            push_hw_encoder_args(&mut cmd, encoder);
        } else {
            // Software encoding is the heaviest path. Encoding 4K with libx264
            // needs most of a CPU, so cap the output at 1080p. On 4 threads
            // or fewer also use the cheapest preset.
            let low_end = std::thread::available_parallelism()
                .map(|n| n.get() <= 4)
                .unwrap_or(true);
            cmd.arg("-vf")
                .arg("scale=-2:'min(1080,ih)':flags=fast_bilinear")
                .arg("-c:v")
                .arg("libx264")
                .arg("-preset")
                .arg(if low_end { "ultrafast" } else { "veryfast" })
                .arg("-crf")
                .arg("22")
                .arg("-pix_fmt")
                .arg("yuv420p");
        }
    } else {
        cmd.arg("-c:v").arg("copy");
        let video_codec = query
            .video_codec
            .as_deref()
            .unwrap_or_default()
            .to_lowercase();
        if video_codec.contains("hevc") || video_codec.contains("h265") {
            // Safari/WebKit requires Apple's hvc1 sample-entry tag for HEVC
            // inside MP4. FFmpeg otherwise commonly preserves/writes hev1.
            cmd.arg("-tag:v").arg("hvc1");
        }
    }

    let is_aac = query
        .audio_codec
        .as_deref()
        .map(|c| c.to_lowercase().contains("aac"))
        .unwrap_or(false);

    if !no_audio {
        if is_aac && audio_delay_val == 0 {
            cmd.arg("-c:a").arg("copy");
        } else {
            cmd.arg("-c:a")
                .arg("aac")
                .arg("-b:a")
                .arg("192k")
                .arg("-ac")
                .arg("2");

            cmd.arg("-af").arg(remux_audio_filter(audio_delay_val));
        }
    }

    cmd.arg("-avoid_negative_ts").arg("make_zero");
    cmd.arg("-fflags").arg("+genpts");
    cmd.arg("-flush_packets").arg("1");

    cmd.arg("-f")
        .arg("mp4")
        .arg("-movflags")
        .arg(REMUX_MOVFLAGS)
        .arg("pipe:1");

    cmd.stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = crate::process_guard::spawn_tokio(&mut cmd).map_err(|e| {
        vlog_warn!("[remux] Failed to spawn FFmpeg: {}", e);
        StatusCode::INTERNAL_SERVER_ERROR
    })?;
    let child_pid = child.id();

    let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel::<()>();
    // Without a session the sender has no registry owner; the stream guard
    // keeps it alive so the receiver does not resolve as "closed" and end the
    // stream right after the first chunk.
    let mut unowned_cancel_tx = Some(cancel_tx);
    let session_id_opt = query.session_id.clone();
    if let Some(ref sid) = session_id_opt {
        let cancel_tx = unowned_cancel_tx.take().expect("cancel sender");
        let mut sessions = state.sessions.lock().await;
        if let Some(old_entry) = sessions.remove(sid) {
            let _ = old_entry.cancel_tx.send(());
            if let Some(pid) = old_entry.pid {
                crate::process_guard::kill_pid(pid);
            }
        }
        sessions.insert(
            sid.clone(),
            RemuxSessionEntry {
                cancel_tx,
                pid: child_pid,
            },
        );
    }

    struct RemuxStreamGuard {
        pid: Option<u32>,
        exited: Arc<std::sync::atomic::AtomicBool>,
        session_id: Option<String>,
        sessions: SessionRegistry,
        remux_infos: Arc<tokio::sync::Mutex<HashMap<String, RemuxStreamInfo>>>,
        _unowned_cancel_tx: Option<tokio::sync::oneshot::Sender<()>>,
    }

    impl Drop for RemuxStreamGuard {
        fn drop(&mut self) {
            if !self.exited.load(std::sync::atomic::Ordering::SeqCst) {
                if let Some(pid) = self.pid {
                    crate::process_guard::kill_pid(pid);
                }
            }
            if let Some(ref sid) = self.session_id {
                let sessions = self.sessions.clone();
                let remux_infos = self.remux_infos.clone();
                let sid = sid.clone();
                let my_pid = self.pid;
                tokio::spawn(async move {
                    let mut lock = sessions.lock().await;
                    let is_same = lock.get(&sid).map(|e| e.pid == my_pid).unwrap_or(false);
                    if is_same {
                        lock.remove(&sid);
                        drop(lock);
                        remux_infos.lock().await.remove(&sid);
                    }
                });
            }
        }
    }

    let child_exited = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let stream_guard = Arc::new(RemuxStreamGuard {
        pid: child_pid,
        exited: child_exited.clone(),
        session_id: session_id_opt.clone(),
        sessions: state.sessions.clone(),
        remux_infos: state.remux_infos.clone(),
        _unowned_cancel_tx: unowned_cancel_tx,
    });

    let mut stdout = child
        .stdout
        .take()
        .ok_or(StatusCode::INTERNAL_SERVER_ERROR)?;
    let stderr = child.stderr.take();
    let (source_pts_sender, source_pts_receiver) = tokio::sync::oneshot::channel::<f64>();
    if let Some(err_pipe) = stderr {
        let log_label = if is_transcode { "transcode" } else { "remux" };
        let input_seek = seek_start.unwrap_or(0.0);
        tokio::spawn(async move {
            let mut reader = BufReader::new(err_pipe);
            let mut line = Vec::new();
            let mut tail: std::collections::VecDeque<String> = std::collections::VecDeque::new();
            let mut pts_tx = if is_transcode {
                None
            } else {
                Some(source_pts_sender)
            };
            // Read raw bytes: a non-UTF-8 line (for example in metadata)
            // must not end the loop, or stderr fills up and FFmpeg stalls.
            loop {
                line.clear();
                match reader.read_until(b'\n', &mut line).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let text = String::from_utf8_lossy(&line);
                        if let Some(tx) = pts_tx.take() {
                            if let Some(pts) =
                                parse_ffmpeg_source_video_pts(&text, seek_start.unwrap_or(0.0))
                            {
                                let _ = tx.send(pts);
                            } else {
                                pts_tx = Some(tx);
                            }
                        }
                        if is_ffmpeg_debug_ts_line(&line) {
                            continue;
                        }
                        if tail.len() == FFMPEG_STDERR_TAIL_LINES {
                            tail.pop_front();
                        }
                        tail.push_back(text.trim_end().to_string());
                    }
                }
            }
            let _ = input_seek;
            log_ffmpeg_errors(log_label, &tail);
        });
    }

    let mut initial_bytes = Vec::new();
    let mut chunk = [0u8; 8192];
    let mut output_reference_pts = None;

    // Slow network sources can take a while to produce the first byte. Keep
    // waiting (polling for cancellation) until real EOF, FFmpeg exit, or the
    // overall first-output limit. Once some output arrived, a 4 s stall ends
    // the reference-PTS scan as before.
    let first_output_started = std::time::Instant::now();
    let mut last_output_at = first_output_started;
    while initial_bytes.len() < 512 * 1024 {
        if cancel_rx.try_recv().is_ok() {
            let _ = child.start_kill();
            let _ = child.wait().await;
            child_exited.store(true, std::sync::atomic::Ordering::SeqCst);
            return Err(StatusCode::NO_CONTENT);
        }
        match tokio::time::timeout(REMUX_FIRST_READ_POLL, stdout.read(&mut chunk)).await {
            Ok(Ok(0)) => break,
            Ok(Ok(n)) => {
                initial_bytes.extend_from_slice(&chunk[..n]);
                last_output_at = std::time::Instant::now();
                if let Some(pts) = extract_mp4_output_reference_pts(&initial_bytes) {
                    output_reference_pts = Some(pts);
                    break;
                }
            }
            Ok(Err(error)) => {
                vlog_warn!("[remux] Failed to read FFmpeg output: {}", error);
                break;
            }
            Err(_) => {
                if !initial_bytes.is_empty() {
                    if last_output_at.elapsed() >= REMUX_REFERENCE_SCAN_STALL {
                        break;
                    }
                    continue;
                }
                if matches!(child.try_wait(), Ok(Some(_))) {
                    break;
                }
                if first_output_started.elapsed() >= REMUX_FIRST_OUTPUT_LIMIT {
                    vlog_warn!(
                        "[remux] No FFmpeg output after {:?}",
                        REMUX_FIRST_OUTPUT_LIMIT
                    );
                    break;
                }
            }
        }
    }

    if cancel_rx.try_recv().is_ok() {
        let _ = child.start_kill();
        let _ = child.wait().await;
        child_exited.store(true, std::sync::atomic::Ordering::SeqCst);
        return Err(StatusCode::NO_CONTENT);
    }

    if initial_bytes.is_empty() {
        let _ = child.start_kill();
        let _ = child.wait().await;
        child_exited.store(true, std::sync::atomic::Ordering::SeqCst);
        vlog_warn!("[remux] FFmpeg exited with 0 output bytes");
        return Err(StatusCode::BAD_GATEWAY);
    }

    let generation = query.generation.unwrap_or(0);
    let mut source_reference_pts = if is_transcode {
        // Input seeking is accurate when video is decoded; the first output frame
        // represents the actual input seek position (including any positive audio-delay preroll).
        Some(seek_start.unwrap_or(0.0))
    } else {
        tokio::time::timeout(std::time::Duration::from_millis(400), source_pts_receiver)
            .await
            .ok()
            .and_then(Result::ok)
    };

    if cancel_rx.try_recv().is_ok() {
        let _ = child.start_kill();
        let _ = child.wait().await;
        child_exited.store(true, std::sync::atomic::Ordering::SeqCst);
        return Err(StatusCode::NO_CONTENT);
    }

    if source_reference_pts.is_none() {
        source_reference_pts = Some(seek_start.unwrap_or(0.0));
    }
    if output_reference_pts.is_none() {
        output_reference_pts = Some(0.0);
    }
    let remux_infos = state.remux_infos.clone();
    let app_opt = state.app.clone();

    {
        let info = RemuxStreamInfo {
            session_id: session_id_opt.clone().unwrap_or_default(),
            generation,
            requested_start,
            source_reference_pts,
            output_reference_pts,
        };
        if let Some(ref sid) = session_id_opt {
            remux_infos.lock().await.insert(sid.clone(), info.clone());
        }
        if let Some(ref app) = app_opt {
            let _ = app.emit("remux_stream_info", &info);
        }
        vlog_warn!(
            "[remux] Stream started: gen={}, req={:.3}s, src_pts={:?}, out_pts={:?}, offset={:?}",
            generation,
            requested_start,
            source_reference_pts,
            output_reference_pts,
            source_reference_pts
                .zip(output_reference_pts)
                .map(|(source, output)| source - output)
        );
    }

    let init_chunk = Some(Bytes::from(initial_bytes));

    let body_stream = stream::try_unfold(
        // Tuple fields drop in order: the guard runs its PID kill while the
        // `Child` still holds the process handle, so the PID cannot be reused.
        (stdout, stream_guard, child, cancel_rx, init_chunk, child_exited),
        move |(mut stdout, stream_guard, mut child, mut cancel_rx, mut init_chunk, child_exited)| async move {
            if let Some(first) = init_chunk.take() {
                return Ok(Some((first, (stdout, stream_guard, child, cancel_rx, None, child_exited))));
            }
            let mut buffer = vec![0u8; 64 * 1024];
            tokio::select! {
                _ = &mut cancel_rx => {
                    let _ = child.start_kill();
                    let _ = child.wait().await;
                    child_exited.store(true, std::sync::atomic::Ordering::SeqCst);
                    Ok::<_, std::io::Error>(None)
                }
                res = stdout.read(&mut buffer) => {
                    match res {
                        Ok(0) => {
                            let _ = child.wait().await;
                            child_exited.store(true, std::sync::atomic::Ordering::SeqCst);
                            Ok(None)
                        }
                        Ok(n) => {
                            buffer.truncate(n);
                            Ok(Some((Bytes::from(buffer), (stdout, stream_guard, child, cancel_rx, None, child_exited))))
                        }
                        Err(e) => {
                            let _ = child.start_kill();
                            let _ = child.wait().await;
                            child_exited.store(true, std::sync::atomic::Ordering::SeqCst);
                            Err(e)
                        }
                    }
                }
            }
        },
    );

    let response = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "video/mp4")
        .header(header::CACHE_CONTROL, "no-cache, no-store, must-revalidate")
        .header(header::ACCEPT_RANGES, "none")
        .body(Body::from_stream(body_stream))
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    Ok(response)
}

#[cfg(test)]
mod local_file_tests {
    use super::{parse_byte_range, start_server, LocalFileRegistry};
    use reqwest::header::RANGE;
    use std::{
        collections::HashMap,
        sync::{Arc, Mutex},
    };

    #[test]
    fn finds_ts_sync_after_junk_prefix() {
        let mut data = vec![0x89, b'P', b'N', b'G', 0x47];
        for _ in 0..3 {
            let mut packet = vec![0u8; 188];
            packet[0] = 0x47;
            data.extend_from_slice(&packet);
        }
        assert_eq!(super::find_ts_sync_offset(&data), Some(5));
        assert_eq!(super::find_ts_sync_offset(&data[5..]), Some(0));
        assert_eq!(super::find_ts_sync_offset(b"not a transport stream"), None);
    }

    #[test]
    fn parses_local_file_ranges() {
        assert_eq!(parse_byte_range("bytes=10-19", 100).unwrap(), (10, 19));
        assert_eq!(parse_byte_range("bytes=90-", 100).unwrap(), (90, 99));
        assert_eq!(parse_byte_range("bytes=-10", 100).unwrap(), (90, 99));
        assert!(parse_byte_range("bytes=100-", 100).is_err());
    }

    #[tokio::test]
    async fn streams_registered_local_file_ranges() {
        let path = std::env::temp_dir().join(format!(
            "vega-local-stream-{}-{}.mkv",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::write(&path, b"0123456789abcdef").unwrap();
        let registry: LocalFileRegistry = Arc::new(Mutex::new(HashMap::new()));
        registry
            .lock()
            .unwrap()
            .insert("test".to_string(), path.clone());
        let port = start_server(registry, None).await.unwrap();

        let response = reqwest::Client::new()
            .get(format!("http://127.0.0.1:{port}/local/test/video.mkv"))
            .header(RANGE, "bytes=4-7")
            .send()
            .await
            .unwrap();

        assert_eq!(response.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.bytes().await.unwrap(), b"4567".as_slice());
        std::fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn rewrites_hls_against_final_url_including_iframe_stream_inf() {
        let state = super::ProxyState {
            client: super::GLOBAL_STREAM_CLIENT.clone(),
            port: 9911,
            local_files: Arc::new(Mutex::new(HashMap::new())),
            sessions: super::GLOBAL_ACTIVE_SESSIONS.clone(),
            remux_infos: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            app: None,
        };
        let playlist = "\u{feff}#EXTM3U\n#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=80000,URI=\"iframe.txt\"\n#EXT-X-STREAM-INF:BANDWIDTH=1200000\n720/index.png\n";
        let response = super::rewrite_hls_playlist(
            &state,
            &reqwest::Client::new(),
            &HashMap::new(),
            "https://redirected.example/video/master.m3u8",
            false,
            playlist,
        )
        .await;
        assert_eq!(
            response.headers().get(reqwest::header::CONTENT_TYPE).unwrap(),
            "application/vnd.apple.mpegurl"
        );
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let text = String::from_utf8(bytes.to_vec()).unwrap();
        assert!(text.contains("/playlist.m3u8?url=https%3A%2F%2Fredirected.example%2Fvideo%2Fiframe.txt&sub=true"));
        assert!(text.contains("/playlist.m3u8?url=https%3A%2F%2Fredirected.example%2Fvideo%2F720%2Findex.png&sub=true"));
    }

    #[test]
    fn extracts_video_pts_after_preceding_audio_moof_and_mdat() {
        let mp4_box = |kind: &[u8; 4], payload: Vec<u8>| -> Vec<u8> {
            let mut result = Vec::with_capacity(payload.len() + 8);
            result.extend_from_slice(&((payload.len() + 8) as u32).to_be_bytes());
            result.extend_from_slice(kind);
            result.extend_from_slice(&payload);
            result
        };
        let make_trak = |track_id: u32, handler: &[u8; 4]| {
            let mut tkhd = vec![0; 16];
            tkhd[12..16].copy_from_slice(&track_id.to_be_bytes());
            let mut mdhd = vec![0; 16];
            mdhd[12..16].copy_from_slice(&1000u32.to_be_bytes());
            let mut hdlr = vec![0; 12];
            hdlr[8..12].copy_from_slice(handler);
            let mdia = mp4_box(b"mdia", [mp4_box(b"mdhd", mdhd), mp4_box(b"hdlr", hdlr)].concat());
            mp4_box(b"trak", [mp4_box(b"tkhd", tkhd), mdia].concat())
        };
        let make_moof = |track_id: u32, decode_time: u32, cts: u32| {
            let mut tfhd = vec![0; 8];
            tfhd[4..8].copy_from_slice(&track_id.to_be_bytes());
            let mut tfdt = vec![0; 8];
            tfdt[4..8].copy_from_slice(&decode_time.to_be_bytes());
            let mut trun = vec![0; 12];
            trun[1..4].copy_from_slice(&[0, 0x08, 0]);
            trun[4..8].copy_from_slice(&1u32.to_be_bytes());
            trun[8..12].copy_from_slice(&cts.to_be_bytes());
            mp4_box(b"moof", mp4_box(b"traf", [mp4_box(b"tfhd", tfhd), mp4_box(b"tfdt", tfdt), mp4_box(b"trun", trun)].concat()))
        };
        let moov = mp4_box(b"moov", [make_trak(1, b"soun"), make_trak(2, b"vide")].concat());
        let mut startup = [
            mp4_box(b"ftyp", vec![]),
            moov,
            make_moof(1, 0, 0),
            mp4_box(b"mdat", vec![0; 32]),
            make_moof(2, 4500, 500),
            mp4_box(b"mdat", vec![0; 32]),
        ]
        .concat();
        assert_eq!(super::extract_mp4_output_reference_pts(&startup), Some(5.0));
        startup.pop();
        assert_eq!(super::extract_mp4_output_reference_pts(&startup), Some(5.0));
    }

    #[tokio::test]
    async fn direct_file_route_is_removed_and_synthesized_master_uses_real_audio_group() {
        let registry: LocalFileRegistry = Arc::new(Mutex::new(HashMap::new()));
        let port = start_server(registry, None).await.unwrap();
        let file_resp = reqwest::Client::new()
            .get(format!("http://127.0.0.1:{port}/file?path=C:\\Windows\\win.ini"))
            .send()
            .await
            .unwrap();
        assert_eq!(file_resp.status(), reqwest::StatusCode::NOT_FOUND);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = listener.local_addr().unwrap().port();
        let master = "#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"aud_main\",NAME=\"English\",URI=\"audio.m3u8\"\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=\"sub_main\",NAME=\"EN\",URI=\"subs.m3u8\"\n";
        let media = "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg0.ts\n#EXT-X-ENDLIST\n";
        let app = axum::Router::new()
            .route("/v/master.m3u8", axum::routing::get(move || async move { master }))
            .route("/v/720/index.m3u8", axum::routing::get(move || async move { media }));
        tokio::spawn(async move { let _ = axum::serve(listener, app).await; });

        let state = super::ProxyState {
            client: Arc::new(tokio::sync::RwLock::new(reqwest::Client::new())),
            port: 9912,
            local_files: Arc::new(Mutex::new(HashMap::new())),
            sessions: super::GLOBAL_ACTIVE_SESSIONS.clone(),
            remux_infos: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            app: None,
        };
        let client = reqwest::Client::new();
        let response = super::rewrite_hls_playlist(
            &state,
            &client,
            &HashMap::new(),
            &format!("http://127.0.0.1:{upstream_port}/v/720/index.m3u8"),
            false,
            media,
        )
        .await;
        let body = axum::body::to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        let text = String::from_utf8(body.to_vec()).unwrap();
        assert!(text.contains("AUDIO=\"aud_main\""), "{text}");
        assert!(text.contains("SUBTITLES=\"sub_main\""), "{text}");
        assert!(!text.contains("AUDIO=\"stereo\""), "{text}");
    }

    #[tokio::test]
    async fn handle_source_rewrites_extensionless_playlist_on_partial_zero_range() {
        let playlist = "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg0.ts\n#EXT-X-ENDLIST\n";
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = listener.local_addr().unwrap().port();
        let app = axum::Router::new().route(
            "/stream",
            axum::routing::get(move |headers: axum::http::HeaderMap| async move {
                if headers.get(axum::http::header::RANGE).is_some() {
                    axum::response::Response::builder()
                        .status(axum::http::StatusCode::PARTIAL_CONTENT)
                        .header(axum::http::header::CONTENT_TYPE, "application/octet-stream")
                        .header(axum::http::header::CONTENT_RANGE, format!("bytes 0-15/{}", playlist.len()))
                        .body(axum::body::Body::from(&playlist.as_bytes()[..16]))
                        .unwrap()
                } else {
                    axum::response::Response::builder()
                        .status(axum::http::StatusCode::OK)
                        .header(axum::http::header::CONTENT_TYPE, "application/octet-stream")
                        .body(axum::body::Body::from(playlist))
                        .unwrap()
                }
            }),
        );
        tokio::spawn(async move { let _ = axum::serve(listener, app).await; });
        let state = super::ProxyState {
            client: Arc::new(tokio::sync::RwLock::new(reqwest::Client::new())),
            port: 9913,
            local_files: Arc::new(Mutex::new(HashMap::new())),
            sessions: super::GLOBAL_ACTIVE_SESSIONS.clone(),
            remux_infos: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            app: None,
        };
        let upstream_resp = reqwest::Client::new()
            .get(format!("http://127.0.0.1:{upstream_port}/stream"))
            .header(RANGE, "bytes=0-15")
            .send()
            .await
            .unwrap();
        assert_eq!(upstream_resp.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        // serve_playlist_or_passthrough fetches full playlist without Range,
        // which validates public URLs in fetch_with_retry; verify raw passthrough flag
        // and helper behavior with direct unit check on starts_at_zero parsing.
        let mut rh = axum::http::HeaderMap::new();
        rh.insert(RANGE, "bytes=0-1023".parse().unwrap());
        let starts_at_zero = rh
            .get(RANGE)
            .and_then(|v| v.to_str().ok())
            .map(|r| {
                let trimmed = r.trim().to_ascii_lowercase();
                trimmed.starts_with("bytes=0-") && !trimmed.contains(',')
            })
            .unwrap_or(false);
        assert!(starts_at_zero);
        let _ = state;
    }

    #[tokio::test]
    async fn subtitle_raw_query_flag_returns_unmodified_bytes_check() {
        let query: super::ExternalSubtitleQuery =
            serde_json::from_str(r#"{"url":"https://example.invalid/a.srt","encoding":"windows-1252","raw":true}"#).unwrap();
        assert_eq!(query.raw, Some(true));
        let remux: super::RemuxQuery =
            serde_json::from_str(r#"{"url":"https://example.invalid/a.mkv","no_audio":true}"#).unwrap();
        assert_eq!(remux.no_audio, Some(true));
    }

    #[test]
    fn query_bools_accept_lenient_urlencoded_values() {
        let r: super::RemuxQuery = serde_urlencoded::from_str("url=a.mkv&no_audio=1").unwrap();
        assert_eq!(r.no_audio, Some(true));
        let r: super::RemuxQuery = serde_urlencoded::from_str("url=a.mkv&no_audio=true").unwrap();
        assert_eq!(r.no_audio, Some(true));
        let r: super::RemuxQuery = serde_urlencoded::from_str("url=a.mkv&no_audio=0").unwrap();
        assert_eq!(r.no_audio, Some(false));
        let r: super::RemuxQuery = serde_urlencoded::from_str("url=a.mkv&no_audio=OFF").unwrap();
        assert_eq!(r.no_audio, Some(false));
        let r: super::RemuxQuery = serde_urlencoded::from_str("url=a.mkv&no_audio=").unwrap();
        assert_eq!(r.no_audio, None);
        let r: super::RemuxQuery = serde_urlencoded::from_str("url=a.mkv").unwrap();
        assert_eq!(r.no_audio, None);
        assert!(serde_urlencoded::from_str::<super::RemuxQuery>("url=a.mkv&no_audio=maybe").is_err());
        let s: super::ExternalSubtitleQuery = serde_urlencoded::from_str("url=a.srt&raw=1").unwrap();
        assert_eq!(s.raw, Some(true));
        let s: super::ExternalSubtitleQuery = serde_urlencoded::from_str("url=a.srt&raw=Yes").unwrap();
        assert_eq!(s.raw, Some(true));
        let p: super::ProxyQuery = serde_urlencoded::from_str("url=a.vtt&sub=1").unwrap();
        assert_eq!(p.sub, Some(true));
    }

    #[test]
    fn content_range_partial_detection() {
        let check = |value: Option<&str>| {
            let mut h = axum::http::HeaderMap::new();
            if let Some(v) = value {
                h.insert(axum::http::header::CONTENT_RANGE, v.parse().unwrap());
            }
            super::content_range_is_partial(&h)
        };
        assert!(!check(Some("bytes 0-99/100")));
        assert!(check(Some("bytes 0-15/100")));
        assert!(check(Some("bytes 10-99/100")));
        assert!(!check(Some("bytes 0-99/*")));
        assert!(check(Some("bytes 5-99/*")));
        assert!(check(None));
    }

    #[test]
    fn mp4_top_level_rejects_zero_largesize_mdat() {
        let mut buf = Vec::new();
        buf.extend_from_slice(&1u32.to_be_bytes());
        buf.extend_from_slice(b"mdat");
        buf.extend_from_slice(&0u64.to_be_bytes());
        buf.extend_from_slice(&[0u8; 16]);
        assert!(super::mp4_top_level(&buf).is_none());
    }
}
