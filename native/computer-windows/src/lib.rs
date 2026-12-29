mod apps;
mod capture;
mod desktop;
mod input;
mod uia;
mod worker;

use desktop::{Win, WindowInfo};
use input::Point;
use napi::{bindgen_prelude::Uint8Array, Error, Result};
use napi_derive::napi;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc,
    },
    time::{Duration, Instant},
};
use uia::{Node, Range, Snapshot, Tree};

const SENDING: u64 = input::TAKE.as_millis() as u64 + 500;

#[napi(object)]
pub struct Front {
    pub pid: u32,
    pub window: String,
}
#[napi(object)]
pub struct Frame {
    pub width: i32,
    pub height: i32,
    pub data: Uint8Array,
    pub origin: Point,
    pub at: f64,
}

#[napi]
pub struct Bridge {
    ui: worker::Automation,
    state: input::Shared,
    watch: Option<input::Watch>,
    /// Windows whose tree has been asked for before.
    seen: std::collections::HashSet<String>,
}

fn hwnd(id: &str) -> Win {
    id.parse().unwrap_or(0)
}

#[napi(js_name = "createBridge")]
pub fn create_bridge() -> Result<Bridge> {
    Ok(Bridge {
        ui: Default::default(),
        state: Default::default(),
        watch: Some(input::Watch::start().map_err(Error::from_reason)?),
        seen: Default::default(),
    })
}

/// A call that sends input and gets no answer in time may still be delivered.
fn unanswered(e: Error) -> Error {
    if e.reason.contains("Windows call timed out") {
        Error::from_reason(format!("unconfirmed: {}", e.reason))
    } else {
        e
    }
}

impl Bridge {
    fn action<T: Send + 'static>(
        &mut self,
        f: impl FnOnce(&mut Tree, Instant) -> T + Send + 'static,
    ) -> Result<T> {
        self.ui.call(1500, f).map_err(Error::from_reason)
    }
    /// Accessibility calls must leave the desktop's focus alone, but UI Automation brings a window forward
    /// when it focuses or presses something in it. Give the front back to whoever had it, if what is in front
    /// now is the program of element `id`: any other window there is where the user went.
    fn behind<T: Send + 'static>(
        &mut self,
        id: i32,
        f: impl FnOnce(&mut Tree, Instant) -> T + Send + 'static,
    ) -> Result<T> {
        // Read before the call, which may close the window.
        let window = self.action(move |t, _| t.window(id))?.unwrap_or(0);
        let program = desktop::app_pid(window);
        let before = desktop::foreground();
        let result = self.action(f);
        let after = desktop::foreground();
        if before != 0
            && after != 0
            && desktop::app_pid(before) != program
            && (desktop::app_pid(after) == program || desktop::owned_by(after, window))
        {
            let _ = worker::run(400, move || Ok(input::bring_forward(before)));
        }
        result
    }
    fn input(&self, f: impl FnOnce(&mut input::State) -> bool + Send + 'static) -> Result<bool> {
        if self.watch.is_none() {
            return Err(Error::from_reason("Bridge closed"));
        }
        let state = self.state.clone();
        worker::run(1200, move || {
            let mut s = state.lock().map_err(|_| "Input worker failed")?;
            Ok(s.run(f))
        })
        .map_err(|e| unanswered(Error::from_reason(e)))
    }
    fn send(&self, f: impl FnOnce(&mut input::State) -> bool + Send + 'static) -> Result<()> {
        if self.input(f)? {
            Ok(())
        } else {
            Err(Error::from_reason("Windows rejected input"))
        }
    }
    /// Real input goes to the window in front. Windows drops it without a word when that program runs at a
    /// higher level than this one. Releases are always sent.
    fn real(&self, release: bool, f: impl FnOnce(&mut input::State) -> bool + Send + 'static) -> Result<()> {
        if !release && desktop::above(desktop::foreground()) {
            return Err(Error::from_reason(
                "The app in front runs as administrator and Lair does not, so Windows blocks input to it",
            ));
        }
        self.send(f)
    }
    /// `elsewhere` runs on the input thread right before `f` sends: input meant for one window must not
    /// reach another. The runner tells this refusal by its first words.
    fn aimed(
        &self,
        elsewhere: impl FnOnce(&mut input::State) -> bool + Send + 'static,
        f: impl FnOnce(&mut input::State) -> bool + Send + 'static,
    ) -> Result<()> {
        let refused = Arc::new(AtomicBool::new(false));
        let flag = refused.clone();
        let sent = self.real(false, move |s| {
            if elsewhere(s) {
                flag.store(true, Ordering::Relaxed);
                return false;
            }
            f(s)
        });
        if refused.load(Ordering::Relaxed) {
            return Err(Error::from_reason("another window would receive it, so nothing was sent"));
        }
        sent
    }
    fn picture(&self, w: Win, after: f64, ms: u64) -> Option<Frame> {
        if w == 0 || ms == 0 {
            return None;
        }
        let deadline = Instant::now() + Duration::from_millis(ms);
        let pic = worker::run(ms, move || Ok(capture::capture(w, after, deadline))).ok()??;
        let r = pic.rect;
        Some(Frame {
            width: r.width(),
            height: r.height(),
            data: pic.pixels.into(),
            origin: Point { x: r.left, y: r.top },
            at: pic.at,
        })
    }
}

#[napi]
impl Bridge {
    #[napi(getter, ts_return_type = "'windows'")]
    pub fn platform(&self) -> &'static str {
        "windows"
    }
    #[napi]
    pub fn clock(&self) -> f64 {
        capture::clock()
    }
    #[napi]
    pub fn open(&self, app: String, path: Option<String>) -> Option<u32> {
        worker::run(1800, move || apps::open(&app, path.as_deref())).ok()
    }
    #[napi]
    pub fn running(&self, app: String) -> Option<u32> {
        worker::run(3500, move || Ok(apps::running(&app))).ok().flatten()
    }
    #[napi]
    pub fn pids(&self) -> Vec<u32> {
        worker::run(900, move || Ok(apps::pids())).unwrap_or_default()
    }
    #[napi]
    pub fn alive(&self, pid: u32) -> bool {
        desktop::alive(pid)
    }
    #[napi]
    pub fn born(&self, pid: u32) -> f64 {
        desktop::born(pid)
    }
    #[napi]
    pub fn windows(&self, pid: u32) -> Vec<WindowInfo> {
        worker::run(900, move || Ok(desktop::windows(pid))).unwrap_or_default()
    }
    #[napi]
    pub fn front(&self) -> Front {
        let w = desktop::foreground();
        Front { pid: desktop::app_pid(w), window: if w == 0 { String::new() } else { w.to_string() } }
    }
    #[napi]
    pub fn activate(&self, window: String, back: Option<bool>) -> bool {
        self.input(move |s| s.activate(hwnd(&window), back.unwrap_or(false))).unwrap_or(false)
    }
    #[napi]
    pub fn lift(&self, window: String) -> Result<bool> {
        worker::run(500, move || Ok(input::lift(hwnd(&window)))).map_err(Error::from_reason)
    }
    #[napi]
    pub fn restore(&self, window: String) -> Result<()> {
        self.send(move |s| {
            s.restore(hwnd(&window));
            true
        })
    }
    #[napi]
    pub fn pointer(&self) -> Result<Point> {
        worker::run(400, || input::cursor().ok_or("Cannot read pointer".into())).map_err(Error::from_reason)
    }
    #[napi]
    pub fn move_pointer(&self, point: Point) -> Result<()> {
        self.send(move |s| s.move_to(point))
    }
    #[napi]
    pub fn user_idle(&self) -> u32 {
        input::idle_ms()
    }

    #[napi]
    pub fn snapshot(&mut self, window: String, limit: u32, budget_ms: f64) -> Snapshot {
        let ms = budget_ms.clamp(0.0, 10000.0) as u64;
        if ms == 0 || limit == 0 {
            return Snapshot::default();
        }
        let count = limit.min(i32::MAX as u32) as usize;
        let read = |ui: &mut worker::Automation, window: String| {
            ui.call(ms, move |t, end| unsafe { t.snapshot(hwnd(&window), count, end - Duration::from_millis(2)) })
                .unwrap_or_default()
        };
        // Chromium and some other toolkits build the tree of a window only once it has been asked for:
        // when next to nothing came back the first time, ask again a little later.
        let new = self.seen.insert(window.clone());
        let first = read(&mut self.ui, window.clone());
        if !new || first.nodes.len() >= 8 {
            return first;
        }
        std::thread::sleep(Duration::from_millis(300));
        read(&mut self.ui, window)
    }
    #[napi]
    pub fn node(&mut self, id: i32) -> Option<Node> {
        self.action(move |t, _| unsafe { t.node(id) }).ok().flatten()
    }
    #[napi]
    pub fn at(&mut self, window: String, point: Point) -> Option<Node> {
        self.ui.call(500, move |t, end| unsafe { t.find(hwnd(&window), Some(point), end) }).ok().flatten()
    }
    #[napi]
    pub fn focused(&mut self, window: String) -> Option<Node> {
        self.ui.call(500, move |t, end| unsafe { t.find(hwnd(&window), None, end) }).ok().flatten()
    }
    #[napi]
    pub fn invoke(&mut self, id: i32) -> Result<bool> {
        input::acting(|| self.behind(id, move |t, end| unsafe { t.invoke(id, end) }))
            .map_err(unanswered)?
            .map_err(Error::from_reason)
    }
    #[napi]
    pub fn focus(&mut self, id: i32) -> Result<bool> {
        self.behind(id, move |t, _| unsafe { t.focus(id) })
    }
    #[napi]
    pub fn set_value(&mut self, id: i32, text: String) -> Result<bool> {
        self.behind(id, move |t, _| unsafe { t.write(id, &text) })
            .map_err(unanswered)?
            .transpose()
            .map(|done| done.is_some())
            .map_err(Error::from_reason)
    }
    #[napi]
    pub fn insert_text(&mut self, id: i32, text: String) -> Result<bool> {
        self.behind(id, move |t, _| unsafe { t.insert(id, &text) })
            .map_err(unanswered)?
            .transpose()
            .map(|done| done.is_some())
            .map_err(Error::from_reason)
    }
    #[napi]
    pub fn text(&mut self, id: i32) -> Option<String> {
        self.action(move |t, _| unsafe { t.text(id) }).ok().flatten()
    }
    #[napi]
    pub fn select_text(&mut self, id: i32, start: i32, length: i32) -> Result<bool> {
        self.behind(id, move |t, _| unsafe { t.select_text(id, start, length).is_some() })
    }
    #[napi]
    pub fn selected_text(&mut self, id: i32) -> Option<String> {
        self.action(move |t, _| unsafe { t.selected_text(id) }).ok().flatten()
    }
    #[napi]
    pub fn range(&mut self, id: i32) -> Option<Range> {
        self.action(move |t, _| unsafe { t.range(id) }).ok().flatten()
    }
    #[napi]
    pub fn set_range(&mut self, id: i32, value: f64) -> Result<bool> {
        self.behind(id, move |t, _| unsafe { t.set_range(id, value).is_some() })
    }
    #[napi]
    pub fn expand(&mut self, id: i32, open: bool) -> Result<bool> {
        input::acting(|| self.behind(id, move |t, _| unsafe { t.expand(id, open).is_some() }))
    }
    #[napi]
    pub fn select(&mut self, ids: Vec<i32>) -> Result<bool> {
        let first = ids.first().copied().unwrap_or(0);
        self.behind(first, move |t, end| unsafe { t.select(ids, end).is_some() })
    }
    #[napi]
    pub fn scroll_into_view(&mut self, id: i32) -> Result<bool> {
        self.behind(id, move |t, _| unsafe { t.scroll(id).is_some() })
    }
    #[napi]
    pub fn covered(&mut self, id: i32, at: Option<Point>) -> bool {
        self.behind(id, move |t, end| unsafe { t.covered(id, at, end) }).ok().flatten().unwrap_or(false)
    }
    #[napi]
    pub fn release(&mut self, keep: Vec<i32>) -> Result<()> {
        if !self.ui.started() {
            return Ok(());
        }
        let empty = keep.is_empty();
        let result = self.action(move |t, _| t.release(keep));
        // A stalled apartment can be retired without losing any live handle.
        if empty && result.is_err() {
            self.ui = Default::default();
            return Ok(());
        }
        result
    }

    #[napi]
    pub fn post_click(
        &self,
        window: String,
        point: Point,
        button: String,
        count: u32,
        mods: Vec<String>,
    ) -> Result<bool> {
        // Longer than the wait inside, so that nothing goes on being sent after the call has been answered.
        worker::run(SENDING, move || input::click(hwnd(&window), point, &button, count, &mods))
            .map_err(|e| unanswered(Error::from_reason(e)))
    }
    #[napi]
    pub fn post_drag(&mut self, window: String, path: Vec<Point>, ms: f64) -> Result<bool> {
        let w = hwnd(&window);
        let Some(&start) = path.first() else { return Ok(false) };
        // A system drag-and-drop loop needs the physical button state.
        if self.at(window, start).is_some_and(|n| {
            matches!(n.role.as_str(), "Row" | "Cell" | "Link" | "StaticText" | "TextField" | "TextArea")
        }) {
            return Ok(false);
        }
        let ms = ms.max(0.0) as u64;
        worker::run(SENDING + ms.min(1000) + 500, move || input::drag(w, &path, ms))
            .map_err(|e| unanswered(Error::from_reason(e)))
    }
    #[napi]
    pub fn post_key(&self, window: String, key: String, mods: Vec<String>) -> Result<bool> {
        worker::run(SENDING, move || input::post_key(hwnd(&window), &key, &mods))
            .map_err(|e| unanswered(Error::from_reason(e)))
    }
    #[napi]
    pub fn post_text(&mut self, window: String, text: String) -> Result<bool> {
        let Some(field) = self.focused(window) else { return Ok(false) };
        if !matches!(field.role.as_str(), "TextField" | "TextArea" | "SearchField" | "ComboBox") {
            return Ok(false);
        }
        self.insert_text(field.id, text)
    }
    #[napi]
    pub fn post_scroll(&self, window: String, point: Point, dx: i32, dy: i32) -> Result<bool> {
        worker::run(500, move || input::scroll(hwnd(&window), point, dx, dy)).map_err(Error::from_reason)
    }
    #[napi]
    pub fn reaches(&self, window: String, point: Point) -> Result<bool> {
        worker::run(500, move || Ok(input::reaches(hwnd(&window), point))).map_err(Error::from_reason)
    }
    #[napi]
    pub fn cover(&self, point: Point) -> Result<String> {
        worker::run(500, move || Ok(input::cover(point))).map_err(Error::from_reason)
    }
    /// Let held buttons and keys go where the pointer is.
    #[napi]
    pub fn let_go(&self) {
        let _ = self.input(|s| s.release_held());
    }
    #[napi]
    pub fn forget_raise(&self) {
        let _ = self.input(|s| {
            s.forget_raise();
            true
        });
    }
    #[napi]
    pub fn mouse(
        &self,
        kind: String,
        point: Point,
        button: String,
        _count: u32,
        to: Option<String>,
    ) -> Result<()> {
        match to.map(|t| hwnd(&t)) {
            Some(w) if kind == "down" => self.aimed(
                move |s| s.move_to(point) && !input::on_top(w, point),
                move |s| s.mouse(&kind, point, &button),
            ),
            _ => self.real(kind == "up" || kind == "release", move |s| s.mouse(&kind, point, &button)),
        }
    }
    #[napi]
    pub fn key(&self, key: String, down: bool, to: Option<String>) -> Result<()> {
        match to.map(|t| hwnd(&t)) {
            Some(w) if down => self.aimed(move |_| !input::keys_to(w), move |s| s.key(&key, down)),
            _ => self.real(!down, move |s| s.key(&key, down)),
        }
    }
    #[napi]
    pub fn type_text(&self, text: String, to: Option<String>) -> Result<()> {
        let w = to.map(|t| hwnd(&t));
        self.aimed(move |_| w.is_some_and(|w| !input::keys_to(w)), move |s| s.type_text(&text))
    }
    #[napi]
    pub fn wheel(&self, point: Point, dx: i32, dy: i32, to: Option<String>) -> Result<()> {
        let w = to.map(|t| hwnd(&t));
        self.aimed(
            move |s| w.is_some_and(|w| s.move_to(point) && !input::on_top(w, point)),
            move |s| s.wheel(point, dx, dy),
        )
    }
    #[napi]
    pub fn capture(&self, window: String) -> Option<Frame> {
        self.picture(hwnd(&window), 0.0, 800)
    }
    #[napi]
    pub fn next_frame(&self, window: String, after: f64, wait_ms: f64) -> Option<Frame> {
        self.picture(hwnd(&window), after, wait_ms.clamp(0.0, 10000.0) as u64)
    }
    #[napi]
    pub fn close(&mut self) -> Result<()> {
        self.ui = Default::default();
        if self.watch.is_none() {
            return Ok(());
        }
        let state = self.state.clone();
        let (tx, rx) = mpsc::channel();
        worker::spawn(true, move || {
            let _ = tx.send(state.lock().unwrap_or_else(|e| e.into_inner()).close());
        })
        .map_err(Error::from_reason)?;
        let ok = rx.recv_timeout(Duration::from_millis(1500)).unwrap_or(false);
        if !ok {
            return Err(Error::from_reason("Unable to release all held input"));
        }
        self.watch.take();
        Ok(())
    }
}
impl Drop for Bridge {
    fn drop(&mut self) {
        let _ = self.close();
    }
}
