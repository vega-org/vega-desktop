use serde::Deserialize;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscordActivityPayload {
    pub details: String,
    pub state: Option<String>,
    pub large_image: String,
    pub large_text: Option<String>,
    pub small_image: Option<String>,
    pub small_text: Option<String>,
    pub button_label: Option<String>,
    pub button_url: Option<String>,
    pub start_seconds: Option<i64>,
    pub end_seconds: Option<i64>,
    pub client_id: Option<String>,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod imp {
    use super::DiscordActivityPayload;
    use serde_json::{json, Value};
    use std::io::{Read, Write};
    use std::sync::{LazyLock, Mutex};
    #[cfg(unix)]
    use std::os::unix::net::UnixStream;
    #[cfg(unix)]
    use std::path::PathBuf;
    #[cfg(unix)]
    use std::time::Duration;

    const DEFAULT_CLIENT_ID: &str = "1583006561654022216";
    const OP_HANDSHAKE: u32 = 0;
    const OP_FRAME: u32 = 1;
    const OP_CLOSE: u32 = 2;
    const MAX_TEXT_CHARS: usize = 128;
    const MAX_IMAGE_CHARS: usize = 300;
    const MAX_FRAME_LEN: usize = 65_536;

    #[cfg(windows)]
    type IpcStream = std::fs::File;
    #[cfg(unix)]
    type IpcStream = UnixStream;

    struct IpcConnection {
        stream: IpcStream,
        client_id: String,
    }

    static CONNECTION: LazyLock<Mutex<Option<IpcConnection>>> = LazyLock::new(|| Mutex::new(None));
    static NONCE: LazyLock<std::sync::atomic::AtomicU64> =
        LazyLock::new(|| std::sync::atomic::AtomicU64::new(1));

    pub(crate) fn encode_frame(opcode: u32, payload: &Value) -> Result<Vec<u8>, String> {
        let body = serde_json::to_vec(payload).map_err(|e| e.to_string())?;
        if body.len() > MAX_FRAME_LEN {
            return Err("Discord IPC frame exceeds limit".to_string());
        }
        let mut frame = Vec::with_capacity(8 + body.len());
        frame.extend_from_slice(&opcode.to_le_bytes());
        frame.extend_from_slice(&(body.len() as u32).to_le_bytes());
        frame.extend_from_slice(&body);
        Ok(frame)
    }

    pub(crate) fn read_frame(stream: &mut impl Read) -> Result<(u32, Value), String> {
        let mut header = [0u8; 8];
        stream.read_exact(&mut header).map_err(|e| e.to_string())?;
        let opcode = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
        let len = u32::from_le_bytes([header[4], header[5], header[6], header[7]]) as usize;
        if len > MAX_FRAME_LEN {
            return Err("Discord IPC response exceeds limit".to_string());
        }
        let mut body = vec![0u8; len];
        if len > 0 {
            stream.read_exact(&mut body).map_err(|e| e.to_string())?;
        }
        let value = if len == 0 {
            Value::Null
        } else {
            serde_json::from_slice(&body).map_err(|e| e.to_string())?
        };
        Ok((opcode, value))
    }

    pub(crate) fn normalize_text(value: Option<&str>) -> Option<String> {
        let raw = value?;
        let filtered: String = raw
            .chars()
            .filter(|ch| !ch.is_control() || *ch == ' ')
            .collect();
        let trimmed = filtered.trim();
        if trimmed.is_empty() {
            return None;
        }
        let count = trimmed.chars().count();
        let bounded = if count > MAX_TEXT_CHARS {
            let mut prefix: String = trimmed.chars().take(MAX_TEXT_CHARS - 1).collect();
            prefix = prefix.trim_end().to_string();
            prefix.push('…');
            prefix
        } else {
            trimmed.to_string()
        };
        if bounded.chars().count() == 1 {
            Some(format!("{bounded}\u{200b}"))
        } else {
            Some(bounded)
        }
    }

    pub(crate) fn validate_https_url(value: Option<&str>, max_len: usize) -> Option<String> {
        let trimmed = value?.trim();
        if trimmed.is_empty() || trimmed.len() > max_len {
            return None;
        }
        if !trimmed.starts_with("https://") {
            return None;
        }
        if trimmed.chars().any(|ch| ch.is_whitespace() || ch.is_control() || ch == '\\') {
            return None;
        }
        let parsed = url::Url::parse(trimmed).ok()?;
        if parsed.scheme() != "https" || parsed.host_str().is_none() || !parsed.username().is_empty() || parsed.password().is_some() {
            return None;
        }
        let host = parsed.host_str()?.to_ascii_lowercase();
        if host == "localhost" || host == "127.0.0.1" || host == "::1" || host.ends_with(".local") {
            return None;
        }
        if let Ok(ip) = host.trim_matches(['[', ']']).parse::<std::net::IpAddr>() {
            match ip {
                std::net::IpAddr::V4(v4) if v4.is_private() || v4.is_loopback() || v4.is_link_local() => {
                    return None;
                }
                std::net::IpAddr::V6(v6) if v6.is_loopback() => return None,
                _ => {}
            }
        }
        Some(parsed.to_string())
    }

    pub(crate) fn validate_client_id(value: Option<&str>) -> String {
        if let Some(id) = value.map(str::trim) {
            if (15..=22).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit()) {
                return id.to_string();
            }
        }
        DEFAULT_CLIENT_ID.to_string()
    }

    fn build_activity_json(payload: &DiscordActivityPayload) -> Option<Value> {
        let details = normalize_text(Some(&payload.details))?;
        let mut activity = serde_json::Map::new();
        activity.insert("type".to_string(), json!(3));
        activity.insert("details".to_string(), json!(details));
        if let Some(state) = normalize_text(payload.state.as_deref()) {
            activity.insert("state".to_string(), json!(state));
        }

        let mut timestamps = serde_json::Map::new();
        if let Some(start) = payload.start_seconds.filter(|v| *v > 0) {
            timestamps.insert("start".to_string(), json!(start));
        }
        if let Some(end) = payload.end_seconds.filter(|v| *v > 0) {
            if payload.start_seconds.map(|s| end > s).unwrap_or(true) {
                timestamps.insert("end".to_string(), json!(end));
            }
        }
        if !timestamps.is_empty() {
            activity.insert("timestamps".to_string(), Value::Object(timestamps));
        }

        let mut assets = serde_json::Map::new();
        if let Some(large_image) = validate_https_url(Some(&payload.large_image), MAX_IMAGE_CHARS) {
            assets.insert("large_image".to_string(), json!(large_image));
        }
        if let Some(large_text) = normalize_text(payload.large_text.as_deref()) {
            assets.insert("large_text".to_string(), json!(large_text));
        }
        if let Some(small_image) = validate_https_url(payload.small_image.as_deref(), MAX_IMAGE_CHARS) {
            assets.insert("small_image".to_string(), json!(small_image));
        }
        if let Some(small_text) = normalize_text(payload.small_text.as_deref()) {
            assets.insert("small_text".to_string(), json!(small_text));
        }
        if !assets.is_empty() {
            activity.insert("assets".to_string(), Value::Object(assets));
        }

        if let (Some(label), Some(url)) = (
            normalize_text(payload.button_label.as_deref()),
            validate_https_url(payload.button_url.as_deref(), 512),
        ) {
            activity.insert(
                "buttons".to_string(),
                json!([{ "label": label, "url": url }]),
            );
        }

        Some(Value::Object(activity))
    }

    #[cfg(windows)]
    fn open_stream() -> Option<IpcStream> {
        for index in 0..=9 {
            let path = format!(r"\\.\pipe\discord-ipc-{index}");
            if let Ok(file) = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&path)
            {
                return Some(file);
            }
        }
        None
    }

    #[cfg(unix)]
    fn unix_candidate_dirs() -> Vec<PathBuf> {
        let mut dirs = Vec::new();
        for key in ["XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"] {
            if let Some(val) = std::env::var_os(key) {
                if !val.is_empty() {
                    let base = PathBuf::from(val);
                    dirs.push(base.join("app").join("com.discordapp.Discord"));
                    dirs.push(base.join("snap.discord"));
                    dirs.push(base);
                }
            }
        }
        let tmp = PathBuf::from("/tmp");
        dirs.push(tmp.join("app").join("com.discordapp.Discord"));
        dirs.push(tmp.join("snap.discord"));
        dirs.push(tmp);
        dirs
    }

    #[cfg(unix)]
    fn open_stream() -> Option<IpcStream> {
        for dir in unix_candidate_dirs() {
            for index in 0..=9 {
                let path = dir.join(format!("discord-ipc-{index}"));
                if let Ok(stream) = UnixStream::connect(&path) {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
                    return Some(stream);
                }
            }
        }
        None
    }

    fn connect(client_id: &str) -> Option<IpcConnection> {
        let mut stream = open_stream()?;
        let handshake = json!({ "v": 1, "client_id": client_id });
        let bytes = encode_frame(OP_HANDSHAKE, &handshake).ok()?;
        stream.write_all(&bytes).ok()?;
        stream.flush().ok()?;
        let (opcode, _reply) = read_frame(&mut stream).ok()?;
        if opcode == OP_CLOSE {
            return None;
        }
        Some(IpcConnection {
            stream,
            client_id: client_id.to_string(),
        })
    }

    fn send_command(conn: &mut IpcConnection, activity: Value) -> Result<(), String> {
        let nonce = NONCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let command = json!({
            "cmd": "SET_ACTIVITY",
            "args": {
                "pid": std::process::id(),
                "activity": activity
            },
            "nonce": nonce.to_string()
        });
        let frame = encode_frame(OP_FRAME, &command)?;
        conn.stream.write_all(&frame).map_err(|e| e.to_string())?;
        conn.stream.flush().map_err(|e| e.to_string())?;
        let (opcode, _reply) = read_frame(&mut conn.stream)?;
        if opcode == OP_CLOSE {
            return Err("Discord closed IPC connection".to_string());
        }
        Ok(())
    }

    pub fn set_activity_blocking(payload: DiscordActivityPayload) -> Result<bool, String> {
        let Some(activity) = build_activity_json(&payload) else {
            return Ok(false);
        };
        let client_id = validate_client_id(payload.client_id.as_deref());
        let mut guard = CONNECTION
            .lock()
            .map_err(|_| "Discord IPC lock unavailable".to_string())?;

        if guard.as_ref().map(|c| c.client_id != client_id).unwrap_or(false) {
            *guard = None;
        }

        for attempt in 0..2 {
            if guard.is_none() {
                match connect(&client_id) {
                    Some(conn) => *guard = Some(conn),
                    None => return Ok(false),
                }
            }
            if let Some(conn) = guard.as_mut() {
                match send_command(conn, activity.clone()) {
                    Ok(()) => return Ok(true),
                    Err(_) => {
                        *guard = None;
                        if attempt == 1 {
                            return Ok(false);
                        }
                    }
                }
            }
        }
        Ok(false)
    }

    pub fn clear_activity_blocking() -> Result<bool, String> {
        let mut guard = CONNECTION
            .lock()
            .map_err(|_| "Discord IPC lock unavailable".to_string())?;
        let Some(conn) = guard.as_mut() else {
            return Ok(false);
        };
        match send_command(conn, Value::Null) {
            Ok(()) => Ok(true),
            Err(_) => {
                *guard = None;
                Ok(false)
            }
        }
    }

    pub fn shutdown() {
        let Ok(mut guard) = CONNECTION.lock() else {
            return;
        };
        if let Some(mut conn) = guard.take() {
            let _ = send_command(&mut conn, Value::Null);
            if let Ok(close) = encode_frame(OP_CLOSE, &json!({})) {
                let _ = conn.stream.write_all(&close);
                let _ = conn.stream.flush();
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::io::Cursor;

        #[test]
        fn wire_frame_round_trips_opcode_and_json() {
            let payload = json!({ "cmd": "SET_ACTIVITY", "nonce": "1" });
            let encoded = encode_frame(OP_FRAME, &payload).expect("encode");
            let mut cursor = Cursor::new(encoded);
            let (opcode, decoded) = read_frame(&mut cursor).expect("decode");
            assert_eq!(opcode, OP_FRAME);
            assert_eq!(decoded, payload);
        }

        #[test]
        fn normalize_text_clamps_pads_and_strips_controls() {
            assert_eq!(normalize_text(None), None);
            assert_eq!(normalize_text(Some("   \n\t  ")), None);
            assert_eq!(normalize_text(Some("A")), Some("A\u{200b}".to_string()));
            assert_eq!(normalize_text(Some("Bad\u{0007}Title")), Some("BadTitle".to_string()));
            let long = "x".repeat(200);
            let clamped = normalize_text(Some(&long)).expect("clamped");
            assert_eq!(clamped.chars().count(), MAX_TEXT_CHARS);
            assert!(clamped.ends_with('…'));
        }

        #[test]
        fn validate_https_url_rejects_local_and_insecure_inputs() {
            assert_eq!(validate_https_url(Some("file:///C:/secret.mkv"), 300), None);
            assert_eq!(validate_https_url(Some(r"C:\Movies\film.png"), 300), None);
            assert_eq!(validate_https_url(Some("http://example.com/a.png"), 300), None);
            assert_eq!(validate_https_url(Some("https://localhost/a.png"), 300), None);
            assert_eq!(validate_https_url(Some("https://127.0.0.1/a.png"), 300), None);
            assert_eq!(validate_https_url(Some("https://user:pass@example.com/a.png"), 300), None);
            assert_eq!(validate_https_url(Some("https://192.168.1.5/a.png"), 300), None);
            assert_eq!(
                validate_https_url(Some("https://cdn.example.com/poster.png"), 300),
                Some("https://cdn.example.com/poster.png".to_string())
            );
        }

        #[test]
        fn activity_json_omits_rejected_urls_and_uses_watching_type() {
            let payload = DiscordActivityPayload {
                details: "Example Show".to_string(),
                state: Some("Episode 1".to_string()),
                large_image: "file:///C:/Movies/poster.jpg".to_string(),
                large_text: Some("S1E1".to_string()),
                small_image: None,
                small_text: None,
                button_label: Some("Get Vega".to_string()),
                button_url: Some("http://insecure.example".to_string()),
                start_seconds: Some(100),
                end_seconds: Some(200),
                client_id: None,
            };
            let built = build_activity_json(&payload).expect("built");
            assert_eq!(built["type"], 3);
            assert_eq!(built["details"], "Example Show");
            assert_eq!(built["assets"].get("large_image"), None);
            assert_eq!(built.get("buttons"), None);
        }
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn shutdown_discord_rpc() {
    imp::shutdown();
}

#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn shutdown_discord_rpc() {}

#[tauri::command]
pub async fn discord_set_activity(payload: DiscordActivityPayload) -> Result<bool, String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        tauri::async_runtime::spawn_blocking(move || imp::set_activity_blocking(payload))
            .await
            .map_err(|e| e.to_string())?
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = payload;
        Ok(false)
    }
}

#[tauri::command]
pub async fn discord_clear_activity() -> Result<bool, String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        tauri::async_runtime::spawn_blocking(imp::clear_activity_blocking)
            .await
            .map_err(|e| e.to_string())?
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        Ok(false)
    }
}
