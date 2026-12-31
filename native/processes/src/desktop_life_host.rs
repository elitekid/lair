//! Thin std wrappers for desktop_life.pruv. Decisions stay in the .pruv file.

// The namespaced form is for Windows only; other hosts open the caller's text.
fn host_path(path: &str) -> std::borrow::Cow<'_, str> {
    if cfg!(windows) { crate::filesystem::namespaced(path).into() } else { path.into() }
}

fn os_code(error: std::io::Error) -> i64 {
    error.raw_os_error().map_or(-1, i64::from)
}

/// The whole file as UTF-8 text, following links, like readFileSync(path, 'utf8').
pub fn read_text(path: &str, os: &mut i64) -> String {
    match std::fs::read(&*host_path(path)) {
        Ok(bytes) => {
            *os = 0;
            String::from_utf8_lossy(&bytes).into_owned()
        }
        Err(error) => {
            *os = os_code(error);
            String::new()
        }
    }
}

/// st_mode and owner from one lstat.
#[cfg(unix)]
pub fn lstat_owned(path: &str, mode: &mut i64, uid: &mut i64) -> i64 {
    use std::os::unix::fs::MetadataExt;
    match std::fs::symlink_metadata(path) {
        Ok(info) => {
            *mode = i64::from(info.mode());
            *uid = i64::from(info.uid());
            0
        }
        Err(error) => os_code(error),
    }
}

/// Windows has no owner here. The type bits are added as Node reports them.
#[cfg(windows)]
pub fn lstat_owned(path: &str, mode: &mut i64, uid: &mut i64) -> i64 {
    let mut err = 0;
    match crate::lstat(path, &mut err) {
        Some(info) => {
            let format = match info.kind {
                1 => 0o100000,
                2 => 0o040000,
                3 => 0o120000,
                _ => 0,
            };
            *mode = format | (info.mode & 0o7777);
            *uid = -1;
            0
        }
        None => match crate::last_os_error() {
            0 => -1,
            code => code,
        },
    }
}

/// Modification time in milliseconds of the entry a path reaches.
pub fn follow_stat(path: &str, folder: &mut i64, os: &mut i64) -> f64 {
    let found = std::fs::metadata(&*host_path(path)).and_then(|info| Ok((info.is_dir(), info.modified()?)));
    match found {
        Ok((is_dir, time)) => {
            *folder = i64::from(is_dir);
            *os = 0;
            match time.duration_since(std::time::UNIX_EPOCH) {
                Ok(since) => since.as_secs() as f64 * 1e3 + f64::from(since.subsec_nanos()) / 1e6,
                Err(before) => -(before.duration().as_secs_f64() * 1e3),
            }
        }
        Err(error) => {
            *folder = 0;
            *os = os_code(error);
            0.0
        }
    }
}

#[cfg(unix)]
pub fn current_uid() -> i64 {
    extern "C" {
        fn getuid() -> u32;
    }
    // SAFETY: getuid has no preconditions and cannot fail.
    i64::from(unsafe { getuid() })
}

#[cfg(windows)]
pub fn current_uid() -> i64 {
    -1
}
