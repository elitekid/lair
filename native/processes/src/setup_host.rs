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
