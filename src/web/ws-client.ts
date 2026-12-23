/** Browser WebSocket at /lair/web/app with cookie authentication and the lair.web.v1 subprotocol. */
import { GUEST_FEATURE_REPLY_PARTS, GUEST_FEATURES_ANNOUNCED, GUEST_FEATURES_QUERY, WEB_CONTRACT, withoutSessionProject } from '../remote/shared';
import { requestIsMutation } from '../renderer/guest-request';
import { t } from '../shared/i18n/web';
import { REQUEST_POLICY } from '../shared/request-policy';
import { requestRaisedToChange } from '../logic/request-raise';
import { WebUiError } from './util';
import { isWireText, screenCodeHead, wireLocal, wireOf, type WireText } from '../shared/i18n/wire';

/** Validate the translation key and arguments sent alongside the host message. Discard malformed data. */
export interface WsReplyError { code: string; message: string; detail?: unknown; i18n?: WireText }
export type WsResult = { ok: true; value?: unknown } | { ok: false; error: WsReplyError };

interface Pending {
  id: string;
  channel: string;
  requestId?: string;
  key?: string;
  sentAt: number;
  timer: ReturnType<typeof setTimeout>;
  /** Reset the timeout on each response chunk only before the deadline. */
  retime?: () => void;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export interface WsHello {
  now?: string;
  device?: { permission?: 'full' | 'view-only'; name?: string };
  hostPlatform?: string;
  hostBuild?: string;
  pc?: { id?: string; name?: string; appVersion?: string; os?: string };
  addresses?: unknown;
  limits?: Record<string, unknown>;
  features?: unknown;
  remote?: { version?: unknown; deviceAdmin?: unknown };
}

export interface WsClientHooks {
  onHello(hello: WsHello): void;
  onEvent(channel: string, args: unknown[]): void;
  onPhase(phase: 'connecting' | 'connected' | 'reconnecting' | 'revoked' | 'failed'): void;
  onLog(line: string): void;
  /** Check device credentials with the host after reconnect fails. Return true only for explicit revocation or invalid credentials. */
  checkRevoked?(): Promise<boolean>;
  confirmRepeat?(channel: string): Promise<boolean>;
  /** A backend request succeeded, excluding pings and status checks. */
  onRunnerOk?(): void;
  /** Two consecutive connection attempts failed to open. Check for external login. */
  onRepeatedFailure?(): void;
  /** Recheck connection and permissions just before sending. A localized rejection reason blocks the send. */
  refuse?(channel: string, args: unknown[], mutate: boolean): string;
}

// Extend the initial timeout by request type to match desktop callBackend (30 minutes). Allow code completion 30s for the model plus round-trip time.
const KIND_WAIT_MS: Record<string, number> = { 'skill-translate-run': 1_800_000 };
function firstWaitMs(channel: string, args: unknown[], long: boolean): number {
  const kind = channel === 'lair:request' ? String((args[0] as { kind?: unknown } | undefined)?.kind ?? '') : '';
  return KIND_WAIT_MS[kind] ?? (long ? 300000 : 30000);
}
const UNKNOWN_MS = 600_000;
/** Reset on every response chunk. Use normal timeout handling if the next chunk misses this window. */
const PART_STALL_MS = 30000;

export class WebAppSocket {
  private socket: WebSocket | null = null;
  private readonly pending = new Map<string, Pending>();
  private readonly parts = new Map<string, string[]>();
  private backoff = 2000;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private lastMessageAt = 0;
  hostOffset = 0;
  hello: WsHello | null = null;
  private readonly unknownRecent = new Map<string, number>();

  constructor(private readonly path: string, private readonly hooks: WsClientHooks) {}

  get connected(): boolean { return this.socket?.readyState === WebSocket.OPEN; }
  /** Server-selected subprotocol (wire version), empty before connection. */
  get protocol(): string { return this.socket?.protocol ?? ''; }
  private openFailures = 0;

  start(): void { this.hooks.onPhase('connecting'); this.open(); }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.socket?.close(1000, 'bye');
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new WebUiError(t('web.ws.closing'))); }
    this.pending.clear();
    this.parts.clear();
  }

  call(channel: string, args: unknown[], options: { mutate: boolean; long?: boolean; /** Called immediately before sending, after any resend prompt. */ beforeSend?: () => void }): Promise<unknown> {
    if (!options.mutate) { options.beforeSend?.(); return this.dispatch(channel, args, options); }
    return shaKey(channel, args).then(key => {
      const at = this.unknownRecent.get(key);
      if (at !== undefined && Date.now() - at <= UNKNOWN_MS) {
        return (this.hooks.confirmRepeat?.(channel) ?? Promise.resolve(true)).then(ok => {
          if (!ok) throw new WsCallError(t('web.ws.notRepeated'), 'cancelled');
          this.unknownRecent.delete(key);
          options.beforeSend?.();
          return this.dispatch(channel, args, options, key);
        });
      }
      this.unknownRecent.delete(key);
      options.beforeSend?.();
      return this.dispatch(channel, args, options, key);
    });
  }

  private dispatch(channel: string, args: unknown[], options: { mutate: boolean; long?: boolean }, key?: string): Promise<unknown> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new WsCallError(this.stopped ? t('web.ws.stopped') : t('web.ws.notConnected'), 'disconnected'));
    }
    const refusal = this.hooks.refuse?.(channel, args, options.mutate) ?? '';
    if (refusal) return Promise.reject(new WsCallError(refusal, 'view-only'));
    const id = crypto.randomUUID();
    const requestId = options.mutate ? crypto.randomUUID() : undefined;
    const firstWait = firstWaitMs(channel, args, Boolean(options.long));
    const deadline = Date.now() + (firstWait > 300000 ? firstWait + 300000 : options.long ? 1_800_000 : 600_000);
    return new Promise((resolve, reject) => {
      const onTimer = (grace = false) => {
        const item = this.pending.get(id);
        if (!item) return;
        if (item.requestId) {
          if (this.socket?.readyState === WebSocket.OPEN) {
            if (grace) { this.settle(item, { ok: false, error: { code: 'unknown', message: `LAIR_REMOTE_UNKNOWN:${t('web.ws.unknownSlow')}` } }); return; }
            item.timer = setTimeout(() => onTimer(true), 60000);
            void this.resync();
          } else if (Date.now() >= deadline) {
            this.settle(item, { ok: false, error: { code: 'unknown', message: `LAIR_REMOTE_UNKNOWN:${t('web.ws.unknownLongOffline')}` } });
          } else {
            item.timer = setTimeout(() => onTimer(), 15000);
          }
          return;
        }
        this.settle(item, { ok: false, error: { code: 'timeout', message: t('web.ws.slow') } });
      };
      const timer = setTimeout(() => onTimer(), firstWait);
      // Reset on each chunk. Let the original timer handle an expired deadline.
      const retime = () => {
        if (Date.now() >= deadline) return;
        const item = this.pending.get(id);
        if (!item) return;
        clearTimeout(item.timer);
        item.timer = setTimeout(() => onTimer(), Math.min(PART_STALL_MS, deadline - Date.now()));
      };
      this.pending.set(id, { id, channel, requestId, key, sentAt: Date.now(), resolve, reject, timer, retime });
      // Omit projectId from new conversation requests unless the host advertises conversation membership support.
      socket.send(JSON.stringify({ t: 'call', id, channel, args: withoutSessionProject(channel, args, Array.isArray(this.hello?.features) ? this.hello.features as string[] : []), ...(requestId ? { requestId } : {}) }));
    });
  }

  private handleReply(message: { id?: string; ok?: boolean; value?: unknown; error?: WsReplyError }): void {
    if (!message.id) return;
    const item = this.pending.get(message.id);
    if (!item) return;
    if (message.ok && item.channel !== 'status' && !item.channel.startsWith('door:')) this.hooks.onRunnerOk?.();
    this.settle(item, message.ok ? { ok: true, value: message.value } : { ok: false, error: message.error ?? { code: 'rejected', message: t('web.ws.rejected') } });
  }

  private settle(item: Pending, result: WsResult): void {
    if (!this.pending.has(item.id)) return;
    this.pending.delete(item.id);
    this.parts.delete(item.id);
    clearTimeout(item.timer);
    if (item.key) {
      if (!result.ok && result.error?.code === 'unknown') this.unknownRecent.set(item.key, Date.now());
      else this.unknownRecent.delete(item.key);
    }
    if (result.ok) item.resolve(result.value);
    else item.reject(new WsCallError(result.error?.message ?? t('web.ws.rejected'), result.error?.code ?? 'rejected', result.error?.detail, !result.error?.message, isWireText(result.error?.i18n) ? result.error.i18n : undefined));
  }

  private async resync(): Promise<void> {
    const unknown = [...this.pending.values()].filter(item => item.requestId);
    if (!unknown.length || !this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    const since = new Date(Math.min(...unknown.map(item => item.sentAt)) + this.hostOffset - 1000).toISOString();
    const id = crypto.randomUUID();
    const reply = await new Promise<WsResult>(resolve => {
      // Status checks expire ten minutes after they start.
      const statusDeadline = Date.now() + 600_000;
      // On timeout remove both the pending entry and accumulated chunks.
      const onTimeout = () => { this.pending.delete(id); this.parts.delete(id); resolve({ ok: false, error: { code: 'resync-timeout', message: 'resync timeout' } }); };
      const timer = setTimeout(onTimeout, 20000);
      // Reset on each chunk without exceeding the deadline.
      const retime = () => {
        if (Date.now() >= statusDeadline) return;
        const item = this.pending.get(id);
        if (!item) return;
        clearTimeout(item.timer);
        item.timer = setTimeout(onTimeout, Math.min(PART_STALL_MS, statusDeadline - Date.now()));
      };
      this.pending.set(id, { id, channel: 'status', sentAt: Date.now(), timer, retime,
        resolve: value => resolve({ ok: true, value }), reject: () => resolve({ ok: false, error: { code: 'resync-failed', message: 'resync failed' } }) });
      this.socket!.send(JSON.stringify({ t: 'status', id, ids: unknown.map(item => item.requestId), since }));
    });
    if (!reply.ok) return;
    for (const entry of (reply.value as Array<{ id: string; state: string; result?: WsResult }>) ?? []) {
      const item = unknown.find(candidate => candidate.requestId === entry.id);
      if (!item) continue;
      if (entry.state === 'done' && entry.result) this.settle(item, entry.result);
      else if (entry.state === 'not-received') this.settle(item, { ok: false, error: { code: 'not-received', message: `LAIR_REMOTE_NOT_RECEIVED:${t('web.ws.notReceived')}` } });
      else if (entry.state === 'unknown') this.settle(item, { ok: false, error: { code: 'unknown', message: `LAIR_REMOTE_UNKNOWN:${t('web.ws.unknownDropped')}` } });
    }
    if ([...this.pending.values()].some(item => item.requestId)) setTimeout(() => { void this.resync(); }, 3000);
  }

  private probing = false;
  /** Allow one credential check at a time after reconnect failures. Stop reconnecting and handle confirmed revocation. Leave unreachable or ambiguous results alone. */
  private async probeRevoked(): Promise<void> {
    if (this.probing || this.stopped || !this.hooks.checkRevoked) return;
    this.probing = true;
    let revoked = false;
    try { revoked = await this.hooks.checkRevoked(); } catch { revoked = false; }
    this.probing = false;
    if (!revoked || this.stopped) return;
    this.stopped = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this.hooks.onPhase('revoked');
  }

  private open(): void {
    if (this.stopped) return;
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(`${scheme}//${location.host}${this.path}${this.path.includes('?') ? '&' : '?'}${GUEST_FEATURES_QUERY}=${GUEST_FEATURES_ANNOUNCED},${GUEST_FEATURE_REPLY_PARTS}`, WEB_CONTRACT);
    this.socket = socket;
    let opened = false;
    socket.onopen = () => {
      opened = true;
      this.openFailures = 0;
      this.backoff = 2000;
      this.lastMessageAt = Date.now();
      this.hooks.onPhase('connected');
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (Date.now() - this.lastMessageAt > 60000) { socket.close(); return; }
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: 'ping' }));
      }, 25000);
      void this.resync();
    };
    socket.onmessage = event => {
      this.lastMessageAt = Date.now();
      let message: { t?: string; id?: string; ok?: boolean; value?: unknown; error?: WsReplyError; channel?: string; args?: unknown[]; reason?: string; i?: unknown; n?: unknown; d?: unknown };
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (message.t === 'hello') {
        const hello = message.value as WsHello;
        this.hello = hello;
        if (hello.now) this.hostOffset = Date.parse(hello.now) - Date.now();
        this.hooks.onHello(hello);
        return;
      }
      if (message.t === 'reply' && message.id) { this.handleReply(message); return; }
      if (message.t === 'reply-part') {
        const { id, i, n, d } = message;
        if (typeof id !== 'string' || typeof d !== 'string' || !Number.isInteger(i) || !Number.isInteger(n)) return;
        const index = i as number;
        const count = n as number;
        if (index < 0 || index >= count || count > 4096) return;
        const item = this.pending.get(id);
        if (!item) { this.parts.delete(id); return; }
        let list = this.parts.get(id);
        if (!list) { list = new Array<string>(count); this.parts.set(id, list); }
        list[index] = d;
        item.retime?.();
        for (let k = 0; k < count; k++) if (list[k] === undefined) return;
        this.parts.delete(id);
        let whole: { t?: string; id?: string; ok?: boolean; value?: unknown; error?: WsReplyError };
        try { whole = JSON.parse(list.join('')); } catch { return; }
        if (whole && whole.id) this.handleReply(whole as { id: string; ok?: boolean; value?: unknown; error?: WsReplyError });
        return;
      }
      if (message.t === 'event' && typeof message.channel === 'string') {
        this.hooks.onEvent(message.channel, Array.isArray(message.args) ? message.args : []);
        return;
      }
      if (message.t === 'bye' && message.reason === 'revoked') {
        this.stopped = true;
        this.hooks.onPhase('revoked');
      }
    };
    socket.onclose = event => {
      if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
      this.parts.clear();
      if (this.socket === socket) this.socket = null;
      if (event.code === 4001 && event.reason === 'registry-reset') { this.stopped = true; this.hooks.onPhase('revoked'); }
      for (const item of [...this.pending.values()]) if (!item.requestId) this.settle(item, { ok: false, error: { code: 'disconnected', message: t('web.ws.disconnected') } });
      if (this.stopped) return;
      if (!opened && ++this.openFailures === 2) this.hooks.onRepeatedFailure?.();
      this.hooks.onPhase('reconnecting');
      void this.probeRevoked();
      const jitter = Math.floor(Math.random() * 400);
      this.reconnectTimer = setTimeout(() => this.open(), this.backoff + jitter);
      this.backoff = Math.min(this.backoff * 2, 30000);
    };
    socket.onerror = () => { this.hooks.onLog('web app channel error'); };
  }
}

/** ui marks locally translated messages. For host messages plainWebError preserves only those containing Korean text. */
export class WsCallError extends Error {
  constructor(message: string, readonly code: string, readonly detail?: unknown, readonly ui = true, readonly i18n?: WireText) { super(message); }
}

const MACHINE_HEADS = /^((?:LAIR_[A-Z_]+:)*)/;

/**
 * Match desktop preload errors before returning to window.lair callers. Translate the message text to the current UI language.
 * For screenCodeHead codes, insert LAIR_CODE:<code>: after the LAIR_ prefix as markIpcError does in src/shared/i18n/wire.ts. The UI strips it in messageOf.
 * Preserve the original error if i18n is missing or the key is unknown.
 */
export function localizeCallError(error: unknown): unknown {
  const i18n = wireOf(error);
  if (!i18n || !(error instanceof Error)) return error;
  const heads = MACHINE_HEADS.exec(error.message)?.[1] ?? '';
  const sentence = error.message.slice(heads.length);
  const code = (error as { code?: unknown }).code;
  const codeHead = screenCodeHead(code);
  const text = wireLocal(i18n, sentence);
  const rendered = wireLocal(i18n, '\u0000') !== '\u0000';
  const next = new WsCallError(`${heads}${codeHead}${text}`, typeof code === 'string' ? code : 'rejected', (error as { detail?: unknown }).detail, rendered || (error as { ui?: unknown }).ui !== false, i18n);
  return next;
}

export function channelMutate(channel: string, args: unknown[]): { mutate: boolean; long: boolean } {
  if (channel === 'lair:request') {
    const kind = String((args[0] as { kind?: unknown })?.kind ?? '');
    // Use receipt and long from src/shared/request-policy.ts. Unknown kinds get a receipt ID and the normal timeout.
    // hasOwn treats prototype names such as 'constructor' as unknown kinds.
    const policy = Object.hasOwn(REQUEST_POLICY, kind) ? REQUEST_POLICY[kind as keyof typeof REQUEST_POLICY] : undefined;
    const long = policy?.long ?? false;
    // Refreshing skills-list launches engines, so classify it as a mutation like the gateway does via src/logic/request-raise.ts.
    if (requestRaisedToChange(args[0])) return { mutate: true, long };
    return { mutate: policy?.receipt ?? true, long };
  }
  if (channel === 'lair:save-draft') return { mutate: true, long: false };
  // Follow the host table's channel and subaction classification where available. Reading shared rules, for example, is read-only.
  const classified = requestIsMutation(channel, args);
  if (classified !== null) {
    return { mutate: classified, long: channel === 'lair:build-diagnostics' || channel === 'lair:attach-workspace-files' || channel === 'lair:attach-folder-files' || channel === 'remote:export-session' || channel === 'remote:export-delegation' || channel === 'remote:export-note' || channel === 'remote:version-copy' };
  }
  if (channel.startsWith('lair:') || channel.startsWith('door:') || channel.startsWith('remote:')) {
    const readOnly = channel === 'lair:session-state' || channel === 'lair:session-turns' || channel.startsWith('lair:read-')
      || channel === 'lair:search-sessions' || channel === 'lair:find-in-session' || channel === 'lair:list-workspace-files'
      || channel === 'lair:list-session-files' || channel === 'lair:list-file-sessions' || channel === 'lair:list-restore-leftovers'
      || channel === 'lair:file-thumbnail' || channel === 'lair:file-media' || channel === 'lair:preview-file' || channel === 'lair:file-audio-data'
      || channel === 'lair:file-canvas'
      || channel === 'lair:terminal-shells' || channel === 'lair:terminal-list' || channel === 'lair:terminal-status' || channel === 'lair:terminal-command'
      || channel === 'lair:watch-workspace' || channel === 'lair:watch-file' || channel === 'lair:build-diagnostics' || channel === 'lair:editors'
      || channel === 'remote:browse' || channel === 'remote:file-info' || channel === 'remote:export-session' || channel === 'remote:export-delegation' || channel === 'remote:export-note';
    return { mutate: !readOnly, long: channel === 'lair:build-diagnostics' || channel === 'lair:attach-workspace-files' || channel === 'lair:attach-folder-files' || channel === 'remote:export-session' || channel === 'remote:export-delegation' || channel === 'remote:export-note' || channel === 'remote:version-copy' };
  }
  return { mutate: true, long: false };
}

async function shaKey(channel: string, args: unknown[]): Promise<string> {
  const text = JSON.stringify([channel, args]);
  const bytes = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}
