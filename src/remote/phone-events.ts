/** Phone event stream at /lair/events. Pruv owns sequencing, replay, watches and session views. */
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { processes } from '../backend/process-native';
import type { PhoneStateHandle } from '../backend/process-native-remote';
import type { Draft } from '../shared/contracts';
import type { WireText } from '../shared/i18n/wire';
import type { TerminalPortInbound, TerminalPortOutbound } from '../shared/terminal-protocol';
import { TERMINAL_ID } from '../shared/terminal-protocol';
import type { DeviceRecord } from './registry';
import { sameHash } from './registry';
import type { RegistryAuthContext } from './shared';
import { NO_MORE, type PhoneMore } from './phone-chat-more';

type Json = Record<string, unknown>;

type Effect =
  | { e: 'send'; c: string; o: number; n: number; drain: boolean }
  | { e: 'kill' | 'resumed'; c: string }
  | { e: 'log'; m: string }
  | { e: 'read'; t: number; c: string | null; o: number; n: number }
  | { e: 'timer'; name: string; ms: number }
  | { e: 'clear'; name: string }
  | { e: 'lastRestore'; job: number }
  | { e: 'restoreNotice'; job: number; c: string; at: string }
  | { e: 'terminalList'; job: number; c: string }
  | { e: 'body'; o: number; n: number };

const TERMINAL_BATCH_MS = 50;
const TERMINAL_BATCH_BYTES = 16 * 1024;
const TERMINAL_INPUT_MAX = 1024 * 1024;

export interface EventHost {
  log(line: string): void;
  /** Read directly from the runtime. */
  readText(request: Json, ctx?: RegistryAuthContext): Promise<string>;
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
  connectionClosed(deviceId: string): void;
  /** Record session participation once per attachment when phone input reaches the terminal. */
  terminalInput(device: DeviceRecord, ctx: RegistryAuthContext, terminalId: string): void;
  /** Block terminal input while the host prepares to restart or restore. */
  transitioning(): boolean;
}

interface TermView { terminalId: string; v: string; inSeq: number; batch: string; timer: NodeJS.Timeout | null; ended: boolean; noted?: true }

export interface EventConn {
  id: string;
  socket: WebSocket;
  device: DeviceRecord;
  authCtx: RegistryAuthContext;
  resumed: boolean;
  lastPing: number;
  terminals: Map<string, TermView>;
}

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
  private state?: PhoneStateHandle;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly conns = new Map<string, EventConn>();
  private readonly byView = new Map<string, { conn: EventConn; view: TermView }>();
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

  private get phoneState(): PhoneStateHandle {
    return this.state ??= processes().phoneNew(newEpoch());
  }

  private step(event: Json, payload = ''): Uint8Array | null {
    const off: string[] = [];
    const bad: string[] = [];
    for (const conn of this.conns.values()) {
      if (conn.socket.readyState !== WebSocket.OPEN) off.push(conn.id);
      try { this.host.assertRegistryContext(conn.authCtx); }
      catch { bad.push(conn.id); }
    }
    const input = JSON.stringify({ ...event, now: Date.now(), epoch: newEpoch(), reg: this.host.registryEpoch(), off, bad });
    const bytes = processes().phoneStep(this.phoneState, input, payload);
    // The first line gives the effects' UTF-8 byte length. Offsets start at the following blob.
    const out = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const newline = out.indexOf(10);
    const start = newline + 1 + Number(out.toString('ascii', 0, newline));
    const effects: Effect[] = JSON.parse(out.toString('utf8', newline + 1, start));
    const blob = out.subarray(start);
    let body: Uint8Array | null = null;
    for (const effect of effects) {
      try { switch (effect.e) {
        case 'send': {
          const { c, o, n, drain } = effect;
          this.conns.get(c)!.socket.send(blob.subarray(o, o + n), { binary: false }, () => {
            this.step({ k: 'sent', c, n, drain });
          });
          break;
        }
        case 'kill':
          this.conns.get(effect.c)!.socket.terminate();
          break;
        case 'resumed':
          this.conns.get(effect.c)!.resumed = true;
          break;
        case 'log':
          this.host.log(effect.m);
          break;
        case 'read': {
          const { t, c, o, n } = effect;
          const request: Json = JSON.parse(blob.toString('utf8', o, o + n));
          const ctx = c === null ? undefined : this.conns.get(c)!.authCtx;
          void this.host.readText(request, ctx).then(
            answer => this.step({ k: 'read', t, ok: true, error: '' }, answer),
            error => this.step({ k: 'read', t, ok: false, error: error instanceof Error ? error.message : String(error) }),
          );
          break;
        }
        case 'timer': {
          const { name, ms } = effect;
          this.timers.set(name, setTimeout(() => {
            this.timers.delete(name);
            this.step({ k: 'timer', name });
          }, ms));
          break;
        }
        case 'clear':
          clearTimeout(this.timers.get(effect.name));
          this.timers.delete(effect.name);
          break;
        case 'lastRestore': {
          const { job } = effect;
          void this.host.lastRestore().catch(() => null).then(result => this.step({ k: 'restored', job }, JSON.stringify(result)));
          break;
        }
        case 'restoreNotice': {
          const first = this.host.firstRestoreNotice(this.conns.get(effect.c)!.device.id, effect.at);
          this.step({ k: 'restoreNotice', job: effect.job, first });
          break;
        }
        case 'terminalList': {
          const { job, c } = effect;
          void this.host.terminalList(this.conns.get(c)!.authCtx).then(
            items => this.step({ k: 'terminalList', job, ok: true, error: '' }, JSON.stringify(items)),
            error => this.step({ k: 'terminalList', job, ok: false, error: error instanceof Error ? error.message : String(error) }),
          );
          break;
        }
        case 'body':
          body = blob.subarray(effect.o, effect.o + effect.n);
          break;
      } } catch (error) { this.effectFailed(effect, error); }
    }
    return body;
  }

  /** The native state already counts on the other effects, so answer the failed one and go on. */
  private effectFailed(effect: Effect, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (effect.e === 'read') this.step({ k: 'read', t: effect.t, ok: false, error: message });
    else if (effect.e === 'terminalList') this.step({ k: 'terminalList', job: effect.job, ok: false, error: message });
    else {
      this.host.log(`폰 소식 처리 실패 · ${message}`);
      if (effect.e === 'lastRestore') this.step({ k: 'restored', job: effect.job }, 'null');
      else if (effect.e === 'restoreNotice') this.step({ k: 'restoreNotice', job: effect.job, first: false });
      else if (effect.e === 'send') this.conns.get(effect.c)?.socket.terminate();
    }
  }

  sendRaw(conn: EventConn, body: Json): void { this.step({ k: 'raw', c: conn.id }, JSON.stringify(body)); }

  listSessions(rowsJson: string): Uint8Array {
    const body = this.step({ k: 'list' }, rowsJson);
    if (!body) throw new Error('Invalid session list');
    return body;
  }

  openSession(device: string, session: string, openJson: string, contract: number, structured: boolean, recordScope: boolean, browser: boolean): Uint8Array | null {
    return this.step({ k: 'open', device, session, contract, structured, recordScope, browser }, openJson);
  }

  baseGeneration(sessionId: string): number {
    return processes().phoneGeneration(this.phoneState, JSON.stringify(sessionId));
  }

  turns(turnsJson: string, openJson: string, sessionId: string, structured: boolean, browser: boolean): Uint8Array {
    return processes().phoneTurnsAt(this.phoneState, turnsJson, openJson, JSON.stringify(sessionId), structured, browser);
  }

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
    const conn: EventConn = { id: randomUUID(), socket, device, authCtx, resumed: false, lastPing: Date.now(), terminals: new Map() };
    this.conns.set(conn.id, conn);
    this.step({ k: 'connect', c: conn.id, device: device.id, contract, structured, recordScope, browser: more.browser });
    return conn;
  }

  close(conn: EventConn): void {
    if (!this.conns.delete(conn.id)) return;
    try {
      for (const view of conn.terminals.values()) this.dropView(conn, view, true);
      this.host.connectionClosed(conn.device.id);
    } finally {
      // Last, so the idle stop timer starts after the detaches and the host notice.
      this.step({ k: 'close', c: conn.id });
    }
  }

  deviceChanged(deviceId: string, permission: string): void {
    for (const conn of this.conns.values()) {
      if (conn.device.id === deviceId) conn.device = { ...conn.device, permission: permission as DeviceRecord['permission'] };
    }
    this.step({ k: 'deviceChanged', device: deviceId, permission });
  }

  deviceRevoked(deviceId: string, reason: string): void {
    // Clear queued frames before sending the revocation directly and closing.
    this.step({ k: 'revoke', device: deviceId });
    for (const conn of [...this.conns.values()]) {
      if (conn.device.id !== deviceId) continue;
      if (reason === 'revoked' && conn.socket.readyState === WebSocket.OPEN) conn.socket.send(JSON.stringify({ type: 'device.revoked' }));
      conn.socket.close(4001, reason);
    }
  }

  /** Close phone connections on gateway shutdown. Phones reconnect via resume. */
  closeAll(code: number, reason: string): void {
    for (const conn of [...this.conns.values()]) conn.socket.close(code, reason);
  }

  /** Clear state on registry recreation, returning detach and close closures for the caller's retry set. */
  collectRegistryResetTasks(closeSocket: (socket: WebSocket) => void): Array<{ kind: 'phone'; run: () => Promise<void> }> {
    this.step({ k: 'reset' });
    const tasks: Array<{ kind: 'phone'; run: () => Promise<void> }> = [];
    for (const conn of [...this.conns.values()]) {
      const socket = conn.socket;
      const detachTargets: Array<{ terminalId: string; v: string }> = [];
      for (const view of [...conn.terminals.values()]) {
        detachTargets.push({ terminalId: view.terminalId, v: view.v });
        this.invalidateView(conn, view);
      }
      conn.resumed = false;
      this.conns.delete(conn.id);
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
    return tasks;
  }

  /** Skip notifications for connected devices with a ping in the last 30 seconds. */
  activeDevices(): Set<string> {
    const now = Date.now();
    return new Set([...this.conns.values()].filter(conn => conn.resumed && now - conn.lastPing < 30_000).map(conn => conn.device.id));
  }

  /** Device IDs with active event connections for the header connection count. */
  connectedDeviceIds(): Set<string> {
    return new Set([...this.conns.values()].map(conn => conn.device.id));
  }

  async message(conn: EventConn, raw: string): Promise<void> {
    if (!this.conns.has(conn.id)) return;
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
    if (type === 'terminal.attach' || type === 'terminal.detach' || type === 'terminal.input' || type === 'terminal.resize') {
      if (conn.resumed) this.terminalMessage(conn, message);
      return;
    }
    this.step({ k: 'message', c: conn.id }, JSON.stringify(message));
  }

  draftChanged(sessionId: string, draft: Draft, exceptDeviceId?: string): void {
    this.step({ k: 'draft', session: sessionId, except: exceptDeviceId ?? null }, JSON.stringify(draft ?? null));
  }

  /** Runtime signals are frequent. Without a state no phone has ever connected, so there is nothing to do. */
  changed(sessionId: string | null, settingsOnly = false): void {
    if (this.state) this.step({ k: 'changed', session: sessionId, settingsOnly });
  }

  attentionSignal(): void { if (this.state) this.step({ k: 'meta' }); }

  terminalsChanged(): void { if (this.state) this.step({ k: 'terminals' }); }

  screenChanged(screen: Json): void { this.step({ k: 'screen' }, JSON.stringify(screen)); }

  broadcast(type: string, payload: Json): void { this.step({ k: 'broadcast', type }, JSON.stringify(payload)); }

  dictation(status: Json): void { this.step({ k: 'dictation' }, JSON.stringify(status)); }

  filesChanged(deviceId: string, stopped: boolean): void {
    this.step({ k: 'files', device: deviceId, stopped });
  }

  panelChanged(type: 'notes.changed' | 'boards.changed', data: Json, exceptDeviceId?: string): void {
    this.step({ k: 'panel', type, except: exceptDeviceId ?? null }, JSON.stringify(data));
  }

  paneSetsChanged(): void { this.step({ k: 'paneSets' }); }

  setFilesScope(deviceId: string, scope: Json | null): void {
    this.step({ k: 'filesScope', device: deviceId }, JSON.stringify(scope));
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

