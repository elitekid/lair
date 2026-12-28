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
