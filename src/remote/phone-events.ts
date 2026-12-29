/**
 * Phone event stream at /lair/events.
 * - Start a new epoch on gateway startup and whenever event production resumes. All devices share sequence numbers.
 * - Retain up to 10 minutes, 5,000 events or 8 MiB. A one-shot timer stops production and clears history after 10 minutes without phones.
 * - Batch changes for 250 ms per read. Send only changed rows and diff watched sessions against per-connection baselines.
 * - Sequence connection-specific session.patch events without retaining them. Send a fresh patch on reconnect.
 * - Attach a phone viewer to the terminal helper per connection and terminal. Terminal streams have no sequence numbers.
 */
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import type { AttentionItem, Draft, EngineInfo } from '../shared/contracts';
import type { WireText } from '../shared/i18n/wire';
import { PANES_MAX } from '../shared/session-run';
import type { TerminalPortInbound, TerminalPortOutbound } from '../shared/terminal-protocol';
import { TERMINAL_ID } from '../shared/terminal-protocol';
import type { DeviceRecord } from './registry';
import { sameHash } from './registry';
import type { RegistryAuthContext, RemoteMeta, RemoteOpen, RemoteRow, RemoteRows } from './shared';
import { NO_MORE, type PhoneMore } from './phone-chat-more';
import { CONVERSATION_TAG_MAX } from '../shared/conversation-color';
import { attentionDiffers, attentionOf, attentionProblemsOf, draftOf, enginesOf, phoneAttention, projectsOf, rowOf, settingsMetaOf, turnContextOf, turnOf, viewOf, withoutNullAccounts, type ProjectNames, type Rev } from './phone-shapes';

type Json = Record<string, unknown>;

const MEMORY_MS = 10 * 60_000;
const MEMORY_COUNT = 5000;
const MEMORY_BYTES = 8 * 1024 * 1024;
const LAG_BYTES = 256 * 1024;
/** Initial snapshot chunk size. Send any oversized turn on its own. */
const SPLIT_BYTES = 128 * 1024;
const PATCH_MS = 250;
const TERMINAL_BATCH_MS = 50;
const TERMINAL_BATCH_BYTES = 16 * 1024;
const TERMINAL_INPUT_MAX = 1024 * 1024;
/** Keep unique IDs in phone order up to the limit. Any invalid ID, even beyond the limit, invalidates the entire message. */
function dedupeWatchIds(list: unknown[]): string[] | null {
  const seen = new Set<string>();
  for (const id of list) {
    if (typeof id !== 'string' || !id) return null;
    if (seen.size < PANES_MAX) seen.add(id);
  }
  return [...seen];
}

/** Turn read limit for recent patches, covering the phone window (up to 30 at open) and turns added while watching. */
const WINDOW_READ = 200;
/** Send null when one of these optional header fields disappears. */
const VIEW_OPTIONAL = ['folderId', 'projectId', 'projectName', 'engine', 'account', 'lockedReason', 'lockedReasonI18n', 'workingSince', 'previewI18n', 'customTitle', 'seenAt', 'lockReason', 'handoffPlan', 'terminal', 'usage', 'folderStatus', 'restores', 'branch', 'sourcesOff', 'web', 'memoryOff', 'recordScope', 'workCard', 'delegationProgress', 'excludedScenes', 'lastCanceled', 'sendCancelTarget', 'budget', 'settingsProposals', 'settingsTopics'];
/** Fields excluded from patch headers. */
const VIEW_BODY = new Set(['turns', 'olderTurnIds', 'draft', 'queue', 'rev']);

export interface EventHost {
  log(line: string): void;
  /** Read directly from the runtime. */
  read<T>(request: Json, ctx?: RegistryAuthContext): Promise<T>;
  /** Capture the current registry generation before awaiting. */
  registryEpoch(): number;
  /** Check reset, epoch, registration, key, revocation and permissions against the current registry. */
  assertRegistryContext(ctx: RegistryAuthContext): DeviceRecord;
  /** Send to the terminal helper. Return false if disconnected. */
  terminalPost(message: TerminalPortInbound): boolean;
  /** Current device record. Recheck revocation and permissions on each request. */
  deviceNow(deviceId: string): DeviceRecord | null;
  /** Terminal list in wire format. Recheck registry context after awaiting. */
  terminalList(ctx: RegistryAuthContext): Promise<Json[]>;
  /** Restore result from the last 24 hours. */
  lastRestore(): Promise<{ ok: boolean; message: string; messageI18n?: WireText; at: string } | null>;
  /** Track devices notified of the restore result. Return true on first notification. */
  firstRestoreNotice(deviceId: string, at: string): boolean;
  /** Event connection closed. Retry notifications. */
  connectionClosed(deviceId: string, recent: Json[]): void;
  /** Record session participation once per attachment when phone input reaches the terminal. */
  terminalInput(device: DeviceRecord, ctx: RegistryAuthContext, terminalId: string): void;
  /** Block terminal input while the host prepares to restart or restore. */
  transitioning(): boolean;
}

interface WatchBase {
  rowJson: string;
  header: Json;
  draftJson: string;
  queueJson: string;
  olderJson: string;
  turns: Map<string, { json: string; turn: Json }>;
  order: string[];
}

/** One watched session per slot. base is null before loading or after deletion. ticket identifies the read that created this slot. */
interface WatchSlot { base: WatchBase | null; ticket: number }

interface TermView { terminalId: string; v: string; inSeq: number; batch: string; timer: NodeJS.Timeout | null; ended: boolean; noted?: true }

export interface EventConn {
  id: string;
  socket: WebSocket;
  device: DeviceRecord;
  authCtx: RegistryAuthContext;
  resumed: boolean;
  /** WebSocket Lair-Contract version (default 1) for delegation and settings payloads. */
  contract: number;
  /** Structured approvals require v2 or later and approvals-v2 advertised at connection time. */
  structured: boolean;
  /** record-scope negotiated at connection time limits delegations and compactions to the visible range. */
  recordScope: boolean;
  /** Pass elicitation-answer and browser-approvals negotiated at connection time to watched turns and attention projections, as in ctx.more. */
  more: PhoneMore;
  /** Up to PANES_MAX watched sessions in phone order, preserved by Map insertion order. */
  watches: Map<string, WatchSlot>;
  /** Increment this connection-wide generation for each new slot and use it as the slot ticket. */
  watchTicket: number;
  /** Socket bytes awaiting transmission count toward backlog, including submitted snapshot chunks and replay events. */
  pending: number;
  /** Send queue in order of completion, including snapshot batches, resume bursts and subsequent regular events. */
  queue: Queued[];
  /** Queued regular event bytes count toward backlog. */
  queuedBytes: number;
  draining: boolean;
  lastPing: number;
  terminals: Map<string, TermView>;
  filesScope: Json | null;
}

/**
 * text holds the structured v2 payload. Include text1 only when a fallback differs, for example
 * null accounts in settings for v1 or app action approvals in attention events for unstructured connections.
 */
/**
 * Only attention events have textB and textB1 for browser-approvals peers, exposing browser return items and takeover text.
 * Use textB for structured connections and textB1 for unstructured ones. Omit identical variants.
 */
interface Stored { seq: number; text: Buffer; text1?: Buffer; textB?: Buffer; textB1?: Buffer; at: number; bytes: number; type: string; body: Json }

/** Select text1 by structured approval support for attention events and by version otherwise. */
function wantsText1(conn: EventConn, type: string): boolean {
  return type === 'attention.changed' ? !conn.structured : conn.contract < 2;
}

/** Prefer browser-specific attention text when available for peers advertising browser-approvals. */
function textFor(conn: EventConn, type: string, item: Stored): Buffer {
  if (type === 'attention.changed' && conn.more.browser) {
    const browserText = conn.structured ? item.textB : item.textB1 ?? item.textB;
    if (browserText !== undefined) return browserText;
  }
  return wantsText1(conn, type) && item.text1 !== undefined ? item.text1 : item.text;
}

/** Build v1 settings text only when null default accounts for new chats make it differ from the original. */
function settingsText1(body: Json): Buffer | undefined {
  const defaults = body.newChatDefault as { accounts?: Record<string, unknown> } | undefined;
  if (!defaults?.accounts || !Object.values(defaults.accounts).includes(null)) return undefined;
  return Buffer.from(JSON.stringify({ ...body, newChatDefault: { ...defaults, accounts: withoutNullAccounts(defaults.accounts) } }));
}

/** viewOf shares one immutable delegation array per version. Cache serialization by array across connections and change signals. */
const delegationJson = new WeakMap<object, string>();
function headerJson(key: string, value: unknown): string {
  if (key !== 'delegations' || !Array.isArray(value)) return JSON.stringify(value);
  let json = delegationJson.get(value);
  if (json === undefined) { json = JSON.stringify(value); delegationJson.set(value, json); }
  return json;
}

/**
 * Each queue entry holds text (regular event or bulk replay) or an initial snapshot batch.
 * Reserve sequence numbers up front and serialize chunks one at a time on send to avoid accumulating text for slow phones.
 */
type Queued = { text: string | Buffer; bytes: number; bulk: boolean } | { parts: Json[]; seqs: number[]; type: string; next: number };

type QuietRunnerState = 'waiting' | 'fired' | 'cancelled';
interface QuietRunner {
  v: string;
  terminalId: string;
  line: string;
  quiet: NodeJS.Timeout | null;
  max: NodeJS.Timeout | null;
  state: QuietRunnerState;
  auth: RegistryAuthContext;
  fire?: () => void;
  cancel?: () => void;
}

const newEpoch = () => `e-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;

export class PhoneEvents {
  private epoch = newEpoch();
  private seq = 0;
  private buffer: Stored[] = [];
  private bufferBytes = 0;
  /** Stop producing events after 10 minutes without a connected phone. */
  private active = false;
  private stopTimer: NodeJS.Timeout | null = null;
  readonly conns = new Set<EventConn>();
  private readonly byView = new Map<string, { conn: EventConn; view: TermView }>();
  private revs = new Map<string, number>();
  /** Count baseline changes outside batches (draft, open, watch). Discard and retry reads if the count changes mid-batch. */
  private readonly baseGen = new Map<string, number>();
  private rowCache = new Map<string, string>();
  /** Registered project IDs to names, refreshed on each full list read. Null until first read. */
  private projectNameMap: Map<string, string> | null = null;
  /** Track sessions sent with project membership so we can send null IDs and names when membership ends. */
  private projectSeen = new Set<string>();
  private listCache: { folders: string; projects: string; folderStatus: string; tags: string } | null = null;
  private attentionJson = '';
  private enginesJson = '';
  private settingsCache: Json = {};
  /** Oldest turn in each device's open session window, used to select turns for patches. */
  private windows = new Map<string, string>();
  private dirty = new Set<string>();
  private settingsDirty = false;
  private fullDirty = false;
  private metaDirty = false;
  private terminalsDirty = false;
  private flushTimer: NodeJS.Timeout | null = null;
  private flushing = false;
  private flushGeneration = 0;
  /** Prime history silently on activation. Connecting phones get fresh data during resync. */
  private priming = false;
  private dictationTimer: NodeJS.Timeout | null = null;
  private dictationPending: Json | null = null;
  /** Pending project.runScript commands for new shells, keyed by viewer ID. */
  private readonly runners = new Map<string, QuietRunner>();
  /** Retry failed runner detaches during reset collection. */
  private readonly runnerDetachPending = new Map<string, { terminalId: string; v: string }>();

  constructor(private readonly host: EventHost) {}

  private runnerDetachKey(terminalId: string, v: string): string { return `${terminalId}:${v}`; }

  private detachRunner(terminalId: string, v: string): void {
    const key = this.runnerDetachKey(terminalId, v);
    try {
      if (this.host.terminalPost({ t: 'detach', id: terminalId, v })) this.runnerDetachPending.delete(key);
      else this.runnerDetachPending.set(key, { terminalId, v });
    } catch { this.runnerDetachPending.set(key, { terminalId, v }); }
  }

  // -------------------------------------------------------------------------
  // Sending
  // -------------------------------------------------------------------------

  /**
   * Count actual bytes sent to this connection to account for multibyte characters.
   * Keep slow phones from blocking the PC. Measure existing backlog before enqueueing, including pending socket bytes and queued regular events.
   * Disconnect only this connection if backlog exceeds 256 KB. The new event's own size cannot trigger disconnection.
   * Submit snapshot chunks and bulk replay entries one at a time after the previous send completes. Count them only after submission.
   * New baselines replace stale chunks and each connection replays at most one history buffer. Queue regular events behind pending work to preserve order.
   */
  private sendText(conn: EventConn, text: string | Buffer, bulk = false): void {
    if (conn.socket.readyState !== WebSocket.OPEN) return;
    const bytes = Buffer.byteLength(text);
    if (!bulk && conn.pending + conn.queuedBytes > LAG_BYTES) {
      this.host.log(`폰 소식 연결을 끊음 · 못 보낸 양 ${conn.pending + conn.queuedBytes}B`);
      conn.socket.terminate();
      return;
    }
    if (bulk || conn.queue.length) {
      conn.queue.push({ text, bytes, bulk });
      if (!bulk) conn.queuedBytes += bytes;
      this.drain(conn);
      return;
    }
    this.write(conn, text, bytes);
  }

  /** Count socket bytes toward backlog until sent. */
  private write(conn: EventConn, text: string | Buffer, bytes: number, done?: () => void): void {
    conn.pending += bytes;
    conn.socket.send(text, { binary: false }, () => { conn.pending = Math.max(0, conn.pending - bytes); done?.(); });
  }

  /** Drain one entry per completed send, serializing snapshot chunks on demand. Clear the queue on close. */
  private drain(conn: EventConn): void {
    if (conn.draining) return;
    if (conn.socket.readyState !== WebSocket.OPEN) { conn.queue = []; conn.queuedBytes = 0; return; }
    const head = conn.queue[0];
    if (!head) return;
    let text: string | Buffer;
    let bytes: number;
    if ('parts' in head) {
      const index = head.next++;
      if (head.next >= head.parts.length) conn.queue.shift();
      text = JSON.stringify({ type: head.type, epoch: this.epoch, seq: head.seqs[index], ...head.parts[index] });
      bytes = Buffer.byteLength(text);
    } else {
      conn.queue.shift();
      ({ text, bytes } = head);
      if (!head.bulk) conn.queuedBytes = Math.max(0, conn.queuedBytes - bytes);
    }
    conn.draining = true;
    this.write(conn, text, bytes, () => { conn.draining = false; this.drain(conn); });
  }

  /** Unsequenced events include hello, resync, pong, device updates, dictation and terminals. */
  sendRaw(conn: EventConn, body: Json): void { this.sendText(conn, JSON.stringify(body)); }

  /** Sequence and retain broadcasts to all connected phones. */
  private emit(type: string, payload: Json, lowPayload?: Json, browserPayloads?: { high: Json; low?: Json }): void {
    if (!this.active || this.priming) return;
    const seq = ++this.seq;
    const body = { type, epoch: this.epoch, seq, ...payload };
    const text = Buffer.from(JSON.stringify(body));
    // lowPayload supplies fallback attention content only when it differs from the original.
    const text1 = type === 'settings.changed' ? settingsText1(body) : lowPayload ? Buffer.from(JSON.stringify({ type, epoch: this.epoch, seq, ...lowPayload })) : undefined;
    // browserPayloads supplies distinct attention content only for browser-approvals peers.
    const textB = browserPayloads ? Buffer.from(JSON.stringify({ type, epoch: this.epoch, seq, ...browserPayloads.high })) : undefined;
    const textB1 = browserPayloads?.low ? Buffer.from(JSON.stringify({ type, epoch: this.epoch, seq, ...browserPayloads.low })) : undefined;
    const bytes = text.length + (text1?.length ?? 0) + (textB?.length ?? 0) + (textB1?.length ?? 0);
    const stored: Stored = { seq, text, ...(text1 === undefined ? {} : { text1 }), ...(textB === undefined ? {} : { textB }), ...(textB1 === undefined ? {} : { textB1 }), at: Date.now(), bytes, type, body };
    this.buffer.push(stored);
    this.bufferBytes += bytes;
    this.prune();
    for (const conn of this.conns) if (conn.resumed) this.sendText(conn, textFor(conn, type, stored));
  }

  /** Sequence single-connection events (watched session patches and restore results) without retaining them. */
  private emitTo(conn: EventConn, type: string, payload: Json): void {
    if (!conn.resumed) return;
    const seq = ++this.seq;
    this.sendText(conn, JSON.stringify({ type, epoch: this.epoch, seq, ...payload }));
  }

  /**
   * Reserve sequence numbers for this connection's snapshot batch before later events. Serialize only when ready to send.
   * Discard unsent chunks from the previous baseline because the phone uses the newer revision.
   */
  private emitParts(conn: EventConn, type: string, payloads: Json[]): void {
    if (!conn.resumed || conn.socket.readyState !== WebSocket.OPEN) return;
    // Discard stale chunks only for this session. Preserve other sessions' baseline chunks.
    const watched = payloads[0]?.sessionId;
    conn.queue = conn.queue.filter(item => !('parts' in item) || item.parts[0]?.sessionId !== watched);
    conn.queue.push({ parts: payloads, seqs: payloads.map(() => ++this.seq), type, next: 0 });
    this.drain(conn);
  }

  private prune(): void {
    const cutoff = Date.now() - MEMORY_MS;
    while (this.buffer.length && (this.buffer[0].at < cutoff || this.buffer.length > MEMORY_COUNT || this.bufferBytes > MEMORY_BYTES)) {
      this.bufferBytes -= this.buffer.shift()!.bytes;
    }
  }

  private bump(sessionId: string): Rev {
    const n = (this.revs.get(sessionId) ?? 0) + 1;
    this.revs.set(sessionId, n);
    return { epoch: this.epoch, n };
  }

  rev(sessionId: string): Rev { return { epoch: this.epoch, n: this.revs.get(sessionId) ?? 0 }; }

  /** Session open response revision, newer than any patch computed before it. */
  bumpForOpen(sessionId: string): Rev { return this.bump(sessionId); }

  /**
   * Enter the command once the new shell draws its prompt, after 150 ms of quiet output or at most 5 seconds, like the host's queueCommand.
   * Attach a temporary phone viewer to observe output and detach after typing.
   */
  typeWhenQuiet(terminalId: string, line: string, auth: RegistryAuthContext): void {
    const v = `run-${randomUUID()}`;
    const runner: QuietRunner = { v, terminalId, line, quiet: null, max: null, state: 'waiting', auth };
    const verify = () => {
      try { return this.host.assertRegistryContext(runner.auth).permission === 'full'; }
      catch { return false; }
    };
    const cancel = () => {
      if (runner.state === 'cancelled' || !this.runners.has(v)) return;
      runner.state = 'cancelled';
      try {
        if (runner.quiet) { clearTimeout(runner.quiet); runner.quiet = null; }
        if (runner.max) { clearTimeout(runner.max); runner.max = null; }
      } finally {
        this.runners.delete(v);
        this.detachRunner(terminalId, v);
      }
    };
    const fire = () => {
      if (runner.state !== 'waiting' || !this.runners.has(v)) return;
      if (!verify()) { cancel(); return; }
      runner.state = 'fired';
      try {
        if (runner.quiet) { clearTimeout(runner.quiet); runner.quiet = null; }
        if (runner.max) { clearTimeout(runner.max); runner.max = null; }
        if (!verify()) return;
        if (!this.host.transitioning() && verify()) this.host.terminalPost({ t: 'in', id: terminalId, d: `${line}\r`, v });
      } finally {
        this.runners.delete(v);
        this.detachRunner(terminalId, v);
      }
    };
    runner.cancel = cancel;
    runner.fire = fire;
    this.runners.set(v, runner);
    if (!verify()) { this.runners.delete(v); return; }
    if (!this.host.terminalPost({ t: 'attach', id: terminalId, visible: false, kind: 'phone', v })) { cancel(); return; }
    if (!verify()) { cancel(); return; }
    runner.max = setTimeout(fire, 5000);
  }

  // -------------------------------------------------------------------------
  // Connections
  // -------------------------------------------------------------------------

  open(socket: WebSocket, device: DeviceRecord, authCtx: RegistryAuthContext, contract = 1, structured = false, recordScope = false, more: PhoneMore = NO_MORE): EventConn {
    const conn: EventConn = { id: randomUUID(), socket, device, authCtx, resumed: false, contract, structured, recordScope, more, watches: new Map(), watchTicket: 0, pending: 0, queue: [], queuedBytes: 0, draining: false,
      lastPing: Date.now(), terminals: new Map(), filesScope: null };
    this.conns.add(conn);
    if (this.stopTimer) { clearTimeout(this.stopTimer); this.stopTimer = null; }
    if (!this.active) this.activate();
    return conn;
  }

  private activate(): void {
    this.active = true;
    this.epoch = newEpoch();
    this.seq = 0;
    this.buffer = [];
    this.bufferBytes = 0;
    this.revs.clear();
    this.rowCache.clear();
    this.projectSeen.clear();
    this.listCache = null;
    this.attentionJson = '';
    this.enginesJson = '';
    this.settingsCache = {};
    this.priming = true;
    this.fullDirty = true;
    this.metaDirty = true;
    this.schedule(0);
  }

  close(conn: EventConn): void {
    if (!this.conns.delete(conn)) return;
    conn.watches.clear();
    for (const view of conn.terminals.values()) this.dropView(conn, view, true);
    // Pass the last 60 seconds of event-only attention items to notifications in case the connection silently dropped.
    const since = Date.now() - 60_000;
    const recent = this.buffer.filter(item => item.type === 'attention.changed' && item.at >= since).map(item => item.body);
    this.host.connectionClosed(conn.device.id, recent);
    if (!this.conns.size && this.active) {
      this.stopTimer = setTimeout(() => {
        this.stopTimer = null;
        if (this.conns.size) return;
        // Stop production and clear history. The next phone resyncs with a new epoch.
        this.active = false;
        this.buffer = [];
        this.bufferBytes = 0;
        this.rowCache.clear();
        this.projectSeen.clear();
        this.revs.clear();
        this.baseGen.clear();
        this.windows.clear();
        this.dirty.clear();
        this.settingsDirty = this.fullDirty = this.metaDirty = this.terminalsDirty = false;
        this.host.log('폰 소식 만들기를 멈췄어(붙은 폰 없이 10분).');
      }, MEMORY_MS);
    }
  }

  /** Send revocation and permission changes to one device without sequence numbers. */
  deviceChanged(deviceId: string, permission: string): void {
    for (const conn of this.conns) if (conn.device.id === deviceId) { conn.device = { ...conn.device, permission: permission as DeviceRecord['permission'] }; this.sendRaw(conn, { type: 'device.changed', permission }); }
  }

  deviceRevoked(deviceId: string, reason: string): void {
    for (const conn of [...this.conns]) {
      if (conn.device.id !== deviceId) continue;
      // Discard queued chunks, replays and events, then send revocation immediately before closing. A queued notice would be lost.
      conn.queue = [];
      conn.queuedBytes = 0;
      if (reason === 'revoked' && conn.socket.readyState === WebSocket.OPEN) conn.socket.send(JSON.stringify({ type: 'device.revoked' }));
      conn.socket.close(4001, reason);
    }
  }

  /** Close phone connections on gateway shutdown. Phones reconnect via resume. */
  closeAll(code: number, reason: string): void {
    for (const conn of [...this.conns]) conn.socket.close(code, reason);
  }

  /** Clear state on registry recreation, returning detach and close closures for the caller's retry set. */
  collectRegistryResetTasks(closeSocket: (socket: WebSocket) => void): Array<{ kind: 'phone'; run: () => Promise<void> }> {
    const tasks: Array<{ kind: 'phone'; run: () => Promise<void> }> = [];
    for (const conn of [...this.conns]) {
      const socket = conn.socket;
      conn.queue = [];
      conn.queuedBytes = 0;
      conn.draining = false;
      const detachTargets: Array<{ terminalId: string; v: string }> = [];
      for (const view of [...conn.terminals.values()]) {
        detachTargets.push({ terminalId: view.terminalId, v: view.v });
        this.invalidateView(conn, view);
      }
      conn.watches.clear();
      conn.watchTicket = 0;
      conn.resumed = false;
      this.conns.delete(conn);
      for (const { terminalId, v } of detachTargets) {
        tasks.push({
          kind: 'phone',
          run: async () => {
            if (!this.host.terminalPost({ t: 'detach', id: terminalId, v })) {
              throw new Error(`terminal-detach-failed:${terminalId}`);
            }
          },
        });
      }
      tasks.push({
        kind: 'phone',
        run: async () => {
          try { socket.close(4001, 'registry-reset'); } catch { /* Already disconnected. */ }
          closeSocket(socket);
        },
      });
    }
    if (this.stopTimer) { clearTimeout(this.stopTimer); this.stopTimer = null; }
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    if (this.dictationTimer) { clearTimeout(this.dictationTimer); this.dictationTimer = null; }
    this.flushing = false;
    this.flushGeneration++;
    this.active = false;
    this.priming = false;
    this.buffer = [];
    this.bufferBytes = 0;
    this.seq = 0;
    this.rowCache.clear();
    this.projectSeen.clear();
    this.listCache = null;
    this.revs.clear();
    this.baseGen.clear();
    this.windows.clear();
    this.dirty.clear();
    this.settingsDirty = this.fullDirty = this.metaDirty = this.terminalsDirty = false;
    this.attentionJson = '';
    this.enginesJson = '';
    this.settingsCache = {};
    for (const runner of [...this.runners.values()]) {
      if (runner.state !== 'waiting') continue;
      runner.state = 'cancelled';
      try {
        if (runner.quiet) { clearTimeout(runner.quiet); runner.quiet = null; }
        if (runner.max) { clearTimeout(runner.max); runner.max = null; }
      } finally {
        const { terminalId, v: viewId } = runner;
        this.runners.delete(runner.v);
        this.runnerDetachPending.set(this.runnerDetachKey(terminalId, viewId), { terminalId, v: viewId });
      }
    }
    for (const { terminalId, v: viewId } of this.runnerDetachPending.values()) {
      tasks.push({
        kind: 'phone',
        run: async () => {
          if (!this.host.terminalPost({ t: 'detach', id: terminalId, v: viewId })) {
            throw new Error(`terminal-detach-failed:${terminalId}`);
          }
          this.runnerDetachPending.delete(this.runnerDetachKey(terminalId, viewId));
        },
      });
    }
    this.epoch = newEpoch();
    return tasks;
  }

  /** Skip notifications for connected devices with a ping in the last 30 seconds. */
  activeDevices(): Set<string> {
    const now = Date.now();
    return new Set([...this.conns].filter(conn => conn.resumed && now - conn.lastPing < 30_000).map(conn => conn.device.id));
  }

  /** Device IDs with active event connections for the header connection count. */
  connectedDeviceIds(): Set<string> {
    return new Set([...this.conns].map(conn => conn.device.id));
  }

  async message(conn: EventConn, raw: string): Promise<void> {
    if (!this.conns.has(conn)) return;
    let message: Json;
    try { message = JSON.parse(raw) as Json; } catch { return; }
    if (!message || typeof message !== 'object') return;
    conn.lastPing = Date.now();
    const device = this.host.deviceNow(conn.device.id);
    // Send device.revoked before closing revoked devices. For missing records after a registry reset, close silently with 4001.
    if (!device) { conn.socket.close(4001, 'not-registered'); return; }
    if (device.revokedAt) { this.deviceRevoked(conn.device.id, 'revoked'); return; }
    if (!sameHash(device.keyHash, conn.authCtx.keyHash)) { conn.socket.close(4001, 'rekeyed'); return; }
    conn.device = device;
    if (device.permission !== conn.authCtx.permission) this.sendRaw(conn, { type: 'device.changed', permission: device.permission });
    const type = message.type;
    if (type === 'ping') { this.sendRaw(conn, { type: 'pong' }); return; }
    if (type === 'resume') { await this.resume(conn, message); return; }
    if (!conn.resumed) return;
    if (type === 'watch') {
      // Prefer the sessionIds array over sessionId when present.
      if (Array.isArray(message.sessionIds)) {
        await this.setWatchMany(conn, message.sessionIds);
        return;
      }
      const sessionId = message.sessionId;
      if (sessionId !== null && (typeof sessionId !== 'string' || !sessionId)) return;
      await this.setWatch(conn, sessionId as string | null);
      return;
    }
    if (type === 'terminal.attach' || type === 'terminal.detach' || type === 'terminal.input' || type === 'terminal.resize') this.terminalMessage(conn, message);
  }

  private async resume(conn: EventConn, message: Json): Promise<void> {
    if (conn.resumed) return;
    const epochAtStart = this.epoch;
    const regEpochAtStart = this.host.registryEpoch();
    conn.resumed = true;
    this.sendRaw(conn, { type: 'hello', epoch: this.epoch, now: new Date().toISOString() });
    // Purge events that expired while no new events arrived before replaying.
    this.prune();
    const after = message.after;
    const oldest = this.buffer.length ? this.buffer[0].seq : this.seq + 1;
    // Resume only within the same epoch and with complete subsequent history. Otherwise resync.
    const continued = message.epoch === this.epoch && typeof after === 'number' && Number.isInteger(after) && after >= 0 && after <= this.seq && after >= oldest - 1;
    // Queue missed events individually so the replay burst alone cannot cause a disconnect.
    if (continued) { for (const item of this.buffer) if (item.seq > (after as number)) this.sendText(conn, textFor(conn, item.type, item), true); }
    else this.sendRaw(conn, { type: 'resync', epoch: this.epoch, seq: this.seq });
    // Notify the phone of the restore result once on its first connection after restore.
    const watchesAtResume = conn.watches;
    const restored = await this.host.lastRestore().catch(() => null);
    if (epochAtStart !== this.epoch || regEpochAtStart !== this.host.registryEpoch() || !this.conns.has(conn)) return;
    try { this.host.assertRegistryContext(conn.authCtx); }
    catch { return; }
    if (restored && this.host.firstRestoreNotice(conn.device.id, restored.at)) this.emitTo(conn, 'app.restored', { ok: restored.ok, message: restored.message, ...(restored.messageI18n ? { messageI18n: restored.messageI18n } : {}), at: restored.at });
    // Preserve any newer watch list received during restore lookup, even an empty one.
    if (conn.watches !== watchesAtResume) return;
    if (Array.isArray(message.watchMany)) {
      await this.setWatchMany(conn, message.watchMany);
      return;
    }
    if (typeof message.watch === 'string' && message.watch) await this.setWatch(conn, message.watch);
  }

  // -------------------------------------------------------------------------
  // Watched sessions
  // -------------------------------------------------------------------------

  /** On session.open, remember the oldest returned turn and use the response as a baseline for this device's connections watching the session. */
  opened(deviceId: string, sessionId: string, open: RemoteOpen, view: Json, contract = 1, structured = false, recordScope = false, browser = false): void {
    const turns = view.turns as Json[];
    if (turns.length) this.windows.set(`${deviceId}:${sessionId}`, String(turns[0].id));
    if (!open.row) return;
    // Rebuild turns from source once per distinct combination of structured and browser approval support.
    const rebuilt = new Map<string, Json[]>();
    for (const conn of this.conns) {
      // Keep the existing baseline for connections with different delegation and compaction scopes.
      const slot = conn.watches.get(sessionId);
      if (!slot || conn.device.id !== deviceId || conn.recordScope !== recordScope) continue;
      try { this.host.assertRegistryContext(conn.authCtx); }
      catch { continue; }
      this.baseMoved(sessionId);
      // If the connection version differs from the open request's version, rebuild delegations from source with the same rev and turns.
      // Reproject approvals from source if structured support differs. Reuse the view when both version and support match.
      let connTurns = turns;
      if (conn.structured !== structured || conn.more.browser !== browser) {
        const key = `${conn.structured}:${conn.more.browser}`;
        let again = rebuilt.get(key);
        if (!again) {
          const context = turnContextOf(open);
          again = (open.state.session?.turns ?? []).map(turn => turnOf(turn, context, conn.structured, { browser: conn.more.browser }));
          rebuilt.set(key, again);
        }
        connTurns = again;
      }
      const connView = conn.contract === contract && conn.structured === structured && conn.more.browser === browser ? view : viewOf(open, view.rev as Rev, connTurns, this.projectNames(), conn.contract);
      slot.base = this.makeBase(open, connView);
      // HTTP open responses and WebSocket events can arrive out of order. Send a full baseline on the event stream too,
      // so subsequent patches always follow it. The phone discards late responses by revision.
      this.sendFull(conn, sessionId, open, connView);
    }
  }

  /** Send a full baseline on watch, reconnect or open. */
  private sendFull(conn: EventConn, sessionId: string, open: RemoteOpen, view: Json): void {
    const rev = view.rev as Rev;
    const turns = view.turns as Json[];
    const header: Json = {};
    for (const [key, value] of Object.entries(view)) if (!VIEW_BODY.has(key)) header[key] = value;
    for (const key of VIEW_OPTIONAL) if (!(key in header)) header[key] = null;
    const head: Json = { sessionId, rev, row: rowOf(open.row!, rev, this.projectNames()), view: header, draft: view.draft, queue: view.queue, olderTurnIds: view.olderTurnIds };
    // Split large snapshots into turn batches. Include header, draft and queue in the first chunk and only turns at the same revision thereafter.
    // The phone preserves omitted fields, appends unknown turns and accepts equal revisions.
    const groups: Json[][] = [];
    let group: Json[] = [];
    let size = Buffer.byteLength(JSON.stringify(head));
    for (const turn of turns) {
      const item: Json = { turnId: turn.id, turn };
      const bytes = Buffer.byteLength(JSON.stringify(item));
      if (group.length && size + bytes > SPLIT_BYTES) { groups.push(group); group = []; size = 0; }
      group.push(item);
      size += bytes;
    }
    groups.push(group);
    // Use the chunk path even for one batch so a single turn over 128 KB does not count as queued backlog.
    this.emitParts(conn, 'session.patch', groups.map((part, index) => index === 0 ? { ...head, turns: part } : { sessionId, rev, turns: part }));
  }

  private windowTurns(deviceId: string, open: RemoteOpen, structured: boolean, more: PhoneMore): Json[] {
    const turns = open.state.session?.turns ?? [];
    const oldest = this.windows.get(`${deviceId}:${open.state.session?.id}`);
    const at = oldest ? turns.findIndex(turn => turn.id === oldest) : -1;
    const chosen = at >= 0 ? turns.slice(at) : turns.slice(-10);
    const context = turnContextOf(open);
    return chosen.map(turn => turnOf(turn, context, structured, { browser: more.browser }));
  }

  /** Legacy watch{sessionId} and resume.watch replace the list with [sessionId] or an empty list and reread even unchanged IDs. */
  private async setWatch(conn: EventConn, sessionId: string | null): Promise<void> {
    await this.applyWatch(conn, sessionId ? [sessionId] : [], true);
  }

  /** watch.sessionIds and resume.watchMany reuse sessions already on the list. */
  private async setWatchMany(conn: EventConn, list: unknown[]): Promise<void> {
    const ids = dedupeWatchIds(list);
    if (ids) await this.applyWatch(conn, ids, false);
  }

  /**
   * Replace the watch list with ids. Drop removed slots and preserve retained baselines unless reread is set.
   * Read new slots and send full snapshots. Check each ticket to discard results for slots replaced during the read.
   */
  private async applyWatch(conn: EventConn, ids: string[], reread: boolean): Promise<void> {
    const epochAtStart = this.epoch;
    const regEpochAtStart = this.host.registryEpoch();
    const next = new Map<string, WatchSlot>();
    const fresh: Array<[string, WatchSlot]> = [];
    for (const id of ids) {
      let slot = reread ? undefined : conn.watches.get(id);
      if (!slot) { slot = { base: null, ticket: ++conn.watchTicket }; fresh.push([id, slot]); }
      next.set(id, slot);
    }
    conn.watches = next;
    // Discard unsent snapshots for removed sessions as in the legacy single-session switch.
    conn.queue = conn.queue.filter(item => !('parts' in item) || next.has(String(item.parts[0]?.sessionId)));
    if (!fresh.length) return;
    try { this.host.assertRegistryContext(conn.authCtx); }
    catch { conn.watches.clear(); return; }
    for (const [sessionId, slot] of fresh) await this.readWatch(conn, sessionId, slot, epochAtStart, regEpochAtStart);
  }

  private async readWatch(conn: EventConn, sessionId: string, slot: WatchSlot, epochAtStart: string, regEpochAtStart: number): Promise<void> {
    const current = () => this.conns.has(conn) && conn.watches.get(sessionId) === slot;
    if (!current()) return;
    let open: RemoteOpen;
    try { open = await this.host.read<RemoteOpen>({ kind: 'remote-open', sessionId, turnLimit: WINDOW_READ, ...(conn.recordScope ? { recordScope: 'view' } : {}) }, conn.authCtx); }
    catch (error) {
      // Keep the slot without a baseline until opened establishes one, as in the single-session path.
      this.host.log(`폰 보는 대화 읽기 실패 · ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (epochAtStart !== this.epoch || regEpochAtStart !== this.host.registryEpoch() || !current()) return;
    try { this.host.assertRegistryContext(conn.authCtx); }
    catch { return; }
    if (!open.state.session || !open.row) { this.emitTo(conn, 'session.removed', { sessionId }); return; }
    const turns = this.windowTurns(conn.device.id, open, conn.structured, conn.more);
    const rev = this.bump(sessionId);
    const view = viewOf(open, rev, turns, this.projectNames(), conn.contract);
    this.baseMoved(sessionId);
    slot.base = this.makeBase(open, view);
    this.sendFull(conn, sessionId, open, view);
  }

  private baseMoved(sessionId: string): void { this.baseGen.set(sessionId, (this.baseGen.get(sessionId) ?? 0) + 1); }

  /** Count out-of-batch baseline changes to detect updates during session open reads. */
  baseGeneration(sessionId: string): number { return this.baseGen.get(sessionId) ?? 0; }

  private makeBase(open: RemoteOpen, view: Json): WatchBase {
    const header: Json = {};
    for (const [key, value] of Object.entries(view)) if (!VIEW_BODY.has(key)) header[key] = value;
    delete header.rev;
    const turns = new Map<string, { json: string; turn: Json }>();
    for (const turn of view.turns as Json[]) turns.set(String(turn.id), { json: JSON.stringify(turn), turn });
    return { rowJson: JSON.stringify(open.row), header, draftJson: JSON.stringify(view.draft), queueJson: JSON.stringify(view.queue),
      olderJson: JSON.stringify(view.olderTurnIds), turns, order: (view.turns as Json[]).map(turn => String(turn.id)) };
  }

  /** Diff the freshly read session against the baseline and advance it. Return null if unchanged. */
  private diff(conn: EventConn, slot: WatchSlot, open: RemoteOpen, rev: () => Rev): Json | null {
    const base = slot.base!;
    const sessionId = open.state.session!.id;
    // New turns only append. Compare from the oldest baseline turn through the end.
    const all = open.state.session!.turns;
    const first = base.order[0];
    const start = first ? all.findIndex(turn => turn.id === first) : -1;
    const context = turnContextOf(open);
    const turns = (start >= 0 ? all.slice(start) : all.slice(-Math.max(10, base.order.length))).map(turn => turnOf(turn, context, conn.structured, { browser: conn.more.browser }));
    const patch: Json = {};
    const rowJson = JSON.stringify(open.row);
    const view = viewOf(open, { epoch: this.epoch, n: 0 }, turns, this.projectNames(), conn.contract);
    const header: Json = {};
    for (const [key, value] of Object.entries(view)) if (!VIEW_BODY.has(key)) header[key] = value;
    delete header.rev;
    const changedHeader: Json = {};
    for (const key of new Set([...Object.keys(base.header), ...Object.keys(header)])) {
      if (headerJson(key, base.header[key]) !== headerJson(key, header[key])) changedHeader[key] = header[key] ?? null;
    }
    const draftJson = JSON.stringify(view.draft);
    const queueJson = JSON.stringify(view.queue);
    const olderJson = JSON.stringify(view.olderTurnIds);
    const turnPatches: Json[] = [];
    const nextTurns = new Map<string, { json: string; turn: Json }>();
    for (const turn of turns) {
      const id = String(turn.id);
      const json = JSON.stringify(turn);
      nextTurns.set(id, { json, turn });
      const before = base.turns.get(id);
      if (!before) { turnPatches.push({ turnId: id, turn }); continue; }
      if (before.json === json) continue;
      turnPatches.push(turnPatch(id, before.turn, turn));
    }
    // Patches cannot delete turns. If a baseline turn disappears after undoing a send, request resync so the phone reloads.
    const removedTurn = base.order.some(id => !nextTurns.has(id));
    if (removedTurn) this.sendRaw(conn, { type: 'resync', epoch: this.epoch, seq: this.seq });
    const rowChanged = rowJson !== base.rowJson;
    if (!rowChanged && !removedTurn && !Object.keys(changedHeader).length && draftJson === base.draftJson && queueJson === base.queueJson && olderJson === base.olderJson && !turnPatches.length) return null;
    const current = rev();
    if (rowChanged) patch.row = rowOf(open.row!, current, this.projectNames(), typeof base.header.projectId === 'string');
    if (Object.keys(changedHeader).length) patch.view = changedHeader;
    if (draftJson !== base.draftJson) patch.draft = view.draft;
    if (queueJson !== base.queueJson) patch.queue = view.queue;
    if (olderJson !== base.olderJson) patch.olderTurnIds = view.olderTurnIds;
    if (turnPatches.length) patch.turns = turnPatches;
    slot.base = { rowJson, header, draftJson, queueJson, olderJson, turns: nextTurns, order: turns.map(turn => String(turn.id)) };
    return { sessionId, rev: current, ...patch };
  }

  /** Send draft-only updates to other devices watching the session. The saving device already received the response. */
  draftChanged(sessionId: string, draft: Draft, exceptDeviceId?: string): void {
    if (!this.active) return;
    // Advance the generation even without watchers so in-flight opens and batches cannot send stale drafts with new revisions.
    this.baseMoved(sessionId);
    const targets = [...this.conns].filter(conn => conn.watches.get(sessionId)?.base && conn.device.id !== exceptDeviceId);
    if (!targets.length) return;
    const rev = this.bump(sessionId);
    const value = draftOf(draft);
    for (const conn of targets) {
      const json = JSON.stringify(value);
      const base = conn.watches.get(sessionId)!.base!;
      if (base.draftJson === json) continue;
      base.draftJson = json;
      this.emitTo(conn, 'session.patch', { sessionId, rev, draft: value });
    }
  }

  // -------------------------------------------------------------------------
  // Batching changes
  // -------------------------------------------------------------------------

  /** Runtime change signal. Without a session ID, refresh everything. */
  changed(sessionId: string | null, settingsOnly = false): void {
    // Skip reads without connected phones. The runtime signals state changes for engine terminal notifications separately.
    if (!this.active) return;
    if (sessionId) this.dirty.add(sessionId);
    else if (settingsOnly) this.settingsDirty = true;
    else this.fullDirty = true;
    this.metaDirty = true;
    this.schedule();
  }

  /** Runtime attention and attention-count events. */
  attentionSignal(): void {
    if (!this.active) return;
    this.metaDirty = true;
    this.schedule();
  }

  terminalsChanged(): void {
    if (!this.active) return;
    this.terminalsDirty = true;
    this.schedule();
  }

  private schedule(delay = PATCH_MS): void {
    if (this.flushTimer || this.flushing) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = null; void this.flush(); }, delay);
  }

  private async flush(): Promise<void> {
    if (!this.active) return;
    const generation = ++this.flushGeneration;
    const epochAtStart = this.epoch;
    const regEpochAtStart = this.host.registryEpoch();
    this.flushing = true;
    const ids = [...this.dirty];
    this.dirty.clear();
    // Fall back to a full read for session changes or content subscriptions added before the batch closes.
    const full = this.fullDirty || (this.settingsDirty && (ids.length > 0 || [...this.conns].some(conn => conn.watches.size > 0)));
    const meta = this.metaDirty;
    const terminals = this.terminalsDirty;
    this.settingsDirty = this.fullDirty = this.metaDirty = this.terminalsDirty = false;
    const revs = new Map<string, Rev>();
    // Allocate a fresh revision if a draft or open event advanced it while awaiting a read within this batch.
    const revFor = (id: string) => { let rev = revs.get(id); if (!rev || (this.revs.get(id) ?? 0) !== rev.n) { rev = this.bump(id); revs.set(id, rev); } return rev; };
    try {
      if (full) await this.refreshAll(revFor, epochAtStart, regEpochAtStart);
      else if (ids.length) await this.refreshRows(ids, revFor, epochAtStart, regEpochAtStart);
      const watched = new Set<string>();
      for (const conn of this.conns) for (const [id, slot] of conn.watches) if (slot.base && (full || ids.includes(id))) watched.add(id);
      for (const id of watched) await this.refreshWatched(id, revFor, epochAtStart, regEpochAtStart);
      if (meta) await this.refreshMeta(epochAtStart, regEpochAtStart);
      if (terminals) {
        if (epochAtStart !== this.epoch || regEpochAtStart !== this.host.registryEpoch()) return;
        const flushToken = generation;
        const listCtx = [...this.conns].find(c => c.resumed)?.authCtx;
        if (!listCtx) return;
        try { this.host.assertRegistryContext(listCtx); }
        catch { return; }
        const items = await this.host.terminalList(listCtx);
        if (epochAtStart !== this.epoch || regEpochAtStart !== this.host.registryEpoch() || this.flushGeneration !== flushToken) return;
        try { this.host.assertRegistryContext(listCtx); }
        catch { return; }
        this.emit('terminals.changed', { items });
      }
    } catch (error) {
      this.host.log(`폰 소식 만들기 실패 · ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (this.flushGeneration !== generation) return;
      this.priming = false;
      this.flushing = false;
      if (this.active && (this.dirty.size || this.fullDirty || this.metaDirty || this.terminalsDirty)) this.schedule();
    }
  }

  /** Cache registered project names on list reads and full refreshes. */
  noteProjects(projects: Array<{ id: string; name: string }>): void {
    this.projectNameMap = new Map(projects.map(project => [project.id, project.name]));
  }
  projectNames(): ProjectNames | undefined { return this.projectNameMap ?? undefined; }
  /** Include the name in the row cache key to invalidate it on rename. */
  private rowKey(row: RemoteRow): string {
    return row.projectId ? `${JSON.stringify(row)}|${this.projectNameMap?.get(row.projectId) ?? ''}` : JSON.stringify(row);
  }
  /** Send null ID and name in the row patch when previously reported project membership ends. */
  private shapeRow(row: RemoteRow, rev: Rev): Json {
    const out = rowOf(row, rev, this.projectNames(), this.projectSeen.has(row.id));
    if (typeof out.projectId === 'string') this.projectSeen.add(row.id); else this.projectSeen.delete(row.id);
    return out;
  }

  private async refreshRows(ids: string[], revFor: (id: string) => Rev, epochAtStart: string, regEpochAtStart: number): Promise<void> {
    const result = await this.host.read<RemoteRows>({ kind: 'remote-rows', sessionIds: ids });
    if (epochAtStart !== this.epoch || regEpochAtStart !== this.host.registryEpoch()) return;
    const rows: Json[] = [];
    for (const row of result.rows) {
      const json = this.rowKey(row);
      const before = this.rowCache.get(row.id);
      if (before === json) continue;
      this.rowCache.set(row.id, json);
      rows.push(this.shapeRow(row, revFor(row.id)));
    }
    const removed = result.missing.filter(id => this.rowCache.delete(id));
    for (const id of removed) this.projectSeen.delete(id);
    if (rows.length || removed.length) this.emit('sessions.changed', { rows, removed });
    for (const id of removed) this.emit('session.removed', { sessionId: id });
  }

  private async refreshAll(revFor: (id: string) => Rev, epochAtStart: string, regEpochAtStart: number): Promise<void> {
    const result = await this.host.read<RemoteRows>({ kind: 'remote-rows' });
    if (epochAtStart !== this.epoch || regEpochAtStart !== this.host.registryEpoch()) return;
    this.noteProjects(result.projects ?? []);
    const rows: Json[] = [];
    const seen = new Set<string>();
    for (const row of result.rows) {
      seen.add(row.id);
      const json = this.rowKey(row);
      const before = this.rowCache.get(row.id);
      if (before === json) continue;
      this.rowCache.set(row.id, json);
      rows.push(this.shapeRow(row, revFor(row.id)));
    }
    const removed = [...this.rowCache.keys()].filter(id => !seen.has(id));
    for (const id of removed) { this.rowCache.delete(id); this.projectSeen.delete(id); }
    const list = { folders: JSON.stringify(result.folders ?? []), projects: JSON.stringify(result.projects ?? []), folderStatus: JSON.stringify(result.folderStatus ?? {}), tags: JSON.stringify(result.tags ?? []) };
    const payload: Json = { rows, removed };
    if (!this.listCache || this.listCache.folders !== list.folders) payload.folders = result.folders ?? [];
    if (!this.listCache || this.listCache.projects !== list.projects) payload.projects = projectsOf(result.projects);
    if (!this.listCache || this.listCache.folderStatus !== list.folderStatus) payload.folderStatus = result.folderStatus ?? {};
    if (!this.listCache || this.listCache.tags !== list.tags) { payload.tags = result.tags ?? []; payload.tagMax = CONVERSATION_TAG_MAX; }
    this.listCache = list;
    if (rows.length || removed.length || payload.folders || payload.projects || payload.folderStatus || payload.tags) this.emit('sessions.changed', payload);
    for (const id of removed) this.emit('session.removed', { sessionId: id });
  }

  private async refreshWatched(sessionId: string, revFor: (id: string) => Rev, epochAtStart: string, regEpochAtStart: number): Promise<void> {
    const watchers = [...this.conns].filter(conn => conn.watches.get(sessionId)?.base);
    if (!watchers.length) return;
    const gen = this.baseGen.get(sessionId) ?? 0;
    // Read once per delegation and compaction scope, at most twice across connections.
    for (const scoped of [false, true]) {
      // Filter out connections that stopped watching (null base) during the previous group read.
      const group = watchers.filter(conn => conn.recordScope === scoped && conn.watches.get(sessionId)?.base && this.conns.has(conn));
      if (!group.length) continue;
      const want = Math.min(WINDOW_READ, Math.max(...group.map(conn => conn.watches.get(sessionId)!.base!.order.length)) + 20);
      const readCtx = group[0]!.authCtx;
      try { this.host.assertRegistryContext(readCtx); }
      catch { continue; }
      const open = await this.host.read<RemoteOpen>({ kind: 'remote-open', sessionId, turnLimit: Math.max(10, want), ...(scoped ? { recordScope: 'view' } : {}) }, readCtx);
      if (epochAtStart !== this.epoch || regEpochAtStart !== this.host.registryEpoch()) return;
      // A draft or open advanced the baseline during this read. Reread to avoid sending older data with a newer revision.
      if ((this.baseGen.get(sessionId) ?? 0) !== gen) { this.dirty.add(sessionId); return; }
      for (const conn of group) {
        const slot = conn.watches.get(sessionId);
        if (!slot?.base || !this.conns.has(conn)) continue;
        if (!open.state.session || !open.row) { slot.base = null; continue; }
        try { this.host.assertRegistryContext(conn.authCtx); }
        catch { continue; }
        const patch = this.diff(conn, slot, open, () => revFor(sessionId));
        if (patch) this.emitTo(conn, 'session.patch', patch);
      }
    }
  }

  private async refreshMeta(epochAtStart: string, regEpochAtStart: number): Promise<void> {
    const meta = await this.host.read<RemoteMeta>({ kind: 'remote-meta' });
    if (epochAtStart !== this.epoch || regEpochAtStart !== this.host.registryEpoch()) return;
    const attentionItems = phoneAttention(meta.attention);
    // Expose pending browser returns and takeover text to browser-approvals peers. Build a separate list only when it differs.
    const browserItems = phoneAttention(meta.attention, true);
    const browserDiffers = browserItems.length !== attentionItems.length || browserItems.some(item => item.approval?.kind === 'browser-handoff');
    // Include scheduling failures in comparisons so changes to those alone trigger events.
    const problems = attentionProblemsOf(meta.attention);
    const attentionJson = JSON.stringify([browserDiffers ? [attentionItems, browserItems] : attentionItems, problems]);
    if (attentionJson !== this.attentionJson) {
      this.attentionJson = attentionJson;
      // The original targets structured peers. Build fallback text only when pending app action approvals change it.
      const low = attentionDiffers(attentionItems) ? { items: attentionItems.map((item: AttentionItem) => attentionOf(item, false)), badge: attentionItems.length, problems } : undefined;
      const browserPayloads = browserDiffers ? {
        high: { items: browserItems.map((item: AttentionItem) => attentionOf(item, true, true)), badge: browserItems.length, problems },
        low: attentionDiffers(browserItems) ? { items: browserItems.map((item: AttentionItem) => attentionOf(item, false, true)), badge: browserItems.length, problems } : undefined,
      } : undefined;
      this.emit('attention.changed', { items: attentionItems.map((item: AttentionItem) => attentionOf(item, true)), badge: attentionItems.length, problems }, low, browserPayloads);
    }
    const engines = enginesOf(meta.engines as Record<string, EngineInfo>);
    const enginesJson = JSON.stringify(engines);
    if (enginesJson !== this.enginesJson) {
      this.enginesJson = enginesJson;
      this.emit('engines.changed', { engines });
    }
    const changed: Json = {};
    // Apply the settingsMetaOf projection to keep raw paths and addresses out of events.
    // Cache and compare the v2 original. emit downgrades it for v1 connections on send.
    for (const [key, value] of Object.entries(settingsMetaOf(meta.settings, 2))) {
      const json = JSON.stringify(value);
      if (this.settingsCache[key] !== json) { changed[key] = JSON.parse(json); this.settingsCache[key] = json; }
    }
    if (Object.keys(changed).length && !this.priming) this.emit('settings.changed', changed);
  }

  /** Notify other phones of settings.setScreen changes. Host window changes appear on the next settings read. */
  screenChanged(screen: Json): void { this.emit('settings.changed', { screen }); }

  /** Other broadcasts include app.status, app.notice and app.restarting. filesChanged handles files.changed. */

  broadcast(type: string, payload: Json): void {
    if (type === 'app.restarting' || type === 'app.status' || type === 'app.notice') this.emit(type, payload);
  }

  /** Send unsequenced dictation model status at most once every 250 ms. */
  dictation(status: Json): void {
    this.dictationPending = status;
    if (this.dictationTimer) return;
    const send = () => {
      const value = this.dictationPending;
      this.dictationPending = null;
      if (!value) { this.dictationTimer = null; return; }
      for (const conn of this.conns) if (conn.resumed) this.sendRaw(conn, { type: 'dictation.status', ...value });
      this.dictationTimer = setTimeout(send, 250);
    };
    send();
  }

  /** Send folder watch results only to the subscribing device's connections within its requested scope. */
  filesChanged(deviceId: string, stopped: boolean): void {
    for (const conn of this.conns) {
      if (conn.device.id !== deviceId || !conn.filesScope) continue;
      this.emitTo(conn, 'files.changed', stopped ? { scope: conn.filesScope, stopped: true } : { scope: conn.filesScope });
    }
  }

  /**
   * Notify all connections except those of the device that changed the notepad or capture board (exceptDeviceId).
   * Sequence without buffering for replay. Phones reload the list on resync after reconnecting.
   */
  panelChanged(type: 'notes.changed' | 'boards.changed', data: Json, exceptDeviceId?: string): void {
    if (!this.active || this.priming) return;
    for (const conn of this.conns) {
      if (conn.device.id === exceptDeviceId) continue;
      this.emitTo(conn, type, data);
    }
  }

  /**
   * Broadcast pane set list changes to every connection.
   * Sequence without replay, so a successful resume with only hello will miss the event. Phones reload on every hello.
   */
  paneSetsChanged(): void {
    if (!this.active || this.priming) return;
    for (const conn of this.conns) {
      this.emitTo(conn, 'paneSets.changed', {});
    }
  }


  setFilesScope(deviceId: string, scope: Json | null): void {
    for (const conn of this.conns) if (conn.device.id === deviceId) conn.filesScope = scope;
  }

  // -------------------------------------------------------------------------
  // Terminals
  // -------------------------------------------------------------------------

  private terminalMessage(conn: EventConn, message: Json): void {
    const terminalId = message.terminalId;
    if (typeof terminalId !== 'string' || !TERMINAL_ID.test(terminalId)) return;
    if (message.type === 'terminal.attach') {
      // On reattach, detach the previous viewer from the helper too so it releases output and resources.
      if (conn.terminals.has(terminalId)) this.dropView(conn, conn.terminals.get(terminalId)!, true);
      const view: TermView = { terminalId, v: `ph-${randomUUID()}`, inSeq: 0, batch: '', timer: null, ended: false };
      conn.terminals.set(terminalId, view);
      this.byView.set(view.v, { conn, view });
      // Attach as a phone viewer. Only sending terminal.resize makes the phone eligible to control size.
      if (!this.host.terminalPost({ t: 'attach', id: terminalId, visible: true, kind: 'phone', v: view.v })) {
        this.sendRaw(conn, { type: 'terminal.exit', terminalId, exitCode: -1 });
        this.dropView(conn, view, false);
      }
      return;
    }
    const view = conn.terminals.get(terminalId);
    if (message.type === 'terminal.detach') { if (view) this.dropView(conn, view, true); return; }
    if (message.type === 'terminal.resize') {
      // As on remote desktop, read-only devices cannot resize. The helper's validSize enforces size limits.
      if (conn.device.permission !== 'full' || !view || view.ended) return;
      if (typeof message.cols !== 'number' || typeof message.rows !== 'number') return;
      this.host.terminalPost({ t: 'resize', id: terminalId, cols: message.cols, rows: message.rows, v: view.v });
      return;
    }
    const seq = message.seq;
    const data = message.data;
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1 || typeof data !== 'string' || data.length > TERMINAL_INPUT_MAX) return;
    const reject = (reason: string) => this.sendRaw(conn, { type: 'terminal.inputRejected', terminalId, seq, reason });
    if (conn.device.permission !== 'full') { reject('view-only'); return; }
    if (this.host.transitioning()) { reject('restarting'); return; }
    if (!view) { reject('not-attached'); return; }
    if (view.ended) { reject('ended'); return; }
    // Drop sequence numbers at or below the last received for this attachment to avoid duplicate input such as Enter.
    if (seq <= view.inSeq) return;
    view.inSeq = seq;
    if (!this.host.terminalPost({ t: 'in', id: terminalId, d: data, v: view.v })) reject('gone');
    else if (!view.noted) { view.noted = true; this.host.terminalInput(conn.device, conn.authCtx, terminalId); }
  }

  private invalidateView(conn: EventConn, view: TermView): void {
    if (view.timer) clearTimeout(view.timer);
    view.timer = null;
    conn.terminals.delete(view.terminalId);
    this.byView.delete(view.v);
  }

  private dropView(conn: EventConn, view: TermView, tell: boolean): void {
    this.invalidateView(conn, view);
    if (tell) this.host.terminalPost({ t: 'detach', id: view.terminalId, v: view.v });
  }

  /** Handle terminal helper streams for phone viewers and return true when handled. */
  terminalOut(message: TerminalPortOutbound & { v?: string }): boolean {
    const runner = typeof message.v === 'string' ? this.runners.get(message.v) : undefined;
    if (runner) {
      if (runner.state !== 'waiting') return true;
      const n = message.t === 'screen' || message.t === 'out' ? message.d.length : 0;
      if (n) this.host.terminalPost({ t: 'ack', id: runner.terminalId, n, v: message.v });
      if (message.t === 'exit' || message.t === 'gone') { runner.cancel?.(); return true; }
      const verify = () => {
        try { return this.host.assertRegistryContext(runner.auth).permission === 'full'; }
        catch { return false; }
      };
      if (!verify()) { runner.cancel?.(); return true; }
      try {
        if (runner.quiet) { clearTimeout(runner.quiet); runner.quiet = null; }
      } finally {
        if (!verify()) { runner.cancel?.(); return true; }
        runner.quiet = setTimeout(() => {
          if (runner.state !== 'waiting') return;
          if (!verify()) { runner.cancel?.(); return; }
          runner.fire?.();
        }, 150);
      }
      return true;
    }
    const entry = typeof message.v === 'string' ? this.byView.get(message.v) : undefined;
    if (!entry) return false;
    const { conn, view } = entry;
    const ack = (n: number) => { if (n > 0) this.host.terminalPost({ t: 'ack', id: view.terminalId, n, v: view.v }); };
    const send = (body: Json, n: number) => {
      if (conn.socket.readyState !== WebSocket.OPEN) return;
      // Acknowledge after the WebSocket write. Slow phones hit the helper limit and reconnect with a snapshot. Track separately from event bytes.
      conn.socket.send(JSON.stringify(body), () => ack(n));
    };
    if (message.t === 'screen') {
      if (view.timer) { clearTimeout(view.timer); view.timer = null; }
      view.batch = '';
      send({ type: 'terminal.screen', terminalId: view.terminalId, cols: message.cols, rows: message.rows, data: message.d }, message.d.length);
      if (message.ended) { view.ended = true; this.sendRaw(conn, { type: 'terminal.exit', terminalId: view.terminalId, exitCode: message.ended.code }); }
    } else if (message.t === 'size') {
      // Flush previous output before resizing to preserve order. Older phones ignore unknown types.
      // Send size directly like output and snapshots to avoid queue delays relative to terminal.out. It contributes zero acknowledgment bytes.
      if (view.timer) { clearTimeout(view.timer); const data = view.batch; view.batch = ''; view.timer = null; if (data) send({ type: 'terminal.out', terminalId: view.terminalId, data }, data.length); }
      send({ type: 'terminal.size', terminalId: view.terminalId, cols: message.cols, rows: message.rows }, 0);
    } else if (message.t === 'out') {
      view.batch += message.d;
      const flush = () => {
        view.timer = null;
        const data = view.batch;
        view.batch = '';
        if (data) send({ type: 'terminal.out', terminalId: view.terminalId, data }, data.length);
      };
      // Batch every 50 ms or 16 KB.
      if (view.batch.length >= TERMINAL_BATCH_BYTES) { if (view.timer) clearTimeout(view.timer); flush(); }
      else if (!view.timer) view.timer = setTimeout(flush, TERMINAL_BATCH_MS);
    } else if (message.t === 'exit') {
      if (view.timer) { clearTimeout(view.timer); const data = view.batch; view.batch = ''; view.timer = null; if (data) send({ type: 'terminal.out', terminalId: view.terminalId, data }, data.length); }
      view.ended = true;
      this.sendRaw(conn, { type: 'terminal.exit', terminalId: view.terminalId, exitCode: message.code });
    } else if (message.t === 'gone') {
      view.ended = true;
      this.sendRaw(conn, { type: 'terminal.exit', terminalId: view.terminalId, exitCode: -1 });
      this.dropView(conn, view, false);
    }
    return true;
  }

  /** Mark attached phone terminals as ended when the helper channel closes. */
  terminalPortClosed(): void {
    for (const [, { conn, view }] of this.byView) {
      this.sendRaw(conn, { type: 'terminal.exit', terminalId: view.terminalId, exitCode: -1 });
      this.dropView(conn, view, false);
    }
  }

  /** Reattach phone terminals starting with a snapshot when the helper channel returns. */
  terminalPortReady(): void {
    for (const [, { view }] of this.byView) this.host.terminalPost({ t: 'attach', id: view.terminalId, visible: true, kind: 'phone', v: view.v });
  }

  /** Is any phone connected? */
  hasConnections(): boolean { return this.conns.size > 0; }
}

/** Diff a turn. Send the whole turn for removed fields or progress actions and only the suffix for append-only replies. */
function turnPatch(turnId: string, before: Json, after: Json): Json {
  for (const key of Object.keys(before)) if (!(key in after)) return { turnId, turn: after };
  const patch: Json = { turnId };
  const fields: Json = {};
  for (const [key, value] of Object.entries(after)) {
    if (key === 'reply' || key === 'activity') continue;
    if (JSON.stringify(before[key]) !== JSON.stringify(value)) fields[key] = value;
  }
  const oldActivity = (before.activity as Json[] | undefined) ?? [];
  const newActivity = (after.activity as Json[] | undefined) ?? [];
  if (JSON.stringify(oldActivity) !== JSON.stringify(newActivity)) {
    const known = new Map(oldActivity.map(item => [String(item.id), JSON.stringify(item)]));
    const next = new Set(newActivity.map(item => String(item.id)));
    if ([...known.keys()].some(id => !next.has(id))) return { turnId, turn: after };
    const changed = newActivity.filter(item => known.get(String(item.id)) !== JSON.stringify(item));
    if (changed.length) patch.activity = changed;
  }
  const oldReply = String(before.reply ?? '');
  const newReply = String(after.reply ?? '');
  if (oldReply !== newReply) {
    if (newReply.startsWith(oldReply)) patch.replyAppend = newReply.slice(oldReply.length);
    else patch.reply = newReply;
  }
  if (Object.keys(fields).length) patch.fields = fields;
  return patch;
}

