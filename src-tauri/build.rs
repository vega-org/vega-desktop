use std::fs;
use std::path::PathBuf;

fn main() {
    tauri_build::build();

    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let runtime_version_path = manifest_dir.join("ota-runtime-version.txt");
    println!("cargo:rerun-if-changed={}", runtime_version_path.display());
    let runtime_version = fs::read_to_string(&runtime_version_path)
        .unwrap_or_else(|err| panic!("Failed to read {}: {err}", runtime_version_path.display()))
        .trim()
        .to_string();
    assert!(
        !runtime_version.is_empty()
            && runtime_version.len() <= 64
            && runtime_version
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')),
        "Invalid OTA runtime version in {}: {:?}",
        runtime_version_path.display(),
        runtime_version
    );
    println!("cargo:rustc-env=VEGA_OTA_RUNTIME_VERSION={runtime_version}");

    println!("cargo:rerun-if-env-changed=GITHUB_SHA");
    let commit_sha = std::env::var("GITHUB_SHA").unwrap_or_default();
    println!("cargo:rustc-env=VEGA_BUILD_COMMIT_SHA={}", commit_sha.trim());

    println!("cargo:rerun-if-env-changed=VITE_IS_MS_STORE");
    let is_ms_store = matches!(
        std::env::var("VITE_IS_MS_STORE").as_deref(),
        Ok("true")
    );
    println!(
        "cargo:rustc-env=VEGA_IS_MS_STORE={}",
        if is_ms_store { "true" } else { "false" }
    );

    // Windows: copy the libmpv DLLs (downloaded by scripts/setup-libmpv.mjs)
    // next to the dev binary so the mpv player engine can load them.
    if std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default() != "windows" {
        return;
    }
    let lib_dir = manifest_dir.join("lib");
    println!("cargo:rerun-if-changed={}", lib_dir.display());
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").unwrap_or_default());
    let resource_lib = out_dir.join("resource.lib");
    if resource_lib.exists() {
        println!("cargo:rustc-link-arg-tests={}", resource_lib.display());
    }
    // OUT_DIR is target/<profile>/build/<crate>/out; walk up to target/<profile>.
    let Some(profile_dir) = out_dir.ancestors().nth(3) else {
        return;
    };

    for lib_name in ["libmpv-wrapper.dll", "libmpv-2.dll"] {
        let src = lib_dir.join(lib_name);
        let dst = profile_dir.join(lib_name);
        let size = |path: &PathBuf| fs::metadata(path).ok().map(|m| m.len());
        if src.exists() && size(&src) != size(&dst) {
            let _ = fs::copy(&src, &dst);
        }
    }
}
