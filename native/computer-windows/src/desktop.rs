use napi_derive::napi;
use std::{collections::HashSet, ptr::null_mut};

// Pointer-sized integers let HWNDs cross the worker queue without transferring
// ownership of a COM object. A window may disappear between any two calls.
pub type Win = isize;

#[repr(C)]
#[derive(Clone, Copy, Default, Debug)]
pub struct Rect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl Rect {
    pub fn width(self) -> i32 {
        self.right.saturating_sub(self.left).max(0)
    }
    pub fn height(self) -> i32 {
        self.bottom.saturating_sub(self.top).max(0)
    }
    pub fn contains(self, x: i32, y: i32) -> bool {
        self.left <= x && x < self.right && self.top <= y && y < self.bottom
    }
}

#[napi(object)]
#[derive(Clone, Copy, Default)]
pub struct Bounds {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

impl From<Rect> for Bounds {
    fn from(r: Rect) -> Self {
        Self { x: r.left, y: r.top, w: r.width(), h: r.height() }
    }
}

#[link(name = "user32")]
extern "system" {
    pub fn SetThreadDpiAwarenessContext(context: isize) -> isize;
    fn EnumWindows(callback: unsafe extern "system" fn(Win, isize) -> i32, data: isize) -> i32;
    fn EnumChildWindows(w: Win, callback: unsafe extern "system" fn(Win, isize) -> i32, data: isize) -> i32;
    pub fn GetWindowThreadProcessId(w: Win, pid: *mut u32) -> u32;
    pub fn GetForegroundWindow() -> Win;
    pub fn IsWindow(w: Win) -> i32;
    pub fn IsWindowVisible(w: Win) -> i32;
    pub fn IsIconic(w: Win) -> i32;
    pub fn GetWindow(w: Win, kind: u32) -> Win;
    pub fn GetWindowLongW(w: Win, index: i32) -> i32;
    pub fn GetWindowRect(w: Win, rect: *mut Rect) -> i32;
    fn GetWindowTextW(w: Win, text: *mut u16, len: i32) -> i32;
    fn GetClassNameW(w: Win, text: *mut u16, len: i32) -> i32;
    pub fn SendMessageTimeoutW(
        w: Win,
        msg: u32,
        wp: usize,
        lp: isize,
        flags: u32,
        timeout: u32,
        result: *mut usize,
    ) -> isize;
}
#[link(name = "dwmapi")]
extern "system" {
    fn DwmGetWindowAttribute(w: Win, attr: u32, out: *mut std::ffi::c_void, bytes: u32) -> i32;
}
#[link(name = "kernel32")]
extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> isize;
    fn GetProcessTimes(process: isize, created: *mut u64, exited: *mut u64, kernel: *mut u64, user: *mut u64) -> i32;
    fn QueryFullProcessImageNameW(handle: isize, flags: u32, buf: *mut u16, len: *mut u32) -> i32;
    pub fn CloseHandle(handle: isize) -> i32;
    pub fn GetTickCount64() -> u64;
    fn WaitForSingleObject(handle: isize, timeout: u32) -> u32;
    fn GetCurrentProcess() -> isize;
}
#[link(name = "advapi32")]
extern "system" {
    fn OpenProcessToken(process: isize, access: u32, token: *mut isize) -> i32;
    fn GetTokenInformation(token: isize, class: i32, out: *mut std::ffi::c_void, bytes: u32, used: *mut u32) -> i32;
    fn GetSidSubAuthorityCount(sid: *const std::ffi::c_void) -> *mut u8;
    fn GetSidSubAuthority(sid: *const std::ffi::c_void, index: u32) -> *mut u32;
}

pub fn init_dpi() {
    // Electron owns the process default. Use PMv2 on every native worker.
    unsafe {
        SetThreadDpiAwarenessContext(-4);
    }
}

pub fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}

/// When the process started: two processes that get the same number differ here.
pub fn born(pid: u32) -> f64 {
    unsafe {
        let h = OpenProcess(0x1000, 0, pid);
        if h == 0 {
            return 0.0;
        }
        let (mut created, mut exited, mut kernel, mut user) = (0, 0, 0, 0);
        let ok = GetProcessTimes(h, &mut created, &mut exited, &mut kernel, &mut user);
        CloseHandle(h);
        if ok == 0 { 0.0 } else { created as f64 }
    }
}

pub fn process_path(pid: u32) -> Option<String> {
    unsafe {
        let h = OpenProcess(0x1000, 0, pid);
        if h == 0 {
            return None;
        }
        let mut buf = vec![0u16; 32768];
        let mut n = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut n);
        CloseHandle(h);
        (ok != 0).then(|| String::from_utf16_lossy(&buf[..n as usize]))
    }
}

pub fn stem(path: &str) -> String {
    let name = path.rsplit(['\\', '/']).next().unwrap_or(path);
    if name.to_ascii_lowercase().ends_with(".exe") {
        name[..name.len() - 4].to_owned()
    } else {
        name.to_owned()
    }
}

pub fn class(w: Win) -> String {
    let mut buf = [0u16; 512];
    let n = unsafe { GetClassNameW(w, buf.as_mut_ptr(), 512) };
    String::from_utf16_lossy(&buf[..n.max(0) as usize])
}

pub fn title(w: Win) -> String {
    let mut buf = [0u16; 2048];
    let n = unsafe { GetWindowTextW(w, buf.as_mut_ptr(), 2048) };
    String::from_utf16_lossy(&buf[..n.max(0) as usize])
}

pub fn pid(w: Win) -> u32 {
    let mut id = 0;
    unsafe {
        GetWindowThreadProcessId(w, &mut id);
    }
    id
}
pub fn tid(w: Win) -> u32 {
    unsafe { GetWindowThreadProcessId(w, null_mut()) }
}
pub fn foreground() -> Win {
    unsafe { GetForegroundWindow() }
}
pub fn owner(w: Win) -> Win {
    unsafe { GetWindow(w, 4) }
}

pub fn rect(w: Win) -> Rect {
    let mut r = Rect::default();
    unsafe {
        GetWindowRect(w, &mut r);
    }
    r
}
pub fn frame(w: Win) -> Rect {
    let mut r = Rect::default();
    unsafe {
        if DwmGetWindowAttribute(w, 9, (&mut r as *mut Rect).cast(), 16) == 0 && r.width() > 0 {
            return r;
        }
    }
    rect(w)
}

unsafe extern "system" fn collect(w: Win, out: isize) -> i32 {
    (*(out as *mut Vec<Win>)).push(w);
    1
}

pub fn children(w: Win) -> Vec<Win> {
    let mut result = Vec::new();
    unsafe {
        EnumChildWindows(w, collect, &mut result as *mut _ as isize);
    }
    result
}

pub fn visible(w: Win) -> bool {
    unsafe {
        let mut cloaked: u32 = 0;
        if IsWindowVisible(w) == 0 {
            return false;
        }
        DwmGetWindowAttribute(w, 14, (&mut cloaked as *mut u32).cast(), 4);
        cloaked == 0
    }
}

pub fn all() -> Vec<Win> {
    let mut result = Vec::new();
    unsafe {
        EnumWindows(collect, &mut result as *mut _ as isize);
    }
    result.retain(|&w| visible(w));
    result
}

pub fn hosted_pid(w: Win) -> Option<u32> {
    if class(w) != "ApplicationFrameWindow" {
        return None;
    }
    children(w).into_iter().find_map(|c| {
        let id = pid(c);
        (id != 0 && id != pid(w) && class(c) == "Windows.UI.Core.CoreWindow").then_some(id)
    })
}

/// The pid of the program a window shows. The frame of a packaged app belongs to ApplicationFrameHost, which
/// all of them share; the program is the one behind its CoreWindow.
pub fn app_pid(w: Win) -> u32 {
    hosted_pid(w).unwrap_or_else(|| pid(w))
}

unsafe fn integrity(process: isize) -> Option<u32> {
    let mut token = 0;
    if OpenProcessToken(process, 0x8, &mut token) == 0 {
        return None;
    }
    // TOKEN_MANDATORY_LABEL: a pointer to the SID, which follows it in the same buffer.
    let mut label = [0usize; 16];
    let mut used = 0;
    let bytes = std::mem::size_of_val(&label) as u32;
    let ok = GetTokenInformation(token, 25, label.as_mut_ptr().cast(), bytes, &mut used);
    CloseHandle(token);
    if ok == 0 {
        return None;
    }
    let sid = label[0] as *const std::ffi::c_void;
    let count = *GetSidSubAuthorityCount(sid);
    Some(*GetSidSubAuthority(sid, count.saturating_sub(1) as u32))
}

/// Whether the window's program runs at a higher integrity level than this one. Windows drops input sent to
/// such a program and SendInput does not report it.
pub fn above(w: Win) -> bool {
    unsafe {
        let Some(own) = integrity(GetCurrentProcess()) else { return false };
        let h = OpenProcess(0x1000, 0, pid(w));
        if h == 0 {
            return false;
        }
        let other = integrity(h);
        CloseHandle(h);
        // A token this process may not even read belongs to a higher one.
        other.map_or(true, |level| level > own)
    }
}

pub fn owned_by(mut w: Win, root: Win) -> bool {
    for _ in 0..32 {
        w = owner(w);
        if w == 0 {
            break;
        }
        if w == root {
            return true;
        }
    }
    false
}

pub fn popup(w: Win) -> bool {
    let style = unsafe { GetWindowLongW(w, -16) } as u32;
    style & 0x80000000 != 0 && style & 0x00c00000 == 0
}

pub fn alive(p: u32) -> bool {
    unsafe {
        let h = OpenProcess(0x00100000, 0, p);
        if h == 0 {
            return false;
        }
        let active = WaitForSingleObject(h, 0) == 258;
        CloseHandle(h);
        active
    }
}

pub fn dialog(w: Win) -> bool {
    class(w) == "#32770" || (owner(w) != 0 && !popup(w))
}

// Nonactivating utility windows cannot take input. Menus often
// have WS_EX_NOACTIVATE too, but are transient popups.
pub fn targetable(w: Win) -> bool {
    let ex = unsafe { GetWindowLongW(w, -20) } as u32;
    ex & 0x08000000 == 0
        || class(w) == "#32768"
        || (popup(w)
            && (owner(w) == 0
                || rect(w).width() < rect(owner(w)).width()
                || rect(w).height() < rect(owner(w)).height()))
}

fn transient(w: Win) -> bool {
    matches!(class(w).as_str(), "#32768" | "ComboLBox")
        || (popup(w) && (owner(w) != 0 || unsafe { GetWindowLongW(w, -20) } & 0x08000080 != 0))
}

pub fn overlays(root: Win) -> Vec<Win> {
    all()
        .into_iter()
        .take_while(|&w| w != root)
        .filter(|&w| {
            pid(w) == pid(root)
                && targetable(w)
                && (owned_by(w, root) || (tid(w) == tid(root) && owner(w) == 0 && transient(w)))
        })
        .collect()
}

/// Whether a menu, a popup or a dialog of `root` has appeared that was not among `prior`. Not every program draws its
/// menus with the system's menu window.
pub fn opened(root: Win, prior: &[Win]) -> bool {
    overlays(root).into_iter().any(|w| !prior.contains(&w) && (dialog(w) || transient(w)))
}

#[napi(object)]
pub struct WindowInfo {
    pub id: String,
    pub pid: u32,
    pub app: String,
    pub title: String,
    pub rect: Bounds,
    pub minimized: bool,
    pub dialog: bool,
    pub popup: bool,
}

pub fn windows(p: u32) -> Vec<WindowInfo> {
    if p == 0 {
        return Vec::new();
    }
    let list = all();
    let own: Vec<Win> = list.iter().copied().filter(|&w| app_pid(w) == p).collect();
    // As in overlays(), an unowned popup goes with the program's windows only on their thread: the task bar is
    // not a menu of a folder window. A program that shows nothing but popups keeps them all.
    let threads: HashSet<u32> = own
        .iter()
        .copied()
        .filter(|&w| !transient(w) && targetable(w) && frame(w).width() > 0)
        .map(tid)
        .collect();
    let roots: HashSet<Win> = own
        .into_iter()
        .filter(|&w| threads.is_empty() || owner(w) != 0 || !transient(w) || threads.contains(&tid(w)))
        .collect();
    list.into_iter()
        .filter(|w| roots.contains(w) || roots.iter().any(|&root| owned_by(*w, root)))
        .filter_map(|w| {
            let r = frame(w);
            if r.width() == 0 || r.height() == 0 || !targetable(w) {
                return None;
            }
            let process = app_pid(w);
            let app = process_path(process).map(|s| stem(&s)).unwrap_or_default();
            let dialog = dialog(w);
            Some(WindowInfo {
                id: w.to_string(),
                pid: process,
                app,
                title: title(w),
                rect: r.into(),
                minimized: unsafe { IsIconic(w) != 0 },
                dialog,
                popup: !dialog && transient(w),
            })
        })
        .collect()
}
