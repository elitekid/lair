// One scope per computation. No JS values or file descriptors survive it.
use super::sqlite::Db;
use std::{
    cell::RefCell,
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

#[allow(dead_code)]
pub(crate) mod path {
    include!(concat!(env!("OUT_DIR"), "/path.rs"));
}
// Error codes that path.rs looks up in super, matching Pruv native/fs.
const READ_FAILED: i64 = 2;
fn utf8(s: std::ffi::OsString) -> io::Result<String> {
    s.into_string()
        .map_err(|_| io::ErrorKind::InvalidData.into())
}
fn output<T>(r: io::Result<T>, err: &mut i64) -> Option<T> {
    if r.is_err() {
        *err = 1;
    }
    r.ok()
}
const WIN: bool = cfg!(windows);
pub fn absolute(s: &str) -> bool {
    path::is_absolute(WIN, s)
}
pub fn parent(s: &str) -> String {
    path::dirname(WIN, s)
}
pub fn join(a: &str, b: &str) -> String {
    path::join(WIN, a, b)
}
pub fn windows() -> bool {
    WIN
}
pub fn under_home(a: &str, b: &str) -> bool {
    path::under_home(WIN, a, b)
}
pub fn lower(s: &str) -> String {
    s.to_lowercase()
}

#[derive(Clone, Debug)]
pub struct Row {
    pub id: String,
    pub directory: String,
    pub title: String,
    pub updated: f64,
    pub messages: i64,
}
#[derive(Default)]
pub struct Scope {
    pub cancel: Arc<AtomicBool>,
    pub env: HashMap<String, String>,
    pub data: Option<Vec<u8>>,
    pub input: Option<File>,
    pub output: Option<File>,
    pub chunk: Vec<u8>,
    pub rows: Vec<Row>,
    pub flags: i32,
    pub db: Option<Db>,
}
thread_local! { static CURRENT:RefCell<Option<Scope>>=const{RefCell::new(None)}; }
pub fn scoped<T>(scope: Scope, run: impl FnOnce() -> T) -> (T, Scope) {
    struct Restore(Option<Scope>);
    impl Drop for Restore {
        fn drop(&mut self) {
            CURRENT.replace(self.0.take());
        }
    }
    let _guard = Restore(CURRENT.replace(Some(scope)));
    let value = crate::with_cancel(cancelled, run);
    (value, CURRENT.take().unwrap())
}
fn current<T>(f: impl FnOnce(&mut Scope) -> T) -> T {
    CURRENT.with_borrow_mut(|s| f(s.as_mut().unwrap()))
}
pub fn env(s: &str) -> String {
    current(|c| c.env.get(s).cloned().unwrap_or_default())
}
pub fn cancelled() -> bool {
    current(|s| s.cancel.load(Ordering::Relaxed))
}
/// The cancel flag of the running walk, for work spread over threads that have no scope.
pub struct Halt(Arc<AtomicBool>);
pub fn halt() -> Halt {
    current(|s| Halt(s.cancel.clone()))
}
pub fn halted(flag: &Halt) -> bool {
    flag.0.load(Ordering::Relaxed)
}
pub fn alive(pid: i64) -> bool {
    if !(1..=i32::MAX as i64).contains(&pid) {
        return false;
    }
    #[cfg(unix)]
    {
        extern "C" {
            fn kill(pid: i32, signal: i32) -> i32;
        }
        unsafe { kill(pid as i32, 0) == 0 || io::Error::last_os_error().raw_os_error() == Some(1) }
    }
    #[cfg(windows)]
    {
        use std::ffi::c_void;
        extern "system" {
            fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
            fn WaitForSingleObject(handle: *mut c_void, ms: u32) -> u32;
            fn CloseHandle(handle: *mut c_void) -> i32;
        }
        unsafe {
            let handle = OpenProcess(0x100000, 0, pid as u32);
            if handle.is_null() {
                return io::Error::last_os_error().raw_os_error() == Some(5);
            }
            let running = WaitForSingleObject(handle, 0) == 258;
            CloseHandle(handle);
            running
        }
    }
}
pub fn database(path: &str) -> bool {
    current(|s| {
        s.db = Db::open(path);
        s.db.is_some()
    })
}
pub fn query(sql: &str, a: &str, b: &str, texts: i64, slot: i64, limit: i64, err: &mut i64) -> Vec<Row> {
    current(|s| {
        s.db.as_ref()
            .and_then(|db| db.query(sql, [a, b].get(..texts as usize)?, slot as i32, limit, &s.cancel))
    }).unwrap_or_else(|| {
        *err = 1;
        vec![]
    })
}
pub fn scan(id: &str, directory: &str, title: &str, updated: f64) {
    current(|s| {
        s.rows.push(Row {
            id: id.into(),
            directory: directory.into(),
            title: title.into(),
            updated,
            messages: -1,
        })
    })
}

#[derive(Clone, Debug)]
pub struct Meta {
    pub kind: i64,
    pub size: i64,
    pub time: f64,
    pub id: String,
}
#[cfg(unix)]
fn meta(m: fs::Metadata) -> Option<Meta> {
    use std::os::unix::fs::MetadataExt;
    Some(Meta {
        kind: if m.is_file() {
            1
        } else if m.is_dir() {
            2
        } else {
            3
        },
        size: m.len().try_into().ok()?,
        time: m.mtime() as f64 * 1000. + m.mtime_nsec() as f64 / 1e6,
        id: format!("{}:{}", m.dev(), m.ino()),
    })
}
#[cfg(windows)]
fn meta(file: &File) -> Option<Meta> {
    use std::os::windows::{fs::MetadataExt, io::AsRawHandle};
    #[repr(C)]
    #[derive(Default)]
    struct FileInfo {
        attributes: u32,
        times: [u32; 6],
        volume: u32,
        size: [u32; 2],
        links: u32,
        high: u32,
        low: u32,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandle(
            handle: std::os::windows::io::RawHandle,
            info: *mut FileInfo,
        ) -> i32;
    }
    let mut info = FileInfo::default();
    // The handle remains open while Windows fills BY_HANDLE_FILE_INFORMATION.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return None;
    }
    let m = file.metadata().ok()?;
    Some(Meta {
        kind: if info.attributes & 0x400 != 0 {
            3
        } else if m.is_file() {
            1
        } else if m.is_dir() {
            2
        } else {
            3
        },
        size: m.len().try_into().ok()?,
        time: (m.last_write_time() as i128 - 116444736000000000) as f64 / 10000.,
        id: format!(
            "{}:{}",
            info.volume,
            (info.high as u64) << 32 | info.low as u64
        ),
    })
}
pub fn stat(s: &str) -> Option<Meta> {
    #[cfg(unix)]
    let r = fs::symlink_metadata(s).map(meta);
    #[cfg(windows)]
    let r = {
        use std::os::windows::fs::OpenOptionsExt;
        OpenOptions::new()
            .access_mode(0)
            .custom_flags(0x02200000)
            .open(s)
            .map(|f| meta(&f))
    };
    r.unwrap_or_else(|e| {
        Some(Meta {
            kind: if e.kind() == io::ErrorKind::NotFound {
                0
            } else {
                -1
            },
            size: 0,
            time: 0.,
            id: String::new(),
        })
    })
}
pub fn entries(s: &str, err: &mut i64) -> Vec<String> {
    let r = fs::read_dir(s).and_then(|dir| {
        // Empty names cannot match any engine record. Keeping the slot
        // also counts it as skipped when copying a Grok session.
        dir.map(|e| e.map(|v| v.file_name().into_string().unwrap_or_default()))
            .collect::<io::Result<Vec<_>>>()
    });
    let mut names = output(r, err).unwrap_or_default();
    names.sort_unstable();
    names
}
pub fn canonical(s: &str) -> String {
    fs::canonicalize(s)
        .and_then(|p| utf8(p.into_os_string()))
        .unwrap_or_default()
}
pub fn open_input(s: &str) -> Option<Meta> {
    let mut o = OpenOptions::new();
    o.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.custom_flags(current(|c| c.flags));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        o.custom_flags(0x00200000);
    }
    let f = o.open(s).ok()?;
    #[cfg(unix)]
    let m = meta(f.metadata().ok()?)?;
    #[cfg(windows)]
    let m = meta(&f)?;
    current(|c| c.input = Some(f));
    Some(m)
}
pub fn create(s: &str) -> bool {
    let mut o = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    let file = o.write(true).create_new(true).open(s).ok();
    current(|c| {
        c.output = file;
        c.chunk.resize(65536, 0);
        c.output.is_some()
    })
}
pub fn close() {
    current(|c| {
        c.input = None;
        c.output = None;
    })
}
pub fn buffer(n: i64) -> bool {
    current(|c| {
        c.data = usize::try_from(n).ok().map(|n| vec![0; n]);
        c.data.is_some()
    })
}
pub fn fill(at: i64, from: i64, n: i64) -> bool {
    current(|c| {
        let (Some(file), Some(data)) = (&c.input, &mut c.data) else {
            return false;
        };
        let (Ok(at), Ok(from), Ok(n)) = (usize::try_from(at), u64::try_from(from), usize::try_from(n)) else {
            return false;
        };
        let mut file = file;
        at.checked_add(n)
            .and_then(|end| data.get_mut(at..end))
            .is_some_and(|part| file.seek(SeekFrom::Start(from)).is_ok() && file.read_exact(part).is_ok())
    })
}
// One read and its write. 0 is the end of the input.
pub fn pump() -> i64 {
    current(|c| {
        let (Some(from), Some(to)) = (&mut c.input, &mut c.output) else {
            return -1;
        };
        match from.read(&mut c.chunk) {
            Ok(n) if to.write_all(&c.chunk[..n]).is_ok() => n as i64,
            _ => -1,
        }
    })
}
pub fn mkdir(s: &str, parents: bool) -> bool {
    let mut o = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        o.mode(0o700);
    }
    o.recursive(parents).create(s).is_ok()
}
pub fn move_path(a: &str, b: &str) -> i64 {
    match fs::rename(a, b) {
        Ok(()) => 0,
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::AlreadyExists | io::ErrorKind::DirectoryNotEmpty
            ) =>
        {
            4
        }
        _ => -1,
    }
}
pub fn remove_tree(s: &str) -> bool {
    fs::remove_dir_all(s).is_ok()
}
pub fn take_input() -> Option<Vec<u8>> {
    current(|s| s.data.take())
}

// The previous-work scan sees links, times and listings the way Node does.
#[derive(Clone, Debug)]
pub struct Look {
    pub kind: i64,
    pub size: i64,
    pub time: f64,
}
#[cfg(unix)]
fn modified(m: &fs::Metadata) -> f64 {
    use std::os::unix::fs::MetadataExt;
    m.mtime() as f64 * 1000. + m.mtime_nsec() as f64 / 1e6
}
#[cfg(windows)]
fn modified(m: &fs::Metadata) -> f64 {
    use std::os::windows::fs::MetadataExt;
    (m.last_write_time() as i128 - 116444736000000000) as f64 / 10000.
}
/// WIN32_FILE_ATTRIBUTE_DATA. Times are FILETIME halves, low first.
#[cfg(windows)]
#[repr(C)]
#[derive(Default)]
struct Attributes {
    attributes: u32,
    created: [u32; 2],
    accessed: [u32; 2],
    written: [u32; 2],
    size_high: u32,
    size_low: u32,
}
/// The same facts without opening a handle. A link or a failed call gives nothing, and the caller asks the usual way,
/// so errors and reparse points are answered exactly as before.
#[cfg(windows)]
fn quick_look(s: &str) -> Option<Look> {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileAttributesExW(path: *const u16, level: i32, data: *mut Attributes) -> i32;
    }
    if s.contains('\0') {
        return None;
    }
    let path: Vec<u16> = s.encode_utf16().chain([0]).collect();
    let mut data = Attributes::default();
    // The path is null-terminated and data has the layout the call fills for level 0.
    if unsafe { GetFileAttributesExW(path.as_ptr(), 0, &mut data) } == 0 || data.attributes & 0x400 != 0 {
        return None;
    }
    let folder = data.attributes & 0x10 != 0;
    let written = u64::from(data.written[1]) << 32 | u64::from(data.written[0]);
    Some(Look {
        kind: if folder { 2 } else { 1 },
        size: if folder {
            0
        } else {
            (u64::from(data.size_high) << 32 | u64::from(data.size_low)) as i64
        },
        time: (written as i128 - 116444736000000000) as f64 / 10000.,
    })
}
/// lstat. Kind 1 is a file, 2 a folder, 3 a link or another object.
pub fn look(s: &str) -> Option<Look> {
    #[cfg(windows)]
    if let Some(found) = quick_look(s) {
        return Some(found);
    }
    let m = fs::symlink_metadata(s).ok()?;
    Some(Look {
        kind: if m.is_file() {
            1
        } else if m.is_dir() {
            2
        } else {
            3
        },
        size: m.len() as i64,
        time: modified(&m),
    })
}
/// stat succeeds, following links.
pub fn follows(s: &str) -> bool {
    fs::metadata(s).is_ok()
}
/// Names in byte order. Dirent.isDirectory adds a trailing slash, which no name holds.
/// Names that are not UTF-8 are empty.
pub fn children(s: &str, err: &mut i64) -> Vec<String> {
    let r = fs::read_dir(s).and_then(|dir| {
        dir.map(|e| {
            e.map(|v| {
                #[cfg(unix)]
                let dir = v.file_type().is_ok_and(|t| t.is_dir());
                // Every reparse point is a link to Dirent. The attributes come with the listing.
                #[cfg(windows)]
                let dir = {
                    use std::os::windows::fs::MetadataExt;
                    v.metadata().is_ok_and(|m| m.file_attributes() & 0x410 == 0x10)
                };
                (v.file_name().into_string().unwrap_or_default(), dir)
            })
        })
        .collect::<io::Result<Vec<_>>>()
    });
    let mut names = output(r, err).unwrap_or_default();
    names.sort_unstable();
    names
        .into_iter()
        .map(|(mut name, dir)| {
            if dir && !name.is_empty() {
                name.push('/');
            }
            name
        })
        .collect()
}
/// A regular file of at most max bytes, or nothing.
pub fn slurp(s: &str, max: i64) -> Option<Vec<u8>> {
    let mut o = OpenOptions::new();
    o.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.custom_flags(current(|c| c.flags));
    }
    let file = o.open(s).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let max = usize::try_from(max).ok()?;
    let mut data = Vec::new();
    file.take(max as u64 + 1).read_to_end(&mut data).ok()?;
    (data.len() <= max).then_some(data)
}
pub fn resolve(a: &str, b: &str) -> String {
    let mut err = 0;
    path::resolve(WIN, a, b, &mut err)
}
pub fn basename(s: &str) -> String {
    path::basename(WIN, s)
}
