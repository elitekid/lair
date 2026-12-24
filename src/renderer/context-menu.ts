/**
 * Shared context menu component.
 * Desktop, web workspace and mobile web views register their own items through registerContextMenu.
 * wireContextMenu installs handlers once per document. Lazily create and reuse one menu DOM including one submenu per document.
 * The detached preview browser window uses the same component. Each document has its own menu DOM and stylesheet.
 * Only one menu opens at a time. main, sub and state belong to its document. Identify elements by nodeType across windows.
 * Place menus in a shadow DOM hosted by a div under body. Changing light DOM membership or display on a screen with about 75,000 elements
 * forces document-wide style recalculation (7–11 ms). Keep the host rendered and change only visibility and left/top (open about 1–1.8 ms, close about 0.7 ms).
 * Open button menus with openContextMenu(groups, button, { onClose }). Reset aria-expanded and local state in onClose.
 */
import { icon } from './icon-render.js';
import { isWebClient } from './web-notify.js';

export type MenuSource = 'mouse' | 'keyboard' | 'touch';

export interface MenuContext {
  /** Innermost event element or focused element for keyboard input. build receives the matched element first. */
  target: Element;
  x: number;
  y: number;
  source: MenuSource;
  selectionText: string;
}

export interface MenuItem {
  label: string;
  /** Name from icons.ts. */
  icon?: string;
  /** Already formatted text. */
  shortcut?: string;
  checked?: boolean;
  danger?: boolean;
  /** CSS color for a 12px swatch before the text, e.g. 'var(--conv-sand)'. Place after the checkmark slot to avoid overlap. Always include a label. */
  swatch?: string;
  /** CSS color for the last text, e.g. a state at the right. It stays undimmed on a disabled item. */
  tone?: string;
  /** Reason for disabling. When present the item accepts focus but cannot run. */
  disabled?: string;
  /** Hint for an enabled item. Show in an external tooltip on focus without disabling the item. */
  hint?: string;
  /** News indicator dot. */
  dot?: boolean;
  /** First item only. Add a small noninteractive heading above the group, with role="group" and aria-label on the group. */
  section?: string;
  /** One group (MenuItem[]) or multiple groups (MenuItem[][]) separated by dividers. All empty means no submenu. */
  submenu?: MenuItem[] | MenuItem[][];
  /** Submenu owners only. Default submenu hint when no item is pointed at. */
  submenuHint?: string;
  run?: (ctx: MenuContext) => void;
}

export type MenuGroup = MenuItem[];

/** Normalize a flat submenu to one group and drop empty groups. An empty result means no submenu. */
function subGroups(item: MenuItem | undefined): MenuGroup[] {
  const sub = item?.submenu;
  if (!sub || !sub.length) return [];
  const groups: MenuGroup[] = Array.isArray(sub[0]) ? (sub as MenuItem[][]) : [sub as MenuItem[]];
  return groups.filter(group => group.length > 0);
}

export interface ContextMenuRegistration {
  selector: string;
  /** On null or an empty array do nothing and allow default behavior. Keep synchronous and lightweight. No IPC or disk access. */
  build: (el: Element, ctx: MenuContext) => MenuGroup[] | null;
  longPress?: boolean;
  /** Over selected text, open just the selection group (copy and insert into chat) even when build returns null. Omit for registrations such as links that defer to native menus on null. */
  selectionFallback?: boolean;
  /**
   * Bypass SKIP_SELECTOR for this registration only on mouse right-clicks in the terminal body (element containing .xterm).
   * Leave keyboard menu keys and phone long presses inside terminals to shell programs.
   */
  terminal?: boolean;
  /** Anchor to the matched element like a More button. Pressing it again only closes the menu. Keep normal positioning (pointer for mouse). */
  anchored?: boolean;
  /** Call once immediately after this registration successfully opens a menu. */
  onOpen?: () => void;
  /** Call exactly once when a menu opened by this registration closes. */
  onClose?: () => void;
}

interface Level { host: HTMLElement; root: ShadowRoot; box: HTMLElement; /** Fixed bottom hint area visible only with defaultHint. */ why: HTMLElement; /** External item explanation tooltip, a sibling of box. */ tip: HTMLElement; items: HTMLElement[]; /** Fixed bottom hint text. Hide the area if absent. */ defaultHint?: string }
interface Placement { x: number; y: number; altX: number; altY: number }
interface OpenState { ctx: MenuContext; origin: HTMLElement | null; refocus: boolean; openedAt: number; subOwner: HTMLElement | null; abort: AbortController; /** Menu anchored to an element such as More. */ anchored: boolean; /** Call exactly once on close. */ onClose?: () => void }
interface ShowExtra { title?: string; label?: string; onClose?: () => void }
interface LongPress { x: number; y: number; target: Element; timer: number; opened: boolean; abort: AbortController }

const MENU_CLASS = 'lair-ctx-menu';
const ITEM_CLASS = 'lair-ctx-item';
const HOST_CLASS = 'lair-ctx-host';
const HOST_CLOSED = 'visibility:hidden;left:-10000px;top:0;pointer-events:none';
/** Shadow styles. Host positioning, fonts and colors come from .lair-ctx-host in app.css. CSS variables inherit across the shadow boundary. */
const MENU_CSS = `
*, *::before, *::after { box-sizing: border-box; }
svg { display: block; }
.lair-ctx-menu { min-width: 220px; max-width: 280px; max-height: 70vh; overflow-y: auto; padding: 6px;
  border: 1px solid var(--border-strong); border-radius: var(--ux-r-float); background: var(--bg-secondary); box-shadow: var(--shadow-hard-box, 0 12px 32px rgb(from var(--shadow-user-color) r g b / calc(0.35 * alpha * var(--shadow-k)))); outline: none; }
.lair-ctx-item { display: flex; align-items: center; gap: 10px; height: 28px; padding: 0 8px; border-radius: var(--ux-r-row);
  color: var(--text-primary); font-size: 13px; white-space: nowrap; cursor: default; user-select: none; -webkit-user-select: none; }
.lair-ctx-item:hover, .lair-ctx-item:focus, .lair-ctx-item.is-open { background: var(--bg-hover); outline: none; }
.lair-ctx-item:focus-visible { box-shadow: inset 0 0 0 2px var(--focus-ring); }
.lair-ctx-ic { display: flex; flex: none; align-items: center; justify-content: center; width: 16px; height: 16px; color: var(--text-secondary); }
.lair-ctx-swatch { flex: none; width: 12px; height: 12px; margin-left: -2px; border-radius: var(--ux-r-row); }
.lair-ctx-lb { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.lair-ctx-dot { flex: none; width: 6px; height: 6px; margin-left: -4px; border-radius: var(--ux-r-round, 50%); background: var(--notify); }
.lair-ctx-head { padding: 4px 8px 6px; color: var(--text-tertiary); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.lair-ctx-gh { padding: 6px 8px 2px; font-size: 11px; font-weight: 600; color: var(--text-tertiary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: default; user-select: none; -webkit-user-select: none; }
.lair-ctx-key { flex: none; padding-left: 12px; color: var(--text-tertiary); font-size: 12px; }
.lair-ctx-caret { display: flex; flex: none; color: var(--text-tertiary); }
.lair-ctx-item.is-danger, .lair-ctx-item.is-danger .lair-ctx-ic { color: var(--danger); }
.lair-ctx-item[aria-disabled="true"] { opacity: 0.45; }
.lair-ctx-item.has-tone[aria-disabled="true"] { opacity: 1; }
.lair-ctx-item.has-tone[aria-disabled="true"] > * { opacity: 0.45; }
.lair-ctx-item.has-tone[class] > :last-child { color: var(--tone); opacity: 1; }
.lair-ctx-item[aria-disabled="true"]:hover { background: transparent; }
.lair-ctx-item[aria-disabled="true"]:focus { background: var(--bg-hover); }
.lair-ctx-sep { height: 1px; margin: 5px 4px; background: var(--border); }
.lair-ctx-why { position: sticky; bottom: -6px; margin: 5px -6px -6px; padding: 5px 14px 6px;
  border-top: 1px solid var(--border); border-radius: 0 0 var(--ux-r-float) var(--ux-r-float); background: var(--bg-secondary);
  color: var(--text-tertiary); font-size: 11px; line-height: 1.4; white-space: normal; }
.lair-ctx-why[hidden] { display: none; }
.lair-ctx-tip { position: fixed; left: 0; top: 0; width: max-content; max-width: 240px; padding: 5px 8px;
  border: 1px solid var(--border-strong); border-radius: var(--ux-r-row); background: var(--bg-secondary); box-shadow: var(--shadow-hard-box, 0 6px 16px rgb(from var(--shadow-user-color) r g b / calc(0.3 * alpha * var(--shadow-k))));
  color: var(--text-secondary); font-size: 12px; line-height: 1.4; white-space: normal; pointer-events: none; }
.lair-ctx-tip[hidden] { display: none; }
`;
/** Construct one stylesheet per document for use only in that document's shadow roots. Cache null on failure and fall back to a style element. */
const sheets = new WeakMap<Document, CSSStyleSheet | null>();
/** Reserve native OS or browser text editing menus and views that forward right clicks elsewhere (terminal, remote screen and browser panel). */
const SKIP_SELECTOR = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), .xterm, .lair-screen-stage, .browser-stage';
const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP = 10;
const SCROLL_GUARD_MS = 150;
const SAMPLE_LIMIT = 50;

const registrations: ContextMenuRegistration[] = [];
let joinedSelector = '';
const itemOf = new WeakMap<HTMLElement, MenuItem>();

/** main, sub and state belong to activeDoc, the last menu document. Only one menu opens at a time, so useDoc swaps the two levels on document changes. */
let activeDoc: Document = document;
let main: Level | null = null;
let sub: Level | null = null;
let state: OpenState | null = null;
/** Menu DOM retained by documents other than activeDoc. */
const savedLevels = new WeakMap<Document, { main: Level | null; sub: Level | null }>();
const wiredDocs = new WeakMap<Document, () => void>();
let lastTouchAt = -Infinity;
let lastKeyOpenAt = -Infinity;
/** Time of Menu or Shift+F10 regardless of opening. Identify subsequent keyboard contextmenu events. */
let lastMenuKeyAt = -Infinity;
let lastPoint: { x: number; y: number } | null = null;
let press: LongPress | null = null;
/** Suppress the click immediately following a second press of More so closing the menu does not reopen it. */
let closedByAnchor: { el: Element; at: number } | null = null;
/** Hooks to close and query the shared popover (popover.ts) for mutual exclusion without importing it. */
let popoverHook: { close: () => void; open: () => boolean } | null = null;
export function setContextMenuPopoverHook(hook: { close: () => void; open: () => boolean } | null): void { popoverHook = hook; }
/** Whether a menu is open. The shared popover checks around opening to detect menus opened by close callbacks. */
export function isContextMenuOpen(): boolean { return state !== null; }

const samples: number[] = [];
let openCount = 0;
let lastMs = 0;
(globalThis as unknown as Record<string, unknown>).__lairContextMenuStats = () => {
  const sorted = [...samples].sort((a, b) => a - b);
  return { count: openCount, last: lastMs, p50: sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : 0, max: sorted.length ? sorted[sorted.length - 1] : 0 };
};

function record(ms: number) {
  openCount += 1;
  lastMs = ms;
  samples.push(ms);
  if (samples.length > SAMPLE_LIMIT) samples.shift();
}

export function registerContextMenu(registration: ContextMenuRegistration): () => void {
  registrations.push(registration);
  joinedSelector = registrations.map(entry => entry.selector).join(',');
  return () => {
    const index = registrations.indexOf(registration);
    if (index < 0) return;
    registrations.splice(index, 1);
    joinedSelector = registrations.map(entry => entry.selector).join(',');
  };
}

/** Check nodeType because child window nodes fail instanceof against the main window's Node. */
function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && typeof (value as Node).nodeType === 'number' && typeof (value as Node).nodeName === 'string';
}

function isElement(value: unknown): value is Element {
  return isNode(value) && value.nodeType === 1;
}

/**
 * Identify HTML elements by namespace and focus. Components moved from the main window to another document retain their original HTMLElement constructor,
 * so checking either window's constructor would miss some elements.
 */
function isHTMLElement(value: unknown): value is HTMLElement {
  return isElement(value) && value.namespaceURI === 'http://www.w3.org/1999/xhtml' && typeof (value as HTMLElement).focus === 'function';
}

function elementOf(target: EventTarget | null): Element | null {
  if (isElement(target)) return target;
  return isNode(target) ? target.parentElement : null;
}

function make<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, className = '', text?: string): HTMLElementTagNameMap[K] {
  const element = doc.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

const viewOf = (doc: Document): Window => doc.defaultView ?? window;

/** Switch the current or most recent menu document to doc. Call only when no menu is open. */
function useDoc(doc: Document) {
  if (activeDoc === doc) return;
  savedLevels.set(activeDoc, { main, sub });
  const saved = savedLevels.get(doc);
  main = saved?.main ?? null;
  sub = saved?.sub ?? null;
  activeDoc = doc;
}

/** Create the document's host and shadow DOM if missing. Recreate if replacing body detached the host. */
function ensureLevels(doc: Document) {
  useDoc(doc);
  if (main && !main.host.isConnected) main = null;
  if (sub && !sub.host.isConnected) sub = null;
  if (!main) main = makeLevel(doc, 'lair-ctx-menu', false);
  if (!sub) sub = makeLevel(doc, 'lair-ctx-menu-sub', true);
}

/** First registration matched from the inside out. */
function resolve(from: Element): { reg: ContextMenuRegistration; el: Element } | null {
  if (!joinedSelector) return null;
  const el = from.closest(joinedSelector);
  if (!el) return null;
  for (const reg of registrations) if (el.matches(reg.selector)) return { reg, el };
  return null;
}

function skipTarget(el: Element): boolean {
  return (el.closest(SKIP_SELECTOR) !== null && el.closest('.browser-empty .browser-candidate') === null) || (el as HTMLElement).isContentEditable === true;
}

/** True for mouse right-clicks in the terminal body (including its hidden textarea) with terminal as the closest registration. Exclude inputs, remote screens and browser views. */
function terminalRegistered(el: Element): boolean {
  return el.closest('.xterm') !== null && resolve(el)?.reg.terminal === true;
}

function selectionText(doc: Document = document): string {
  const selection = viewOf(doc).getSelection();
  const text = selection && !selection.isCollapsed ? selection.toString() : '';
  return text.trim() ? text : '';
}

/** Check whether the clicked element intersects selected text to avoid adding items for unrelated selections elsewhere. */
function selectionTouches(doc: Document, target: Element): boolean {
  const selection = viewOf(doc).getSelection();
  return Boolean(selection && !selection.isCollapsed && selection.containsNode(target, true));
}

/** Provider registered by context-menu-quote.ts for extra groups over selected text. hasMenu indicates existing registered items there. */
let selectionExtra: ((ctx: MenuContext, hasMenu: boolean) => MenuGroup[]) | null = null;
export function setSelectionExtra(fn: ((ctx: MenuContext, hasMenu: boolean) => MenuGroup[]) | null): void { selectionExtra = fn; }

// ---- Rendering ----

function menuStyleSheet(doc: Document): CSSStyleSheet | null {
  const known = sheets.get(doc);
  if (known) return known;
  let made: CSSStyleSheet | null = null;
  try {
    const Sheet = (viewOf(doc) as Window & typeof globalThis).CSSStyleSheet;
    const sheet = new Sheet();
    sheet.replaceSync(MENU_CSS);
    made = sheet;
  } catch {
    made = null;
  }
  sheets.set(doc, made);
  return made;
}

function isOpen(level: Level | null): boolean {
  return Boolean(level && level.host.hasAttribute('data-open'));
}

/** Focused item inside the shadow root. document.activeElement reports the host. */
function focusedItem(): HTMLElement | null {
  return (main?.root.activeElement ?? sub?.root.activeElement ?? null) as HTMLElement | null;
}

/** External focus target to restore on close, excluding menu hosts and body. */
function outsideActive(doc: Document = document): HTMLElement | null {
  const active = doc.activeElement;
  if (!isHTMLElement(active) || active === doc.body || active.classList.contains(HOST_CLASS)) return null;
  return active;
}

function inMenu(target: Node): boolean {
  return Boolean(main?.host.contains(target) || sub?.host.contains(target));
}

function makeLevel(doc: Document, id: string, isSub: boolean): Level {
  const host = make(doc, 'div', isSub ? `${HOST_CLASS} is-sub` : HOST_CLASS);
  host.id = id;
  // Exempt this menu from modal background blocking (blockBehind in modals.ts).
  host.setAttribute('data-lair-overlay-free', '');
  host.style.cssText = HOST_CLOSED;
  const root = host.attachShadow({ mode: 'open' });
  const sheet = menuStyleSheet(doc);
  if (sheet) root.adoptedStyleSheets = [sheet];
  else root.append(make(doc, 'style', '', MENU_CSS));
  const box = make(doc, 'div', MENU_CLASS);
  box.tabIndex = -1;
  box.setAttribute('role', 'menu');
  const why = make(doc, 'div', 'lair-ctx-why');
  why.id = `${id}-why`;
  why.hidden = true;
  const tip = make(doc, 'div', 'lair-ctx-tip');
  tip.id = `${id}-tip`;
  tip.hidden = true;
  tip.setAttribute('role', 'status');
  const level: Level = { host, root, box, why, tip, items: [] };
  box.addEventListener('click', event => {
    const el = elementOf(event.target)?.closest<HTMLElement>(`.${ITEM_CLASS}`);
    if (el && box.contains(el)) activate(el);
  });
  box.addEventListener('contextmenu', event => event.preventDefault());
  box.addEventListener('pointermove', onHover, { passive: true });
  box.addEventListener('focusin', event => {
    const el = elementOf(event.target)?.closest<HTMLElement>(`.${ITEM_CLASS}`);
    if (!el) return;
    const focused = itemOf.get(el);
    const reason = focused?.disabled ?? focused?.hint;
    // Clear the other menu's tooltip when focus moves between menus.
    const other = isSub ? main : sub;
    if (other && other !== level) hideTip(other);
    if (reason) showTip(level, el, reason);
    else hideTip(level);
    if (!isSub && state?.subOwner && el !== state.subOwner) closeSub();
  });
  box.addEventListener('scroll', () => {
    if (level.tip.hidden) return;
    // On scroll, reposition the tooltip relative to the moved focused item without clearing it.
    const active = elementOf(level.root.activeElement)?.closest<HTMLElement>(`.${ITEM_CLASS}`);
    const item = active ? itemOf.get(active) : undefined;
    const reason = item?.disabled ?? item?.hint;
    if (active && reason) showTip(level, active, reason);
    else hideTip(level);
  }, { passive: true });
  root.append(box, tip);
  doc.body.append(host);
  return level;
}

function hideTip(level: Level) {
  if (level.tip.hidden) return;
  level.tip.hidden = true;
  level.tip.textContent = '';
}

/** For items with reasons, fit the tooltip inside the window by trying right of the menu, then left, then directly below the item with overlap. */
function showTip(level: Level, el: HTMLElement, text: string) {
  const tip = level.tip;
  const view = viewOf(tip.ownerDocument);
  const pad = 6;
  tip.textContent = text;
  tip.style.left = '0px';
  tip.style.top = '0px';
  tip.hidden = false;
  const w = tip.offsetWidth;
  const h = tip.offsetHeight;
  const b = level.box.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  let left = b.right + pad;
  let top = r.top;
  if (left + w + pad > view.innerWidth) {
    left = b.left - pad - w;
    if (left < pad) {
      left = r.left;
      top = r.bottom + 2;
    }
  }
  left = Math.max(pad, Math.min(left, view.innerWidth - w - pad));
  top = Math.max(pad, Math.min(top, view.innerHeight - h - pad));
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
}

function render(level: Level, groups: MenuGroup[], allowSub: boolean, title?: string, defaultHint?: string) {
  const doc = level.host.ownerDocument;
  const fragment = doc.createDocumentFragment();
  const items: HTMLElement[] = [];
  const lead = groups.some(group => group.some(item => item.icon || item.checked !== undefined));
  if (title) {
    const head = make(doc, 'div', 'lair-ctx-head', title);
    head.setAttribute('aria-hidden', 'true');
    fragment.append(head);
  }
  groups.forEach((group, groupIndex) => {
    if (groupIndex > 0) {
      const separator = make(doc, 'div', 'lair-ctx-sep');
      separator.setAttribute('role', 'separator');
      fragment.append(separator);
    }
    // Use the first item's section as heading. Exclude it from items, focus, arrow navigation and clicks. Announce the group via role="group" and aria-label.
    const section = group[0]?.section;
    let holder: DocumentFragment | HTMLElement = fragment;
    if (section) {
      const wrap = make(doc, 'div');
      wrap.setAttribute('role', 'group');
      wrap.setAttribute('aria-label', section);
      const heading = make(doc, 'div', 'lair-ctx-gh', section);
      heading.setAttribute('aria-hidden', 'true');
      wrap.append(heading);
      fragment.append(wrap);
      holder = wrap;
    }
    for (const item of group) {
      const el = make(doc, 'div', ITEM_CLASS);
      const checkable = item.checked !== undefined;
      const hasSub = allowSub && subGroups(item).length > 0;
      el.tabIndex = -1;
      el.setAttribute('role', checkable ? 'menuitemcheckbox' : 'menuitem');
      if (checkable) el.setAttribute('aria-checked', String(item.checked));
      if (item.danger) el.classList.add('is-danger');
      if (item.tone) { el.classList.add('has-tone'); el.style.setProperty('--tone', item.tone); }
      if (item.disabled) {
        el.setAttribute('aria-disabled', 'true');
        el.setAttribute('aria-describedby', level.tip.id);
      } else if (item.hint) {
        el.setAttribute('aria-describedby', level.tip.id);
      }
      if (hasSub) {
        el.setAttribute('aria-haspopup', 'menu');
        el.setAttribute('aria-expanded', 'false');
      }
      if (lead) {
        const slot = make(doc, 'span', 'lair-ctx-ic');
        const name = item.checked ? 'check' : item.icon;
        if (name) slot.innerHTML = icon(name, 16);
        el.append(slot);
      }
      if (item.swatch) {
        const swatch = make(doc, 'span', 'lair-ctx-swatch');
        swatch.style.background = item.swatch;
        swatch.setAttribute('aria-hidden', 'true');
        el.append(swatch);
      }
      el.append(make(doc, 'span', 'lair-ctx-lb', item.label));
      if (item.dot) {
        const dot = make(doc, 'span', 'lair-ctx-dot');
        dot.setAttribute('aria-hidden', 'true');
        el.append(dot);
      }
      if (item.shortcut) el.append(make(doc, 'span', 'lair-ctx-key', item.shortcut));
      if (hasSub) {
        const caret = make(doc, 'span', 'lair-ctx-caret');
        caret.innerHTML = icon('caret-right', 12);
        el.append(caret);
      }
      itemOf.set(el, item);
      items.push(el);
      holder.append(el);
    }
  });
  level.defaultHint = defaultHint || undefined;
  level.why.textContent = level.defaultHint ?? '';
  level.why.hidden = !level.defaultHint;
  level.items = items;
  level.box.replaceChildren(fragment, level.why);
}

function closeHost(level: Level) {
  level.host.style.cssText = HOST_CLOSED;
  level.host.removeAttribute('data-open');
  hideTip(level);
  level.box.replaceChildren();
  level.items = [];
}

function place(level: Level, at: Placement) {
  const pad = 6;
  const box = level.host;
  // Fit within the owning document's viewport, including detached windows.
  const view = viewOf(box.ownerDocument);
  box.style.cssText = 'visibility:visible;pointer-events:auto;left:0px;top:0px';
  box.setAttribute('data-open', '');
  const w = box.offsetWidth;
  const h = box.offsetHeight;
  let left = at.x;
  let top = at.y;
  if (left + w + pad > view.innerWidth) left = at.altX - w;
  if (top + h + pad > view.innerHeight) top = at.altY - h;
  left = Math.max(pad, Math.min(left, view.innerWidth - w - pad));
  top = Math.max(pad, Math.min(top, view.innerHeight - h - pad));
  box.style.left = `${Math.round(left)}px`;
  box.style.top = `${Math.round(top)}px`;
}

// ---- Opening and closing ----

function firstFocusable(level: Level): HTMLElement | null {
  return level.items.find(el => {
    const item = itemOf.get(el);
    return item && !item.danger && !item.disabled;
  }) ?? level.items[0] ?? null;
}

function show(doc: Document, groups: MenuGroup[], ctx: MenuContext, at: Placement, origin: HTMLElement | null, refocus: boolean, started: number, anchored = false, extra?: ShowExtra): boolean {
  const clean = groups.filter(group => group.length > 0);
  if (!clean.length) return false;
  // Close any shared popover first. Abort opening if its close callback opens a popover or another menu.
  const prior = state;
  if (popoverHook) {
    popoverHook.close();
    if (popoverHook.open() || state !== prior) return false;
  }
  // Also close menus in other documents here. Only one may be open.
  close(false);
  // Abort if onClose opened another menu or popover. Overwriting it would lose its observer cleanup and onClose.
  if (state || popoverHook?.open()) return false;
  ensureLevels(doc);
  if (!main) return false;
  // When opening inside a native modal (command palette in the showModal top layer), move the host into that dialog.
  // Under body it would be inert and invisible beneath the top layer. Return it to body when opening elsewhere.
  const layer = ctx.target.closest<HTMLElement>('dialog[open]') ?? doc.body;
  for (const level of [main, sub]) if (level && level.host.parentElement !== layer) layer.append(level.host);
  const view = viewOf(doc);
  const abort = new AbortController();
  const { signal } = abort;
  state = { ctx, origin, refocus, openedAt: performance.now(), subOwner: null, abort, anchored, onClose: extra?.onClose };
  render(main, clean, true, extra?.title);
  const boxLabel = extra?.title || extra?.label;
  if (boxLabel) main.box.setAttribute('aria-label', boxLabel);
  else main.box.removeAttribute('aria-label');
  place(main, at);
  doc.addEventListener('keydown', onMenuKey, { capture: true, signal });
  doc.addEventListener('pointerdown', onOutsidePointer, { capture: true, signal });
  view.addEventListener('blur', () => close(false), { signal });
  view.addEventListener('resize', () => close(false), { signal });
  // Close on outside scrolling only for user input (wheel, trackpad or touch). Scroll events also include app-driven scrolling
  // such as streaming response autoscroll, which closed menus unexpectedly. Outside presses cover scrollbar drags. Handle wheel over xterm too.
  view.addEventListener('wheel', onScroll, { capture: true, passive: true, signal });
  view.addEventListener('touchmove', onScroll, { capture: true, passive: true, signal });
  (firstFocusable(main) ?? main.box).focus({ preventScroll: true });
  record(performance.now() - started);
  return true;
}

function closeSub() {
  if (!state?.subOwner || !sub) return;
  const owner = state.subOwner;
  state.subOwner = null;
  owner.setAttribute('aria-expanded', 'false');
  owner.classList.remove('is-open');
  closeHost(sub);
}

function openSub(owner: HTMLElement, focusFirst: boolean) {
  const item = itemOf.get(owner);
  const groups = subGroups(item);
  if (!state || !sub || !item || !groups.length || item.disabled) return;
  if (state.subOwner === owner) {
    if (focusFirst) firstFocusable(sub)?.focus({ preventScroll: true });
    return;
  }
  closeSub();
  render(sub, groups, false, undefined, item.submenuHint);
  sub.box.setAttribute('aria-label', item.label);
  const r = owner.getBoundingClientRect();
  place(sub, { x: r.right - 2, y: r.top - 7, altX: r.left + 2, altY: r.bottom + 7 });
  state.subOwner = owner;
  owner.setAttribute('aria-expanded', 'true');
  owner.classList.add('is-open');
  if (focusFirst) firstFocusable(sub)?.focus({ preventScroll: true });
}

/** Open menu target or null when closed. Lets views close menus originating in a list before rebuilding it. */
export function contextMenuTarget(): Element | null {
  return state?.ctx.target ?? null;
}

/** Update only text in lists with identical order and actions. Preserve menu focus and scroll. */
export function updateContextMenuText(target: Element, index: number, label: string, shortcut: string): void {
  if (state?.ctx.target !== target) return;
  const row = main?.items[index];
  const item = row && itemOf.get(row);
  if (item) {
    item.label = label;
    item.shortcut = shortcut;
  }
  const name = row?.querySelector('.lair-ctx-lb');
  const key = row?.querySelector('.lair-ctx-key');
  if (name) name.textContent = label;
  if (key) key.textContent = shortcut;
}

// If row alignment hides the opener, change the button receiving focus on close too.
export function setContextMenuOrigin(target: Element, origin: HTMLElement): void {
  if (state?.ctx.target === target) state.origin = origin;
}

/** Close the single open menu across all documents, including main and detached windows. */
export function closeContextMenu() {
  close(false);
}

/**
 * Close if the open target is inside root and, when supplied, also matches selector.
 * Use before rebuilding or clearing an entire list or card to close menus opened inside it.
 */
export function closeContextMenuIn(root: Node, selector?: string): void {
  if (!state) return;
  const target = state.ctx.target;
  if (!root.contains(target)) return;
  if (selector && !target.closest(selector)) return;
  close(false);
}

/**
 * Close if the target detached from its document and, when supplied, selector matches its ancestor chain.
 * Use after partial updates that reuse elements, only when the target actually disappeared. Avoid checking every render.
 */
export function closeContextMenuIfDetached(selector?: string): void {
  if (!state) return;
  const target = state.ctx.target;
  if (target.isConnected) return;
  if (selector && !target.closest(selector)) return;
  close(false);
}

function close(refocus: boolean) {
  if (!state) return;
  const current = state;
  // For terminal and keyboard menus, return remaining menu focus to the opener even on dismissal by scrolling or resizing without a focus change.
  let focusInMenu = false;
  try { focusInMenu = activeDoc.activeElement?.closest?.(`.${HOST_CLASS}`) != null; } catch { /* Window already closed. */ }
  closeSub();
  state = null;
  current.abort.abort();
  lastPoint = null;
  for (const level of [main, sub]) {
    if (!level) continue;
    try { closeHost(level); } catch { /* Window already closed. */ }
  }
  if ((refocus || (focusInMenu && current.refocus)) && current.origin?.isConnected) current.origin.focus({ preventScroll: true });
  try { current.onClose?.(); } catch (error) { console.error('context menu onClose failed', error); }
}

function activate(el: HTMLElement) {
  const item = itemOf.get(el);
  if (!item || !state) return;
  if (item.disabled) {
    el.focus({ preventScroll: true });
    return;
  }
  if (subGroups(item).length && main?.items.includes(el)) {
    openSub(el, true);
    return;
  }
  const { ctx, refocus } = state;
  close(refocus);
  item.run?.(ctx);
}

/** Shared path for direct and event-driven opening. Return true only on success. */
export function openContextMenu(groups: MenuGroup[], anchor: { x: number; y: number } | Element, opts: {
  source?: MenuSource;
  target?: Element;
  /** Document for coordinate-only opening. Default to the target document, then the main document. */
  doc?: Document;
  /** Nonselectable top heading also used as the menu box aria-label. */
  title?: string;
  /** Menu box aria-label without a visible heading. title takes precedence. */
  label?: string;
  /** Call exactly once when this menu closes. Never call if opening failed. */
  onClose?: () => void;
} = {}): boolean {
  const started = performance.now();
  const anchorEl = isElement(anchor) ? anchor : null;
  // Choose the anchor document, then target document, opts.doc and finally the main document.
  const doc = anchorEl?.ownerDocument ?? opts.target?.ownerDocument ?? opts.doc ?? document;
  if (anchorEl && closedByAnchor?.el === anchorEl && started - closedByAnchor.at < 600) { closedByAnchor = null; return false; }
  closedByAnchor = null;
  let at: Placement;
  if (anchorEl) {
    const r = anchorEl.getBoundingClientRect();
    at = { x: r.left, y: r.bottom, altX: r.right, altY: r.top };
  } else {
    const point = anchor as { x: number; y: number };
    at = { x: point.x, y: point.y, altX: point.x, altY: point.y };
  }
  const source = opts.source ?? (anchorEl ? 'keyboard' : 'mouse');
  const target = opts.target ?? anchorEl ?? doc.activeElement ?? doc.body;
  const ctx: MenuContext = { target, x: at.x, y: at.y, source, selectionText: selectionText(doc) };
  const active = outsideActive(doc);
  const origin = isHTMLElement(anchorEl) ? anchorEl : active;
  return show(doc, groups, ctx, at, origin, source === 'keyboard' || anchorEl !== null, started, anchorEl !== null, { title: opts.title, label: opts.label, onClose: opts.onClose });
}

/** Find the registration, call the provider and return true if opened. Preserve default behavior if nothing opens. */
function openFromEvent(target: Element, at: Placement, source: MenuSource, origin: HTMLElement | null, button?: Element): boolean {
  const hit = resolve(target);
  if (!hit) return false;
  const started = performance.now();
  const doc = target.ownerDocument;
  // Pass empty selection text for More to omit the selection group.
  const ctx: MenuContext = { target, x: at.x, y: at.y, source, selectionText: button ? '' : selectionText(doc) };
  let groups: MenuGroup[] | null;
  try {
    groups = hit.reg.build(hit.el, ctx);
  } catch (error) {
    console.error('context menu build failed', error);
    return false;
  }
  // Append the selection group over selected text. Open with just that group if there are no other items.
  if (!button && selectionExtra && ctx.selectionText && selectionTouches(doc, target)) {
    const hasMenu = Boolean(groups && groups.some(group => group.length > 0));
    if (hasMenu || hit.reg.selectionFallback)
    groups = [...(hasMenu ? groups! : []), ...selectionExtra(ctx, hasMenu)];
  }
  if (!groups || !groups.some(group => group.length > 0)) return false;
  // Restore terminal focus even for mouse menus so keystrokes cannot disappear into a hidden menu.
  const anchored = hit.reg.anchored === true || button !== undefined;
  const anchorOrigin = button !== undefined ? origin : anchored && isHTMLElement(hit.el) ? hit.el : origin;
  const pressed = button;
  const onClose = pressed ? () => { pressed.setAttribute('aria-expanded', 'false'); hit.reg.onClose?.(); } : hit.reg.onClose;
  const opened = show(doc, groups, ctx, at, anchorOrigin, source === 'keyboard' || hit.reg.terminal === true, started, anchored, { onClose });
  if (opened) {
    button?.setAttribute('aria-expanded', 'true');
    hit.reg.onOpen?.();
  }
  return opened;
}

/**
 * Open the target's context menu below the More button using the same registration lookup and build as right-click, with empty selection text.
 * Pressing the button again only closes the menu. Return true if opened and synchronize aria-expanded on open and close.
 */
export function openContextMenuFor(target: Element, button: Element): boolean {
  const started = performance.now();
  if (closedByAnchor?.el === button && started - closedByAnchor.at < 600) { closedByAnchor = null; return false; }
  closedByAnchor = null;
  const r = button.getBoundingClientRect();
  const at = { x: r.left, y: r.bottom, altX: r.right, altY: r.top };
  return openFromEvent(target, at, 'keyboard', isHTMLElement(button) ? button : null, button);
}

// ---- Interaction ----

function onMenuKey(event: KeyboardEvent) {
  if (!state || !main) return;
  const key = event.key;
  if (key === 'ContextMenu' || (key === 'F10' && event.shiftKey)) {
    close(true);
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  // When shortcuts such as command palette, find or F6 move focus outside, close the menu and let the destination handle the key.
  // Opening always focuses the menu, so external focus indicates a subsequent move.
  if (!activeDoc.activeElement?.closest?.(`.${HOST_CLASS}`)) {
    close(false);
    return;
  }
  const current = focusedItem();
  const subOpen = isOpen(sub);
  const inSub = Boolean(subOpen && sub && current && sub.root.activeElement === current);
  const level = inSub && sub ? sub : main;
  const items = level.items;
  const count = items.length;
  const index = current ? items.indexOf(current) : -1;
  const move = (to: number) => {
    if (count) items[(to + count) % count].focus({ preventScroll: false });
  };
  let handled = true;
  if (key === 'ArrowDown') move(index < 0 ? 0 : index + 1);
  else if (key === 'ArrowUp') move(index < 0 ? count - 1 : index - 1);
  else if (key === 'Home') move(0);
  else if (key === 'End') move(count - 1);
  else if (key === 'ArrowRight') {
    if (!inSub && current && subGroups(itemOf.get(current)).length) openSub(current, true);
  } else if (key === 'ArrowLeft') {
    if (inSub && state.subOwner) {
      const owner = state.subOwner;
      closeSub();
      owner.focus({ preventScroll: true });
    }
  } else if (key === 'Escape') {
    if (inSub && state.subOwner) {
      const owner = state.subOwner;
      closeSub();
      owner.focus({ preventScroll: true });
    } else close(true);
  } else if (key === 'Enter' || key === ' ') {
    if (current && index >= 0) activate(current);
  } else if (key === 'Tab') {
    close(true);
  } else if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
    const letter = key.toLowerCase();
    for (let step = 1; step <= count; step++) {
      const candidate = items[(Math.max(index, -1) + step + count) % count];
      if (itemOf.get(candidate)?.label.charAt(0).toLowerCase() === letter) {
        candidate.focus({ preventScroll: false });
        break;
      }
    }
  } else handled = false;
  if (handled) {
    event.preventDefault();
    event.stopPropagation();
  }
}

function onOutsidePointer(event: PointerEvent) {
  const target = event.target;
  if (!isNode(target)) return;
  if (inMenu(target)) return;
  const origin = state?.anchored ? state.origin : null;
  closedByAnchor = origin && origin.contains(target) ? { el: origin, at: performance.now() } : null;
  close(false);
}

function onScroll(event: Event) {
  if (!state || performance.now() - state.openedAt < SCROLL_GUARD_MS) return;
  const target = event.target;
  if (isNode(target) && inMenu(target)) return;
  close(false);
}

/** A pointer inside the triangle formed by its previous position and the submenu's two nearest corners is moving toward the submenu. */
function inSafeTriangle(from: { x: number; y: number }, to: { x: number; y: number }): boolean {
  if (!state?.subOwner || !sub || !isOpen(sub)) return false;
  const owner = state.subOwner.getBoundingClientRect();
  const box = sub.box.getBoundingClientRect();
  const nearX = box.left >= owner.left ? box.left : box.right;
  const a = { x: nearX, y: box.top };
  const b = { x: nearX, y: box.bottom };
  const side = (p1: { x: number; y: number }, p2: { x: number; y: number }, p3: { x: number; y: number }) => (p1.x - p3.x) * (p2.y - p3.y) - (p2.x - p3.x) * (p1.y - p3.y);
  const d1 = side(to, from, a);
  const d2 = side(to, a, b);
  const d3 = side(to, b, from);
  const negative = d1 < 0 || d2 < 0 || d3 < 0;
  const positive = d1 > 0 || d2 > 0 || d3 > 0;
  return !(negative && positive);
}

function onHover(event: PointerEvent) {
  if (event.pointerType === 'touch' || !state || !main) return;
  const previous = lastPoint;
  lastPoint = { x: event.clientX, y: event.clientY };
  const el = elementOf(event.target)?.closest<HTMLElement>(`.${ITEM_CLASS}`);
  if (!el) return;
  if (el === focusedItem()) {
    // Open the submenu even on hovering the initially focused first item, e.g. a menu with a single submenu.
    if (main.items.includes(el) && state.subOwner !== el && subGroups(itemOf.get(el)).length) openSub(el, false);
    return;
  }
  const inMain = main.items.includes(el);
  if (inMain && state.subOwner && el !== state.subOwner && previous && inSafeTriangle(previous, lastPoint)) return;
  el.focus({ preventScroll: true });
  if (inMain && subGroups(itemOf.get(el)).length) openSub(el, false);
}

// ---- Document events ----

function onContextMenuEvent(event: MouseEvent) {
  const target = elementOf(event.target);
  if (!target) return;
  if (target.closest(`.${HOST_CLASS}`)) {
    event.preventDefault();
    return;
  }
  if (event.defaultPrevented) return;
  if (isWebClient() && event.shiftKey) return;
  // Apply the terminal exception only to mouse right-clicks. Leave keyboard-generated contextmenu events to shell programs.
  if (skipTarget(target) && (performance.now() - lastMenuKeyAt < 400 || !terminalRegistered(target))) return;
  const now = performance.now();
  // Avoid reopening on contextmenu after Shift+F10 or Menu already opened on keydown.
  if (state && now - lastKeyOpenAt < 400) {
    event.preventDefault();
    return;
  }
  const kind = (event as PointerEvent).pointerType;
  const fromTouch = kind ? kind === 'touch' : now - lastTouchAt < 800;
  if (fromTouch) {
    // The pointer handler opens on phone long press. For the same target, only suppress the OS contextmenu event.
    const hit = resolve(target);
    if (!hit?.reg.longPress) return;
    event.preventDefault();
    if (press && !press.opened && press.timer) fireLongPress(press);
    return;
  }
  const origin = outsideActive(target.ownerDocument);
  const at = { x: event.clientX, y: event.clientY, altX: event.clientX, altY: event.clientY };
  if (openFromEvent(target, at, 'mouse', origin)) event.preventDefault();
}

function onKeyOpen(doc: Document, event: KeyboardEvent) {
  if (event.defaultPrevented) return;
  if (!(event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))) return;
  const active = doc.activeElement;
  if (!active || active === doc.body || active === doc.documentElement) return;
  if (active.closest(`.${HOST_CLASS}`) || skipTarget(active)) return;
  // Use the same openContextMenuFor path as clicking More.
  if (active instanceof HTMLElement && active.matches('[data-context-more]')) {
    active.click();
    lastKeyOpenAt = performance.now();
    event.preventDefault();
    return;
  }
  const r = active.getBoundingClientRect();
  const at = { x: r.left, y: r.bottom, altX: r.right, altY: r.top };
  if (openFromEvent(active, at, 'keyboard', active as HTMLElement)) {
    lastKeyOpenAt = performance.now();
    event.preventDefault();
  }
}

/** Cancel pending long press when pane map dragging begins to prevent an overlapping menu. */
export function cancelLongPress() {
  if (!press) return;
  window.clearTimeout(press.timer);
  press.abort.abort();
  press = null;
}

function fireLongPress(current: LongPress) {
  window.clearTimeout(current.timer);
  current.timer = 0;
  const origin = outsideActive(current.target.ownerDocument);
  const at = { x: current.x, y: current.y, altX: current.x, altY: current.y };
  current.opened = openFromEvent(current.target, at, 'touch', origin);
}

function swallowClick(event: Event) {
  event.preventDefault();
  event.stopPropagation();
}

function onPointerDown(event: PointerEvent) {
  if (event.pointerType !== 'touch') return;
  lastTouchAt = performance.now();
  cancelLongPress();
  if (!event.isPrimary || !joinedSelector) return;
  let target = elementOf(event.target);
  if (!target || target.closest(`.${HOST_CLASS}`) || skipTarget(target)) return;
  if (!resolve(target)?.reg.longPress) {
    // Unfocused pane body buttons initially skip hit testing to suppress hover. The pane restores them on this press (pane-armed in app.css).
    // On hybrid mouse and touch devices the initial target is the outer bubble. Hit-test the same point once more only if no menu was found.
    const again = elementOf(target.ownerDocument.elementFromPoint(event.clientX, event.clientY));
    if (!again || again === target || again.closest(`.${HOST_CLASS}`) || skipTarget(again) || !resolve(again)?.reg.longPress) return;
    target = again;
  }
  const abort = new AbortController();
  const { signal } = abort;
  const current: LongPress = { x: event.clientX, y: event.clientY, target, timer: 0, opened: false, abort };
  const doc = target.ownerDocument;
  current.timer = window.setTimeout(() => fireLongPress(current), LONG_PRESS_MS);
  press = current;
  doc.addEventListener('pointermove', move => {
    if (move.pointerId !== event.pointerId || current.opened) return;
    if (Math.hypot(move.clientX - current.x, move.clientY - current.y) > LONG_PRESS_SLOP) cancelLongPress();
  }, { passive: true, signal });
  doc.addEventListener('pointerup', () => {
    if (current.opened) {
      // Suppress one release click to avoid activating a menu item or underlying row.
      doc.addEventListener('click', swallowClick, { capture: true, once: true });
      window.setTimeout(() => doc.removeEventListener('click', swallowClick, { capture: true }), 500);
    }
    if (press === current) cancelLongPress();
  }, { signal });
  doc.addEventListener('pointercancel', () => {
    if (press === current) cancelLongPress();
  }, { signal });
}

/**
 * Install handlers once per document without per-row or per-bubble handlers. Call once without arguments at startup for the main window,
 * and pass the child document for a detached window. The returned function removes that document's handlers and closes its open menu.
 * Repeated registration for the same document returns the original cleanup function without adding handlers.
 */
export function wireContextMenu(doc: Document = document): () => void {
  const known = wiredDocs.get(doc);
  if (known) return known;
  const abort = new AbortController();
  const { signal } = abort;
  doc.addEventListener('contextmenu', onContextMenuEvent, { signal });
  doc.addEventListener('keydown', event => onKeyOpen(doc, event), { signal });
  // Record only the timestamp in capture phase to detect menu keys even when xterm handles them and stops propagation.
  doc.addEventListener('keydown', event => {
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) lastMenuKeyAt = performance.now();
  }, { capture: true, passive: true, signal });
  doc.addEventListener('pointerdown', onPointerDown, { passive: true, signal });
  // Prebuild host, shadow root and styles once while idle to save about 14 ms on first open. Later openings change only shadow content.
  const prepare = () => {
    if (signal.aborted || state) return;
    ensureLevels(doc);
  };
  const view = viewOf(doc);
  if (typeof view.requestIdleCallback === 'function') view.requestIdleCallback(prepare, { timeout: 5000 });
  else window.setTimeout(prepare, 1500);
  const release = () => {
    if (signal.aborted) return;
    abort.abort();
    wiredDocs.delete(doc);
    if (state && activeDoc === doc) close(false);
    cancelLongPress();
    savedLevels.delete(doc);
    sheets.delete(doc);
  };
  wiredDocs.set(doc, release);
  return release;
}
