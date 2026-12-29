use crate::desktop::*;
use std::{
    cell::Cell,
    sync::{
        atomic::{AtomicU32, AtomicU64, Ordering},
        mpsc, Arc,
    },
    thread::sleep,
    time::{Duration, Instant},
};

#[napi_derive::napi(object)]
#[repr(C)]
#[derive(Default, Copy, Clone, PartialEq)]
pub struct Point {
    pub x: i32,
    pub y: i32,
}
#[repr(C)]
#[derive(Default, Copy, Clone)]
struct Mouse {
    x: i32,
    y: i32,
    data: u32,
    flags: u32,
    time: u32,
    tag: usize,
}
#[repr(C)]
#[derive(Default, Copy, Clone)]
struct Keyboard {
    vk: u16,
    scan: u16,
    flags: u32,
    time: u32,
    tag: usize,
}
#[repr(C)]
#[derive(Copy, Clone)]
union Event {
    mouse: Mouse,
    key: Keyboard,
}
#[repr(C)]
#[derive(Copy, Clone)]
struct Input {
    kind: u32,
    event: Event,
}
const _: () = assert!(std::mem::size_of::<Input>() == 40);
#[repr(C)]
struct LastInput {
    size: u32,
    time: u32,
}

#[link(name = "user32")]
extern "system" {
    fn SendInput(count: u32, inputs: *const Input, size: i32) -> u32;
    fn MapVirtualKeyW(code: u32, mode: u32) -> u32;
    fn GetSystemMetrics(index: i32) -> i32;
    fn GetLastInputInfo(info: *mut LastInput) -> i32;
    fn SendMessageCallbackW(w: Win, msg: u32, wp: usize, lp: isize, done: Taken, data: usize) -> i32;
    fn PostMessageW(w: Win, msg: u32, wp: usize, lp: isize) -> i32;
    fn ScreenToClient(w: Win, pt: *mut Point) -> i32;
    fn PhysicalToLogicalPointForPerMonitorDPI(w: Win, pt: *mut Point) -> i32;
    fn GetWindowDpiAwarenessContext(w: Win) -> isize;
    fn ChildWindowFromPointEx(w: Win, pt: Point, flags: u32) -> Win;
    fn WindowFromPoint(pt: Point) -> Win;
    fn GetAncestor(w: Win, flags: u32) -> Win;
    fn GetCursorPos(pt: *mut Point) -> i32;
    fn IsWindowEnabled(w: Win) -> i32;
    fn BringWindowToTop(w: Win) -> i32;
    fn SetWindowPos(w: Win, after: Win, x: i32, y: i32, cx: i32, cy: i32, flags: u32) -> i32;
    fn PeekMessageW(msg: *mut usize, w: Win, min: u32, max: u32, remove: u32) -> i32;
    fn SetForegroundWindow(w: Win) -> i32;
    fn AttachThreadInput(from: u32, to: u32, attach: i32) -> i32;
    fn ShowWindowAsync(w: Win, how: i32) -> i32;
    fn GetGUIThreadInfo(thread: u32, info: *mut GuiThread) -> i32;
    fn IsChild(parent: Win, child: Win) -> i32;
}
#[repr(C)]
#[derive(Default)]
struct GuiThread {
    size: u32,
    flags: u32,
    active: Win,
    focus: Win,
    capture: Win,
    menu: Win,
    moving: Win,
    caret: Win,
    caret_rect: Rect,
}

#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentThreadId() -> u32;
}

const TAG: usize = 0x4c414952;

// Only the event time is retained. A user event and a SendInput event can
// share the same tick, so comparing GetLastInputInfo to send times is unsafe.
static LAST: AtomicU32 = AtomicU32::new(0);
// Some controls carry out an accessibility press by moving and clicking the mouse themselves (the date
// picker of a Chromium page). Mouse input injected while we press is that, and nobody's hand.
static OWN_UNTIL: AtomicU64 = AtomicU64::new(0);
pub fn acting<T>(action: impl FnOnce() -> T) -> T {
    OWN_UNTIL.store(u64::MAX, Ordering::Relaxed);
    let result = action();
    OWN_UNTIL.store(unsafe { GetTickCount64() } + 300, Ordering::Relaxed);
    result
}
fn own() -> bool {
    unsafe { GetTickCount64() <= OWN_UNTIL.load(Ordering::Relaxed) }
}
type Hook = unsafe extern "system" fn(i32, usize, isize) -> isize;
#[link(name = "user32")]
extern "system" {
    fn SetWindowsHookExW(kind: i32, hook: Hook, module: isize, thread: u32) -> isize;
    fn CallNextHookEx(h: isize, code: i32, wp: usize, lp: isize) -> isize;
    fn UnhookWindowsHookEx(h: isize) -> i32;
    fn GetMessageW(msg: *mut usize, w: Win, min: u32, max: u32) -> i32;
    fn PostThreadMessageW(tid: u32, msg: u32, wp: usize, lp: isize) -> i32;
}
#[link(name = "kernel32")]
extern "system" {
    fn GetModuleHandleW(name: *const u16) -> isize;
}
#[repr(C)]
struct KeyEvent {
    vk: u32,
    scan: u32,
    flags: u32,
    time: u32,
    extra: usize,
}
#[repr(C)]
struct MouseEvent {
    point: Point,
    data: u32,
    flags: u32,
    time: u32,
    extra: usize,
}
unsafe extern "system" fn keyboard_time(code: i32, wp: usize, lp: isize) -> isize {
    if code == 0 {
        let e = &*(lp as *const KeyEvent);
        // Windows and tools inject keys that mean nothing (reserved and unassigned codes); nobody typed those.
        let blank = e.flags & 0x10 != 0 && matches!(e.vk, 0x07 | 0x88..=0x8f | 0x97..=0x9f | 0xb8 | 0xb9 | 0xe8 | 0xff);
        if e.extra != TAG && !blank {
            LAST.store(e.time, Ordering::Relaxed);
        }
    }
    CallNextHookEx(0, code, wp, lp)
}
unsafe extern "system" fn mouse_time(code: i32, wp: usize, lp: isize) -> isize {
    if code == 0 {
        let e = &*(lp as *const MouseEvent);
        if e.extra != TAG && !(e.flags & 0x01 != 0 && own()) {
            LAST.store(e.time, Ordering::Relaxed);
        }
    }
    CallNextHookEx(0, code, wp, lp)
}
pub struct Watch(u32, mpsc::Receiver<()>);
impl Watch {
    pub fn start() -> Result<Self, String> {
        let (tx, rx) = mpsc::sync_channel(0);
        let (done, exit) = mpsc::channel();
        std::thread::Builder::new()
            .name("lair-idle".into())
            .spawn(move || unsafe {
                let mut msg = [0usize; 8];
                PeekMessageW(msg.as_mut_ptr(), 0, 0, 0, 0);
                let module = GetModuleHandleW(std::ptr::null());
                let keys = SetWindowsHookExW(13, keyboard_time, module, 0);
                let mouse = SetWindowsHookExW(14, mouse_time, module, 0);
                let mut info = LastInput { size: 8, time: 0 };
                if GetLastInputInfo(&mut info) != 0 {
                    LAST.store(info.time, Ordering::Relaxed);
                }
                if keys != 0 && mouse != 0 && tx.send(GetCurrentThreadId()).is_ok() {
                    while GetMessageW(msg.as_mut_ptr(), 0, 0, 0) > 0 {}
                }
                UnhookWindowsHookEx(keys);
                UnhookWindowsHookEx(mouse);
                let _ = done.send(());
            })
            .map_err(|e| e.to_string())?;
        rx.recv_timeout(Duration::from_millis(800))
            .map(|t| Self(t, exit))
            .map_err(|_| "Cannot track user idle time".into())
    }
}
impl Drop for Watch {
    fn drop(&mut self) {
        unsafe {
            PostThreadMessageW(self.0, 0x12, 0, 0);
        }
        let _ = self.1.recv_timeout(Duration::from_millis(200));
    }
}
pub fn idle_ms() -> u32 {
    (unsafe { GetTickCount64() } as u32).wrapping_sub(LAST.load(Ordering::Relaxed))
}

pub fn cursor() -> Option<Point> {
    let mut p = Point::default();
    (unsafe { GetCursorPos(&mut p) } != 0).then_some(p)
}
fn keyboard(vk: u16, scan: u16, flags: u32) -> Input {
    Input { kind: 1, event: Event { key: Keyboard { vk, scan, flags, tag: TAG, ..Default::default() } } }
}
fn mouse(x: i32, y: i32, flags: u32, data: i32) -> Input {
    Input { kind: 0, event: Event { mouse: Mouse { x, y, data: data as u32, flags, time: 0, tag: TAG } } }
}
fn movement(p: Point) -> Input {
    let axis = |pos: i32, metric: i32| unsafe {
        (((pos as i64 - GetSystemMetrics(metric) as i64) * 65536 + 32768)
            / GetSystemMetrics(metric + 2).max(1) as i64)
            .clamp(0, 65535) as i32
    };
    mouse(axis(p.x, 76), axis(p.y, 77), 0xc001, 0)
}
fn send(events: &[Input]) -> usize {
    unsafe { SendInput(events.len() as u32, events.as_ptr(), 40) as usize }
}

fn vk(key: &str) -> Option<u16> {
    Some(match key {
        "ctrl" => 17,
        "shift" => 16,
        "alt" => 18,
        "meta" => 91,
        "return" => 13,
        "tab" => 9,
        "space" => 32,
        "delete" => 8,
        "escape" => 27,
        "left" => 37,
        "right" => 39,
        "up" => 38,
        "down" => 40,
        "home" => 36,
        "end" => 35,
        "pageup" => 33,
        "pagedown" => 34,
        "forwarddelete" => 46,
        ";" => 186,
        "=" => 187,
        "," => 188,
        "-" => 189,
        "." => 190,
        "/" => 191,
        "\x60" => 192,
        "[" => 219,
        "\\" => 220,
        "]" => 221,
        "'" => 222,
        s if s.len() == 1 && s.as_bytes()[0].is_ascii_alphanumeric() => {
            s.as_bytes()[0].to_ascii_uppercase() as u16
        }
        s => 111 + s.strip_prefix('f')?.parse::<u16>().ok().filter(|n| (1..=12).contains(n))?,
    })
}
fn button(name: &str) -> Option<usize> {
    match name {
        "left" => Some(0),
        "right" => Some(1),
        "middle" => Some(2),
        _ => None,
    }
}

#[derive(Default)]
pub struct State {
    held: Vec<(u32, Input)>,
    moved: Option<(Point, Point)>,
    raised: Option<(Win, Win)>,
    minimized: Vec<(Win, u32)>,
    closed: bool,
}
pub type Shared = Arc<std::sync::Mutex<State>>;
impl State {
    fn track(&mut self, code: u32, down: bool, up: Input) {
        self.held.retain(|(c, _)| *c != code);
        if down {
            self.held.push((code, up));
        }
    }
    pub fn key(&mut self, name: &str, down: bool) -> bool {
        let Some(code) = vk(name) else { return false };
        let scan = unsafe { MapVirtualKeyW(code as u32, 4) };
        let ext = (scan >> 8 == 0xe0 || matches!(code, 33..=40 | 46 | 91)) as u32;
        let up = keyboard(code, scan as u16 & 255, ext | 2);
        if send(&[if down { keyboard(code, scan as u16 & 255, ext) } else { up }]) != 1 {
            return false;
        }
        self.track(code as u32, down, up);
        true
    }
    pub fn type_text(&mut self, text: &str) -> bool {
        for chunk in text.encode_utf16().collect::<Vec<_>>().chunks(128) {
            let events: Vec<_> = chunk.iter().flat_map(|&c| [keyboard(0, c, 4), keyboard(0, c, 6)]).collect();
            let n = send(&events);
            if n % 2 != 0 && send(&[events[n]]) != 1 {
                self.track(65536, true, events[n]);
            }
            if n != events.len() {
                return false;
            }
        }
        true
    }
    pub fn move_to(&mut self, p: Point) -> bool {
        let Some(now) = cursor() else { return false };
        let from = self.moved.filter(|&(_, last)| last == now).map_or(now, |m| m.0);
        if now != p && send(&[movement(p)]) != 1 {
            return false;
        }
        self.moved = (from != p).then_some((from, p));
        true
    }
    pub fn mouse(&mut self, kind: &str, p: Point, name: &str) -> bool {
        if kind != "release" && !self.move_to(p) {
            return false;
        }
        if kind == "move" {
            return true;
        }
        let Some(i) = button(name) else { return false };
        let flag = [2, 8, 32][i];
        let down = kind == "down";
        let up = mouse(0, 0, flag * 2, 0);
        if send(&[if down { mouse(0, 0, flag, 0) } else { up }]) != 1 {
            return false;
        }
        self.track(256 + i as u32, down, up);
        true
    }
    pub fn wheel(&mut self, p: Point, dx: i32, dy: i32) -> bool {
        self.move_to(p)
            && notches(dx).all(|d| send(&[mouse(0, 0, 0x1000, d)]) == 1)
            && notches(dy).all(|d| send(&[mouse(0, 0, 0x800, -d)]) == 1)
    }
    pub fn restore(&mut self, w: Win) {
        unsafe {
            if IsIconic(w) != 0 && ShowWindowAsync(w, 4) != 0 {
                self.minimized.push((w, pid(w)));
            }
        }
    }
    /// `back` returns the front to the window that had it: that leaves nothing for `close` to restore.
    pub fn activate(&mut self, w: Win, back: bool) -> bool {
        let current = foreground();
        let from = self
            .raised
            .filter(|&(_, last)| last == current || owned_by(current, last))
            .map_or(current, |m| m.0);
        // Owner.lower may be running during abort, before close.
        if back && w != current && !self.release_held() {
            return false;
        }
        self.restore(w);
        if !bring_forward(w) {
            return false;
        }
        self.raised = (!back && from != w).then_some((from, w));
        true
    }
    pub fn run(&mut self, f: impl FnOnce(&mut Self) -> bool) -> bool {
        !self.closed && f(self)
    }
    pub fn forget_raise(&mut self) {
        self.raised = None;
    }
    pub fn release_held(&mut self) -> bool {
        self.held.reverse();
        self.held.retain(|(_, event)| send(&[*event]) != 1);
        self.held.reverse();
        self.held.is_empty()
    }
    pub fn close(&mut self) -> bool {
        self.closed = true;
        self.release_held();
        if let Some((from, last)) = self.raised.take() {
            if (foreground() == last || owned_by(foreground(), last)) && from != 0 {
                bring_forward(from);
            }
        }
        if let Some((from, last)) = self.moved.take() {
            if cursor() == Some(last) {
                send(&[movement(from)]);
            }
        }
        for (w, p) in self.minimized.drain(..) {
            if pid(w) == p && foreground() != w {
                unsafe {
                    ShowWindowAsync(w, 7);
                }
            }
        }
        self.held.is_empty()
    }
}

pub fn bring_forward(w: Win) -> bool {
    if w == 0 || unsafe { IsWindow(w) } == 0 {
        return false;
    }
    unsafe {
        if foreground() == w && IsIconic(w) == 0 {
            return true;
        }
        // Do not attach the input queue of an unresponsive thread.
        for h in [foreground(), w] {
            let mut reply = 0;
            if h != 0 && SendMessageTimeoutW(h, 0, 0, 0, 0x23, 100, &mut reply) == 0 {
                return false;
            }
        }
        let me = GetCurrentThreadId();
        let fore = tid(foreground());
        let owner = tid(w);
        let mut msg = [0usize; 8];
        PeekMessageW(msg.as_mut_ptr(), 0, 0, 0, 0);
        let a = fore != 0 && fore != me && AttachThreadInput(me, fore, 1) != 0;
        let b = owner != fore && owner != me && AttachThreadInput(me, owner, 1) != 0;
        BringWindowToTop(w);
        SetForegroundWindow(w);
        if b {
            AttachThreadInput(me, owner, 0);
        }
        if a {
            AttachThreadInput(me, fore, 0);
        }
    }
    for _ in 0..40 {
        if foreground() == w && unsafe { IsIconic(w) } == 0 {
            return true;
        }
        sleep(Duration::from_millis(5));
    }
    false
}

pub fn focused(root: Win) -> Option<Win> {
    let mut info = GuiThread { size: std::mem::size_of::<GuiThread>() as u32, ..Default::default() };
    unsafe {
        (root != 0
            && GetGUIThreadInfo(tid(root), &mut info) != 0
            && (info.focus == root || IsChild(root, info.focus) != 0))
            .then_some(info.focus)
    }
}
fn ready(w: Win) -> bool {
    let mut reply = 0;
    w != 0
        && unsafe {
            IsWindowEnabled(w) != 0
                && IsIconic(w) == 0
                && IsWindowVisible(w) != 0
                && SendMessageTimeoutW(w, 0, 0, 0, 0x23, 80, &mut reply) != 0
        }
}
fn client(w: Win, mut p: Point) -> Option<Point> {
    (unsafe { ScreenToClient(w, &mut p) } != 0).then_some(p)
}
// A program that is not DPI aware reads the coordinates in a message as its own logical pixels.
fn logical(w: Win, mut p: Point) -> Option<Point> {
    (unsafe { PhysicalToLogicalPointForPerMonitorDPI(w, &mut p) } != 0).then_some(p)
}
/// The client coordinates of a screen point as the window's program counts them.
fn posted(w: Win, p: Point) -> Option<Point> {
    let p = logical(w, p)?;
    unsafe {
        let own = SetThreadDpiAwarenessContext(GetWindowDpiAwarenessContext(w));
        let result = client(w, p);
        SetThreadDpiAwarenessContext(own);
        result
    }
}
fn target(root: Win, p: Point) -> Option<Win> {
    if !ready(root) || !rect(root).contains(p.x, p.y) {
        return None;
    }
    let mut w = root;
    for _ in 0..64 {
        let c = unsafe { ChildWindowFromPointEx(w, client(w, p)?, 5) };
        if c == 0 {
            return None;
        }
        if c == w {
            break;
        }
        w = c;
    }
    if w != root && !ready(w) {
        return None;
    }
    // Composition sites require routed OS input, not legacy mouse messages.
    if matches!(
        class(w).as_str(),
        "Windows.UI.Core.CoreWindow"
            | "Microsoft.UI.Content.DesktopChildSiteBridge"
            | "Windows.UI.Composition.DesktopWindowContentBridge"
    ) {
        return None;
    }
    Some(w)
}
/// The system's lists and trees do not come back from a press until the release is in their queue, and they or their
/// owner ask where the real pointer is to tell what was clicked: a click or a drag on them is real input only.
fn follows_pointer(w: Win) -> bool {
    let class = class(w);
    class.contains("SysListView32") || class.contains("SysTreeView32")
}
fn packed(p: Point) -> isize {
    (p.x as u16 as usize | (p.y as u16 as usize) << 16) as isize
}
// PostMessage alone confirms queueing even when a window is hung. Wait
// for the recipient's window procedure, with a bound on each dispatch.
fn dispatch(w: Win, msg: u32, wp: usize, lp: isize) -> bool {
    let mut result = 0;
    unsafe { SendMessageTimeoutW(w, msg, wp, lp, 0x23, 120, &mut result) != 0 }
}
type Taken = unsafe extern "system" fn(Win, u32, usize, isize);
/// How long one click, key or drag may wait for the program to take what was sent.
pub const TAKE: Duration = Duration::from_secs(3);
thread_local! {
    static SENT: Cell<usize> = const { Cell::new(0) };
    static TAKEN: Cell<usize> = const { Cell::new(0) };
}
unsafe extern "system" fn taken(_: Win, _: u32, id: usize, _: isize) {
    TAKEN.set(TAKEN.get().max(id));
}
/// Sends a press, a release or a key and waits until the program has taken it, which can take a while the first
/// time an editor opens. A message sent with a time limit is thrown away when the program has not started on it
/// by then, so it goes with a callback: it stays queued. A message that opens a menu or a dialog is answered only
/// when that closes, so the new window is the answer.
fn delivered(w: Win, msg: u32, wp: usize, lp: isize, root: Win, prior: &[Win], until: Instant) -> bool {
    let id = SENT.get() + 1;
    SENT.set(id);
    if unsafe { SendMessageCallbackW(w, msg, wp, lp, taken, id) } == 0 {
        return false;
    }
    let mut peek = [0usize; 8];
    for turn in 0u32.. {
        // The callback runs while this thread looks for messages.
        unsafe { PeekMessageW(peek.as_mut_ptr(), 0, 0, 0, 0) };
        if TAKEN.get() >= id || turn % 10 == 9 && opened(root, prior) {
            return true;
        }
        if Instant::now() >= until {
            break;
        }
        sleep(Duration::from_millis(2));
    }
    false
}

/// A release must not be lost, or the program keeps the button or key down. What was sent with a callback is thrown
/// away when this thread ends before the program takes it, which a posted message is not.
fn released(w: Win, msg: u32, wp: usize, lp: isize, root: Win, prior: &[Win], until: Instant) -> bool {
    let pressed = TAKEN.get() >= SENT.get();
    // Only a window that opens from here on is an answer to the release, not one the press or a move opened.
    let now = if pressed { overlays(root) } else { prior.to_vec() };
    let done = delivered(w, msg, wp, lp, root, &now, until);
    // After a press the program has taken, a window that opened is its answer to this release: it has it.
    if TAKEN.get() < SENT.get() && !(pressed && done) {
        unsafe { PostMessageW(w, msg, wp, lp) };
    }
    done
}

/// Over the other windows without the keyboard. Activating instead attaches input queues, and a button that is
/// held down is then let go where the pointer is.
pub fn lift(w: Win) -> bool {
    // Topmost and back: a program in the background cannot get a window over the front one in any other way.
    // 0x13: keep the size and place, and do not activate.
    // A window the user keeps on top stays that way: -20 is the extended style, 0x8 its topmost bit.
    let steps: &[Win] = if unsafe { GetWindowLongW(w, -20) } & 0x8 != 0 { &[-1] } else { &[-1, -2] };
    steps.iter().all(|&after| unsafe { SetWindowPos(w, after, 0, 0, 0, 0, 0x13) } != 0)
}

/// Whether `w` is a dialog in a window of its own. UI Automation also lists it under the window that owns it,
/// already before it is shown: what it holds is not that window's.
pub fn other_dialog(w: Win, root: Win) -> bool {
    w != 0 && w != root && unsafe { GetAncestor(w, 2) } == w && dialog(w) && targetable(w)
}

/// Whether a real press at the point would reach exactly this window.
pub fn on_top(w: Win, p: Point) -> bool {
    (unsafe { GetAncestor(WindowFromPoint(p), 2) }) == w
}

/// Whether real keys would go to this window: it is in front, or a menu of its own is.
pub fn keys_to(w: Win) -> bool {
    let front = foreground();
    front == w || (popup(front) && owned_by(front, w))
}

/// The program and window class on top at the point, to tell what a refused press would have hit.
pub fn cover(p: Point) -> String {
    let top = unsafe { GetAncestor(WindowFromPoint(p), 2) };
    let app = process_path(app_pid(top)).map(|s| stem(&s)).unwrap_or_default();
    format!("{app} {}", class(top))
}
/// Whether the window on top at the point is one of the program of `root`, so a real press there reaches it.
pub fn reaches(root: Win, p: Point) -> bool {
    let top = unsafe { GetAncestor(WindowFromPoint(p), 2) }.to_string();
    windows(app_pid(root)).iter().any(|w| w.id == top)
}
pub fn click(root: Win, p: Point, name: &str, count: u32, mods: &[String]) -> Result<bool, String> {
    let Some(i) = button(name) else { return Ok(false) };
    if count == 0 || count > 32 {
        return Ok(false);
    }
    let mut mask = 0;
    for m in mods {
        mask |= match m.as_str() {
            "ctrl" => 8,
            "shift" => 4,
            _ => return Ok(false),
        };
    }
    let Some(w) = target(root, p).filter(|&w| !follows_pointer(w)) else { return Ok(false) };
    let Some(pos) = posted(w, p) else { return Ok(false) };
    let msg = [0x201, 0x204, 0x207][i];
    let prior = overlays(root);
    let until = Instant::now() + TAKE;
    for n in 0..count {
        if Instant::now() >= until {
            return Err("unconfirmed: Click sequence timed out".into());
        }
        let down = delivered(w, msg + 2 * (n % 2), mask | [1, 2, 16][i], packed(pos), root, &prior, until);
        let up = released(w, msg + 1, mask, packed(pos), root, &prior, until);
        if !down || !up {
            return Err("unconfirmed: Click delivery uncertain".into());
        }
    }
    Ok(true)
}

pub fn drag(root: Win, path: &[Point], ms: u64) -> Result<bool, String> {
    // A long drag is left to the caller, which makes it step by step and can be stopped in between.
    if path.len() < 2 || path.len() > 4096 || ms > 1000 {
        return Ok(false);
    }
    let Some(w) = target(root, path[0]).filter(|&w| !follows_pointer(w)) else { return Ok(false) };
    let Some(points) = path.iter().map(|&p| posted(w, p)).collect::<Option<Vec<_>>>() else {
        return Ok(false);
    };
    let steps = |pair: &[Point]| {
        let x = pair[1].x as f64 - pair[0].x as f64;
        let y = pair[1].y as f64 - pair[0].y as f64;
        (x.hypot(y) / 12.0).ceil().clamp(1.0, 4096.0) as i64
    };
    let total: i64 = points.windows(2).map(steps).sum();
    if total > 4096 {
        return Ok(false);
    }
    let mut pos = points[0];
    let prior = overlays(root);
    let until = Instant::now() + TAKE + Duration::from_millis(ms);
    // The moves get their own time after the press, so the press must not use up the time of the whole call.
    if !delivered(w, 0x201, 1, packed(pos), root, &prior, Instant::now() + TAKE) {
        released(w, 0x202, 0, packed(pos), root, &prior, until);
        return Err("unconfirmed: Drag delivery uncertain".into());
    }
    let start = Instant::now();
    let deadline = start + Duration::from_millis(ms + 400);
    let mut index = 0;
    let mut ok = true;
    'segments: for pair in points.windows(2) {
        let n = steps(pair);
        for j in 1..=n {
            let lerp = |a: i32, b: i32| (a as i64 + (b as i64 - a as i64) * j / n) as i32;
            pos = Point { x: lerp(pair[0].x, pair[1].x), y: lerp(pair[0].y, pair[1].y) };
            index += 1;
            let due = start + Duration::from_millis(ms * index / total as u64);
            sleep(due.saturating_duration_since(Instant::now()));
            if Instant::now() >= deadline || !dispatch(w, 0x200, 1, packed(pos)) {
                ok = false;
                break 'segments;
            }
        }
    }
    if !released(w, 0x202, 0, packed(pos), root, &prior, until) || !ok {
        return Err("unconfirmed: Incomplete drag".into());
    }
    Ok(true)
}

pub fn post_key(root: Win, key: &str, mods: &[String]) -> Result<bool, String> {
    // Posted key messages cannot change GetKeyState for shortcuts.
    if !mods.is_empty() || !ready(root) {
        return Ok(false);
    }
    let Some(w) = focused(root) else { return Ok(false) };
    let Some(v) = vk(key) else { return Ok(false) };
    // Printable keys and dialog navigation require TranslateMessage or
    // IsDialogMessage in the receiving message loop.
    if !matches!(v,33..=40|46|112..=123) || !ready(w) {
        return Ok(false);
    }
    let scan = unsafe { MapVirtualKeyW(v as u32, 4) };
    let lp = (1 | ((scan & 255) << 16) | (((scan >> 8 == 0xe0) as u32) << 24)) as isize;
    let prior = overlays(root);
    let until = Instant::now() + TAKE;
    let down = delivered(w, 0x100, v as usize, lp, root, &prior, until);
    let up = released(w, 0x101, v as usize, lp | 0xc0000000, root, &prior, until);
    if !down || !up {
        return Err("unconfirmed: Key delivery uncertain".into());
    }
    Ok(true)
}

// Programs scroll by pixels. The wheel speaks in notches of 120, and one notch moves about 100 pixels
// with the default of three lines, so the distance goes out as at most one notch per message.
fn notches(pixels: i32) -> impl Iterator<Item = i32> {
    let total = pixels.clamp(-10000, 10000) * 6 / 5;
    let (whole, rest) = (total.abs() / 120, total.abs() % 120);
    let sign = total.signum();
    (0..whole).map(move |_| sign * 120).chain((rest > 0).then_some(sign * rest))
}

pub fn scroll(root: Win, p: Point, dx: i32, dy: i32) -> Result<bool, String> {
    let Some(w) = target(root, p) else { return Ok(false) };
    // The wheel messages carry screen coordinates, not client ones.
    let Some(at) = logical(w, p) else { return Ok(false) };
    let mut sent = false;
    let start = Instant::now();
    for (msg, sign, d) in [(0x20e, 1, dx), (0x20a, -1, dy)] {
        for part in notches(d) {
            if start.elapsed() > Duration::from_millis(350) || !dispatch(w, msg, ((sign * part) as u16 as usize) << 16, packed(at)) {
                return Err("Scroll delivery uncertain".into());
            }
            sent = true;
        }
    }
    Ok(sent)
}
