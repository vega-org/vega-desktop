use serde::Serialize;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

#[derive(Serialize)]
pub struct LocalEntry {
    uri: String,
    name: String,
    directory: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPathStatus {
    folder_accessible: bool,
    missing_files: Vec<String>,
    folder_error: Option<String>,
}

fn is_video_extension(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|value| value.to_str()) else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "mkv" | "mp4" | "m4v" | "avi" | "mov" | "webm" | "ts" | "m2ts" | "mpeg" | "mpg" | "3gp" | "wmv" | "flv"
    )
}

fn format_folder_error(path: &Path, error: &std::io::Error) -> String {
    match error.kind() {
        ErrorKind::NotFound => {
            "Folder or drive not found. Reconnect the drive or check that the folder still exists.".to_string()
        }
        ErrorKind::PermissionDenied => {
            "Cannot access this folder. Check folder permissions and try again.".to_string()
        }
        _ => format!("Cannot access folder {}: {error}", path.display()),
    }
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

fn resolve_missing_path_within_root(path: &Path, canonical_root: &Path) -> bool {
    let mut suffix = Vec::new();
    let mut ancestor = path;
    while !ancestor.exists() {
        let Some(name) = ancestor.file_name() else {
            return false;
        };
        suffix.push(name.to_os_string());
        let Some(parent) = ancestor.parent() else {
            return false;
        };
        ancestor = parent;
    }
    let Ok(mut resolved) = std::fs::canonicalize(ancestor) else {
        return false;
    };
    for part in suffix.into_iter().rev() {
        resolved.push(part);
    }
    let normalized = normalize_lexical(&resolved);
    normalized.starts_with(canonical_root) && normalized != canonical_root
}

fn list_directory(path: &Path) -> Result<Vec<LocalEntry>, String> {
    let entries = std::fs::read_dir(path).map_err(|error| format_folder_error(path, &error))?;
    let mut result = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        let kind = entry.file_type().map_err(|error| error.to_string())?;
        // Do not follow directory symlinks/junctions into loops or other roots.
        if !kind.is_dir() && !kind.is_file() {
            continue;
        }
        result.push(LocalEntry {
            uri: entry.path().to_string_lossy().into_owned(),
            name: entry.file_name().to_string_lossy().into_owned(),
            directory: kind.is_dir(),
        });
    }
    Ok(result)
}

fn check_paths(folder: &Path, files: &[String]) -> LocalPathStatus {
    match std::fs::metadata(folder) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => {
            return LocalPathStatus {
                folder_accessible: false,
                missing_files: files.to_vec(),
                folder_error: Some(
                    "The imported path is no longer a folder. Check that the drive is connected.".to_string(),
                ),
            };
        }
        Err(error) => {
            return LocalPathStatus {
                folder_accessible: false,
                missing_files: files.to_vec(),
                folder_error: Some(format_folder_error(folder, &error)),
            };
        }
    }

    let missing_files = files
        .iter()
        .filter(|file| match std::fs::symlink_metadata(file) {
            Ok(meta) => !meta.file_type().is_file(),
            Err(_) => true,
        })
        .cloned()
        .collect();

    LocalPathStatus {
        folder_accessible: true,
        missing_files,
        folder_error: None,
    }
}

fn delete_video_file(path: &Path, root_folder: &Path) -> Result<(), String> {
    let canonical_root = std::fs::canonicalize(root_folder).map_err(|_| {
        "Drive or folder is unavailable. Files that could not be deleted remain listed.".to_string()
    })?;
    if !canonical_root.is_dir() {
        return Err(
            "Drive or folder is unavailable. Files that could not be deleted remain listed.".to_string(),
        );
    }
    if !is_video_extension(path) {
        return Err("Only supported video files can be deleted.".to_string());
    }

    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            if resolve_missing_path_within_root(path, &canonical_root) {
                return Ok(());
            }
            return Err("Refused to delete a path outside the imported folder.".to_string());
        }
        Err(error) => return Err(format!("Cannot access video file: {error}")),
    };

    if !meta.file_type().is_file() {
        return Err("Only regular video files can be deleted.".to_string());
    }

    let canonical_path =
        std::fs::canonicalize(path).map_err(|error| format!("Cannot resolve video file: {error}"))?;
    if !canonical_path.starts_with(&canonical_root) || canonical_path == canonical_root {
        return Err("Refused to delete a file outside the imported folder.".to_string());
    }

    std::fs::remove_file(&canonical_path)
        .map_err(|error| format!("Could not delete video file: {error}"))
}

#[tauri::command]
pub async fn list_local_directory(path: String) -> Result<Vec<LocalEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || list_directory(Path::new(&path)))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn check_local_paths(folder: String, files: Vec<String>) -> Result<LocalPathStatus, String> {
    tauri::async_runtime::spawn_blocking(move || check_paths(Path::new(&folder), &files))
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn delete_local_video_file(path: String, root_folder: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        delete_video_file(Path::new(&path), Path::new(&root_folder))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn missing_folder_is_an_error() {
        let path = std::env::temp_dir().join(format!("vega-missing-{}", std::process::id()));
        let error = list_directory(&path).err().unwrap();
        assert!(error.contains("not found"));
    }

    #[test]
    fn lists_files_and_folders_with_full_paths() {
        let dir = tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("Season 01")).unwrap();
        std::fs::write(dir.path().join("Movie.mkv"), b"video").unwrap();
        let entries = list_directory(dir.path()).unwrap();
        assert!(entries.iter().any(|entry| entry.name == "Season 01" && entry.directory));
        assert!(entries.iter().any(|entry| entry.name == "Movie.mkv" && !entry.directory
            && Path::new(&entry.uri) == dir.path().join("Movie.mkv")));
    }

    #[test]
    fn check_paths_reports_missing_files_and_folders() {
        let dir = tempdir().unwrap();
        let existing = dir.path().join("ep1.mkv");
        let missing = dir.path().join("ep2.mkv");
        std::fs::write(&existing, b"video").unwrap();
        let files = vec![
            existing.to_string_lossy().into_owned(),
            missing.to_string_lossy().into_owned(),
        ];

        let status = check_paths(dir.path(), &files);
        assert!(status.folder_accessible);
        assert_eq!(status.folder_error, None);
        assert_eq!(status.missing_files, vec![missing.to_string_lossy().into_owned()]);

        let missing_dir = dir.path().join("unplugged");
        let offline = check_paths(&missing_dir, &files);
        assert!(!offline.folder_accessible);
        assert!(offline.folder_error.is_some());
        assert_eq!(offline.missing_files, files);
    }

    #[test]
    fn delete_video_file_enforces_root_extension_and_file_type() {
        let root = tempdir().unwrap();
        let outside = tempdir().unwrap();
        let video = root.path().join("ep1.mkv");
        let note = root.path().join("notes.txt");
        let sub = root.path().join("Season 1");
        let external = outside.path().join("other.mkv");
        std::fs::write(&video, b"video").unwrap();
        std::fs::write(&note, b"text").unwrap();
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(&external, b"other").unwrap();

        assert!(delete_video_file(&note, root.path()).is_err());
        assert!(note.exists());
        assert!(delete_video_file(&sub, root.path()).is_err());
        assert!(sub.exists());
        assert!(delete_video_file(&external, root.path()).is_err());
        assert!(external.exists());
        assert!(delete_video_file(&root.path().join("..").join("outside.mkv"), root.path()).is_err());
        assert!(delete_video_file(&video, &root.path().join("missing-root")).is_err());
        assert!(video.exists());

        delete_video_file(&video, root.path()).unwrap();
        assert!(!video.exists());
        // Already-missing video inside an accessible root succeeds cleanly.
        delete_video_file(&video, root.path()).unwrap();
    }
}
