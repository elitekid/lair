mod atspi;
mod speech;
mod x11;

use atspi::Spi;
use napi::{Error, Result, bindgen_prelude::Uint8Array};
use napi_derive::napi;
use std::{
    env,
    sync::OnceLock,
    time::{Duration, Instant},
};
use x11::X;

fn now() -> f64 {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.
}

fn deadline(ms: f64) -> Instant {
    Instant::now() + Duration::from_micros((ms.min(600_000.) * 1000.) as u64)
}

fn window_id(to: Option<String>) -> Option<u32> {
    to.map(|to| to.parse().unwrap_or(0))
}

#[napi(object)]
#[derive(Clone, Copy, Default)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

#[napi(object)]
#[derive(Clone, Copy, Default)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

#[napi(object)]
pub struct WindowInfo {
    pub id: String,
    pub pid: u32,
    pub app: String,
    pub title: String,
    pub rect: Rect,
    pub dialog: bool,
    pub popup: bool,
    pub minimized: bool,
}

#[napi(object)]
pub struct Front {
    pub pid: u32,
    pub window: String,
}

#[napi(object)]
pub struct Frame {
    pub width: u32,
    pub height: u32,
    pub data: Uint8Array,
    pub origin: Point,
    pub at: f64,
}

#[napi(object)]
pub struct Node {
    pub id: i32,
    pub key: String,
    pub parent: i32,
    pub depth: u32,
    pub role: String,
    pub name: String,
    pub value: String,
    pub auto_id: String,
    pub rect: Rect,
    pub flags: u32,
}

#[napi(object)]
#[derive(Default)]
pub struct Snapshot {
    pub nodes: Vec<Node>,
    pub whole: bool,
}

#[napi(object)]
pub struct Range {
    pub value: f64,
    pub min: f64,
    pub max: f64,
}

#[napi]
pub struct Bridge {
    x: Option<X>,
    spi: Spi,
}

#[napi]
pub fn create_bridge() -> Result<Bridge> {
    let session = env::var("XDG_SESSION_TYPE").unwrap_or_default();
    if session.eq_ignore_ascii_case("wayland")
        || (!session.eq_ignore_ascii_case("x11") && env::var_os("WAYLAND_DISPLAY").is_some())
    {
        return Err(Error::from_reason(
            "Wayland is not supported yet. Sign in to an Xorg session for computer use.",
        ));
    }
    let x = X::connect()?;
    Ok(Bridge {
        x: Some(x),
        spi: Spi::new(),
    })
}

impl Bridge {
    fn display(&self, end: Instant) -> Result<&X> {
        let x = self
            .x
            .as_ref()
            .ok_or_else(|| Error::from_reason("Bridge is closed"))?;
        x.until(end);
        Ok(x)
    }
    fn x(&self) -> Result<&X> {
        self.display(deadline(500.))
    }
    fn scan(&mut self, window: &str, limit: u32, ms: f64) -> Snapshot {
        let end = deadline(ms);
        if limit == 0 || end <= Instant::now() {
            return Snapshot::default();
        }
        let Some((w, shown)) = self.target(end, window) else {
            return Snapshot::default();
        };
        self.spi.snapshot(&w, shown, limit as usize, end)
    }
    /// The window, and the part of it that is not shadow.
    fn target(&self, end: Instant, window: &str) -> Option<(WindowInfo, Rect)> {
        let x = self.display(end).ok()?;
        let w = x.info(window)?;
        let shown = x.visible(&w);
        Some((w, shown))
    }
}

#[napi]
impl Bridge {
    #[napi(getter)]
    pub fn platform(&self) -> String {
        "x11".into()
    }
    #[napi]
    pub fn clock(&self) -> f64 {
        now()
    }

    #[napi]
    pub fn open(&self, app: String, path: Option<String>) -> Result<Option<u32>> {
        Ok(self.display(deadline(2400.))?.open(&app, path.as_deref()))
    }
    #[napi]
    pub fn running(&self, app: String) -> Result<Option<u32>> {
        Ok(self.x()?.running(&app))
    }
    #[napi]
    pub fn pids(&self) -> Result<Vec<u32>> {
        Ok(self.x()?.pids())
    }
    #[napi]
    pub fn alive(&self, pid: u32) -> bool {
        x11::alive(pid)
    }
    /// When the process started, in clock ticks since boot; 0 where it cannot be read.
    #[napi]
    pub fn born(&self, pid: u32) -> f64 {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
        // The fields count from after the name, which may hold spaces and parentheses.
        let rest = stat.rsplit_once(')').map_or("", |(_, rest)| rest);
        rest.split_whitespace().nth(19).and_then(|t| t.parse().ok()).unwrap_or(0.0)
    }
    #[napi]
    pub fn windows(&self, pid: u32) -> Result<Vec<WindowInfo>> {
        Ok(self.x()?.windows(pid))
    }
    #[napi]
    pub fn front(&self) -> Result<Front> {
        Ok(self.x()?.front())
    }
    #[napi]
    pub fn activate(&self, window: String) -> Result<bool> {
        Ok(self.x()?.activate(&window))
    }
    #[napi]
    pub fn restore(&self, window: String) -> Result<()> {
        self.x()?.restore(&window);
        Ok(())
    }
    #[napi]
    pub fn reaches(&self, window: String, point: Point) -> Result<bool> {
        Ok(self.x()?.reaches(&window, point))
    }
    #[napi]
    pub fn pointer(&self) -> Result<Point> {
        self.x()?.pointer()
    }
    #[napi]
    pub fn move_pointer(&self, point: Point) -> Result<()> {
        self.x()?.motion(point)
    }
    #[napi]
    pub fn user_idle(&self) -> Result<f64> {
        self.x()?.idle()
    }

    #[napi]
    pub fn snapshot(&mut self, window: String, limit: u32, budget_ms: f64) -> Snapshot {
        self.scan(&window, limit, budget_ms)
    }
    #[napi]
    pub fn node(&self, id: i32) -> Option<Node> {
        self.spi.node(id)
    }
    #[napi]
    pub fn at(&mut self, window: String, point: Point) -> Option<Node> {
        let (w, shown) = self.target(deadline(500.), &window)?;
        self.spi.at(&w, shown, point)
    }
    #[napi]
    pub fn focused(&mut self, window: String) -> Option<Node> {
        let (w, shown) = self.target(deadline(500.), &window)?;
        self.spi.focused(&w, shown)
    }
    #[napi]
    pub fn covered(&self, id: i32, at: Option<Point>) -> bool {
        self.spi.covered(id, at)
    }
    #[napi]
    pub fn invoke(&self, id: i32) -> Result<bool> {
        self.spi.invoke(id, None)
    }
    #[napi]
    pub fn focus(&self, id: i32) -> bool {
        self.spi.focus(id)
    }
    #[napi]
    pub fn set_value(&self, id: i32, text: String) -> Result<bool> {
        self.spi.write(id, &text, false)
    }
    #[napi]
    pub fn insert_text(&self, id: i32, text: String) -> Result<bool> {
        self.spi.write(id, &text, true)
    }
    #[napi]
    pub fn text(&self, id: i32) -> Option<String> {
        self.spi.text(id, false)
    }
    #[napi]
    pub fn select_text(&self, id: i32, start: u32, length: u32) -> bool {
        self.spi.select_text(id, start, length)
    }
    #[napi]
    pub fn selected_text(&self, id: i32) -> Option<String> {
        self.spi.text(id, true)
    }
    #[napi]
    pub fn range(&self, id: i32) -> Option<Range> {
        self.spi.range(id)
    }
    #[napi]
    pub fn set_range(&self, id: i32, value: f64) -> bool {
        self.spi.set_range(id, value)
    }
    #[napi]
    pub fn expand(&self, id: i32, open: bool) -> Result<bool> {
        self.spi.invoke(id, Some(open))
    }
    #[napi]
    pub fn select(&self, ids: Vec<i32>) -> bool {
        self.spi.select(&ids)
    }
    #[napi]
    pub fn scroll_into_view(&self, id: i32) -> bool {
        self.spi.scroll(id)
    }
    #[napi]
    pub fn release(&mut self, keep: Vec<i32>) {
        self.spi.release(keep)
    }

    // XSendEvent has no application acknowledgement. Let the owner raise the window first.
    #[napi]
    pub fn post_click(
        &self,
        _window: String,
        _point: Point,
        _button: String,
        _count: u32,
        _mods: Vec<String>,
    ) -> bool {
        false
    }
    #[napi]
    pub fn post_drag(&self, _window: String, _path: Vec<Point>, _ms: f64) -> bool {
        false
    }
    #[napi]
    pub fn post_key(&self, _window: String, _key: String, _mods: Vec<String>) -> bool {
        false
    }
    #[napi]
    pub fn post_text(&self, _window: String, _text: String) -> bool {
        false
    }
    #[napi]
    pub fn post_scroll(&self, _window: String, _point: Point, _dx: f64, _dy: f64) -> bool {
        false
    }

    /// Let held buttons and keys go where the pointer is.
    #[napi]
    pub fn let_go(&self) {
        if let Some(x) = &self.x {
            x.let_go();
        }
    }
    // Closing restores no window here.
    #[napi]
    pub fn forget_raise(&self) {}
    // `to` is the window the input is meant for; a window id that cannot be read is nobody.
    #[napi]
    pub fn mouse(
        &self,
        kind: String,
        point: Point,
        button: String,
        _count: u32,
        to: Option<String>,
    ) -> Result<()> {
        self.x()?.mouse(&kind, point, &button, window_id(to))
    }
    #[napi]
    pub fn key(&self, key: String, down: bool, to: Option<String>) -> Result<()> {
        self.x()?.key(&key, down, window_id(to))
    }
    #[napi]
    pub fn type_text(&self, text: String, to: Option<String>) -> Result<()> {
        // A paste that is not read is an error, so even one character leaves a slow program time to read it.
        self.display(deadline(1600. + text.len() as f64 * 50.))?
            .type_text(&text, window_id(to))
    }
    #[napi]
    pub fn wheel(&self, point: Point, dx: f64, dy: f64, to: Option<String>) -> Result<()> {
        self.x()?.wheel(point, dx, dy, window_id(to))
    }
    #[napi]
    pub fn capture(&self, window: String) -> Result<Option<Frame>> {
        Ok(self.x()?.capture(&window))
    }
    #[napi]
    pub fn next_frame(&self, window: String, after: f64, wait_ms: f64) -> Result<Option<Frame>> {
        let end = deadline(wait_ms);
        let x = self.display(end)?;
        while Instant::now() < end {
            if now() > after {
                if let Some(f) = x.capture(&window) {
                    return Ok(Some(f));
                }
            }
            std::thread::sleep(
                end.saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(4)),
            );
        }
        Ok(None)
    }
    #[napi]
    pub fn close(&mut self) {
        self.x.take();
        self.spi.close();
    }
}
