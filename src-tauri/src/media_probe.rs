use crate::ffmpeg_resolver;
use lazy_static::lazy_static;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::{Mutex, Notify};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProbeStreamInfo {
    pub index: u32,
    pub codec_type: String,
    pub codec_name: Option<String>,
    pub profile: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub fps: Option<f64>,
    pub bit_depth: Option<u32>,
    pub channels: Option<u32>,
    pub channel_layout: Option<String>,
    pub language: Option<String>,
    pub title: Option<String>,
    pub is_default: bool,
    pub is_bitmap_sub: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProbeChapterInfo {
    pub id: i64,
    pub title: String,
    pub start_time: f64,
    pub end_time: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaProbeResult {
    pub format_name: Option<String>,
    pub duration: f64,
    pub video_tracks: Vec<ProbeStreamInfo>,
    pub audio_tracks: Vec<ProbeStreamInfo>,
    pub subtitle_tracks: Vec<ProbeStreamInfo>,
    pub chapters: Vec<ProbeChapterInfo>,
}

#[derive(Deserialize)]
struct FfprobeOutput {
    format: Option<FfprobeFormat>,
    streams: Option<Vec<FfprobeStream>>,
    chapters: Option<Vec<FfprobeChapter>>,
}

#[derive(Deserialize)]
struct FfprobeFormat {
    format_name: Option<String>,
    duration: Option<String>,
}

#[derive(Deserialize)]
struct FfprobeStream {
    index: u32,
    codec_type: Option<String>,
    codec_name: Option<String>,
    profile: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    r_frame_rate: Option<String>,
    pix_fmt: Option<String>,
    bits_per_raw_sample: Option<String>,
    channels: Option<u32>,
    channel_layout: Option<String>,
    tags: Option<HashMap<String, String>>,
    disposition: Option<HashMap<String, i32>>,
}

#[derive(Deserialize)]
struct FfprobeChapter {
    id: i64,
    start_time: Option<String>,
    end_time: Option<String>,
    tags: Option<HashMap<String, String>>,
}

fn infer_bit_depth(bits_per_raw_sample: Option<&str>, pix_fmt: Option<&str>) -> Option<u32> {
    if let Some(bits) = bits_per_raw_sample
        .and_then(|b| b.parse::<u32>().ok())
        .filter(|&b| b > 0)
    {
        return Some(bits);
    }
    let pix = pix_fmt?.to_ascii_lowercase();
    if pix.contains("p16")
        || pix.contains("p016")
        || pix.contains("16le")
        || pix.contains("16be")
        || pix.contains("gray16")
    {
        Some(16)
    } else if pix.contains("p12")
        || pix.contains("p012")
        || pix.contains("12le")
        || pix.contains("12be")
        || pix.contains("gbrp12")
        || pix.contains("gray12")
    {
        Some(12)
    } else if pix.contains("p10")
        || pix.contains("p010")
        || pix.contains("10le")
        || pix.contains("10be")
        || pix.contains("rgb30")
        || pix.contains("gbrp10")
        || pix.contains("gray10")
    {
        Some(10)
    } else {
        Some(8)
    }
}

fn is_attached_pic_or_thumbnail(disposition: Option<&HashMap<String, i32>>) -> bool {
    let Some(d) = disposition else {
        return false;
    };
    d.get("attached_pic").copied().unwrap_or(0) == 1
        || d.get("timed_thumbnails").copied().unwrap_or(0) == 1
}

fn is_bitmap_subtitle_codec(codec_name: Option<&str>) -> bool {
    matches!(
        codec_name,
        Some("hdmv_pgs_subtitle")
            | Some("pgssub")
            | Some("dvd_subtitle")
            | Some("dvdsub")
            | Some("dvb_subtitle")
            | Some("dvbsub")
            | Some("xsub")
    )
}

fn trim_to_complete_srt_cues(raw: &[u8], max_cues: usize, reached_eof: bool) -> &[u8] {
    let markers: Vec<usize> = raw
        .windows(3)
        .enumerate()
        .filter_map(|(idx, window)| (window == b"-->").then_some(idx))
        .collect();
    if markers.len() <= max_cues {
        if reached_eof {
            return raw;
        }
        // If we stopped before EOF on a deadline, drop any trailing incomplete cue.
        if let Some(last_marker) = markers.last().copied() {
            if let Some(cue_end) = find_cue_boundary_after(raw, last_marker) {
                return &raw[..cue_end];
            }
            if let Some(prev_start) = find_cue_block_start_before(raw, last_marker) {
                return &raw[..prev_start];
            }
        }
        return raw;
    }
    let extra_marker = markers[max_cues];
    if let Some(cut) = find_cue_block_start_before(raw, extra_marker) {
        &raw[..cut]
    } else {
        &raw[..extra_marker]
    }
}

fn find_cue_boundary_after(raw: &[u8], pos: usize) -> Option<usize> {
    let bytes = &raw[pos..];
    let mut i = 0;
    while i + 1 < bytes.len() {
        if bytes[i] == b'\n' && bytes[i + 1] == b'\n' {
            return Some(pos + i + 2);
        }
        if i + 3 < bytes.len()
            && bytes[i] == b'\r'
            && bytes[i + 1] == b'\n'
            && bytes[i + 2] == b'\r'
            && bytes[i + 3] == b'\n'
        {
            return Some(pos + i + 4);
        }
        i += 1;
    }
    None
}

fn find_cue_block_start_before(raw: &[u8], marker_pos: usize) -> Option<usize> {
    let prefix = &raw[..marker_pos];
    let mut line_start = prefix.iter().rposition(|&b| b == b'\n').map_or(0, |p| p + 1);
    let prev_end = if line_start == 0 {
        return Some(0);
    } else {
        line_start - 1
    };
    let prev_line_start = prefix[..prev_end]
        .iter()
        .rposition(|&b| b == b'\n')
        .map_or(0, |p| p + 1);
    let prev_line = std::str::from_utf8(&prefix[prev_line_start..prev_end])
        .unwrap_or("")
        .trim();
    if !prev_line.is_empty() && prev_line.chars().all(|c| c.is_ascii_digit()) {
        line_start = prev_line_start;
    }
    Some(line_start)
}

fn format_headers_arg(headers: &HashMap<String, String>) -> Option<String> {
    let mut lines = Vec::new();
    let allowed = ["referer", "user-agent", "origin", "cookie", "authorization"];
    for (k, v) in headers {
        let lower = k.to_lowercase();
        if allowed.contains(&lower.as_str()) {
            let sanitized = v.replace('\r', "").replace('\n', "");
            lines.push(format!("{}: {}", k, sanitized));
        }
    }
    if lines.is_empty() {
        None
    } else {
        lines.push(String::new());
        Some(lines.join("\r\n"))
    }
}

pub async fn probe_media(
    source: &str,
    headers: Option<HashMap<String, String>>,
) -> Result<MediaProbeResult, String> {
    let ffprobe_path = ffmpeg_resolver::get_ffprobe_path()?;
    let mut cmd = Command::new(&ffprobe_path);

    #[cfg(target_os = "windows")]
    cmd.creation_flags(0x08000000);

    if let Some(parent) = ffprobe_path.parent().filter(|p| !p.as_os_str().is_empty()) {
        cmd.current_dir(parent);
        crate::ffmpeg_resolver::prepend_to_path_tokio(&mut cmd, parent);
    }

    cmd.arg("-v")
        .arg("error")
        .arg("-analyzeduration")
        .arg("5000000")
        .arg("-probesize")
        .arg("5000000")
        .arg("-show_format")
        .arg("-show_streams")
        .arg("-show_chapters")
        .arg("-of")
        .arg("json");

    let clean_source = crate::ffmpeg_resolver::clean_source(source);
    let is_network = clean_source.starts_with("http://") || clean_source.starts_with("https://");
    if is_network {
        if let Some(ref h) = headers {
            if let Some(formatted) = format_headers_arg(h) {
                cmd.arg("-headers").arg(formatted);
            }
        }
    }

    cmd.arg(crate::stream_server::ffmpeg_input_url(&clean_source, headers.as_ref()));
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);

    let output = tokio::time::timeout(
        std::time::Duration::from_secs(25),
        crate::process_guard::tokio_output(&mut cmd),
    )
    .await
        .map_err(|_| "ffprobe probe timed out".to_string())?
        .map_err(|e| format!("Failed to execute ffprobe: {}", e))?;

    if !output.status.success() {
        let err_str = String::from_utf8_lossy(&output.stderr);
        return Err(format!("ffprobe error: {}", err_str));
    }

    let parsed: FfprobeOutput = serde_json::from_slice(&output.stdout)
        .map_err(|e| format!("Failed to parse ffprobe json: {}", e))?;

    let duration = parsed
        .format
        .as_ref()
        .and_then(|f| f.duration.as_ref())
        .and_then(|d| d.parse::<f64>().ok())
        .unwrap_or(0.0);

    let format_name = parsed.format.and_then(|f| f.format_name);

    let mut video_tracks = Vec::new();
    let mut audio_tracks = Vec::new();
    let mut subtitle_tracks = Vec::new();

    if let Some(streams) = parsed.streams {
        for s in streams {
            let codec_type = s.codec_type.unwrap_or_default().to_lowercase();
            let codec_name = s.codec_name.map(|c| c.to_lowercase());
            let language = s.tags.as_ref().and_then(|t| {
                t.get("language")
                    .or_else(|| t.get("LANGUAGE"))
                    .or_else(|| t.get("lang"))
                    .cloned()
            });
            let title = s.tags.as_ref().and_then(|t| {
                t.get("title")
                    .or_else(|| t.get("TITLE"))
                    .cloned()
            });

            let is_default = s
                .disposition
                .as_ref()
                .and_then(|d| d.get("default"))
                .copied()
                .unwrap_or(0)
                == 1;

            let fps = s.r_frame_rate.and_then(|rate_str| {
                if let Some((num, den)) = rate_str.split_once('/') {
                    let n = num.parse::<f64>().ok()?;
                    let d = den.parse::<f64>().ok()?;
                    if d > 0.0 {
                        Some(n / d)
                    } else {
                        None
                    }
                } else {
                    rate_str.parse::<f64>().ok()
                }
            });

            let bit_depth = infer_bit_depth(s.bits_per_raw_sample.as_deref(), s.pix_fmt.as_deref());

            let is_bitmap_sub = is_bitmap_subtitle_codec(codec_name.as_deref());

            if codec_type == "video" && is_attached_pic_or_thumbnail(s.disposition.as_ref()) {
                continue;
            }

            let info = ProbeStreamInfo {
                index: s.index,
                codec_type: codec_type.clone(),
                codec_name,
                profile: s.profile,
                width: s.width,
                height: s.height,
                fps,
                bit_depth,
                channels: s.channels,
                channel_layout: s.channel_layout,
                language,
                title,
                is_default,
                is_bitmap_sub,
            };

            match codec_type.as_str() {
                "video" => video_tracks.push(info),
                "audio" => audio_tracks.push(info),
                "subtitle" => subtitle_tracks.push(info),
                _ => {}
            }
        }
    }

    let mut chapters = Vec::new();
    if let Some(chaps) = parsed.chapters {
        for c in chaps {
            let start_time = c
                .start_time
                .as_ref()
                .and_then(|t| t.parse::<f64>().ok())
                .unwrap_or(0.0);
            let end_time = c
                .end_time
                .as_ref()
                .and_then(|t| t.parse::<f64>().ok())
                .unwrap_or(0.0);
            let title = c
                .tags
                .as_ref()
                .and_then(|t| t.get("title").cloned())
                .unwrap_or_else(|| format!("Chapter {}", c.id));

            chapters.push(ProbeChapterInfo {
                id: c.id,
                title,
                start_time,
                end_time,
            });
        }
    }

    Ok(MediaProbeResult {
        format_name,
        duration,
        video_tracks,
        audio_tracks,
        subtitle_tracks,
        chapters,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubtitleUpdatePayload {
    pub source: String,
    pub track_index: u32,
    pub subtitles: String,
    pub is_final: bool,
}

#[derive(Clone)]
struct ActiveSubExtraction {
    extraction_id: u64,
    buffer: Arc<Mutex<String>>,
    notify: Arc<Notify>,
    is_done: Arc<AtomicBool>,
}

pub struct SubExtractionHandle {
    pub sub_index: u32,
    pub extraction_id: u64,
    pub cache_key: Option<String>,
    pub cancel_tx: tokio::sync::oneshot::Sender<()>,
    pub pid: Option<u32>,
}

pub struct WindowExtractionHandle {
    pub handle: SubExtractionHandle,
    pub window_start: f64,
}

/// A new window request whose start is at most this far after an in-flight
/// window for the same track (which therefore already covers it) does not
/// cancel that window. Farther requests are real seeks and cancel it.
const WINDOW_REUSE_TOLERANCE_SECS: f64 = 5.0;

fn window_covers_request(in_flight_start: f64, in_flight_track: u32, start: f64, track: u32) -> bool {
    in_flight_track == track
        && in_flight_start <= start + 0.001
        && start - in_flight_start <= WINDOW_REUSE_TOLERANCE_SECS
}

static NEXT_EXTRACTION_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

lazy_static! {
    static ref ACTIVE_EXTRACTIONS: Mutex<HashMap<String, ActiveSubExtraction>> =
        Mutex::new(HashMap::new());
    static ref SOURCE_ACTIVE_EXTRACT: Mutex<HashMap<String, SubExtractionHandle>> =
        Mutex::new(HashMap::new());
    /// In-flight window extractions per source. More than one can run when
    /// nearby requests overlap (see `WINDOW_REUSE_TOLERANCE_SECS`).
    static ref WINDOW_ACTIVE_EXTRACT: Mutex<HashMap<String, Vec<WindowExtractionHandle>>> =
        Mutex::new(HashMap::new());
}

async fn kill_extraction_handle(handle: SubExtractionHandle) {
    if let Some(cache_key) = handle.cache_key {
        let mut active = ACTIVE_EXTRACTIONS.lock().await;
        if active
            .get(&cache_key)
            .is_some_and(|entry| entry.extraction_id == handle.extraction_id)
        {
            active.remove(&cache_key);
        }
    }
    let _ = handle.cancel_tx.send(());
    if let Some(pid) = handle.pid {
        crate::process_guard::kill_pid(pid);
    }
}

async fn remove_window_handle(source: &str, extraction_id: u64) {
    let mut win_map = WINDOW_ACTIVE_EXTRACT.lock().await;
    if let Some(handles) = win_map.get_mut(source) {
        handles.retain(|w| w.handle.extraction_id != extraction_id);
        if handles.is_empty() {
            win_map.remove(source);
        }
    }
}

pub async fn cancel_subtitle_extractions_internal(source: Option<String>) -> Result<(), String> {
    let mut to_kill = Vec::new();
    if let Some(src) = source {
        let clean = crate::ffmpeg_resolver::clean_source(&src);
        if let Some(handle) = SOURCE_ACTIVE_EXTRACT.lock().await.remove(&clean) {
            to_kill.push(handle);
        }
        if let Some(handles) = WINDOW_ACTIVE_EXTRACT.lock().await.remove(&clean) {
            to_kill.extend(handles.into_iter().map(|w| w.handle));
        }
    } else {
        to_kill.extend(SOURCE_ACTIVE_EXTRACT.lock().await.drain().map(|(_, h)| h));
        to_kill.extend(
            WINDOW_ACTIVE_EXTRACT
                .lock()
                .await
                .drain()
                .flat_map(|(_, handles)| handles.into_iter().map(|w| w.handle)),
        );
    }
    for handle in to_kill {
        kill_extraction_handle(handle).await;
    }
    Ok(())
}

pub fn cancel_all_active_extractions() {
    if let Ok(mut src_map) = SOURCE_ACTIVE_EXTRACT.try_lock() {
        for (_src, handle) in src_map.drain() {
            let _ = handle.cancel_tx.send(());
            if let Some(pid) = handle.pid {
                crate::process_guard::kill_pid(pid);
            }
        }
    }
    if let Ok(mut win_map) = WINDOW_ACTIVE_EXTRACT.try_lock() {
        for handle in win_map.drain().flat_map(|(_, handles)| handles.into_iter().map(|w| w.handle)) {
            let _ = handle.cancel_tx.send(());
            if let Some(pid) = handle.pid {
                crate::process_guard::kill_pid(pid);
            }
        }
    }
}

pub fn get_subs_cache_dir() -> std::path::PathBuf {
    let dir = std::env::temp_dir().join("vega_subs_cache");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

pub fn compute_sub_cache_key(source: &str, sub_index: u32) -> String {
    let canonical = if source.starts_with("http://") || source.starts_with("https://") {
        if let Ok(url) = url::Url::parse(source) {
            let mut key = format!(
                "{}://{}{}{}",
                url.scheme(),
                url.host_str().unwrap_or(""),
                url.port().map(|p| format!(":{p}")).unwrap_or_default(),
                url.path()
            );
            // Every query param is part of the key: providers put per-title
            // identifiers in names like `token`/`key`/`t`, so dropping
            // "signature-looking" params made different titles collide.
            // Sorting keeps the key stable across param reordering.
            let mut params: Vec<(String, String)> = url
                .query_pairs()
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect();
            params.sort();
            if !params.is_empty() {
                key.push('?');
                let mut serializer = url::form_urlencoded::Serializer::new(String::new());
                for (k, v) in &params {
                    serializer.append_pair(k, v);
                }
                key.push_str(&serializer.finish());
            }
            key
        } else {
            source.to_string()
        }
    } else {
        source.to_string()
    };
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in canonical.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{:016x}_{}", hash, sub_index)
}

pub async fn extract_subtitles_to_string(
    app: Option<tauri::AppHandle>,
    source: &str,
    sub_index: u32,
    headers: Option<HashMap<String, String>>,
) -> Result<String, String> {
    let clean_source = crate::ffmpeg_resolver::clean_source(source);

    let cache_dir = get_subs_cache_dir();
    let cache_key = compute_sub_cache_key(&clean_source, sub_index);
    let srt_path = cache_dir.join(format!("{}.srt", cache_key));
    let done_path = cache_dir.join(format!("{}.done", cache_key));

    // 1. Check if complete subtitle file exists in disk cache
    if srt_path.exists() {
        if let Ok(cached) = tokio::fs::read_to_string(&srt_path).await {
            if !cached.trim().is_empty() && cached.contains("-->") {
                if done_path.exists() {
                    return Ok(cached);
                }
            }
        }
    }

    // Cancel any in-flight extraction on this same source for a different subtitle track
    let prev_handle = {
        let mut src_map = SOURCE_ACTIVE_EXTRACT.lock().await;
        let should_cancel = src_map
            .get(&clean_source)
            .map(|handle| handle.sub_index != sub_index)
            .unwrap_or(false);
        if should_cancel {
            src_map.remove(&clean_source)
        } else {
            None
        }
    };
    if let Some(prev) = prev_handle {
        kill_extraction_handle(prev).await;
    }

    // 2. Resolve FFmpeg before registering an active extraction so errors cannot leak ACTIVE_EXTRACTIONS
    let ffmpeg_path = ffmpeg_resolver::get_ffmpeg_path()?;

    // 3. Check if extraction is already active
    let extraction_id = NEXT_EXTRACTION_ID.fetch_add(1, Ordering::Relaxed);
    let (active, is_new) = {
        let mut map = ACTIVE_EXTRACTIONS.lock().await;
        if let Some(existing) = map.get(&cache_key) {
            (existing.clone(), false)
        } else {
            let new_active = ActiveSubExtraction {
                extraction_id,
                buffer: Arc::new(Mutex::new(String::new())),
                notify: Arc::new(Notify::new()),
                is_done: Arc::new(AtomicBool::new(false)),
            };
            map.insert(cache_key.clone(), new_active.clone());
            (new_active, true)
        }
    };

    if !is_new {
        // If extraction is already running, check if it already has cues
        {
            let buf = active.buffer.lock().await;
            if buf.contains("-->") {
                return Ok(buf.clone());
            }
        }
        // Wait up to 2.0s for initial cues to arrive
        let _ = tokio::time::timeout(std::time::Duration::from_millis(2000), active.notify.notified()).await;
        let buf = active.buffer.lock().await.clone();
        return Ok(buf);
    }

    // 4. Setup and spawn FFmpeg for extraction
    let is_network = clean_source.starts_with("http://") || clean_source.starts_with("https://");
    let mut cmd = Command::new(&ffmpeg_path);

    #[cfg(target_os = "windows")]
    cmd.creation_flags(0x08000000);

    if let Some(parent) = ffmpeg_path.parent().filter(|p| !p.as_os_str().is_empty()) {
        cmd.current_dir(parent);
        crate::ffmpeg_resolver::prepend_to_path_tokio(&mut cmd, parent);
    }

    cmd.arg("-v").arg("error");

    if is_network {
        cmd.arg("-reconnect")
            .arg("1")
            .arg("-reconnect_at_eof")
            .arg("1")
            .arg("-reconnect_streamed")
            .arg("1")
            .arg("-reconnect_delay_max")
            .arg("5");

        if let Some(ref h) = headers {
            if let Some(formatted) = format_headers_arg(h) {
                cmd.arg("-headers").arg(formatted);
            }
        }
    }

    cmd.arg("-i")
        .arg(crate::stream_server::ffmpeg_input_url(&clean_source, headers.as_ref()))
        .arg("-map")
        .arg(format!("0:{}", sub_index))
        .arg("-vn")
        .arg("-an")
        .arg("-c:s")
        .arg("srt")
        .arg("-f")
        .arg("srt")
        .arg("-flush_packets")
        .arg("1")
        .arg("pipe:1");

    cmd.stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = match crate::process_guard::spawn_tokio(&mut cmd) {
        Ok(c) => c,
        Err(e) => {
            let mut map = ACTIVE_EXTRACTIONS.lock().await;
            map.remove(&cache_key);
            return Err(format!("Failed to spawn ffmpeg: {}", e));
        }
    };
    let pid = child.id();

    let stdout = match child.stdout.take() {
        Some(s) => s,
        None => {
            let mut map = ACTIVE_EXTRACTIONS.lock().await;
            map.remove(&cache_key);
            return Err("Failed to capture ffmpeg stdout".to_string());
        }
    };

    let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel::<()>();
    {
        let mut src_map = SOURCE_ACTIVE_EXTRACT.lock().await;
        src_map.insert(
            clean_source.clone(),
            SubExtractionHandle {
                sub_index,
                extraction_id,
                cache_key: Some(cache_key.clone()),
                cancel_tx,
                pid,
            },
        );
    }

    let buffer_clone = Arc::clone(&active.buffer);
    let notify_clone = Arc::clone(&active.notify);
    let is_done_clone = Arc::clone(&active.is_done);
    let srt_path_clone = srt_path.clone();
    let done_path_clone = done_path.clone();
    let cache_key_clone = cache_key.clone();
    let source_string = source.to_string();
    let clean_source_clone = clean_source.clone();
    let app_opt = app.clone();

    let spawn_time = std::time::Instant::now();
    let preview_source: String = clean_source.chars().take(80).collect();
    vlog_warn!("[subs] Starting extraction for track {} from {}", sub_index, preview_source);

    let initial_notified = active.notify.notified();
    tokio::pin!(initial_notified);
    initial_notified.as_mut().enable();

    tokio::spawn(async move {
        let mut reader = stdout;
        let mut chunk = [0u8; 8192];
        let mut pending: Vec<u8> = Vec::new();
        let mut last_progress_emit = std::time::Instant::now();
        let mut had_cues = false;

        loop {
            tokio::select! {
                _ = &mut cancel_rx => {
                    vlog_warn!("[subs] Extraction cancelled for track {} after {}ms", sub_index, spawn_time.elapsed().as_millis());
                    // `kill()` awaits exit of the owned child; no PID kill needed.
                    let _ = child.kill().await;
                    break;
                }
                res = reader.read(&mut chunk) => {
                    match res {
                        Ok(0) => {
                            if !pending.is_empty() {
                                let tail = String::from_utf8_lossy(&pending).into_owned();
                                pending.clear();
                                let mut lock = buffer_clone.lock().await;
                                lock.push_str(&tail);
                            }
                            break;
                        }
                        Ok(n) => {
                            pending.extend_from_slice(&chunk[..n]);
                            let mut text = String::new();
                            let mut pos = 0;
                            while pos < pending.len() {
                                match std::str::from_utf8(&pending[pos..]) {
                                    Ok(valid) => {
                                        text.push_str(valid);
                                        pos = pending.len();
                                    }
                                    Err(err) => {
                                        let valid_len = err.valid_up_to();
                                        if valid_len > 0 {
                                            if let Ok(valid) = std::str::from_utf8(&pending[pos..pos + valid_len]) {
                                                text.push_str(valid);
                                            }
                                            pos += valid_len;
                                        }
                                        if let Some(invalid_len) = err.error_len() {
                                            text.push('\u{FFFD}');
                                            pos += invalid_len;
                                        } else {
                                            // Incomplete multi-byte UTF-8 sequence at chunk end; carry to next read.
                                            break;
                                        }
                                    }
                                }
                            }
                            pending.drain(..pos);
                            let text = crate::subtitle_encoding::repair_mojibake(&text);
                            let is_first_cue;
                            let current;
                            {
                                let mut lock = buffer_clone.lock().await;
                                lock.push_str(&text);
                                is_first_cue = !had_cues && lock.contains("-->");
                                if is_first_cue {
                                    had_cues = true;
                                    vlog_warn!("[subs] First cue arrived for track {} after {}ms, buffer={}bytes", sub_index, spawn_time.elapsed().as_millis(), lock.len());
                                    notify_clone.notify_waiters();
                                }
                                current = lock.clone();
                            }

                            if current.contains("-->") && (is_first_cue || last_progress_emit.elapsed() >= std::time::Duration::from_millis(1500)) {
                                last_progress_emit = std::time::Instant::now();
                                let _ = tokio::fs::write(&srt_path_clone, &current).await;
                                if let Some(ref app) = app_opt {
                                    vlog_warn!("[subs] Emitting progressive update for track {}, len={}", sub_index, current.len());
                                    use tauri::Emitter;
                                    let _ = app.emit(
                                        "subtitles_updated",
                                        SubtitleUpdatePayload {
                                            source: source_string.clone(),
                                            track_index: sub_index,
                                            subtitles: current,
                                            is_final: false,
                                        },
                                    );
                                }
                            }
                        }
                        Err(e) => {
                            vlog_warn!("[subs] Error reading ffmpeg stdout: {}", e);
                            break;
                        }
                    }
                }
            }
        }

        let status = child.wait().await;
        let success = status.map(|s| s.success()).unwrap_or(false);
        let final_text = buffer_clone.lock().await.clone();

        if success && !final_text.trim().is_empty() && final_text.contains("-->") {
            let _ = tokio::fs::write(&srt_path_clone, &final_text).await;
            let _ = tokio::fs::write(&done_path_clone, "1").await;
        } else if !final_text.trim().is_empty() && final_text.contains("-->") {
            let _ = tokio::fs::write(&srt_path_clone, &final_text).await;
        }

        is_done_clone.store(true, Ordering::SeqCst);
        notify_clone.notify_waiters();

        if let Some(ref app) = app_opt {
            if !final_text.trim().is_empty() && final_text.contains("-->") {
                use tauri::Emitter;
                let _ = app.emit(
                    "subtitles_updated",
                    SubtitleUpdatePayload {
                        source: source_string.clone(),
                        track_index: sub_index,
                        subtitles: final_text,
                        // A cancelled extraction may still contain early cues,
                        // but it is not a complete track and must not replace
                        // the current-time subtitle window.
                        is_final: success,
                    },
                );
            }
        }

        {
            let mut map = ACTIVE_EXTRACTIONS.lock().await;
            if map
                .get(&cache_key_clone)
                .is_some_and(|entry| entry.extraction_id == extraction_id)
            {
                map.remove(&cache_key_clone);
            }
        }
        {
            let mut src_map = SOURCE_ACTIVE_EXTRACT.lock().await;
            if src_map
                .get(&clean_source_clone)
                .is_some_and(|handle| handle.extraction_id == extraction_id)
            {
                src_map.remove(&clean_source_clone);
            }
        }
    });

    // 5. Return initial subtitles quickly to caller (wait up to 2.0s for local/cached/fast sources)
    let _ = tokio::time::timeout(std::time::Duration::from_millis(2000), initial_notified).await;
    let initial = active.buffer.lock().await.clone();
    if !initial.trim().is_empty() && initial.contains("-->") {
        return Ok(initial);
    }

    Ok(initial)
}

pub async fn extract_subtitle_window(
    source: &str,
    sub_index: u32,
    start_time: f64,
    headers: Option<HashMap<String, String>>,
    max_cues: Option<u32>,
) -> Result<String, String> {
    // Small by default so the first response is fast; rolling fetches ahead
    // of the playhead ask for more.
    let max_cues = max_cues.unwrap_or(8).clamp(1, 500) as usize;
    let clean_source = crate::ffmpeg_resolver::clean_source(source);
    let cache_dir = get_subs_cache_dir();
    let cache_key = compute_sub_cache_key(&clean_source, sub_index);
    let cached_srt = cache_dir.join(format!("{}.srt", cache_key));
    let cached_done = cache_dir.join(format!("{}.done", cache_key));
    if cached_done.exists() && cached_srt.exists() {
        if let Ok(cached) = tokio::fs::read_to_string(&cached_srt).await {
            if cached.contains("-->") {
                return Ok(cached);
            }
        }
    }
    let ffmpeg_path = ffmpeg_resolver::get_ffmpeg_path()?;
    let window_start = if start_time.is_finite() {
        // Starting too far behind the playhead can fill the quick response
        // entirely with already-expired cues on dialogue-heavy tracks. Keep a
        // small overlap for a cue that began just before the current position.
        (start_time - 8.0).max(0.0)
    } else {
        0.0
    };
    let window_end = window_start + 330.0;
    let mut cmd = Command::new(&ffmpeg_path);

    #[cfg(target_os = "windows")]
    cmd.creation_flags(0x08000000);

    if let Some(parent) = ffmpeg_path.parent().filter(|p| !p.as_os_str().is_empty()) {
        cmd.current_dir(parent);
        crate::ffmpeg_resolver::prepend_to_path_tokio(&mut cmd, parent);
    }

    cmd.arg("-v").arg("error");
    if clean_source.starts_with("http://") || clean_source.starts_with("https://") {
        cmd.arg("-reconnect")
            .arg("1")
            .arg("-reconnect_at_eof")
            .arg("1")
            .arg("-reconnect_streamed")
            .arg("1")
            .arg("-reconnect_delay_max")
            .arg("5");
    }
    cmd.arg("-ss")
        .arg(format!("{window_start:.3}"))
        // Keep cue times absolute across windows, relative to the start of
        // the movie just like a full-track extraction and the player clock.
        .arg("-copyts")
        .arg("-start_at_zero");
    if clean_source.starts_with("http://") || clean_source.starts_with("https://") {
        if let Some(ref h) = headers {
            if let Some(formatted) = format_headers_arg(h) {
                cmd.arg("-headers").arg(formatted);
            }
        }
    }
    cmd.arg("-i")
        .arg(crate::stream_server::ffmpeg_input_url(&clean_source, headers.as_ref()))
        .arg("-map")
        .arg(format!("0:{sub_index}"))
        .arg("-vn")
        .arg("-an")
        .arg("-c:s")
        .arg("srt")
        .arg("-to")
        .arg(format!("{window_end:.3}"))
        .arg("-flush_packets")
        .arg("1")
        .arg("-f")
        .arg("srt")
        .arg("pipe:1")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    // Cancel in-flight windows for this source unless one already covers this
    // start (a nearby duplicate request); a far-away start is a real seek.
    let superseded: Vec<SubExtractionHandle> = {
        let mut win_map = WINDOW_ACTIVE_EXTRACT.lock().await;
        let mut superseded = Vec::new();
        if let Some(handles) = win_map.remove(&clean_source) {
            let (keep, cancel): (Vec<_>, Vec<_>) = handles.into_iter().partition(|w| {
                window_covers_request(w.window_start, w.handle.sub_index, window_start, sub_index)
            });
            superseded.extend(cancel.into_iter().map(|w| w.handle));
            if !keep.is_empty() {
                win_map.insert(clean_source.clone(), keep);
            }
        }
        superseded
    };
    for prev in superseded {
        kill_extraction_handle(prev).await;
    }

    let mut child = crate::process_guard::spawn_tokio(&mut cmd)
        .map_err(|error| format!("Failed to extract subtitle window: {error}"))?;
    let child_pid = child.id();
    let window_extraction_id = NEXT_EXTRACTION_ID.fetch_add(1, Ordering::Relaxed);
    let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel::<()>();
    WINDOW_ACTIVE_EXTRACT
        .lock()
        .await
        .entry(clean_source.clone())
        .or_default()
        .push(WindowExtractionHandle {
            handle: SubExtractionHandle {
                sub_index,
                extraction_id: window_extraction_id,
                cache_key: None,
                cancel_tx,
                pid: child_pid,
            },
            window_start,
        });
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to capture subtitle window output".to_string())?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Failed to capture subtitle window errors".to_string())?;
    let stderr_task = tokio::spawn(async move {
        let mut bytes = Vec::new();
        let _ = stderr.read_to_end(&mut bytes).await;
        bytes
    });

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
    let mut output = Vec::new();
    let mut chunk = [0u8; 8192];
    let mut reached_eof = false;
    let mut cancelled = false;
    while tokio::time::Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        tokio::select! {
            _ = &mut cancel_rx => {
                cancelled = true;
                break;
            }
            read_res = tokio::time::timeout(remaining, stdout.read(&mut chunk)) => {
                match read_res {
                    Ok(Ok(0)) => {
                        reached_eof = true;
                        break;
                    }
                    Ok(Ok(count)) => {
                        output.extend_from_slice(&chunk[..count]);
                        if output.windows(3).filter(|window| *window == b"-->").count() > max_cues {
                            break;
                        }
                    }
                    Ok(Err(error)) => {
                        let _ = child.kill().await;
                        remove_window_handle(&clean_source, window_extraction_id).await;
                        return Err(format!("Failed reading subtitle window: {error}"));
                    }
                    Err(_) => break,
                }
            }
        }
    }
    let _ = child.kill().await;
    let _ = child.wait().await;
    remove_window_handle(&clean_source, window_extraction_id).await;
    if cancelled {
        return Err("Subtitle window extraction cancelled".to_string());
    }
    let error_bytes = stderr_task.await.unwrap_or_default();
    let complete_bytes = trim_to_complete_srt_cues(&output, max_cues, reached_eof);
    let text = crate::subtitle_encoding::decode_subtitle_bytes(complete_bytes, Some("auto"));
    if text.contains("-->") {
        return Ok(text);
    }
    let error = String::from_utf8_lossy(&error_bytes).trim().to_string();
    Err(if error.is_empty() {
        "No subtitle cues found near the current position".to_string()
    } else {
        error
    })
}

pub async fn find_seek_keyframe(
    source: &str,
    target_time: f64,
    headers: Option<HashMap<String, String>>,
) -> Option<f64> {
    if target_time <= 0.05 {
        return Some(0.0);
    }

    let clean_source = crate::ffmpeg_resolver::clean_source(source);

    let ffprobe_path = match ffmpeg_resolver::get_ffprobe_path() {
        Ok(p) => p,
        Err(_) => return None,
    };

    let mut cmd = Command::new(&ffprobe_path);

    #[cfg(target_os = "windows")]
    cmd.creation_flags(0x08000000);

    if let Some(parent) = ffprobe_path.parent().filter(|p| !p.as_os_str().is_empty()) {
        cmd.current_dir(parent);
        crate::ffmpeg_resolver::prepend_to_path_tokio(&mut cmd, parent);
    }

    cmd.arg("-v")
        .arg("error")
        .arg("-select_streams")
        .arg("v:0")
        .arg("-show_entries")
        .arg("packet=pts_time,flags")
        .arg("-read_intervals")
        .arg(format!("{:.3}%+1", target_time))
        .arg("-of")
        .arg("csv=p=0");

    if clean_source.starts_with("http://") || clean_source.starts_with("https://") {
        if let Some(ref h) = headers {
            if let Some(formatted) = format_headers_arg(h) {
                cmd.arg("-headers").arg(formatted);
            }
        }
    }

    cmd.arg(crate::stream_server::ffmpeg_input_url(&clean_source, headers.as_ref()));
    cmd.stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);

    let output = match tokio::time::timeout(
        std::time::Duration::from_millis(1500),
        crate::process_guard::tokio_output(&mut cmd),
    )
    .await
    {
        Ok(Ok(o)) => o,
        _ => return None,
    };

    if !output.status.success() {
        return None;
    }

    let text = String::from_utf8_lossy(&output.stdout);
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some((pts_str, flags)) = trimmed.split_once(',') {
            if flags.contains('K') {
                if let Ok(pts) = pts_str.trim().parse::<f64>() {
                    return Some(pts);
                }
            }
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn infers_bit_depth_ignoring_zero_and_nv12() {
        assert_eq!(infer_bit_depth(Some("0"), Some("yuv420p10le")), Some(10));
        assert_eq!(infer_bit_depth(None, Some("nv12")), Some(8));
        assert_eq!(infer_bit_depth(None, Some("yuv420p12le")), Some(12));
        assert_eq!(infer_bit_depth(Some("10"), Some("yuv420p")), Some(10));
    }

    #[test]
    fn excludes_attached_pic_and_identifies_bitmap_subs() {
        let mut disp = HashMap::new();
        disp.insert("attached_pic".to_string(), 1);
        assert!(is_attached_pic_or_thumbnail(Some(&disp)));
        assert!(!is_attached_pic_or_thumbnail(None));
        assert!(is_bitmap_subtitle_codec(Some("dvb_subtitle")));
        assert!(is_bitmap_subtitle_codec(Some("xsub")));
        assert!(is_bitmap_subtitle_codec(Some("hdmv_pgs_subtitle")));
        assert!(!is_bitmap_subtitle_codec(Some("subrip")));
    }

    #[test]
    fn nearby_window_request_does_not_cancel_covering_window() {
        // Duplicate/nearby request on the same track: keep the in-flight window.
        assert!(window_covers_request(100.0, 3, 100.0, 3));
        assert!(window_covers_request(100.0, 3, 104.5, 3));
        // Real seek, earlier start, or another track: cancel.
        assert!(!window_covers_request(100.0, 3, 160.0, 3));
        assert!(!window_covers_request(100.0, 3, 95.0, 3));
        assert!(!window_covers_request(100.0, 3, 101.0, 4));
    }

    #[test]
    fn cache_key_includes_all_query_params_sorted() {
        let a = compute_sub_cache_key("https://cdn.example/stream?id=movieA&exp=100&sig=abc", 2);
        let b = compute_sub_cache_key("https://cdn.example/stream?id=movieB&exp=100&sig=abc", 2);
        let a_reordered = compute_sub_cache_key("https://cdn.example/stream?sig=abc&id=movieA&exp=100", 2);
        assert_ne!(a, b);
        assert_eq!(a, a_reordered);
        // Per-title tokens must not collide.
        for param in ["token", "key", "auth", "t", "e", "st"] {
            let x = compute_sub_cache_key(&format!("https://cdn.example/play?{param}=movie1"), 0);
            let y = compute_sub_cache_key(&format!("https://cdn.example/play?{param}=movie2"), 0);
            assert_ne!(x, y, "{param}");
        }
        assert_ne!(compute_sub_cache_key("https://cdn.example/play?token=a", 0), compute_sub_cache_key("https://cdn.example/play?token=a", 1));
    }

    #[test]
    fn trims_incomplete_trailing_srt_cues() {
        let raw = b"1\n00:00:01,000 --> 00:00:02,000\nFirst\n\n2\n00:00:03,000 --> 00:00:04,000\nSecond\n\n3\n00:00:05,000 --> 00:00:06,000\nPartial";
        let trimmed = std::str::from_utf8(trim_to_complete_srt_cues(raw, 2, false)).unwrap();
        assert!(trimmed.contains("First"));
        assert!(trimmed.contains("Second"));
        assert!(!trimmed.contains("Partial"));
    }
}
