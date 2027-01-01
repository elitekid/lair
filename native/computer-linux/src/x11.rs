use super::{Frame, Front, Point, Rect, WindowInfo, deadline, now};
use napi::{Error, Result};
use rustix::event::{PollFd, PollFlags, poll};
use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet},
    env, fs, io,
    path::Path,
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use x11rb::{
    connection::Connection,
    properties::WmHints,
    protocol::{
        composite::{ConnectionExt as _, Redirect},
        res::{ClientIdMask, ClientIdSpec, ConnectionExt as _, QueryClientIdsReply},
        shape::{ConnectionExt as _, SK, SO},
        sync::ConnectionExt as _,
        xinput::{ConnectionExt as _, DeviceType},
        xproto::*,
        xtest::ConnectionExt as _,
    },
    rust_connection::{DefaultStream, PollMode, RustConnection, Stream},
    utils::RawFdContainer,
    wrapper::ConnectionExt as _,
};
use x11rb_protocol::{parse_display::parse_display, xauth::get_auth};

#[path = "clipboard.rs"]
mod clipboard;

fn err(e: impl std::fmt::Display) -> Error {
    Error::from_reason(format!("X11: {e}"))
}

/// Input that may have arrived. The runner knows this by the first words, so no prefix goes before them.
pub(crate) fn unconfirmed(e: Error) -> Error {
    if e.reason.starts_with("unconfirmed: ") {
        e
    } else {
        Error::from_reason(format!("unconfirmed: {}", e.reason))
    }
}

// DefaultStream reads and writes nonblocking, but its default poll waits forever.
// Share a single absolute deadline across every reply in one bridge operation.
struct Timed(DefaultStream, Cell<Instant>);
impl Stream for Timed {
    fn poll(&self, mode: PollMode) -> io::Result<()> {
        let mut flags = PollFlags::empty();
        if mode.readable() {
            flags |= PollFlags::IN
        }
        if mode.writable() {
            flags |= PollFlags::OUT
        }
        loop {
            let remaining = self.1.get().saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(io::ErrorKind::TimedOut.into());
            }
            match poll(
                &mut [PollFd::new(&self.0, flags)],
                Some(&remaining.try_into().unwrap()),
            ) {
                Ok(0) => return Err(io::ErrorKind::TimedOut.into()),
                Ok(_) => return Ok(()),
                Err(rustix::io::Errno::INTR) => continue,
                Err(e) => return Err(e.into()),
            }
        }
    }
    fn read(&self, b: &mut [u8], fds: &mut Vec<RawFdContainer>) -> io::Result<usize> {
        self.0.read(b, fds)
    }
    fn write(&self, b: &[u8], fds: &mut Vec<RawFdContainer>) -> io::Result<usize> {
        self.0.write(b, fds)
    }
}

x11rb::atom_manager! {
    Atoms: AtomsCookie {
        _NET_ACTIVE_WINDOW, _NET_CLIENT_LIST_STACKING, _NET_WM_NAME, _NET_WM_PID,
        _NET_REQUEST_FRAME_EXTENTS, _NET_FRAME_EXTENTS, _NET_RESTACK_WINDOW,
        _NET_WM_STATE, _NET_WM_STATE_HIDDEN, _NET_WM_USER_TIME, _NET_WM_WINDOW_TYPE,
        _NET_WM_WINDOW_TYPE_DIALOG, _NET_WM_WINDOW_TYPE_MENU, _NET_WM_WINDOW_TYPE_POPUP_MENU,
        _NET_WM_WINDOW_TYPE_DROPDOWN_MENU, _NET_WM_WINDOW_TYPE_COMBO, _NET_WM_WINDOW_TYPE_TOOLTIP,
        WM_CLIENT_LEADER, WM_TRANSIENT_FOR, WM_CLASS, WM_NAME, _GTK_FRAME_EXTENTS, XIM_SERVERS,
    }
}

pub struct X {
    c: RustConnection<Timed>,
    root: Window,
    a: Atoms,
    keys: RefCell<HashMap<String, u8>>,
    clipboard: clipboard::Clipboard,
    buttons: RefCell<HashSet<u8>>,
    mapping: RefCell<Vec<(u8, Vec<u32>)>>,
    typed: RefCell<HashMap<u32, u8>>,
    /// The layout changed and the window manager has not been heard from since.
    stale: Cell<bool>,
    shapes: RefCell<Vec<(Window, Option<Vec<Rectangle>>)>>,
    redirects: RefCell<HashSet<Window>>,
}

impl X {
    pub fn connect() -> Result<Self> {
        // Include name resolution and socket connect in the startup timeout.
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let _ = tx.send(Self::start());
        });
        rx.recv_timeout(Duration::from_secs(3))
            .map_err(|_| err("display connection timed out"))?
    }
    fn connection(end: Instant) -> Result<(RustConnection<Timed>, Window)> {
        let display = parse_display(None).map_err(err)?;
        let (stream, (family, address)) = display
            .connect_instruction()
            .find_map(|addr| DefaultStream::connect(&addr).ok())
            .ok_or_else(|| err("cannot connect to DISPLAY"))?;
        // As libX11 does: a missing or unreadable Xauthority file means connecting without authorization.
        let (name, data) = get_auth(family, &address, display.display)
            .ok()
            .flatten()
            .unwrap_or_default();
        let screen = usize::from(display.screen);
        let c = RustConnection::connect_to_stream_with_auth_info(
            Timed(stream, Cell::new(end)),
            screen,
            name,
            data,
        )
        .map_err(err)?;
        let root = c.setup().roots[screen].root;
        Ok((c, root))
    }
    fn start() -> Result<Self> {
        let (c, root) = Self::connection(deadline(2000.))?;
        if let Ok(query) = c.res_query_version(1, 2) {
            let _ = query.reply();
        }
        let a = Atoms::new(&c).map_err(err)?.reply().map_err(err)?;
        c.xtest_get_version(2, 2)
            .map_err(err)?
            .reply()
            .map_err(err)?;
        c.composite_query_version(0, 4)
            .map_err(err)?
            .reply()
            .map_err(err)?;
        c.xinput_xi_query_version(2, 0)
            .map_err(err)?
            .reply()
            .map_err(err)?;
        c.sync_initialize(3, 1).map_err(err)?.reply().map_err(err)?;
        Ok(Self {
            c,
            root,
            a,
            keys: Default::default(),
            clipboard: Default::default(),
            buttons: Default::default(),
            mapping: Default::default(),
            typed: Default::default(),
            stale: Default::default(),
            shapes: Default::default(),
            redirects: Default::default(),
        })
    }
    pub fn until(&self, end: Instant) {
        self.c.stream().1.set(end)
    }
    /// True a little before the deadline: a request cut off while its answer is read leaves the connection
    /// out of step, so no new one is begun that close to it.
    fn expired(&self) -> bool {
        Instant::now() + Duration::from_millis(80) >= self.c.stream().1.get()
    }
    fn prop(&self, w: Window, a: Atom) -> Option<GetPropertyReply> {
        if self.expired() {
            return None;
        }
        self.c
            .get_property(false, w, a, AtomEnum::ANY, 0, 16384)
            .ok()?
            .reply()
            .ok()
    }
    fn number(&self, w: Window, a: Atom) -> Option<u32> {
        self.prop(w, a)?.value32()?.next().filter(|&v| v != 0)
    }
    fn list(&self, w: Window, a: Atom) -> Vec<u32> {
        self.prop(w, a)
            .and_then(|p| Some(p.value32()?.collect()))
            .unwrap_or_default()
    }
    fn string(&self, w: Window, a: Atom) -> String {
        self.prop(w, a)
            .map(|p| {
                String::from_utf8_lossy(&p.value)
                    .trim_end_matches('\0')
                    .into()
            })
            .unwrap_or_default()
    }
    /// The server's own record comes first: a sandboxed program writes the pid it has inside its sandbox to
    /// _NET_WM_PID, so two programs can claim the same one.
    fn pid(&self, w: Window) -> Option<u32> {
        // 0 would ask about every client.
        if w == 0 || self.expired() {
            return None;
        }
        Self::client_pid(&self.c, w).or_else(|| self.declared_pid(w))
    }
    fn declared_pid(&self, w: Window) -> Option<u32> {
        let a = &self.a;
        self.number(w, a._NET_WM_PID).or_else(|| {
            let owner = self
                .number(w, a.WM_TRANSIENT_FOR)
                .or_else(|| self.number(w, a.WM_CLIENT_LEADER))?;
            self.number(owner, a._NET_WM_PID)
        })
    }
    fn pid_spec(w: Window) -> ClientIdSpec {
        ClientIdSpec {
            client: w,
            mask: ClientIdMask::LOCAL_CLIENT_PID,
        }
    }
    fn local_pid(reply: QueryClientIdsReply) -> Option<u32> {
        reply.ids.first()?.value.first().copied().filter(|&p| p != 0)
    }
    fn client_pid(c: &RustConnection<Timed>, w: Window) -> Option<u32> {
        Self::local_pid(c.res_query_client_ids(&[Self::pid_spec(w)]).ok()?.reply().ok()?)
    }
    /// The window without the shadow that a toolkit draws inside it.
    pub fn visible(&self, w: &WindowInfo) -> Rect {
        let edges = w
            .id
            .parse()
            .map(|id| self.list(id, self.a._GTK_FRAME_EXTENTS))
            .unwrap_or_default();
        let [left, right, top, bottom] = edges[..] else {
            return w.rect;
        };
        Rect {
            x: w.rect.x + left as i32,
            y: w.rect.y + top as i32,
            w: w.rect.w - (left + right) as i32,
            h: w.rect.h - (top + bottom) as i32,
        }
    }
    fn rect(&self, w: Window) -> Option<Rect> {
        let g = self.c.get_geometry(w).ok()?;
        let p = self.c.translate_coordinates(w, self.root, 0, 0).ok()?;
        let g = g.reply().ok()?;
        let p = p.reply().ok()?;
        Some(Rect {
            x: p.dst_x.into(),
            y: p.dst_y.into(),
            w: g.width.into(),
            h: g.height.into(),
        })
    }
    fn passive(&self, w: Window) -> bool {
        WmHints::get(&self.c, w)
            .ok()
            .and_then(|c| c.reply().ok().flatten())
            .and_then(|h| h.input)
            == Some(false)
    }
    fn menu(&self, types: &[Atom]) -> bool {
        let a = &self.a;
        [
            a._NET_WM_WINDOW_TYPE_MENU,
            a._NET_WM_WINDOW_TYPE_POPUP_MENU,
            a._NET_WM_WINDOW_TYPE_DROPDOWN_MENU,
            a._NET_WM_WINDOW_TYPE_COMBO,
            a._NET_WM_WINDOW_TYPE_TOOLTIP,
        ]
        .iter()
        .any(|t| types.contains(t))
    }
    fn describe(&self, w: Window, pid: u32) -> Option<WindowInfo> {
        let a = &self.a;
        let attr = self.c.get_window_attributes(w).ok()?.reply().ok()?;
        if attr.class != WindowClass::INPUT_OUTPUT {
            return None;
        }
        let rect = self.rect(w)?;
        if rect.w < 2 || rect.h < 2 {
            return None;
        }
        let types = self.list(w, a._NET_WM_WINDOW_TYPE);
        let transient = self.number(w, a.WM_TRANSIENT_FOR).is_some();
        let popup = attr.override_redirect || self.menu(&types) || (transient && self.passive(w));
        let minimized = self
            .list(w, a._NET_WM_STATE)
            .contains(&a._NET_WM_STATE_HIDDEN);
        if attr.map_state != MapState::VIEWABLE && (popup || !minimized) {
            return None;
        }
        let dialog = !popup && (transient || types.contains(&a._NET_WM_WINDOW_TYPE_DIALOG));
        let mut title = self.string(w, a._NET_WM_NAME);
        if title.is_empty() {
            title = self.string(w, a.WM_NAME)
        }
        let app = exe(pid).unwrap_or_else(|| {
            self.string(w, a.WM_CLASS)
                .rsplit('\0')
                .next()
                .unwrap_or("")
                .into()
        });
        Some(WindowInfo {
            id: w.to_string(),
            pid,
            app,
            title,
            rect,
            dialog,
            popup,
            minimized,
        })
    }
    pub fn info(&self, id: &str) -> Option<WindowInfo> {
        let w = id.parse().ok()?;
        self.describe(w, self.pid(w)?)
    }
    fn clients(&self) -> Vec<Window> {
        let mut clients = self.list(self.root, self.a._NET_CLIENT_LIST_STACKING);
        clients.reverse();
        clients
    }
    pub fn pids(&self) -> Vec<u32> {
        let mut pids = vec![];
        for w in self.clients() {
            if let Some(pid) = self.pid(w) {
                if !pids.contains(&pid) {
                    pids.push(pid);
                }
            }
        }
        pids
    }
    pub fn windows(&self, pid: u32) -> Vec<WindowInfo> {
        if pid == 0 {
            return vec![];
        }
        let clients = self.clients();
        // Override-redirect menus are missing from the EWMH stacking list.
        let extras = self
            .c
            .query_tree(self.root)
            .ok()
            .and_then(|q| q.reply().ok())
            .map(|r| r.children)
            .unwrap_or_default();
        let requests: Vec<_> = extras
            .into_iter()
            .rev()
            .filter(|w| !clients.contains(w))
            .map(|w| (w, true))
            .chain(clients.iter().copied().map(|w| (w, false)))
            .filter_map(|(w, extra)| {
                let p = self.c.res_query_client_ids(&[Self::pid_spec(w)]).ok();
                let attr = if extra {
                    Some(self.c.get_window_attributes(w).ok()?)
                } else {
                    None
                };
                Some((w, p, attr))
            })
            .collect();
        requests
            .into_iter()
            .filter_map(|(w, p, attr)| {
                if self.expired() {
                    return None;
                }
                if let Some(c) = attr {
                    let a = c.reply().ok()?;
                    if !a.override_redirect || a.map_state != MapState::VIEWABLE {
                        return None;
                    }
                }
                let owner = p
                    .and_then(|c| c.reply().ok())
                    .and_then(Self::local_pid)
                    .or_else(|| self.declared_pid(w))?;
                if owner != pid {
                    return None;
                }
                self.describe(w, pid)
            })
            .collect()
    }
    fn active(&self) -> Option<Window> {
        self.number(self.root, self.a._NET_ACTIVE_WINDOW)
    }
    pub fn front(&self) -> Front {
        let id = self.active();
        Front {
            window: id.map(|w| w.to_string()).unwrap_or_default(),
            pid: id.and_then(|w| self.pid(w)).unwrap_or(0),
        }
    }
    pub fn activate(&self, id: &str) -> bool {
        let Ok(w) = id.parse::<Window>() else {
            return false;
        };
        if w == 0 {
            return false;
        }
        // The active window can still lie under one that takes no focus; the request raises it too.
        let top = || self.clients().first().and_then(|&t| self.pid(t));
        let raised = || self.active() == Some(w) && top() == self.pid(w);
        if raised() {
            return true;
        }
        let e = ClientMessageEvent::new(32, w, self.a._NET_ACTIVE_WINDOW, [2, 0, 0, 0, 0]);
        let mask = EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY;
        if self.c.send_event(false, self.root, mask, e).is_err() || self.c.flush().is_err() {
            return false;
        }
        // Some window managers leave the stacking of the focused window as it is on activation.
        let e = ClientMessageEvent::new(32, w, self.a._NET_RESTACK_WINDOW, [2, 0, 0, 0, 0]);
        let _ = self.c.send_event(false, self.root, mask, e);
        let _ = self.c.flush();
        let end = Instant::now() + Duration::from_millis(250);
        while !self.expired() && Instant::now() < end {
            if raised() {
                return true;
            }
            thread::sleep(Duration::from_millis(5));
        }
        self.active() == Some(w)
    }
    pub fn restore(&self, id: &str) {
        let Ok(w) = id.parse::<Window>() else { return };
        if !self
            .list(w, self.a._NET_WM_STATE)
            .contains(&self.a._NET_WM_STATE_HIDDEN)
        {
            return;
        }
        let user = self.active();
        let a = self.a._NET_WM_USER_TIME;
        let Some(previous) = self.prop(w, a) else {
            return;
        };
        let old = previous.value32().and_then(|mut v| v.next());
        let _ = self
            .c
            .change_property32(PropMode::REPLACE, w, a, AtomEnum::CARDINAL, &[0]);
        let _ = self.c.map_window(w);
        let end = deadline(220.);
        while !self.expired()
            && Instant::now() < end
            && self
                .list(w, self.a._NET_WM_STATE)
                .contains(&self.a._NET_WM_STATE_HIDDEN)
        {
            thread::sleep(Duration::from_millis(6))
        }
        if self.expired()
            || self
                .prop(w, a)
                .and_then(|p| p.value32()?.next())
                .is_none_or(|t| t == 0)
        {
            if let Some(t) = old {
                let _ = self
                    .c
                    .change_property32(PropMode::REPLACE, w, a, AtomEnum::CARDINAL, &[t]);
            } else {
                let _ = self.c.delete_property(w, a);
            }
        }
        let _ = self.c.flush();
        if let Some(prev) = user.filter(|&p| p != w && self.active() == Some(w)) {
            self.activate(&prev.to_string());
        }
    }
    pub fn idle(&self) -> Result<f64> {
        // Xorg maintains per-device idle counters. Master devices also receive XTEST.
        let devices = self.c.xinput_xi_query_device(0u16).map_err(err)?;
        let counters = self.c.sync_list_system_counters().map_err(err)?;
        let names: HashSet<_> = devices
            .reply()
            .map_err(err)?
            .infos
            .into_iter()
            .filter(|d| {
                d.enabled
                    && matches!(
                        d.type_,
                        DeviceType::SLAVE_KEYBOARD | DeviceType::SLAVE_POINTER
                    )
                    && !String::from_utf8_lossy(&d.name).contains("XTEST")
            })
            .map(|d| format!("DEVICEIDLETIME {}", d.deviceid).into_bytes())
            .collect();
        // With no keyboard or mouse of its own (a headless server) there is nobody to wait for.
        if names.is_empty() {
            return Ok(u32::MAX.into());
        }
        let queries: Vec<_> = counters
            .reply()
            .map_err(err)?
            .counters
            .into_iter()
            .filter(|c| names.contains(&c.name))
            .filter_map(|c| self.c.sync_query_counter(c.counter).ok())
            .collect();
        // In the absence of device counters, never assume the user is idle.
        Ok(queries
            .into_iter()
            .filter_map(|q| q.reply().ok())
            .map(|r| {
                let v = r.counter_value;
                (i64::from(v.hi) << 32) | i64::from(v.lo)
            })
            .min()
            .unwrap_or(0)
            .max(0) as f64)
    }

    pub fn pointer(&self) -> Result<Point> {
        let p = self
            .c
            .query_pointer(self.root)
            .map_err(err)?
            .reply()
            .map_err(err)?;
        Ok(Point {
            x: p.root_x.into(),
            y: p.root_y.into(),
        })
    }
    fn fake(&self, kind: u8, code: u8, x: i16, y: i16) -> Result<()> {
        if self.expired() {
            let e = err("input timed out");
            // A release that is not sent leaves a press out, which letting go later completes.
            return Err(match kind {
                BUTTON_RELEASE_EVENT | KEY_RELEASE_EVENT => unconfirmed(e),
                _ => e,
            });
        }
        self.c
            .xtest_fake_input(kind, code, 0, self.root, x, y, 0)
            .map_err(err)?
            .check()
            // A key or button that was sent and not answered for may be down or done.
            .map_err(|e| match kind {
                MOTION_NOTIFY_EVENT => err(e),
                _ => unconfirmed(err(e)),
            })
    }
    pub fn motion(&self, p: Point) -> Result<()> {
        self.fake(
            MOTION_NOTIFY_EVENT,
            0,
            p.x.round() as i16,
            p.y.round() as i16,
        )
    }
    fn frame_window(&self, mut w: Window) -> Option<Window> {
        for _ in 0..12 {
            let parent = self.c.query_tree(w).ok()?.reply().ok()?.parent;
            if parent == self.root {
                return Some(w);
            }
            w = parent;
        }
        None
    }
    /// Whether a press at the point would reach the program of `id`. The pointer is moved there to ask the
    /// server: only it honours input shapes, and compositors lay windows that take no input over the screen.
    pub fn reaches(&self, id: &str, p: Point) -> bool {
        let Some(pid) = id.parse().ok().and_then(|w| self.pid(w)) else {
            return false;
        };
        if self.motion(p).is_err() {
            return false;
        }
        let top = self
            .c
            .query_pointer(self.root)
            .ok()
            .and_then(|c| c.reply().ok())
            .map(|r| r.child);
        self.windows(pid)
            .into_iter()
            .filter_map(|w| w.id.parse().ok())
            .any(|w| self.frame_window(w) == top)
    }
    /// Refuses input that was meant for another window than the one that would get it. The runner tells this
    /// refusal by its first words.
    fn meant(hit: Window, to: Option<Window>) -> Result<()> {
        if to.is_some_and(|to| to != hit) {
            return Err(err("another window would receive it, so nothing was sent"));
        }
        Ok(())
    }
    fn prepare_press(&self, to: Option<Window>) -> Result<()> {
        let active = self.active().ok_or_else(|| err("no active window"))?;
        let pointer = self
            .c
            .query_pointer(self.root)
            .map_err(err)?
            .reply()
            .map_err(err)?;
        let top = pointer.child;
        if self.frame_window(active) == Some(top) {
            return Self::meant(active, to);
        }
        let pid = self
            .pid(active)
            .ok_or_else(|| err("unknown window owner"))?;
        let w = self
            .windows(pid)
            .into_iter()
            .filter_map(|w| w.id.parse().ok())
            .find(|&w| self.frame_window(w) == Some(top))
            .ok_or_else(|| err("point is covered by another application"))?;
        // A non-focusable, managed transient can stay above its activated parent.
        // Exclude one pixel for the press. The receiving client then holds the implicit grab.
        if self.number(w, self.a.WM_TRANSIENT_FOR) != Some(active)
            || !self.passive(w)
            || self.menu(&self.list(w, self.a._NET_WM_WINDOW_TYPE))
            || self
                .c
                .get_window_attributes(w)
                .map_err(err)?
                .reply()
                .map_err(err)?
                .override_redirect
        {
            return Self::meant(w, to);
        }
        Self::meant(active, to)?;
        let r = self
            .c
            .shape_get_rectangles(top, SK::INPUT)
            .map_err(err)?
            .reply()
            .map_err(err)?
            .rectangles;
        let g = self
            .c
            .get_geometry(top)
            .map_err(err)?
            .reply()
            .map_err(err)?;
        let default = r.len() == 1
            && r[0].x == 0
            && r[0].y == 0
            && r[0].width == g.width
            && r[0].height == g.height;
        let at = self
            .c
            .translate_coordinates(self.root, top, pointer.root_x, pointer.root_y)
            .map_err(err)?
            .reply()
            .map_err(err)?;
        let point = Rectangle {
            x: at.dst_x,
            y: at.dst_y,
            width: 1,
            height: 1,
        };
        self.shapes
            .borrow_mut()
            .push((top, (!default).then_some(r)));
        self.c
            .shape_rectangles(
                SO::SUBTRACT,
                SK::INPUT,
                ClipOrdering::UNSORTED,
                top,
                0,
                0,
                &[point],
            )
            .map_err(err)?
            .check()
            .map_err(err)?;
        let child = self
            .c
            .query_pointer(self.root)
            .map_err(err)?
            .reply()
            .map_err(err)?
            .child;
        if self.frame_window(active) != Some(child) || self.active() != Some(active) {
            return Err(err("target is still covered"));
        }
        Ok(())
    }
    fn put_shapes_back(&self) {
        for (w, shape) in self.shapes.take() {
            if let Some(rects) = shape {
                let _ = self.c.shape_rectangles(
                    SO::SET,
                    SK::INPUT,
                    ClipOrdering::UNSORTED,
                    w,
                    0,
                    0,
                    &rects,
                );
            } else {
                let _ = self.c.shape_mask(SO::SET, SK::INPUT, w, 0, 0, 0u32);
            }
        }
        let _ = self.c.flush();
    }
    fn button(&self, b: u8, down: bool) -> Result<()> {
        if down {
            self.buttons.borrow_mut().insert(b);
        }
        self.fake(
            if down {
                BUTTON_PRESS_EVENT
            } else {
                BUTTON_RELEASE_EVENT
            },
            b,
            0,
            0,
        )?;
        if !down {
            self.buttons.borrow_mut().remove(&b);
        }
        Ok(())
    }
    pub fn mouse(&self, kind: &str, p: Point, button: &str, to: Option<Window>) -> Result<()> {
        let b = match button {
            "left" => 1,
            "middle" => 2,
            "right" => 3,
            _ => return Err(err("unknown button")),
        };
        if kind == "down" {
            self.wm_caught_up();
        }
        let r = (|| {
            if kind != "release" {
                self.motion(p)?;
            }
            match kind {
                "move" => Ok(()),
                "down" => {
                    self.prepare_press(to)?;
                    self.button(b, true)
                }
                "up" | "release" => self.button(b, false),
                _ => Err(err("unknown mouse event")),
            }
        })();
        if kind == "down" || r.is_err() {
            self.put_shapes_back()
        }
        // The same for a move before the release.
        r.map_err(|e| {
            if kind != "down" && self.buttons.borrow().contains(&b) {
                unconfirmed(e)
            } else {
                e
            }
        })
    }
    pub fn wheel(&self, p: Point, dx: f64, dy: f64, to: Option<Window>) -> Result<()> {
        self.wm_caught_up();
        self.motion(p)?;
        let result = (|| {
            self.prepare_press(to)?;
            for (delta, neg, pos) in [(dy, 4, 5), (dx, 6, 7)] {
                let b = if delta < 0. { neg } else { pos };
                for _ in 0..(delta.abs() / 100.).ceil() as usize {
                    self.button(b, true)?;
                    self.button(b, false)?;
                }
            }
            Ok(())
        })();
        self.put_shapes_back();
        result
    }
    fn keyboard(&self) -> Result<Vec<(u8, Vec<u32>)>> {
        let s = self.c.setup();
        let keys = self
            .c
            .get_keyboard_mapping(s.min_keycode, s.max_keycode - s.min_keycode + 1)
            .map_err(err)?
            .reply()
            .map_err(err)?;
        Ok((s.min_keycode..=s.max_keycode)
            .zip(
                keys.keysyms
                    .chunks(keys.keysyms_per_keycode as usize)
                    .map(|row| row.to_vec()),
            )
            .collect())
    }
    fn keys_to(&self, to: Option<Window>) -> Result<()> {
        match to {
            Some(_) => Self::meant(self.active().unwrap_or(0), to),
            None => Ok(()),
        }
    }
    pub fn key(&self, key: &str, down: bool, to: Option<Window>) -> Result<()> {
        if !down {
            let code = self.keys.borrow().get(key).copied();
            if let Some(c) = code {
                self.fake(KEY_RELEASE_EVENT, c, 0, 0)?;
                self.keys.borrow_mut().remove(key);
            }
            return Ok(());
        }
        self.keys_to(to)?;
        let (sym, physical) = keysym(key).ok_or_else(|| err("unknown key"))?;
        let rows = self.keyboard()?;
        let code = rows
            .iter()
            .find(|(_, r)| r[0] == sym)
            .map(|r| r.0)
            .or_else(|| rows.iter().find(|(_, r)| r.contains(&sym)).map(|r| r.0))
            .or(physical)
            .ok_or_else(|| err(format!("no key for {key}")))?;
        self.keys.borrow_mut().insert(key.into(), code);
        self.fake(KEY_PRESS_EVENT, code, 0, 0)
    }
    fn remap(&self, code: u8, row: &[u32]) -> Result<()> {
        self.stale.set(true);
        self.c
            .change_keyboard_mapping(1, code, row.len() as u8, row)
            .map_err(err)?
            .check()
            .map_err(err)
    }
    /// The window manager reads a changed layout again and holds back button presses while it does, long
    /// enough for them to arrive after the pointer has moved on. An answer from it shows that it is done.
    fn wm_caught_up(&self) {
        if !self.stale.replace(false) {
            return;
        }
        let end = deadline(2500.);
        self.until(deadline(3000.));
        let Ok(w) = self.c.generate_id() else {
            return;
        };
        let _ = self.c.create_window(
            0,
            w,
            self.root,
            -10,
            -10,
            1,
            1,
            0,
            WindowClass::INPUT_ONLY,
            0,
            &CreateWindowAux::new(),
        );
        let e = ClientMessageEvent::new(32, w, self.a._NET_REQUEST_FRAME_EXTENTS, [0u32; 5]);
        let mask = EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY;
        if self.c.send_event(false, self.root, mask, e).is_ok() && self.c.flush().is_ok() {
            while Instant::now() < end && self.prop(w, self.a._NET_FRAME_EXTENTS).is_none_or(|p| p.value_len == 0) {
                thread::sleep(Duration::from_millis(5));
            }
        }
        let _ = self.c.destroy_window(w);
        let _ = self.c.flush();
        self.until(deadline(500.));
    }
    fn put_keys_back(&self) -> Result<()> {
        self.typed.borrow_mut().clear();
        loop {
            let Some((code, row)) = self.mapping.borrow_mut().pop() else {
                break;
            };
            if let Err(e) = self.remap(code, &row) {
                self.mapping.borrow_mut().push((code, row));
                return Err(e);
            }
        }
        Ok(())
    }
    fn shift_insert(&self, shift: u8, insert: u8) -> Result<()> {
        if self.expired() {
            return Err(err("input timed out"));
        }
        // Queue both releases before waiting for any XTest reply.
        let events = [
            (KEY_PRESS_EVENT, "shift", shift),
            (KEY_PRESS_EVENT, "insert", insert),
            (KEY_RELEASE_EVENT, "insert", insert),
            (KEY_RELEASE_EVENT, "shift", shift),
        ];
        let pending = events.map(|(kind, name, code)| {
            if kind == KEY_PRESS_EVENT {
                self.keys.borrow_mut().insert(name.into(), code);
            }
            let request = self.c.xtest_fake_input(kind, code, 0, self.root, 0, 0, 0);
            (kind, name, request)
        });
        let mut result = Ok(());
        for (kind, name, request) in pending {
            let status = request.map_err(err).and_then(|c| c.check().map_err(err));
            if kind == KEY_RELEASE_EVENT {
                if status.is_ok() {
                    self.keys.borrow_mut().remove(name);
                } else {
                    let _ = self.key(name, false, None);
                }
            }
            result = result.and(status);
        }
        result
    }

    /// Whether an input method server is running. It may turn the keys of the layout into text of its own.
    fn input_method(&self) -> bool {
        self.list(self.root, self.a.XIM_SERVERS).into_iter().any(|server| {
            self.c
                .get_selection_owner(server)
                .ok()
                .and_then(|c| c.reply().ok())
                .is_some_and(|r| r.owner != 0)
        })
    }

    /// Layout keys are typed as they are when no input method can change them. Other text is pasted, and
    /// goes through spare keycodes when it cannot be.
    pub fn type_text(&self, text: &str, to: Option<Window>) -> Result<()> {
        if text.is_empty() {
            return Ok(());
        }
        self.keys_to(to)?;
        let rows = self.keyboard()?;
        let pointer = self.c.query_pointer(self.root).map_err(err)?.reply().map_err(err)?;
        let state = u16::from(pointer.mask);
        let (caps, group) = (state & 2 != 0, (state >> 13) & 3);
        let shift = rows.iter().find(|(_, r)| r.first() == Some(&0xffe1)).map(|r| r.0);
        // The key of the active layout that gives a character, and whether it needs shift.
        // Text that needs spare keys uses them for every character: input methods pass layout keys and typed
        // characters on by different ways, which mixes up their order.
        // With Korean on, layout keys for "hello" come out as Hangul and nothing shows it; a paste goes around
        // the input method.
        let mut plain = group == 0 && !self.input_method();
        let own = |ch: char| -> Option<(u8, bool)> {
            if group != 0 {
                return None;
            }
            let sym = symbol(ch);
            let spares = self.typed.borrow();
            let find = |column: usize| {
                rows.iter()
                    .find(|(code, r)| r.get(column) == Some(&sym) && !spares.values().any(|c| c == code))
                    .map(|r| r.0)
            };
            let (code, shifted) = find(0)
                .map(|c| (c, false))
                .or_else(|| find(1).map(|c| (c, true)))?;
            let shifted = shifted != (caps && ch.is_alphabetic());
            (!shifted || shift.is_some()).then_some((code, shifted))
        };
        let chars: Vec<_> = text.chars().collect();
        plain &= chars.iter().all(|&c| own(c).is_some());
        if !plain {
            let find = |sym| {
                rows.iter()
                    .find(|(_, r)| r.first() == Some(&sym))
                    .map(|r| r.0)
            };
            if let (Some(s), Some(i)) = (shift.or_else(|| find(0xffe2)), find(0xff63)) {
                let end = self.c.stream().1.get();
                if self.clipboard.paste(text, end, |key_end| {
                    self.until(key_end);
                    let result = self.shift_insert(s, i);
                    self.until(end);
                    result
                })? {
                    return Ok(());
                }
            }
        }
        let pause = |ms| {
            let left = self.c.stream().1.get().saturating_duration_since(Instant::now());
            thread::sleep(Duration::from_millis(ms).min(left));
        };
        let code = |ch: char| {
            if plain {
                symbol(ch)
            } else {
                match ch {
                    '\n' | '\r' => 0xff0d,
                    '\t' => 0xff09,
                    _ => 0x0100_0000 | ch as u32,
                }
            }
        };
        let sent = std::cell::Cell::new(false);
        let typed = (|| -> Result<()> {
            let mut at = 0;
            while at < chars.len() {
                if !plain && self.expired() {
                    return Err(err("input timed out"));
                }
                // Take as many characters as the spare keys can carry.
                let mut spare = self.keyboard()?;
                spare.retain(|(_, r)| r.iter().all(|&s| s == 0));
                let (mut end, mut changed) = (at, false);
                while end < chars.len() {
                    let sym = code(chars[end]);
                    if !plain && !self.typed.borrow().contains_key(&sym) {
                        let Some((code, row)) = spare.pop() else {
                            break;
                        };
                        self.mapping.borrow_mut().push((code, row.clone()));
                        self.remap(code, &vec![sym; row.len()])?;
                        self.typed.borrow_mut().insert(sym, code);
                        changed = true;
                    }
                    end += 1;
                }
                if end == at {
                    if self.typed.borrow().is_empty() {
                        return Err(err("no unmapped X keycode for Unicode input"));
                    }
                    self.put_keys_back()?;
                    pause(30);
                    continue;
                }
                if changed {
                    // Clients refresh their XKB maps asynchronously on MappingNotify.
                    pause(30);
                }
                for &ch in &chars[at..end] {
                    let (code, shifted) = match self.typed.borrow().get(&code(ch)) {
                        Some(&key) if !plain => (key, false),
                        _ => own(ch).ok_or_else(|| err("the keyboard layout changed while typing"))?,
                    };
                    if let Some(s) = shift.filter(|_| shifted) {
                        self.keys.borrow_mut().insert("shift".into(), s);
                        self.fake(KEY_PRESS_EVENT, s, 0, 0)?;
                    }
                    self.keys.borrow_mut().insert(String::new(), code);
                    // A press that reports an error may still have reached the program.
                    sent.set(true);
                    self.fake(KEY_PRESS_EVENT, code, 0, 0)?;
                    self.key("", false, None)?;
                    if shifted {
                        self.key("shift", false, None)?;
                    }
                    if !plain {
                        // An input method hands each character on by itself; closer together they can arrive out of
                        // order or get lost (seen at 5 ms with ibus-hangul).
                        self.c.flush().map_err(err)?;
                        pause(15);
                    }
                }
                at = end;
            }
            Ok(())
        })();
        typed.map_err(|e| if sent.get() { unconfirmed(e) } else { e })
    }

    fn pixels(&self, w: Window, r: Rect) -> Option<Vec<u8>> {
        let c = &self.c;
        if self.expired() || r.w as i64 * r.h as i64 > 40_000_000 {
            return None;
        }
        if !self.redirects.borrow().contains(&w)
            && c.composite_redirect_window(w, Redirect::AUTOMATIC)
                .ok()?
                .check()
                .is_ok()
        {
            self.redirects.borrow_mut().insert(w);
        }
        let image = |drawable| {
            c.get_image(
                ImageFormat::Z_PIXMAP,
                drawable,
                0,
                0,
                r.w as u16,
                r.h as u16,
                u32::MAX,
            )
            .ok()?
            .reply()
            .ok()
        };
        let pix = c.generate_id().ok()?;
        let reply = if c.composite_name_window_pixmap(w, pix).ok()?.check().is_ok() {
            let result = image(pix);
            let _ = c.free_pixmap(pix);
            result
        } else {
            None
        }
        .or_else(|| image(w))?;
        if !matches!(reply.depth, 24 | 32) || reply.data.len() != r.w as usize * r.h as usize * 4 {
            return None;
        }
        let mut data = reply.data;
        if reply.depth == 24 {
            for p in data.chunks_exact_mut(4) {
                p[3] = 255
            }
        }
        Some(data)
    }
    pub fn capture(&self, id: &str) -> Option<Frame> {
        let w = id.parse().ok()?;
        let pid = self.pid(w)?;
        let list = self.windows(pid);
        let pos = list.iter().position(|v| v.id == id && !v.minimized)?;
        let r = list[pos].rect;
        let mut bounds = r;
        let mut layers = vec![(w, r)];
        for popup in list[..pos].iter().rev().filter(|v| v.popup && !v.minimized) {
            let window = popup.id.parse().ok()?;
            if let Some(owner) = self.number(window, self.a.WM_TRANSIENT_FOR) {
                if !layers.iter().any(|&(id, _)| id == owner) {
                    continue;
                }
            }
            let types = self.list(window, self.a._NET_WM_WINDOW_TYPE);
            if !self.menu(&types)
                && self.passive(window)
                && !self
                    .c
                    .get_window_attributes(window)
                    .ok()?
                    .reply()
                    .ok()?
                    .override_redirect
            {
                continue;
            }
            let p = popup.rect;
            let x = bounds.x.min(p.x);
            let y = bounds.y.min(p.y);
            bounds = Rect {
                x,
                y,
                w: (bounds.x + bounds.w).max(p.x + p.w) - x,
                h: (bounds.y + bounds.h).max(p.y + p.h) - y,
            };
            layers.push((window, p));
        }
        let (width, height) = (bounds.w as usize, bounds.h as usize);
        if width * height > 40_000_000 {
            return None;
        }
        let at = now();
        let data = if layers.len() == 1 {
            self.pixels(w, r)?
        } else {
            let mut data = vec![0u8; width * height * 4];
            for (win, p) in layers {
                let Some(bytes) = self.pixels(win, p) else {
                    if win == w {
                        return None;
                    }
                    continue;
                };
                for (row, line) in bytes.chunks_exact(p.w as usize * 4).enumerate() {
                    if self.expired() {
                        return None;
                    }
                    let offset =
                        ((row + (p.y - bounds.y) as usize) * width + (p.x - bounds.x) as usize) * 4;
                    for (dst, src) in data[offset..offset + line.len()]
                        .chunks_exact_mut(4)
                        .zip(line.chunks_exact(4))
                    {
                        // XRender ARGB windows use premultiplied alpha.
                        let inv = 255 - u16::from(src[3]);
                        for i in 0..4 {
                            dst[i] =
                                src[i].saturating_add(((dst[i] as u16 * inv + 127) / 255) as u8)
                        }
                    }
                }
            }
            data
        };
        if self.expired() {
            return None;
        }
        Some(Frame {
            width: width as u32,
            height: height as u32,
            data: data.into(),
            origin: Point {
                x: bounds.x.into(),
                y: bounds.y.into(),
            },
            at,
        })
    }

    fn lookup(&self, app: &str) -> Option<u32> {
        let needle = app.trim_end_matches(".desktop").to_lowercase();
        for w in self.clients() {
            let Some(pid) = self.pid(w) else { continue };
            if exe(pid).is_some_and(|s| s.to_lowercase() == needle)
                || fs::read_link(format!("/proc/{pid}/exe")).is_ok_and(|p| {
                    p.file_name()
                        .is_some_and(|n| n.to_string_lossy().to_lowercase() == needle)
                })
                || self
                    .string(w, self.a.WM_CLASS)
                    .split('\0')
                    .any(|s| !s.is_empty() && s.to_lowercase() == needle)
                || (app.contains('/')
                    && fs::read_link(format!("/proc/{pid}/exe")).is_ok_and(|p| p == Path::new(app)))
            {
                return Some(pid);
            }
        }
        None
    }
    pub fn running(&self, app: &str) -> Option<u32> {
        self.lookup(app).or_else(|| {
            let (args, class) = desktop(app, None)?;
            class
                .as_deref()
                .and_then(|s| self.lookup(s))
                .or_else(|| self.lookup(args.first()?))
        })
    }
    pub fn open(&self, app: &str, path: Option<&str>) -> Option<u32> {
        let old = self.lookup(app);
        if old.is_some() && path.is_none() {
            return old;
        }
        let entry = desktop(app, path);
        let old = old.or_else(|| {
            let (args, class) = entry.as_ref()?;
            class
                .as_deref()
                .and_then(|s| self.lookup(s))
                .or_else(|| self.lookup(args.first()?))
        });
        if old.is_some() && path.is_none() {
            return old;
        }
        let (mut args, class) = entry.unwrap_or_else(|| {
            let mut args = vec![app.to_owned()];
            if let Some(p) = path {
                args.push(p.into())
            }
            (args, None)
        });
        let program = args.remove(0);
        let bin = if program.contains('/') {
            Path::new(&program).to_owned()
        } else {
            env::split_paths(&env::var_os("PATH")?)
                .map(|p| p.join(&program))
                .find(|p| p.is_file())?
        };
        let real = bin.canonicalize().ok()?;
        let folder = real.parent()?;
        // Identify Chromium runtimes by their shipped data, independent of the application name.
        if folder.join("icudtl.dat").exists()
            && (folder.join("resources.pak").exists()
                || folder.join("v8_context_snapshot.bin").exists())
        {
            args.insert(0, "--force-renderer-accessibility".into());
        }
        let mut child = Command::new(bin)
            .args(args)
            .env("QT_LINUX_ACCESSIBILITY_ALWAYS_ON", "1")
            .env("QT_ACCESSIBILITY", "1")
            .env_remove("NO_AT_BRIDGE")
            .env("GTK_A11Y", "atspi")
            .env("DESKTOP_STARTUP_ID", "lair_TIME0")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let pid = child.id();
        thread::spawn(move || {
            let _ = child.wait();
        });
        let end = deadline(1600.);
        while !self.expired() && Instant::now() < end {
            if let Some(p) = self
                .lookup(app)
                .or_else(|| class.as_deref().and_then(|c| self.lookup(c)))
                .or_else(|| self.lookup(&program))
            {
                return Some(p);
            }
            if self.clients().into_iter().any(|w| self.pid(w) == Some(pid)) {
                return Some(pid);
            }
            thread::sleep(Duration::from_millis(40));
        }
        old.or_else(|| alive(pid).then_some(pid))
    }
}

impl X {
    /// The buttons go first: a drop that loses its Control is a move instead of a copy.
    pub fn let_go(&self) {
        self.until(deadline(450.));
        // What could not be let go stays on record for the next try.
        let buttons = self.buttons.borrow().clone();
        for b in buttons {
            if self.fake(BUTTON_RELEASE_EVENT, b, 0, 0).is_ok() {
                self.buttons.borrow_mut().remove(&b);
            }
        }
        let keys = self.keys.borrow().clone();
        for (name, code) in keys {
            if self.fake(KEY_RELEASE_EVENT, code, 0, 0).is_ok() {
                self.keys.borrow_mut().remove(&name);
            }
        }
    }
}

impl Drop for X {
    fn drop(&mut self) {
        self.let_go();
        let _ = self.put_keys_back();
        self.put_shapes_back();
        // Closing this connection also releases all of its Composite redirects.
    }
}

fn symbol(ch: char) -> u32 {
    match ch {
        '\n' | '\r' => 0xff0d,
        '\t' => 0xff09,
        ' '..='~' | '\u{a0}'..='ÿ' => ch as u32,
        _ => 0x0100_0000 | ch as u32,
    }
}

fn keysym(key: &str) -> Option<(u32, Option<u8>)> {
    let sym = match key {
        "return" => 0xff0d,
        "tab" => 0xff09,
        "space" => 32,
        "delete" => 0xff08,
        "escape" => 0xff1b,
        "home" => 0xff50,
        "left" => 0xff51,
        "up" => 0xff52,
        "right" => 0xff53,
        "down" => 0xff54,
        "pageup" => 0xff55,
        "pagedown" => 0xff56,
        "end" => 0xff57,
        "forwarddelete" => 0xffff,
        "ctrl" => 0xffe3,
        "shift" => 0xffe1,
        "alt" => 0xffe9,
        "meta" => 0xffeb,
        _ if key.len() == 1 => {
            // Evdev position fallback for layouts without Latin keysyms.
            let code = [
                ("1234567890-=", 10),
                ("qwertyuiop[]", 24),
                ("asdfghjkl;'\x60", 38),
                ("\\zxcvbnm,./", 51),
            ]
            .into_iter()
            .find_map(|(row, base)| row.find(key).map(|i| base + i as u8))?;
            return Some((key.as_bytes()[0] as u32, Some(code)));
        }
        _ => {
            0xffbd
                + key
                    .strip_prefix('f')?
                    .parse::<u32>()
                    .ok()
                    .filter(|n| (1..=12).contains(n))?
        }
    };
    Some((sym, None))
}

pub fn alive(pid: u32) -> bool {
    fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|s| {
        s.rsplit_once(") ")
            .is_some_and(|(_, tail)| !tail.starts_with(['Z', 'X']))
    })
}
fn exe(pid: u32) -> Option<String> {
    let path = fs::read_link(format!("/proc/{pid}/exe")).ok()?;
    let name = path.file_name()?.to_string_lossy();
    Some(
        name.strip_suffix(".AppImage")
            .or_else(|| name.strip_suffix(".bin"))
            .unwrap_or(&name)
            .to_owned(),
    )
}

fn desktop(app: &str, path: Option<&str>) -> Option<(Vec<String>, Option<String>)> {
    let mut roots = Vec::new();
    if let Some(dir) = env::var_os("XDG_DATA_HOME") {
        roots.push(dir.into())
    } else if let Some(home) = env::var_os("HOME") {
        roots.push(Path::new(&home).join(".local/share"))
    }
    roots.extend(env::split_paths(
        &env::var_os("XDG_DATA_DIRS").unwrap_or_else(|| "/usr/local/share:/usr/share".into()),
    ));
    let name = app.trim_end_matches(".desktop").to_lowercase();
    for file in roots
        .into_iter()
        .filter_map(|r| fs::read_dir(r.join("applications")).ok())
        .flatten()
        .flatten()
    {
        let f = file.path();
        if f.extension().and_then(|s| s.to_str()) != Some("desktop") {
            continue;
        }
        let Ok(text) = fs::read_to_string(&f) else {
            continue;
        };
        let fields: HashMap<_, _> = text
            .lines()
            .skip_while(|l| l.trim() != "[Desktop Entry]")
            .skip(1)
            .take_while(|l| !l.starts_with('['))
            .filter_map(|l| l.split_once('='))
            .collect();
        if fields.get("Hidden") == Some(&"true") {
            continue;
        }
        if f.file_stem()?.to_string_lossy().to_lowercase() != name
            && !fields
                .iter()
                .any(|(k, v)| (*k == "Name" || k.starts_with("Name[")) && v.to_lowercase() == name)
        {
            continue;
        }
        let mut args = Vec::new();
        let mut used = false;
        for arg in shlex::split(fields.get("Exec")?)? {
            match arg.as_str() {
                "%f" | "%F" | "%u" | "%U" => {
                    if let Some(p) = path {
                        if matches!(arg.as_str(), "%u" | "%U") {
                            let absolute = std::path::absolute(p).ok()?;
                            let mut uri = String::from("file://");
                            for b in absolute.as_os_str().as_encoded_bytes() {
                                if b.is_ascii_alphanumeric() || b"/-._~".contains(b) {
                                    uri.push(*b as char)
                                } else {
                                    uri.push_str(&format!("%{b:02X}"))
                                }
                            }
                            args.push(uri);
                        } else {
                            args.push(p.into())
                        }
                        used = true
                    }
                }
                "%c" => args.push(fields.get("Name").copied().unwrap_or(app).into()),
                "%k" => args.push(f.to_string_lossy().into()),
                "%i" => {
                    if let Some(icon) = fields.get("Icon") {
                        args.extend(["--icon".into(), icon.to_string()])
                    }
                }
                "%d" | "%D" | "%n" | "%N" | "%v" | "%m" => (),
                _ => args.push(arg.replace("%%", "%")),
            }
        }
        if args.is_empty() {
            continue;
        }
        if let Some(p) = path.filter(|_| !used) {
            args.push(p.into())
        }
        return Some((args, fields.get("StartupWMClass").map(|s| s.to_string())));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_names_match_the_runner() {
        for c in "abcdefghijklmnopqrstuvwxyz0123456789-=[];',./\\`".chars() {
            assert_eq!(keysym(&c.to_string()).unwrap().0, c as u32);
        }
        for n in 1..=12 {
            assert_eq!(keysym(&format!("f{n}")).unwrap().0, 0xffbd + n);
        }
        for key in "return tab space delete escape left right up down home end pageup pagedown forwarddelete ctrl shift alt meta".split_whitespace(){
            assert!(keysym(key).is_some());
        }
        assert_eq!(keysym("delete").unwrap().0, 0xff08);
        assert_eq!(keysym("forwarddelete").unwrap().0, 0xffff);
        assert!(keysym("f13").is_none());
    }
}
