use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use ring::digest::{Context, SHA256};

use crate::protocol::ByteRange;

pub const STAGING_DIR_NAME: &str = ".vega-sync-staging";
pub const ALLOWED_MEDIA_EXTENSIONS: &[&str] = &["mp4", "mkv", "webm", "mov", "avi", "m4v", "ts"];
pub const ALLOWED_SUBTITLE_EXTENSIONS: &[&str] = &["srt", "vtt", "ass"];

const HASH_BUF_BYTES: usize = 64 * 1024;
const MAX_COLLISION_ATTEMPTS: u32 = 999;

const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

pub fn validate_transfer_id(transfer_id: &str) -> Result<&str, String> {
    let trimmed = transfer_id.trim();
    if trimmed.len() < 8 || trimmed.len() > 64 {
        return Err("Transfer ID length must be between 8 and 64 characters".into());
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("Transfer ID contains invalid characters".into());
    }
    Ok(trimmed)
}

pub fn validate_extension(file_name: &str, is_subtitle: bool) -> Result<String, String> {
    let base = file_name
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim();
    if base.is_empty() {
        return Err("Missing file name".into());
    }
    let ext = Path::new(base)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .ok_or_else(|| "File name must include an allowed extension".to_string())?;
    let allowlist = if is_subtitle {
        ALLOWED_SUBTITLE_EXTENSIONS
    } else {
        ALLOWED_MEDIA_EXTENSIONS
    };
    if !allowlist.contains(&ext.as_str()) {
        return Err(format!("Disallowed file extension '.{ext}'"));
    }
    Ok(ext)
}

pub fn validate_suggested_file_name(raw: &str, is_subtitle: bool) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Suggested file name is required".into());
    }
    if trimmed.contains("..") || trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains('\0') {
        return Err("Suggested file name contains forbidden path characters".into());
    }
    let ext = validate_extension(trimmed, is_subtitle)?;
    let stem = Path::new(trimmed)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let safe_stem = sanitize_segment(stem, "media", 72);
    Ok(format!("{safe_stem}.{ext}"))
}

pub fn sanitize_segment(raw: &str, fallback: &str, max_len: usize) -> String {
    let mut cleaned = String::with_capacity(raw.len().min(max_len));
    let mut last_space = false;
    for ch in raw.chars() {
        if ch.is_control() || matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
            if !last_space && !cleaned.is_empty() {
                cleaned.push(' ');
                last_space = true;
            }
            continue;
        }
        if ch.is_whitespace() {
            if !last_space && !cleaned.is_empty() {
                cleaned.push(' ');
                last_space = true;
            }
            continue;
        }
        cleaned.push(ch);
        last_space = false;
    }
    let trimmed = cleaned.trim().trim_end_matches(|c| c == '.' || c == ' ');
    let mut result = if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.to_string()
    };
    if result.chars().count() > max_len {
        result = result.chars().take(max_len).collect::<String>();
        result = result.trim_end_matches(|c| c == '.' || c == ' ').to_string();
        if result.is_empty() {
            result = fallback.to_string();
        }
    }
    let upper = result.to_ascii_uppercase();
    let stem_check = upper.split('.').next().unwrap_or("");
    if WINDOWS_RESERVED_NAMES.contains(&stem_check) {
        result = format!("_{result}");
    }
    result
}

pub fn validate_path_under_root(root: &Path, candidate: &Path) -> Result<PathBuf, String> {
    if !root.is_absolute() || !candidate.is_absolute() {
        return Err("Paths must be absolute".into());
    }
    fs::create_dir_all(root).map_err(|e| format!("Failed to prepare root directory: {e}"))?;
    let canonical_root =
        fs::canonicalize(root).map_err(|e| format!("Failed to resolve root directory: {e}"))?;
    let relative = candidate
        .strip_prefix(root)
        .map_err(|_| "Path escapes configured download root".to_string())?;
    if relative.as_os_str().is_empty()
        || relative
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
    {
        return Err("Invalid relative path component".into());
    }
    let mut ancestor = candidate;
    while !ancestor.exists() {
        ancestor = ancestor
            .parent()
            .ok_or_else(|| "Invalid target path".to_string())?;
    }
    let canonical_ancestor =
        fs::canonicalize(ancestor).map_err(|e| format!("Failed to resolve target path: {e}"))?;
    if !canonical_ancestor.starts_with(&canonical_root) {
        return Err("Resolved path escapes configured download root".into());
    }
    Ok(candidate.to_path_buf())
}

pub fn validate_existing_file_under_root(root: &Path, candidate: &Path) -> Result<PathBuf, String> {
    let canonical_root =
        fs::canonicalize(root).map_err(|e| format!("Failed to resolve root directory: {e}"))?;
    let canonical_file =
        fs::canonicalize(candidate).map_err(|e| format!("File does not exist: {e}"))?;
    if !canonical_file.starts_with(&canonical_root) {
        return Err("File path escapes configured download root".into());
    }
    let meta = fs::metadata(&canonical_file).map_err(|e| format!("Cannot stat file: {e}"))?;
    if !meta.is_file() {
        return Err("Target path is not a regular file".into());
    }
    Ok(canonical_file)
}

pub fn build_safe_destination_path(
    root: &Path,
    show_or_title: &str,
    season_title: Option<&str>,
    suggested_file_name: &str,
    is_subtitle: bool,
) -> Result<PathBuf, String> {
    let clean_name = validate_suggested_file_name(suggested_file_name, is_subtitle)?;
    let folder = sanitize_segment(show_or_title, "Vega", 64);
    let mut target = root.join(folder);
    if let Some(season) = season_title {
        let trimmed = season.trim();
        if !trimmed.is_empty() {
            target = target.join(sanitize_segment(trimmed, "Season", 48));
        }
    }
    target = target.join(clean_name);
    validate_path_under_root(root, &target)
}

pub fn resolve_non_colliding_path(desired: &Path) -> Result<PathBuf, String> {
    if !desired.exists() {
        return Ok(desired.to_path_buf());
    }
    let parent = desired
        .parent()
        .ok_or_else(|| "Destination has no parent directory".to_string())?;
    let stem = desired
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("media");
    let ext = desired
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("");
    for idx in 1..=MAX_COLLISION_ATTEMPTS {
        let candidate_name = if ext.is_empty() {
            format!("{stem}_{idx}")
        } else {
            format!("{stem}_{idx}.{ext}")
        };
        let candidate = parent.join(candidate_name);
        if !candidate.exists() {
            return Ok(candidate);
        }
    }
    Err("Too many filename collisions at destination".into())
}

pub fn staging_dir(root: &Path) -> PathBuf {
    root.join(STAGING_DIR_NAME)
}

pub fn staging_part_path(root: &Path, transfer_id: &str) -> Result<PathBuf, String> {
    let id = validate_transfer_id(transfer_id)?;
    let dir = staging_dir(root);
    let part = dir.join(format!("{id}.part"));
    validate_path_under_root(root, &part)
}

pub fn remove_staging_part(root: &Path, transfer_id: &str) {
    if let Ok(part) = staging_part_path(root, transfer_id) {
        if part.is_file() {
            let _ = fs::remove_file(part);
        }
    }
}

pub fn hash_file_streaming(path: &Path) -> Result<(String, u64), String> {
    let mut file = File::open(path).map_err(|e| format!("Failed to open file for hashing: {e}"))?;
    let mut ctx = Context::new(&SHA256);
    let mut buf = vec![0u8; HASH_BUF_BYTES];
    let mut total = 0u64;
    loop {
        let read = file
            .read(&mut buf)
            .map_err(|e| format!("Failed reading file for hashing: {e}"))?;
        if read == 0 {
            break;
        }
        ctx.update(&buf[..read]);
        total = total
            .checked_add(read as u64)
            .ok_or_else(|| "File size overflow".to_string())?;
    }
    let digest = ctx.finish();
    Ok((hex::encode(digest.as_ref()), total))
}

pub fn file_modified_ms(path: &Path) -> Result<(u64, i64), String> {
    let meta = fs::metadata(path).map_err(|e| format!("Failed to stat file: {e}"))?;
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Ok((meta.len(), modified_ms))
}

pub fn file_modified_nanos(path: &Path) -> Result<(u64, u128), String> {
    let meta = fs::metadata(path).map_err(|e| format!("Failed to stat file: {e}"))?;
    let modified_nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Ok((meta.len(), modified_nanos))
}

pub fn is_storage_full_io_error(err: &std::io::Error) -> bool {
    if err.kind() == std::io::ErrorKind::StorageFull {
        return true;
    }
    #[cfg(windows)]
    if matches!(err.raw_os_error(), Some(112) | Some(39)) {
        return true;
    }
    #[cfg(unix)]
    if matches!(err.raw_os_error(), Some(libc::ENOSPC) | Some(libc::EDQUOT)) {
        return true;
    }
    false
}

fn format_io_error(context: &str, err: std::io::Error) -> String {
    if is_storage_full_io_error(&err) {
        format!("storage_full: {context}: {err}")
    } else {
        format!("{context}: {err}")
    }
}

pub fn is_fully_covered(total_bytes: u64, ranges: &[ByteRange]) -> bool {
    if total_bytes == 0 {
        return false;
    }
    let mut sorted: Vec<(u64, u64)> = ranges
        .iter()
        .filter(|r| r.end_byte > r.start_byte)
        .map(|r| (r.start_byte, r.end_byte))
        .collect();
    sorted.sort_unstable_by_key(|r| (r.0, r.1));
    let mut covered = 0u64;
    for (start, end) in sorted {
        if start > covered {
            return false;
        }
        if end > covered {
            covered = end;
        }
        if covered >= total_bytes {
            return true;
        }
    }
    covered >= total_bytes
}

pub fn read_file_chunk(path: &Path, offset: u64, length: usize) -> Result<Vec<u8>, String> {
    if length == 0 {
        return Err("Chunk length must be > 0".into());
    }
    let mut file = File::open(path).map_err(|e| format!("Failed to open file: {e}"))?;
    let file_len = file
        .metadata()
        .map_err(|e| format!("Failed to stat file: {e}"))?
        .len();
    let end = offset
        .checked_add(length as u64)
        .ok_or_else(|| "Chunk offset overflow".to_string())?;
    if end > file_len {
        return Err("Requested chunk exceeds file length".into());
    }
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| format!("Failed to seek file: {e}"))?;
    let mut buf = vec![0u8; length];
    file.read_exact(&mut buf)
        .map_err(|e| format!("Failed to read chunk: {e}"))?;
    Ok(buf)
}

pub fn write_staging_chunk(part_path: &Path, offset: u64, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = part_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format_io_error("Failed to create staging dir", e))?;
    }
    let mut file = OpenOptions::new()
        .create(true)
        .write(true)
        .read(true)
        .open(part_path)
        .map_err(|e| format_io_error("Failed to open staging file", e))?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| format_io_error("Failed to seek staging file", e))?;
    file.write_all(bytes)
        .map_err(|e| format_io_error("Failed to write staging chunk", e))?;
    file.sync_data()
        .map_err(|e| format_io_error("Failed to sync staging chunk", e))?;
    Ok(())
}

pub fn promote_part_to_destination(part_path: &Path, desired_dest: &Path) -> Result<PathBuf, String> {
    promote_part_to_destination_verified(part_path, desired_dest, None)
}

pub fn promote_part_to_destination_verified(
    part_path: &Path,
    desired_dest: &Path,
    expected_digest: Option<&str>,
) -> Result<PathBuf, String> {
    if let Some(parent) = desired_dest.parent() {
        fs::create_dir_all(parent).map_err(|e| format_io_error("Failed to create target directory", e))?;
    }
    let final_dest = resolve_non_colliding_path(desired_dest)?;
    match fs::rename(part_path, &final_dest) {
        Ok(()) => Ok(final_dest),
        Err(rename_err) => {
            if is_cross_device_error(&rename_err) {
                let expected = match expected_digest {
                    Some(d) => d.to_ascii_lowercase(),
                    None => hash_file_streaming(part_path)?.0,
                };
                let mut src = File::open(part_path).map_err(|e| format_io_error("Failed opening staged file", e))?;
                let mut dst = OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .open(&final_dest)
                    .map_err(|e| format_io_error("Failed creating destination file", e))?;
                if let Err(err) = std::io::copy(&mut src, &mut dst) {
                    let _ = fs::remove_file(&final_dest);
                    return Err(format_io_error("Failed copying staged file", err));
                }
                if let Err(err) = dst.sync_all() {
                    let _ = fs::remove_file(&final_dest);
                    return Err(format_io_error("Failed syncing destination file", err));
                }
                drop(dst);
                drop(src);
                let (copied_sha, _) = hash_file_streaming(&final_dest)?;
                if copied_sha != expected {
                    let _ = fs::remove_file(&final_dest);
                    return Err("checksum_mismatch: Cross-device copy verification failed".into());
                }
                let _ = fs::remove_file(part_path);
                Ok(final_dest)
            } else {
                Err(format_io_error("Failed finalizing transfer file", rename_err))
            }
        }
    }
}

#[cfg(unix)]
fn is_cross_device_error(err: &std::io::Error) -> bool {
    err.raw_os_error() == Some(libc::EXDEV)
}

#[cfg(windows)]
fn is_cross_device_error(err: &std::io::Error) -> bool {
    err.raw_os_error() == Some(17)
}

#[cfg(not(any(unix, windows)))]
fn is_cross_device_error(_err: &std::io::Error) -> bool {
    false
}

#[cfg(windows)]
pub fn default_available_space_bytes(dir: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    extern "system" {
        fn GetDiskFreeSpaceExW(
            directory_name: *const u16,
            free_bytes_available_to_caller: *mut u64,
            total_number_of_bytes: *mut u64,
            total_number_of_free_bytes: *mut u64,
        ) -> i32;
    }
    let _ = fs::create_dir_all(dir);
    let wide: Vec<u16> = dir.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let mut free_avail = 0u64;
    let mut total = 0u64;
    let mut total_free = 0u64;
    let ok = unsafe {
        GetDiskFreeSpaceExW(wide.as_ptr(), &mut free_avail, &mut total, &mut total_free)
    };
    if ok != 0 {
        Some(free_avail)
    } else {
        None
    }
}

#[cfg(unix)]
pub fn default_available_space_bytes(dir: &Path) -> Option<u64> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let _ = fs::create_dir_all(dir);
    let c_path = CString::new(dir.as_os_str().as_bytes()).ok()?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
    if rc == 0 {
        Some((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64))
    } else {
        None
    }
}

#[cfg(not(any(unix, windows)))]
pub fn default_available_space_bytes(_dir: &Path) -> Option<u64> {
    None
}
