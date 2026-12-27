// Render terminal panes using the xterm.js DOM renderer. Exchange input and output
// with the terminal helper via window.lair.terminal. The helper's screen model is authoritative. This pane attaches, receives a snapshot
// and then follows the stream. Reattach by saved ID on reload. Hidden panes stop painting and buffer only incoming output in xterm.
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { t as mt } from '../shared/i18n/work-misc.js';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal, type IBufferLine, type ILink, type ITheme } from '@xterm/xterm';
import { type EngineId } from '../shared/contracts.js';
import { engineDisplayName } from './engine-label.js';
import { type TerminalColors, type TerminalShell } from '../shared/terminal-protocol.js';
import { screenCodeOf } from '../shared/i18n/wire.js';
import { isLegacyEngineFull } from './backend-text.js';
import { readTerminalSettings, TERMINAL_SETTINGS_DEFAULTS, TERMINAL_SETTINGS_KEY } from '../logic/terminal-settings.js';
import { openLocalLink } from './local-link.js';
import { toast } from './modals.js';
import { effectiveColorTheme, resolveColors, TERMINAL_COLOR_THEMES, TERMINAL_FONT, TERMINAL_WEB_FONTS, type TerminalThemeId } from './terminal-styles.js';
import { icon } from './icon-render.js';
import { messageOf, node } from './util.js';
import { MAC_KEYS } from './mac-keys.js';
import { concreteKey, keyFromEvent } from '../logic/keybindings.js';
import { keysOf } from './keybindings.js';

/** 5,000 scrollback lines consume about 16 MB when full. */
export const SCROLLBACK = 5_000;
/** Batch acknowledgments at this threshold. If the view falls over 1 MB behind, the helper pauses streaming and resyncs via snapshot. */
const ACK_EVERY = 5_000;
const SETTINGS_KEY = TERMINAL_SETTINGS_KEY;
const modKey = () => MAC_KEYS ? '⌘' : 'Ctrl';
const linkHint = () => mt('workMisc.terminal.linkHint', { mod: modKey() });
const fileHint = () => mt('workMisc.terminal.fileHint', { mod: modKey() });
/**
 * Terminal output paths may start with a drive, ./, ../ or / and end with :line:column or (line,column).
 * Reject starts following a path character to avoid matching inside HTTPS URLs.
 */
const FILE_PATH = /(?<![\p{L}\p{N}_.\/\\~@+-])((?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|[\\/])?(?:[\p{L}\p{N}_@.+-]+[\\/])*[\p{L}\p{N}_@+-][\p{L}\p{N}_@.+-]*)(?::(\d{1,7})(?::(\d{1,5}))?|\((\d{1,7})(?:,(\d{1,5}))?\))?/gu;
/** Cache whether a path is a file within the folder for ten seconds. Query only hovered lines. */
const existsCache = new Map<string, { ok: boolean; at: number }>();

/** The project file panel supplies the in-app opener to avoid direct calls from the terminal module. */
export interface TerminalFileHandler {
  resolve(cwd: string, raw: string): { folder: string; rel: string } | null;
  exists(folder: string, rels: string[]): Promise<string[]>;
  open(folder: string, rel: string, line: number | undefined, opener: HTMLElement): void;
}
let fileHandler: TerminalFileHandler | null = null;
export function setTerminalFileHandler(handler: TerminalFileHandler) { fileHandler = handler; }

export interface TerminalSettings {
  /** Shell for new terminals. Empty selects the OS default (Mac login shell or Windows PowerShell). */
  shellId: string;
  fontSize: number;
  /** Send the bottom composer's input to the selected terminal pane by default. */
  composer: boolean;
  /** Automatic colors follow the app palette. */
  theme: TerminalThemeId;
}
const DEFAULTS: TerminalSettings = { ...TERMINAL_SETTINGS_DEFAULTS };
const THEME_IDS = ['auto', ...TERMINAL_COLOR_THEMES.map(theme => theme.id)];

/** Session-only fallback when storage writes fail. Clear after successful persistence. */
let memorySettings: TerminalSettings | null = null;

function normalizedSettings(saved: Record<string, unknown>): TerminalSettings {
  const read = readTerminalSettings(saved, THEME_IDS);
  return { ...read, theme: read.theme as TerminalThemeId };
}

function loadSettings(migrate: boolean): TerminalSettings {
  if (memorySettings) return { ...memorySettings };
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? 'null') as Record<string, unknown> | null;
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return { ...DEFAULTS };
    const settings = normalizedSettings(saved);
    if (migrate && ('look' in saved || 'style' in saved)) {
      delete saved.look;
      delete saved.style;
      try { localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...saved, ...settings })); }
      catch { memorySettings = settings; }
    }
    return settings;
  } catch { return { ...DEFAULTS }; }
}

export function terminalSettings(): TerminalSettings { return loadSettings(true); }

/** True if saved, false if unavailable storage limits changes to this run. UI callers ignore the result. */
export function saveTerminalSettings(patch: Partial<TerminalSettings>): boolean {
  // Merge migration and the requested edit in one write.
  const current = loadSettings(false);
  const next = normalizedSettings({ ...current, ...patch });
  let saved = true;
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(next)); memorySettings = null; } catch { memorySettings = next; saved = false; /* Apply only for this run if storage is unavailable. */ }
  if (next.fontSize !== current.fontSize || next.theme !== current.theme) applyTerminalStyle();
  return saved;
}

/** Allowed color IDs for AI screen command validation and reads. */
export const TERMINAL_THEME_IDS: readonly string[] = THEME_IDS;

/** Apply appearance and colors to html data-terminal-look, background and foreground variables and open terminals. Remeasure panes after fonts load. */
export function applyTerminalStyle() {
  const settings = terminalSettings();
  const colors = terminalColors(settings);
  document.documentElement.dataset.terminalLook = 'lair';
  setColorVariables(colors);
  // Skip preloading without open terminals. On first open, open() waits for loadFonts.
  if (![...states.values()].some(state => state.term)) {
    if (states.size) sendColors();
    return;
  }
  void loadFonts().then(() => {
    const now = terminalSettings();
    if (now.theme !== settings.theme || now.fontSize !== settings.fontSize) return;
    for (const state of states.values()) {
      if (!state.term) continue;
      state.term.options.fontFamily = terminalFontFamily();
      state.term.options.fontSize = settings.fontSize;
      state.term.options.lineHeight = 1;
      state.term.options.cursorStyle = 'block';
      state.term.options.theme = colors;
      fitNow(state);
    }
    if (states.size) sendColors();
  });
}

export interface TerminalState {
  /** Helper terminal ID changes on reopen. Engine terminals may use a CLI ID opened by another device. */
  id: string;
  shellId: string;
  shellLabel: string;
  cwd: string;
  status: 'starting' | 'running' | 'exited' | 'failed';
  exitCode: number | null;
  error: string;
  /** Dictionary key in work-misc for app-defined errors so AI failure messages follow language changes. */
  errorKey?: 'workMisc.terminal.processEnded';
  /** Original startup error for bilingual AI failures based on main process codes such as terminal-folder-missing or backend keys. */
  errorCause?: unknown;
  /** Window title set by the shell or program. */
  title: string;
  /** Whether title was truncated to 200 characters. Report truncation to the backend only for AI screen command names. Preserve user display. */
  titleCut: boolean;
  /** Composer text destined for this terminal. */
  draft: string;
  term: Terminal | null;
  fit: FitAddon | null;
  search: SearchAddon | null;
  /** Element hosting xterm. Reparent when rebuilding the pane. */
  mount: HTMLElement;
  acked: number;
  observer: ResizeObserver | null;
  fitTimer: number;
  disposed: boolean | 'detached';
  /** Conversation ID and engine for engine terminals only. Absent for shell terminals. */
  sessionId?: string;
  engine?: EngineId;
  /** CLI closed while idle and hidden. Resume when visible. */
  resting?: boolean;
  /** Visible but suspended until an engine CLI slot becomes available. */
  restBlocked?: boolean;
  /** Restored on app restart and never shown yet. Suspend instead of failing if the automatic first opening has no slot. */
  restored?: boolean;
  /** Whether the last opening resumed a session. */
  resumed?: boolean;
  /** One-shot command on shell open for script execution or terminal push. Include only commands explicitly selected by button. */
  pendingCommand?: string;
  /** Type the command without Enter for terminal login. */
  pendingTypeOnly?: boolean;
  commandTimer?: number;
  /** Shell-specific command text supplied by the main process for Windows PowerShell execution policy. */
  commandLine?: Promise<string>;
  /** Last output time in ms for relative time hints on @ terminal candidates only. Assign without rerendering. */
  lastOutputAt?: number;
  /** Whether text is selected for the header's send-to-chat button. */
  hasSelection?: boolean;
  /** Pane restored by saved ID after reload or restart. Try attaching on first display and open anew if missing. */
  reattach?: boolean;
  /** Shell reattached from an older layout. If its ID is missing, mark ended without opening another shell in that folder. */
  reattachOnly?: boolean;
  /** Attachment sent to helper and still active. Send size and visibility only after attachment. */
  attached?: boolean;
  /** Pane visibility reported by layout and the last value sent to the helper. */
  visible?: boolean;
  shownVisible?: boolean;
  /** Last requested size fitting this pane. It becomes shell size if this pane owns sizing. */
  want?: { cols: number; rows: number };
  /** Pixel position above bottom chosen by wheel or drag. showLastRows restores it instead of auto-positioning. Avoid inferring from scrollTop
   * because moving panes or ancestors during splits, reordering or set changes resets it to zero, indistinguishable from user scrolling. */
  userTop?: number;
  /** Last showLastRows position (zero for shell top, otherwise bottom). Wheel or drag returning here clears manual positioning. */
  autoTop?: number;
  /** Hidden shell height in pixels equals bottom position. Reconsider placement per output only when positive. Reuse showLastRows measurements to avoid measuring during output. */
  overflow?: number;
  /** Shell rows visible when top-aligned, measured alongside overflow. */
  shownRows?: number;
  /** Request ID coalescing post-output repositioning to once per frame. */
  alignFrame?: number;
  /** Space above the shell in pixels while finding. Shift the screen down to expose the first row below the find bar. */
  findSpace?: number;
  /** Was at bottom on opening Find with no subsequent user wheel or drag. Restore the then-current bottom on close. */
  findFromBottom?: boolean;
  /** Remove document listeners and timers for drag selection on pane move, closure or window blur. */
  dragStop?: () => void;
  /** Time resume was deferred for lack of engine CLI slots, used for retry intervals. */
  restBlockedAt?: number;
  /** Marker for the snapshot being rendered. Changes on newer snapshots. */
  snapshotToken?: object;
  /** Queue output and resizes arriving before snapshot rendering for ordered replay afterward. */
  held?: Array<{ data: string } | { cols: number; rows: number }>;
}

/** Look up open terminals by ID for output, exit and foreground program notifications. */
const states = new Map<string, TerminalState>();
let notifyChange: (state: TerminalState) => void = () => {};
/** Wake startup waiters for AI terminal creation on state changes and remove them on completion. */
const startWaiters = new Map<TerminalState, Set<() => void>>();
const changed = (state: TerminalState) => {
  notifyChange(state);
  for (const wake of [...(startWaiters.get(state) ?? [])]) wake();
};
let shellList: Promise<{ shells: TerminalShell[]; defaultId: string }> | null = null;

export function terminalShells() {
  shellList ??= window.lair.terminal.shells().catch(reason => { shellList = null; throw reason; });
  return shellList;
}

/** Batch acknowledgments of processed output character counts. */
function acked(state: TerminalState, id: string, count: number) {
  state.acked += count;
  if (state.acked >= ACK_EVERY && state.id === id) { window.lair.terminal.ack(id, state.acked); state.acked = 0; }
}

let refusedAt = 0;

/** Set the state change callback for header and composer rendering and start receiving bridge events. */
export function wireTerminals(onChange: (state: TerminalState) => void, onReplaced: (from: string, to: string) => void) {
  notifyChange = onChange;
  const bridge = window.lair.terminal;
  // Preserve legacy phone looks through the merge so automatic colors use the old palette.
  window.addEventListener('lair-screen-settings', event => {
    const terminal = (event as CustomEvent<{ terminal?: Partial<TerminalSettings> & { look?: string } }>).detail?.terminal;
    if (terminal && typeof terminal === 'object') saveTerminalSettings(terminal);
  });
  // Within the write queue, process all earlier output before clearing, resizing and redrawing a snapshot. Earlier output may end mid-control sequence,
  // so first cancel parsing with CAN.
  bridge.onScreen((id, screen) => {
    const state = states.get(id);
    const term = state?.term;
    if (!state || !term) return;
    // Queue output and resizes before snapshot rendering and replay in arrival order afterward. Snapshot rendering waits for the CAN write,
    // so immediate output could overtake it. Skip superseded snapshots since the newer one includes that output.
    const token = {};
    state.snapshotToken = token;
    state.held = [];
    term.write('\x18', () => {
      if (state.term !== term || state.id !== id || state.snapshotToken !== token) return;
      const held = state.held ?? [];
      state.held = undefined;
      state.snapshotToken = undefined;
      state.acked = 0;
      term.reset();
      if (term.cols !== screen.cols || term.rows !== screen.rows) { term.resize(screen.cols, screen.rows); scheduleFit(state); }
      term.write(screen.data, () => acked(state, id, screen.data.length));
      for (const item of held) {
        if ('data' in item) term.write(item.data, () => acked(state, id, item.data.length));
        else term.write('', () => { if (term.cols !== item.cols || term.rows !== item.rows) { term.resize(item.cols, item.rows); scheduleFit(state); } });
      }
    });
    state.title = screen.title.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
    state.titleCut = screen.title.length > 200;
    // Reattached panes lack saved shell and engine names. Use names known to the helper.
    if (screen.label) state.shellLabel = screen.label.slice(0, 80).replace(/[\uD800-\uDBFF]$/, '');
    if (screen.ended) {
      state.status = 'exited';
      state.exitCode = screen.ended.code;
    } else if (state.status === 'starting') state.status = 'running';
    changed(state);
  });
  bridge.onData((id, data) => {
    const state = states.get(id);
    if (!state?.term) return;
    if (state.pendingCommand) queueCommand(state, COMMAND_QUIET_MS);
    state.lastOutputAt = Date.now();
    if (state.held) { state.held.push({ data }); return; }
    state.term.write(data, () => acked(state, id, data.length));
  });
  // The size owner controls shell dimensions. Render previous output at the previous size before resizing.
  // Immediate measurements read the old height until xterm paints next frame. Remeasure bottom via the 30 ms fit timer after that frame.
  bridge.onSize((id, cols, rows) => {
    const state = states.get(id);
    const term = state?.term;
    if (!term) return;
    if (state!.held) { state!.held.push({ cols, rows }); return; }
    term.write('', () => { if (term.cols !== cols || term.rows !== rows) { term.resize(cols, rows); scheduleFit(state!); } });
  });
  bridge.onExit((id, code, _signal, rested) => {
    const state = states.get(id);
    if (!state) return;
    state.status = 'exited';
    state.exitCode = rested ? null : code;
    // This engine CLI was suspended while unseen and awaiting input. Preserve screen content and resume when visible.
    if (rested) { state.resting = true; state.attached = false; states.delete(id); }
    changed(state);
  });
  // Saved terminal ID missing after cleanup or app restart. Reopen with the same folder and shell, resuming CLI conversations for engine terminals.
  bridge.onGone(id => {
    const state = states.get(id);
    if (!state || state.disposed) return;
    states.delete(id);
    state.attached = false;
    // The shell exited on the host during disconnection without a reset event. Display it as ended.
    if (state.status === 'running') {
      state.status = 'failed';
      state.error = mt('workMisc.terminal.processEnded'); state.errorKey = 'workMisc.terminal.processEnded';
      changed(state);
      return;
    }
    if (state.status !== 'starting') return;
    // For legacy layout reattachment never create a shell from folder alone even if it exited between lookup and attachment.
    if (state.reattachOnly) {
      state.reattachOnly = false;
      state.status = 'exited';
      state.exitCode = null;
      changed(state);
      toast(mt('workMisc.terminal.ended'), 4000);
      return;
    }
    state.id = `t-${crypto.randomUUID()}`;
    // Only the set on screen is saved again. A pane of another set was saved with the old ID.
    onReplaced(id, state.id);
    void start(state);
  });
  bridge.onRefused((_id, message) => {
    if (Date.now() - refusedAt < 5000) return;
    refusedAt = Date.now();
    toast(message || mt('workMisc.terminal.viewOnly'), 4000);
  });
  bridge.onReset(() => {
    colorsSent = '';
    shownSent = null;
    for (const state of states.values()) {
      state.attached = false;
      if (state.status !== 'running' && state.status !== 'starting') continue;
      state.status = 'failed';
      state.error = mt('workMisc.terminal.processEnded'); state.errorKey = 'workMisc.terminal.processEnded';
      changed(state);
    }
  });
  // Refresh open terminal colors on app theme changes. Dual palettes follow light or dark mode and app colors follow the styled terminal surface.
  new MutationObserver(() => {
    const colors = terminalColors(terminalSettings());
    setColorVariables(colors);
    for (const state of states.values()) if (state.term) state.term.options.theme = colors;
    if (states.size) sendColors();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-theme-rev'] });
  // Report covered or minimized windows. Only visible windows throttle shells because slow hidden painting could stall shells for long periods.
  document.addEventListener('visibilitychange', () => { if (states.size) sendShown(); });
  applyTerminalStyle();
}

let colorsSent = '';
/** Send terminal colors to the helper only on changes so its screen model can answer program color queries. */
function sendColors() {
  const colors = terminalColors(terminalSettings());
  const ansi = [colors.black, colors.red, colors.green, colors.yellow, colors.blue, colors.magenta, colors.cyan, colors.white, colors.brightBlack,
    colors.brightRed, colors.brightGreen, colors.brightYellow, colors.brightBlue, colors.brightMagenta, colors.brightCyan, colors.brightWhite].map(color => color ?? '');
  const value: TerminalColors = { foreground: colors.foreground ?? '', background: colors.background ?? '', cursor: colors.cursor ?? colors.foreground ?? '', ansi };
  const text = JSON.stringify(value);
  if (text === colorsSent) return;
  colorsSent = text;
  window.lair.terminal.colors(value);
}

let shownSent: boolean | null = null;

/** Report app window visibility. Skip remote windows since they never throttle the shell. */
function sendShown() {
  if (window.lair.remote.mode !== 'local') return;
  const shown = document.visibilityState === 'visible';
  if (shown === shownSent) return;
  shownSent = shown;
  window.lair.terminal.shown(shown);
}

/** Report pane visibility on every layout render for size ownership and engine CLI suspension. */
export function setTerminalVisible(state: TerminalState, visible: boolean) {
  state.visible = visible;
  if (!state.attached || state.shownVisible === visible) return;
  state.shownVisible = visible;
  window.lair.terminal.visible(state.id, visible);
}

/** Attach to the helper terminal, render its snapshot on arrival and request this pane's size after attaching. */
function attach(state: TerminalState) {
  sendColors();
  sendShown();
  states.set(state.id, state);
  state.attached = true;
  state.shownVisible = state.visible ?? true;
  window.lair.terminal.attach(state.id, state.shownVisible);
  state.want = undefined;
  requestSize(state);
}

export function newTerminalState(cwd: string, shellId = terminalSettings().shellId): TerminalState {
  return {
    id: `t-${crypto.randomUUID()}`, shellId, shellLabel: '', cwd, status: 'starting', exitCode: null, error: '', title: '', titleCut: false,
    draft: '', term: null, fit: null, search: null, mount: node('div', 'terminal-mount'), acked: 0, observer: null, fitTimer: 0, disposed: false,
  };
}

/** Pane state for engine terminal conversations. Launch CLI when visible. */
export function newEngineTerminalState(sessionId: string, engine: EngineId, cwd: string): TerminalState {
  return { ...newTerminalState(cwd, engine), shellLabel: engineDisplayName(engine), sessionId, engine };
}

/** Resolve configured colors or appearance defaults against the app theme. Derive app colors from Lair dark and light variables. */
export function terminalColors(settings: TerminalSettings): ITheme {
  const light = document.documentElement.dataset.theme === 'light';
  const css = getComputedStyle(document.documentElement);
  const background = css.getPropertyValue('--bg-primary').trim() || (light ? '#ffffff' : '#0d1117');
  const foreground = css.getPropertyValue('--text-primary').trim() || (light ? '#1f2328' : '#e6edf3');
  // For app colors use style overrides --ui-term-bg, --ui-term-fg and --ui-term-scheme if present. Otherwise retain the values above.
  const styleBackground = css.getPropertyValue('--ui-term-bg').trim();
  const styleForeground = css.getPropertyValue('--ui-term-fg').trim();
  const styleScheme = css.getPropertyValue('--ui-term-scheme').trim();
  return resolveColors(effectiveColorTheme(settings.theme), light, {
    background: styleBackground || background, foreground: styleForeground || foreground, token: name => css.getPropertyValue(name).trim(),
    ...(styleScheme === 'light' || styleScheme === 'dark' ? { scheme: styleScheme } : {}) });
}

/** Color variables for pane body background and card borders */
function setColorVariables(colors: ITheme) {
  document.documentElement.style.setProperty('--terminal-bg', colors.background ?? '');
  document.documentElement.style.setProperty('--terminal-fg', colors.foreground ?? '');
}

let fontsReady: Promise<void> | undefined;
/** Load the bundled Lair fonts before xterm measures the cells. */
function loadFonts(): Promise<void> {
  return fontsReady ??= Promise.all(TERMINAL_WEB_FONTS.map(([family, sample]) => document.fonts.load(`13px '${family}'`, sample))).then(() => undefined, () => undefined);
}

/** Custom theme terminal font (font.terminal, quoted names). Null uses only appearance defaults. xterm reads a font option directly without CSS variables. */
let themeFont: string | null = null;
/** Font request sequence. Skip applying earlier requests if newer ones arrive during font loading. */
let themeFontRun = 0;
const terminalFontFamily = (): string => themeFont ? `${themeFont}, ${TERMINAL_FONT}` : TERMINAL_FONT;
/** Wait for all app-created file fonts referenced by the theme (lair-f-<hash>). Continue with default fonts on failure. */
function themeFontReady(): Promise<void> {
  const families = [...(themeFont ?? '').matchAll(/"(lair-f-[0-9a-f]{16})"/g)].map(match => match[1]);
  if (!families.length) return Promise.resolve();
  return Promise.all(families.map(family => document.fonts.load(`13px "${family}"`).catch(() => []))).then(() => undefined);
}

/**
 * src/renderer/theme-custom.ts applies terminal fonts on boot, broadcasts and font registration. Skip unchanged values
 * unless remeasure requests reloading newly registered file fonts. Apply to all open terminals and remeasure after loading.
 * Without open terminals retain only the value until open() applies it on first use.
 */
export function setThemeTerminalFont(font: string | null, remeasure = false): void {
  if (font === themeFont && !remeasure) return;
  themeFont = font;
  if (![...states.values()].some(state => state.term)) return;
  const run = ++themeFontRun;
  void Promise.all([loadFonts(), themeFontReady()]).then(() => {
    if (run !== themeFontRun) return;
    for (const state of states.values()) {
      if (!state.term) continue;
      state.term.options.fontFamily = terminalFontFamily();
      fitNow(state);
    }
  });
}

/** Mount in the pane body. Create xterm and open the shell on first use, otherwise reparent and resize only. */
export function mountTerminal(state: TerminalState, container: HTMLElement) {
  if (state.mount.parentElement !== container) {
    state.dragStop?.();
    container.prepend(state.mount);
    // The find bar stayed in the old body. Remove its reserved space in the new body.
    if (state.findSpace && !container.querySelector('.terminal-search')) setFindSpace(state, 0);
  }
  if (!state.term) void open(state);
  else scheduleFit(state);
}

async function open(state: TerminalState) {
  const settings = terminalSettings();
  // Disable cursor blinking like VS Code and macOS Terminal defaults. A single blinking animation in an idle 16-pane view consumed about 7% CPU
  // and retained about 80 MB of GPU memory.
  const term = new Terminal({ fontFamily: terminalFontFamily(), fontSize: settings.fontSize,
    lineHeight: 1, cursorStyle: 'block', scrollback: SCROLLBACK, cursorBlink: false,
    allowProposedApi: true, theme: terminalColors(settings), minimumContrastRatio: 1, macOptionIsMeta: false });
  state.term = term;
  const fit = new FitAddon();
  const search = new SearchAddon();
  term.loadAddon(fit);
  term.loadAddon(search);
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = '11';
  term.loadAddon(new WebLinksAddon((event, uri) => {
    if (!event.metaKey && !event.ctrlKey) return;
    if (openLocalLink(uri, { terminalId: state.id })) return;
    void window.lair.terminal.openLink(uri).catch(reason => toast(mt('workMisc.terminal.linkFailed', { reason: messageOf(reason) }), 4000));
  }, { hover: () => { state.mount.title = linkHint(); }, leave: () => { state.mount.title = ''; } }));
  // Link paths only on hovered lines when they exist inside the folder.
  term.registerLinkProvider({ provideLinks: (y, callback) => { fileLinks(state, term, y).then(callback, () => callback(undefined)); } });
  // Rerender the header only when selection appears or disappears to avoid continuous updates during drags.
  term.onSelectionChange(() => {
    const has = term.hasSelection();
    if (has !== Boolean(state.hasSelection)) { state.hasSelection = has; changed(state); }
  });
  shareWheel(state);
  shareDragScroll(state);
  // While clipped, reposition when output reaches hidden lower rows or clears the screen. Coalesce once per frame. term.dispose releases the listener.
  term.onWriteParsed(() => {
    if (!state.overflow || state.userTop !== undefined || state.findSpace || state.alignFrame || !state.mount.isConnected) return;
    state.alignFrame = (state.mount.ownerDocument.defaultView ?? window).requestAnimationFrame(() => { state.alignFrame = 0; if (!state.disposed) alignAfterWrite(state); });
  });
  wireKeys(state, term);
  // Forward only user keystrokes to the shell. The helper screen model centrally handles Codex status (OSC 9) and Enter signals.
  term.onData(data => { if (state.status === 'running') window.lair.terminal.write(state.id, data); });
  term.onBinary(data => { if (state.status === 'running') window.lair.terminal.write(state.id, data); });
  swallowQueries(term);
  term.onTitleChange(title => { state.title = title.slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''); state.titleCut = title.length > 200; changed(state); });
  const fonts = Promise.all([loadFonts(), themeFontReady()]);
  // The saved layout carries a new shell's ID after 300 ms, and a window that reads it before the host knows that shell opens a second one.
  // If fonts take long, ask for the shell before them at the default size. Attaching resizes it.
  const early = !state.reattach && !state.sessionId
    && await Promise.race([fonts.then(() => false), new Promise<boolean>(done => setTimeout(done, 150, true))]);
  if (early && !state.disposed) void start(state, fonts);
  await fonts;
  if (state.disposed) { term.dispose(); return; }
  state.fit = fit;
  state.search = search;
  term.open(state.mount);
  state.observer = new ResizeObserver(() => scheduleFit(state));
  state.observer.observe(state.mount);
  fitNow(state);
  if (state.reattach) {
    // Attach by saved ID or open anew if missing (onGone).
    state.reattach = false;
    state.status = 'starting';
    changed(state);
    attach(state);
    return;
  }
  if (!early) await start(state);
}

/**
 * Only the helper screen model answers queries. Suppress this pane's xterm replies for device attributes (DA), status (DSR including cursor position), modes (DECRQM), settings (DECRQSS)
 * and colors (OSC 4, 10, 11, 12) to prevent duplicate replies per viewer. Preserve color changes (OSC without a question mark).
 */
function swallowQueries(term: Terminal) {
  for (const id of [{ final: 'c' }, { prefix: '>', final: 'c' }, { prefix: '=', final: 'c' }, { final: 'n' }, { prefix: '?', final: 'n' },
    { intermediates: '$', final: 'p' }, { prefix: '?', intermediates: '$', final: 'p' }]) term.parser.registerCsiHandler(id, () => true);
  term.parser.registerDcsHandler({ intermediates: '$', final: 'q' }, () => true);
  for (const ident of [4, 10, 11, 12]) term.parser.registerOscHandler(ident, data => data.split(';').includes('?'));
}

async function start(state: TerminalState, opened?: Promise<unknown>) {
  const restored = state.restored;
  state.restored = false;
  state.status = 'starting';
  state.error = ''; state.errorKey = undefined; state.errorCause = undefined;
  state.exitCode = null;
  state.attached = false;
  changed(state);
  const size = state.fit?.proposeDimensions();
  const cols = size && Number.isFinite(size.cols) && size.cols >= 2 ? Math.min(1000, size.cols) : 80;
  const rows = size && Number.isFinite(size.rows) && size.rows >= 1 ? Math.min(500, size.rows) : 24;
  if (state.term && (state.term.cols !== cols || state.term.rows !== rows)) state.term.resize(cols, rows);
  const requested = state.id;
  try {
    const result = await window.lair.terminal.create(requested, state.sessionId ? { sessionId: state.sessionId, cols, rows }
      : { shellId: state.shellId, cwd: state.cwd, cols, rows });
    // Attach only once xterm is open. Input sent to it earlier throws halfway.
    await opened;
    // If the pane closed while opening, close the newly opened shell unless attaching to an engine CLI opened by another device.
    if (state.disposed || state.id !== requested) {
      if (state.disposed !== 'detached' && result.id === requested) void window.lair.terminal.kill(requested).catch(() => undefined);
      return;
    }
    state.id = result.id;
    state.shellId = result.shell.id;
    state.shellLabel = result.shell.label;
    state.resumed = Boolean(result.resumed);
    state.resting = false;
    state.restBlocked = false;
    // A shell that is gone right after creation was closed meanwhile. Do not open another in its place.
    if (!state.sessionId) state.reattachOnly = true;
    attach(state);
    // Type the command after the shell renders its prompt or within five seconds without output. Request shell-specific text meanwhile.
    if (state.pendingCommand && !state.sessionId) {
      const command = state.pendingCommand;
      state.commandLine = window.lair.terminal.command(state.shellId, command).catch(() => command);
      queueCommand(state, 5000);
    }
  } catch (reason) {
    if (state.disposed || state.id !== requested) return;
    // On engine-terminal-full the main process found no CLI to suspend at the four-slot limit. Keep restored or suspended panes dormant until a slot opens instead of failing.
    if (state.sessionId && (screenCodeOf(reason) === 'engine-terminal-full' || isLegacyEngineFull(messageOf(reason))) && (restored || state.resting)) {
      state.status = 'exited';
      state.exitCode = null;
      state.resting = true;
      state.restBlocked = true;
      state.restBlockedAt = Date.now();
      changed(state);
      return;
    }
    state.status = 'failed';
    state.error = messageOf(reason); state.errorKey = undefined; state.errorCause = reason;
  }
  changed(state);
}

const COMMAND_QUIET_MS = 150;
/** Type the pending command after output quiets. Typing before the prompt appears causes duplicate echo. */
function queueCommand(state: TerminalState, wait: number) {
  window.clearTimeout(state.commandTimer);
  state.commandTimer = window.setTimeout(() => {
    const command = state.pendingCommand;
    if (!command || state.disposed || state.status !== 'running') return;
    const line = state.commandLine ?? Promise.resolve(command);
    const typeOnly = state.pendingTypeOnly;
    state.pendingCommand = undefined;
    state.pendingTypeOnly = undefined;
    state.commandLine = undefined;
    void line.then(text => { if (!state.disposed && state.status === 'running') window.lair.terminal.write(state.id, typeOnly ? text : `${text}\r`); });
  }, wait);
}

/**
 * Reopen ended shells in the same folder and clear the screen. Engine terminals resume CLI conversations. Suspended panes retain screen contents on resume.
 * Remove the ended terminal's last screen from the helper.
 */
export function restartTerminal(state: TerminalState) {
  // state.fit is set only once xterm is open; restarting earlier would take input xterm cannot handle yet.
  if (state.disposed || !state.term || !state.fit || state.status === 'starting' || state.status === 'running') return;
  const resting = state.resting;
  if (state.attached) void window.lair.terminal.kill(state.id).catch(() => undefined);
  states.delete(state.id);
  state.attached = false;
  state.id = `t-${crypto.randomUUID()}`;
  state.acked = 0;
  state.title = '';
  if (!resting) state.term.reset();
  void start(state);
}

/** Close the pane and dispose xterm. Closing only a quick preview detaches the view without terminating the shell. */
export function disposeTerminal(state: TerminalState, action: 'kill' | 'detach' = 'kill') {
  if (state.disposed) return;
  state.disposed = action === 'detach' ? 'detached' : true;
  // Keep the receiver connected if another pane in this window took over the same shell between preview and pane.
  const current = states.get(state.id) === state;
  if (current) states.delete(state.id);
  if (action === 'detach') {
    if (state.attached && current) window.lair.terminal.detach(state.id);
  } else if (state.attached || state.status === 'running' || state.status === 'starting') void window.lair.terminal.kill(state.id).catch(() => undefined);
  state.status = 'exited';
  state.dragStop?.();
  state.observer?.disconnect();
  if (state.alignFrame) (state.mount.ownerDocument.defaultView ?? window).cancelAnimationFrame(state.alignFrame);
  clearTimeout(state.fitTimer);
  state.term?.dispose();
  state.term = null;
  state.mount.remove();
  // Wake startup waiters immediately with an exit result to release timers.
  for (const wake of [...(startWaiters.get(state) ?? [])]) wake();
}

function scheduleFit(state: TerminalState) {
  clearTimeout(state.fitTimer);
  state.fitTimer = window.setTimeout(() => fitNow(state), 30);
}

/**
 * Fit the pane. Attached terminals only request a fitting size. The size owner determines shell size delivered via onSize.
 * Nonowners render at shell size. Fit unattached panes (suspended or failed to open) locally.
 */
function fitNow(state: TerminalState) {
  if (!state.term || !state.fit || !state.mount.isConnected || !state.mount.clientWidth || !state.mount.clientHeight) return;
  // Appearance padding changes or restored visibility can move the find bar's lower edge. Remeasure only while visible.
  if (state.findSpace) measureFindSpace(state);
  if (state.attached) { requestSize(state); showLastRows(state); return; }
  try { state.fit.fit(); } catch { /* Font metrics unavailable yet. */ }
}

/**
 * Nonowners may have fewer rows than the shell, for example when a multi-conversation send tile shrinks a remote pane. If top alignment hides a cursor or text below,
 * including alternate-screen apps, shift to bottom. Keep empty lower rows top-aligned to expose a new prompt. Matching row counts for size owners leave the offset at zero.
 */
function showLastRows(state: TerminalState) {
  const mount = state.mount, term = state.term;
  // Detached panes in other sets have zero height. Preserve positions until visible again.
  if (!term || !mount.isConnected || !mount.clientHeight) return;
  const height = mount.clientHeight, full = mount.scrollHeight;
  const bottom = Math.max(0, full - height);
  // While Find is open keep placement fixed. If moving the pane reset its position to zero, restore the opening or later scroll position. Readjust on close.
  if (state.findSpace) { const at = Math.min(state.userTop ?? state.autoTop ?? 0, bottom); if (mount.scrollTop !== at) mount.scrollTop = at; return; }
  state.overflow = bottom;
  state.shownRows = Math.floor(height / (full / term.rows));
  if (!bottom) state.userTop = undefined;
  if (state.userTop !== undefined) { const at = Math.min(state.userTop, bottom); if (mount.scrollTop !== at) mount.scrollTop = at; return; }
  const top = bottom && lowRowsUsed(term, state.shownRows) ? bottom : 0;
  state.autoTop = top;
  if (mount.scrollTop !== top) mount.scrollTop = top;
}

/** After output reconsider only automatic placement. Reuse overflow and shownRows from fitting since dimensions are unchanged. Move only if placement changes. */
function alignAfterWrite(state: TerminalState) {
  const term = state.term, bottom = state.overflow;
  // Avoid scanning hidden detached panes from other sets. Fitting will adjust them when visible.
  if (!term || !bottom || state.findSpace || state.userTop !== undefined || !state.mount.isConnected) return;
  const top = lowRowsUsed(term, state.shownRows ?? term.rows) ? bottom : 0;
  if (top === state.autoTop) return;
  state.autoTop = top;
  state.mount.scrollTop = top;
}

/** Check for cursor or text below top-aligned visible rows (shown). Always assume content for alternate-screen apps with bottom status lines. */
function lowRowsUsed(term: Terminal, shown: number) {
  const buffer = term.buffer.active;
  if (buffer.type === 'alternate' || buffer.cursorY >= shown) return true;
  for (let y = term.rows - 1; y >= shown; y--) if (buffer.getLine(buffer.baseY + y)?.translateToString(true)) return true;
  return false;
}

/**
 * When showLastRows shifts a shorter pane to bottom, split wheel handling with xterm. Scrolling up reveals hidden upper rows before entering scrollback.
 * Scrolling down exhausts scrollback before moving the pane. Leave unshifted size owners alone. The pane listener disappears with the pane.
 */
function shareWheel(state: TerminalState) {
  const mount = state.mount;
  mount.addEventListener('wheel', event => {
    const term = state.term;
    if (!term || event.deltaY === 0) return;
    // Never intercept wheel events for mouse-reporting or alternate-screen apps because xterm must forward them.
    const buffer = term.buffer.active;
    if (term.modes.mouseTrackingMode !== 'none' || buffer.type === 'alternate') return;
    const bottom = mount.scrollHeight - mount.clientHeight;
    if (bottom <= 0) return;
    const take = event.deltaY < 0 ? mount.scrollTop > 0 : mount.scrollTop < bottom && buffer.viewportY >= buffer.baseY;
    if (!take) return;
    event.preventDefault();
    event.stopPropagation();
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? rowPx(state, term) : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? mount.clientHeight : 1;
    mount.scrollTop += event.deltaY * unit;
    keepUserTop(state);
    if (state.findFromBottom) state.findFromBottom = false;
  }, { capture: true, passive: false });
}

/** Shell row height in pixels excluding find bar space. */
function rowPx(state: TerminalState, term: Terminal) {
  return (state.mount.scrollHeight - (state.findSpace ?? 0)) / term.rows;
}

/**
 * When bottom alignment or Find clips the shell, scroll the pane toward a selection drag beyond its visible edge. xterm auto-scroll starts only at the shell element's
 * boundary and misses clipped rows. At the pane limit the edges coincide and xterm continues into scrollback. Listen on the document only during dragging and detach on release.
 */
function shareDragScroll(state: TerminalState) {
  const mount = state.mount;
  mount.addEventListener('mousedown', down => {
    const term = state.term;
    state.dragStop?.();
    // Mouse-enabled apps receive drags. Select only when xterm forces selection via Option with macOptionClickForcesSelection on Mac or Shift elsewhere.
    // Match xterm Mac detection via navigator.platform including on web.
    const forced = navigator.platform.startsWith('Mac') ? down.altKey && Boolean(term?.options.macOptionClickForcesSelection) : down.shiftKey;
    if (!term || down.button !== 0 || (term.modes.mouseTrackingMode !== 'none' && !forced)) return;
    // Skip listeners when the entire shell fits. Measure once on press since pane geometry stays fixed during dragging.
    const bottom = mount.scrollHeight - mount.clientHeight;
    if (bottom <= 0) return;
    const rect = mount.getBoundingClientRect(), row = rowPx(state, term);
    const doc = mount.ownerDocument, view = doc.defaultView ?? window;
    let x = down.clientX, y = down.clientY, timer = 0;
    // Scroll distance in pixels (negative upward) when outside the visible pane including find space and further scrolling is possible. Otherwise zero.
    const over = () => {
      const top = rect.top + (state.findSpace ?? 0);
      return y < top && mount.scrollTop > 0 ? y - top : y > rect.bottom && mount.scrollTop < bottom ? y - rect.bottom : 0;
    };
    const step = () => {
      const distance = term.hasSelection() ? over() : 0;
      if (!distance) { view.clearInterval(timer); timer = 0; return; }
      mount.scrollTop += Math.sign(distance) * row * Math.min(5, Math.ceil(Math.abs(distance) / row));
      keepUserTop(state);
      if (state.findFromBottom) state.findFromBottom = false;
      // xterm recalculates the selection endpoint only on mouse movement. Dispatch one at the same coordinates to extend selection into newly revealed rows.
      doc.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y, buttons: 1, bubbles: true }));
    };
    const stop = () => {
      view.clearInterval(timer);
      doc.removeEventListener('mousemove', move, true);
      doc.removeEventListener('mouseup', stop, true);
      doc.removeEventListener('pointercancel', stop, true);
      view.removeEventListener('blur', stop);
      if (state.dragStop === stop) state.dragStop = undefined;
    };
    // Run the timer only beyond the edge. step stops on reentry or reaching the limit.
    const move = (event: MouseEvent) => {
      if (!event.buttons) { stop(); return; }
      x = event.clientX; y = event.clientY;
      if (!timer && event.isTrusted && over()) timer = view.setInterval(step, 50);
    };
    doc.addEventListener('mousemove', move, true);
    doc.addEventListener('mouseup', stop, true);
    doc.addEventListener('pointercancel', stop, true);
    view.addEventListener('blur', stop);
    state.dragStop = stop;
  }, { capture: true });
}

/** Shift the shell below Find while open and restore at zero. Pane size is unchanged so skip requesting another shell size. */
function setFindSpace(state: TerminalState, space: number) {
  const screen = state.term?.element, mount = state.mount;
  if (!screen || (state.findSpace ?? 0) === space) return;
  // Remember initial bottom alignment. On close use the current bottom even after pane resizing during search, such as tiling.
  if (!state.findSpace) state.findFromBottom = mount.scrollTop >= mount.scrollHeight - mount.clientHeight - 1;
  state.findSpace = space || undefined;
  screen.style.marginTop = space ? `${space}px` : '';
  if (space) return;
  // Restore bottom only without intervening user scrolling. Otherwise keep their position.
  const back = state.findFromBottom;
  state.findFromBottom = undefined;
  // Wheel, drag and matches already recorded search positions in userTop. Avoid rereading pane position since reparenting may have reset it to zero.
  // Refit either way to remeasure any change in clipped height during search.
  if (back) state.userTop = undefined;
  showLastRows(state);
}

/** Remember wheel or drag position as manual unless at the current automatic position. Scrolling to bottom counts as manual if automatic placement is top. */
function keepUserTop(state: TerminalState) {
  const term = state.term, top = state.mount.scrollTop;
  // Output may have filled lower rows and changed automatic placement during manual scrolling. Recompute by scanning only hidden rows. Skip during Find since coordinates differ.
  if (term && state.overflow && !state.findSpace) state.autoTop = lowRowsUsed(term, state.shownRows ?? term.rows) ? state.overflow : 0;
  state.userTop = top !== state.autoTop ? top : undefined;
}

/** Reserve space from pane top to find bar bottom on opening and size or appearance changes (fitNow). Skip hidden panes. */
function measureFindSpace(state: TerminalState) {
  const bar = state.mount.parentElement?.querySelector<HTMLElement>('.terminal-search');
  if (bar && bar.isConnected && state.mount.clientHeight) setFindSpace(state, Math.max(0, Math.ceil(bar.getBoundingClientRect().bottom - state.mount.getBoundingClientRect().top) + 2));
}

/** Scroll to matched shell rows hidden by bottom alignment or find space. Leave unchanged for missing or visible matches. */
function revealSelection(state: TerminalState) {
  const term = state.term, mount = state.mount;
  const at = term?.getSelectionPosition();
  if (!term || !at || mount.scrollHeight <= mount.clientHeight) return;
  const space = state.findSpace ?? 0, rowHeight = rowPx(state, term);
  const top = space + (at.start.y - term.buffer.active.viewportY) * rowHeight;
  if (top < mount.scrollTop + space) mount.scrollTop = top - space;
  else if (top + rowHeight > mount.scrollTop + mount.clientHeight) mount.scrollTop = top + rowHeight - mount.clientHeight;
  else return;
  // Remember match placement in case moving the pane resets it to zero during Find. Closing Find opened at bottom still returns to bottom (setFindSpace).
  if (state.findSpace) state.userTop = mount.scrollTop;
}

function requestSize(state: TerminalState) {
  if (!state.term || !state.fit || !state.attached || !state.mount.isConnected || !state.mount.clientWidth || !state.mount.clientHeight) return;
  let size: { cols: number; rows: number } | undefined;
  try { size = state.fit.proposeDimensions(); } catch { return; }
  if (!size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows) || size.cols < 2 || size.rows < 1) return;
  const cols = Math.min(1000, size.cols), rows = Math.min(500, size.rows);
  if (state.want?.cols === cols && state.want?.rows === rows) return;
  state.want = { cols, rows };
  window.lair.terminal.resize(state.id, cols, rows);
}

/**
 * Whether Shift+Enter should send a newline as ESC+CR like Alt+Enter. claude, codex and grok composers accept this sequence,
 * as do zsh and fish prompts. Preserve Enter in bash variants where ESC+CR switches vi mode and on untested Windows shells.
 */
function shiftEnterNewline(state: TerminalState): boolean {
  // Interpret shell input according to host OS and key combinations according to local OS.
  return window.lair.hostPlatform !== 'win32' && !/^(bash|sh|dash|ksh|tcsh|csh)$/.test(state.shellId);
}

/** Pass pane navigation, swapping, maximizing, leader and overview shortcuts to the app window handler without terminal interception. */
const PANE_APP_COMMANDS = [
  'pane-focus-left', 'pane-focus-right', 'pane-focus-up', 'pane-focus-down',
  'pane-swap-left', 'pane-swap-right', 'pane-swap-up', 'pane-swap-down',
  'pane-zoom', 'pane-leader', 'keyboard-cheatsheet',
  'pane-set-1', 'pane-set-2', 'pane-set-3', 'pane-set-4', 'pane-set-5', 'pane-set-6', 'pane-set-7', 'pane-set-8', 'pane-set-9',
] as const;

/** Check effective command bindings for this keydown. Reject unmodified keys immediately and compare specific keys only with modifiers. */
function isPaneAppKey(event: KeyboardEvent): boolean {
  if (!event.altKey && !event.ctrlKey && !event.metaKey) return false;
  const pressed = keyFromEvent({
    key: event.key, code: event.code, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, shiftKey: event.shiftKey,
    altGraph: event.getModifierState?.('AltGraph') ?? false,
  }, MAC_KEYS);
  if (!pressed) return false;
  return PANE_APP_COMMANDS.some(id => keysOf(id).some(key => concreteKey(key, MAC_KEYS) === pressed.concrete));
}

/**
 * Pass app shortcuts (Mac Cmd combinations, Ctrl+`, Ctrl+Tab) through to the app. On Windows use Ctrl+C to copy selected text
 * and Ctrl+V to paste.
 */
function wireKeys(state: TerminalState, term: Terminal) {
  const mac = MAC_KEYS;
  term.attachCustomKeyEventHandler(event => {
    if (event.key === 'Enter' && event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey && shiftEnterNewline(state)) {
      if (event.type === 'keydown' && state.status === 'running') window.lair.terminal.write(state.id, '\x1b\r');
      event.preventDefault();
      return false;
    }
    if (event.type === 'keydown' && isPaneAppKey(event)) return false;
    if (event.ctrlKey && (event.code === 'Backquote' || event.key === 'Tab')) return false;
    if (mac) return !event.metaKey;
    if (event.type === 'keydown' && event.ctrlKey && !event.altKey && !event.metaKey) {
      const key = event.key.toLowerCase();
      if (key === 'c' && term.hasSelection()) {
        void window.lair.copyText(term.getSelection());
        term.clearSelection();
        event.preventDefault();
        return false;
      }
      if (key === 'c' && event.shiftKey) { event.preventDefault(); return false; }
      if (key === 'v') return false;
    }
    return true;
  });
}

export function focusTerminal(state: TerminalState) { state.term?.focus(); }

/** Send composer text followed by Enter. Wrap in bracketed paste when enabled by the program. */
export function sendToTerminal(state: TerminalState, text: string): boolean {
  if (!state.term || state.status !== 'running') return false;
  if (text) state.term.paste(text);
  window.lair.terminal.write(state.id, '\r');
  return true;
}

/** Single AI key press (terminal-input press). Define control characters only here. */
const PRESS_KEYS: Record<string, string> = {
  enter: '\r', tab: '\t', escape: '\x1b', up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D',
  'ctrl-c': '\x03', 'ctrl-d': '\x04', 'ctrl-z': '\x1a', backspace: '\x7f',
};
export const TERMINAL_PRESS_IDS: readonly string[] = Object.keys(PRESS_KEYS);

/**
 * Send AI text paste, individual keys and Enter separately. Keep sendToTerminal separate since it always appends Enter.
 * Adapt arrows to application cursor mode if enabled. Return false for unknown keys or terminals that are not running.
 */
export function sendTerminalInput(state: TerminalState, input: { text?: string; press?: string; enter?: boolean }): boolean {
  if (!state.term || state.status !== 'running') return false;
  let key = input.press === undefined ? undefined : PRESS_KEYS[input.press];
  if (input.press !== undefined && key === undefined) return false;
  if (key && /^\x1b\[[ABCD]$/.test(key) && state.term.modes.applicationCursorKeysMode) key = `\x1bO${key.slice(2)}`;
  if (input.text) state.term.paste(input.text);
  if (key) window.lair.terminal.write(state.id, key);
  if (input.enter) window.lair.terminal.write(state.id, '\r');
  return true;
}

/**
 * Wait for running, failure or exit. Return 'timeout' on expiry. Subscribe only for this call and unsubscribe on completion.
 * For created, count the shell as started once the main process creates and attaches it, even before the first snapshot. Delayed initial snapshots after startup
 * previously caused running terminals to report unconfirmed startup.
 */
export function whenTerminalSettled(state: TerminalState, ms: number, created = false): Promise<'running' | 'failed' | 'exited' | 'timeout'> {
  const settled = (): 'running' | 'failed' | 'exited' | null => (state.status !== 'starting' ? state.status : state.disposed ? 'exited' : created && state.attached ? 'running' : null);
  const now = settled();
  if (now) return Promise.resolve(now);
  return new Promise(resolve => {
    const waiters = startWaiters.get(state) ?? new Set<() => void>();
    startWaiters.set(state, waiters);
    const finish = (value: 'running' | 'failed' | 'exited' | 'timeout') => {
      window.clearTimeout(timer);
      waiters.delete(wake);
      if (!waiters.size) startWaiters.delete(state);
      resolve(value);
    };
    const wake = () => { const value = settled(); if (value) finish(value); };
    const timer = window.setTimeout(() => finish('timeout'), ms);
    waiters.add(wake);
  });
}

/** Quote paths for this shell. */
function quotePath(path: string, shellId: string): string {
  if (shellId === 'cmd') return `"${path}"`;
  if (shellId === 'pwsh' || shellId === 'powershell') return `'${path.replaceAll("'", "''")}'`;
  return /^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;
}

/**
 * Convert Windows paths for WSL using default automounts (/mnt/<drive>/…). Return undefined for unsupported paths such as network shares.
 * Distributions with custom mount locations in wsl.conf may differ.
 */
function wslPath(path: string): string | undefined {
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(path);
  return match ? `/mnt/${match[1].toLowerCase()}/${match[2].replace(/\\/g, '/')}` : undefined;
}

/** Insert dropped paths into the terminal prompt without executing. Remote windows upload copies to the host first and insert those paths. */
export function dropPaths(state: TerminalState, files: File[]): boolean {
  if (!state.term || state.status !== 'running') return false;
  const paths = window.lair.terminal.filePaths(files);
  if (!paths.length) { toast(mt('workMisc.terminal.diskOnly'), 3000); return false; }
  if (window.lair.remote.mode === 'remote') { void dropCopies(state, paths); return true; }
  return pastePaths(state, paths);
}

/** Join shell-quoted, WSL-converted paths with spaces. Warn and return null for any unconvertible WSL path. */
function quotedPaths(state: TerminalState, paths: string[]): string | null {
  if (state.shellId === 'wsl') {
    const converted = paths.map(wslPath);
    if (converted.some(path => path === undefined)) { toast(mt('workMisc.terminal.wslDrive'), 5000); return null; }
    paths = converted as string[];
  }
  return paths.map(path => quotePath(path, state.shellId)).join(' ');
}

function pastePaths(state: TerminalState, paths: string[]): boolean {
  if (!state.term) return false;
  const quoted = quotedPaths(state, paths);
  if (quoted === null) return false;
  state.term.paste(`${quoted} `);
  state.term.focus();
  return true;
}

/**
 * For multi-conversation engine CLI destinations, append space-separated attachment paths with shell quoting and WSL conversion, paste and press Enter.
 * Preserve focus. Return false if the terminal is not running or path conversion fails.
 */
export function sendToTerminalWithPaths(state: TerminalState, text: string, paths: string[]): boolean {
  if (!state.term || state.status !== 'running') return false;
  const quoted = paths.length ? quotedPaths(state, paths) : '';
  if (quoted === null) return false;
  const line = [text, quoted].filter(Boolean).join(' ');
  if (line) state.term.paste(line);
  window.lair.terminal.write(state.id, '\r');
  return true;
}

/**
 * Remote drops upload local files as host terminal copies. After all uploads insert shell-formatted host copy paths.
 * If the terminal closes during upload, warn without inserting. Copies expire after one day. Never insert local paths into the host shell.
 */
async function dropCopies(state: TerminalState, local: string[]) {
  const id = state.id;
  toast(mt('workMisc.terminal.uploading'), 2500);
  let paths: string[] | null;
  try { paths = await window.lair.terminal.copyToHost(local); }
  catch (reason) { toast(mt('workMisc.terminal.uploadFailed', { reason: messageOf(reason) }), 5000); return; }
  if (!paths) return;
  if (state.disposed || state.id !== id || state.status !== 'running' || !state.term) {
    toast(mt('workMisc.terminal.closedWhileUploading'), 5000);
    return;
  }
  if (pastePaths(state, paths)) toast(mt('workMisc.terminal.pathInserted'), 3000);
}

/**
 * List terminals running other programs under the shell and program names for confirmation before closing. The helper inspects the process tree once.
 * Skip confirmation on Windows where detection is unavailable.
 */
export async function busyTerminals(list: TerminalState[]): Promise<Map<TerminalState, string>> {
  const running = list.filter(state => state.status === 'running');
  const busy = new Map<TerminalState, string>();
  if (!running.length) return busy;
  const status = await window.lair.terminal.status().catch(() => []);
  for (const state of running) {
    const found = status.find(item => item.id === state.id);
    if (found?.busy) busy.set(state, found.program);
  }
  return busy;
}

function folderName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

/** Shell-supplied administrator marker on Korean and English Windows */
const ADMIN_TITLE = /^(?:관리자|Administrator)\s*:\s*/i;
/** Shell executable name alone duplicates the header's shell label. */
const SHELL_NAMES = new Set(['powershell', 'pwsh', 'cmd', 'bash', 'zsh', 'fish', 'sh', 'wsl', 'nu', 'login']);

/**
 * Pane header and map titles use the shell or program title. Fall back to folder name for absent or shell-only titles to avoid duplicate labels.
 * Windows PowerShell sets titles like "Administrator: C:\...\powershell.exe". Append a short admin suffix and use only the executable basename
 * as with VS Code's default process name tab titles.
 */
export function terminalTitle(state: TerminalState): string {
  let title = state.title.trim();
  const admin = ADMIN_TITLE.test(title);
  title = title.replace(ADMIN_TITLE, '');
  if (/^[A-Za-z]:[\\/]|\\|\.exe$/i.test(title)) title = (title.split(/[\\/]/).pop() ?? '').replace(/\.exe$/i, '');
  const bare = title.replace(/^-/, '').toLowerCase();
  const shown = title && bare !== state.shellId && title !== state.shellLabel && !SHELL_NAMES.has(bare) ? title : folderName(state.cwd);
  return admin ? mt('workMisc.terminal.admin', { name: shown }) : shown;
}

export function terminalStatusText(state: TerminalState): string {
  if (state.resting) return mt('workMisc.terminal.status.resting');
  if (state.status === 'starting') return state.resumed ? mt('workMisc.terminal.status.resuming') : mt('workMisc.terminal.status.starting');
  if (state.status === 'failed') return mt('workMisc.terminal.status.failed');
  if (state.status === 'exited') return state.exitCode ? mt('workMisc.terminal.status.exitedCode', { code: state.exitCode }) : mt('workMisc.terminal.status.exited');
  return '';
}

/** In-pane search (Cmd+F or Ctrl+F) at the top of the terminal body. */
export function openTerminalSearch(state: TerminalState, action: 'open' | 'next' | 'previous', query?: string): boolean | undefined {
  const body = state.mount.parentElement;
  if (!body || !state.search) return;
  let bar = body.querySelector<HTMLElement>('.terminal-search');
  if (!bar) {
    bar = node('div', 'terminal-search');
    const input = node('input', 'terminal-search-input') as HTMLInputElement;
    input.type = 'text';
    input.placeholder = mt('workMisc.terminal.search');
    input.setAttribute('aria-label', mt('workMisc.terminal.search'));
    const button = (iconName: string, title: string, run: () => void) => {
      const element = node('button', 'terminal-search-btn') as HTMLButtonElement;
      element.innerHTML = icon(iconName, 12);
      element.type = 'button';
      element.title = title;
      element.setAttribute('aria-label', title);
      element.addEventListener('click', run);
      return element;
    };
    const find = (back: boolean) => {
      const query = input.value;
      if (!query) return;
      const found = back ? state.search!.findPrevious(query) : state.search!.findNext(query);
      bar!.classList.toggle('missing', !found);
      if (found) revealSelection(state);
    };
    const close = () => { state.search?.clearDecorations(); state.term?.clearSelection(); bar!.remove(); setFindSpace(state, 0); state.term?.focus(); };
    input.addEventListener('keydown', event => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') { if ((event.metaKey || event.ctrlKey) && event.shiftKey) return; event.preventDefault(); find(event.shiftKey); }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
    });
    input.addEventListener('input', () => { bar!.classList.remove('missing'); if (input.value && state.search!.findNext(input.value, { incremental: true })) revealSelection(state); });
    bar.append(input, button('arrow-up', mt('workMisc.terminal.searchPrev'), () => find(true)), button('arrow-down', mt('workMisc.terminal.searchNext'), () => find(false)), button('x',mt('workMisc.terminal.searchClose'), close));
    body.append(bar);
    // Move the screen below the floating find bar to expose the first row. Measure once on opening.
    measureFindSpace(state);
  }
  const input = bar.querySelector<HTMLInputElement>('input')!;
  // Populate the search field without shifting focus when terminal-find provides query.
  if (query !== undefined) input.value = query;
  if (action === 'open') {
    const selected = state.term?.getSelection();
    if (selected && !selected.includes('\n')) input.value = selected;
    input.focus();
    input.select();
  } else if (input.value) {
    const found = action === 'previous' ? state.search.findPrevious(input.value) : state.search.findNext(input.value);
    bar.classList.toggle('missing', !found);
    if (found) revealSelection(state);
    return found;
  }
  return undefined;
}

/** Close Find without moving focus for terminal-find close. */
export function closeTerminalSearch(state: TerminalState): void {
  const bar = state.mount.parentElement?.querySelector<HTMLElement>('.terminal-search');
  if (!bar) return;
  state.search?.clearDecorations();
  state.term?.clearSelection();
  bar.remove();
  setFindSpace(state, 0);
}

/** Line text with cell positions and widths per character to align links even with double-width Korean characters. */
function cellText(line: IBufferLine, cols: number): { text: string; at: number[]; width: number[] } {
  let text = '';
  const at: number[] = [];
  const width: number[] = [];
  let cell = line.getCell(0);
  for (let x = 0; x < cols; x++) {
    cell = line.getCell(x, cell);
    if (!cell) break;
    const wide = cell.getWidth();
    if (wide === 0) continue;
    const chars = cell.getChars() || ' ';
    for (let index = 0; index < chars.length; index++) { at.push(x); width.push(wide); }
    text += chars;
  }
  return { text, at, width };
}

/** Link only existing regular files in the pane folder or its project on this line. */
async function fileLinks(state: TerminalState, term: Terminal, y: number): Promise<ILink[] | undefined> {
  const handler = fileHandler;
  const line = term.buffer.active.getLine(y - 1);
  if (!handler || !line || !state.cwd) return undefined;
  const { text, at, width } = cellText(line, term.cols);
  const found: { start: number; end: number; folder: string; rel: string; line?: number }[] = [];
  FILE_PATH.lastIndex = 0;
  for (let match = FILE_PATH.exec(text); match && found.length < 20; match = FILE_PATH.exec(text)) {
    let raw = match[1];
    let end = match.index + match[0].length;
    const lineNo = Number(match[2] ?? match[4]) || undefined;
    // Exclude sentence-ending periods from paths.
    if (!match[2] && !match[4] && /\.+$/.test(raw)) { const trimmed = raw.replace(/\.+$/, ''); end -= raw.length - trimmed.length; raw = trimmed; }
    // Require a directory separator or alphabetic extension to avoid querying every word.
    if (!raw || (!/[\\/]/.test(raw) && !/\.\p{L}[\p{L}\p{N}]{0,9}$/u.test(raw))) continue;
    const place = handler.resolve(state.cwd, raw);
    if (place) found.push({ start: match.index, end, ...place, ...(lineNo ? { line: lineNo } : {}) });
  }
  if (!found.length) return undefined;
  const now = Date.now();
  const unknown = new Map<string, Set<string>>();
  for (const item of found) {
    const known = existsCache.get(`${item.folder}\0${item.rel}`);
    if (!known || now - known.at > 10_000) unknown.set(item.folder, (unknown.get(item.folder) ?? new Set()).add(item.rel));
  }
  if (existsCache.size > 2000) existsCache.clear();
  await Promise.all([...unknown].map(async ([folder, rels]) => {
    const list = [...rels].slice(0, 20);
    const existing = new Set(await handler.exists(folder, list).catch(() => [] as string[]));
    for (const rel of list) existsCache.set(`${folder}\0${rel}`, { ok: existing.has(rel), at: Date.now() });
  }));
  const links: ILink[] = [];
  for (const item of found) {
    if (!existsCache.get(`${item.folder}\0${item.rel}`)?.ok) continue;
    const last = item.end - 1;
    links.push({
      range: { start: { x: at[item.start] + 1, y }, end: { x: at[last] + width[last], y } },
      text: text.slice(item.start, item.end),
      decorations: { underline: true, pointerCursor: true },
      activate: event => { if (event.metaKey || event.ctrlKey) handler.open(item.folder, item.rel, item.line, state.mount); },
      hover: () => { state.mount.title = fileHint(); },
      leave: () => { state.mount.title = ''; },
    });
  }
  return links.length ? links : undefined;
}

/** Selected terminal text or empty if none. */
export function terminalSelection(state: TerminalState): string { return state.term?.getSelection() ?? ''; }

/**
 * Recent terminal output uses the last count lines of the currently visible buffer, excluding trailing blank lines
 * and joining lines wrapped by window width.
 */
export function recentOutput(state: TerminalState, count = 200): string {
  const buffer = state.term?.buffer.active;
  if (!buffer) return '';
  let y = buffer.length - 1;
  while (y >= 0 && !(buffer.getLine(y)?.translateToString(true).trim())) y--;
  const lines: string[] = [];
  while (y >= 0 && lines.length < count) {
    let text = buffer.getLine(y)?.translateToString(true) ?? '';
    while (y > 0 && buffer.getLine(y)?.isWrapped) { y--; text = (buffer.getLine(y)?.translateToString(false) ?? '') + text; }
    lines.push(text.replace(/\s+$/, ''));
    y--;
  }
  return lines.reverse().join('\n');
}

/** Open terminal count and buffer line counts for measurement and verification. */
export function terminalStats() {
  return [...states.values()].map(state => ({ id: state.id, status: state.status, lines: state.term?.buffer.active.length ?? 0 }));
}
