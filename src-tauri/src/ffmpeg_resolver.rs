use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

static RESOURCE_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Tauri knows the installed resource location (e.g. /usr/lib/Vega on Linux).
/// It cannot reliably be inferred from /usr/bin/vega or the working directory.
pub fn init_resource_dir(dir: PathBuf) {
    let _ = RESOURCE_DIR.set(dir);
}

fn resource_binary_dirs(resource_dir: &Path) -> Vec<PathBuf> {
    vec![
        resource_dir.join("resources").join("ffmpeg-sidecar"),
        resource_dir.join("ffmpeg-sidecar"),
        resource_dir.join("resources").join("ffmpeg"),
        resource_dir.join("ffmpeg"),
        resource_dir.to_path_buf(),
    ]
}

fn find_binary(dirs: &[PathBuf], names: &[String]) -> Option<PathBuf> {
    dirs.iter()
        .flat_map(|dir| names.iter().map(move |name| dir.join(name)))
        .find(|candidate| candidate.is_file())
}

#[cfg(target_os = "windows")]
const FFMPEG_BIN_NAME: &str = "ffmpeg.exe";
#[cfg(not(target_os = "windows"))]
const FFMPEG_BIN_NAME: &str = "ffmpeg";

#[cfg(target_os = "windows")]
const FFPROBE_BIN_NAME: &str = "ffprobe.exe";
#[cfg(not(target_os = "windows"))]
const FFPROBE_BIN_NAME: &str = "ffprobe";

/// Cleans a file URL or path into a platform-appropriate local filesystem path or URL.
pub fn clean_source(source: &str) -> String {
    if source.starts_with("file://") {
        #[cfg(target_os = "windows")]
        {
            let path_part = if let Some(stripped) = source.strip_prefix("file:///") {
                stripped
            } else if let Some(stripped) = source.strip_prefix("file://") {
                stripped
            } else {
                source
            };
            let decoded = urlencoding::decode(path_part)
                .map(|cow| cow.into_owned())
                .unwrap_or_else(|_| path_part.to_string());
            decoded.replace('/', "\\")
        }
        #[cfg(not(target_os = "windows"))]
        {
            // On Unix (Linux / macOS), file:///path has 3 slashes where the 3rd slash is the filesystem root.
            let path_part = if let Some(stripped) = source.strip_prefix("file://") {
                stripped
            } else {
                source
            };
            urlencoding::decode(path_part)
                .map(|cow| cow.into_owned())
                .unwrap_or_else(|_| path_part.to_string())
        }
    } else {
        source.to_string()
    }
}

/// Prepend a directory to PATH in a std::process::Command with platform-appropriate delimiter.
pub fn prepend_to_path_env(cmd: &mut Command, dir: &Path) {
    #[cfg(target_os = "windows")]
    let sep = ";";
    #[cfg(not(target_os = "windows"))]
    let sep = ":";

    if let Ok(path_var) = std::env::var("PATH") {
        cmd.env("PATH", format!("{}{}{}", dir.display(), sep, path_var));
    } else {
        cmd.env("PATH", dir);
    }
}

/// Prepend a directory to PATH in a tokio::process::Command with platform-appropriate delimiter.
pub fn prepend_to_path_tokio(cmd: &mut tokio::process::Command, dir: &Path) {
    #[cfg(target_os = "windows")]
    let sep = ";";
    #[cfg(not(target_os = "windows"))]
    let sep = ":";

    if let Ok(path_var) = std::env::var("PATH") {
        cmd.env("PATH", format!("{}{}{}", dir.display(), sep, path_var));
    } else {
        cmd.env("PATH", dir);
    }
}

/// Returns candidate file names including potential Tauri target triple suffixes,
/// preferring the host's native architecture.
fn get_candidate_names(base_name: &str) -> Vec<String> {
    #[allow(unused_mut)]
    let mut names = vec![base_name.to_string()];

    #[cfg(target_os = "windows")]
    {
        let stem = base_name.trim_end_matches(".exe");
        #[cfg(target_arch = "aarch64")]
        {
            names.push(format!("{}-aarch64-pc-windows-msvc.exe", stem));
            names.push(format!("{}-x86_64-pc-windows-msvc.exe", stem));
        }
        #[cfg(not(target_arch = "aarch64"))]
        {
            names.push(format!("{}-x86_64-pc-windows-msvc.exe", stem));
            names.push(format!("{}-aarch64-pc-windows-msvc.exe", stem));
        }
    }
    #[cfg(target_os = "linux")]
    {
        #[cfg(target_arch = "aarch64")]
        {
            names.push(format!("{}-aarch64-unknown-linux-gnu", base_name));
            names.push(format!("{}-x86_64-unknown-linux-gnu", base_name));
        }
        #[cfg(not(target_arch = "aarch64"))]
        {
            names.push(format!("{}-x86_64-unknown-linux-gnu", base_name));
            names.push(format!("{}-aarch64-unknown-linux-gnu", base_name));
        }
    }
    #[cfg(target_os = "macos")]
    {
        #[cfg(target_arch = "aarch64")]
        {
            names.push(format!("{}-aarch64-apple-darwin", base_name));
            names.push(format!("{}-universal-apple-darwin", base_name));
            names.push(format!("{}-x86_64-apple-darwin", base_name));
        }
        #[cfg(not(target_arch = "aarch64"))]
        {
            names.push(format!("{}-x86_64-apple-darwin", base_name));
            names.push(format!("{}-universal-apple-darwin", base_name));
            names.push(format!("{}-aarch64-apple-darwin", base_name));
        }
    }

    names
}

pub fn resolve_binary(base_name: &str, env_var: &str) -> Result<PathBuf, String> {
    if let Ok(custom_path) = std::env::var(env_var) {
        let p = PathBuf::from(custom_path);
        if p.exists() {
            return Ok(p);
        }
    }

    let mut candidate_dirs: Vec<PathBuf> = Vec::new();

    // Prefer the shipped, verified pair over unrelated system FFmpeg libraries.
    // Explicit VEGA_FFMPEG_PATH / VEGA_FFPROBE_PATH overrides still take priority.
    if let Some(resource_dir) = RESOURCE_DIR.get() {
        candidate_dirs.extend(resource_binary_dirs(resource_dir));
    }

    if let Ok(current_exe) = std::env::current_exe() {
        if let Some(parent) = current_exe.parent() {
            candidate_dirs.push(parent.to_path_buf());
            candidate_dirs.push(parent.join("resources").join("ffmpeg-sidecar"));
            candidate_dirs.push(parent.join("resources").join("resources").join("ffmpeg-sidecar"));
            candidate_dirs.push(parent.join("resources").join("ffmpeg"));
            // Tauri preserves the configured resource path in some Windows
            // bundles, yielding `<app>/resources/resources/ffmpeg`.
            candidate_dirs.push(parent.join("resources").join("resources").join("ffmpeg"));
            candidate_dirs.push(parent.join("resources"));
            if let Some(contents) = parent.parent() {
                candidate_dirs.push(contents.join("Resources").join("ffmpeg-sidecar"));
                candidate_dirs.push(contents.join("Resources").join("resources").join("ffmpeg-sidecar"));
                candidate_dirs.push(contents.join("Resources").join("ffmpeg"));
                candidate_dirs.push(contents.join("Resources").join("resources").join("ffmpeg"));
                candidate_dirs.push(contents.join("Resources"));
                candidate_dirs.push(contents.join("resources").join("ffmpeg"));
                candidate_dirs.push(contents.join("resources").join("ffmpeg-sidecar"));
                candidate_dirs.push(contents.join("resources").join("resources").join("ffmpeg-sidecar"));
                candidate_dirs.push(contents.join("resources").join("resources").join("ffmpeg"));
                candidate_dirs.push(contents.join("resources"));
            }
            if let Some(target_dir) = parent.parent() {
                if let Some(src_tauri_dir) = target_dir.parent() {
                    candidate_dirs.push(src_tauri_dir.join("resources").join("ffmpeg-sidecar"));
                    candidate_dirs.push(src_tauri_dir.join("resources").join("ffmpeg"));
                }
            }
            candidate_dirs.push(parent.join("binaries"));
            candidate_dirs.push(parent.join("bin"));
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        candidate_dirs.push(cwd.join("resources").join("ffmpeg-sidecar"));
        candidate_dirs.push(cwd.join("src-tauri").join("resources").join("ffmpeg-sidecar"));
        candidate_dirs.push(cwd.join("resources").join("ffmpeg"));
        candidate_dirs.push(cwd.join("src-tauri").join("resources").join("ffmpeg"));
        candidate_dirs.push(cwd.join("src-tauri").join("binaries"));
        candidate_dirs.push(cwd.join("binaries"));
        candidate_dirs.push(cwd.join("ffmpeg"));
        candidate_dirs.push(cwd.clone());
    }

    #[cfg(target_os = "macos")]
    {
        candidate_dirs.push(PathBuf::from("/opt/homebrew/bin"));
        candidate_dirs.push(PathBuf::from("/usr/local/bin"));
    }
    #[cfg(target_os = "linux")]
    {
        candidate_dirs.push(PathBuf::from("/usr/bin"));
        candidate_dirs.push(PathBuf::from("/usr/local/bin"));
        candidate_dirs.push(PathBuf::from("/usr/lib/ffmpeg"));
    }

    let candidate_names = get_candidate_names(base_name);

    if let Some(candidate) = find_binary(&candidate_dirs, &candidate_names) {
        return Ok(candidate);
    }

    // Check system PATH explicitly to resolve canonical path
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for name in &candidate_names {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Ok(candidate);
                }
            }
        }
    }

    // Check system PATH via invocation fallback
    let mut command = Command::new(base_name);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let check_cmd = crate::process_guard::std_status(
        command
            .arg("-version")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null()),
    );

    if let Ok(status) = check_cmd {
        if status.success() {
            return Ok(PathBuf::from(base_name));
        }
    }

    Err(format!(
        "Binary '{}' could not be found in bundled sidecars, resources, app directories, or system PATH.",
        base_name
    ))
}

pub fn get_ffmpeg_path() -> Result<PathBuf, String> {
    resolve_binary(FFMPEG_BIN_NAME, "VEGA_FFMPEG_PATH")
}

pub fn get_ffprobe_path() -> Result<PathBuf, String> {
    resolve_binary(FFPROBE_BIN_NAME, "VEGA_FFPROBE_PATH")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packaged_sidecars_win_over_system_binaries() {
        let root = std::env::temp_dir().join(format!("vega-resolver-{}", std::process::id()));
        let installed = root.join("usr/lib/Vega");
        let bundled = installed.join("resources/ffmpeg-sidecar");
        let system = root.join("usr/bin");
        std::fs::create_dir_all(&bundled).unwrap();
        std::fs::create_dir_all(&system).unwrap();
        init_resource_dir(installed.clone());
        for name in [FFMPEG_BIN_NAME, FFPROBE_BIN_NAME] {
            std::fs::write(bundled.join(name), b"bundled").unwrap();
            std::fs::write(system.join(name), b"system").unwrap();
            let mut dirs = resource_binary_dirs(&installed);
            dirs.push(system.clone());
            assert_eq!(
                find_binary(&dirs, &get_candidate_names(name)),
                Some(bundled.join(name))
            );
            assert_eq!(
                resolve_binary(name, "VEGA_RESOLVER_TEST_UNUSED_OVERRIDE").unwrap(),
                bundled.join(name)
            );
        }
        // Preserve system fallback for development/unbundled installs.
        std::fs::remove_dir_all(&installed).unwrap();
        let mut dirs = resource_binary_dirs(&installed);
        dirs.push(system.clone());
        assert_eq!(
            find_binary(&dirs, &get_candidate_names(FFPROBE_BIN_NAME)),
            Some(system.join(FFPROBE_BIN_NAME))
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn candidate_names_prioritize_host_architecture() {
        let names = get_candidate_names(FFMPEG_BIN_NAME);
        assert_eq!(names[0], FFMPEG_BIN_NAME);
        if cfg!(target_arch = "aarch64") {
            assert!(names[1].contains("aarch64"), "{names:?}");
        } else if cfg!(target_arch = "x86_64") {
            assert!(names[1].contains("x86_64"), "{names:?}");
        }
    }
}
