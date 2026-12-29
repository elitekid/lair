use crate::{desktop::*, input, worker};
use napi_derive::napi;
use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicU32, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};
use windows::{
    core::{AgileReference, Interface, Result as WinResult, BSTR, VARIANT},
    Win32::{
        Foundation::{E_FAIL, HWND},
        System::{
            Com::{CoCreateInstance, IDispatch, CLSCTX_INPROC_SERVER},
            Ole::*,
        },
        UI::Accessibility::*,
    },
};

type Element = IUIAutomationElement;
static NEXT: AtomicU32 = AtomicU32::new(1);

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
    pub rect: Bounds,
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

const ENABLED: u32 = 1;
const FOCUSED: u32 = 2;
const SELECTED: u32 = 4;
const OFFSCREEN: u32 = 8;
const INVOKE: u32 = 16;
const SETTABLE: u32 = 32;
const TOGGLE: u32 = 64;
const CHECKED: u32 = 128;
const SELECTABLE: u32 = 256;
const EXPANDABLE: u32 = 512;
const EXPANDED: u32 = 1024;
const SCROLLABLE: u32 = 2048;
const RANGE: u32 = 4096;
const EDITABLE: u32 = 8192;
const SECRET: u32 = 16384;
const OVERLAY: u32 = 32768;
const PDF: u32 = 65536;

struct Handle {
    el: Element,
    window: Win,
    process: u32,
    parent: i32,
    depth: u32,
    menu: bool,
    /// What a snapshot told from where the element lies, kept for when it is read again by itself.
    marks: u32,
}
pub struct Tree {
    ui: IUIAutomation,
    cache: IUIAutomationCacheRequest,
    single: IUIAutomationCacheRequest,
    handles: HashMap<i32, Handle>,
    /// Chromium's own property with the number it gave a node of a page.
    number: Option<UIA_PROPERTY_ID>,
}

fn string(s: WinResult<BSTR>) -> String {
    s.map(|b| b.to_string()).unwrap_or_default()
}
unsafe fn cached<T: Interface>(el: &Element, id: UIA_PATTERN_ID) -> Option<T> {
    el.GetCachedPattern(id).and_then(|p| p.cast()).ok()
}
unsafe fn pattern<T: Interface>(el: &Element, id: UIA_PATTERN_ID) -> Option<T> {
    el.GetCurrentPattern(id).and_then(|p| p.cast()).ok()
}
unsafe fn flag(el: &Element, id: UIA_PROPERTY_ID) -> bool {
    el.GetCachedPropertyValue(id).ok().and_then(|v| bool::try_from(&v).ok()).unwrap_or(false)
}

unsafe fn node_number() -> WinResult<UIA_PROPERTY_ID> {
    let registrar: IUIAutomationRegistrar = CoCreateInstance(&CUIAutomationRegistrar, None, CLSCTX_INPROC_SERVER)?;
    let name: Vec<u16> = "UniqueId\0".encode_utf16().collect();
    let id = registrar.RegisterProperty(&UIAutomationPropertyInfo {
        guid: windows::core::GUID::from_u128(0xcc7eeb32_4b62_4f4c_aff6_1c2e5752ad8e),
        pProgrammaticName: windows::core::PCWSTR(name.as_ptr()),
        r#type: UIAutomationType_String,
    })?;
    Ok(UIA_PROPERTY_ID(id))
}

fn not_in_this_state(e: &windows::core::Error) -> bool {
    e.code().0 as u32 == UIA_E_INVALIDOPERATION
}

unsafe fn chromium(el: &Element) -> bool {
    el.CurrentFrameworkId().is_ok_and(|f| f == "Chrome")
}

unsafe fn runtime_id(el: &Element) -> Option<String> {
    let a = el.GetRuntimeId().ok()?;
    if a.is_null() {
        return None;
    }
    let result = (|| {
        if SafeArrayGetDim(a) != 1 || SafeArrayGetElemsize(a) != 4 {
            return None;
        }
        let lo = SafeArrayGetLBound(a, 1).ok()?;
        let hi = SafeArrayGetUBound(a, 1).ok()?;
        if hi < lo || hi.saturating_sub(lo) > 1024 {
            return None;
        }
        let mut parts = Vec::new();
        for i in lo..=hi {
            let mut n = 0i32;
            SafeArrayGetElement(a, &i, (&mut n as *mut i32).cast()).ok()?;
            parts.push(n.to_string());
        }
        Some(parts.join(":"))
    })();
    let _ = SafeArrayDestroy(a);
    result
}

// UIA control types and ARIA semantics are independent of the UI language.
fn role(code: i32, aria: &str, flags: u32, menu: bool, multiline: bool, web: bool) -> &'static str {
    if flags & SECRET != 0 {
        return "SecureTextField";
    }
    match aria {
        "alertdialog" | "dialog" => return "Dialog",
        "heading" => return "Heading",
        "switch" => return "Switch",
        "radio" => return "RadioButton",
        "checkbox" => return "CheckBox",
        "searchbox" => return "SearchField",
        "cell" | "gridcell" => return "Cell",
        "row" => return "Row",
        "menuitem" | "menuitemcheckbox" | "menuitemradio" => return "MenuItem",
        "option" if menu => return "MenuItem",
        "tab" => return "Tab",
        "img" => return "Image",
        _ => {}
    }
    match code {
        50000 if flags & EXPANDABLE != 0 => "MenuButton",
        50000 => "Button",
        50001 => "DateField",
        50002 => "CheckBox",
        50003 if flags & SETTABLE == 0 => "PopUpButton",
        50003 => "ComboBox",
        50004 if multiline => "TextArea",
        50004 => "TextField",
        50005 => "Link",
        50006 => "Image",
        50007 if menu => "MenuItem",
        50007 | 50024 | 50029 => "Row",
        50008 if menu => "Menu",
        50008 => "List",
        50009 => "Menu",
        50010 => "MenuBar",
        50011 => "MenuItem",
        50012 => "ProgressIndicator",
        50013 => "RadioButton",
        50014 => "ScrollBar",
        50015 => "Slider",
        50016 => "Incrementor",
        50018 => "TabGroup",
        50019 => "Tab",
        50020 | 50022 => "StaticText",
        50021 | 50040 => "Toolbar",
        50023 => "Outline",
        50028 | 50036 => "Table",
        50030 if web => "WebArea",
        50030 => "TextArea",
        50031 => "MenuButton",
        50032 => "Window",
        50033 if flags & SCROLLABLE != 0 => "ScrollArea",
        50034 | 50035 => "Column",
        50038 => "Splitter",
        50017 | 50025 | 50026 | 50033 | 50037 | 50039 => "Group",
        _ => "Unknown",
    }
}

impl Handle {
    unsafe fn read(&self, id: i32, el: &Element) -> Option<Node> {
        let code = el.CachedControlType().ok()?.0;
        let mut flags = 0;
        let mut value = String::new();
        if el.CachedIsEnabled().ok()?.as_bool() {
            flags |= ENABLED;
        }
        if el.CachedHasKeyboardFocus().unwrap_or_default().as_bool() {
            flags |= FOCUSED;
        }
        if el.CachedIsOffscreen().unwrap_or_default().as_bool() {
            flags |= OFFSCREEN;
        }
        if el.CachedIsPassword().ok()?.as_bool() {
            flags |= SECRET;
        }
        if flag(el, UIA_IsInvokePatternAvailablePropertyId) {
            flags |= INVOKE;
        }
        if flag(el, UIA_IsScrollPatternAvailablePropertyId)
            || flag(el, UIA_IsScrollItemPatternAvailablePropertyId)
        {
            flags |= SCROLLABLE;
        }
        if let Some(p) = cached::<IUIAutomationValuePattern>(el, UIA_ValuePatternId) {
            if flags & SECRET == 0 {
                value = string(p.CachedValue());
            }
            if p.CachedIsReadOnly().is_ok_and(|v| !v.as_bool()) {
                flags |= SETTABLE;
            }
        }
        if let Some(p) = cached::<IUIAutomationLegacyIAccessiblePattern>(el, UIA_LegacyIAccessiblePatternId) {
            if flags & SECRET == 0 && value.is_empty() {
                value = string(p.CachedValue());
            }
            if !string(p.CachedDefaultAction()).is_empty() {
                flags |= INVOKE;
            }
            if let Ok(state) = p.CachedState() {
                if state & 0x20000000 != 0 {
                    flags |= SECRET;
                }
                if state & 2 != 0 {
                    flags |= SELECTED;
                }
                if state & 16 != 0 {
                    flags |= CHECKED;
                }
            }
        }
        if let Some(p) = cached::<IUIAutomationTogglePattern>(el, UIA_TogglePatternId) {
            flags |= TOGGLE;
            if p.CachedToggleState().is_ok_and(|v| v.0 == 1) {
                flags |= CHECKED;
            }
            value = ((flags & CHECKED != 0) as u8).to_string();
        }
        if let Some(p) = cached::<IUIAutomationRangeValuePattern>(el, UIA_RangeValuePatternId) {
            flags |= RANGE;
            if p.CachedIsReadOnly().is_ok_and(|v| !v.as_bool()) {
                flags |= SETTABLE;
            }
            if let Ok(v) = p.CachedValue() {
                value = v.to_string();
            }
        }
        if let Some(p) = cached::<IUIAutomationSelectionItemPattern>(el, UIA_SelectionItemPatternId) {
            flags |= SELECTABLE;
            if p.CachedIsSelected().unwrap_or_default().as_bool() {
                flags |= SELECTED;
            }
        }
        if let Some(p) = cached::<IUIAutomationExpandCollapsePattern>(el, UIA_ExpandCollapsePatternId) {
            if let Ok(v) = p.CachedExpandCollapseState() {
                if v.0 != 3 {
                    flags |= EXPANDABLE;
                }
                if v.0 == 1 {
                    flags |= EXPANDED;
                }
            }
        }
        let aria = string(el.CachedAriaRole());
        let props = string(el.CachedAriaProperties());
        let hwnd = el.CachedNativeWindowHandle().unwrap_or_default().0 as Win;
        let multiline = props.split(';').any(|v| v == "multiline=true")
            || (code == 50004 && hwnd != 0 && GetWindowLongW(hwnd, -16) & 4 != 0);
        let web = code == 50030 && (!aria.is_empty() || !props.is_empty());
        let mut role = role(code, &aria, flags, self.menu, multiline, web);
        let mut auto_id = string(el.CachedAutomationId());
        if (self.depth == 0 && dialog(self.window)) || flag(el, UIA_IsDialogPropertyId) {
            role = "Dialog";
        }
        if auto_id.is_empty() && hwnd != 0 && hwnd != self.window {
            let control = GetWindowLongW(hwnd, -12);
            if control > 0 {
                auto_id = control.to_string();
            }
        }
        // Common dialogs can expose IDOK as a split button and the filename
        // host as a read-only combo with an editable child.
        if matches!(auto_id.as_str(), "FileNameControlHost" | "1148" | "1001") && code == 50003 {
            role = "ComboBox";
        }
        // A drop-down list (CBS_DROPDOWNLIST) takes no text: what is typed only jumps along its options, so
        // typing "PNG" at the file type of a save dialog can leave it on GIF. It is chosen from, not filled.
        if code == 50003 && hwnd != 0 && class(hwnd).eq_ignore_ascii_case("ComboBox") && GetWindowLongW(hwnd, -16) & 3 == 3 {
            role = "PopUpButton";
        }
        // A page's drop-down list (<select>) likewise: it has no text in it, unlike a box that can be typed into.
        if code == 50003 && hwnd == 0 && flags & EXPANDABLE != 0 && !flag(el, UIA_IsTextPatternAvailablePropertyId) && chromium(el) {
            role = "PopUpButton";
        }
        if auto_id == "1" && matches!(code, 50000 | 50031) && dialog(self.window) {
            role = "Button";
        }
        if role == "RadioButton" && flags & SELECTED != 0 {
            flags |= CHECKED;
        }
        if matches!(role, "RadioButton" | "CheckBox" | "Switch") {
            value = ((flags & CHECKED != 0) as u8).to_string();
        }
        if matches!(role, "TextField" | "SearchField" | "SecureTextField" | "TextArea" | "ComboBox")
            && (flags & SETTABLE != 0 || flag(el, UIA_IsTextEditPatternAvailablePropertyId))
        {
            flags |= EDITABLE;
        }
        if flags & SECRET != 0 {
            value.clear();
            // Never expose password characters. Some providers expose only a mask.
            if let Some(p) = cached::<IUIAutomationValuePattern>(el, UIA_ValuePatternId) {
                let mask = string(p.CachedValue());
                if mask.chars().all(|c| matches!(c, '•' | '●' | '*')) {
                    value = mask;
                }
            }
        }
        let r = el.CachedBoundingRectangle().unwrap_or_default();
        Some(Node {
            id,
            key: runtime_id(el)?,
            parent: self.parent,
            depth: self.depth,
            role: role.into(),
            name: string(el.CachedName()),
            value,
            auto_id,
            flags: flags | self.marks,
            rect: Rect { left: r.left, top: r.top, right: r.right, bottom: r.bottom }.into(),
        })
    }
}

// A text range ends in object replacement characters where the page holds something that is not text,
// such as the empty line of a text area. They are not what is written there.
fn written(mut text: String) -> String {
    text.truncate(text.trim_end_matches('\u{fffc}').len());
    text
}

impl Tree {
    pub unsafe fn new() -> WinResult<Self> {
        let ui: IUIAutomation = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)?;
        if let Ok(client) = ui.cast::<IUIAutomation2>() {
            client.SetConnectionTimeout(500)?;
            client.SetTransactionTimeout(800)?;
        }
        let cache = ui.CreateCacheRequest()?;
        cache.SetTreeScope(TreeScope_Subtree)?;
        cache.SetTreeFilter(&ui.RawViewCondition()?)?;
        cache.SetAutomationElementMode(AutomationElementMode_Full)?;
        for id in [
            UIA_ControlTypePropertyId,
            UIA_NamePropertyId,
            UIA_AutomationIdPropertyId,
            UIA_RuntimeIdPropertyId,
            UIA_NativeWindowHandlePropertyId,
            UIA_BoundingRectanglePropertyId,
            UIA_HasKeyboardFocusPropertyId,
            UIA_IsEnabledPropertyId,
            UIA_IsOffscreenPropertyId,
            UIA_IsPasswordPropertyId,
            UIA_IsDialogPropertyId,
            UIA_AriaRolePropertyId,
            UIA_AriaPropertiesPropertyId,
            UIA_IsInvokePatternAvailablePropertyId,
            UIA_IsScrollPatternAvailablePropertyId,
            UIA_IsScrollItemPatternAvailablePropertyId,
            UIA_IsTextEditPatternAvailablePropertyId,
            UIA_IsTextPatternAvailablePropertyId,
            UIA_ValueValuePropertyId,
            UIA_ValueIsReadOnlyPropertyId,
            UIA_ToggleToggleStatePropertyId,
            UIA_RangeValueValuePropertyId,
            UIA_RangeValueIsReadOnlyPropertyId,
            UIA_SelectionItemIsSelectedPropertyId,
            UIA_ExpandCollapseExpandCollapseStatePropertyId,
            UIA_LegacyIAccessibleStatePropertyId,
            UIA_LegacyIAccessibleValuePropertyId,
            UIA_LegacyIAccessibleDefaultActionPropertyId,
        ] {
            cache.AddProperty(id)?;
        }
        for id in [
            UIA_TextPatternId,
            UIA_ValuePatternId,
            UIA_TogglePatternId,
            UIA_RangeValuePatternId,
            UIA_SelectionItemPatternId,
            UIA_ExpandCollapsePatternId,
            UIA_LegacyIAccessiblePatternId,
        ] {
            cache.AddPattern(id)?;
        }
        let single = cache.Clone()?;
        single.SetTreeScope(TreeScope_Element)?;
        Ok(Self { ui, cache, single, handles: HashMap::new(), number: node_number().ok() })
    }

    pub fn release(&mut self, keep: Vec<i32>) {
        let ids: HashSet<_> = keep.into_iter().collect();
        self.handles.retain(|id, _| ids.contains(id));
    }

    fn get(&self, id: i32) -> Option<&Handle> {
        let h = self.handles.get(&id)?;
        (pid(h.window) == h.process).then_some(h)
    }

    /// The top-level window an element was read from.
    pub fn window(&self, id: i32) -> Option<Win> {
        self.get(id).map(|h| h.window)
    }

    pub unsafe fn node(&self, id: i32) -> Option<Node> {
        let h = self.get(id)?;
        let mut node = h.read(id, &h.el.BuildUpdatedCache(&self.single).ok()?)?;
        if node.role == "TextArea" && node.value.is_empty() && node.flags & SECRET == 0 {
            node.value = self.text(id).unwrap_or_default();
        }
        Some(node)
    }

    pub unsafe fn snapshot(&mut self, w: Win, limit: usize, end: Instant) -> Snapshot {
        let process = pid(w);
        if process == 0 || limit == 0 {
            return Snapshot::default();
        }
        let Ok(root) = self.ui.ElementFromHandleBuildCache(HWND(w as _), &self.cache) else {
            return Snapshot::default();
        };
        let mut out = Snapshot { nodes: Vec::new(), whole: true };
        let mut stack = vec![(root, -1, 0, matches!(class(w).as_str(), "#32768" | "ComboLBox"))];
        // Edge's PDF viewer: what lies in the page of the document, and in the layer of boxes it puts over its form.
        let (mut page, mut form) = (HashSet::new(), HashSet::new());
        let mut embed = None;
        while let Some((el, parent, depth, menu)) = stack.pop() {
            if out.nodes.len() >= limit || Instant::now() >= end {
                out.whole = false;
                break;
            }
            if input::other_dialog(el.CachedNativeWindowHandle().unwrap_or_default().0 as Win, w) {
                continue;
            }
            let id = NEXT.fetch_add(1, Ordering::Relaxed) as i32;
            let mut h = Handle { el, window: w, process, parent, depth, menu, marks: 0 };
            let Some(mut node) = h.read(id, &h.el) else {
                out.whole = false;
                continue;
            };
            if node.role == "TextArea"
                && node.value.is_empty()
                && node.flags & SECRET == 0
                && Instant::now() < end
            {
                if let Some(text) = cached::<IUIAutomationTextPattern>(&h.el, UIA_TextPatternId) {
                    node.value = written(string(text.DocumentRange().and_then(|r| r.GetText(65536))));
                }
            }
            if page.contains(&parent) || node.auto_id == "pdf-embed" {
                embed = embed.or(Some(node.parent));
                page.insert(id);
                node.flags |= PDF;
            }
            if form.contains(&parent) || node.auto_id.starts_with("FormOverlay") {
                form.insert(id);
                // While a text field of the form has the focus or was just clicked, the viewer lays a box
                // without a name over it, which holds what is typed.
                if matches!(node.role.as_str(), "TextField" | "TextArea")
                    && node.name.is_empty()
                    && node.flags & EDITABLE != 0
                {
                    node.flags |= OVERLAY | PDF;
                }
            }
            h.marks = node.flags & (OVERLAY | PDF);
            let options = menu || matches!(node.role.as_str(), "PopUpButton" | "Menu" | "MenuButton");
            out.nodes.push(node);
            if let Ok(children) = h.el.GetCachedChildren() {
                let count = children.Length().unwrap_or_else(|_| {
                    out.whole = false;
                    0
                });
                let take = count.min(limit.saturating_sub(out.nodes.len()) as i32);
                if take < count {
                    out.whole = false;
                }
                for i in (0..take).rev() {
                    match children.GetElement(i) {
                        Ok(c) => stack.push((c, id, depth + 1, options)),
                        Err(_) => out.whole = false,
                    }
                }
            }
            self.handles.insert(id, h);
        }
        // The documents it lies in: after a click into its form one of them is what has the focus.
        while let Some(n) = embed.and_then(|id| out.nodes.iter_mut().find(|n| n.id == id)) {
            if n.role == "WebArea" {
                n.flags |= PDF;
                if let Some(h) = self.handles.get_mut(&n.id) {
                    h.marks |= PDF;
                }
            }
            embed = Some(n.parent);
        }
        out.whole &= Instant::now() < end && !out.nodes.is_empty();
        out
    }

    // Desktop-wide ElementFromPoint and GetFocusedElement can report another
    // process. Search only this HWND's cached subtree, even when covered.
    pub unsafe fn find(&mut self, w: Win, at: Option<input::Point>, end: Instant) -> Option<Node> {
        let focused = input::focused(w);
        let nodes = self.snapshot(w, 4096, end).nodes;
        let mut best = nodes
            .iter()
            .filter_map(|n| {
                let r = n.rect;
                if let Some(p) = at {
                    if n.flags & OFFSCREEN != 0
                        || p.x < r.x
                        || p.y < r.y
                        || p.x >= r.x.saturating_add(r.w)
                        || p.y >= r.y.saturating_add(r.h)
                    {
                        return None;
                    }
                    let action = n.flags & (INVOKE | TOGGLE | EDITABLE | SELECTABLE | EXPANDABLE) != 0
                        || matches!(
                            n.role.as_str(),
                            "Image" | "Row" | "Cell" | "Link" | "Button" | "TextField" | "TextArea"
                        );
                    Some(((action, n.depth), n.id))
                } else {
                    let focus = n.flags & FOCUSED != 0;
                    if !focus && self.handles[&n.id].el.CachedNativeWindowHandle().ok()?.0 as Win != focused?
                    {
                        return None;
                    }
                    Some(((focus, n.depth), n.id))
                }
            })
            .max_by_key(|p| p.0)
            .map(|p| p.1);
        // A field of a PDF page keeps saying it has the focus after it was left, also while the keys go to the
        // address bar. The focus of the desktop tells where they go, when it is in this window.
        if at.is_none() && nodes.iter().any(|n| Some(n.id) == best && n.flags & PDF != 0) {
            if let Some(key) = self.ui.GetFocusedElement().ok().and_then(|e| runtime_id(&e)) {
                if let Some(n) = nodes.iter().find(|n| n.key == key) {
                    best = Some(n.id);
                }
            }
        }
        let mut found = None;
        for n in nodes {
            if Some(n.id) == best {
                found = Some(n);
            } else {
                self.handles.remove(&n.id);
            }
        }
        found
    }

    pub unsafe fn focus(&self, id: i32) -> bool {
        let Some(h) = self.get(id) else { return false };
        if h.el.CurrentHasKeyboardFocus().is_ok_and(|v| v.as_bool()) {
            return true;
        }
        // SetFocus on a native HWND may also activate its top-level window.
        if foreground() != h.window {
            if let Ok(native) = h.el.CurrentNativeWindowHandle() {
                if !native.0.is_null() {
                    return input::focused(h.window) == Some(native.0 as Win);
                }
            }
        }
        h.el.SetFocus().is_ok()
    }

    pub unsafe fn invoke(&self, id: i32, end: Instant) -> Result<bool, String> {
        let Some(h) = self.get(id) else { return Ok(false) };
        if !h.el.CurrentIsEnabled().is_ok_and(|v| v.as_bool()) {
            return Ok(false);
        }
        let w = h.window;
        let prior = overlays(w);
        let el = AgileReference::new(&h.el).map_err(|e| e.to_string())?;
        let (tx, rx) = mpsc::channel();
        // Some providers run a modal event loop inside Invoke. Keep the UIA
        // apartment available to operate the new dialog until Invoke returns.
        worker::spawn(false, move || {
            let result = el.resolve().ok().and_then(|el| press(&el, end));
            let _ = tx.send(result);
        })?;
        loop {
            match rx.recv_timeout(Duration::from_millis(25)) {
                Ok(Some(Ok(()))) => return Ok(true),
                Ok(None) => return Ok(false),
                // The request went out: "not delivered" would make the caller press a second time.
                Ok(Some(Err(e))) => {
                    if opened(w, &prior) {
                        return Ok(true);
                    }
                    // The element no longer existed when it was asked, so nothing was done with it: the program
                    // fails here and may look and go on, rather than count an input as sent.
                    if e.code().0 as u32 == UIA_E_ELEMENTNOTAVAILABLE {
                        return Err("that element was redrawn before it could be pressed, so nothing was done; look at the window".into());
                    }
                    // A disabled element takes no action either.
                    if e.code().0 as u32 == UIA_E_ELEMENTNOTENABLED {
                        return Err("that element is disabled, so nothing was done; look at the window".into());
                    }
                    // A Chromium control that does not take the action asked of it answers so and has done nothing
                    // (a drop-down of Edge asked to expand). It is pressed with the pointer, as one with no action is.
                    if (e.code() == E_FAIL || not_in_this_state(&e)) && chromium(&h.el) {
                        return Ok(false);
                    }
                    return Err(format!("unconfirmed: Invoke was sent but not confirmed: {e}"));
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => return Err("unconfirmed: Invoke worker stopped".into()),
                Err(_) => {}
            }
            if opened(w, &prior) {
                return Ok(true);
            }
            if Instant::now() >= end {
                return Err("unconfirmed: Invoke did not confirm delivery".into());
            }
        }
    }

    pub unsafe fn range(&self, id: i32) -> Option<Range> {
        let p = pattern::<IUIAutomationRangeValuePattern>(&self.get(id)?.el, UIA_RangeValuePatternId)?;
        Some(Range {
            value: p.CurrentValue().ok()?,
            min: p.CurrentMinimum().ok()?,
            max: p.CurrentMaximum().ok()?,
        })
    }

    pub unsafe fn set_range(&self, id: i32, value: f64) -> Option<()> {
        let p = pattern::<IUIAutomationRangeValuePattern>(&self.get(id)?.el, UIA_RangeValuePatternId)?;
        if !value.is_finite() || p.CurrentIsReadOnly().ok()?.as_bool() {
            return None;
        }
        p.SetValue(value).ok()
    }

    pub unsafe fn expand(&self, id: i32, open: bool) -> Option<()> {
        let el = &self.get(id)?.el;
        let p = pattern::<IUIAutomationExpandCollapsePattern>(el, UIA_ExpandCollapsePatternId)?;
        match if open { p.Expand() } else { p.Collapse() } {
            // Chromium refuses to close what is closed. Called a failure, the caller would send Escape, which
            // with no list open closes the dialog.
            Err(e) if !open && not_in_this_state(&e) && chromium(el) => Some(()),
            done => done.ok(),
        }
    }

    pub unsafe fn scroll(&self, id: i32) -> Option<()> {
        let mut el = self.get(id)?.el.clone();
        for _ in 0..6 {
            if let Some(p) = pattern::<IUIAutomationScrollItemPattern>(&el, UIA_ScrollItemPatternId) {
                return p.ScrollIntoView().ok();
            }
            el = self.ui.ControlViewWalker().ok()?.GetParentElement(&el).ok()?;
        }
        None
    }

    /// Names an element so that answers of both accessibility interfaces agree. The older one, which answers
    /// hit tests, ends its runtime id with the number Chromium gives a node; the newer one has runtime ids of
    /// its own and tells that number as a property.
    unsafe fn key(&self, el: &Element) -> Option<String> {
        let number = self.number.and_then(|p| el.GetCurrentPropertyValue(p).ok());
        if let Some(number) = number.and_then(|v| BSTR::try_from(&v).ok()).filter(|n| !n.is_empty()) {
            return Some(number.to_string());
        }
        let id = runtime_id(el)?;
        match id.rsplit_once(":4:") {
            Some((_, number)) if number.starts_with('-') => Some(number.into()),
            _ => Some(id),
        }
    }

    /// The names of an element and of everything around it, the element first.
    unsafe fn lineage(&self, el: &Element) -> Option<Vec<String>> {
        let walker = self.ui.RawViewWalker().ok()?;
        let mut ids = vec![self.key(el)?];
        let mut el = el.clone();
        for _ in 0..80 {
            let Ok(parent) = walker.GetParentElement(&el) else { break };
            let Some(id) = self.key(&parent) else { break };
            ids.push(id);
            el = parent;
        }
        Some(ids)
    }

    /// What a web page has on top at a point of the screen. Its window answers this through the older
    /// accessibility interface, also while another window lies over part of it. A page wholly hidden behind
    /// other windows has no window of its own, and then nothing can be told.
    unsafe fn hit(&self, root: &IAccessible, x: i32, y: i32) -> Option<Element> {
        let (mut object, mut child) = (root.clone(), 0);
        for _ in 0..64 {
            let found: VARIANT = object.accHitTest(x, y).ok()?;
            let raw = &found.as_raw().Anonymous.Anonymous;
            let next = match raw.vt {
                // VT_DISPATCH
                9 => IDispatch::from_raw_borrowed(&raw.Anonymous.pdispVal)?.cast::<IAccessible>().ok()?,
                // VT_I4: the object itself, or one of its children by number.
                3 if raw.Anonymous.lVal == 0 => break,
                3 => match object.get_accChild(&VARIANT::from(raw.Anonymous.lVal)).and_then(|d| d.cast()) {
                    Ok(next) => next,
                    Err(_) => {
                        child = raw.Anonymous.lVal;
                        break;
                    }
                },
                _ => return None,
            };
            if next == object {
                break;
            }
            object = next;
        }
        self.ui.ElementFromIAccessible(&object, child).ok()
    }

    /// Edge's PDF viewer lists a form field with the text of the document and puts the box that takes the click
    /// in a layer of its own over it, which is neither in nor around the field.
    unsafe fn drawn_for(&self, hit: &Element, field: &Element) -> bool {
        let (Ok(a), Ok(b)) = (hit.CurrentBoundingRectangle(), field.CurrentBoundingRectangle()) else { return false };
        if [a.left - b.left, a.top - b.top, a.right - b.right, a.bottom - b.bottom].iter().any(|d| d.abs() > 2) {
            return false;
        }
        let Ok(walker) = self.ui.RawViewWalker() else { return false };
        let mut el = hit.clone();
        for _ in 0..4 {
            let Ok(parent) = walker.GetParentElement(&el) else { break };
            if string(parent.CurrentAutomationId()).starts_with("FormOverlay") {
                return true;
            }
            el = parent;
        }
        false
    }

    /// Whether what the page has at a point is the element `around` starts with, lies in it or around it, or
    /// is its label. None when the answer is not about this page.
    unsafe fn met(
        &self,
        root: &IAccessible,
        (x, y): (i32, i32),
        page: &str,
        around: &[String],
        label: Option<&str>,
        pdf: bool,
        target: &Element,
    ) -> Option<bool> {
        // Chromium answers with what it last found and asks the page behind that answer, so only a later call
        // tells what is there now.
        self.hit(root, x, y)?;
        for _ in 0..2 {
            std::thread::sleep(Duration::from_millis(40));
            let top = self.hit(root, x, y)?;
            let up = self.lineage(&top)?;
            if !up.iter().any(|id| id == page) {
                return None;
            }
            if around.contains(&up[0])
                || up.contains(&around[0])
                || label.is_some_and(|label| up.iter().any(|id| id == label))
                || pdf && self.printed(&top)
                || self.drawn_for(&top, target)
            {
                return Some(true);
            }
        }
        Some(false)
    }

    /// Whether an element is part of what Edge draws a PDF and its form with. These do not lie over their own
    /// fields: the box around a paragraph can reach over a field, and a hit test there answers with that box.
    unsafe fn printed(&self, el: &Element) -> bool {
        let Ok(walker) = self.ui.RawViewWalker() else { return false };
        let mut el = el.clone();
        for _ in 0..16 {
            if matches!(string(el.CurrentAutomationId()).as_str(), "pdf-embed" | "pdf-content-view-root") {
                return true;
            }
            let Ok(parent) = walker.GetParentElement(&el) else { break };
            el = parent;
        }
        false
    }

    /// Whether an element of a web page is out of a person's reach: something else of the page lies over the
    /// middle of what shows of it, also once it was scrolled into view. With `at`, only what lies at that point
    /// is asked and nothing is scrolled. None when that cannot be told.
    pub unsafe fn covered(&self, id: i32, at: Option<input::Point>, end: Instant) -> Option<bool> {
        let h = self.get(id)?;
        if IsIconic(h.window) != 0 {
            return None;
        }
        // The outermost page: a box of the outer page can lie over a frame.
        let walker = self.ui.RawViewWalker().ok()?;
        let (mut el, mut page) = (h.el.clone(), None);
        let option = el.CurrentControlType().is_ok_and(|t| t == UIA_ListItemControlTypeId);
        for _ in 0..80 {
            let kind = el.CurrentControlType();
            // The options of an open drop-down are drawn in a window of their own, while the page answers a hit
            // test with what lies under that window.
            if option && kind.as_ref().is_ok_and(|&t| t == UIA_ComboBoxControlTypeId) {
                return None;
            }
            if kind.is_ok_and(|t| t.0 == 50030)
                && !(string(el.CurrentAriaRole()).is_empty() && string(el.CurrentAriaProperties()).is_empty())
            {
                page = Some(el.clone());
            }
            let Ok(parent) = walker.GetParentElement(&el) else { break };
            el = parent;
        }
        let page = page?;
        let view = page.CurrentBoundingRectangle().ok()?;
        let middle = ((view.left + view.right) / 2, (view.top + view.bottom) / 2);
        // Chromium and Edge serve the page from a child window of its own; Firefox from the window itself.
        let host = children(h.window)
            .into_iter()
            .find(|&c| {
                class(c) == "Chrome_RenderWidgetHostHWND" && visible(c) && rect(c).contains(middle.0, middle.1)
            })
            .unwrap_or(h.window);
        let mut root = std::ptr::null_mut();
        // OBJID_CLIENT
        AccessibleObjectFromWindow(HWND(host as _), 0xfffffffc, &IAccessible::IID, &mut root).ok()?;
        if root.is_null() {
            return None;
        }
        let root = IAccessible::from_raw(root);
        let around = self.lineage(&h.el)?;
        let page = self.key(&page)?;
        let label = h.el.CurrentLabeledBy().ok().and_then(|el| self.key(&el));
        let pdf = h.marks & PDF != 0;
        let met = |at| self.met(&root, at, &page, &around, label.as_deref(), pdf, &h.el);
        if let Some(p) = at {
            return met((p.x, p.y)).map(|met| !met);
        }
        // As it stands, then scrolled into view.
        for step in 0..2 {
            if step == 1 {
                let _ = self.scroll(id);
                // Where things are can be reported late after a scroll.
                for _ in 0..6 {
                    std::thread::sleep(Duration::from_millis(120));
                    let r = h.el.CurrentBoundingRectangle().ok()?;
                    let seen = r.left < view.right && r.top < view.bottom && r.right > view.left && r.bottom > view.top;
                    if seen || Instant::now() >= end {
                        break;
                    }
                }
            }
            let r = h.el.CurrentBoundingRectangle().ok()?;
            // What is scrolled out of sight may be reported cut down to nothing. An editor keeps a field of a
            // few pixels under its own drawing to take the keys.
            if r.right - r.left < 8 || r.bottom - r.top < 8 {
                if step == 0 {
                    continue;
                }
                return Some(false);
            }
            let (left, right) = (r.left.max(view.left), r.right.min(view.right));
            let (top, bottom) = (r.top.max(view.top), r.bottom.min(view.bottom));
            if left >= right || top >= bottom {
                continue;
            }
            if met(((left + right) / 2, (top + bottom) / 2))? {
                return Some(false);
            }
        }
        Some(true)
    }

    pub unsafe fn select(&self, ids: Vec<i32>, end: Instant) -> Option<()> {
        let mut items = Vec::new();
        let mut container: Option<Element> = None;
        for id in ids {
            let mut el = self.get(id)?.el.clone();
            let mut item = None;
            for _ in 0..6 {
                if let Some(p) = pattern::<IUIAutomationSelectionItemPattern>(&el, UIA_SelectionItemPatternId)
                {
                    item = Some(p);
                    break;
                }
                el = self.ui.ControlViewWalker().ok()?.GetParentElement(&el).ok()?;
            }
            let item = item?;
            let owner = item.CurrentSelectionContainer().ok()?;
            if let Some(first) = &container {
                if !self.ui.CompareElements(first, &owner).ok()?.as_bool() {
                    return None;
                }
            } else {
                container = Some(owner);
            }
            items.push(item);
        }
        let list = pattern::<IUIAutomationSelectionPattern>(&container?, UIA_SelectionPatternId)?;
        if items.len() > 1 && !list.CurrentCanSelectMultiple().ok()?.as_bool() {
            return None;
        }
        for (i, item) in items.iter().enumerate() {
            if Instant::now() >= end {
                return None;
            }
            if i == 0 { item.Select() } else { item.AddToSelection() }.ok()?;
        }
        (list.GetCurrentSelection().ok()?.Length().ok()? as usize == items.len()
            && items.iter().all(|p| p.CurrentIsSelected().is_ok_and(|v| v.as_bool())))
        .then_some(())
    }

    pub unsafe fn text(&self, id: i32) -> Option<String> {
        let el = &self.get(id)?.el;
        if el.CurrentIsPassword().ok()?.as_bool() {
            return None;
        }
        let value =
            pattern::<IUIAutomationValuePattern>(el, UIA_ValuePatternId).and_then(|p| p.CurrentValue().ok());
        if value.as_ref().is_none_or(|s| s.is_empty()) {
            if let Some(text) = pattern::<IUIAutomationTextPattern>(el, UIA_TextPatternId)
                .and_then(|p| p.DocumentRange().ok())
                .and_then(|r| r.GetText(-1).ok())
            {
                return Some(written(text.to_string()));
            }
        }
        if let Some(value) = value {
            return Some(value.to_string());
        }
        Some(
            pattern::<IUIAutomationLegacyIAccessiblePattern>(el, UIA_LegacyIAccessiblePatternId)?
                .CurrentValue()
                .ok()?
                .to_string(),
        )
    }

    /// None when nothing was sent.
    pub unsafe fn set_value(&self, id: i32, value: &str) -> Option<WinResult<()>> {
        let el = &self.get(id)?.el;
        if !el.CurrentIsEnabled().ok()?.as_bool() {
            return None;
        }
        // The value pattern sets the window text of an Edit control, which a file dialog does not take: it saves
        // under its old name. Replacing the selection is what typing does.
        if let Some(w) = line(el) {
            if GetWindowLongW(w, -16) & 0x800 != 0 {
                return None;
            }
            let wide = wide(value);
            let sent = message(w, 0xb1, 0, -1).and_then(|_| message(w, 0xc2, 1, wide.as_ptr() as isize));
            // A timeout: the text can still arrive.
            return Some(sent.ok_or_else(|| windows::core::HRESULT(0x80131505u32 as i32).into()));
        }
        if let Some(p) = pattern::<IUIAutomationValuePattern>(el, UIA_ValuePatternId) {
            if p.CurrentIsReadOnly().ok()?.as_bool() {
                return None;
            }
            return Some(p.SetValue(&BSTR::from(value)));
        }
        let p = pattern::<IUIAutomationLegacyIAccessiblePattern>(el, UIA_LegacyIAccessiblePatternId)?;
        Some(p.SetValue(windows::core::PCWSTR(wide(value).as_ptr())))
    }

    /// set_value() for a caller. None when nothing was sent or the text was refused, an error when it may still arrive.
    pub unsafe fn write(&self, id: i32, value: &str) -> Option<Result<(), String>> {
        match self.set_value(id, value)? {
            Ok(()) => Some(Ok(())),
            // Not implemented, bad argument, access denied, not enabled, not supported, invalid operation:
            // the text was refused. After a timeout it can still arrive, so it must not be typed again.
            Err(e) => match e.code().0 as u32 {
                0x80004001 | 0x80070057 | 0x80070005 | 0x80040200 | 0x80040204 | 0x80131509 => None,
                _ => Some(Err("unconfirmed: Text entry was not confirmed".into())),
            },
        }
    }

    unsafe fn selection(&self, id: i32) -> Option<IUIAutomationTextRange> {
        let el = &self.get(id)?.el;
        if el.CurrentIsPassword().ok()?.as_bool() {
            return None;
        }
        pattern::<IUIAutomationTextPattern>(el, UIA_TextPatternId)?.GetSelection().ok()?.GetElement(0).ok()
    }

    pub unsafe fn selected_text(&self, id: i32) -> Option<String> {
        let el = &self.get(id)?.el;
        if el.CurrentIsPassword().ok()?.as_bool() {
            return None;
        }
        if let Some(w) = edit(el) {
            let (start, end) = edit_selection(w)?;
            let units: Vec<_> = self.text(id)?.encode_utf16().collect();
            return String::from_utf16(units.get(start..end)?).ok();
        }
        Some(self.selection(id)?.GetText(-1).ok()?.to_string())
    }

    pub unsafe fn select_text(&self, id: i32, start: i32, length: i32) -> Option<()> {
        let el = &self.get(id)?.el;
        if start < 0 || length < 0 || el.CurrentIsPassword().ok()?.as_bool() {
            return None;
        }
        let stop = start.checked_add(length)?;
        if let Some(w) = edit(el) {
            message(w, 0xb1, start as usize, stop as isize)?;
            return (edit_selection(w)? == (start as usize, stop as usize)).then_some(());
        }
        let p = pattern::<IUIAutomationTextPattern>(el, UIA_TextPatternId)?;
        let r = p.DocumentRange().ok()?;
        let text = r.GetText(-1).ok()?;
        let units = text.as_wide();
        let before = String::from_utf16(units.get(..start as usize)?).ok()?;
        let wanted = String::from_utf16(units.get(start as usize..stop as usize)?).ok()?;
        // JavaScript counts UTF-16 code units. UIA providers may count a
        // surrogate pair or a grapheme as one character. Verify both endpoints.
        for (skip, take) in [(start, length), (before.chars().count() as i32, wanted.chars().count() as i32)]
        {
            let part = r.Clone().ok()?;
            part.MoveEndpointByRange(TextPatternRangeEndpoint_End, &r, TextPatternRangeEndpoint_Start)
                .ok()?;
            part.MoveEndpointByUnit(TextPatternRangeEndpoint_End, TextUnit_Character, skip).ok()?;
            if part.GetText(-1).ok()?.to_string() != before {
                continue;
            }
            part.MoveEndpointByRange(TextPatternRangeEndpoint_Start, &part, TextPatternRangeEndpoint_End)
                .ok()?;
            part.MoveEndpointByUnit(TextPatternRangeEndpoint_End, TextUnit_Character, take).ok()?;
            if part.GetText(-1).ok()?.to_string() == wanted {
                return part.Select().ok();
            }
        }
        None
    }

    /// None when nothing was entered; an error when it was sent and no answer came.
    pub unsafe fn insert(&self, id: i32, text: &str) -> Option<Result<(), String>> {
        let el = &self.get(id)?.el;
        if !el.CurrentIsEnabled().ok()?.as_bool() || el.CurrentIsPassword().ok()?.as_bool() {
            return None;
        }
        if let Some(w) = edit(el) {
            if GetWindowLongW(w, -16) & 0x800 != 0 {
                return None;
            }
            let wide = wide(text);
            let sent = message(w, 0xc2, 1, wide.as_ptr() as isize);
            return Some(sent.ok_or_else(|| "unconfirmed: Text entry was not confirmed".into()));
        }
        let range = self.selection(id)?;
        let doc = pattern::<IUIAutomationTextPattern>(el, UIA_TextPatternId)?.DocumentRange().ok()?;
        let left = doc.Clone().ok()?;
        left.MoveEndpointByRange(TextPatternRangeEndpoint_End, &range, TextPatternRangeEndpoint_Start)
            .ok()?;
        doc.MoveEndpointByRange(TextPatternRangeEndpoint_Start, &range, TextPatternRangeEndpoint_End).ok()?;
        let before = left.GetText(-1).ok()?.to_string();
        let after = doc.GetText(-1).ok()?.to_string();
        let selected = range.GetText(-1).ok()?.to_string();
        if self.text(id)? != format!("{before}{selected}{after}") {
            return None;
        }
        if let Err(e) = self.write(id, &format!("{before}{text}{after}"))? {
            return Some(Err(e));
        }
        let caret = before.encode_utf16().count() + text.encode_utf16().count();
        let _ = self.select_text(id, caret as i32, 0);
        Some(Ok(()))
    }
}

unsafe fn edit(el: &Element) -> Option<Win> {
    let w = el.CurrentNativeWindowHandle().ok()?.0 as Win;
    (w != 0 && class(w).eq_ignore_ascii_case("edit")).then_some(w)
}
/// The one-line Edit control of the element, also the one inside a combo box such as the name box of a file dialog.
unsafe fn line(el: &Element) -> Option<Win> {
    let mut w = el.CurrentNativeWindowHandle().ok()?.0 as Win;
    if w != 0 && class(w).eq_ignore_ascii_case("ComboBox") {
        w = children(w).into_iter().find(|&c| class(c).eq_ignore_ascii_case("edit"))?;
    }
    (w != 0 && class(w).eq_ignore_ascii_case("edit") && GetWindowLongW(w, -16) & 4 == 0).then_some(w)
}
unsafe fn edit_selection(w: Win) -> Option<(usize, usize)> {
    let (mut start, mut end, mut result) = (0u32, 0u32, 0usize);
    if SendMessageTimeoutW(
        w,
        0xb0,
        (&mut start as *mut u32) as usize,
        (&mut end as *mut u32) as isize,
        0x23,
        200,
        &mut result,
    ) == 0
    {
        return None;
    }
    Some((start as usize, end as usize))
}

unsafe fn message(w: Win, msg: u32, wp: usize, lp: isize) -> Option<()> {
    let mut result = 0;
    (SendMessageTimeoutW(w, msg, wp, lp, 0x23, 250, &mut result) != 0).then_some(())
}

unsafe fn press(el: &Element, end: Instant) -> Option<WinResult<()>> {
    if let Some(p) = pattern::<IUIAutomationInvokePattern>(el, UIA_InvokePatternId) {
        return (Instant::now() < end).then(|| p.Invoke());
    }
    if let Some(p) = pattern::<IUIAutomationTogglePattern>(el, UIA_TogglePatternId) {
        return (Instant::now() < end).then(|| p.Toggle());
    }
    if let Some(p) = pattern::<IUIAutomationSelectionItemPattern>(el, UIA_SelectionItemPatternId) {
        return (Instant::now() < end).then(|| p.Select());
    }
    if let Some(p) = pattern::<IUIAutomationExpandCollapsePattern>(el, UIA_ExpandCollapsePatternId) {
        let state = p.CurrentExpandCollapseState().ok()?.0;
        return (Instant::now() < end && state != 3)
            .then(|| if state == 1 { p.Collapse() } else { p.Expand() });
    }
    let p = pattern::<IUIAutomationLegacyIAccessiblePattern>(el, UIA_LegacyIAccessiblePatternId)?;
    (!string(p.CurrentDefaultAction()).is_empty() && Instant::now() < end).then(|| p.DoDefaultAction())
}
