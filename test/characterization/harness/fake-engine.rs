// Windows launcher for the fake engines of talking-engines.mjs, which cannot be started from a script header there.
// It runs the script beside itself (<name>.exe -> <name>.js) under Node with the same arguments and standard streams.
// Killing the launcher also kills Node, like a single-process engine. Commands that Node starts stay outside the job.
use std::ffi::c_void;
use std::io::Error;
use std::os::windows::io::AsRawHandle;
use std::process::Command;

const JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK: u32 = 0x1000;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: i32 = 9;
const HANDLE_FLAG_INHERIT: u32 = 1;

#[repr(C)]
#[allow(dead_code)]
struct BasicLimits {
    per_process_user_time_limit: i64,
    per_job_user_time_limit: i64,
    limit_flags: u32,
    minimum_working_set_size: usize,
    maximum_working_set_size: usize,
    active_process_limit: u32,
    affinity: usize,
    priority_class: u32,
    scheduling_class: u32,
}

#[repr(C)]
#[allow(dead_code)]
struct ExtendedLimits {
    basic: BasicLimits,
    io_counters: [u64; 6],
    process_memory_limit: usize,
    job_memory_limit: usize,
    peak_process_memory_used: usize,
    peak_job_memory_used: usize,
}

#[cfg(target_pointer_width = "64")]
const _: () = assert!(std::mem::size_of::<ExtendedLimits>() == 144);

#[link(name = "kernel32")]
extern "system" {
    fn CreateJobObjectW(attributes: *const c_void, name: *const u16) -> *mut c_void;
    fn SetInformationJobObject(job: *mut c_void, class: i32, information: *const c_void, length: u32) -> i32;
    fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
    fn SetHandleInformation(object: *mut c_void, mask: u32, flags: u32) -> i32;
}

fn main() {
    let script = std::env::current_exe().expect("launcher path").with_extension("js");

    // Node gets duplicates of the standard streams. Keep the originals from reaching it as well,
    // or a command it starts would hold the engine's pipes open.
    for handle in [std::io::stdin().as_raw_handle(), std::io::stdout().as_raw_handle(), std::io::stderr().as_raw_handle()] {
        unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) };
    }

    // The job handle is never closed here: Windows closes it when this process ends, however it ends.
    let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    assert!(!job.is_null(), "CreateJobObjectW: {}", Error::last_os_error());
    let mut limits: ExtendedLimits = unsafe { std::mem::zeroed() };
    limits.basic.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
    let set = unsafe {
        SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, (&limits as *const ExtendedLimits).cast(), std::mem::size_of::<ExtendedLimits>() as u32)
    };
    assert!(set != 0, "SetInformationJobObject: {}", Error::last_os_error());

    let mut child = Command::new(env!("FAKE_ENGINE_NODE")).arg(script).args(std::env::args_os().skip(1)).spawn().expect("start node");
    if unsafe { AssignProcessToJobObject(job, child.as_raw_handle()) } == 0 {
        let error = Error::last_os_error();
        // A child that already ended cannot join and needs no job.
        if !matches!(child.try_wait(), Ok(Some(_))) {
            let _ = child.kill();
            panic!("AssignProcessToJobObject: {error}");
        }
    }
    let status = child.wait().expect("wait for node");
    std::process::exit(status.code().unwrap_or(1));
}
