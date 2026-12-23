// Process lifecycle and termination guard
// Ensures managed child processes (FFmpeg, FFprobe, proxies, and internal helpers)
// never outlive Vega without trapping Vega itself or external processes like the updater installer.

#[cfg(target_os = "windows")]
use std::sync::OnceLock;
#[cfg(target_os = "windows")]
use windows::Win32::Foundation::HANDLE;

#[cfg(target_os = "windows")]
static JOB_HANDLE: OnceLock<isize> = OnceLock::new();

#[cfg(target_os = "windows")]
const STILL_ACTIVE_EXIT_CODE: u32 = 259;

#[cfg(target_os = "windows")]
fn create_kill_on_close_job() -> windows::core::Result<HANDLE> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::JobObjects::{
        CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    unsafe {
        let job_handle = CreateJobObjectW(None, None)?;
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

        if let Err(err) = SetInformationJobObject(
            job_handle,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) {
            let _ = CloseHandle(job_handle);
            return Err(err);
        }

        Ok(job_handle)
    }
}

/// Initializes a Windows Job Object configured with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.
///
/// The current Vega process is intentionally NOT assigned to this job so external
/// processes such as the updater installer, relaunched Vega instances, browsers, and
/// VLC survive when Vega exits. Only managed helper processes are attached explicitly.
pub fn init_process_guard() {
    #[cfg(target_os = "windows")]
    {
        let _ = JOB_HANDLE.get_or_init(|| match create_kill_on_close_job() {
            Ok(job_handle) => {
                // Retain the job handle open for the entire process lifetime.
                vlog_warn!("[process_guard] Windows child-process Job Object initialized with KILL_ON_JOB_CLOSE");
                job_handle.0 as isize
            }
            Err(e) => {
                vlog_warn!("[process_guard] Failed to initialize child-process Job Object: {:?}", e);
                0
            }
        });
    }
}

#[cfg(target_os = "windows")]
fn assign_handle_to_job(job: HANDLE, process_handle: *mut std::ffi::c_void) {
    use windows::Win32::System::JobObjects::AssignProcessToJobObject;
    use windows::Win32::System::Threading::GetExitCodeProcess;

    let process = HANDLE(process_handle);
    unsafe {
        if let Err(err) = AssignProcessToJobObject(job, process) {
            let mut exit_code: u32 = 0;
            let still_active = GetExitCodeProcess(process, &mut exit_code).is_ok()
                && exit_code == STILL_ACTIVE_EXIT_CODE;
            if still_active {
                vlog_warn!(
                    "[process_guard] Failed to assign child process to Job Object: {:?}",
                    err
                );
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn assign_raw_handle(process_handle: *mut std::ffi::c_void) {
    if process_handle.is_null() {
        return;
    }
    init_process_guard();
    let Some(&raw_job) = JOB_HANDLE.get() else {
        return;
    };
    if raw_job == 0 {
        return;
    }
    assign_handle_to_job(HANDLE(raw_job as _), process_handle);
}

pub fn assign_std_child(child: &std::process::Child) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::io::AsRawHandle;
        assign_raw_handle(child.as_raw_handle());
    }
    #[cfg(not(target_os = "windows"))]
    let _ = child;
}

pub fn assign_tokio_child(child: &tokio::process::Child) {
    #[cfg(target_os = "windows")]
    if let Some(handle) = child.raw_handle() {
        assign_raw_handle(handle);
    }
    #[cfg(not(target_os = "windows"))]
    let _ = child;
}

pub fn spawn_std(cmd: &mut std::process::Command) -> std::io::Result<std::process::Child> {
    let child = cmd.spawn()?;
    assign_std_child(&child);
    Ok(child)
}

pub fn spawn_tokio(cmd: &mut tokio::process::Command) -> std::io::Result<tokio::process::Child> {
    let child = cmd.spawn()?;
    assign_tokio_child(&child);
    Ok(child)
}

pub fn std_output(cmd: &mut std::process::Command) -> std::io::Result<std::process::Output> {
    cmd.stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    spawn_std(cmd)?.wait_with_output()
}

pub fn std_status(cmd: &mut std::process::Command) -> std::io::Result<std::process::ExitStatus> {
    spawn_std(cmd)?.wait()
}

pub async fn tokio_output(cmd: &mut tokio::process::Command) -> std::io::Result<std::process::Output> {
    cmd.stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    spawn_tokio(cmd)?.wait_with_output().await
}

pub async fn tokio_status(cmd: &mut tokio::process::Command) -> std::io::Result<std::process::ExitStatus> {
    spawn_tokio(cmd)?.wait().await
}

/// Immediately terminates a process by its OS PID.
/// On Windows, uses TerminateProcess with PROCESS_TERMINATE rights.
/// On Unix/macOS, invokes kill -9 <pid>.
pub fn kill_pid(pid: u32) {
    if pid == 0 {
        return;
    }

    #[cfg(target_os = "windows")]
    unsafe {
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};

        if let Ok(handle) = OpenProcess(PROCESS_TERMINATE, false, pid) {
            let _ = TerminateProcess(handle, 1);
            let _ = CloseHandle(handle);
            vlog_warn!("[process_guard] Forcefully killed process PID {}", pid);
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        // kill(2) never blocks, so this is safe on async workers and runs
        // before shutdown can outpace a detached helper thread.
        let Ok(raw_pid) = libc::pid_t::try_from(pid) else {
            return;
        };
        if raw_pid <= 0 {
            return;
        }
        if unsafe { libc::kill(raw_pid, libc::SIGKILL) } == 0 {
            vlog_warn!("[process_guard] Forcefully killed process PID {}", pid);
        }
    }
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::*;
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::JobObjects::IsProcessInJob;
    use windows::Win32::System::Threading::GetCurrentProcess;

    struct ChildGuard(Option<Child>);

    impl ChildGuard {
        fn as_mut(&mut self) -> &mut Child {
            self.0.as_mut().expect("child already reaped")
        }

        fn cleanup(&mut self) {
            if let Some(mut child) = self.0.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }

    impl Drop for ChildGuard {
        fn drop(&mut self) {
            self.cleanup();
        }
    }

    fn spawn_sleep_child() -> ChildGuard {
        let child = Command::new("ping")
            .args(["-n", "20", "127.0.0.1"])
            .creation_flags(0x08000000)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn ping child");
        ChildGuard(Some(child))
    }

    #[test]
    fn current_process_is_not_assigned_to_guard_job() {
        init_process_guard();
        let raw_job = *JOB_HANDLE.get().expect("job handle initialized");
        assert_ne!(raw_job, 0, "expected valid child-process Job Object handle");

        let mut in_job = Default::default();
        unsafe {
            IsProcessInJob(GetCurrentProcess(), Some(HANDLE(raw_job as _)), &mut in_job)
                .expect("IsProcessInJob failed");
        }
        assert!(
            !in_job.as_bool(),
            "Vega process itself must not be assigned to the KILL_ON_JOB_CLOSE guard job"
        );
    }

    #[test]
    fn closing_job_kills_assigned_child_and_preserves_unassigned_child() {
        let job = create_kill_on_close_job().expect("create test job object");
        let mut assigned = spawn_sleep_child();
        let mut unassigned = spawn_sleep_child();

        assign_handle_to_job(job, assigned.as_mut().as_raw_handle());

        unsafe {
            CloseHandle(job).expect("close test job object");
        }

        let deadline = Instant::now() + Duration::from_secs(2);
        let assigned_exited = loop {
            match assigned.as_mut().try_wait().expect("try_wait assigned") {
                Some(_) => break true,
                None if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(25));
                }
                None => break false,
            }
        };

        let unassigned_status = unassigned
            .as_mut()
            .try_wait()
            .expect("try_wait unassigned");

        unassigned.cleanup();
        assigned.cleanup();

        assert!(assigned_exited, "assigned child should terminate when job handle closes");
        assert!(
            unassigned_status.is_none(),
            "unassigned child must keep running when job handle closes, got {:?}",
            unassigned_status
        );
    }
}
