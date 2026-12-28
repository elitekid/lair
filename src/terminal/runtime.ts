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
  at: number;
  held: { seq: number; d: string }[];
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
  flow: Float64Array;
  audience: Viewer[];
  /** Last colors sent to the worker. Resend only on change. */
  paletteSent: string;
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
    stream(term, PARSED, undefined, message.n);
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
    for (const term of terminals.values()) {
      term.flow[0] = 0;
      if (term.flow[1]) { term.flow[1] = 0; setPause(term); }
      openModel(term);
    }
    const waiting = [...snapshots.entries()];
    snapshots.clear();
    for (const [, item] of waiting) if (current(item.term) && item.term.viewers.get(item.viewer.key) === item.viewer) sync(item.viewer, item.term);
  });
  return next;
}


// ---------------------------------------------------------------------------
// Snapshots and streams
// ---------------------------------------------------------------------------

// The buffer stays attached to one PTY. Only attachment changes move viewer rows.
// See terminal.pruv for the header and row layout.
const ROW = 16;
const FLUSH = 0, ACK = 1, STALL = 2, SCREEN = 3, OWNER = 4, RESIZE = 5, RECHECK = 6;
const OWNER_CHECK = 7, CHECK_OWNER = 8, RESYNC = 9, PARSED = 10, URLS = 11;
let inputPlan: Float64Array;
const noUrls = new Float64Array(0);
let urlSlots: Float64Array | undefined;

function post(viewer: Viewer, message: TerminalPortOutbound) {
  try { viewer.conn.port.postMessage(viewer.v ? { ...message, v: viewer.v } : message); } catch { /* Channel closing. */ }
}

function current(term: Term) { return terminals.get(term.id) === term; }

function setPause(term: Term) {
  const want = (term.flow[1] !== 0 || term.holding) && !term.ended;
  if (want === term.ptyPaused) return;
  term.ptyPaused = want;
  try { if (want) term.pty.pause(); else term.pty.resume(); } catch { /* Shutting down. */ }
}

function releaseHold(term: Term) {
  term.flow[2] = 0;
  term.holding = false;
  clearTimeout(term.holdTimer);
  term.holdTimer = undefined;
  setPause(term);
}

function armHold(term: Term, ms: number) {
  clearTimeout(term.holdTimer);
  term.holdTimer = setTimeout(() => {
    term.holdTimer = undefined;
    if (term.holding && current(term)) stream(term, STALL, undefined, Date.now() - term.holdAckAt);
  }, ms);
}

function sync(viewer: Viewer, term: Term) {
  term.flow.fill(0, viewer.at + 9, viewer.at + ROW);
  term.flow[viewer.at + 10] = 1;
  viewer.held = [];
  const req = ++snapshotCount;
  snapshots.set(req, { term, viewer });
  toModel({ t: 'snapshot', id: term.id, req });
}

function interrupt(term: Term, viewer: Viewer, action: number) {
  if (action === 3) viewer.held = [];
  if (action === 4) setTimeout(() => {
    if (current(term) && term.viewers.get(viewer.key) === viewer) stream(term, RESYNC, viewer);
  }, inputPlan[26]);
}

function startHold(term: Term, ms: number) {
  term.holding = true;
  term.holdAckAt = Date.now();
  setPause(term);
  armHold(term, ms);
}

function dispatchOutput(term: Term, pauseChanged: boolean) {
  clearTimeout(term.timer);
  term.timer = undefined;
  if (!term.size) return;
  const d = term.chunks.length === 1 ? term.chunks[0] : term.chunks.join('');
  term.chunks = [];
  term.size = 0;
  const seq = ++term.seq;
  toModel({ t: 'data', id: term.id, seq, d });
  if (pauseChanged) setPause(term);
  const flow = term.flow;
  for (const viewer of term.viewers.values()) {
    const action = flow[viewer.at + 14];
    if (action === 1 || action === 4) post(viewer, { t: 'out', id: term.id, seq, d });
    if (action === 2) viewer.held.push({ seq, d });
    if (action >= 3) interrupt(term, viewer, action);
    if (flow[13] === viewer.at && flow[14] > 0) startHold(term, flow[14]);
  }
}

function applySize(term: Term, cols: number, rows: number) {
  term.cols = cols;
  term.rows = rows;
  try { term.pty.resize(cols, rows); } catch { /* Shutting down. */ }
  toModel({ t: 'resize', id: term.id, cols, rows });
  for (const viewer of term.viewers.values()) {
    if (term.flow[viewer.at + 15]) post(viewer, { t: 'size', id: term.id, cols, rows });
  }
  changedSoon();
}

function emitUrls(term: Term, text: string, out: Float64Array, count: number) {
  const clean = out[1] === text.length ? text : String.fromCharCode(...out.subarray(4096, 4096 + out[1]));
  term.detectTail = clean.slice(out[0]);
  for (let i = 2; i < count; i += 3) {
    const hostAt = out[i + 2];
    const url = hostAt < 0 ? clean.slice(out[i], out[i + 1])
      : clean.slice(out[i], hostAt) + '127.0.0.1' + clean.slice(hostAt + 7, out[i + 1]);
    if (term.detected.includes(url)) continue;
    term.detected.unshift(url);
    if (term.detected.length > inputPlan[30]) term.detected.pop();
    host.postMessage({ type: 'detected', id: term.id, cwd: term.info.cwd, url });
  }
}

// One native call per event, including a pending flush on owner resize.
// Pass only UTF-16 lengths on the ordinary output path.
function stream(term: Term, event: number, viewer?: Viewer, x = 0, y = 0, text = '') {
  const flow = term.flow;
  const paused = flow[1];
  flow[3] = term.size;
  flow[4] = Number(!!term.ended);
  flow[5] = Number(!!term.killing);
  flow[6] = term.cols;
  flow[7] = term.rows;
  flow[8] = term.owner?.at ?? -1;
  const urls = text ? (urlSlots ??= new Float64Array(4096 + 17384)) : noUrls;
  const count = processes().terminalEvent(flow, event, viewer?.at ?? -1, x, y, text, urls);
  if (count) {
    try { emitUrls(term, text, urls, count); } catch { /* Optional preview notification. */ }
  }
  if (event === URLS) return;
  if (event === PARSED) { if (paused !== flow[1]) setPause(term); return; }
  if (event === SCREEN) return;
  if (event === STALL) {
    if (flow[14] > 0) { armHold(term, flow[14]); return; }
    for (const item of term.viewers.values()) interrupt(term, item, flow[item.at + 14]);
    log(`호스트 창이 ${inputPlan[27] / 1000}초 동안 받았다는 알림이 없어 셸 멈춤을 풀고 그 창을 사본으로 다시 맞춰 · ${term.id}`);
  }
  if (event === ACK && flow[13]) term.holdAckAt = Date.now();
  if (event === CHECK_OWNER && flow[14] < 0) releaseHold(term);
  if (flow[11] !== -2) {
    term.owner = term.audience[flow[11] / ROW - 1] ?? null;
    pushPalette(term);
  }
  if (flow[9]) dispatchOutput(term, paused !== flow[1]);
  const at = flow[10];
  if (at >= ROW) applySize(term, flow[at + 3], flow[at + 4]);
  if (event !== CHECK_OWNER && flow[14] < 0) releaseHold(term);
  if (flow[12] === 1 && viewer) sync(viewer, term);
}

function screenReady(message: Extract<ModelOutbound, { t: 'snapshot' }>) {
  const waiting = snapshots.get(message.req);
  if (!waiting) return;
  snapshots.delete(message.req);
  const { term, viewer } = waiting;
  if (!current(term) || term.viewers.get(viewer.key) !== viewer) return;
  const held = viewer.held;
  let newer = 0;
  for (const batch of held) if (batch.seq > message.seq) newer += batch.d.length;
  stream(term, SCREEN, viewer, message.d.length, newer);
  const flow = term.flow;
  if (flow[12] === 1) { sync(viewer, term); return; }
  post(viewer, { t: 'screen', id: term.id, seq: message.seq, cols: message.cols, rows: message.rows, d: message.d, title: term.title, label: term.info.label,
    ...(term.ended ? { ended: { ...term.ended } } : {}) });
  viewer.held = [];
  if (flow[12] === 3) {
    for (const batch of held) {
      if (batch.seq > message.seq) post(viewer, { t: 'out', id: term.id, seq: batch.seq, d: batch.d });
    }
  }
  interrupt(term, viewer, flow[viewer.at + 14]);
  if (flow[14] > 0) startHold(term, flow[14]);
  if (flow[14] < 0) releaseHold(term);
}

// ---------------------------------------------------------------------------
// Creation and shutdown
// ---------------------------------------------------------------------------

/** Each shutdown step uses only the time left in a shared four-second budget. Measure all deadlines on a monotonic clock. */
let cleanupPlan: readonly number[];
const LIFE = 9, CHUNK = 10, TOTAL = 11, LOOKUP = 12, HUP_WAIT = 13, VERIFY = 14;
const FIRST_POLL = 15, POLL = 16, HUP = 17, ESCALATE = 18, PROBE = 20, REPORT = 25, CONFIRM = 29;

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
  const action = cleanupPlan[PROBE + (typeof result === 'string' ? 4 : result)];
  if (action === 0 || action === 1) {
    if (item.reason !== undefined) delete item.reason;
    if (action === 1) item.status = 'gone';
    return action === 1;
  }
  const code = action === 4 ? result : action === 2 ? 'EPERM' : '기타 오류';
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
  if (count <= cleanupPlan[34]) signalRows = rows;
  return gone;
}

function waitUntilGone(signal: ReturnType<typeof cleanupSignals>, untilMs: number): true | Promise<boolean> {
  const POLL_MS = cleanupPlan[POLL];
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
    schedule(cleanupPlan[FIRST_POLL]);
  });
}

/** Look up remaining process start markers in parallel under a shared deadline. Leave timed-out markers unavailable. */
function toResult(targets: CleanupTarget[], descendantState: CleanupResult['descendants'], queryError: string | undefined, at: string, started: number, deadline: number): CleanupResult | Promise<CleanupResult> {
  let pending: Promise<void>[] | undefined;
  const reasons: string[] = [];
  if (descendantState === 'incomplete') reasons.push(`하위 프로세스 조회 불완전${queryError ? `(${queryError})` : ''}`);
  let remaining = false;
  for (const item of targets) {
    const action = cleanupPlan[REPORT + 2 * Number(item.status === 'gone') + Number(item.kind === 'group')];
    if (!action) continue;
    remaining = true;
    // waitUntilGone probes with signal 0 at least once even at the deadline.
    item.reason ??= '아직 남아 있음';
    reasons.push(`${item.kind === 'group' ? '그룹' : '프로세스'} ${item.id} ${item.reason}`);
    if (action === 1) {
      pending ??= [];
      pending.push(recordStartId(item, deadline));
    }
  }
  const result = {
    confirmed: !!cleanupPlan[CONFIRM + 2 * Number(descendantState === 'incomplete') + Number(remaining)],
    descendants: descendantState, targets, reasons, at, elapsedMs: 0,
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
  term.audience.length = 0;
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
  const deadline = started + cleanupPlan[TOTAL];
  if (cleanupPlan[33]) {
    spawn(systemTaskkillPath(), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => undefined);
    try { term.pty.kill(); } catch { /* Already exited. */ }
    const tracked: CleanupTarget[] = [{ kind: 'process', role: 'pty', id: pid, status: 'unconfirmed' }];
    await waitUntilGone(cleanupSignals(tracked), Math.min(deadline, now() + cleanupPlan[HUP_WAIT] + cleanupPlan[VERIFY]));
    const result = await toResult(tracked, 'not-queried', undefined, at, started, deadline);
    // Record the missing descendant check as a reason only. Preserve Windows success semantics when PTY exit is confirmed.
    result.reasons.unshift('이 운영체제에서는 하위 프로세스를 조회하지 않음');
    return result;
  }
  const tracked: CleanupTarget[] = [
    { kind: 'process', role: 'pty', id: pid, status: 'unconfirmed' },
    { kind: 'group', role: 'group', id: pid, status: 'unconfirmed' },
  ];
  // Find descendants before signaling because shell exit can reparent them and hide them from lookup.
  const timeout = Math.floor(Math.min(cleanupPlan[LOOKUP], deadline - now()));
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
  signal(cleanupPlan[HUP] as CleanupSignal);
  try { term.pty.kill('SIGHUP'); } catch { /* Already exited. */ }
  const hup = waitUntilGone(signal, Math.min(deadline, now() + cleanupPlan[HUP_WAIT]));
  const escalation = cleanupPlan[ESCALATE + Number(hup === true || await hup)] as CleanupSignal;
  if (escalation) {
    signal(escalation);
    const verify = waitUntilGone(signal, Math.min(deadline, now() + cleanupPlan[VERIFY]));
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
  let action = cleanupPlan[Number(!!term.ended)];
  if (action === 3) action = cleanupPlan[2 + Number(groupGone(term.pty.pid))];
  if (action === 1) {
    remove(term);
    return goneResult(term.pty.pid);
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
    seq: 0, parsed: 0, chunks: [], size: 0, timer: undefined, flow: new Float64Array(ROW), audience: [], paletteSent: '', holding: false, holdAckAt: 0, holdTimer: undefined,
    ptyPaused: false, ended: null, killing: null, endedTimer: undefined, run: command.run,
    viewers: new Map(), owner: null, detectTail: '', detected: [],
  };
  terminals.set(command.id, term);
  // Open the screen model. The worker returns query replies, titles and Codex status signals.
  openModel(term);
  clearTimeout(idleTimer);
  idleTimer = undefined;
  handle.onData(data => {
    // Preserve the case-sensitive fast path before the case-insensitive scan.
    const scan = data.includes('http') || term.detectTail.includes('http');
    const text = scan ? term.detectTail + data.slice(-inputPlan[29]) : '';
    if (!scan) term.detectTail = '';
    term.chunks.push(data);
    term.size += data.length;
    if (term.size >= inputPlan[24]) stream(term, FLUSH, undefined, 0, 0, text);
    else {
      if (text) stream(term, URLS, undefined, 0, 0, text);
      term.timer ??= setTimeout(() => stream(term, FLUSH), inputPlan[25]);
    }
  });
  handle.onExit(({ exitCode, signal: code }) => {
    stream(term, FLUSH);
    clearTimeout(term.holdTimer);
    term.holdTimer = undefined;
    term.holding = false;
    term.flow[2] = 0;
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

let hiddenCuts: Float64Array;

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
  if (!hiddenPtys.size) return;
  const times = Float64Array.from(hiddenPtys.values(), entry => entry.expiresAt);
  const next = processes().hiddenExpirations(times, at);
  let i = 0;
  for (const entry of hiddenPtys.values()) {
    const action = times[i++];
    if (action < 0) continue;
    if (action !== 0) break;
    entry.expiresAt = Infinity;
    void killHidden(entry);
  }
  if (next) armHiddenLife(next);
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
  const plan = cleanupPlan;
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
    if (cleanupPlan[4 + 2 * Number(status === 'gone') + Number(entry.ended)] === 1) finishHidden(entry);
  }
}

/** Reuse the original JS string for a single chunk. */
function sendHiddenData(id: string, data: string) {
  if (!data.length) return;
  if (data.length <= cleanupPlan[CHUNK]) {
    host.postMessage({ type: 'hidden-data', id, d: data });
    return;
  }
  let at = 0;
  for (const end of hiddenCuts) {
    host.postMessage({ type: 'hidden-data', id, d: data.slice(at, end) });
    if (end === data.length) return;
    at = end;
  }
}

function createHidden(command: Extract<TerminalHostCommand, { type: 'hidden-create' }>) {
  if (endingAll) { hiddenFailed(command.id, '터미널을 모두 종료하는 중이어서 새로 만들 수 없습니다.'); return; }
  if (hiddenPtys.has(command.id) || terminals.has(command.id)) { hiddenFailed(command.id, '같은 번호의 숨김 터미널이 이미 있습니다.'); return; }
  let handle: IPty;
  try {
    // Preserve the supplied environment without applying terminal defaults. Use the supplied TERM for the name.
    handle = pty.spawn(command.file, command.args, { name: command.env.TERM || 'xterm-256color', cols: command.cols, rows: command.rows, cwd: command.cwd, env: command.env });
  } catch (error) {
    hiddenFailed(command.id, error instanceof Error ? error.message : String(error));
    return;
  }
  const entry: Hidden = { id: command.id, pty: handle, remaining: cleanupPlan[8], ended: false, killing: false, cleaning: undefined, expiresAt: now() + cleanupPlan[LIFE] };
  hiddenPtys.set(command.id, entry);
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
  if (!hiddenLife) armHiddenLife(cleanupPlan[LIFE]);
  let overflow = false;
  let output: { dispose(): void } | undefined;
  try {
    output = handle.onData(data => {
      if (entry.killing || overflow) return;
      const units = data.length;
      const left = units <= cleanupPlan[CHUNK] ? entry.remaining - units
        : processes().hiddenOutput(units <= entry.remaining ? data : '', units, entry.remaining, hiddenCuts);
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

function selected(live: boolean): Term[] {
  const offset = live ? 35 : 31;
  const result: Term[] = [];
  for (const term of terminals.values()) {
    if (inputPlan[offset + Number(!!term.ended) + 2 * Number(!!term.killing)]) result.push(term);
  }
  return result;
}

const WIN_SCRIPT = "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; "
  + "Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name | ForEach-Object { "
  + "$made = if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }; \"$($_.ProcessId) $($_.ParentProcessId) $made $($_.Name)\" }";

/** Get program name byte ranges for all terminals from one table read. */
async function status(deep: boolean): Promise<TerminalStatus[]> {
  const initial = selected(true);
  if (!initial.length) return [];
  const windows = process.platform === 'win32';
  if (windows && !deep) return initial.map(term => ({ id: term.id, program: '', busy: null }));
  const output = await new Promise<Buffer>(resolve => {
    const file = windows ? systemPowerShellPath() : '/bin/ps';
    const args = windows
      ? ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WIN_SCRIPT, 'utf16le').toString('base64')]
      : ['-A', '-o', 'pid=,ppid=,comm='];
    execFile(file, args, { encoding: 'buffer', windowsHide: true, timeout: windows ? 4000 : 0, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => resolve(error ? Buffer.alloc(0) : stdout));
  });
  const terms = selected(true);
  const spans = processes().terminalStatus(output, Float64Array.from(terms, term => term.pty.pid), windows);
  return terms.map(({ id }, i) => {
    const start = spans[2 * i];
    if (start < 0) return { id, program: '', busy: start === -1 ? false : null };
    return { id, program: output.toString('utf8', start, spans[2 * i + 1]), busy: true };
  });
}

function list(): TerminalInfo[] {
  return selected(false).map(term => ({
    ...term.info, state: term.ended ? 'ended' as const : 'running' as const, ...(term.ended ? { exitCode: term.ended.code } : {}),
    cols: term.cols, rows: term.rows, title: term.title, visible: term.audience.some(viewer => term.flow[viewer.at + 1]),
  }));
}

// ---------------------------------------------------------------------------
// Viewer channels
// ---------------------------------------------------------------------------

function detach(term: Term, viewer: Viewer) {
  if (term.viewers.get(viewer.key) !== viewer) return;
  term.viewers.delete(viewer.key);
  const at = viewer.at;
  term.audience.splice(at / ROW - 1, 1);
  const flow = new Float64Array(term.flow.length - ROW);
  flow.set(term.flow.subarray(0, at));
  flow.set(term.flow.subarray(at + ROW), at);
  term.flow = flow;
  for (const item of term.audience) if (item.at > at) item.at -= ROW;
  stream(term, term.owner === viewer ? OWNER_CHECK : RECHECK);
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
    const at = term.flow.length;
    viewer = { key, conn, ...(v ? { v } : {}), kind: conn.remote ? (message.kind === 'phone' ? 'phone' : 'desktop') : 'window', at, held: [] };
    const flow = new Float64Array(at + ROW);
    flow.set(term.flow);
    flow[at] = viewer.kind === 'window' ? 0 : viewer.kind === 'desktop' ? 1 : 2;
    flow[at + 2] = Number(conn.shown);
    flow[at + 6] = Date.now();
    term.flow = flow;
    term.viewers.set(key, viewer);
    term.audience.push(viewer);
  }
  term.flow[viewer.at + 1] = Number(message.visible === true);
  sync(viewer, term);
  stream(term, OWNER);
  changedSoon();
}

function onPortMessage(conn: Conn, raw: unknown) {
  const message = raw as TerminalPortInbound;
  if (!message || typeof message !== 'object') return;
  const v = conn.remote ? (typeof message.v === 'string' && message.v.length > 0 && message.v.length <= inputPlan[28] ? message.v : undefined) : undefined;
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
      const viewer = term.viewers.get(paletteKey(conn));
      if (viewer) term.flow[viewer.at + 2] = Number(shown);
      if (changed && viewer) stream(term, CHECK_OWNER);
      else if (term.holding) stream(term, RECHECK);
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
    if (typeof message.d !== 'string') return;
    const kind = !viewer ? 0 : viewer.kind === 'window' ? 1 : viewer.kind === 'phone' && !term.flow[viewer.at + 3] ? 3
      : term.owner === viewer ? 5 : 2;
    const action = inputPlan[kind + 6 * Number(conn.remote) + 12 * Number(!!(term.ended || term.killing))];
    if (!action) return;
    term.pty.write(message.d);
    if (action >= 2 && viewer) term.flow[viewer.at + 5] = Date.now();
    if (action === 3) stream(term, OWNER);
    if (term.info.engine === 'codex' && message.d.includes('\r')) host.postMessage({ type: 'engine-signal', id: term.id, signal: 'input' });
    return;
  }
  if (!viewer) return;
  if (message.t === 'visible') {
    const visible = Number(message.visible === true);
    if (term.flow[viewer.at + 1] === visible) return;
    term.flow[viewer.at + 1] = visible;
    stream(term, OWNER_CHECK);
    changedSoon();
  } else if (message.t === 'resize') {
    if (typeof message.cols === 'number' && typeof message.rows === 'number') stream(term, RESIZE, viewer, message.cols, message.rows);
  } else if (message.t === 'ack' && typeof message.n === 'number') stream(term, ACK, viewer, message.n);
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
  inputPlan = processes().terminalInputPlan();
  cleanupPlan = processes().hiddenCleanupPlan(process.platform === 'win32');
  hiddenCuts = new Float64Array(cleanupPlan[35]);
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
