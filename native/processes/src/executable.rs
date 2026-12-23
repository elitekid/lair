use napi::{
    bindgen_prelude::{Either, FnArgs, FromNapiValue, Function, Uint8Array, Unknown},
    JsString, JsValue, Result,
};
use napi_derive::napi;
use std::{
    borrow::Cow,
    ffi::OsStr,
    fs::{self, Metadata},
    io::{self, Read},
    path::{Component, Path, PathBuf},
};

#[allow(warnings)]
mod kernel {
    include!(concat!(env!("OUT_DIR"), "/executable.rs"));
}

#[napi(object, object_from_js = false)]
pub struct Classified<'env> {
    pub result: String,
    pub script: Option<bool>,
    pub skip: Option<bool>,
    pub real: Option<Either<JsString<'env>, String>>,
}

// Three path check values. Windows first queries by name without opening a handle, as in libuv stat.
#[derive(Clone, Copy)]
struct Info {
    reparse: bool,
    symlink: bool,
    file: bool,
}

impl From<Metadata> for Info {
    fn from(info: Metadata) -> Self {
        #[cfg(windows)]
        let reparse = {
            use std::os::windows::fs::MetadataExt;
            info.file_attributes() & 0x400 != 0
        };
        #[cfg(unix)]
        let reparse = false;
        Info { reparse, symlink: info.is_symlink(), file: info.is_file() }
    }
}

#[cfg(windows)]
mod by_name {
    use super::Info;
    use std::{io, os::windows::ffi::OsStrExt, path::Path, sync::OnceLock};
    use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};

    // FileStatBasicByNameInfo(3) returns FILE_STAT_BASIC_INFORMATION (104 bytes).
    // FileAttributes is at byte offset 56 and DeviceType at 68.
    #[repr(C, align(8))]
    struct StatBasic([u8; 104]);
    type Query = unsafe extern "system" fn(*const u16, i32, *mut StatBasic, u32) -> i32;

    fn query() -> Option<Query> {
        static QUERY: OnceLock<Option<Query>> = OnceLock::new();
        *QUERY.get_or_init(|| {
            for module in ["kernelbase.dll\0", "kernel32.dll\0"] {
                let name: Vec<u16> = module.encode_utf16().collect();
                // SAFETY: Look up only the named address in an already loaded system module.
                let found = unsafe {
                    let handle = GetModuleHandleW(name.as_ptr());
                    if handle.is_null() { continue; }
                    GetProcAddress(handle, b"GetFileInformationByName\0".as_ptr())
                };
                // SAFETY: The signature matches GetFileInformationByName on Windows 11 24H2.
                if let Some(found) = found { return Some(unsafe { std::mem::transmute::<_, Query>(found) }); }
            }
            None
        })
    }

    fn field(out: &StatBasic, at: usize) -> i64 {
        u32::from_le_bytes([out.0[at], out.0[at + 1], out.0[at + 2], out.0[at + 3]]) as i64
    }

    // None falls back to std. executable.pruv decides when to query and interprets the result.
    pub(super) fn stat(path: &Path) -> Option<io::Result<Info>> {
        let call = query()?;
        let mut wide = [0u16; 248];
        let (mut units, mut has_nul) = (0, false);
        for unit in path.as_os_str().encode_wide() {
            if units == wide.len() { break; }
            wide[units] = unit;
            has_nul |= unit == 0;
            units += 1;
        }
        if !super::kernel::by_name_eligible(path.is_absolute(), units as i64, has_nul, wide.len() as i64) { return None; }
        let mut out = StatBasic([0; 104]);
        // SAFETY: Pass a NUL-terminated path and a fixed-size output slot.
        let ok = unsafe { call(wide.as_ptr(), 3, &mut out, 104) } != 0;
        let error = (!ok).then(io::Error::last_os_error);
        let code = error.as_ref().and_then(io::Error::raw_os_error).unwrap_or(0) as i64;
        match super::kernel::by_name_outcome(ok, code, field(&out, 56), field(&out, 68)) {
            1 => Some(Err(error?)),
            2 => Some(Ok(Info { reparse: false, symlink: false, file: true })),
            3 => Some(Ok(Info { reparse: false, symlink: false, file: false })),
            _ => None,
        }
    }
}

fn exists(path: &Path) -> bool {
    #[cfg(windows)]
    if let Some(found) = by_name::stat(path) { return found.is_ok(); }
    path.exists()
}

fn lstat(path: &Path) -> io::Result<Info> {
    #[cfg(windows)]
    if let Some(found) = by_name::stat(path) { return found; }
    fs::symlink_metadata(path).map(Info::from)
}

// Following links gives the same result for non-reparse points.
fn is_file(path: &Path) -> bool {
    #[cfg(windows)]
    if let Some(found) = by_name::stat(path) { return found.is_ok_and(|info| info.file); }
    path.is_file()
}

// Borrow original candidate names and own only names from paths returned by read_link.
fn append_parts<'a, 'b>(
    path: &'a Path,
    real: &mut PathBuf,
    names: &mut Vec<Cow<'b, OsStr>>,
    retain: impl Fn(&'a OsStr) -> Cow<'b, OsStr>,
) {
    let base = names.len();
    for part in path.components() {
        let kind = match part {
            Component::Normal(_) => 1,
            Component::ParentDir => 2,
            Component::CurDir => 0,
            Component::Prefix(_) | Component::RootDir => 4,
        };
        match kernel::component(kind, (names.len() - base) as i64) {
            1 => names.push(retain(part.as_os_str())),
            2 => { names.pop(); }
            3 => { real.pop(); }
            4 => real.push(part),
            _ => {}
        }
    }
    names[base..].reverse();
}

fn resolve(candidate: &Path, leaf: io::Result<Info>, real: &mut PathBuf) -> Option<bool> {
    let error = leaf.as_ref().err().map(io::Error::kind);
    let mut state = kernel::begin_walk(
        error == Some(io::ErrorKind::NotFound),
        error == Some(io::ErrorKind::NotADirectory),
        cfg!(windows),
        candidate.is_absolute(),
    )?;
    let absolute;
    let path = if state.absolute {
        absolute = std::path::absolute(candidate).ok()?;
        absolute.as_path()
    } else {
        candidate
    };
    real.reserve(path.as_os_str().len());
    let mut names = Vec::new();
    append_parts(path, real, &mut names, Cow::Borrowed);
    let mut observed = leaf.ok();
    loop {
        let count = names.len();
        if let Some(name) = names.pop() {
            real.push(&*name);
        }
        let info = match kernel::next_file(
            state, count as i64, real.as_os_str() == candidate.as_os_str(), observed.is_some(),
        ) {
            0 => return Some(state.regular),
            2 => observed.take()?,
            _ => lstat(real).ok()?,
        };
        if kernel::metadata(&mut state, cfg!(windows), info.reparse, info.symlink, info.file) {
            let target = fs::read_link(&*real);
            match kernel::link_action(&mut state, cfg!(windows), info.symlink, target.is_ok()) {
                -1 => return None,
                0 => continue,
                _ => {
                    let target = target.ok()?;
                    #[cfg(windows)]
                    let target = target.to_str().and_then(kernel::link_path)
                        .map(PathBuf::from).unwrap_or(target);
                    real.pop();
                    append_parts(&target, real, &mut names, |part| Cow::Owned(part.to_owned()));
                }
            }
        }
    }
}

#[cfg(unix)]
fn executable(path: &Path) -> bool {
    use std::ffi::{c_char, c_int, CString};
    use std::os::unix::ffi::OsStrExt;

    extern "C" {
        fn access(path: *const c_char, mode: c_int) -> c_int;
    }
    const X_OK: c_int = 1;
    let Ok(path) = CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: Keep the NUL-terminated path alive throughout access.
    let status = unsafe { access(path.as_ptr(), X_OK) };
    kernel::access_ok(i64::from(status))
}

#[cfg(windows)]
fn executable(path: &Path) -> bool {
    exists(path)
}

#[napi]
pub fn classify_executable<'env>(
    candidate: JsString<'env>,
    win32: bool,
    mode: Option<u8>,
    grok: Option<bool>,
    bin: Option<String>,
) -> Result<Classified<'env>> {
    classify_file(candidate, win32, mode.unwrap_or_default(), grok.unwrap_or_default(), bin, false)
}

fn classify_file<'env>(
    candidate: JsString<'env>,
    win32: bool,
    mode: u8,
    grok: bool,
    bin: Option<String>,
    batch: bool,
) -> Result<Classified<'env>> {
    let mut buffer = [0u8; 512];
    let owned;
    let original = {
        let env = candidate.value().env;
        let mut size = 0;
        // SAFETY: Write within buffer capacity using the string handle's environment.
        napi::check_status!(unsafe {
            napi::sys::napi_get_value_string_utf8(
                env,
                candidate.raw(),
                buffer.as_mut_ptr().cast(),
                buffer.len(),
                &mut size,
            )
        })?;
        // Truncation is possible unless space remains for a trailing NUL and one UTF-8 character.
        if size + 4 < buffer.len() {
            std::str::from_utf8(&buffer[..size])
                .map_err(|err| napi::Error::new(napi::Status::InvalidArg, err.to_string()))?
        } else {
            // SAFETY: Use the same string handle and environment as above.
            owned = unsafe { String::from_napi_value(env, candidate.raw())? };
            owned.as_str()
        }
    };
    let path = Path::new(original);
    let bin = bin.as_deref().unwrap_or_default();
    let js = kernel::launcher(
        original, win32, mode.into(), bin, Path::new(bin).is_absolute(),
    );
    if let Some(result) = kernel::invalid_launcher(js) {
        return Ok(Classified { result, real: None, script: None, skip: Some(true) });
    }
    if kernel::check_original(js, true, false) {
        if let Some(result) = kernel::original_launcher(js, is_file(path)) {
            return Ok(Classified { result, real: Some(Either::A(candidate)), script: None, skip: None });
        }
    }
    let leaf = lstat(path);
    // Pass missing batch search results as empty codes to avoid allocating strings each time.
    if let Err(error) = &leaf {
        if kernel::omit_code(batch, error.kind() == io::ErrorKind::NotFound, error.kind() == io::ErrorKind::NotADirectory) {
            return Ok(Classified { result: String::new(), real: None, script: None, skip: None });
        }
    }
    let leaf_link = leaf.as_ref().is_ok_and(|info| info.symlink);
    let mut real = PathBuf::new();
    let regular = resolve(path, leaf, &mut real).unwrap_or(false);
    if kernel::check_original(js, false, regular) {
        if let Some(result) = kernel::original_launcher(js, is_file(path)) {
            return Ok(Classified { result, real: Some(Either::A(candidate)), script: None, skip: None });
        }
    }
    let operation = kernel::probe(win32, grok, js, regular);
    // Return the original JS value only for identical path spelling. UTF-8 conversion can hide differences through replacement.
    let resolved = if kernel::reuse_original(
        real.as_os_str() == path.as_os_str(),
        original.contains('\u{fffd}'),
    ) {
        None
    } else {
        Some(real.into_os_string().into_string().unwrap_or_default())
    };
    let real = resolved.as_deref().unwrap_or(original);
    if let Some(result) = kernel::reject(regular, leaf_link, win32, operation, real.as_bytes()) {
        return Ok(Classified { result, real: None, script: None, skip: None });
    }

    let path = Path::new(real);
    let mut header = [0; 2];
    let mut read_header = || fs::File::open(path)
        .and_then(|mut file| file.read(&mut header))
        .unwrap_or(0);
    let (allowed, bytes) = match operation {
        0 => (true, 0),
        1 => (exists(path), read_header()),
        2 => (executable(path), read_header()),
        _ => (executable(path), 0),
    };
    let verdict = kernel::finish(win32, grok, allowed, &header[..bytes]);
    Ok(Classified {
        script: verdict.script.then_some(true),
        skip: None,
        result: verdict.code,
        real: verdict
            .keep_real
            .then(|| resolved.map_or(Either::A(candidate), Either::B)),
    })
}

#[napi]
pub fn grok_probe_plan(win32: bool) -> Vec<f64> {
    kernel::grok_probe_plan(win32)
}

#[napi]
pub fn grok_launcher_file(path: String, absolute: bool, candidate: String) -> bool {
    kernel::grok_launcher_allowed(&path, absolute) && is_file(Path::new(&candidate))
}

#[napi(object, object_from_js = false)]
pub struct SearchResult<'env> {
    pub result: String,
    pub real: Option<Either<JsString<'env>, String>>,
    pub pick: bool,
    pub inspect: bool,
    pub first_manifest: bool,
    pub defer_shim: bool,
    pub root_shim: bool,
    pub trace: bool,
    pub shim: bool,
    pub wrapper: u8,
    pub stop: bool,
}

fn search_result<'env>(file: Classified<'env>, step: kernel::SearchStep) -> SearchResult<'env> {
    SearchResult {
        result: file.result,
        real: file.real,
        pick: step.pick,
        inspect: step.inspect,
        first_manifest: step.first_manifest,
        defer_shim: step.defer_shim,
        root_shim: step.root_shim,
        trace: step.trace,
        shim: step.shim,
        wrapper: step.wrapper as u8,
        stop: step.stop,
    }
}

type NextPath<'a> = Function<'a, FnArgs<(i32, String)>, Vec<JsString<'a>>>;

#[napi]
pub fn search_executables<'env>(
    paths: Vec<JsString<'env>>,
    flags: Uint8Array,
    advance: Option<NextPath<'env>>,
) -> Result<SearchResult<'env>> {
    let [windows, acp, kind, stored, extension, previous] = &flags[..] else {
        return Err(napi::Error::from_reason("invalid executable flags"));
    };
    let (windows, acp, kind, stored, extension, previous) =
        (*windows != 0, *acp != 0, i64::from(*kind), *stored != 0, *extension != 0, i64::from(*previous));
    let stored_mode = kernel::stored_mode(stored, extension);
    let mut pending = paths;
    let mut current = kind;
    loop {
        let mut paths = pending.into_iter();
        let candidate = paths.next().ok_or_else(|| napi::Error::from_reason("missing candidate"))?;
        let bin = paths.next().map(|s| s.into_utf8()?.into_owned()).transpose()?;
        let mode = kernel::search_mode(windows, acp, current, stored, bin.is_some());
        let file = classify_file(candidate, windows, mode as u8, false, bin, false)?;
        let step = kernel::search_executables(
            &file.result, file.real.is_some(), file.script.unwrap_or_default(),
            file.skip.unwrap_or_default(), current, windows, false, stored_mode, previous, 0, false,
        );
        let Some(read) = &advance else { return Ok(search_result(file, step)); };
        if step.next == 0 {
            return Ok(search_result(file, step));
        }
        let trace = if step.trace { file.result.clone() } else { String::new() };
        pending = read.call((step.next as i32, trace).into())?;
        current = kernel::probe_input(step.next, !pending.is_empty(), kind);
        if current == -2 {
            pending = read.call((1, String::new()).into())?;
            current = kernel::probe_input(1, !pending.is_empty(), kind);
        }
        if current < 0 {
            return Ok(search_result(file, step));
        }
    }
}

type GrokPath<'a> = Function<'a, FnArgs<(u32, i32, String)>, String>;

fn grok_manifest(
    index: u32, slot: i32, windows: bool, path: &GrokPath<'_>,
) -> Result<i64> {
    let manifest = path.call((index, slot, String::from("package.json")).into())?;
    let manifest = Path::new(&manifest);
    let file = kernel::grok_stat_manifest(windows, false, false) && is_file(manifest);
    if !kernel::grok_manifest_read(windows, file) {
        return Ok(0);
    }
    let bytes = match fs::read(manifest) {
        Ok(bytes) => bytes,
        Err(error) => {
            let missing = error.kind() == io::ErrorKind::NotFound;
            let file = kernel::grok_stat_manifest(windows, true, missing) && is_file(manifest);
            return Ok(kernel::grok_manifest_error(windows, missing, file));
        }
    };
    let bin = kernel::grok_manifest_bin(&bytes);
    let allowed = kernel::grok_bin_allowed(&bin, Path::new(&bin).is_absolute(), windows);
    Ok(kernel::grok_package_state(allowed && is_file(Path::new(&path.call((index, slot, bin).into())?))))
}

// Release the output buffer borrow before reentering JS for path assembly.
#[napi]
pub fn search_grok<'env>(
    paths: Unknown<'env>,
    windows: bool,
    previous: u32,
    path: GrokPath<'env>,
    output: Unknown<'env>,
) -> Result<Option<Either<JsString<'env>, String>>> {
    let env = paths.value().env;
    let mut count = 0;
    // SAFETY: Read only the length and current candidate from the array handle in this call.
    napi::check_status!(unsafe { napi::sys::napi_get_array_length(env, paths.raw(), &mut count) })?;
    let mut walk = kernel::grok_walk(count.into(), windows, previous.into());
    let Some((_, length)) = crate::usage::float_view(output)? else {
        return Err(napi::Error::from_reason("invalid search output"));
    };
    let mut inline = [0.0; 43];
    let mut heap;
    let trace = if length <= inline.len() {
        &mut inline[..length]
    } else {
        heap = vec![0.0; length.min(count as usize + 2)];
        &mut heap[..]
    };
    let mut file = Classified { result: String::new(), real: None, script: None, skip: None };
    let picked = loop {
        let state = match walk.action {
            1 => {
                let mut value = std::ptr::null_mut();
                // SAFETY: Array elements stay in the current handle scope until the call ends.
                napi::check_status!(unsafe {
                    napi::sys::napi_get_element(env, paths.raw(), walk.index as u32, &mut value)
                })?;
                let candidate = unsafe { JsString::from_napi_value(env, value)? };
                file = classify_file(candidate, windows, walk.mode as u8, walk.automatic, None, true)?;
                0
            }
            2 | 4 => grok_manifest(walk.index as u32, walk.slot as i32, windows, &path)?,
            3 => {
                let name = kernel::grok_probe_name(walk.slot);
                let shim = path.call((walk.index as u32, -1, name).into())?;
                i64::from(is_file(Path::new(&shim)))
            }
            5 => break file.real,
            _ => break None,
        };
        kernel::grok_observe(&mut walk, trace, &file.result, file.real.is_some(),
            file.script.unwrap_or_default(), state);
    };
    let Some((data, capacity)) = crate::usage::float_view(output)? else {
        return Err(napi::Error::from_reason("invalid Grok output"));
    };
    if capacity != length || capacity == 0 {
        return Err(napi::Error::from_reason("invalid search capacity"));
    }
    // Revalidate the view after reentry. Mark the end after the last row in the reusable table.
    unsafe {
        std::ptr::copy_nonoverlapping(trace.as_ptr(), data, trace.len());
        if trace.len() < capacity {
            *data.add(trace.len()) = 0.0;
        }
    }
    Ok(picked)
}
