/// Whether this user owns the entry itself (links are not followed). Always true on Windows.
#[cfg(unix)]
pub fn owned_by_user(path: &str) -> bool {
    use std::os::unix::fs::MetadataExt;
    extern "C" {
        fn getuid() -> u32;
    }
    std::fs::symlink_metadata(path).is_ok_and(|info| info.uid() == unsafe { getuid() })
}

#[cfg(windows)]
pub fn owned_by_user(_: &str) -> bool {
    true
}
