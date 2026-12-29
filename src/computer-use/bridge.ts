// What the computer-use runner needs from Windows and Linux. native/computer-windows and native/computer-linux
// implement this; the macOS helper (native/computer-use/helper.swift) is the behaviour to match.
// Every call is synchronous: the model's program runs synchronously in a worker thread.

/** In the error of real input that was not sent because another window would have received it. */
export const NOT_THE_TARGET = 'another window would receive it';

/** Desktop coordinates in physical pixels. */
export interface Point { x: number; y: number }
export interface Rect { x: number; y: number; w: number; h: number }
export type Button = 'left' | 'right' | 'middle';
/** Already mapped to the platform: the runner turns `cmd` into `ctrl` before it gets here. */
export type Mod = 'ctrl' | 'shift' | 'alt' | 'meta';

/** Bits of `Node.flags`. */
export const NODE = {
  enabled: 1, focused: 2, selected: 4, offscreen: 8,
  /** Has a press action (invoke, default action, AT-SPI click). */
  invoke: 16,
  /** Its value can be set through accessibility. */
  settable: 32,
  toggle: 64, checked: 128, selectable: 256, expandable: 512, expanded: 1024,
  scrollable: 2048, range: 4096, editableText: 8192, secret: 16384,
  /** Windows: the box Edge's PDF viewer lays over the form field that has the focus or was just clicked. */
  overlay: 32768,
  /** Windows: part of a page of that viewer, where accessibility neither gives the focus nor enters text. */
  pdf: 65536,
} as const;

export interface Node {
  /** Handle for the calls below. Valid until `release()`, or until the element is gone. */
  id: number;
  /** Identity of the element itself: equal for two snapshots of the same thing (UIA RuntimeId, AT-SPI object path). */
  key: string;
  /** `id` of the parent in the same snapshot, -1 for a root. */
  parent: number;
  /** For a cell, set by the view: the id of the table or outline it is in. */
  list?: number;
  depth: number;
  /**
   * macOS role names without the AX prefix, so programs and the guide are the same everywhere:
   * Window Dialog Sheet Button CheckBox RadioButton TextField TextArea SearchField SecureTextField ComboBox
   * PopUpButton MenuButton MenuBar Menu MenuItem Link Slider Image Cell Row Column List Table Outline
   * Tab TabGroup Toolbar Group ScrollArea ScrollBar Splitter Heading StaticText WebArea DateField
   * Incrementor ProgressIndicator Switch Unknown.
   */
  role: string;
  /** The label a person reads. Empty when the element has none of its own. */
  name: string;
  /** Text or state of the element ('1'/'0' for check boxes and radio buttons, a number for sliders). */
  value: string;
  /** The developer's identifier when there is one (AutomationId, AT-SPI accessible-id). */
  autoId: string;
  rect: Rect;
  flags: number;
  /** The window it was read from; set by the runner. */
  window?: string;
}

export interface WindowInfo {
  /** Window handle: HWND or X11/portal window id as text. */
  id: string;
  pid: number;
  /** Program name without extension, as `open` and `app` take it. */
  app: string;
  title: string;
  rect: Rect;
  /** A dialog, a popup or a menu belonging to another window of the same program. */
  dialog: boolean;
  popup: boolean;
  minimized: boolean;
}

export interface Frame {
  width: number;
  height: number;
  /** BGRA, 4 * width bytes per row. */
  data: Uint8Array;
  /** Where the top left pixel is on the desktop. */
  origin: Point;
  /** Monotonic milliseconds, on the clock of `clock()`. */
  at: number;
}

export interface Bridge {
  platform: 'windows' | 'x11' | 'wayland';
  /** Monotonic milliseconds. */
  clock(): number;

  // Programs and windows.
  /** Start a program (or open `path` with it) without giving it the front where the OS allows. Returns its pid, or null when there is no such program. */
  open(app: string, path: string | null): number | null;
  /** The pid of a running program with a window, by name, or null. */
  running(app: string): number | null;
  /** Every program with a window on the desktop, the front-most first. */
  pids(): number[];
  alive(pid: number): boolean;
  /** Top-level windows of the program, the front-most first, including its dialogs, popups and menus. */
  windows(pid: number): WindowInfo[];
  /** The window the user sees in front; `pid` 0 when there is none. */
  front(): { pid: number; window: string };
  /** Whether a real press at the point reaches the program of this window, not something lying over it. */
  reaches(window: string, point: Point): boolean;
  /** Windows only: the program and window class on top at the point. */
  cover(point: Point): string;
  /** When the process started, in any unit that differs between two of them; 0 where it cannot be told. */
  born(pid: number): number;
  /** Bring a window to the front. True only once it is confirmed to be there. */
  /** `back` returns the front to the window that had it, so nothing of it is left to restore. */
  activate(window: string, back?: boolean): boolean;
  /** Let held buttons and keys go where the pointer is. */
  letGo(): void;
  /** Drop the record of a raised window, so that `close()` leaves the front as it is. */
  forgetRaise(): void;
  /** Windows only: put a window over the others without giving it the keyboard, which keeps a held button held. */
  lift(window: string): boolean;
  /** Show a minimized window again without giving it the front. */
  restore(window: string): void;
  pointer(): Point;
  movePointer(point: Point): void;
  /** Milliseconds since the user's last own key, button or pointer input. Input sent through this bridge does not count. */
  userIdle(): number;

  // Accessibility. All of these work while the window is covered and do not move the focus of the desktop.
  /** Elements of the window in document order. `whole` is false when the limit or the time cut it off. */
  snapshot(window: string, limit: number, budgetMs: number): { nodes: Node[]; whole: boolean };
  /** Read one element again, or null when it is gone. */
  node(id: number): Node | null;
  at(window: string, point: Point): Node | null;
  focused(window: string): Node | null;
  /**
   * Whether an element of a web page is out of a person's reach, under something else of the page even once it
   * was scrolled into view (which this does when needed). With `at`, only what lies at that point is asked and
   * nothing is scrolled. False when that cannot be told.
   */
  covered?(id: number, at?: Point): boolean;
  /** Press it. True when the program took the request (a dialog that opens may answer late); never send it twice. */
  invoke(id: number): boolean;
  focus(id: number): boolean;
  setValue(id: number, text: string): boolean;
  /** Insert at the caret, replacing the selection. */
  insertText(id: number, text: string): boolean;
  text(id: number): string | null;
  selectText(id: number, start: number, length: number): boolean;
  selectedText(id: number): string | null;
  range(id: number): { value: number; min: number; max: number } | null;
  setRange(id: number, value: number): boolean;
  expand(id: number, open: boolean): boolean;
  /** Select exactly these items of one list, tree or table. False when the control does not take it. */
  select(ids: number[]): boolean;
  scrollIntoView(id: number): boolean;
  /** Forget all node ids handed out so far except `keep`. */
  release(keep: number[]): void;

  // Input to a window behind others: no focus change, no pointer move. False when it cannot be delivered that way.
  postClick(window: string, point: Point, button: Button, count: number, mods: Mod[]): boolean;
  postDrag(window: string, path: Point[], ms: number): boolean;
  postKey(window: string, key: string, mods: Mod[]): boolean;
  postText(window: string, text: string): boolean;
  postScroll(window: string, point: Point, dx: number, dy: number): boolean;

  // Real input. It goes to whatever is in front, so the runner activates the window first.
  // `to` is the window the input is meant for. A press is checked against it in the same native call that sends it,
  // and one that would land elsewhere fails with NOT_THE_TARGET in its message before anything is sent. Releases are not checked.

  /** 'release' lets the button go without moving the pointer to the point. */
  mouse(kind: 'move' | 'down' | 'up' | 'release', point: Point, button: Button, count: number, to?: string): void;
  /**
   * Key names as the macOS helper takes them: a-z 0-9 punctuation return tab space delete escape left right up down
   * home end pageup pagedown forwarddelete f1-f12, and ctrl shift alt meta.
   */
  key(key: string, down: boolean, to?: string): void;
  /** Unicode text as typed, independent of the keyboard layout and the input method (한글 as is). */
  typeText(text: string, to?: string): void;
  wheel(point: Point, dx: number, dy: number, to?: string): void;

  /** The window's own picture, also while it is covered, with its popups and menus. Null when there is none yet. */
  capture(window: string): Frame | null;
  /** Wait up to `waitMs` for a picture newer than `after`. */
  nextFrame(window: string, after: number, waitMs: number): Frame | null;

  /** Release what is still held down and give back anything changed on the desktop. */
  close(): void;
}
