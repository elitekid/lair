use std::ffi::CString;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::os::unix::io::IntoRawFd;

pub fn arguments() -> Vec<String> {
    std::env::args_os()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect()
}

pub fn executable_web_root() -> String {
    let Ok(mut path) = std::env::current_exe().and_then(fs::canonicalize) else {
        return String::new();
    };
    path.pop();
    path.pop();
    path.push("web");
    path.to_string_lossy().into_owned()
}

pub fn output(text: &str, error: bool) {
    if error {
        let _ = writeln!(io::stderr(), "{text}");
    } else {
        let _ = writeln!(io::stdout(), "{text}");
    }
}

pub fn uid() -> i64 {
    unsafe { libc::getuid().into() }
}

pub fn macos() -> bool {
    cfg!(target_os = "macos")
}

pub fn local_time(seconds: i64) -> Vec<u8> {
    let mut buffer = vec![0u8; 26];
    let time = seconds as libc::time_t;
    if unsafe { libc::ctime_r(&time, buffer.as_mut_ptr().cast()) }.is_null() {
        buffer.clear();
    }
    buffer
}

pub struct Info {
    pub mode: i64,
    pub uid: i64,
    pub links: i64,
}

fn errno(e: io::Error) -> i64 {
    e.raw_os_error().unwrap_or(libc::EIO).into()
}

pub fn lstat(path: &str, error: &mut i64) -> Option<Info> {
    match fs::symlink_metadata(path) {
        Ok(m) => Some(Info {
            mode: m.mode().into(),
            uid: m.uid().into(),
            links: m.nlink() as i64,
        }),
        Err(e) => {
            *error = errno(e);
            None
        }
    }
}

pub fn filesystem(path: &str, error: &mut i64) -> i64 {
    let Ok(path) = CString::new(path) else {
        *error = libc::EINVAL.into();
        return 0;
    };
    let mut stat = std::mem::MaybeUninit::uninit();
    if unsafe { libc::statfs(path.as_ptr(), stat.as_mut_ptr()) } != 0 {
        *error = errno(io::Error::last_os_error());
        return 0;
    }
    #[cfg(target_os = "linux")]
    return unsafe { stat.assume_init() }.f_type as u32 as i64;
    #[cfg(not(target_os = "linux"))]
    0
}

pub fn read_text(path: &str, error: &mut i64, reading: &mut bool) -> String {
    let mut bytes = Vec::new();
    let result = fs::File::open(path).and_then(|mut file| {
        *reading = true;
        file.read_to_end(&mut bytes)
    });
    if let Err(e) = result {
        *error = errno(e);
        return String::new();
    }
    String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

pub fn read_nofollow(path: &str, error: &mut i64) -> Vec<u8> {
    *error = 0;
    let mut bytes = Vec::new();
    let result = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .and_then(|mut file| file.read_to_end(&mut bytes));
    if let Err(e) = result {
        *error = errno(e);
        return Vec::new();
    }
    bytes
}

// Keep open errors distinct from write and close failures.
pub fn write_new(path: &str, text: &str, call: &mut i64) -> i64 {
    let mut file = match OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
    {
        Ok(f) => f,
        Err(e) => return errno(e),
    };
    if let Err(e) = file.write_all(text.as_bytes()) {
        *call = 1;
        return errno(e);
    }
    if unsafe { libc::close(file.into_raw_fd()) } != 0 {
        *call = 2;
        return errno(io::Error::last_os_error());
    }
    0
}

// prepare_write drops the SQLite error code even when preparing a PRAGMA returns SQLITE_BUSY.
pub fn prepare<'a>(
    db: &'a pruv_sqlite::Connection,
    sql: &str,
    error: &mut i64,
) -> Option<pruv_sqlite::Statement<'a>> {
    match db.prepare_cached(sql) {
        Ok(statement) => Some(statement),
        Err(e) => {
            *error = e.sqlite_extended_error_code().unwrap_or(1).into();
            None
        }
    }
}

pub fn mkdir_private(path: &str) -> i64 {
    fs::DirBuilder::new()
        .mode(0o700)
        .create(path)
        .err()
        .map_or(0, errno)
}

pub fn unlink(path: &str) -> i64 {
    fs::remove_file(path).err().map_or(0, errno)
}

pub fn rename(from: &str, to: &str) -> i64 {
    fs::rename(from, to).err().map_or(0, errno)
}

pub fn random_bytes(out: &mut [u8]) -> bool {
    getrandom::fill(out).is_ok()
}

/// macOS volumes such as SMB refuse F_FULLFSYNC, the only flush Rust asks for. libuv then settles for fsync.
#[cfg(target_os = "macos")]
pub fn plain_fsync(path: &str) -> bool {
    use std::os::unix::io::AsRawFd;
    fs::File::open(path).is_ok_and(|file| unsafe { libc::fsync(file.as_raw_fd()) } == 0)
}

#[cfg(not(target_os = "macos"))]
pub fn plain_fsync(_: &str) -> bool {
    false
}

/// Node raises the descriptor limit at startup; launchd starts processes with 256. A refusal leaves the old limit.
pub fn raise_file_limit() {
    let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    unsafe {
        if libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) != 0 {
            return;
        }
        let wanted = limit.rlim_max.min(4096);
        if limit.rlim_cur < wanted {
            limit.rlim_cur = wanted;
            libc::setrlimit(libc::RLIMIT_NOFILE, &limit);
        }
    }
}
