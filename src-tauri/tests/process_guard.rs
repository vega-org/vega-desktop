#![cfg(target_os = "windows")]

use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use windows::Win32::Foundation::CloseHandle;
use windows::Win32::System::Threading::{
    GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
};

const CREATE_NO_WINDOW: u32 = 0x08000000;
const STILL_ACTIVE_EXIT_CODE: u32 = 259;

fn is_process_alive(pid: u32) -> bool {
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return false;
        };
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut exit_code).is_ok();
        let _ = CloseHandle(handle);
        ok && exit_code == STILL_ACTIVE_EXIT_CODE
    }
}

fn wait_for_process_exit(pid: u32, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if !is_process_alive(pid) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    !is_process_alive(pid)
}

struct PidGuard(Option<u32>);

impl Drop for PidGuard {
    fn drop(&mut self) {
        if let Some(pid) = self.0.take() {
            vega_app_lib::process_guard::kill_pid(pid);
        }
    }
}

#[test]
fn process_guard_exit_helper() {
    let Some(pid_file) = std::env::var_os("VEGA_PROCESS_GUARD_PID_FILE") else {
        return;
    };

    vega_app_lib::process_guard::init_process_guard();

    let mut managed_cmd = Command::new("ping");
    managed_cmd
        .args(["-n", "25", "127.0.0.1"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let managed = vega_app_lib::process_guard::spawn_std(&mut managed_cmd)
        .expect("spawn managed child");

    let mut unmanaged_cmd = Command::new("ping");
    unmanaged_cmd
        .args(["-n", "25", "127.0.0.1"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let unmanaged = unmanaged_cmd.spawn().expect("spawn unmanaged child");

    std::fs::write(pid_file, format!("{} {}", managed.id(), unmanaged.id()))
        .expect("write pid file");

    std::process::exit(0);
}

#[test]
fn std_process_exit_kills_managed_child_and_preserves_unmanaged_child() {
    let current_exe = std::env::current_exe().expect("resolve current test binary");
    let pid_file: PathBuf = std::env::temp_dir().join(format!(
        "vega-process-guard-test-{}.pids",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&pid_file);

    let status = Command::new(current_exe)
        .args(["--exact", "process_guard_exit_helper", "--nocapture"])
        .env("VEGA_PROCESS_GUARD_PID_FILE", &pid_file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .expect("run helper process");

    let pid_contents = std::fs::read_to_string(&pid_file);
    let _ = std::fs::remove_file(&pid_file);

    assert!(status.success(), "helper exited with {status:?}");

    let pid_text = pid_contents.expect("read pid file written by helper");
    let mut parts = pid_text.split_whitespace();
    let managed_pid: u32 = parts
        .next()
        .expect("missing managed pid")
        .parse()
        .expect("invalid managed pid");
    let unmanaged_pid: u32 = parts
        .next()
        .expect("missing unmanaged pid")
        .parse()
        .expect("invalid unmanaged pid");

    let mut managed_guard = PidGuard(Some(managed_pid));
    let mut unmanaged_guard = PidGuard(Some(unmanaged_pid));

    let managed_exited = wait_for_process_exit(managed_pid, Duration::from_secs(2));
    std::thread::sleep(Duration::from_millis(200));
    let unmanaged_alive = is_process_alive(unmanaged_pid);

    vega_app_lib::process_guard::kill_pid(unmanaged_pid);
    let unmanaged_killed = wait_for_process_exit(unmanaged_pid, Duration::from_secs(2));
    unmanaged_guard.0 = None;
    if managed_exited {
        managed_guard.0 = None;
    }

    assert!(
        managed_exited,
        "managed child (pid {managed_pid}) should terminate on std::process::exit(0)"
    );
    assert!(
        unmanaged_alive,
        "unmanaged child (pid {unmanaged_pid}) must survive std::process::exit(0)"
    );
    assert!(
        unmanaged_killed,
        "unmanaged child (pid {unmanaged_pid}) should exit after kill_pid"
    );
}
