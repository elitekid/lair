import { NODE, type Frame, type Node, type Point, type Rect, type WindowInfo } from './bridge';
import type { Device } from './channel';
import type { Judge, Reader } from './judge';
import type { Clock } from './time';

export const noApp = 'no app to work in (none opened yet, or it has quit); use app(name) or open(name)';
export const noPicture = 'no picture of this app yet; wait for its window';
export const center = (r: Rect) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
export const inside = (r: Rect, p: Point) =>
  p.x >= r.x && p.y >= r.y && p.x < r.x + r.w && p.y < r.y + r.h;
export const grow = (r: Rect, n: number) =>
  ({ x: r.x - n, y: r.y - n, w: r.w + n * 2, h: r.h + n * 2 });
export const enabled = (e: Node) => !!(e.flags & NODE.enabled);
export const local = (p: Point, origin: Point) => ({ x: p.x - origin.x, y: p.y - origin.y });
const pressed = (e: Node) =>
  ['Button', 'CheckBox', 'RadioButton', 'Link', 'MenuItem', 'PopUpButton', 'MenuButton', 'Tab', 'TextField', 'TextArea', 'SearchField', 'SecureTextField', 'ComboBox'].includes(e.role);
export const frameArea = (f: Frame): Rect => ({ x: 0, y: 0, w: f.width, h: f.height });

/** Blacks out the password fields: an app may show what is in one for a moment, or as long as asked. */
export function hidden(f: Frame, nodes: Node[]): Frame {
  for (const { rect, flags } of nodes) {
    if (!(flags & NODE.secret)) continue;
    const p = local(rect, f.origin);
    const left = Math.max(0, Math.floor(p.x));
    const right = Math.min(f.width, Math.ceil(p.x + rect.w));
    if (left >= right) continue;
    for (let y = Math.max(0, Math.floor(p.y)); y < Math.min(f.height, Math.ceil(p.y + rect.h)); y++) {
      f.data.fill(0, (y * f.width + left) * 4, (y * f.width + right) * 4);
    }
  }
  return f;
}

/** The frame without what lies left of or above the window, `d` being where the frame starts counted from it. */
export function from(f: Frame, d: Point): Frame {
  const x = Math.max(0, Math.round(-d.x));
  const y = Math.max(0, Math.round(-d.y));
  if (!x && !y || x >= f.width || y >= f.height) return f;
  const width = f.width - x;
  const height = f.height - y;
  const data = new Uint8Array(width * height * 4);
  for (let row = 0; row < height; row++) {
    const at = ((row + y) * f.width + x) * 4;
    data.set(f.data.subarray(at, at + width * 4), row * width * 4);
  }
  return { ...f, width, height, data, origin: { x: f.origin.x + x, y: f.origin.y + y } };
}

export class View {
  readonly b: Device;
  readonly clock: Clock;
  readonly j: Judge;
  readonly reader: Reader;
  pid = 0;
  /** A window picked by its title, with the windows that were open then. */
  chosen?: { id: string; old: Set<string> };
  entered = new Set<string>();
  wrote: string[] = [];
  held = new Map<number, Node>();
  asked?: Node;
  /** Set by input(), which every input to an app goes through. */
  sent = false;
  /** What was last read of each program: numbers and keys meant for it do not carry over to something else. */
  private seen = new Map<number, {
    window: string; w: number; h: number; ids: Set<string>; acted: boolean; scrolled: boolean; named?: string | true; born: number;
  }>();

  /** What a person presses or types into, as last read: something a page can lay a box over. */
  pressables: Node[] = [];

  release() {
    // With a cell goes its list, to tell later whether the cell is still inside it.
    const ids = [...this.held.values()].flatMap(e => e.list === undefined ? [e.id] : [e.id, e.list]);
    if (this.asked) ids.push(this.asked.id);
    try {
      this.b.release([...ids, ...this.pressables.map(e => e.id)]);
    } catch (error) {
      // Only a release that keeps nothing lets go of an accessibility thread a program has stalled.
      if (ids.length) throw error;
      this.pressables = [];
      this.b.release([]);
    }
  }
  private next = 1;
  drawn = 0;
  log: string[] = [];

  constructor(device: Device, clock: Clock, judge: Judge, reader: Reader) {
    this.b = device;
    this.clock = clock;
    this.j = judge;
    this.reader = reader;
  }

  /** Where the window of the last picture stood; pictures and what is read in them count from it. */
  private framed: Rect = { x: 0, y: 0, w: 0, h: 0 };

  private reads = 0;
  /** Places found covered, each with the number of reads made by then. */
  private doubted = new Map<string, number>();

  /**
   * Whether to refuse a place given in numbers. What lies over it may have come since the last read, so it is
   * refused until the window was read again; after that the cover is meant, for as long as it lies there.
   */
  doubt(p: Point, covered: boolean) {
    const key = `${this.pid},${p.x},${p.y}`;
    if (!covered) {
      this.doubted.delete(key);
      return false;
    }
    const since = this.doubted.get(key) ?? this.reads;
    this.doubted.set(key, since);
    return this.reads <= since;
  }

  private remember(windows = this.windows()) {
    this.reads++;
    const w = windows.find(w => !w.popup) ?? windows[0];
    if (w) this.seen.set(this.pid, {
      window: w.id, w: w.rect.w, h: w.rect.h, ids: new Set(windows.map(w => w.id)), acted: false, scrolled: false,
      born: this.b.born(this.pid),
    });
  }

  /**
   * The window named by app(title), or whatever a program we launched shows (true), takes the keys; a place given
   * in numbers still needs a read.
   */
  handOn(window: string | true = true) {
    const seen = this.seen.get(this.pid);
    if (seen) seen.named = window;
  }

  /** open() started the program: what it shows after its first window is its own doing. */
  launched = false;

  scrolls = 0;

  scrolled() {
    this.scrolls++;
    const seen = this.seen.get(this.pid);
    if (seen) seen.scrolled = true;
  }

  /**
   * Why input for window `w` would not reach what was read; '' when it would. A window that comes after our own
   * input takes our keys, but not numbers: those were read somewhere else.
   */
  strayed(w: WindowInfo, keys = false) {
    const seen = this.seen.get(this.pid);
    if (!seen) return '';
    // A new process can get the same numbers, for itself and for its windows.
    if (seen.born !== this.b.born(this.pid)) return 'the app was started anew since you last read it, so nothing was sent; look at it first';
    const other = w.popup ? !seen.ids.has(w.id) && !seen.acted : w.id !== seen.window && !(keys && (seen.acted || seen.named === true || seen.named === w.id));
    if (other) return `the window "${w.title}" is not the one you last read, so nothing was sent; look at it first (text(), find)`;
    if (keys) return '';
    if (seen.scrolled) return 'the window was scrolled since you last read it, so that place may hold something else; look first (text(), find) or name what to use';
    if (!w.popup && !seen.acted && (w.rect.w !== seen.w || w.rect.h !== seen.h)) {
      return 'the window changed its size since you last read it, so nothing was sent; look at it first';
    }
    return '';
  }

  alive() {
    return !!this.pid && this.b.alive(this.pid);
  }

  windows() {
    const list = this.pid ? this.b.windows(this.pid) : [];
    const chosen = this.chosen;
    const at = chosen ? list.findIndex(w => w.id === chosen.id) : -1;
    if (!chosen || at < 0) return list;
    // It stands before the program's other windows of that time; its dialogs, popups and new windows still come first.
    return list.filter((w, i) => i >= at || w.popup || w.dialog || !chosen.old.has(w.id));
  }

  window() {
    const windows = this.windows();
    return windows.find(w => !w.popup) ?? windows[0];
  }

  /** Every program's windows, and those with this title: the whole title first, or else a part of it. */
  titled(name: string) {
    const open = this.b.pids().flatMap(p => this.b.windows(p)).filter(w => !w.popup);
    const want = name.toLowerCase();
    let found = open.filter(w => w.title.toLowerCase() === want);
    if (!found.length && want) found = open.filter(w => w.title.toLowerCase().includes(want));
    return { open, found };
  }

  target() {
    const w = this.window();
    if (!w) throw Error(noApp);
    return w;
  }

  /** Until this time the accessibility tree may still tell where things were before a scroll. */
  stale = 0;

  /** Windows that have been read with their page. */
  private loaded = new Set<string>();

  /**
   * The elements of one window. A Chromium window read for the first time can still be without its page, a
   * document that has no size yet: that window is read again once the page is there.
   */
  private read(window: string, limit: number, budget: number) {
    let part = this.b.snapshot(window, limit, budget);
    if (this.loaded.has(window)) return part;
    this.loaded.add(window);
    const unbuilt = () => part.nodes.some(n => n.role === 'WebArea') && !part.nodes.some(n => n.role === 'WebArea' && n.rect.w > 0);
    const end = this.clock.now() + 1500;
    while (unbuilt() && this.clock.now() < end) {
      this.clock.pause(100);
      part = this.b.snapshot(window, limit, budget);
    }
    return part;
  }

  scan(limit = 1500, budget = 700) {
    if (this.stale > this.clock.now()) this.clock.pause(this.stale - this.clock.now());
    const start = this.clock.now();
    const windows = this.windows();
    const root = windows.findIndex(w => !w.popup);
    const nodes: Node[] = [];
    let whole = windows.length > 0;
    let title = '';
    let origin: Rect = { x: 0, y: 0, w: 0, h: 0 };
    for (const w of windows.slice(0, root === -1 ? 1 : root + 1)) {
      title = w.title;
      origin = w.rect;
      const left = Math.ceil(start + budget - this.clock.now());
      if (left <= 0 || nodes.length >= limit) {
        whole = false;
        continue;
      }
      const part = this.read(w.id, limit - nodes.length, left);
      whole &&= part.whole;
      for (const node of part.nodes) node.window = w.id;
      nodes.push(...part.nodes);
    }
    this.remember(windows);
    // Chromium on Windows keeps an old text on the group of a date or time field; its parts hold what it shows.
    if (this.b.platform === 'windows') {
      const parts = new Map<number, number>();
      for (const n of nodes) if (n.role === 'Incrementor') parts.set(n.parent, (parts.get(n.parent) ?? 0) + 1);
      for (const n of nodes) if (n.role === 'Group' && parts.get(n.id)! > 1) n.value = '';
    }
    const labels = this.j.label(nodes);
    nodes.forEach((node, i) => {
      node.name = labels[i];
    });
    const byId = new Map(nodes.map(n => [n.id, n]));
    for (const node of nodes) {
      if (node.role !== 'Cell') continue;
      // A tree view puts a cell of one column inside a cell of the row's table.
      for (let e = byId.get(node.parent), i = 0; e && i < 3; e = byId.get(e.parent), i++) {
        if (e.role !== 'Table' && e.role !== 'Outline') continue;
        node.list = e.id;
        break;
      }
    }
    whole &&= nodes.length < limit && this.clock.now() - start < budget;
    this.pressables = nodes.filter(pressed);
    return { nodes, whole, title, origin };
  }

  /**
   * A scan with the elements an outline lists. GTK keeps the items of closed menus in its tree, without a size:
   * listed, they push the window's content off the outline. The empty cells of a sheet do the same.
   */
  listing(limit: number, budget?: number) {
    const closed = (e: Node) => (e.rect.w <= 0 || e.rect.h <= 0) && ['Menu', 'MenuItem', 'Splitter'].includes(e.role) ||
      e.autoId === 'sheet-cell' && !e.value;
    let scan = this.scan(limit + 1, budget);
    if (scan.nodes.length > limit && scan.nodes.some(closed)) scan = this.scan(1500, budget);
    return { ...scan, listed: scan.nodes.filter(e => !closed(e)) };
  }

  outline(limit: number) {
    const { listed, origin } = this.listing(limit);
    return listed.slice(0, limit).map(e => this.j.line(e, e.name, origin)).join('\n') +
      (listed.length > limit ? '\n… more' : '');
  }

  hold(e: Node, origin: Point) {
    const id = this.next++;
    this.held.set(id, e);
    return {
      _e: id, role: e.role, name: e.name, value: e.value,
      ...local(center(e.rect), origin), w: e.rect.w, h: e.rect.h,
      enabled: enabled(e), focused: !!(e.flags & NODE.focused), selected: !!(e.flags & NODE.selected),
    };
  }

  frame() {
    const windows = this.windows();
    const w = windows.find(w => !w.popup) ?? windows[0];
    if (!w) throw Error(noApp);
    const f = this.b.capture(w.id) ?? this.b.nextFrame(w.id, 0, 400);
    if (!f) throw Error(noPicture);
    this.framed = w.rect;
    this.remember(windows);
    return f;
  }

  sample() {
    const w = this.window();
    const f = w && this.b.capture(w.id);
    return f ? this.j.sample(f, frameArea(f)) : new Uint8Array();
  }

  /** Where a frame starts, counted from the window: a popup left of or above it makes the picture larger. */
  offset(f: Frame) {
    return local(f.origin, this.framed);
  }

  private before: Uint8Array = new Uint8Array();
  lastInput = -Infinity;
  /** The last input was typed text, which a shortcut after it follows in order. */
  byText = false;
  typed = false;
  filled: Rect[] = [];
  private handed = -Infinity;
  private base: Uint8Array = new Uint8Array();
  private skip: Rect[] = [];
  moved = false;

  input() {
    this.sent = true;
    const seen = this.seen.get(this.pid);
    if (seen) seen.acted = true;
    const now = this.clock.now();
    if (now - this.lastInput > 60) this.before = this.sample();
    this.byText = false;
    this.lastInput = this.clock.now();
  }

  settle() {
    const time = this.clock;
    if (time.now() - this.lastInput > 700) return;
    let sample = this.sample();
    let changed = time.now();
    while (time.now() - this.lastInput < 700) {
      time.pause(8);
      const next = this.sample();
      if (this.j.differ(next, sample) > 0.0003) {
        sample = next;
        changed = time.now();
      }
      if (this.j.differ(sample, this.before) < 0.012) {
        if (time.now() - this.lastInput > 420) return;
      } else if (time.now() - Math.max(changed, this.lastInput) > 80) return;
    }
  }

  // Exclude the submitted fields and the button itself from the reaction.
  private elsewhere(next: Uint8Array) {
    if (this.base.length !== next.length) return false;
    const r = this.target().rect;
    const masked = next.slice();
    let i = 0;
    for (let y = 0; y < r.h; y += 3) {
      for (let x = y % 5; x < r.w; x += 5) {
        if (next[i] !== this.base[i] && this.skip.some(s => inside(s, { x: x + r.x, y: y + r.y }))) {
          masked[i] = this.base[i];
        }
        i++;
      }
    }
    return Math.round(this.j.differ(masked, this.base) * masked.length) >= 8;
  }

  /** Wait for what the button that took the typed text does: a dialog applies and closes, a record is saved. */
  reacted() {
    const t = this.clock;
    let last = this.base;
    let changed = t.now();
    let seen = false;
    while (t.now() - this.handed < 420) {
      if (!this.moved) {
        const next = this.sample();
        if (this.j.differ(last, next) > 0) {
          last = next;
          seen = this.elsewhere(next);
          changed = t.now();
        }
        if (seen && t.now() - changed > 80) break;
      }
      t.pause(8);
    }
  }

  turnTo(button?: Node) {
    if (button && !['Button', 'Link', 'MenuButton'].includes(button.role)) return;
    const t = this.clock;
    this.reacted();
    if (!this.typed) return;
    this.typed = false;
    this.handed = t.now();
    this.base = button ? this.sample() : new Uint8Array();
    this.moved = !this.base.length || !this.filled.length;
    this.skip = button ? [...this.filled, grow(button.rect, 6)] : [];
    this.filled = [];
  }
}
