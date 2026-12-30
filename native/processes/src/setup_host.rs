/// Whether this user owns the entry itself (links are not followed). Always true on Windows.
#[cfg(unix)]
pub fn owned_by_user(path: &str) -> bool {
    use std::os::unix::fs::MetadataExt;
    extern "C" {
        fn getuid() -> u32;
    }
    let uid = std::fs::symlink_metadata(path).map_or(-1, |info| i64::from(info.uid()));
    crate::setup::home_owned(false, uid, i64::from(unsafe { getuid() }))
}

#[cfg(windows)]
pub fn owned_by_user(_: &str) -> bool {
    crate::setup::home_owned(true, -1, -1)
}

/// macOS volumes such as SMB refuse F_FULLFSYNC, the only flush Rust asks for. libuv then settles for fsync.
#[cfg(target_os = "macos")]
pub fn plain_fsync(path: &str) -> bool {
    std::fs::File::open(path).is_ok_and(|file| rustix::fs::fsync(&file).is_ok())
}

#[cfg(not(target_os = "macos"))]
pub fn plain_fsync(_: &str) -> bool {
    false
}

// The namespaced form is for Windows only; other hosts open the caller's text.
fn host_path(path: &str) -> std::borrow::Cow<'_, str> {
    if cfg!(windows) { crate::filesystem::namespaced(path).into() } else { path.into() }
}

// Both path operations follow links, like statSync and openSync('r').
pub fn log_size(path: &str, os: &mut i64) -> Option<i64> {
    std::fs::metadata(&*host_path(path))
        .map(|m| m.len() as i64)
        .map_err(|e| *os = i64::from(e.raw_os_error().unwrap_or_default())).ok()
}

pub fn log_open(path: &str, os: &mut i64) -> Option<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS);
    }
    options.read(true).open(&*host_path(path))
        .map_err(|e| *os = i64::from(e.raw_os_error().unwrap_or_default())).ok()
}

// Borrow just the unwritten suffix on short reads.
pub fn log_pread(file: &mut std::fs::File, offset: i64, buf: &mut [u8], start: i64, err: &mut i64) -> i64 {
    let rest = &mut buf[start as usize..];
    let count = rest.len() as i64;
    crate::pread_into(file, offset, rest, count, err)
}

// Transfer ownership to the OS close call so errors reach the caller.
#[cfg(unix)]
pub fn log_close(file: std::fs::File) -> i64 {
    use std::os::fd::IntoRawFd;
    unsafe { rustix::io::try_close(file.into_raw_fd()) }.err().map_or(0, |e| i64::from(e.raw_os_error()))
}

#[cfg(windows)]
pub fn log_close(file: std::fs::File) -> i64 {
    use std::os::windows::io::IntoRawHandle;
    if unsafe { windows_sys::Win32::Foundation::CloseHandle(file.into_raw_handle()) } == 0 {
        return i64::from(std::io::Error::last_os_error().raw_os_error().unwrap_or_default());
    }
    0
}
