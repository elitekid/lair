use super::{Node, Point, Range, Rect, Snapshot, WindowInfo, deadline};
use async_io::{Timer, block_on};
use futures_lite::future::or;
use futures_util::{future::join_all, join};
use napi::{Error, Result};
use serde::{Serialize, de::DeserializeOwned};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    time::{Duration, Instant},
};
use zbus::{
    Connection,
    connection::Builder,
    zvariant::{OwnedObjectPath, OwnedValue, Type, Value},
};

const ACCESS: &str = "org.a11y.atspi.Accessible";
const COMPONENT: &str = "org.a11y.atspi.Component";
const ACTION: &str = "org.a11y.atspi.Action";
const EDIT: &str = "org.a11y.atspi.EditableText";
const TEXT: &str = "org.a11y.atspi.Text";
const VALUE: &str = "org.a11y.atspi.Value";
const SELECTION: &str = "org.a11y.atspi.Selection";
const TABLE: &str = "org.a11y.atspi.Table";
const PROPS: &str = "org.freedesktop.DBus.Properties";
const ROOT: &str = "/org/a11y/atspi/accessible/root";
type Object = (String, OwnedObjectPath);
type Props = HashMap<String, OwnedValue>;
type Attributes = HashMap<String, String>;
type Actions = Vec<(String, String, String)>;

fn wait<T>(end: Instant, f: impl Future<Output = T>) -> Option<T> {
    if Instant::now() >= end {
        return None;
    }
    block_on(or(
        async {
            Timer::at(end).await;
            None
        },
        async { Some(f.await) },
    ))
}

async fn connect() -> Option<Connection> {
    if let Ok(address) = std::env::var("AT_SPI_BUS_ADDRESS") {
        if !address.is_empty() {
            return Builder::address(address.as_str())
                .ok()?
                .method_timeout(Duration::from_millis(450))
                .build()
                .await
                .ok();
        }
    }
    let session = Connection::session().await.ok()?;
    // Programs built on Chromium build their tree only while this is on, and only if it was on when they started.
    // Screen readers turn it on the same way; it stays on, so that programs started later can be read too.
    let _ = session
        .call_method(
            Some("org.a11y.Bus"),
            "/org/a11y/bus",
            Some(PROPS),
            "Set",
            &("org.a11y.Status", "IsEnabled", Value::from(true)),
        )
        .await;
    let address: String = session
        .call_method(
            Some("org.a11y.Bus"),
            "/org/a11y/bus",
            Some("org.a11y.Bus"),
            "GetAddress",
            &(),
        )
        .await
        .ok()?
        .body()
        .deserialize()
        .ok()?;
    Builder::address(address.as_str())
        .ok()?
        .method_timeout(Duration::from_millis(450))
        .build()
        .await
        .ok()
}

async fn call<T: DeserializeOwned + Type>(
    c: &Connection,
    o: &Object,
    iface: &str,
    method: &str,
    args: impl Serialize + Type,
) -> Option<T> {
    c.call_method(Some(o.0.as_str()), o.1.as_str(), Some(iface), method, &args)
        .await
        .ok()?
        .body()
        .deserialize()
        .ok()
}
async fn property<T: TryFrom<OwnedValue>>(
    c: &Connection,
    o: &Object,
    iface: &str,
    name: &str,
) -> Option<T> {
    call::<OwnedValue>(c, o, PROPS, "Get", (iface, name))
        .await?
        .try_into()
        .ok()
}
async fn children(c: &Connection, o: &Object) -> Option<Vec<Object>> {
    let mut children: Vec<Object> = call(c, o, ACCESS, "GetChildren", ()).await?;
    for child in &mut children {
        if child.0.is_empty() {
            child.0.clone_from(&o.0)
        }
    }
    Some(children)
}
/// `coords` is the AT-SPI coordinate type: 0 for the screen, 1 for the window.
async fn rect(c: &Connection, o: &Object, coords: u32) -> Option<Rect> {
    let (x, y, w, h) = call::<(i32, i32, i32, i32)>(c, o, COMPONENT, "GetExtents", coords).await?;
    Some(Rect { x, y, w, h })
}
fn valid(o: &Object) -> bool {
    o.1.as_str() != "/org/a11y/atspi/null" && o.1.as_str() != "/"
}
fn state(words: &[u32], bit: usize) -> bool {
    words
        .get(bit / 32)
        .is_some_and(|v| v & (1 << (bit % 32)) != 0)
}

/// The object and what lies around it, innermost first. Empty bus names are filled in, as `children` does.
async fn chain(c: &Connection, o: &Object) -> Vec<Object> {
    let mut chain = vec![o.clone()];
    for _ in 0..64 {
        let at = &chain[chain.len() - 1];
        let Some(mut up) = property::<Object>(c, at, ACCESS, "Parent").await.filter(valid) else {
            break;
        };
        if up.0.is_empty() {
            up.0.clone_from(&at.0)
        }
        if chain.contains(&up) {
            break;
        }
        chain.push(up);
    }
    chain
}

/// Whether what a web page has at a point is the element `around` starts with, lies in it or around it, or
/// is its label.
async fn met(
    c: &Connection,
    page: &Object,
    (x, y): (i32, i32),
    coords: u32,
    around: &[Object],
    labels: &[Object],
) -> Option<bool> {
    // Chromium answers with what it last found and asks the page behind that answer, so only a later call
    // tells what is there now.
    hit(c, page, x, y, coords).await?;
    for _ in 0..2 {
        Timer::after(Duration::from_millis(40)).await;
        let found = hit(c, page, x, y, coords).await?;
        let up = chain(c, &found).await;
        if around.contains(&found)
            || up.contains(&around[0])
            || labels.iter().any(|label| up.contains(label))
        {
            return Some(true);
        }
    }
    Some(false)
}

/// The innermost object a web page reports at a point, asked from the page itself.
async fn hit(c: &Connection, page: &Object, x: i32, y: i32, coords: u32) -> Option<Object> {
    let mut path = vec![page.clone()];
    for _ in 0..64 {
        let at = &path[path.len() - 1];
        let next =
            call::<Object>(c, at, COMPONENT, "GetAccessibleAtPoint", (x, y, coords)).await;
        let Some(mut next) = next.filter(valid) else {
            break;
        };
        if next.0.is_empty() {
            next.0.clone_from(&at.0)
        }
        if path.contains(&next) {
            break;
        }
        path.push(next);
    }
    path.pop()
}

#[derive(Clone, Copy)]
struct Geometry {
    x: i32,
    y: i32,
    scale: f64,
    coords: u32,
}
impl Geometry {
    fn new(actual: Rect, reported: Rect) -> Self {
        // GTK4 cannot know where its window is and answers (0,0) for SCREEN, for elements too. Such a
        // window is asked for WINDOW coordinates, which are moved to where the X server has it.
        let mut scale = 1.;
        if reported.w > 0 && reported.h > 0 {
            let s = (actual.w as f64 / reported.w as f64).round();
            if (2.0..=4.0).contains(&s) && (reported.h as f64 * s - actual.h as f64).abs() < 4. {
                scale = s
            }
        }
        let relative = reported.x == 0 && reported.y == 0;
        Self {
            x: if relative { actual.x } else { 0 },
            y: if relative { actual.y } else { 0 },
            scale,
            coords: u32::from(relative),
        }
    }
    fn desktop(self, r: Rect) -> Rect {
        if r.x.unsigned_abs() > 1_000_000 || r.y.unsigned_abs() > 1_000_000 {
            return Rect::default();
        }
        let scale = |v: i32| (v as f64 * self.scale).round() as i32;
        Rect {
            x: self.x + scale(r.x),
            y: self.y + scale(r.y),
            w: scale(r.w.max(0)),
            h: scale(r.h.max(0)),
        }
    }
}

/// `shown` is the window of `w` without its shadow, where WINDOW coordinates start.
async fn window(c: &Connection, w: &WindowInfo, shown: Rect) -> Option<(Object, Geometry)> {
    let registry = (
        "org.a11y.atspi.Registry".into(),
        OwnedObjectPath::try_from(ROOT).ok()?,
    );
    let apps = children(c, &registry).await?;
    let bus = (
        "org.freedesktop.DBus".into(),
        OwnedObjectPath::try_from("/org/freedesktop/DBus").ok()?,
    );
    let pids = join_all(apps.iter().map(|app| {
        call::<u32>(
            c,
            &bus,
            "org.freedesktop.DBus",
            "GetConnectionUnixProcessID",
            app.0.as_str(),
        )
    }))
    .await;
    let mut candidates = Vec::new();
    for (app, pid) in apps.iter().zip(pids) {
        if pid == Some(w.pid) {
            candidates.extend(children(c, app).await?)
        }
    }
    let descriptions = join_all(candidates.iter().map(|o| async move {
        join!(
            property::<String>(c, o, ACCESS, "Name"),
            rect(c, o, 0),
            call::<String>(c, o, ACCESS, "GetRoleName", ())
        )
    }))
    .await;
    candidates
        .into_iter()
        .zip(descriptions)
        .filter_map(|(o, (name, r, role))| {
            let r = r.unwrap_or_default();
            let title = !w.title.is_empty() && name.as_ref() == Some(&w.title);
            let size = r.w.abs_diff(w.rect.w) < 5 && r.h.abs_diff(w.rect.h) < 5;
            let position = r.x.abs_diff(w.rect.x) < 5 && r.y.abs_diff(w.rect.y) < 5;
            let menu = matches!(role.as_deref(), Some("popup menu" | "menu" | "tool tip"));
            if w.popup
                && !title
                && !menu
                && (!(size && position) || name.as_ref().is_some_and(|s| !s.is_empty()))
            {
                return None;
            }
            // A window with another name, size and place is another window. A GTK file dialog inside Electron is
            // not on the accessibility bus, and reading the window behind it instead would press things there.
            // A scaled desktop has programs that report a smaller size, and Qt adds the program name to the title bar only.
            let other = !w.title.is_empty()
                && name.as_ref().is_some_and(|n| {
                    !n.is_empty() && *n != w.title && !w.title.strip_prefix(n.as_str()).is_some_and(|rest| rest.starts_with(" \u{2014} "))
                });
            let size_or_scaled = size || Geometry::new(w.rect, r).scale != 1.;
            if !w.popup && (menu || !size_or_scaled && !position && (other || !title && role.is_none())) {
                return None;
            }
            let score = (title as u8) * 8
                + (size as u8) * 4
                + (position as u8) * 2
                + (menu == w.popup) as u8;
            let actual = if r.x == 0 && r.y == 0 { shown } else { w.rect };
            Some((score, o, Geometry::new(actual, r)))
        })
        .max_by_key(|r| r.0)
        .map(|(_, o, g)| (o, g))
}

fn role(
    raw: &str,
    states: &[u32],
    attrs: &Attributes,
    editable: bool,
    in_menu: bool,
) -> &'static str {
    let attr = |k: &str| attrs.get(k).map(String::as_str).unwrap_or("");
    if attr("xml-roles") == "switch" {
        return "Switch";
    }
    match raw {
        "frame" | "window" | "internal frame" | "desktop frame" => "Window",
        "alert" | "dialog" | "file chooser" | "color chooser" | "font chooser" => "Dialog",
        "sheet" => "Sheet",
        "push button" | "button" if state(states, 42) => "MenuButton",
        "push button" | "button" | "toggle button" | "arrow" => "Button",
        "check box" => "CheckBox",
        "radio button" => "RadioButton",
        "switch" => "Switch",
        "password text" => "SecureTextField",
        "entry" | "text" | "editbar" | "autocomplete"
            if attr("type") == "search" || attr("xml-roles") == "searchbox" =>
        {
            "SearchField"
        }
        "entry" | "text" | "editbar" | "autocomplete" if state(states, 17) => "TextArea",
        "text" if !editable && !state(states, 11) => "StaticText",
        "entry" | "text" | "editbar" | "autocomplete" => "TextField",
        "combo box" if editable => "ComboBox",
        "combo box" => "PopUpButton",
        "push button menu" | "menu button" => "MenuButton",
        "menu bar" => "MenuBar",
        "menu" | "popup menu" | "pop up menu" => "Menu",
        "menu item" | "check menu item" | "radio menu item" | "tearoff menu item" => "MenuItem",
        "list item" if in_menu => "MenuItem",
        "link" => "Link",
        "slider" | "dial" => "Slider",
        "image" | "icon" | "canvas" | "drawing area" | "image map" | "desktop icon" => "Image",
        "table cell" | "cell" => "Cell",
        "table row" | "tree item" | "list item" | "row header" | "table row header" => "Row",
        "column header" | "table column header" => "Column",
        "list" | "list box" | "description list" => "List",
        "table" | "document spreadsheet" => "Table",
        "tree" | "tree table" => "Outline",
        "page tab" => "Tab",
        "page tab list" => "TabGroup",
        "tool bar" => "Toolbar",
        "scroll pane" | "viewport" => "ScrollArea",
        "scroll bar" => "ScrollBar",
        "separator" | "split pane" => "Splitter",
        "heading" => "Heading",
        "label" | "accelerator label" | "static" | "static text" | "paragraph" | "caption"
        | "status bar" | "tool tip" => "StaticText",
        "document web" | "html container" | "document frame" => "WebArea",
        "document text" | "terminal" => "TextArea",
        "date editor" | "calendar" => "DateField",
        "spin button" => "Incrementor",
        "progress bar" | "level bar" => "ProgressIndicator",
        "grouping" | "panel" | "root pane" | "layered pane" | "filler" | "section" | "form"
        | "landmark" | "article" | "embedded" | "page" | "header" | "footer" => "Group",
        _ => "Unknown",
    }
}

/// A spreadsheet names every cell there could be as a child, and a program asked for them all stops answering.
const ENDLESS: i32 = 100_000;

/// The cells of such a table that are in view, as far as they are used and a little past that for writing.
async fn in_view(c: &Connection, o: &Object, coords: u32) -> Option<Vec<Object>> {
    let (x, y, w, h) = call::<(i32, i32, i32, i32)>(c, o, COMPONENT, "GetExtents", coords).await?;
    let mut ends = Vec::new();
    for (px, py) in [(x + 2, y + 2), (x + w - 3, y + h - 3)] {
        let at = (px, py, coords);
        let cell = call::<Object>(c, o, COMPONENT, "GetAccessibleAtPoint", at).await;
        let Some(cell) = cell.filter(valid) else {
            continue;
        };
        let index = call::<i32>(c, &cell, ACCESS, "GetIndexInParent", ()).await?;
        let row = call::<i32>(c, o, TABLE, "GetRowAtIndex", index).await?;
        let column = call::<i32>(c, o, TABLE, "GetColumnAtIndex", index).await?;
        ends.push((row, column));
    }
    let first = *ends.first()?;
    // Nothing lies at the far corner when the table ends before it.
    let last = ends.get(1).copied().unwrap_or((first.0 + 39, first.1 + 19));
    let mut places = Vec::new();
    for row in first.0..=last.0.min(first.0 + 59) {
        for column in first.1..=last.1.min(first.1 + 29) {
            places.push((row, column));
        }
    }
    let mut cells = Vec::new();
    // The last row and column in view that hold something.
    let mut used = (first.0 + 7, first.1 + 3);
    for batch in places.chunks(32) {
        let found = join_all(
            batch
                .iter()
                .map(|at| call::<Object>(c, o, TABLE, "GetAccessibleAt", *at)),
        )
        .await;
        let found: Vec<_> = batch
            .iter()
            .zip(found)
            .filter_map(|(at, cell)| {
                let mut cell = cell.filter(valid)?;
                if cell.0.is_empty() {
                    cell.0.clone_from(&o.0)
                }
                Some((*at, cell))
            })
            .collect();
        let texts = join_all(
            found
                .iter()
                .map(|(_, cell)| call::<String>(c, cell, TEXT, "GetText", (0i32, -1i32))),
        )
        .await;
        for ((at, cell), text) in found.into_iter().zip(texts) {
            if text.is_some_and(|t| !t.is_empty()) {
                used = (used.0.max(at.0), used.1.max(at.1));
            }
            cells.push((at, cell));
        }
    }
    Some(
        cells
            .into_iter()
            .filter(|(at, _)| at.0 <= used.0 + 2 && at.1 <= used.1 + 1)
            .map(|(_, cell)| cell)
            .collect(),
    )
}

/// A sheet shows hundreds of cells, so each is read with only what a cell can tell.
async fn read_cell(c: &Connection, h: &Handle) -> Option<(Node, Vec<Object>, bool, bool)> {
    let o = &h.obj;
    let (name, states, bounds, text) = join!(
        property::<String>(c, o, ACCESS, "Name"),
        call::<Vec<u32>>(c, o, ACCESS, "GetState", ()),
        rect(c, o, h.geo.coords),
        call::<String>(c, o, TEXT, "GetText", (0i32, -1i32))
    );
    let states = states?;
    let has = |n| state(&states, n);
    if has(6) {
        return None;
    }
    let bounds = h.geo.desktop(bounds.unwrap_or_default());
    let hidden = !has(25) || bounds.w == 0 || bounds.h == 0;
    let flags = [
        has(8),
        has(12),
        has(23),
        hidden,
        false,
        false,
        false,
        false,
        has(22),
        has(9) || has(42),
        has(10),
        false,
        false,
        has(7),
        false,
    ]
    .into_iter()
    .enumerate()
    .fold(0u32, |v, (i, on)| v | ((on as u32) << i));
    let whole = name.is_some() && text.is_some();
    let node = Node {
        id: 0,
        key: format!("{}{}", o.0, o.1),
        parent: h.parent,
        depth: h.depth,
        role: "Cell".into(),
        name: name.unwrap_or_default(),
        value: text.unwrap_or_default(),
        auto_id: "sheet-cell".into(),
        rect: bounds,
        flags,
    };
    Some((node, Vec::new(), whole, false))
}

#[derive(Clone)]
struct Handle {
    obj: Object,
    geo: Geometry,
    parent: i32,
    depth: u32,
    in_menu: bool,
    secret: bool,
    cell: bool,
}

async fn chosen(c: &Connection, o: &Object) -> Option<String> {
    let menu = children(c, o).await?.into_iter().next()?;
    for item in children(c, &menu).await? {
        let states = call::<Vec<u32>>(c, &item, ACCESS, "GetState", ()).await;
        if states.is_some_and(|s| state(&s, 23)) {
            return property(c, &item, ACCESS, "Name").await;
        }
    }
    None
}

async fn selected(c: &Connection, o: &Object) -> Option<String> {
    let item = call::<Object>(c, o, SELECTION, "GetSelectedChild", (0i32,)).await.filter(valid)?;
    property(c, &item, ACCESS, "Name").await
}

async fn read(c: &Connection, h: &Handle, tree: bool) -> Option<(Node, Vec<Object>, bool, bool)> {
    if h.cell {
        return read_cell(c, h).await;
    }
    let o = &h.obj;
    let (props, raw, states, interfaces, attrs, bounds) = join!(
        call::<Props>(c, o, PROPS, "GetAll", ACCESS),
        call::<String>(c, o, ACCESS, "GetRoleName", ()),
        call::<Vec<u32>>(c, o, ACCESS, "GetState", ()),
        call::<Vec<String>>(c, o, ACCESS, "GetInterfaces", ()),
        call::<Attributes>(c, o, ACCESS, "GetAttributes", ()),
        rect(c, o, h.geo.coords)
    );
    let states = states?;
    let has = |n| state(&states, n);
    if has(6) {
        return None;
    }
    let raw = raw?.to_lowercase();
    let interfaces = interfaces.unwrap_or_default();
    let supports = |iface: &str| interfaces.iter().any(|s| s == iface);
    let attrs = attrs.unwrap_or_default();
    let mut props = props.unwrap_or_default();
    let name = match props.remove("Name").and_then(|v| String::try_from(v).ok()) {
        Some(s) => Some(s),
        None => property(c, o, ACCESS, "Name").await,
    };
    let named = name.is_some();
    let mut name = name.unwrap_or_default();
    let editable = has(7) && !has(43);
    let role = role(&raw, &states, &attrs, editable, h.in_menu);
    let secret = role == "SecureTextField";
    let toggle =
        matches!(role, "Switch" | "CheckBox" | "RadioButton") || has(41) || raw == "toggle button";
    let range = supports(VALUE);
    let can_set = editable && supports(EDIT) || range && !has(43) && role != "ProgressIndicator";
    let bounds = h.geo.desktop(bounds.unwrap_or_default());
    let count = props
        .remove("ChildCount")
        .and_then(|v| i32::try_from(v).ok());
    let endless = count.is_some_and(|n| n > ENDLESS) && supports(TABLE);
    let (kids, actions, text, number) = join!(
        async {
            if tree && endless {
                in_view(c, o, h.geo.coords).await
            } else if tree && count != Some(0) {
                children(c, o).await
            } else {
                Some(vec![])
            }
        },
        async {
            if supports(ACTION) {
                call::<Actions>(c, o, ACTION, "GetActions", ()).await
            } else {
                None
            }
        },
        async {
            if secret {
                return property::<i32>(c, o, TEXT, "CharacterCount")
                    .await
                    .map(|n| "•".repeat(n.clamp(0, 256) as usize));
            }
            if supports(TEXT)
                && (editable
                    || matches!(
                        role,
                        "TextArea" | "TextField" | "SearchField" | "ComboBox" | "PopUpButton"
                    )
                    || name.is_empty() && role == "StaticText")
            {
                call::<String>(c, o, TEXT, "GetText", (0i32, -1i32)).await
            } else {
                None
            }
        },
        async {
            if range {
                property::<f64>(c, o, VALUE, "CurrentValue").await
            } else {
                None
            }
        }
    );
    // Chromium gives the value of a select only as a child object: the name of the chosen option is it.
    // A GTK combo box has no text at all and tells the chosen option as its selection.
    let text = match text {
        None if role == "PopUpButton" && supports(SELECTION) => selected(c, o).await,
        Some(t) if role == "PopUpButton" && !t.is_empty() && t.chars().all(|c| c == '\u{fffc}') => {
            Some(chosen(c, o).await.unwrap_or_default())
        }
        other => other,
    };
    let whole = named
        && (!supports(TEXT) || secret || !editable || text.is_some())
        && kids
            .as_ref()
            .is_some_and(|v| !tree || count.is_none_or(|n| n < 0 || n as usize == v.len()));
    let checked = has(4) || toggle && has(20);
    // A part of a date or time field says what it shows in its value text, where Firefox gives the number 0 even
    // when it is filled. While blank, Firefox leaves that text empty and Chromium writes an unpadded 0 beside the
    // placeholder, and the number 0 alone would read as midnight.
    let part = attrs.get("valuetext").filter(|_| role == "Incrementor").map(|shown| {
        let blank = shown.is_empty() || shown == "0" && number == Some(0.0) && attrs.contains_key("placeholder");
        if blank { "blank".into() } else { shown.clone() }
    });
    let mut value = if toggle {
        if checked { "1".into() } else { "0".into() }
    } else if let Some(shown) = part {
        shown
    } else if let Some(v) = number.filter(|_| !secret) {
        v.to_string()
    } else {
        text.unwrap_or_default()
    };
    if name.is_empty() && role == "StaticText" {
        name = std::mem::take(&mut value)
    }
    if name.is_empty() {
        name = attrs.get("placeholder-text").cloned().unwrap_or_default()
    }
    let mut auto_id = match props.remove("AccessibleId") {
        Some(v) => String::try_from(v).unwrap_or_default(),
        None if count.is_none() => property(c, o, ACCESS, "AccessibleId")
            .await
            .unwrap_or_default(),
        _ => String::new(),
    };
    if auto_id.is_empty() {
        auto_id = ["accessible-id", "id", "gtk-builder-name", "class"]
            .iter()
            .find_map(|k| {
                attrs
                    .get(*k)
                    .filter(|s| *k != "class" || s.starts_with("GtkFileChooser"))
            })
            .cloned()
            .unwrap_or_default();
    }
    if endless {
        auto_id = "sheet".into()
    }
    if raw == "file chooser" && auto_id.is_empty() {
        auto_id = "GtkFileChooserDialog".into()
    }
    if attrs.values().any(|v| v == "GtkFileChooserEntry") {
        auto_id = "GtkFileChooserEntry".into();
    }
    if role == "Button" && auto_id.is_empty() {
        if let Some(id) = attrs
            .get("response-id")
            .filter(|id| matches!(id.as_str(), "-3" | "-5"))
        {
            auto_id = id.clone();
        }
    }
    let flags = [
        has(8),
        has(12),
        has(23),
        !has(25) || bounds.w == 0 || bounds.h == 0,
        actions.is_some_and(|v| !v.is_empty()),
        can_set,
        toggle,
        checked,
        has(22),
        has(9) || has(42),
        has(10),
        matches!(role, "ScrollArea" | "ScrollBar"),
        range,
        editable,
        secret,
    ]
    .into_iter()
    .enumerate()
    .fold(0u32, |v, (i, on)| v | ((on as u32) << i));
    let node = Node {
        id: 0,
        key: format!("{}{}", o.0, o.1),
        parent: h.parent,
        depth: h.depth,
        role: role.into(),
        name,
        value,
        auto_id,
        rect: bounds,
        flags,
    };
    Some((node, kids.unwrap_or_default(), whole, has(39)))
}

pub struct Spi {
    bus: Option<Connection>,
    handles: HashMap<i32, Handle>,
    next: i32,
}
impl Spi {
    pub fn new() -> Self {
        Self {
            bus: wait(deadline(1200.), connect()).flatten(),
            handles: HashMap::new(),
            next: 1,
        }
    }
    pub fn close(&mut self) {
        self.handles.clear();
        self.bus.take();
    }
    pub fn release(&mut self, keep: Vec<i32>) {
        let ids: HashSet<_> = keep.into_iter().collect();
        self.handles.retain(|i, _| ids.contains(i))
    }
    fn hold(&mut self, mut h: Handle, n: &mut Node) {
        n.id = self.next;
        self.next = self.next.checked_add(1).unwrap_or(1);
        h.secret = n.flags & 16384 != 0;
        self.handles.insert(n.id, h);
    }
    fn get(&self, id: i32) -> Option<(&Connection, &Handle)> {
        Some((self.bus.as_ref()?, self.handles.get(&id)?))
    }
    pub fn snapshot(
        &mut self,
        w: &WindowInfo,
        shown: Rect,
        limit: usize,
        end: Instant,
    ) -> Snapshot {
        let mut result = Snapshot::default();
        if self.bus.as_ref().is_none_or(Connection::is_closed) {
            self.bus = wait(end, connect()).flatten();
        }
        let Some(c) = self.bus.clone() else {
            return result;
        };
        let mut default_button = None;
        let complete = wait(end, async {
            let (root, geo) = window(&c, w, shown).await?;
            let mut stack = vec![Handle {
                obj: root,
                geo,
                parent: -1,
                depth: 0,
                in_menu: false,
                secret: false,
                cell: false,
            }];
            let mut seen = HashSet::new();
            let mut ready = HashMap::new();
            let mut whole = true;
            // Prefetch siblings across D-Bus, then consume the stack in preorder.
            // Preserve the completed prefix even when the deadline cancels a batch.
            // What closed menus hold comes last: an office suite lists a thousand items there, and the
            // document behind them would not be reached in time.
            let mut later = Vec::new();
            loop {
                if stack.is_empty() {
                    stack = std::mem::take(&mut later);
                }
                let Some(h) = stack.pop() else {
                    break;
                };
                if result.nodes.len() == limit || Instant::now() >= end {
                    return Some(false);
                }
                if !valid(&h.obj) || !seen.insert(h.obj.clone()) {
                    whole = false;
                    continue;
                }
                if !ready.contains_key(&h.obj) {
                    let batch = std::iter::once(&h)
                        .chain(stack.iter().rev())
                        .filter(|h| !ready.contains_key(&h.obj))
                        .take((limit - result.nodes.len()).min(16));
                    let values = join_all(
                        batch.map(|item| async { (item.obj.clone(), read(&c, item, true).await) }),
                    )
                    .await;
                    ready.extend(values);
                }
                let Some((mut n, kids, full, is_default)) = ready.remove(&h.obj).flatten() else {
                    whole = false;
                    continue;
                };
                whole &= full;
                if h.depth == 0 && w.dialog && n.role == "Window" {
                    n.role = "Dialog".into()
                }
                let in_menu =
                    h.in_menu || matches!(n.role.as_str(), "Menu" | "PopUpButton" | "MenuButton");
                if is_default && n.role == "Button" {
                    default_button = Some(result.nodes.len());
                }
                self.hold(h, &mut n);
                let remaining = limit - result.nodes.len() - 1;
                if kids.len() > remaining {
                    whole = false
                }
                let shut = n.role == "Menu"
                    && n.flags & (2 | 4) == 0 // not focused or selected
                    && result.nodes.iter().any(|p| p.id == n.parent && p.role == "MenuBar");
                let next = if shut { &mut later } else { &mut stack };
                next.extend(kids.into_iter().take(remaining).rev().map(|obj| Handle {
                    obj,
                    geo,
                    parent: n.id,
                    depth: n.depth + 1,
                    in_menu,
                    secret: false,
                    cell: n.auto_id == "sheet",
                }));
                result.nodes.push(n);
            }
            Some(whole)
        });
        // GtkBuilder IDs may be absent. Use the chooser's default action and focused entry,
        // independent of the translated button labels.
        if result.nodes.iter().any(|n| {
            matches!(
                n.auto_id.as_str(),
                "GtkFileChooserWidget"
                    | "GtkFileChooserDialog"
                    | "file_chooser"
                    | "file_list"
                    | "GtkFileChooserEntry"
                    | "location_entry"
                    | "name_entry"
                    | "filename_entry"
            )
        }) {
            if let Some(i) = default_button.filter(|&i| i < result.nodes.len()) {
                let button = &mut result.nodes[i];
                if button.auto_id.is_empty() {
                    button.auto_id = "accept_button".into()
                }
            }
            for n in &mut result.nodes {
                if n.role == "TextField" && n.flags & 2 != 0 && n.auto_id.is_empty() {
                    n.auto_id = "GtkFileChooserEntry".into()
                }
            }
        }
        result.whole = complete == Some(Some(true)) && Instant::now() <= end;
        result
    }
    pub fn node(&self, id: i32) -> Option<Node> {
        let (c, h) = self.get(id)?;
        let (mut n, _, _, _) = wait(deadline(320.), read(c, h, false))??;
        n.id = id;
        Some(n)
    }
    pub fn focused(&mut self, w: &WindowInfo, shown: Rect) -> Option<Node> {
        let c = self.bus.clone()?;
        // Chromium can draw a toolbar button as a page of its own, which goes on saying it has the focus beside the
        // field that has it. An unnamed box that takes no text counts only when nothing else claims the focus.
        let mut boxed = None;
        let found = wait(deadline(350.), async {
            let (root, geo) = window(&c, w, shown).await?;
            let mut stack = vec![(root, 0)];
            let mut seen = HashSet::new();
            while !stack.is_empty() && seen.len() < 5000 {
                let batch = stack.split_off(stack.len().saturating_sub(32));
                let values = join_all(batch.iter().map(|(o, _)| async {
                    let states = call::<Vec<u32>>(&c, o, ACCESS, "GetState", ()).await;
                    let managed = states.as_ref().is_some_and(|s| state(s, 31));
                    let endless = managed
                        && property::<i32>(&c, o, ACCESS, "ChildCount")
                            .await
                            .is_some_and(|n| n > ENDLESS);
                    let kids = if endless {
                        in_view(&c, o, geo.coords).await
                    } else {
                        children(&c, o).await
                    };
                    (states, kids)
                }))
                .await;
                for ((obj, depth), (states, kids)) in batch.into_iter().zip(values) {
                    if !seen.insert(obj.clone()) {
                        continue;
                    }
                    if states.as_ref().is_some_and(|s| state(s, 12)) && depth > 0 {
                        let h = Handle {
                            obj: obj.clone(),
                            geo,
                            parent: -1,
                            depth,
                            in_menu: false,
                            secret: false,
                            cell: false,
                        };
                        let (n, _, _, _) = read(&c, &h, false).await?;
                        let editable = states.as_ref().is_some_and(|s| state(s, 7));
                        if n.role != "Group" || !n.name.is_empty() || editable {
                            return Some((h, n));
                        }
                        boxed.get_or_insert((h, n));
                    }
                    stack.extend(
                        kids.unwrap_or_default()
                            .into_iter()
                            .rev()
                            .map(|o| (o, depth + 1)),
                    );
                }
            }
            None
        });
        let (h, mut node) = found.flatten().or(boxed)?;
        self.hold(h, &mut node);
        Some(node)
    }
    pub fn at(&mut self, w: &WindowInfo, shown: Rect, p: Point) -> Option<Node> {
        let c = self.bus.clone()?;
        let (h, mut n) = wait(deadline(300.), async {
            let (mut obj, geo) = window(&c, w, shown).await?;
            let x = ((p.x - geo.x as f64) / geo.scale).round() as i32;
            let y = ((p.y - geo.y as f64) / geo.scale).round() as i32;
            let mut path = Vec::new();
            for _ in 0..64 {
                let child = call::<Object>(
                    &c,
                    &obj,
                    COMPONENT,
                    "GetAccessibleAtPoint",
                    (x, y, geo.coords),
                )
                .await;
                path.push(obj);
                let Some(mut o) = child.filter(valid) else {
                    break;
                };
                if o.0.is_empty() {
                    o.0 = path.last()?.0.clone()
                }
                if path.contains(&o) {
                    break;
                }
                obj = o;
            }
            // Toolkits may hit the label inside an actionable control.
            let mut leaf = None;
            while let Some(obj) = path.pop() {
                let h = Handle {
                    obj,
                    geo,
                    parent: -1,
                    depth: path.len() as u32,
                    in_menu: false,
                    secret: false,
                    cell: false,
                };
                let (n, _, _, _) = read(&c, &h, false).await?;
                if n.flags & (16 | 8192) != 0 {
                    return Some((h, n));
                }
                if leaf.is_none() {
                    leaf = Some((h, n))
                }
                if path.len() + 4 < leaf.as_ref()?.0.depth as usize {
                    break;
                }
            }
            leaf
        })??;
        self.hold(h, &mut n);
        Some(n)
    }
    pub fn focus(&self, id: i32) -> bool {
        let Some((c, h)) = self.get(id) else {
            return false;
        };
        wait(deadline(320.), call(c, &h.obj, COMPONENT, "GrabFocus", ())) == Some(Some(true))
    }
    pub fn scroll(&self, id: i32) -> bool {
        let Some((c, h)) = self.get(id) else {
            return false;
        };
        wait(deadline(320.), call(c, &h.obj, COMPONENT, "ScrollTo", 6u32)) == Some(Some(true))
    }
    /// Whether an element of a web page is out of a person's reach: something else of the page lies over the
    /// middle of what shows of it, also once it was scrolled into view. With `at`, only what lies at that point
    /// is asked and nothing is scrolled. False when that cannot be told.
    pub fn covered(&self, id: i32, at: Option<Point>) -> bool {
        let Some((c, h)) = self.get(id) else {
            return false;
        };
        let coords = h.geo.coords;
        wait(deadline(3_000.), async {
            let around = chain(c, &h.obj).await;
            // The outermost page: a box of the outer page can lie over a frame.
            let mut page = None;
            for o in around.iter().rev() {
                if call::<String>(c, o, ACCESS, "GetRoleName", ()).await? == "document web" {
                    page = Some(o);
                    break;
                }
            }
            let page = page?;
            // The open list of a page's drop-down (<select>) is drawn above the page in a window of its own, which
            // the hit test of the page does not see. The items of a closed one are asked like anything else.
            for o in around.iter().skip(1).take(4) {
                if call::<String>(c, o, ACCESS, "GetRoleName", ()).await? == "combo box"
                    && call::<Attributes>(c, o, ACCESS, "GetAttributes", ()).await?.get("tag").is_some_and(|t| t == "select")
                    // 10 is ATSPI_STATE_EXPANDED.
                    && state(&call::<Vec<u32>>(c, o, ACCESS, "GetState", ()).await?, 10)
                {
                    return Some(false);
                }
            }
            let labels =
                call::<Vec<(u32, Vec<Object>)>>(c, &h.obj, ACCESS, "GetRelationSet", ())
                    .await?
                    .into_iter()
                    // 2 is ATSPI_RELATION_LABELLED_BY.
                    .filter(|r| r.0 == 2)
                    .flat_map(|r| r.1)
                    .collect::<Vec<_>>();
            if let Some(p) = at {
                let x = ((p.x - h.geo.x as f64) / h.geo.scale).round() as i32;
                let y = ((p.y - h.geo.y as f64) / h.geo.scale).round() as i32;
                return Some(!met(c, page, (x, y), coords, &around, &labels).await?);
            }
            // As it stands, then scrolled into view, then to the middle of the page: what is only scrolled to
            // an edge can lie under a bar that stays there.
            for step in 0..3 {
                let r = rect(c, &h.obj, coords).await?;
                let view = rect(c, page, coords).await?;
                if step == 1 {
                    call::<bool>(c, &h.obj, COMPONENT, "ScrollTo", 6u32).await;
                } else if step == 2 {
                    let x = view.x + (view.w - r.w).max(0) / 2;
                    let y = view.y + (view.h - r.h).max(0) / 2;
                    call::<bool>(c, &h.obj, COMPONENT, "ScrollToPoint", (coords, x, y)).await;
                }
                let r = if step == 0 {
                    r
                } else {
                    // Where things are can be reported late after a scroll, above all inside a frame.
                    let mut waited = 0;
                    loop {
                        Timer::after(Duration::from_millis(120)).await;
                        waited += 120;
                        let r = rect(c, &h.obj, coords).await?;
                        let seen = r.x < view.x + view.w
                            && r.y < view.y + view.h
                            && r.x + r.w > view.x
                            && r.y + r.h > view.y;
                        if seen || waited >= 720 {
                            break r;
                        }
                    }
                };
                // What is scrolled out of sight may be reported cut down to nothing. An editor keeps a field
                // of a few pixels under its own drawing to take the keys.
                if r.w < 8 || r.h < 8 {
                    if step == 0 {
                        continue;
                    }
                    return Some(false);
                }
                let (left, right) = (r.x.max(view.x), (r.x + r.w).min(view.x + view.w));
                let (top, bottom) = (r.y.max(view.y), (r.y + r.h).min(view.y + view.h));
                if left >= right || top >= bottom {
                    continue;
                }
                let (x, y) = ((left + right) / 2, (top + bottom) / 2);
                if met(c, page, (x, y), coords, &around, &labels).await? {
                    return Some(false);
                }
            }
            Some(true)
        })
        .flatten()
        .unwrap_or(false)
    }
    pub fn invoke(&self, id: i32, expand: Option<bool>) -> Result<bool> {
        let Some((c, h)) = self.get(id) else {
            return Ok(false);
        };
        let o = &h.obj;
        let Some((Some(actions), Some(states), Some(role))) = wait(deadline(220.), async {
            join!(
                call::<Actions>(c, o, ACTION, "GetActions", ()),
                call::<Vec<u32>>(c, o, ACCESS, "GetState", ()),
                call::<String>(c, o, ACCESS, "GetRoleName", ())
            )
        }) else {
            return Ok(false);
        };
        // A panel is what lies around a control. The one around the name box of LibreOffice Calc has an action
        // that succeeds and changes nothing, so a panel is left to the real pointer.
        if !state(&states, 8) || actions.is_empty() || expand.is_none() && role == "panel" {
            return Ok(false);
        }
        let names: &[&str] = if let Some(open) = expand {
            if (state(&states, 9) || state(&states, 10)) && state(&states, 10) == open {
                return Ok(true);
            }
            if open {
                &[
                    "expand",
                    "expand or collapse",
                    "show menu",
                    "open",
                    "toggle",
                    "click",
                    "press",
                ]
            } else {
                &[
                    "collapse",
                    "expand or collapse",
                    "hide menu",
                    "close",
                    "toggle",
                    "click",
                    "press",
                ]
            }
        } else {
            &[
                "click", "press", "activate", "toggle", "open", "select", "jump",
            ]
        };
        let index = names
            .iter()
            .find_map(|name| actions.iter().position(|a| a.0.eq_ignore_ascii_case(name)));
        if expand.is_some() && index.is_none() {
            return Ok(false);
        }
        let index = index.unwrap_or(0) as i32;
        // A modal action may not return until the dialog closes. Never issue a second click.
        match wait(
            deadline(300.),
            c.call_method(
                Some(o.0.as_str()),
                o.1.as_str(),
                Some(ACTION),
                "DoAction",
                &index,
            ),
        ) {
            Some(Ok(reply)) => Ok(reply.body().deserialize::<bool>().unwrap_or(true)),
            None => Ok(true),
            Some(Err(zbus::Error::MethodError(name, _, _)))
                if !name.as_str().ends_with(".NoReply") =>
            {
                Ok(false)
            }
            Some(Err(e)) => Err(Error::from_reason(format!(
                "unconfirmed: AT-SPI action was not acknowledged: {e}"
            ))),
        }
    }
    pub fn text(&self, id: i32, selected: bool) -> Option<String> {
        let (c, h) = self.get(id)?;
        if h.secret {
            return None;
        }
        let o = &h.obj;
        wait(deadline(320.), async {
            let (start, end) = if selected {
                selection(c, o).await??
            } else {
                (0, -1)
            };
            call(c, o, TEXT, "GetText", (start, end)).await
        })?
    }
    pub fn select_text(&self, id: i32, start: u32, len: u32) -> bool {
        let Some((c, h)) = self.get(id) else {
            return false;
        };
        let o = &h.obj;
        wait(deadline(350.), async {
            let (s, count) = join!(
                async {
                    if h.secret {
                        return property::<i32>(c, o, TEXT, "CharacterCount")
                            .await
                            .map(|n| "•".repeat(n.clamp(0, 65536) as usize));
                    }
                    call::<String>(c, o, TEXT, "GetText", (0i32, -1i32)).await
                },
                call::<i32>(c, o, TEXT, "GetNSelections", ())
            );
            let s = s?;
            let a = offset(&s, start)?;
            let b = offset(&s, start.checked_add(len)?)?;
            if a == b {
                return call(c, o, TEXT, "SetCaretOffset", a).await;
            }
            if count? > 0 {
                call(c, o, TEXT, "SetSelection", (0i32, a, b)).await
            } else {
                call(c, o, TEXT, "AddSelection", (a, b)).await
            }
        }) == Some(Some(true))
    }
    pub fn write(&self, id: i32, text: &str, insert: bool) -> Result<bool> {
        let Some((c, h)) = self.get(id) else {
            return Ok(false);
        };
        let o = &h.obj;
        let mut changed = false;
        let result = wait(deadline(400.), async {
            let states = call::<Vec<u32>>(c, o, ACCESS, "GetState", ()).await?;
            if !state(&states, 7) || state(&states, 43) {
                return Some(false);
            }
            if !insert {
                return call(c, o, EDIT, "SetTextContents", text).await;
            }
            let (sel, caret) = join!(selection(c, o), property::<i32>(c, o, TEXT, "CaretOffset"));
            let pos = if let Some((a, b)) = sel? {
                if !call::<bool>(c, o, EDIT, "DeleteText", (a, b)).await? {
                    return Some(false);
                }
                changed = true;
                a
            } else {
                caret.filter(|&n| n >= 0)?
            };
            if text.is_empty() {
                return Some(true);
            }
            // The insert length is in UTF-8 bytes, the caret is in characters.
            if !call::<bool>(c, o, EDIT, "InsertText", (pos, text, text.len() as i32)).await? {
                return Some(false);
            }
            changed = true;
            let _ = call::<bool>(
                c,
                o,
                TEXT,
                "SetCaretOffset",
                pos.saturating_add(text.chars().count() as i32),
            )
            .await;
            Some(true)
        });
        match result {
            Some(Some(true)) => Ok(true),
            Some(_) if !changed => Ok(false),
            _ => Err(Error::from_reason(
                "unconfirmed: AT-SPI text edit was not confirmed",
            )),
        }
    }
    pub fn range(&self, id: i32) -> Option<Range> {
        let (c, h) = self.get(id)?;
        let mut props = wait(
            deadline(320.),
            call::<Props>(c, &h.obj, PROPS, "GetAll", VALUE),
        )??;
        let mut number = |k: &str| f64::try_from(props.remove(k)?).ok();
        Some(Range {
            value: number("CurrentValue")?,
            min: number("MinimumValue")?,
            max: number("MaximumValue")?,
        })
    }
    pub fn set_range(&self, id: i32, value: f64) -> bool {
        let Some((c, h)) = self.get(id) else {
            return false;
        };
        value.is_finite()
            && wait(
                deadline(320.),
                call::<()>(
                    c,
                    &h.obj,
                    PROPS,
                    "Set",
                    (VALUE, "CurrentValue", Value::F64(value)),
                ),
            ) == Some(Some(()))
    }
    pub fn select(&self, ids: &[i32]) -> bool {
        let Some(c) = self.bus.as_ref() else {
            return false;
        };
        wait(deadline(600.), async {
            let mut parent = None;
            let mut indices = HashSet::new();
            for id in ids {
                let mut item = self.handles.get(id)?.obj.clone();
                let mut found = false;
                for _ in 0..6 {
                    let up = property::<Object>(c, &item, ACCESS, "Parent")
                        .await
                        .filter(valid)?;
                    let interfaces =
                        call::<Vec<String>>(c, &up, ACCESS, "GetInterfaces", ()).await?;
                    if interfaces.iter().any(|i| i == SELECTION) {
                        if parent.as_ref().is_some_and(|p| p != &up) {
                            return None;
                        }
                        let index = call::<i32>(c, &item, ACCESS, "GetIndexInParent", ())
                            .await
                            .filter(|&i| i >= 0)?;
                        indices.insert(index);
                        parent = Some(up);
                        found = true;
                        break;
                    }
                    item = up;
                }
                if !found {
                    return None;
                }
            }
            let parent = parent?;
            if !call::<bool>(c, &parent, SELECTION, "ClearSelection", ()).await? {
                return None;
            }
            for &index in &indices {
                if !call::<bool>(c, &parent, SELECTION, "SelectChild", index).await? {
                    return None;
                }
            }
            if property::<i32>(c, &parent, SELECTION, "NSelectedChildren").await?
                != indices.len() as i32
            {
                return None;
            }
            for index in indices {
                if !call::<bool>(c, &parent, SELECTION, "IsChildSelected", index).await? {
                    return None;
                }
            }
            Some(())
        }) == Some(Some(()))
    }
}

async fn selection(c: &Connection, o: &Object) -> Option<Option<(i32, i32)>> {
    if call::<i32>(c, o, TEXT, "GetNSelections", ()).await? == 0 {
        return Some(None);
    }
    let (a, b) = call::<(i32, i32)>(c, o, TEXT, "GetSelection", 0i32).await?;
    Some((a != b && a >= 0 && b >= 0).then_some((a.min(b), a.max(b))))
}

// JavaScript indexes UTF-16 code units. AT-SPI indexes Unicode scalar values.
fn offset(text: &str, mut units: u32) -> Option<i32> {
    let mut n = 0;
    for ch in text.chars() {
        if units == 0 {
            break;
        }
        units = units.checked_sub(ch.len_utf16() as u32)?;
        n += 1;
    }
    (units == 0).then_some(n)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_offsets_and_relative_pixels() {
        let text = "A😊한글";
        assert_eq!(offset(text, 2), None);
        assert_eq!(offset(text, 3), Some(2));
        assert_eq!(offset(text, 5), Some(4));
        assert_eq!(offset(text, 6), None);
        let geo = Geometry::new(
            Rect {
                x: -320,
                y: 85,
                w: 400,
                h: 200,
            },
            Rect {
                x: 0,
                y: 0,
                w: 200,
                h: 100,
            },
        );
        let r = geo.desktop(Rect {
            x: 5,
            y: 7,
            w: 50,
            h: 18,
        });
        assert_eq!((r.x, r.y, r.w, r.h), (-310, 99, 100, 36));
    }

    #[test]
    fn dbus_struct_and_scalar_replies() {
        // GetExtents returns a single struct. GetSelection returns two out arguments.
        let bounds = zbus::Message::method_call("/", "GetExtents")
            .unwrap()
            .build(&((10, 20, 30, 40),))
            .unwrap();
        assert_eq!(
            bounds.body().deserialize::<(i32, i32, i32, i32)>().unwrap(),
            (10, 20, 30, 40)
        );
        let selection = zbus::Message::method_call("/", "GetSelection")
            .unwrap()
            .build(&(10, 20))
            .unwrap();
        assert_eq!(
            selection.body().deserialize::<(i32, i32)>().unwrap(),
            (10, 20)
        );
    }

    #[test]
    fn roles_and_state_words() {
        let attrs = Attributes::new();
        assert_eq!(role("text", &[1 << 17], &attrs, true, false), "TextArea");
        assert_eq!(
            role("push button", &[0, 1 << 10], &attrs, false, false),
            "MenuButton"
        );
        assert_eq!(role("combo box", &[], &attrs, false, false), "PopUpButton");
        assert_eq!(role("list item", &[], &attrs, false, true), "MenuItem");
        assert_eq!(role("list item", &[], &attrs, false, false), "Row");
    }
}
