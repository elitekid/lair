extern crate self as pruv_crypto;
extern crate self as pruv_fs;
extern crate self as pruv_host;
extern crate self as pruv_str;
extern crate self as pruv_text;
include!(concat!(env!("OUT_DIR"), "/bridges.rs"));
// Generated bridge/fs path code calls path_host::path at the crate root.
extern crate self as path_host;
mod path {
    pub(crate) use crate::filesystem::*;
}
// bridge/fs realpath_generated.rs calls these at the crate root. `refuse` is private there; an invalid access
// mode is its public way in.
pub(crate) use filesystem::readlink;
pub(crate) fn refuse(err: &mut i64) {
    filesystem::access("", -1, err);
}
pub use crypto::{
    Sha1, Sha256, print128, sha1_begin, sha1_finish, sha1_finish_into, sha1_update, sha256_begin, sha256_finish,
    sha256_update,
};
pub use filesystem::{
    Cancel, CancelScope, Entry, Info, WriteFile, share_cancel, access, cancelled, close_write, copy_exclusive, create_new, create_new_mode, dirname, enter_cancel,
    interrupted, is_windows, join, leave_cancel, lstat, lstat_many, new_cancel, open_read, pread, pread_into,
    basename, last_os_error, mkdir, mkdir_mode, readdir_bounded_checked, readdir_cancel_checked, readdir_many_checked, realpath, resolve, stat, write_all,
    chmod, rename_replace_nosync, same_file, set_mtime, symlink, temp_suffix, write_at,
};
// The sockets of pkgs/fetch connect under the stop flag (net_connect_for), which it tells apart by cancel_id.
pub use filesystem::{cancel_id, connect_start};
// Its name lookup thread keeps the addon mapped on Windows.
#[cfg(windows)]
pub use filesystem::pin_code;
// proc_exec (github.pruv) waits on these when a call is canceled.
#[cfg(unix)]
pub use filesystem::cancel_wake_fd;
#[cfg(windows)]
pub use filesystem::cancel_wake_handle;
// As in assets, jstr resolves pruv_str::interrupted to the file bridge's interrupted. Synchronous calls have no cancellation scope.
pub use strings::{utf8_error_at, utf8_to_string};
// Keep the selected-file open nonblocking even if a FIFO replaces the file after realpath.
#[cfg(unix)]
pub fn browser_open(path: &str, err: &mut i64) -> Option<std::fs::File> {
    use rustix::fs::{open, Mode, OFlags};
    match open(path, OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK, Mode::empty()) {
        Ok(fd) => { *err = 0; Some(fd.into()) }
        Err(e) => { *err = if e == rustix::io::Errno::NOENT { 1 } else { 2 }; None }
    }
}
#[cfg(windows)]
pub use filesystem::open_read as browser_open;
pub use unicode::{UrlSpans, lowercase, nfc, nfc_same, nfkd, url_parse, url_parts};
pub use host::{LocalZone, crc32_update, inflate_raw, local_zone, offset_minutes, release_zone,ZDeflate, zlib_deflate, zlib_deflate_begin, zlib_deflate_end, zlib_deflate_reset, ZInflate, monotonic_ns, now_ns, random_bytes, zlib_inflate, zlib_inflate_begin, zlib_inflate_end};
// std::fs::copy is CopyFileExW on Windows, the call behind fs.copyFile. It replaces an existing name, so the caller looks first.
// The paths take the same \\?\ form as the other file calls; without it Win32 drops a dot that ends a folder name.
pub fn copy_system(src: &str, dst: &str, err: &mut i64) {
    if std::fs::copy(filesystem::namespaced(src), filesystem::namespaced(dst)).is_err() {
        *err = 1;
    }
}
// PBKDF2 (browser_import_firefox.pruv) starts every round from the two keyed states.
pub fn sha256_copy(state: &Sha256) -> Sha256 {
    state.clone()
}
// The same copy with the OS error number (0 copied, -1 without one), for callers that tell a missing source from a locked one.
pub fn copy_code(src: &str, dst: &str) -> i64 {
    // namespaced is the Windows \\?\ form; other systems take the path as it is.
    #[cfg(windows)]
    let copied = std::fs::copy(filesystem::namespaced(src), filesystem::namespaced(dst));
    #[cfg(not(windows))]
    let copied = std::fs::copy(src, dst);
    match copied {
        Ok(_) => 0,
        Err(e) => e.raw_os_error().map_or(-1, i64::from),
    }
}
// resolve() of a path that names its drive or server in full. An error reads as empty.
pub fn resolve_full(path: &str) -> String {
    let mut err = 0;
    let out = filesystem::resolve(true, "", path, &mut err);
    if err == 0 { out } else { String::new() }
}
// mcp_http.pruv resolves a Location header as the update download does.
#[allow(dead_code)]
#[path = "../../assets/src/network.rs"]
mod network;
pub use network::resolve_location;
#[allow(warnings)]
mod generated {
    include!(concat!(env!("OUT_DIR"), "/generated.rs"));
}

// Raw OS errors for operations that do not set the bridge's thread-local errno.
fn bk_errno(error: std::io::Error) -> i64 {
    error.raw_os_error().map_or(-1, i64::from)
}

pub fn bk_through() -> i64 {
    #[cfg(target_os = "macos")]
    { i64::from(libc::O_SYNC) }
    #[cfg(not(target_os = "macos"))]
    { 0 }
}

pub fn bk_create(path: &str, mode: i64, flags: i64, err: &mut i64) -> Option<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(mode as u32).custom_flags(libc::O_NOFOLLOW | flags as i32);
    }
    #[cfg(windows)]
    let _ = (mode, flags);
    #[cfg(windows)]
    let path = filesystem::namespaced(path);
    *err = 0;
    options.write(true).create_new(true).open(path).map_err(|e| *err = bk_errno(e)).ok()
}

pub fn bk_nofollow() -> i64 {
    #[cfg(unix)]
    { i64::from(libc::O_NOFOLLOW) }
    #[cfg(windows)]
    { 0 }
}

pub fn bk_open(path: &str, flags: i64, err: &mut i64) -> Option<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(flags as i32);
    }
    // libuv opens with FILE_FLAG_BACKUP_SEMANTICS, so a folder opens and fails the regular file check.
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        let _ = flags;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS);
    }
    #[cfg(windows)]
    let path = filesystem::namespaced(path);
    *err = 0;
    options.read(true).open(path).map_err(|e| *err = bk_errno(e)).ok()
}

pub fn bk_write(file: &mut std::fs::File, bytes: &[u8], err: &mut i64) -> i64 {
    use std::io::Write;
    *err = 0;
    file.write(bytes).map_or_else(|e| { *err = bk_errno(e); 0 }, |n| n as i64)
}

pub fn bk_sync(file: &std::fs::File) -> i64 {
    let synced = file.sync_all();
    // macOS volumes such as SMB refuse F_FULLFSYNC, the only flush Rust asks for. Settle for less in the order libuv does.
    #[cfg(target_os = "macos")]
    let synced = synced.or_else(|_| {
        use std::os::fd::AsRawFd;
        // SAFETY: F_BARRIERFSYNC takes no argument and the descriptor stays open for the call.
        if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_BARRIERFSYNC) } == 0 { return Ok(()); }
        rustix::fs::fsync(file).map_err(std::io::Error::from)
    });
    synced.map_or_else(bk_errno, |_| 0)
}

#[cfg(unix)]
pub fn bk_chmod(file: &std::fs::File, mode: i64) -> i64 {
    use std::os::unix::fs::PermissionsExt;
    file.set_permissions(std::fs::Permissions::from_mode(mode as u32)).map_or_else(bk_errno, |_| 0)
}

#[cfg(windows)]
pub fn bk_chmod(file: &std::fs::File, mode: i64) -> i64 {
    file.metadata().and_then(|meta| {
        let mut permissions = meta.permissions();
        permissions.set_readonly(mode & 0o200 == 0);
        file.set_permissions(permissions)
    }).map_or_else(bk_errno, |_| 0)
}

#[cfg(unix)]
pub fn bk_close(file: std::fs::File) -> i64 {
    use std::os::fd::IntoRawFd;
    // SAFETY: Transfer the owned descriptor exactly once, including on EINTR.
    unsafe { rustix::io::try_close(file.into_raw_fd()) }.map_or_else(|e| i64::from(e.raw_os_error()), |_| 0)
}

#[cfg(windows)]
pub fn bk_close(file: std::fs::File) -> i64 {
    use std::os::windows::io::IntoRawHandle;
    // SAFETY: Transfer sole ownership of the handle to CloseHandle.
    if unsafe { windows_sys::Win32::Foundation::CloseHandle(file.into_raw_handle()) } == 0 {
        bk_errno(std::io::Error::last_os_error())
    } else { 0 }
}
