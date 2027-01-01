use crate::desktop::*;
use std::{collections::{HashMap,HashSet},env,fs,path::{Path,PathBuf},ptr::{null,null_mut},
    thread::sleep,time::{Duration,Instant}};
use windows::{
    core::{Interface,PCWSTR,PWSTR},
    Win32::{
        Foundation::HWND,
        Storage::EnhancedStorage::PKEY_AppUserModel_ID,
        System::Com::{CoCreateInstance,CLSCTX_INPROC_SERVER,CLSCTX_LOCAL_SERVER,IPersistFile,STGM_READ},
        UI::Shell::{
            SHCreateItemFromParsingName,IShellItem,IEnumShellItems,BHID_EnumItems,IShellLinkW,ShellLink,
            SIGDN,SIGDN_NORMALDISPLAY,SIGDN_DESKTOPABSOLUTEPARSING,
            ApplicationActivationManager,IApplicationActivationManager,AO_NONE,
            PropertiesSystem::{IPropertyStore,SHGetPropertyStoreForWindow},
        },
    },
};

#[repr(C)]
struct ShellExecute {
    size:u32, mask:u32, window:Win, verb:*const u16, file:*const u16,
    parameters:*const u16, directory:*const u16, show:i32, instance:isize,
    id_list:usize, class:*const u16, key:isize, hotkey:u32, icon:isize, process:isize,
}
#[repr(C)]
struct ProcessEntry {
    size:u32, usage:u32, pid:u32, heap:usize, module:u32, threads:u32, parent:u32,
    priority:i32, flags:u32, exe:[u16;260],
}
#[link(name="kernel32")]
extern "system" {
    fn CreateToolhelp32Snapshot(flags:u32,pid:u32) -> isize;
    fn Process32FirstW(snapshot:isize,entry:*mut ProcessEntry) -> i32;
    fn Process32NextW(snapshot:isize,entry:*mut ProcessEntry) -> i32;
    fn GetProcessId(h:isize) -> u32;
    fn OpenProcess(access:u32,inherit:i32,pid:u32) -> isize;
    fn GetApplicationUserModelId(process:isize,length:*mut u32,out:*mut u16) -> i32;
}
#[link(name="shell32")]
extern "system" { fn ShellExecuteExW(info:*mut ShellExecute) -> i32; }
#[link(name="advapi32")]
extern "system" {
    fn RegGetValueW(hkey:isize,sub:*const u16,name:*const u16,flags:u32,kind:*mut u32,
        data:*mut u16,bytes:*mut u32) -> i32;
}

fn from_buf(v:&[u16]) -> String {
    String::from_utf16_lossy(&v[..v.iter().position(|&c|c==0).unwrap_or(v.len())])
}
fn processes() -> HashMap<u32,(u32,String)> {
    let mut result = HashMap::new();
    unsafe {
        let h = CreateToolhelp32Snapshot(2,0);
        if h == -1 { return result; }
        let mut entry:ProcessEntry = std::mem::zeroed();
        entry.size = std::mem::size_of::<ProcessEntry>() as u32;
        let mut ok = Process32FirstW(h,&mut entry);
        while ok != 0 {
            result.insert(entry.pid,(entry.parent,stem(&from_buf(&entry.exe))));
            ok = Process32NextW(h,&mut entry);
        }
        CloseHandle(h);
    }
    result
}

fn app_id(pid:u32) -> String {
    unsafe {
        let h = OpenProcess(0x1000,0,pid);
        if h==0 { return String::new(); }
        let mut buf = [0u16;256];
        let mut n = buf.len() as u32;
        let ok = GetApplicationUserModelId(h,&mut n,buf.as_mut_ptr());
        CloseHandle(h);
        if ok==0 { from_buf(&buf) } else { String::new() }
    }
}

fn shortcut(app:&str) -> Option<String> {
    let mut queue:Vec<PathBuf> = ["APPDATA","ProgramData"].into_iter()
        .filter_map(env::var_os).map(|v|PathBuf::from(v).join(r"Microsoft\Windows\Start Menu\Programs")).collect();
    while let Some(dir) = queue.pop() {
        let Ok(entries) = fs::read_dir(dir) else { continue };
        for entry in entries.flatten() {
            let Ok(ty) = entry.file_type() else { continue };
            let p = entry.path();
            if ty.is_dir() && !ty.is_symlink() { queue.push(p); continue; }
            if p.extension().is_some_and(|e|e.eq_ignore_ascii_case("lnk")) &&
                p.file_stem().is_some_and(|s|s.to_string_lossy().to_lowercase()==app.to_lowercase()) {
                return Some(p.to_string_lossy().into_owned());
            }
        }
    }
    None
}
fn executable(app:&str) -> Option<String> {
    let exe = format!("{}.exe",stem(app));
    let key = wide(&format!(r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{exe}"));
    for hive in [-2147483647isize,-2147483646] {
        for view in [0x10000,0x20000] {
            let mut buf = vec![0u16;32768];
            let mut n = (buf.len()*2) as u32;
            if unsafe { RegGetValueW(hive,key.as_ptr(),null(),view|6,null_mut(),buf.as_mut_ptr(),&mut n) } == 0 {
                let path = from_buf(&buf).trim_matches('"').to_owned();
                if Path::new(&path).is_file() { return Some(path); }
            }
        }
    }
    for dir in env::split_paths(&env::var_os("PATH")?) {
        if !dir.is_absolute() { continue; }
        let path = dir.join(&exe);
        if path.is_file() { return Some(path.to_string_lossy().into_owned()); }
    }
    None
}

// The id the taskbar groups windows by: a shortcut and the windows it opens can carry the same one, also when
// another program than the shortcut names shows them.
unsafe fn model_id(store:IPropertyStore) -> Option<String> {
    Some(store.GetValue(&PKEY_AppUserModel_ID).ok()?.to_string()).filter(|id|!id.is_empty())
}
unsafe fn shell_link(path:&str) -> Option<IShellLinkW> {
    let link:IShellLinkW = CoCreateInstance(&ShellLink,None,CLSCTX_INPROC_SERVER).ok()?;
    let file:IPersistFile = link.cast().ok()?;
    let path = wide(path);
    file.Load(PCWSTR(path.as_ptr()),STGM_READ).ok()?;
    Some(link)
}
// Resolve the program separately from launching the shortcut. ShellExecute
// still gets the .lnk so its arguments and working directory are preserved.
unsafe fn link_program(link:&IShellLinkW) -> Option<String> {
    let mut buf = vec![0u16;32768];
    (Interface::vtable(link).GetPath)(link.as_raw(),PWSTR(buf.as_mut_ptr()),
        buf.len() as i32,null_mut(),0).ok().ok()?;
    let path = from_buf(&buf);
    path.to_ascii_lowercase().ends_with(".exe").then(||stem(&path).to_lowercase())
}

unsafe fn display(item:&IShellItem,mode:SIGDN) -> Option<String> {
    let p:PWSTR = item.GetDisplayName(mode).ok()?;
    let name = p.to_string().ok();
    windows::Win32::System::Com::CoTaskMemFree(Some(p.0.cast()));
    name
}

unsafe fn store_id(app:&str) -> Option<String> {
    let folder = wide("shell:AppsFolder");
    let shell:IShellItem = SHCreateItemFromParsingName(PCWSTR(folder.as_ptr()),None).ok()?;
    let items:IEnumShellItems = shell.BindToHandler(None,&BHID_EnumItems).ok()?;
    loop {
        let mut raw = null_mut();
        let mut fetched = 0;
        (Interface::vtable(&items).Next)(items.as_raw(),1,&mut raw,&mut fetched).ok().ok()?;
        if raw.is_null() || fetched != 1 { return None; }
        let item = IShellItem::from_raw(raw);
        if !display(&item,SIGDN_NORMALDISPLAY).is_some_and(|s|s.to_lowercase()==app.to_lowercase()) { continue; }
        let Some(id) = display(&item,SIGDN_DESKTOPABSOLUTEPARSING) else { continue };
        if let Some(s) = id.rsplit('\\').next().filter(|s|s.contains('!')) {
            return Some(s.to_owned());
        }
    }
}

enum Launch { File(String), Store(String) }
fn resolve(app:&str) -> Result<Launch,String> {
    if app.trim().is_empty() || app.contains('\0') { return Err("Invalid application".into()); }
    if Path::new(app).is_absolute() && Path::new(app).is_file() {
        return Ok(Launch::File(app.into()));
    }
    if let Some(path) = shortcut(&stem(app)).or_else(||executable(app)) {
        return Ok(Launch::File(path));
    }
    let id = if app.contains('!') { Some(app.to_owned()) } else { unsafe {store_id(app)} };
    id.map(Launch::Store).ok_or_else(||format!("Application not found: {app}"))
}

pub fn pids() -> Vec<u32> {
    let mut result = Vec::new();
    for w in all().into_iter().filter(|&w| targetable(w) && frame(w).width()>0) {
        let p = app_pid(w);
        if !result.contains(&p) { result.push(p); }
    }
    result
}

pub fn running(app:&str) -> Option<u32> {
    let name = stem(app).to_lowercase();
    let list: Vec<_> = all().into_iter().filter(|&w| targetable(w) && frame(w).width()>0).collect();
    for &w in &list {
        let p = app_pid(w);
        // LibreOffice shows its windows from soffice.bin, which is asked for as soffice.
        if process_path(p).map(|path|stem(&path).to_lowercase()).is_some_and(|s|s==name || s.strip_suffix(".bin")==Some(&name)) { return Some(p); }
    }
    let procs = processes();
    if let Some(link) = shortcut(&name).and_then(|s|unsafe {shell_link(&s)}) {
        if let Some(exe) = unsafe {link_program(&link)} {
            for &w in &list {
                let p = app_pid(w);
                if procs.get(&p).is_some_and(|(_,s)|{ let s = s.to_lowercase(); s==exe || s.strip_suffix(".bin")==Some(&exe) }) { return Some(p); }
            }
        }
        // LibreOffice Calc starts as scalc.exe and shows its window from soffice.bin, which the other modules share.
        if let Some(id) = link.cast().ok().and_then(|s|unsafe {model_id(s)}) {
            for &w in &list {
                if unsafe { SHGetPropertyStoreForWindow(HWND(w as _)).ok().and_then(|s|model_id(s)) }.as_ref()==Some(&id) { return Some(app_pid(w)); }
            }
        }
    }
    let id = if app.contains('!') { app.to_owned() } else { unsafe {store_id(app)}? };
    list.into_iter().map(app_pid).find(|&p|app_id(p)==id)
}

// Quote a single Windows command-line argument, including trailing backslashes.
fn argument(s:&str) -> String {
    let mut result = String::from("\"");
    let mut slashes = 0;
    for c in s.chars() {
        if c == '\\' { slashes += 1; continue; }
        let n = if c=='"' { 2*slashes+1 } else { slashes };
        result.extend(std::iter::repeat('\\').take(n));
        slashes = 0;
        result.push(c);
    }
    result.extend(std::iter::repeat('\\').take(slashes*2));
    result.push('"');
    result
}
unsafe fn launch(target:&Launch,path:Option<&str>) -> Result<u32,String> {
    let arg = wide(&path.map(argument).unwrap_or_default());
    match target {
        Launch::Store(id) => {
            let mgr:IApplicationActivationManager = CoCreateInstance(&ApplicationActivationManager,None,CLSCTX_LOCAL_SERVER)
                .map_err(|e|e.to_string())?;
            let id = wide(id);
            mgr.ActivateApplication(PCWSTR(id.as_ptr()),PCWSTR(arg.as_ptr()),AO_NONE).map_err(|e|e.to_string())
        }
        Launch::File(file) => {
            let file = wide(file);
            let mut call = ShellExecute {
                size:std::mem::size_of::<ShellExecute>() as u32,
                mask:0x40|0x400|0x100, // NOCLOSEPROCESS | NO_UI | NOASYNC
                file:file.as_ptr(), parameters:if path.is_some() { arg.as_ptr() } else { null() },
                show:4, // SW_SHOWNOACTIVATE
                ..std::mem::zeroed()
            };
            if ShellExecuteExW(&mut call)==0 { return Err(std::io::Error::last_os_error().to_string()); }
            if call.process==0 { return Ok(0); }
            let p = GetProcessId(call.process);
            CloseHandle(call.process);
            Ok(p)
        }
    }
}

pub fn open(app:&str,path:Option<&str>) -> Result<u32,String> {
    // The caller's thread waits for this and cannot hear a stop meanwhile, so it does not wait for a slow start.
    let called = Instant::now();
    if path.is_some_and(|s|s.contains('\0')) { return Err("Invalid file path".into()); }
    if path.is_none() {
        if let Some(p) = running(app) { return Ok(p); }
    }
    let target = resolve(app)?;
    let prior:HashSet<Win> = all().into_iter().collect();
    let launcher = unsafe { launch(&target,path)? };
    let mut family = HashSet::new();
    if launcher!=0 { family.insert(launcher); }
    let mut names = vec![stem(app).to_lowercase()];
    if let Launch::File(file) = &target {
        if file.to_ascii_lowercase().ends_with(".exe") {
            names.push(stem(file).to_lowercase());
        } else if file.to_ascii_lowercase().ends_with(".lnk") {
            if let Some(exe) = unsafe {shell_link(file).and_then(|link|link_program(&link))} { names.push(exe); }
        }
    }
    let start = Instant::now();
    let mut last = None;
    loop {
        let procs = processes();
        if let Some((_,exe)) = procs.get(&launcher) {
            if !names.contains(&exe.to_lowercase()) { names.push(exe.to_lowercase()); }
        }
        for _ in 0..8 {
            let n = family.len();
            for (&child,(parent,_)) in &procs {
                if family.contains(parent) { family.insert(child); }
            }
            if n==family.len() { break; }
        }
        let mut candidate = None;
        for w in all() {
            let content = app_pid(w);
            if content == 0 || !targetable(w) || frame(w).width()==0 || class(w)=="#32768" { continue; }
            let member = family.contains(&content);
            let same = procs.get(&content).is_some_and(|(_,exe)|names.contains(&exe.to_lowercase()));
            let packaged = matches!(&target,Launch::Store(id) if app_id(content)==*id);
            let fresh = !prior.contains(&w);
            if !(member || same || packaged) { continue; }
            let score = (fresh as u8)*8 + (member || packaged) as u8*4 +
                (same as u8)*2 + (!popup(w)) as u8;
            if candidate.map_or(true,|(s,_,_)|score>s) { candidate=Some((score,w,content)); }
        }
        let late = called.elapsed() >= Duration::from_millis(1400);
        if let Some((score,w,p)) = candidate {
            if late || last==Some((w,p)) && (score>=8 || start.elapsed()>=Duration::from_millis(650)) {
                return Ok(p);
            }
            last = Some((w,p));
        } else { last=None; }
        if late { break; }
        sleep(Duration::from_millis(120));
    }
    // No window yet: the caller waits for it, watching the process that was started.
    if launcher!=0 { Ok(launcher) } else { Err("Application started but no matching window appeared".into()) }
}
