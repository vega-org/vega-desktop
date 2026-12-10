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

    let output = tokio::time::timeout(std::time::Duration::from_secs(25), cmd.output())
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

            let bit_depth = s
                .bits_per_raw_sample
                .as_ref()
                .and_then(|b| b.parse::<u32>().ok())
                .or_else(|| {
                    if let Some(ref pix) = s.pix_fmt {
                        if pix.contains("10") {
                            Some(10)
                        } else if pix.contains("12") {
                            Some(12)
                        } else {
                            Some(8)
                        }
                    } else {
                        None
                    }
                });

            let is_bitmap_sub = match codec_name.as_deref() {
                Some("hdmv_pgs_subtitle") | Some("dvd_subtitle") | Some("dvdsub") => true,
                _ => false,
            };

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
    buffer: Arc<Mutex<String>>,
    notify: Arc<Notify>,
    is_done: Arc<AtomicBool>,
}

pub struct SubExtractionHandle {
    pub sub_index: u32,
    pub cancel_tx: tokio::sync::oneshot::Sender<()>,
    pub pid: Option<u32>,
}

lazy_static! {
    static ref ACTIVE_EXTRACTIONS: Mutex<HashMap<String, ActiveSubExtraction>> =
        Mutex::new(HashMap::new());
    static ref SOURCE_ACTIVE_EXTRACT: Mutex<HashMap<String, SubExtractionHandle>> =
        Mutex::new(HashMap::new());
}

pub async fn cancel_subtitle_extractions_internal(source: Option<String>) -> Result<(), String> {
    let mut src_map = SOURCE_ACTIVE_EXTRACT.lock().await;
    if let Some(src) = source {
        let clean = crate::ffmpeg_resolver::clean_source(&src);
        if let Some(handle) = src_map.remove(&clean) {
            let _ = handle.cancel_tx.send(());
            if let Some(pid) = handle.pid {
                crate::process_guard::kill_pid(pid);
            }
        }
    } else {
        for (_src, handle) in src_map.drain() {
            let _ = handle.cancel_tx.send(());
            if let Some(pid) = handle.pid {
                crate::process_guard::kill_pid(pid);
            }
        }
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
}

pub fn get_subs_cache_dir() -> std::path::PathBuf {
    let dir = std::env::temp_dir().join("vega_subs_cache");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

pub fn compute_sub_cache_key(source: &str, sub_index: u32) -> String {
    // Strip query parameters if URL so signed expiration tokens don't change cache key
    let base = if let Some((path, _)) = source.split_once('?') {
        path
    } else {
        source
    };
    // Deterministic FNV-1a 64-bit hash
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in base.as_bytes() {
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
    {
        let mut src_map = SOURCE_ACTIVE_EXTRACT.lock().await;
        let should_cancel = src_map
            .get(&clean_source)
            .map(|handle| handle.sub_index != sub_index)
            .unwrap_or(false);
        if should_cancel {
            if let Some(prev) = src_map.remove(&clean_source) {
                let _ = prev.cancel_tx.send(());
                if let Some(pid) = prev.pid {
                    crate::process_guard::kill_pid(pid);
                }
            }
        }
    }

    // 2. Resolve FFmpeg before registering an active extraction so errors cannot leak ACTIVE_EXTRACTIONS
    let ffmpeg_path = ffmpeg_resolver::get_ffmpeg_path()?;

    // 3. Check if extraction is already active
    let (active, is_new) = {
        let mut map = ACTIVE_EXTRACTIONS.lock().await;
        if let Some(existing) = map.get(&cache_key) {
            (existing.clone(), false)
        } else {
            let new_active = ActiveSubExtraction {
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

    let mut child = match cmd.spawn() {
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
                    let _ = child.kill().await;
                    if let Some(p) = pid {
                        crate::process_guard::kill_pid(p);
                    }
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
            map.remove(&cache_key_clone);
        }
        {
            let mut src_map = SOURCE_ACTIVE_EXTRACT.lock().await;
            if let Some(handle) = src_map.get(&clean_source_clone) {
                if handle.sub_index == sub_index {
                    src_map.remove(&clean_source_clone);
                }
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
        .arg("-copyts");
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

    let mut child = cmd
        .spawn()
        .map_err(|error| format!("Failed to extract subtitle window: {error}"))?;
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
    while tokio::time::Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(remaining, stdout.read(&mut chunk)).await {
            Ok(Ok(0)) => break,
            Ok(Ok(count)) => {
                output.extend_from_slice(&chunk[..count]);
                // Return a small usable window quickly. The complete track keeps
                // extracting into the regular subtitle cache in parallel.
                if output.windows(3).filter(|window| *window == b"-->").count() >= max_cues {
                    break;
                }
            }
            Ok(Err(error)) => {
                let _ = child.kill().await;
                return Err(format!("Failed reading subtitle window: {error}"));
            }
            Err(_) => break,
        }
    }
    let _ = child.kill().await;
    let _ = child.wait().await;
    let error_bytes = stderr_task.await.unwrap_or_default();
    let text = crate::subtitle_encoding::decode_subtitle_bytes(&output, Some("auto"));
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

    let output = match tokio::time::timeout(std::time::Duration::from_millis(1500), cmd.output()).await {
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
