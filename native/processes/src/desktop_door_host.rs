//! Thin std wrappers for the desktop command door and command installer (desktop_door.pruv).

/// Create a symbolic link at `path`. 0 on success, 4 when the path already exists, 2 otherwise.
#[cfg(unix)]
pub fn symlink(target: &str, path: &str) -> i64 {
    match std::os::unix::fs::symlink(target, path) {
        Ok(()) => 0,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => 4,
        Err(_) => 2,
    }
}

#[cfg(not(unix))]
pub fn symlink(_: &str, _: &str) -> i64 {
    2
}

/// stat following links: 0 on success, the OS error number, or -1 without one.
pub fn stat_errno(path: &str) -> i64 {
    std::fs::metadata(path)
        .err()
        .map_or(0, |error| error.raw_os_error().map_or(-1, i64::from))
}
