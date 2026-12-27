// One helper runs all app terminals. The main process validates directories and shells and forwards only create, close, status and list requests.
// Each terminal's headless model (model-worker.ts) continuously consumes shell output and keeps the screen and last 1,000 lines.
// Host windows and remote devices receive a snapshot on attachment, then stream output after its sequence number.
// Direct viewer channels keep I/O from accumulating in the main process. Only a lagging model or visible host window pauses the shell.
// For lagging remote devices or hidden host windows, interrupt only that stream and resync from a snapshot.
// Only the model answers device, cursor, mode and color queries. Viewers suppress them in renderer/terminal.ts.
import { execFile, spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import type { IPty } from 'node-pty';
import { processes } from '../backend/process-native';
import { signalCode } from '../backend/process-native-proc';
import { processGoneByError } from '../backend/process-tree';
import { readDescendantTable } from '../backend/worker-run';
import { systemPowerShellPath, systemTaskkillPath } from '../backend/windows-system';
import { mergeCleanupResults, type CleanupResult, type CleanupTarget } from './cleanup';
import { readProcessStartIdWithin } from './process-id';
import type { ModelInbound, ModelOutbound, Palette, Rgb } from './model-protocol';
import type { TerminalColors, TerminalHostCommand, TerminalHostEvent, TerminalInfo, TerminalPortInbound, TerminalPortOutbound, TerminalStatus } from '../shared/terminal-protocol';

export interface TerminalMessagePort {
  postMessage(message: TerminalPortOutbound): void;
  onMessage(callback: (data: unknown) => void): void;
  onClose(callback: () => void): void;
  start(): void;
  close(): void;
}

export interface TerminalRuntimeParentPort {
  postMessage(message: TerminalHostEvent): void;
  onMessage(callback: (data: unknown, ports?: TerminalMessagePort[]) => void): void;
  onClose?(callback: () => void): void;
}

export interface TerminalRuntimeStartOptions {
  parentPort: TerminalRuntimeParentPort;
  modelWorkerPath: string;
  loadPty: () => typeof import('node-pty');
  onIdleExit?: () => void;
  onFatal?: (error: Error) => void;
}

export interface TerminalRuntimeHandle {
  /** Shut down open terminals, join pending cleanups and return combined results. Reject new terminals thereafter. */
  killAll(): Promise<CleanupResult>;
  connectRemotePort(port: TerminalMessagePort): void;
}

let host: TerminalRuntimeParentPort;
let pty: typeof import('node-pty');
let modelWorkerPath = '';
let onIdleExit: () => void;
let runtimeStarted = false;

/** Batch output for 5 ms or 64 KB to avoid overwhelming the UI with per-chunk messages across many panes. */
const FLUSH_MS = 5;
const FLUSH_BYTES = 64 * 1024;
/** Provisional thresholds for pausing and resuming the shell based on unread model output. */
const MODEL_HIGH = 4 * 1024 * 1024;
const MODEL_LOW = 1024 * 1024;
/** Limit unacknowledged stream bytes per viewer (256 KB remotely), excluding snapshots. Interrupt only that stream and resync by snapshot below the resume threshold. */
const WINDOW_CAP = 1024 * 1024;
const REMOTE_CAP = 256 * 1024;
const RESUME_BELOW = 32 * 1024;
/**
 * If both pane and host window are visible, pause the shell until the backlog falls below the resume threshold.
 * Snapshot resync would trim scrollback to 1,000 lines. If acknowledgments time out, resume and interrupt that window's stream.
 */
const WINDOW_HOLD_RESUME = 256 * 1024;
const WINDOW_HOLD_STALL_MS = 5_000;
/** Exit after this long without terminals. The main process restarts the helper for the next terminal. */
const IDLE_EXIT_MS = 5 * 60_000;
/** Retain the final screen after a natural shell exit so the screen and exit code survive window reloads. */
const ENDED_KEEP_MS = 10 * 60_000;

/** A host channel serves one viewer. A remote gateway channel multiplexes viewers by v. shown is false when the host window is obscured. */
interface Conn { key: string; port: TerminalMessagePort; remote: boolean; shown: boolean }

interface Viewer {
  key: string;
  conn: Conn;
  v?: string;
  kind: 'window' | 'desktop' | 'phone';
  visible: boolean;
  /**
   * Track total unacknowledged bytes and the snapshot portion. Acknowledgments consume snapshot bytes first in send order.
   * Apply pause and resume thresholds only to stream bytes so large snapshots cannot immediately interrupt or pause output.
   */
  unacked: number;
  snapshot: number;
  /** Stream interrupted. Resync from a snapshot once the viewer catches up. */
  stale: boolean;
  /** Buffer output in held while awaiting a snapshot and send it afterward. */
  syncing: boolean;
  resync: boolean;
  held: { seq: number; d: string }[];
  heldSize: number;
  overflow: boolean;
  /** Requested pane size. Apply it to the shell only while this viewer owns sizing. */
  want: { cols: number; rows: number } | null;
  lastInput: number;
  attachedAt: number;
}

interface Term {
  id: string;
  pty: IPty;
  info: Pick<TerminalInfo, 'id' | 'kind' | 'shellId' | 'label' | 'cwd' | 'sessionId' | 'engine' | 'createdAt'>;
  shellName: string;
  cols: number;
  rows: number;
  title: string;
  /** Sequence numbers of the last batch sent and the last batch consumed by the model */
  seq: number;
  parsed: number;
  chunks: string[];
  size: number;
  timer: NodeJS.Timeout | undefined;
  /** Bytes sent to the worker but still unread by the model */
  modelPending: number;
  /** Last colors sent to the worker. Resend only on change. */
  paletteSent: string;
  /** paused tracks model lag and holding tracks visible host lag. ptyPaused records the actual shell pause state. */
  paused: boolean;
  holding: boolean;
  holdAckAt: number;
  holdTimer: NodeJS.Timeout | undefined;
  ptyPaused: boolean;
  ended: { code: number; signal: number } | null;
  /** Close requested by the user or to idle the engine CLI. Remove immediately on exit. */
  killing: 'closed' | 'rested' | null;
  /** Engine terminal run ID included in exit notices to distinguish reopened terminals. */
  run?: number;
  endedTimer: NodeJS.Timeout | undefined;
  viewers: Map<string, Viewer>;
  owner: Viewer | null;
  /** Keep the unfinished line tail and last five reported addresses for local URL detection. */
  detectTail: string;
  detected: string[];
}

const DETECT_TAIL = 1000;
const DETECT_CHUNK = 16384;
const DETECT_KEEP = 5;
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
const LOCAL_URL = /https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.localhost)(?::\d{1,5})?(?:\/[^\s"'<>)\]]*)?/gi;

/** Scan complete output lines for local URLs. Report only new addresses to the main process, mapping 0.0.0.0 to 127.0.0.1. */
function detectLocalUrls(term: Term, data: string) {
  if (!data.includes('http') && !term.detectTail.includes('http')) { term.detectTail = ''; return; }
  const text = (term.detectTail + data.slice(-DETECT_CHUNK)).replace(ANSI, '');
  const cut = text.lastIndexOf('\n');
  term.detectTail = (cut < 0 ? text : text.slice(cut + 1)).slice(-DETECT_TAIL);
  if (cut < 0) return;
  for (const match of text.slice(0, cut).matchAll(LOCAL_URL)) {
    const url = match[0].replace(/[.,;:]+$/, '').replace(/^(https?:\/\/)0\.0\.0\.0/i, '$1127.0.0.1');
    if (term.detected.includes(url)) continue;
    term.detected = [url, ...term.detected].slice(0, DETECT_KEEP);
    host.postMessage({ type: 'detected', id: term.id, cwd: term.info.cwd, url });
  }
}

const terminals = new Map<string, Term>();
/** Track cleanups until completion even if terminals leave the list earlier. */
const cleaning = new Map<Term | Hidden, Promise<CleanupResult>>();
let killAllCleanup: Promise<CleanupResult> | null = null;
/** Reject new terminals once global shutdown begins. */
let endingAll = false;
let windowConn: Conn | null = null;
let remoteConn: Conn | null = null;
let connCount = 0;
const palettes = new Map<string, Palette>();
let idleTimer: NodeJS.Timeout | undefined;
/** Shells announced as opening, with the viewer messages to replay once each is created. */
const announced = new Map<string, Array<{ conn: Conn; v: string | undefined; raw: unknown }>>();
/** Shells closed on request. A viewer that took such an ID from a saved layout hears "exit": "gone" would make it open another shell. */
const closedShells = new Set<string>();
let changedTimer: NodeJS.Timeout | undefined;

function log(text: string) { host.postMessage({ type: 'log', text }); }

function armIdle() {
  clearTimeout(idleTimer);
  idleTimer = undefined;
  // Prevent idle exit while hidden PTYs are live or being cleaned up.
  const idle = () => !terminals.size && !cleaning.size && !hiddenPtys.size && !announced.size;
  if (idle()) idleTimer = setTimeout(() => { if (idle()) onIdleExit(); }, IDLE_EXIT_MS);
}

/** Notify the main process of opens, exits, resizes, title and viewer changes. Batch frequent title changes every 250 ms. */
function changedSoon() {
  changedTimer ??= setTimeout(() => { changedTimer = undefined; host.postMessage({ type: 'changed' }); }, 250);
}

// ---------------------------------------------------------------------------
// The model takes over OSC 4, 10, 11 and 12 replies from the window's xterm using the size owner's colors.
// ---------------------------------------------------------------------------

/** xterm.js defaults when viewers supply no colors */
const DEFAULT_ANSI = ['#2e3436', '#cc0000', '#4e9a06', '#c4a000', '#3465a4', '#75507b', '#06989a', '#d3d7cf',
  '#555753', '#ef2929', '#8ae234', '#fce94f', '#729fcf', '#ad7fa8', '#34e2e2', '#eeeeec'];

function parseColor(text: unknown): Rgb | null {
  if (typeof text !== 'string') return null;
  const value = text.trim();
  let match = /^#([\da-f])([\da-f])([\da-f])$/i.exec(value);
  if (match) return [parseInt(match[1] + match[1], 16), parseInt(match[2] + match[2], 16), parseInt(match[3] + match[3], 16)];
  match = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})(?:[\da-f]{2})?$/i.exec(value);
  if (match) return [parseInt(match[1], 16), parseInt(match[2], 16), parseInt(match[3], 16)];
  match = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*[\d.]+\s*)?\)$/i.exec(value);
  if (match) return [Number(match[1]), Number(match[2]), Number(match[3])].map(part => Math.min(255, part)) as Rgb;
  return null;
}

const DEFAULT_PALETTE: Palette = { foreground: [255, 255, 255], background: [0, 0, 0], cursor: [255, 255, 255], ansi: DEFAULT_ANSI.map(color => parseColor(color)!) };

function toPalette(colors: TerminalColors | undefined): Palette | null {
  if (!colors || typeof colors !== 'object') return null;
  const foreground = parseColor(colors.foreground), background = parseColor(colors.background);
  if (!foreground || !background) return null;
  const ansi = DEFAULT_PALETTE.ansi.map((fallback, index) => parseColor(Array.isArray(colors.ansi) ? colors.ansi[index] : undefined) ?? fallback);
  return { foreground, background, cursor: parseColor(colors.cursor) ?? foreground, ansi };
}

const paletteKey = (conn: Conn, v?: string) => `${conn.key}\0${v ?? ''}`;

/** Prefer the size owner's colors, then another viewer's, the host window's and finally defaults. */
function paletteFor(term: Term): Palette {
  const viewers = term.owner ? [term.owner, ...term.viewers.values()] : [...term.viewers.values()];
  for (const viewer of viewers) {
    const found = palettes.get(paletteKey(viewer.conn, viewer.v));
    if (found) return found;
  }
  return (windowConn && palettes.get(paletteKey(windowConn))) ?? DEFAULT_PALETTE;
}

function reply(term: Term, text: string) {
  if (!term.ended && !term.killing) { try { term.pty.write(text); } catch { /* Shutting down. */ } }
}

// ---------------------------------------------------------------------------
// model-worker.ts parses messages in order on a separate thread to avoid delaying shell reads.
// ---------------------------------------------------------------------------

let worker: Worker | null = null;
const snapshots = new Map<number, { term: Term; viewer: Viewer }>();
let snapshotCount = 0;

function toModel(message: ModelInbound) { startWorker().postMessage(message); }

function openModel(term: Term) {
  const palette = paletteFor(term);
  term.paletteSent = JSON.stringify(palette);
  toModel({ t: 'open', id: term.id, cols: term.cols, rows: term.rows, codex: term.info.engine === 'codex', palette });
}

/** Refresh terminal color replies on size ownership changes or new color reports. */
function pushPalette(term: Term) {
  const palette = paletteFor(term);
  const text = JSON.stringify(palette);
  if (text === term.paletteSent) return;
  term.paletteSent = text;
  toModel({ t: 'palette', id: term.id, palette });
}

function fromModel(message: ModelOutbound) {
  if (message.t === 'log') { log(message.text); return; }
  if (message.t === 'snapshot') { screenReady(message); return; }
  const term = terminals.get(message.id);
  if (!term) return;
  if (message.t === 'reply') reply(term, message.d);
  else if (message.t === 'parsed') {
    term.parsed = message.seq;
    term.modelPending = Math.max(0, term.modelPending - message.n);
    if (term.paused && term.modelPending < MODEL_LOW) {
      term.paused = false;
      setPause(term);
    }
  } else if (message.t === 'title') { term.title = message.title; changedSoon(); }
  else if (message.t === 'signal') host.postMessage({ type: 'engine-signal', id: term.id, signal: message.signal });
}

/**
 * Start the worker. After an unexpected exit, restart it and recreate open terminal models from subsequent output, losing prior screen contents.
 * Request pending snapshots again from the new models.
 */
function startWorker(): Worker {
  if (worker) return worker;
  const next = new Worker(modelWorkerPath);
  worker = next;
  next.on('message', fromModel);
  next.on('error', error => log(`화면 모형 스레드 오류 · ${error.stack ?? error.message}`));
  next.on('exit', code => {
    if (worker !== next) return;
    worker = null;
    log(`화면 모형 스레드가 끝났어(종료 코드 ${code}). 다시 띄워.`);
    for (const term of terminals.values()) { term.modelPending = 0; if (term.paused) { term.paused = false; setPause(term); } openModel(term); }
    const waiting = [...snapshots.entries()];
    snapshots.clear();
    for (const [, item] of waiting) if (current(item.term) && item.term.viewers.get(item.viewer.key) === item.viewer) sync(item.viewer, item.term);
  });
  return next;
}


// ---------------------------------------------------------------------------
// Snapshots and streams
// ---------------------------------------------------------------------------

const capOf = (viewer: Viewer) => viewer.kind === 'window' ? WINDOW_CAP : REMOTE_CAP;

/** Unacknowledged stream bytes excluding outstanding snapshot bytes */
const owed = (viewer: Viewer) => viewer.unacked - viewer.snapshot;

/** Only a host viewer with both pane and app window visible can pause the shell. Remote devices never pause it. */
const holds = (viewer: Viewer) => viewer.kind === 'window' && viewer.visible && viewer.conn.shown;

/** Check whether the viewer still lags too far to resume. Count buffered bytes while awaiting a snapshot and unacknowledged stream bytes afterward. */
const behind = (viewer: Viewer) => viewer.syncing ? viewer.heldSize > WINDOW_HOLD_RESUME : owed(viewer) > WINDOW_HOLD_RESUME;

/** Pause for model or visible host lag and resume when both catch up. */
function setPause(term: Term) {
  const want = (term.paused || term.holding) && !term.ended;
  if (want === term.ptyPaused) return;
  term.ptyPaused = want;
  try { if (want) term.pty.pause(); else term.pty.resume(); } catch { /* Shutting down. */ }
}

function hold(term: Term) {
  if (term.holding || term.killing || term.ended) return;
  term.holding = true;
  term.holdAckAt = Date.now();
  setPause(term);
  armHold(term, WINDOW_HOLD_STALL_MS);
}

function releaseHold(term: Term) {
  term.holding = false;
  clearTimeout(term.holdTimer);
  term.holdTimer = undefined;
  setPause(term);
}

/** Recheck pause conditions after acknowledgments, visibility changes, detachments and snapshots. */
function recheckHold(term: Term) {
  if (!term.holding) return;
  if ([...term.viewers.values()].some(viewer => holds(viewer) && !viewer.stale && behind(viewer))) return;
  releaseHold(term);
}

/** If host acknowledgments stall during a pause, resume and interrupt that window's stream so a frozen UI cannot block the shell or remote devices. */
function armHold(term: Term, ms: number) {
  clearTimeout(term.holdTimer);
  term.holdTimer = setTimeout(() => {
    term.holdTimer = undefined;
    if (!term.holding || !current(term)) return;
    const quiet = Date.now() - term.holdAckAt;
    if (quiet < WINDOW_HOLD_STALL_MS) { armHold(term, WINDOW_HOLD_STALL_MS - quiet); return; }
    for (const viewer of term.viewers.values()) {
      if (!holds(viewer) || viewer.stale || !behind(viewer)) continue;
      if (viewer.syncing) { viewer.overflow = true; viewer.held = []; viewer.heldSize = 0; } else markStale(viewer);
    }
    log(`호스트 창이 ${WINDOW_HOLD_STALL_MS / 1000}초 동안 받았다는 알림이 없어 셸 멈춤을 풀고 그 창을 사본으로 다시 맞춰 · ${term.id}`);
    releaseHold(term);
  }, ms);
}

function post(viewer: Viewer, message: TerminalPortOutbound) {
  try { viewer.conn.port.postMessage(viewer.v ? { ...message, v: viewer.v } : message); } catch { /* Channel closing. */ }
}

function current(term: Term) { return terminals.get(term.id) === term; }

/** Resync an interrupted viewer immediately if already caught up. No further acknowledgment may arrive. */
function markStale(viewer: Viewer) {
  viewer.stale = true;
  if (viewer.unacked < RESUME_BELOW) setTimeout(() => { if (viewer.stale && !viewer.syncing && viewer.unacked < RESUME_BELOW) sync(viewer); }, 100);
}

/**
 * The worker processes messages in order, so the snapshot covers all preceding output and carries the last sequence number consumed.
 * Buffer intervening output for delivery afterward. Resync again if the size changed in the meantime.
 */
function sync(viewer: Viewer, term = termOf(viewer)) {
  if (!term) return;
  viewer.syncing = true;
  viewer.resync = false;
  viewer.stale = false;
  viewer.held = [];
  viewer.heldSize = 0;
  viewer.overflow = false;
  const req = ++snapshotCount;
  snapshots.set(req, { term, viewer });
  toModel({ t: 'snapshot', id: term.id, req });
}

/** Send the worker snapshot followed by buffered output newer than the snapshot. */
function screenReady(message: Extract<ModelOutbound, { t: 'snapshot' }>) {
  const waiting = snapshots.get(message.req);
  if (!waiting) return;
  snapshots.delete(message.req);
  const { term, viewer } = waiting;
  if (!current(term) || term.viewers.get(viewer.key) !== viewer) return;
  viewer.syncing = false;
  if (viewer.resync) { sync(viewer, term); return; }
  post(viewer, { t: 'screen', id: term.id, seq: message.seq, cols: message.cols, rows: message.rows, d: message.d, title: term.title, label: term.info.label,
    ...(term.ended ? { ended: { ...term.ended } } : {}) });
  viewer.unacked = message.d.length;
  viewer.snapshot = message.d.length;
  const held = viewer.held;
  viewer.held = [];
  viewer.heldSize = 0;
  if (viewer.overflow) { viewer.overflow = false; markStale(viewer); recheckHold(term); return; }
  for (const batch of held) {
    if (batch.seq <= message.seq) continue;
    post(viewer, { t: 'out', id: term.id, seq: batch.seq, d: batch.d });
    viewer.unacked += batch.d.length;
  }
  if (owed(viewer) > capOf(viewer)) { if (holds(viewer)) hold(term); else markStale(viewer); }
  recheckHold(term);
}

const viewerTerms = new WeakMap<Viewer, Term>();
function termOf(viewer: Viewer): Term | undefined { return viewerTerms.get(viewer); }

function deliver(term: Term, viewer: Viewer, seq: number, d: string) {
  if (viewer.syncing) {
    if (viewer.overflow) return;
    viewer.held.push({ seq, d });
    viewer.heldSize += d.length;
    if (viewer.heldSize > capOf(viewer)) {
      // Pause the shell to preserve visible host output. Send buffered output after the snapshot arrives.
      if (holds(viewer)) hold(term);
      else { viewer.overflow = true; viewer.held = []; viewer.heldSize = 0; }
    }
    return;
  }
  if (viewer.stale) return;
  post(viewer, { t: 'out', id: term.id, seq, d });
  viewer.unacked += d.length;
  if (owed(viewer) > capOf(viewer)) { if (holds(viewer)) hold(term); else markStale(viewer); }
}

function flush(term: Term) {
  clearTimeout(term.timer);
  term.timer = undefined;
  if (!term.size) return;
  const d = term.chunks.length === 1 ? term.chunks[0] : term.chunks.join('');
  term.chunks = [];
  term.size = 0;
  const seq = ++term.seq;
  term.modelPending += d.length;
  toModel({ t: 'data', id: term.id, seq, d });
  if (!term.paused && !term.ended && term.modelPending > MODEL_HIGH) {
    term.paused = true;
    setPause(term);
  }
  for (const viewer of term.viewers.values()) deliver(term, viewer, seq, d);
}

function ack(viewer: Viewer, count: number) {
  viewer.snapshot = Math.max(0, viewer.snapshot - count);
  viewer.unacked = Math.max(0, viewer.unacked - count);
  const term = termOf(viewer);
  if (term?.holding && holds(viewer)) { term.holdAckAt = Date.now(); recheckHold(term); }
  if (viewer.stale && !viewer.syncing && viewer.unacked < RESUME_BELOW) sync(viewer);
}

// ---------------------------------------------------------------------------
// A non-minimized host showing the terminal owns sizing, otherwise the last remote device to send input does. Phones qualify only after reporting a size.
// ---------------------------------------------------------------------------

function better(a: Viewer, b: Viewer): boolean {
  if (a.lastInput !== b.lastInput) return a.lastInput > b.lastInput;
  if (a.visible !== b.visible) return a.visible;
  return a.attachedAt > b.attachedAt;
}

function pickOwner(term: Term): Viewer | null {
  let best: Viewer | null = null;
  for (const viewer of term.viewers.values()) {
    if (viewer.kind === 'window') { if (holds(viewer)) return viewer; continue; }
    if (viewer.kind === 'phone' && !viewer.want) continue;
    if (!best || better(viewer, best)) best = viewer;
  }
  return best;
}

function applySize(term: Term, cols: number, rows: number) {
  if (term.ended || term.killing || (cols === term.cols && rows === term.rows)) return;
  // Flush prior output at the old size. The model also orders resizes with writes.
  flush(term);
  term.cols = cols;
  term.rows = rows;
  try { term.pty.resize(cols, rows); } catch { /* Shutting down. */ }
  toModel({ t: 'resize', id: term.id, cols, rows });
  for (const viewer of term.viewers.values()) {
    if (viewer.syncing) viewer.resync = true;
    else if (!viewer.stale) post(viewer, { t: 'size', id: term.id, cols, rows });
  }
  changedSoon();
}

function updateOwner(term: Term) {
  term.owner = pickOwner(term);
  pushPalette(term);
  if (term.owner?.want) applySize(term, term.owner.want.cols, term.owner.want.rows);
}

// ---------------------------------------------------------------------------
// Creation and shutdown
// ---------------------------------------------------------------------------

/** Each shutdown step uses only the time left in a shared four-second budget. Measure all deadlines on a monotonic clock. */
const CLEANUP_BUDGET_MS = 4_000;
const DESCENDANTS_LIMIT_MS = 1_000;
const HUP_WAIT_MS = 1_500;
const VERIFY_MS = 1_000;
const FIRST_POLL_MS = 16;
const POLL_MS = 50;

const now = () => performance.now();
/** Reuse processDescendants output storage across calls, growing once to the required size if necessary. */
let descendantSlots = new Float64Array(64);

/**
 * Get descendants and their groups with one ps call on macOS and Linux. Interactive shells create separate job groups that can survive shell group termination.
 * A failed or timed-out ps sets complete to false and leaves overall cleanup unconfirmed.
 */
function descendants(root: number, stdout: Buffer, tracked: CleanupTarget[]): { complete: boolean; error?: string } {
  try {
    const api = processes();
    let targets = descendantSlots;
    let count = api.processDescendants(stdout, root, process.pid, targets);
    if (count < 0) {
      targets = new Float64Array(-count);
      count = api.processDescendants(stdout, root, process.pid, targets);
      if (count > 0) descendantSlots = targets;
    }
    if (count <= 0) return { complete: false };
    for (let i = 1; i < count; i++) {
      const id = targets[i];
      tracked.push(id < 0
        ? { kind: 'group', role: 'group', id: -id, status: 'unconfirmed' }
        : { kind: 'process', role: 'descendant', id, status: 'unconfirmed' });
    }
    return { complete: true };
  } catch (cause) {
    return { complete: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
}

type CleanupSignal = 0 | 1 | 9;

/** On Windows, check only PTY liveness after taskkill. */
function probeWindows(id: number): number | string {
  try {
    process.kill(id, 0);
    return 0;
  } catch (error) {
    if (processGoneByError(error)) return 1;
    return (error as NodeJS.ErrnoException).code ?? String(error);
  }
}

/** Unix only. Windows lacks these process groups. */
function groupGone(id: number): boolean {
  const api = processes();
  try { return api.signalRaw(signalCode(id, true, 0)) === 1; }
  catch (error) { return processGoneByError(error); }
}

/** Only ESRCH from a signal 0 probe confirms exit. Signal delivery alone is inconclusive. */
function recordProbe(item: CleanupTarget, result: number | string): boolean {
  // Avoid adding temporary reasons for live targets that may disappear by the next probe.
  if (result === 0 || result === 1) {
    if (item.reason !== undefined) delete item.reason;
    if (result === 1) item.status = 'gone';
    return result === 1;
  }
  const code = typeof result === 'string' ? result : result === 2 ? 'EPERM' : '기타 오류';
  item.reason = `조회가 막혔어(${code})`;
  return false;
}

// Retain only target state between signal calls so concurrent PTY cleanups can reuse a buffer of the same size.
let signalRows: Float64Array | undefined;

function cleanupSignals(tracked: CleanupTarget[]) {
  // Load here on Windows too so failures reject the cleanup promise before the timer callback runs.
  const api = processes();
  if (process.platform === 'win32') {
    const item = tracked[0];
    return (signal: CleanupSignal) => item.status === 'gone' || (signal === 0 && recordProbe(item, probeWindows(item.id)));
  }
  return (signal: CleanupSignal) => signalTracked(api, tracked, signal);
}

function signalTracked(api: ReturnType<typeof processes>, tracked: CleanupTarget[], signal: CleanupSignal): boolean {
  const count = tracked.length;
  if (count === 1) {
    const item = tracked[0];
    if (item.status === 'gone') return true;
    // Send a single Unix signal directly without batching.
    let result: number;
    try { result = api.signalRaw(signalCode(item.id, item.kind === 'group', signal)); }
    catch (error) { result = processGoneByError(error) ? 1 : 3; }
    return signal === 0 && recordProbe(item, result);
  }
  const rows = signalRows?.length === count * 3 ? signalRows : new Float64Array(count * 3);
  signalRows = undefined;
  for (let i = 0; i < count; i++) {
    const item = tracked[i];
    rows[i] = item.id;
    rows[count + i] = item.status === 'gone' ? 2 : item.kind === 'group' ? 1 : 0;
  }
  const results = count * 2;
  let gone = false;
  try {
    gone = api.cleanupBatch(rows, signal);
  } catch {
    rows.fill(3, results);
  }
  if (signal === 0) {
    for (let i = 0; i < count; i++) {
      const item = tracked[i];
      const result = rows[results + i];
      if (item.status !== 'gone' && (result || item.reason !== undefined)) recordProbe(item, result);
    }
  }
  if (count <= 8192) signalRows = rows;
  return gone;
}

function waitUntilGone(signal: ReturnType<typeof cleanupSignals>, untilMs: number): true | Promise<boolean> {
  const firstRegularAt = now() + POLL_MS;
  // Skip the wait promise and timer callback if all targets are gone on the first probe.
  if (signal(0)) return true;
  return new Promise<boolean>(resolve => {
    let regular: NodeJS.Timeout | undefined;
    function poll() {
      if (signal(0)) resolve(true);
      else schedule();
    }
    function schedule(delayMs?: number) {
      const current = now();
      const remaining = untilMs - current;
      if (remaining <= 0) return resolve(false);
      const delay = delayMs ?? (current < firstRegularAt ? Math.ceil(firstRegularAt - current) : POLL_MS);
      if (delay === POLL_MS && remaining >= POLL_MS) {
        if (regular) regular.refresh();
        else regular = setTimeout(poll, POLL_MS);
      } else setTimeout(poll, Math.min(delay, remaining));
    }
    schedule(FIRST_POLL_MS);
  });
}

/** Look up remaining process start markers in parallel under a shared deadline. Leave timed-out markers unavailable. */
function toResult(targets: CleanupTarget[], descendantState: CleanupResult['descendants'], queryError: string | undefined, at: string, started: number, deadline: number): CleanupResult | Promise<CleanupResult> {
  let pending: Promise<void>[] | undefined;
  const reasons: string[] = [];
  if (descendantState === 'incomplete') reasons.push(`하위 프로세스 조회 불완전${queryError ? `(${queryError})` : ''}`);
  for (const item of targets) {
    if (item.status === 'gone') continue;
    // waitUntilGone probes with signal 0 at least once even at the deadline.
    item.reason ??= '아직 남아 있음';
    reasons.push(`${item.kind === 'group' ? '그룹' : '프로세스'} ${item.id} ${item.reason}`);
    if (item.kind === 'process') {
      pending ??= [];
      pending.push(recordStartId(item, deadline));
    }
  }
  const result = {
    confirmed: reasons.length === 0, descendants: descendantState, targets, reasons, at, elapsedMs: 0,
  };
  if (pending) return Promise.all(pending).then(() => {
    result.elapsedMs = Math.round(now() - started);
    return result;
  });
  result.elapsedMs = Math.round(now() - started);
  return result;
}

async function recordStartId(item: CleanupTarget, deadline: number): Promise<void> {
  try {
    const startId = await readProcessStartIdWithin(item.id, deadline - now());
    if (startId) item.startId = startId;
  } catch { /* Marker unavailable for this process only. */ }
}

/** Remove an exited terminal, discard its model and clear viewer records. */
function remove(term: Term) {
  clearTimeout(term.endedTimer);
  clearTimeout(term.timer);
  clearTimeout(term.holdTimer);
  if (current(term)) terminals.delete(term.id);
  term.viewers.clear();
  term.owner = null;
  toModel({ t: 'close', id: term.id });
  changedSoon();
  armIdle();
}

/**
 * Target only the PTY, its group, descendants and their groups identified at shutdown start.
 * Within four seconds, find descendants (up to 1 s), SIGHUP all, wait up to 1.5 s, SIGKILL survivors and verify exit (up to 1 s).
 * Windows keeps its existing shutdown method and verifies only PTY process exit.
 */
async function endTerm(term: { pty: IPty }, pid: number): Promise<CleanupResult> {
  const started = now();
  const at = new Date().toISOString();
  const deadline = started + CLEANUP_BUDGET_MS;
  if (process.platform === 'win32') {
    spawn(systemTaskkillPath(), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => undefined);
    try { term.pty.kill(); } catch { /* Already exited. */ }
    const tracked: CleanupTarget[] = [{ kind: 'process', role: 'pty', id: pid, status: 'unconfirmed' }];
    await waitUntilGone(cleanupSignals(tracked), Math.min(deadline, now() + HUP_WAIT_MS + VERIFY_MS));
    const result = await toResult(tracked, 'not-queried', undefined, at, started, deadline);
    // Record the missing descendant check as a reason only. Preserve Windows success semantics when PTY exit is confirmed.
    result.reasons.unshift('이 운영체제에서는 하위 프로세스를 조회하지 않음');
    result.confirmed = tracked[0].status === 'gone';
    return result;
  }
  const tracked: CleanupTarget[] = [
    { kind: 'process', role: 'pty', id: pid, status: 'unconfirmed' },
    { kind: 'group', role: 'group', id: pid, status: 'unconfirmed' },
  ];
  // Find descendants before signaling because shell exit can reparent them and hide them from lookup.
  const timeout = Math.floor(Math.min(DESCENDANTS_LIMIT_MS, deadline - now()));
  let table: Buffer | undefined;
  let queryError: string | undefined;
  if (timeout < 1) queryError = '하위 프로세스를 조회할 시간이 남지 않음';
  else {
    try { table = await readDescendantTable(timeout); }
    catch (error) {
      queryError = (error instanceof Error ? error.message : String(error)).split('\n')[0];
    }
  }
  const below = table ? descendants(pid, table, tracked) : { complete: false, error: queryError };
  table = undefined; // Keep only targets while waiting for signal checks.
  const signal = cleanupSignals(tracked);
  signal(1);
  try { term.pty.kill('SIGHUP'); } catch { /* Already exited. */ }
  const hup = waitUntilGone(signal, Math.min(deadline, now() + HUP_WAIT_MS));
  if (hup !== true && !await hup) {
    signal(9);
    const verify = waitUntilGone(signal, Math.min(deadline, now() + VERIFY_MS));
    if (verify !== true) await verify;
  }
  return toResult(tracked, below.complete ? 'complete' : 'incomplete', below.error, at, started, deadline);
}

function goneResult(pid: number): Promise<CleanupResult> {
  const target: CleanupTarget = { kind: 'process', role: 'pty', id: pid, status: 'gone' };
  const targets: CleanupTarget[] = process.platform === 'win32'
    ? [target]
    : [target, { kind: 'group', role: 'group', id: pid, status: 'gone' }];
  return Promise.resolve({ confirmed: true, descendants: 'not-queried', targets, reasons: [], at: new Date().toISOString(), elapsedMs: 0 });
}

/**
 * Remove exited terminals immediately. Repeated close requests share the first cleanup promise for that terminal.
 * Track pending cleanup separately from the terminal list until completion. Preserve per-target status and unconfirmed outcomes.
 */
function kill(term: Term, reason: 'closed' | 'rested' = 'closed'): Promise<CleanupResult> {
  // Join pending cleanup first because it still checks groups after PTY exit.
  const pending = cleaning.get(term);
  if (pending) return pending;
  if (term.ended) {
    // Jobs can survive PTY exit under the same PGID. Probe the group separately for ESRCH.
    // Windows relies on PTY exit because group probes are unavailable.
    if (process.platform === 'win32' || groupGone(term.pty.pid)) {
      remove(term);
      return goneResult(term.pty.pid);
    }
  }
  term.killing = reason;
  clearTimeout(term.timer);
  if (term.holding) releaseHold(term);
  changedSoon();
  clearTimeout(idleTimer);
  idleTimer = undefined;
  const cleanup = (async (): Promise<CleanupResult> => {
    try {
      return await endTerm(term, term.pty.pid);
    } catch (error) {
      return mergeCleanupResults([], [`정리 중 오류 · ${error instanceof Error ? error.message : String(error)}`]);
    } finally {
      cleaning.delete(term);
      // Closing a model already removed on exit could close a new model reusing the same ID.
      if (term.ended && current(term)) remove(term);
      else armIdle();
    }
  })();
  cleaning.set(term, cleanup);
  return cleanup;
}

function create(command: Extract<TerminalHostCommand, { type: 'create' }>) {
  if (endingAll) { host.postMessage({ type: 'create-failed', id: command.id, error: '터미널을 모두 종료하는 중이어서 새로 만들 수 없습니다.' }); return; }
  if (terminals.has(command.id)) { host.postMessage({ type: 'create-failed', id: command.id, error: '같은 번호의 터미널이 이미 있습니다.' }); return; }
  let handle: IPty;
  try {
    // Windows uses the OS ConPTY implementation, the only option since node-pty 1.2.
    handle = pty.spawn(command.file, command.args, { name: 'xterm-256color', cols: command.cols, rows: command.rows, cwd: command.cwd, env: command.env });
  } catch (error) {
    host.postMessage({ type: 'create-failed', id: command.id, error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const term: Term = {
    id: command.id, pty: handle, shellName: command.shellName, cols: command.cols, rows: command.rows, title: '',
    info: { id: command.id, kind: command.kind, shellId: command.shellId, label: command.label, cwd: command.cwd, createdAt: new Date().toISOString(),
      ...(command.sessionId ? { sessionId: command.sessionId } : {}), ...(command.engine ? { engine: command.engine } : {}) },
    seq: 0, parsed: 0, chunks: [], size: 0, timer: undefined, modelPending: 0, paletteSent: '', paused: false, holding: false, holdAckAt: 0, holdTimer: undefined,
    ptyPaused: false, ended: null, killing: null, endedTimer: undefined, run: command.run,
    viewers: new Map(), owner: null, detectTail: '', detected: [],
  };
  terminals.set(command.id, term);
  // Open the screen model. The worker returns query replies, titles and Codex status signals.
  openModel(term);
  clearTimeout(idleTimer);
  idleTimer = undefined;
  handle.onData(data => {
    try { detectLocalUrls(term, data); } catch { /* Forward output even if optional URL detection fails. */ }
    term.chunks.push(data);
    term.size += data.length;
    if (term.size >= FLUSH_BYTES) flush(term);
    else term.timer ??= setTimeout(() => flush(term), FLUSH_MS);
  });
  handle.onExit(({ exitCode, signal: code }) => {
    flush(term);
    clearTimeout(term.holdTimer);
    term.holdTimer = undefined;
    term.holding = false;
    const reason = term.killing === 'rested' ? 'rested' as const : undefined;
    term.ended = { code: exitCode, signal: code ?? 0 };
    for (const viewer of term.viewers.values()) post(viewer, { t: 'exit', id: term.id, code: exitCode, signal: code ?? 0, ...(reason ? { reason } : {}) });
    host.postMessage({ type: 'exit', id: term.id, code: exitCode, signal: code ?? 0, ...(reason ? { reason } : {}),
      ...(term.run !== undefined ? { run: term.run } : {}) });
    // Remove closed or idled terminals. Keep the final screen briefly after natural exit.
    if (term.killing) remove(term);
    else { term.endedTimer = setTimeout(() => remove(term), ENDED_KEEP_MS); changedSoon(); }
  });
  host.postMessage({ type: 'created', id: command.id, pid: handle.pid });
  changedSoon();
}

// ---------------------------------------------------------------------------
// Hidden backend PTYs omit the screen model, viewers, listing, status and URL detection.
// Send raw output to the parent in chunks up to 64 KB. Use normal terminal cleanup (endTerm, taskkill /T on Windows).
// ---------------------------------------------------------------------------

/** Cap chunks at 64 KB and limit PTY lifetime to prevent lingering processes. */
const HIDDEN_CHUNK = 64 * 1024;
const HIDDEN_LIFE_MS = 15 * 60_000;

interface Hidden {
  id: string;
  pty: IPty;
  remaining: number;
  ended: boolean;
  killing: boolean;
  /** Active cleanup. Track retries after removal from hiddenPtys in cleaning too. */
  cleaning: Promise<CleanupResult> | undefined;
  /** Expiration on the now clock, set to Infinity after termination. */
  expiresAt: number;
}

const hiddenPtys = new Map<string, Hidden>();
/** Share one expiration timer. Equal lifetimes make PTYs expire in creation order. */
let hiddenLife: NodeJS.Timeout | undefined;

function hiddenFailed(id: string, error: string) { host.postMessage({ type: 'hidden-failed', id, error }); }

function armHiddenLife(ms: number) {
  hiddenLife = setTimeout(expireHidden, ms);
  hiddenLife.unref();
}

function expireHidden() {
  hiddenLife = undefined;
  const at = now();
  for (const entry of hiddenPtys.values()) {
    if (entry.expiresAt === Infinity) continue;
    if (entry.expiresAt > at) { armHiddenLife(entry.expiresAt - at); return; }
    entry.expiresAt = Infinity;
    void killHidden(entry);
  }
}

function finishHidden(entry: Hidden) {
  if (hiddenPtys.get(entry.id) === entry) hiddenPtys.delete(entry.id);
  armIdle();
}

/** Join hidden PTY cleanup. Remove immediately if the PTY exited and its group is gone, otherwise use normal terminal shutdown. */
function killHidden(entry: Hidden): Promise<CleanupResult> {
  return entry.cleaning ?? endHidden(entry);
}

function endHidden(entry: Hidden): Promise<CleanupResult> {
  const plan = hiddenPlan!;
  let action = plan[Number(entry.ended)];
  if (action === 3) action = plan[2 + Number(groupGone(entry.pty.pid))];
  if (action === 1) {
    finishHidden(entry);
    return goneResult(entry.pty.pid);
  }
  entry.killing = true;
  clearTimeout(idleTimer);
  idleTimer = undefined;
  const cleanup = cleanHidden(entry);
  entry.cleaning = cleanup;
  // Global shutdown also waits for cleanup retried by a late onExit after removal.
  if (hiddenPtys.get(entry.id) !== entry) cleaning.set(entry, cleanup);
  return cleanup;
}

async function cleanHidden(entry: Hidden): Promise<CleanupResult> {
  let status = 'unconfirmed';
  try {
    const result = await endTerm(entry, entry.pty.pid);
    status = result.targets[0]?.status ?? 'unconfirmed';
    return result;
  } catch (error) {
    return mergeCleanupResults([], [`정리 중 오류 · ${error instanceof Error ? error.message : String(error)}`]);
  } finally {
    entry.cleaning = undefined;
    cleaning.delete(entry);
    // Recheck potentially live PTYs onExit or during global shutdown.
    if (hiddenPlan![4 + 2 * Number(status === 'gone') + Number(entry.ended)] === 1) finishHidden(entry);
  }
}

/** Send chunks up to 64 KB without splitting surrogate pairs. */
function sendHiddenData(id: string, data: string) {
  for (let at = 0; at < data.length;) {
    let end = at + HIDDEN_CHUNK;
    if (end < data.length) {
      const last = data.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    }
    const chunk = at === 0 && end >= data.length ? data : data.slice(at, end);
    host.postMessage({ type: 'hidden-data', id, d: chunk });
    at = end;
  }
}

let hiddenPlan: readonly number[] | undefined;
let hiddenLimit = 0;

function createHidden(command: Extract<TerminalHostCommand, { type: 'hidden-create' }>) {
  if (endingAll) { hiddenFailed(command.id, '터미널을 모두 종료하는 중이어서 새로 만들 수 없습니다.'); return; }
  if (hiddenPtys.has(command.id) || terminals.has(command.id)) { hiddenFailed(command.id, '같은 번호의 숨김 터미널이 이미 있습니다.'); return; }
  let handle: IPty;
  try {
    // Read the output limit from the last cleanup plan slot once per process.
    if (!hiddenPlan) {
      hiddenPlan = processes().hiddenCleanupPlan(process.platform === 'win32');
      // Convert the floating-point array value back to an integer to avoid boxing a float on every output.
      hiddenLimit = hiddenPlan[8] | 0;
    }
    // Preserve the supplied environment without applying terminal defaults. Use the supplied TERM for the name.
    handle = pty.spawn(command.file, command.args, { name: command.env.TERM || 'xterm-256color', cols: command.cols, rows: command.rows, cwd: command.cwd, env: command.env });
  } catch (error) {
    hiddenFailed(command.id, error instanceof Error ? error.message : String(error));
    return;
  }
  const entry: Hidden = { id: command.id, pty: handle, remaining: hiddenLimit, ended: false, killing: false, cleaning: undefined, expiresAt: now() + HIDDEN_LIFE_MS };
  hiddenPtys.set(command.id, entry);
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
  if (!hiddenLife) armHiddenLife(HIDDEN_LIFE_MS);
  let overflow = false;
  let output: { dispose(): void } | undefined;
  try {
    output = handle.onData(data => {
      if (entry.killing || overflow) return;
      // Subtract JS string lengths from the remaining Pruv cleanup plan allowance. A negative balance indicates overflow.
      const left = entry.remaining - data.length;
      if (left < 0) {
        overflow = true;
        output?.dispose();
        void killHidden(entry);
        return;
      }
      entry.remaining = left;
      sendHiddenData(entry.id, data);
    });
    if (overflow) output.dispose();
    handle.onExit(({ exitCode, signal: code }) => {
      output?.dispose();
      entry.ended = true;
      if (overflow) {
        host.postMessage({ type: 'hidden-exit', id: entry.id, code: exitCode, signal: code ?? 0, reason: 'overflow' });
      } else {
        host.postMessage({ type: 'hidden-exit', id: entry.id, code: exitCode, signal: code ?? 0 });
      }
      // Clean up any remaining group members after exit.
      void killHidden(entry);
    });
  } catch (error) {
    hiddenPtys.delete(entry.id);
    try { output?.dispose(); } finally {
      try { handle.kill(); } catch { /* PTY already exited. */ }
      armIdle();
    }
    hiddenFailed(entry.id, error instanceof Error ? error.message : String(error));
  }
}

const running = () => [...terminals.values()].filter(term => !term.ended && !term.killing);

const WIN_SCRIPT = "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; "
  + "Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name | ForEach-Object { "
  + "$made = if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }; \"$($_.ProcessId) $($_.ParentProcessId) $made $($_.Name)\" }";

/** Get program name byte ranges for all terminals from one table read. */
async function status(deep: boolean): Promise<TerminalStatus[]> {
  if (!running().length) return [];
  const windows = process.platform === 'win32';
  if (windows && !deep) return running().map(term => ({ id: term.id, program: '', busy: null }));
  const output = await new Promise<Buffer>(resolve => {
    const file = windows ? systemPowerShellPath() : '/bin/ps';
    const args = windows
      ? ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WIN_SCRIPT, 'utf16le').toString('base64')]
      : ['-A', '-o', 'pid=,ppid=,comm='];
    execFile(file, args, { encoding: 'buffer', windowsHide: true, timeout: windows ? 4000 : 0, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => resolve(error ? Buffer.alloc(0) : stdout));
  });
  const terms = running();
  const spans = processes().terminalStatus(output, Float64Array.from(terms, term => term.pty.pid), windows);
  return terms.map(({ id }, i) => {
    const start = spans[2 * i];
    if (start < 0) return { id, program: '', busy: start === -1 ? false : null };
    return { id, program: output.toString('utf8', start, spans[2 * i + 1]), busy: true };
  });
}

function list(): TerminalInfo[] {
  return [...terminals.values()].filter(term => !term.killing).map(term => ({
    ...term.info, state: term.ended ? 'ended' as const : 'running' as const, ...(term.ended ? { exitCode: term.ended.code } : {}),
    cols: term.cols, rows: term.rows, title: term.title, visible: [...term.viewers.values()].some(viewer => viewer.visible),
  }));
}

// ---------------------------------------------------------------------------
// Viewer channels
// ---------------------------------------------------------------------------

function detach(term: Term, viewer: Viewer) {
  if (term.viewers.get(viewer.key) !== viewer) return;
  term.viewers.delete(viewer.key);
  if (term.owner === viewer) updateOwner(term);
  recheckHold(term);
  changedSoon();
}

/** Detach affected viewers from all terminals on channel closure (no v) or a single remote disconnect (v). */
function dropViewers(conn: Conn, v?: string) {
  for (const term of terminals.values()) {
    for (const viewer of [...term.viewers.values()]) if (viewer.conn === conn && (v === undefined || viewer.v === v)) detach(term, viewer);
  }
  for (const [id, held] of announced) announced.set(id, held.filter(item => item.conn !== conn || (v !== undefined && item.v !== v)));
  if (v !== undefined) palettes.delete(paletteKey(conn, v));
  else for (const key of [...palettes.keys()]) if (key.startsWith(`${conn.key}\0`)) palettes.delete(key);
}

function attach(conn: Conn, v: string | undefined, message: Extract<TerminalPortInbound, { t: 'attach' }>) {
  const term = terminals.get(message.id);
  if (!term || term.killing) {
    const reply: TerminalPortOutbound = closedShells.has(message.id) ? { t: 'exit', id: message.id, code: 0, signal: 0 } : { t: 'gone', id: message.id };
    try { conn.port.postMessage(v ? { ...reply, v } : reply); } catch { /* Channel closing. */ }
    return;
  }
  const key = paletteKey(conn, v);
  let viewer = term.viewers.get(key);
  if (!viewer) {
    viewer = { key, conn, ...(v ? { v } : {}), kind: conn.remote ? (message.kind === 'phone' ? 'phone' : 'desktop') : 'window', visible: false, unacked: 0, snapshot: 0,
      stale: false, syncing: false, resync: false, held: [], heldSize: 0, overflow: false, want: null, lastInput: 0, attachedAt: Date.now() };
    term.viewers.set(key, viewer);
    viewerTerms.set(viewer, term);
  }
  viewer.visible = message.visible === true;
  sync(viewer, term);
  updateOwner(term);
  changedSoon();
}

function validSize(cols: unknown, rows: unknown): cols is number {
  return Number.isInteger(cols) && Number.isInteger(rows) && (cols as number) >= 2 && (rows as number) >= 1 && (cols as number) <= 1000 && (rows as number) <= 500;
}

function onPortMessage(conn: Conn, raw: unknown) {
  const message = raw as TerminalPortInbound;
  if (!message || typeof message !== 'object') return;
  const v = conn.remote ? (typeof message.v === 'string' && message.v.length > 0 && message.v.length <= 64 ? message.v : undefined) : undefined;
  if (conn.remote && !v) return;
  if (message.t === 'gone') { dropViewers(conn, v); return; }
  if (message.t === 'colors') {
    const palette = toPalette(message.colors);
    if (!palette) return;
    palettes.set(paletteKey(conn, v), palette);
    for (const term of terminals.values()) pushPalette(term);
    return;
  }
  if (message.t === 'shown') {
    // Only host windows report visibility. Release their shell pause when obscured and interrupt the stream on next output if still behind.
    if (conn.remote) return;
    const shown = message.shown === true;
    const changed = conn.shown !== shown;
    conn.shown = shown;
    for (const term of terminals.values()) {
      recheckHold(term);
      if (changed && [...term.viewers.values()].some((viewer) => viewer.conn === conn)) updateOwner(term);
    }
    return;
  }
  if (typeof message.id !== 'string') return;
  const held = announced.get(message.id);
  if (held) { held.push({ conn, v, raw }); return; }
  if (message.t === 'attach') { attach(conn, v, message); return; }
  const term = terminals.get(message.id);
  if (!term) return;
  const viewer = term.viewers.get(paletteKey(conn, v));
  if (message.t === 'detach') { if (viewer) detach(term, viewer); return; }
  if (message.t === 'in') {
    // Require attachment before remote input. The gateway already rejects input from view-only devices.
    if (typeof message.d !== 'string' || term.ended || term.killing || (conn.remote && !viewer)) return;
    term.pty.write(message.d);
    if (viewer && (viewer.kind !== 'phone' || viewer.want)) {
      viewer.lastInput = Date.now();
      if (term.owner !== viewer && viewer.kind !== 'window') updateOwner(term);
    }
    if (term.info.engine === 'codex' && message.d.includes('\r')) host.postMessage({ type: 'engine-signal', id: term.id, signal: 'input' });
    return;
  }
  if (!viewer) return;
  if (message.t === 'visible') {
    if (viewer.visible === (message.visible === true)) return;
    viewer.visible = message.visible === true;
    updateOwner(term);
    recheckHold(term);
    changedSoon();
  } else if (message.t === 'resize') {
    if (!validSize(message.cols, message.rows)) return;
    viewer.want = { cols: message.cols, rows: message.rows };
    if (term.owner === viewer) applySize(term, message.cols, message.rows);
    else if (!term.owner) updateOwner(term);
  } else if (message.t === 'ack' && Number.isFinite(message.n) && message.n > 0) ack(viewer, message.n);
}

/** The announced shell now exists, or never will: handle what its viewers sent meanwhile. */
function opened(id: string) {
  const held = announced.get(id);
  if (!held) return;
  announced.delete(id);
  for (const item of held) onPortMessage(item.conn, item.raw);
  armIdle();
}

function connect(remote: boolean, port: TerminalMessagePort) {
  const conn: Conn = { key: `${remote ? 'r' : 'w'}${++connCount}`, port, remote, shown: true };
  // Close the previous channel on replacement. Reloaded host windows reattach by saved IDs while terminals keep running.
  const previous = remote ? remoteConn : windowConn;
  if (previous) { dropViewers(previous); try { previous.port.close(); } catch { /* Already closed. */ } }
  if (remote) remoteConn = conn; else windowConn = conn;
  port.onMessage(data => onPortMessage(conn, data));
  port.onClose(() => {
    dropViewers(conn);
    if (windowConn === conn) windowConn = null;
    if (remoteConn === conn) remoteConn = null;
  });
  port.start();
}

/**
 * Wait for listed terminals and pending cleanups, returning all individual results together.
 * Reject new terminals once shutdown starts and notify the parent of the result via killed-all.
 */
function killAll(): Promise<CleanupResult> {
  if (killAllCleanup) return killAllCleanup;
  endingAll = true;
  killAllCleanup = (async () => {
    const jobs = new Map<Term | Hidden, Promise<CleanupResult>>(cleaning);
    for (const entry of hiddenPtys.values()) if (entry.cleaning) jobs.set(entry, entry.cleaning);
    for (const term of [...terminals.values()]) if (!jobs.has(term)) jobs.set(term, kill(term));
    for (const entry of [...hiddenPtys.values()]) jobs.set(entry, killHidden(entry));
    const settled = await Promise.allSettled([...jobs.values()]);
    const results: CleanupResult[] = [];
    const extra: string[] = [];
    for (const item of settled) {
      if (item.status === 'fulfilled') results.push(item.value);
      else extra.push(`정리 결과를 받지 못했어 · ${item.reason instanceof Error ? item.reason.message : String(item.reason)}`);
    }
    const merged = mergeCleanupResults(results, extra);
    try { host.postMessage({ type: 'killed-all', result: merged }); } catch { /* Parent IPC already disconnected. */ }
    return merged;
  })();
  return killAllCleanup;
}

function onHostMessage(data: unknown, ports?: TerminalMessagePort[]) {
  const command = data as TerminalHostCommand;
  if ((command?.type === 'port' || command?.type === 'remote-port') && ports?.[0]) connect(command.type === 'remote-port', ports[0]);
  else if (command?.type === 'create') { create(command); opened(command.id); }
  else if (command?.type === 'opening') {
    clearTimeout(idleTimer);
    idleTimer = undefined;
    if (!terminals.has(command.id) && !announced.has(command.id)) announced.set(command.id, []);
  } else if (command?.type === 'open-failed') opened(command.id);
  else if (command?.type === 'kill') {
    const term = terminals.get(command.id);
    // Engine CLIs are left out: a pane that still holds one resumes it.
    if (term?.info.kind === 'shell') closedShells.add(command.id);
    if (term) void kill(term, command.reason === 'rested' ? 'rested' : 'closed').then(result => host.postMessage({ type: 'kill-result', id: command.id, result }));
  } else if (command?.type === 'kill-all') void killAll();
  else if (command?.type === 'status') void status(command.deep === true).then(items => host.postMessage({ type: 'status', requestId: command.requestId, terminals: items }));
  else if (command?.type === 'list') host.postMessage({ type: 'list', requestId: command.requestId, terminals: list() });
  else if (command?.type === 'hidden-create') createHidden(command);
  else if (command?.type === 'hidden-write') {
    const entry = hiddenPtys.get(command.id);
    if (entry && !entry.ended && !entry.killing && typeof command.d === 'string') { try { entry.pty.write(command.d); } catch { /* Shutting down. */ } }
  } else if (command?.type === 'hidden-kill') {
    const entry = hiddenPtys.get(command.id);
    if (entry) void killHidden(entry);
  }
}

/** The terminal helper runtime manages PTYs, models and viewer streams. Communication, PTY loading and idle shutdown are injected. */
export function startTerminalRuntime(options: TerminalRuntimeStartOptions): TerminalRuntimeHandle {
  if (runtimeStarted) throw new Error('터미널 프로세스는 한 번만 시작할 수 있습니다.');
  runtimeStarted = true;
  host = options.parentPort;
  pty = options.loadPty();
  modelWorkerPath = options.modelWorkerPath;
  onIdleExit = options.onIdleExit ?? (() => process.exit(0));
  host.onMessage(onHostMessage);
  options.parentPort.onClose?.(() => { void killAll().finally(() => onIdleExit()); });
  process.on('uncaughtException', error => {
    log(`처리하지 못한 오류 · ${error.stack ?? error.message}`);
    options.onFatal?.(error instanceof Error ? error : new Error(String(error)));
  });
  host.postMessage({ type: 'ready' });
  armIdle();
  return { killAll, connectRemotePort: port => connect(true, port) };
}
