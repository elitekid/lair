#[cfg(target_os = "linux")]
use napi::bindgen_prelude::Either;
use napi::{
    bindgen_prelude::{AsyncTask, Float64Array, Uint8Array},
    Env, Result, Task,
};
use napi_derive::napi;
use std::time::Instant;

#[allow(warnings)]
mod generated {
    include!(concat!(env!("OUT_DIR"), "/generated.rs"));
}

#[allow(warnings)]
mod tree {
    include!(concat!(env!("OUT_DIR"), "/tree.rs"));
}

#[allow(warnings)]
mod run {
    include!(concat!(env!("OUT_DIR"), "/run.rs"));
}

#[allow(warnings)]
mod os {
    include!(concat!(env!("OUT_DIR"), "/os.rs"));
}

extern crate self as lair_processes;
extern crate self as pruv_crypto;
extern crate self as pruv_host;
extern crate self as pruv_fs;
extern crate self as path_host;
extern crate self as pruv_str;
include!(concat!(env!("OUT_DIR"), "/bridges.rs"));
mod path {
    pub(crate) use crate::filesystem::*;
}
// bridge/fs realpath_generated.rs calls these at the crate root. `refuse` is private there; an invalid access
// mode is its public way in.
pub(crate) fn refuse(err: &mut i64) {
    filesystem::access("", -1, err);
}
pub use filesystem::*;
pub use strings::{utf8_error_at, utf8_to_string};

// Only the ct comparison and OS randomness adapters are needed by the door.
pub fn bytes_equal_ct(a: &[u8], b: &[u8]) -> bool {
    use subtle::ConstantTimeEq;
    a.ct_eq(b).into()
}

pub fn random_bytes(out: &mut [u8]) -> bool {
    getrandom::fill(out).is_ok()
}

#[cfg(unix)]
pub use filesystem::cancel_wake_fd;
#[cfg(windows)]
pub use filesystem::cancel_wake_handle;

#[allow(warnings)]
mod setup {
    include!(concat!(env!("OUT_DIR"), "/setup.rs"));
}
pub mod setup_host;
pub mod locates_host;
pub mod jobs_host;

#[allow(warnings)]
mod desktop_life {
    include!(concat!(env!("OUT_DIR"), "/desktop_life.rs"));
}
#[allow(warnings)]
mod desktop_door {
    include!(concat!(env!("OUT_DIR"), "/desktop_door.rs"));
}
#[allow(warnings)]
mod desktop_capture {
    include!(concat!(env!("OUT_DIR"), "/desktop_capture.rs"));
}
pub mod desktop_life_host;
#[allow(warnings)]
mod desktop_windows {
    include!(concat!(env!("OUT_DIR"), "/desktop_windows.rs"));
}
#[allow(warnings)]
mod desktop_x11 {
    include!(concat!(env!("OUT_DIR"), "/desktop_x11.rs"));
}
pub mod desktop_door_host;

mod resource_io;
mod limits;
mod rating;
mod usage;
mod models;

#[cfg(target_os = "macos")]
fn read_start_marker(pid: i32) -> Option<String> {
    use std::ffi::c_char;

    extern "C" {
        fn ctime_r(time: *const i64, buffer: *mut c_char) -> *mut c_char;
    }

    let mut marker = os::capture_start_id(pid.into())?;
    let seconds = os::marker_seconds(&marker)?;

    // ctime_r preserves local time and padding before single-digit days. Strip only the trailing newline and NUL.
    let mut buffer = [0u8; 26];
    if unsafe { ctime_r(&seconds, buffer.as_mut_ptr().cast()) }.is_null() {
        return None;
    }
    // Reuse the string storage returned by Pruv after reading seconds.
    let len = os::marker_length(&buffer)? as usize;
    marker.clear();
    marker.push_str(std::str::from_utf8(&buffer[..len]).ok()?);
    Some(marker)
}

#[cfg(not(target_os = "macos"))]
fn read_start_marker(pid: i32) -> Option<String> {
    os::capture_start_id(pid.into())
}

pub struct StartMarker {
    pid: f64,
    started: Instant,
    limit: i64,
}

impl Task for StartMarker {
    type Output = Option<String>;
    type JsValue = Option<String>;

    fn compute(&mut self) -> Result<Self::Output> {
        if !os::timely(self.limit, self.started.elapsed().as_millis() as f64) {
            return Ok(None);
        }
        Ok(start_marker_sync(self.pid))
    }

    fn resolve(&mut self, _: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output.filter(|_| os::timely(self.limit, self.started.elapsed().as_millis() as f64)))
    }
}

fn start_marker_task(pid: f64, limit_ms: f64) -> StartMarker {
    StartMarker {
        pid,
        started: Instant::now(),
        limit: os::deadline(limit_ms),
    }
}

#[cfg(not(target_os = "linux"))]
#[napi]
pub fn start_marker(pid: f64, limit_ms: f64) -> AsyncTask<StartMarker> {
    AsyncTask::new(start_marker_task(pid, limit_ms))
}

#[cfg(target_os = "linux")]
#[napi]
pub fn start_marker(
    env: Env,
    pid: f64,
    limit_ms: f64,
    inline: Option<bool>,
) -> Result<Either<Option<String>, AsyncTask<StartMarker>>> {
    let mut task = start_marker_task(pid, limit_ms);
    if inline == Some(true) {
        let output = task.compute()?;
        return task.resolve(env, output).map(Either::A);
    }
    Ok(Either::B(AsyncTask::new(task)))
}

pub struct VerifiedStart {
    marker: StartMarker,
    cached: Option<String>,
    recorded: String,
    args: Vec<String>,
}

impl Task for VerifiedStart {
    type Output = (Option<String>, Option<String>);
    type JsValue = Vec<Option<String>>;

    fn compute(&mut self) -> Result<Self::Output> {
        let current = match self.cached.as_ref() {
            Some(value) => Some(value.clone()),
            None => self.marker.compute()?,
        };
        let checked = os::verified_start(
            current.as_deref().unwrap_or_default(), &self.recorded, &self.args,
            self.marker.limit, self.marker.started.elapsed().as_secs_f64() * 1000.0,
            self.cached.is_some(),
        );
        Ok((current, checked))
    }

    fn resolve(&mut self, _: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(vec![output.0, output.1])
    }
}

#[napi]
pub fn verified_start(pid: f64, limit_ms: f64, recorded: String, args: Vec<String>, cached: Option<String>) -> AsyncTask<VerifiedStart> {
    AsyncTask::new(VerifiedStart {
        marker: start_marker_task(pid, limit_ms), cached, recorded, args,
    })
}

#[napi]
pub fn valid_process_pid(pid: f64) -> bool {
    os::checked_pid(pid).is_some()
}

#[napi]
pub fn probe_process_identity(pid: f64, recorded: Option<String>) -> i32 {
    static OWN: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    let target = os::probe_target(pid, std::process::id().into(), cfg!(windows), recorded.is_some());
    if target.action != 0 {
        return target.action as i32;
    }
    let present = recorded.is_some();
    let recorded = recorded.as_deref().unwrap_or_default();
    let cache = target.own.then_some(&OWN);
    if let Some(value) = cache.and_then(|slot| slot.get()) {
        return os::probe_identity(target.id, recorded, value, present, true) as i32;
    }
    let started = Instant::now();
    let current = read_start_marker(target.id as i32)
        .filter(|_| os::timely(target.limit, started.elapsed().as_millis() as f64));
    let result = os::probe_identity(
        target.id, recorded, current.as_deref().unwrap_or_default(), present, current.is_some(),
    );
    if let (Some(slot), Some(value)) = (cache, current) {
        let _ = slot.set(value);
    }
    result as i32
}

// Return the immutable transition rows with the first probe.
#[napi]
pub fn termination_plan(pid: f64, recorded: Option<String>) -> Uint8Array {
    let first = probe_process_identity(pid, recorded);
    Uint8Array::new(os::termination_plan(cfg!(windows), first.into()))
}

#[napi]
pub fn signal_run(pids: Float64Array, root: f64, verified: bool, signal: f64) {
    os::signal_run(&pids, root, verified, signal, cfg!(unix))
}

#[napi]
pub fn start_marker_sync(pid: f64) -> Option<String> {
    read_start_marker(os::checked_pid(pid)? as i32)
}

#[napi]
pub fn boot_seconds(output: String) -> Option<String> {
    os::boot_seconds(&output)
}

#[napi]
pub fn mac_boot_id(output: String, unknown: String) -> String {
    os::mac_boot_id(&output, &unknown)
}

// Each cleanup monitor pass calls signalRaw once per tracked process. The #[napi] wrapper added
// a borrow scope and barrier per call (about 20 ns on Node 26), making it slower than process.kill(pid, 0).
// Register a handwritten Node-API callback for value conversion only. signal_code in os.pruv makes the decision.
unsafe extern "C" fn signal_raw(
    env: napi::sys::napi_env,
    info: napi::sys::napi_callback_info,
) -> napi::sys::napi_value {
    use napi::sys;
    use std::ptr::null_mut;
    let mut argc = 1usize;
    let mut arg: sys::napi_value = null_mut();
    let mut code = 0f64;
    let mut out: sys::napi_value = null_mut();
    if sys::napi_get_cb_info(env, info, &mut argc, &mut arg, null_mut(), null_mut()) != sys::Status::napi_ok
        || argc < 1
        || sys::napi_get_value_double(env, arg, &mut code) != sys::Status::napi_ok
    {
        sys::napi_throw_type_error(env, c"NumberExpected".as_ptr(), c"signalRaw expects a number".as_ptr());
        return null_mut();
    }
    if sys::napi_create_uint32(env, os::signal_code(code, cfg!(unix)) as u8 as u32, &mut out) != sys::Status::napi_ok {
        return null_mut();
    }
    out
}

#[napi(module_exports)]
pub fn raw_exports(exports: napi::bindgen_prelude::Object, env: Env) -> Result<()> {
    use napi::sys;
    let mut function: sys::napi_value = std::ptr::null_mut();
    let name = c"signalRaw";
    let status = unsafe {
        sys::napi_create_function(env.raw(), name.as_ptr(), name.count_bytes() as isize, Some(signal_raw), std::ptr::null_mut(), &mut function)
    };
    if status != sys::Status::napi_ok {
        return Err(napi::Error::from_status(napi::Status::from(status)));
    }
    let status = unsafe { sys::napi_set_named_property(env.raw(), napi::JsValue::raw(&exports), name.as_ptr(), function) };
    if status != sys::Status::napi_ok {
        return Err(napi::Error::from_status(napi::Status::from(status)));
    }
    Ok(())
}

#[napi]
pub fn group_poll_action(
    pid: f64, first: bool, retried: bool, started: f64, now: f64, timeout: f64,
) -> f64 {
    os::group_poll_action(pid, cfg!(unix), cfg!(target_os = "macos"), first, retried, started, now, timeout)
}

#[napi]
pub fn signal_raw_batch(pids: Float64Array, group: bool, signal: f64) -> Uint8Array {
    Uint8Array::new(os::signal_batch(&pids, group, signal, cfg!(unix)))
}

#[napi]
pub fn cleanup_batch(mut rows: Float64Array, signal: f64) -> bool {
    os::cleanup_batch(unsafe { rows.as_mut() }, signal, cfg!(unix))
}

#[napi]
pub fn cleanup_signal(pid: f64, signal: f64, expected: String, current: String, owner_live: bool) -> u8 {
    os::cleanup_signal(pid, signal, &expected, &current, owner_live, cfg!(unix)) as u8
}

// Darwin struct tm ABI. Let the local time zone determine DST.
#[cfg(target_os = "macos")]
fn local_seconds(stamp: os::LocalStamp) -> f64 {
    use std::ffi::{c_char, c_int, c_long};
    #[repr(C)]
    struct Tm {
        sec: c_int, min: c_int, hour: c_int, mday: c_int, mon: c_int,
        year: c_int, wday: c_int, yday: c_int, isdst: c_int,
        gmtoff: c_long, zone: *const c_char,
    }
    extern "C" {
        fn mktime(time: *mut Tm) -> i64;
    }
    let mut time = Tm {
        sec: stamp.second as _, min: stamp.minute as _, hour: stamp.hour as _,
        mday: stamp.day as _, mon: stamp.month as _, year: stamp.year as _,
        wday: 0, yday: 0, isdst: -1, gmtoff: 0, zone: std::ptr::null(),
    };
    // SAFETY: mktime updates only the local structure above during the call.
    unsafe { mktime(&mut time) as f64 }
}

#[napi]
pub fn row_start_match(recorded: String, text: String, start: f64, tick: Option<String>) -> i32 {
    #[cfg(not(target_os = "linux"))]
    let _ = tick;
    #[cfg(target_os = "linux")]
    {
        os::tick_match(&recorded, tick.as_deref().unwrap_or_default(), tick.is_some()) as i32
    }
    #[cfg(windows)]
    {
        generated::windows_start_matches(&[recorded], &[os::windows_stamp(start)])[0] as i32
    }
    #[cfg(target_os = "macos")]
    {
        let parts = generated::ps_start(&recorded, &text, true);
        let seconds = os::local_stamp(&parts).map(local_seconds).unwrap_or(f64::NAN);
        os::local_match(&parts, seconds, start) as i32
    }
}

pub fn worker_seconds(parts: &[i64]) -> f64 {
    #[cfg(target_os = "macos")]
    {
        let parts: Vec<f64> = parts.iter().map(|&v| v as f64).collect();
        return os::local_stamp(&parts).map(local_seconds).unwrap_or(f64::NAN);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = parts;
        f64::NAN
    }
}
