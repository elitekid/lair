// Local endpoint for the lair command. See src/shared/cli-door.ts for the protocol.
// Only the lock holder opens it after backend startup. No watchers or polling. Clear each connection's single timeout on close.
// Users send conversations from the window. This endpoint never calls the backend send operation directly.
// Once the UI is ready, drain queued lair:// links from single-instance.ts using the same prefill event.
import { startChromeDoor, type ChromeDoor } from './browser/chrome/door';
import { uploadCopies } from './browser/upload-copies';
import { randomBytes, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { isPlainPath } from '../backend/path-compare';
import { processes } from '../backend/process-native';
import type { DoorCliFail, DoorCliNative, DoorCliRequest, DoorCliRules } from '../backend/process-native-door';
import { lifeError } from '../backend/process-native-life';
import { parseLairLink, stripUnsafeText } from '../logic/lair-link';
import {
  CLI_DOOR_PROTOCOL, CLI_DOOR_RECORD_PATH, CLI_LINE_MAX_BYTES, CLI_LIST_DEFAULT_LIMIT, CLI_LIST_MAX_LIMIT, CLI_OPS, CLI_PREPARE_ACK_MS, CLI_QUICK_LIMIT_MS,
  CLI_SESSION_ID_PATTERN, CLI_TEXT_MAX_CHARS, CLI_WAIT_LIMIT_MS, type CliDoorRecord, type CliFailureCode, type CliOp, type CliResponse,
} from '../shared/cli-door';
import type { BrowserPrefill, BrowserPrefillResult, CliDoorReason, CliDoorStatus, McpAddLink, PrefillNew } from '../shared/cli-bridge';
import { ENGINE_IDS } from '../shared/contracts';
import { BackendLostError } from './backend-link';
import type { IpcRegister } from './ipc-register';
import type { Send } from './targets/send';
import type { PageContext, PageEntry, WindowRegistry } from './targets/window-registry';
import { onLinkQueued, takePendingLinks } from './single-instance';
import { cliAdminOps, registerCliInstall } from './cli-install';
import { ACL_MODIFY_MASK, ACL_UNSAFE_MASK, privatePathFault, readAclVerdict, readDataDirectoryVerdict, type AclVerdict } from './private-path-acl';
import { testHidden } from './test-hidden';
import { raiseWindow } from './raise-window';

/** Reply busy and disconnect above this concurrency limit. */
const MAX_CONNECTIONS = 4;
/** Deadline for the first request line after connection. */
const FIRST_LINE_MS = 5_000;
/** Maximum prefills queued before renderer readiness. */
const PREFILL_LIMIT = 16;
const TEXT_FIELD_LIMIT = 4096;
const OVERVIEW_LIMIT = CLI_LIST_MAX_LIMIT;
/** Disconnect after this shutdown deadline for flushing pending command replies. */
const SHUTDOWN_FLUSH_MS = 500;
/** Session row fields that pass through stripUnsafeText before native code cuts them. */
const SESSION_TEXT_FIELDS: ReadonlySet<string> = new Set(['title', 'folder', 'engine', 'model', 'status']);

const native = (): DoorCliNative => processes() as unknown as DoorCliNative;

/** The protocol constants in the form the native request check reads. */
function requestRules(): DoorCliRules {
  const [, shortest, longest] = /\{(\d+),(\d+)\}\$$/.exec(CLI_SESSION_ID_PATTERN.source)!;
  const alphabet = Array.from({ length: 128 }, (_, code) => (CLI_SESSION_ID_PATTERN.test(String.fromCharCode(code).repeat(Number(shortest))) ? '1' : '0')).join('');
  return {
    protocol: CLI_DOOR_PROTOCOL, ops: [...CLI_OPS], engines: [...ENGINE_IDS], folder: TEXT_FIELD_LIMIT, engine: 64, model: 200,
    listed: CLI_LIST_DEFAULT_LIMIT, most: CLI_LIST_MAX_LIMIT, alphabet, shortest: Number(shortest), longest: Number(longest),
  };
}

/** Decode a JSON string token from the native request. Empty means absent. */
const decoded = (token: string): string => (token ? JSON.parse(token) as string : '');

/** Throw a failed native file call as the error Node raises for it. Node names no path for write and close. */
function throwFailed(fail: DoorCliFail, path: string, dest?: string): void {
  if (!fail.call) return;
  throw lifeError({ ...fail, path: fail.call === 'write' || fail.call === 'close' ? '' : path, dest });
}

/** Store the CliDoorReason code for Settings and use the code for decisions independently of display text. */
class DoorDeclined extends Error {
  constructor(readonly reason: CliDoorReason, detail?: string) { super(detail ?? reason); }
}
/** Reject one request with a predefined code and no message. */
class Refusal extends Error {
  constructor(readonly code: CliFailureCode) { super(code); }
}

export interface LairCommandDoorDeps {
  dataDirectory: string;
  appBuild: string;
  log: (line: string) => void;
  ipc: IpcRegister;
  /** Resolves when the backend request connection opens. */
  backendReady: () => Promise<void>;
  /** Existing main-process backend caller. */
  callBackend: (request: unknown) => Promise<unknown>;
  /** Command and link target ID ('local' or the remote window's host ID). */
  targetId: string;
  /** Pick the target's last focused work page once per request. */
  lastFocused: WindowRegistry['lastFocused'];
  /** Registry entry (window and contents) if the pinned page context is still live. */
  entry: WindowRegistry['entry'];
  /** Context of the page reporting readiness. */
  fromSender: WindowRegistry['fromSender'];
  /** Send only to the pinned page. */
  toOwner: Send['toOwner'];
  /** Use main-window showTargetWindow to create or focus this endpoint's targetId window. Never substitute another target. */
  showWindow: () => void;
  /** Main-process check for a real path inside the workspace or a registered project. */
  folderAllowed: (realPath: string) => Promise<boolean>;
  quitting: () => boolean;
}

// Unix directory and socket checks follow src/server/data-life.ts.

/** Require a non-symlink directory owned by this user with mode 0700. */
function assertPrivateDirectory(dir: string): void {
  const fault = privatePathFault(dir, 'folder');
  if (fault) throw new DoorDeclined('directory', fault === 'kind' ? 'not-directory' : fault);
}

function assertSocketFile(path: string): void {
  const fault = privatePathFault(path, 'socket');
  if (fault) throw new DoorDeclined('socket-path', fault);
}

/** An existing directory is accepted. */
function mkdirPrivate(dir: string): void {
  throwFailed(native().doorCliMkdir(dir), dir);
}

/** Use a validated absolute $XDG_RUNTIME_DIR on Linux or create and check /tmp/lair-<uid> with mode 0700. */
function linuxRuntimeDirectory(): string {
  const { candidate, fallback } = native().doorCliRuntime(process.env.XDG_RUNTIME_DIR ?? '', process.getuid?.() ?? 0);
  if (candidate) {
    try { assertPrivateDirectory(candidate); return candidate; } catch { /* Try the next candidate. */ }
  }
  mkdirPrivate(fallback);
  assertPrivateDirectory(fallback);
  return fallback;
}

/** Prefer the private directory if the socket path fits. Otherwise use the same name in user temp and recheck length. */
function chooseSocketPath(privateDir: string, name: string): string {
  const inside = join(privateDir, name);
  if (native().doorCliSocketFits(inside, process.platform)) return inside;
  const base = process.platform === 'darwin' ? tmpdir() : linuxRuntimeDirectory();
  assertPrivateDirectory(base);
  const outside = join(base, name);
  if (!native().doorCliSocketFits(outside, process.platform)) throw new DoorDeclined('socket-path', 'too-long');
  return outside;
}

/** Only after listen completes, rename a temporary 0600 file into place to prevent partial reads by the CLI. */
function writeDoorRecord(recordPath: string, record: CliDoorRecord): void {
  const written = native().doorCliWriteRecord(recordPath, JSON.stringify(record));
  throwFailed(written, `${recordPath}.tmp`, written.call === 'rename' ? recordPath : undefined);
}

/** Remove only a matching nonce to preserve any newer instance's record. Never throws. */
function removeOwnRecord(recordPath: string, nonce: string): void {
  try { native().doorCliRemoveOwn(recordPath, nonce); } catch { /* Native module unavailable. */ }
}

// Windows data directory ACL

// private-path-acl.ts owns masks, allowed principals, checks and lockdown scripts. Map results to endpoint status here.

/** Map failures to endpoint codes. ok has no code. */
const ACL_REASON: Record<AclVerdict | 'failed', CliDoorReason | null> = { ok: null, unsafe: 'acl-unsafe', unknown: 'acl-unknown', reparse: 'reparse', failed: 'acl-failed' };

/** Throw with the endpoint status code unless ok. */
async function assertAclSafe(path: string, rejectLink: boolean, mask: number, detail: string, lock = false): Promise<void> {
  const reason = ACL_REASON[await readAclVerdict(path, rejectLink, mask, lock)];
  if (reason) throw new DoorDeclined(reason, detail);
}

// Command endpoint

const asRecord = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});

/** A checked plain ID, or the ID of a lair://session link. */
function sessionIdOf(request: DoorCliRequest): string {
  const value = decoded(request.session);
  if (!request.link) return value;
  const parsed = parseLairLink(value, ENGINE_IDS);
  if (parsed.ok && parsed.action.kind === 'open-session') return parsed.action.sessionId;
  throw new Refusal('bad-request');
}

/** Prompt text without unsafe characters. Reject blank and oversized text. */
function promptText(request: DoorCliRequest): string {
  const text = stripUnsafeText(decoded(request.text));
  if (!native().doorCliTextOk(text, CLI_TEXT_MAX_CHARS)) throw new Refusal('bad-request');
  return text;
}

/** status or list result built by native code from the backend overview. */
function overviewResult(op: 'status' | 'list', overview: unknown, limit: number): unknown {
  const json = JSON.stringify(overview, (key, value: unknown) => (SESSION_TEXT_FIELDS.has(key) && typeof value === 'string' ? stripUnsafeText(value) : value)) ?? 'null';
  const result = native().doorCliOverview(op, json, limit);
  if (!result) throw new Error('cli-overview reply could not be read');
  return JSON.parse(result);
}

export function createLairCommandDoor(deps: LairCommandDoorDeps) {
  const { log } = deps;
  const token = randomBytes(32).toString('hex');
  const rules = requestRules();
  const nonce = randomBytes(16).toString('hex');

  interface Connection {
    socket: Socket;
    timer: NodeJS.Timeout | null;
    /** Renderer acknowledgment timeout for commands that return before the user sends. */
    ackTimer: NodeJS.Timeout | null;
    ticket: string | null;
    /** Accept prepared from the renderer once per ID. */
    prepared: boolean;
    /** Success reply on prepared, or null for commands awaiting a user send. */
    ackResult: CliResponse | null;
    settled: boolean;
  }
  const connections = new Set<Connection>();
  /** Map dispatched prefill IDs to connections, one per connection up to MAX_CONNECTIONS. Clear on reply, close, shutdown or connection timeout (10 minutes or 30 seconds). */
  const tickets = new Map<string, Connection>();
  const prefills: PrefillNew[] = [];
  /** Retain lair://mcp/add links with IDs until the renderer reports completion. Resend unfinished links on reload. */
  const mcpLinks: McpAddLink[] = [];
  /** Pin each queued prefill or link to its sole recipient at request time. Release the binding on dequeue. */
  const pinned = new WeakMap<object, PageContext>();
  let server: Server | null = null;
  let state: CliDoorStatus = { state: 'off' };
  let disposed = false;
  let starting = false;
  let dataDir = deps.dataDirectory;
  let recordPath = '';
  let socketPath = '';

  // Renderer readiness and prefills

  /**
   * Track pages by contentsId. Set ready after the renderer subscribes to lair:prefill-new and sends lair:cli-ready.
   * Reset readiness on reload and remove entries on page or window close.
   */
  const pages = new Map<number, { ctx: PageContext; ready: boolean; detach: () => void; /** Clear sent IDs on renewed readiness to replay unfinished links for this page. */ sentMcpIds: Set<string> }>();
  /** Map dispatched tickets to pinned pages. Clear alongside tickets on reply, disconnect or shutdown. */
  const ticketPages = new Map<string, PageContext>();

  const browserTickets = new Map<string, (result?: BrowserPrefillResult) => void>();

  /** The renderer owns windows and drafts. Accept replies only from the page that received the request. */
  function browserPrefill(browser: BrowserPrefill, expiresAt: number): Promise<BrowserPrefillResult | undefined> {
    const timeout = expiresAt - Date.now();
    if (timeout <= 0 || disposed || browserTickets.size >= PREFILL_LIMIT) return Promise.resolve(undefined);
    if (browser.op === 'resolve') bringFront();
    const ticket = randomUUID();
    return new Promise(resolve => {
      const finish = (result?: BrowserPrefillResult) => {
        clearTimeout(timer);
        browserTickets.delete(ticket);
        dropQueuedTicket(ticket);
        ticketPages.delete(ticket);
        resolve(result);
      };
      const timer = setTimeout(finish, timeout);
      browserTickets.set(ticket, finish);
      try {
        if (!sendPrefill({ ticket, source: 'browser', folderState: 'none', browser, expiresAt })) finish();
      } catch { finish(); }
    });
  }

  /** Return the registry entry only for a live, ready page, otherwise null. */
  const readyEntryOf = (ctx: PageContext | null | undefined): PageEntry | null => {
    if (!ctx) return null;
    const item = pages.get(ctx.contentsId);
    return item?.ready && item.ctx.pageId === ctx.pageId ? deps.entry(ctx) : null;
  };

  /** Return the last focused page if ready. Never substitute another ready page. */
  const readyPage = (): PageEntry | null => readyEntryOf(deps.lastFocused(deps.targetId)?.ctx);

  /** If no page had focus at request time, pin the queued item once at the first delivery attempt. */
  const pinOf = (item: object): PageContext | null => {
    const known = pinned.get(item);
    if (known) return known;
    const front = deps.lastFocused(deps.targetId);
    if (!front) return null;
    // Watch for closure from the moment of pinning to cancel even before initial readiness.
    watchPage(front);
    pinned.set(item, front.ctx);
    return front.ctx;
  };

  const samePage = (a: PageContext | null | undefined, b: PageContext): boolean => a !== null && a !== undefined && a.contentsId === b.contentsId && a.pageId === b.pageId;

  function bringFront(): void {
    const window = deps.lastFocused(deps.targetId)?.window;
    if (window && !window.isDestroyed() && window.isMinimized() && !testHidden()) window.restore();
    deps.showWindow();
    // Windows may only flash the taskbar when another app has focus. Override the foreground lock only for external requests.
    if (process.platform === 'win32' && window && !window.isDestroyed()) raiseWindow(window);
  }

  function dropQueuedTicket(ticket: string): void {
    const index = prefills.findIndex(item => item.ticket === ticket);
    if (index >= 0) prefills.splice(index, 1);
  }

  /** Send a prefill or queue it until ready. Return false if full. */
  function sendPrefill(prefill: PrefillNew): boolean {
    if (prefills.length >= PREFILL_LIMIT) return false;
    prefills.push(prefill);
    pinOf(prefill);
    flushPrefills();
    return true;
  }

  /** Assign a lair://mcp/add ID, queue or send, and retain until completion. Return false at capacity. */
  function sendMcpLink(link: McpAddLink): boolean {
    if (mcpLinks.length >= PREFILL_LIMIT) return false;
    const stored: McpAddLink = { ...link, id: randomUUID() };
    mcpLinks.push(stored);
    pinOf(stored);
    flushPrefills();
    return true;
  }

  /** Deliver each item only to its pinned page when ready. Raise the window if items are waiting for readiness. */
  function flushPrefills(): void {
    let waiting = false;
    for (let index = 0; index < prefills.length;) {
      const prefill = prefills[index]!;
      const page = readyEntryOf(pinOf(prefill));
      if (!page) { waiting = true; index += 1; continue; }
      prefills.splice(index, 1);
      // Pin this ticket to the receiving page so its closure cancels only the associated request.
      if (prefill.ticket) ticketPages.set(prefill.ticket, page.ctx);
      deps.toOwner(page.ctx, 'lair:prefill-new', prefill);
    }
    for (const link of mcpLinks) {
      const page = readyEntryOf(pinOf(link));
      if (!page) { waiting = true; continue; }
      const sent = pages.get(page.ctx.contentsId)!.sentMcpIds;
      if (link.id === undefined || sent.has(link.id)) continue;
      sent.add(link.id);
      deps.toOwner(page.ctx, 'lair:mcp-add-link', link);
    }
    if (waiting) bringFront();
  }

  /** Require an absolute directory path without symlink components inside a workspace or registered project. Use 'missing' to prompt for selection otherwise. */
  async function folderPart(folder: string | undefined): Promise<Pick<PrefillNew, 'folder' | 'folderState'>> {
    if (!folder) return { folderState: 'none' };
    try {
      if (!isAbsolute(folder) || !await isPlainPath(folder)) return { folderState: 'missing' };
      const real = await native().doorCliRealFolder(folder);
      if (!real || !await deps.folderAllowed(real)) return { folderState: 'missing' };
      return { folder: real, folderState: 'ok' };
    } catch { return { folderState: 'missing' }; }
  }

  function cancelWaiting(): void {
    for (const connection of [...tickets.values()]) reply(connection, { ok: false, code: 'cancelled' });
  }

  /** Cancel only tickets pinned to this page. reply removes them. */
  function cancelTicketsOf(ctx: PageContext): void {
    for (const [ticket, pinned] of [...ticketPages]) {
      if (pinned.contentsId !== ctx.contentsId || pinned.pageId !== ctx.pageId) continue;
      browserTickets.get(ticket)?.();
      const connection = tickets.get(ticket);
      if (connection) reply(connection, { ok: false, code: 'cancelled' }); else ticketPages.delete(ticket);
    }
  }

  function watchPage(entry: PageEntry): void {
    const { ctx, contents, window } = entry;
    const known = pages.get(ctx.contentsId);
    if (known?.ctx.pageId === ctx.pageId) return;
    known?.detach();
    const loading = (): void => { const item = pages.get(ctx.contentsId); if (item?.ctx === ctx) item.ready = false; };
    const closed = (): void => {
      const item = pages.get(ctx.contentsId);
      if (item?.ctx !== ctx) return;
      item.detach();
      pages.delete(ctx.contentsId);
      // Once the page closes, users can no longer send its commands. Notify waiting commands of cancellation.
      cancelTicketsOf(ctx);
      // Cancel unsent commands individually and repin link prefills and links to the next focused page.
      for (let index = prefills.length - 1; index >= 0; index -= 1) {
        const queued = prefills[index]!;
        if (!samePage(pinned.get(queued), ctx)) continue;
        pinned.delete(queued);
        if (!queued.ticket) continue;
        prefills.splice(index, 1);
        const waiting = tickets.get(queued.ticket);
        if (waiting) reply(waiting, { ok: false, code: 'cancelled' });
      }
      for (const link of mcpLinks) if (samePage(pinned.get(link), ctx)) pinned.delete(link);
      // With no recipient left, discard undelivered command prefills and cancel all remaining waits.
      if (pages.size === 0) {
        for (let index = prefills.length - 1; index >= 0; index -= 1) if (prefills[index]!.ticket) prefills.splice(index, 1);
        cancelWaiting();
      }
    };
    contents.on('did-start-loading', loading);
    window.once('closed', closed);
    // Switching computers replaces page contents in the same window. Run the same cleanup on contents destruction.
    contents.once('destroyed', closed);
    pages.set(ctx.contentsId, { ctx, ready: false, sentMcpIds: new Set(), detach: () => {
      if (!contents.isDestroyed()) { contents.removeListener('did-start-loading', loading); contents.removeListener('destroyed', closed); }
      window.removeListener('closed', closed);
    } });
  }

  function markReady(ctx: PageContext | null): void {
    const entry = ctx && ctx.targetId === deps.targetId ? deps.entry(ctx) : null;
    if (!entry) return;
    watchPage(entry);
    const page = pages.get(entry.ctx.contentsId)!;
    page.ready = true;
    // A newly ready renderer needs unfinished links replayed for its page only.
    page.sentMcpIds.clear();
    flushPrefills();
    void drainLinks();
  }

  // Links

  let draining = false;
  async function handleLink(raw: string): Promise<void> {
    const parsed = parseLairLink(raw, ENGINE_IDS);
    if (!parsed.ok) { log(`링크를 처리하지 않았어 · 거절 사유 ${parsed.reason}.`); return; }
    const { action } = parsed;
    bringFront();
    if (action.kind === 'mcp-add') {
      const { kind: _kind, ...link } = action;
      if (!sendMcpLink(link)) log('링크를 처리하지 않았어 · 보관 칸이 가득 찼어.');
      return;
    }
    if (action.kind === 'open-session') {
      // Let the UI check its current session list and report missing IDs to avoid logging backend request errors.
      sendPrefill({ source: 'link', sessionId: action.sessionId, folderState: 'none' });
      return;
    }
    sendPrefill({ source: 'link', ...await folderPart(action.folder), ...(action.prompt ? { prompt: action.prompt } : {}), ...(action.engine ? { engine: action.engine } : {}) });
  }

  /** Drain links sequentially after readiness, including arrivals during processing. */
  async function drainLinks(): Promise<void> {
    if (draining || !readyPage()) return;
    draining = true;
    try {
      for (let batch = takePendingLinks(); batch.length; batch = takePendingLinks()) {
        for (const link of batch) {
          try { await handleLink(link); } catch (error) { log(`링크 처리에 실패했어 · ${error instanceof Error ? error.message : String(error)}`); }
        }
      }
    } finally { draining = false; }
  }

  const stopLinkListener = onLinkQueued(() => { if (readyPage()) void drainLinks(); else deps.showWindow(); });

  // Replies

  /** Trim the oldest sessions from the tail to keep each reply line within 64 KB. */
  function encode(response: CliResponse): string {
    return native().doorCliFit(`${JSON.stringify(response)}\n`, CLI_LINE_MAX_BYTES);
  }

  function clearTimers(connection: Connection): void {
    if (connection.timer) { clearTimeout(connection.timer); connection.timer = null; }
    if (connection.ackTimer) { clearTimeout(connection.ackTimer); connection.ackTimer = null; }
  }

  function reply(connection: Connection, response: CliResponse): void {
    if (connection.settled) return;
    connection.settled = true;
    clearTimers(connection);
    if (connection.ticket) { tickets.delete(connection.ticket); ticketPages.delete(connection.ticket); dropQueuedTicket(connection.ticket); connection.ticket = null; }
    if (!connection.socket.destroyed) connection.socket.end(encode(response));
  }

  const success = (result: unknown): CliResponse => ({ ok: true, dataDir, result } as CliResponse);

  // One handler per op. Returning 'wait' keeps the connection open until the user sends.

  /**
   * Finish open, new and send by dispatching a prefill ID, recording a ticket and keeping the connection open.
   * With ack, reply on prepared or return refused after CLI_PREPARE_ACK_MS.
   * With null ack, prepared is intermediate. Wait for send or discard.
   */
  function prepare(connection: Connection, prefill: Omit<PrefillNew, 'source' | 'ticket'>, ack: CliResponse | null): 'wait' {
    // Skip dispatch if the connection closed during a previous await.
    if (connection.settled) throw new Refusal('closing');
    const ticket = randomUUID();
    if (!sendPrefill({ ticket, source: 'cli', ...prefill })) throw new Refusal('busy');
    tickets.set(ticket, connection);
    connection.ticket = ticket;
    connection.ackResult = ack;
    if (ack) connection.ackTimer = setTimeout(() => { connection.ackTimer = null; reply(connection, { ok: false, code: 'refused' }); }, CLI_PREPARE_ACK_MS);
    return 'wait';
  }

  // Arguments arrive already checked by the native request parser.
  const OPS: { [Op in CliOp]: (request: DoorCliRequest, connection: Connection) => Promise<CliResponse | 'wait'> } = {
    open: async (request, connection) => {
      bringFront();
      if (!request.folder) return success({ prepared: false });
      return prepare(connection, await folderPart(decoded(request.folder)), success({ prepared: true }));
    },
    new: async (request, connection) => {
      const text = promptText(request);
      const { engine } = request;
      const model = decoded(request.model);
      const folder = await folderPart(decoded(request.folder));
      bringFront();
      return prepare(connection, { ...folder, prompt: text, ...(engine ? { engine } : {}), ...(model ? { model: stripUnsafeText(model) } : {}) }, request.wait ? null : success({ status: 'prepared' }));
    },
    send: async (request, connection) => {
      const sessionId = sessionIdOf(request);
      const text = promptText(request);
      bringFront();
      return prepare(connection, { sessionId, folderState: 'none', prompt: text }, request.wait ? null : success({ status: 'prepared' }));
    },
    // The backend selects busySessions before applying limit. Do not filter them against sessions again.
    status: async () => success(overviewResult('status', await overviewOf(OVERVIEW_LIMIT), 0)),
    list: async request => success(overviewResult('list', await overviewOf(request.limit), request.limit)),
  };

  /** Read cli-overview summary fields from the backend in order of most recent edit. */
  async function overviewOf(limit: number): Promise<unknown> {
    try { return await deps.callBackend({ kind: 'cli-overview', limit }); }
    catch (error) {
      log(`cli-overview 요청이 실패했어 · ${error instanceof Error ? error.message : String(error)}`);
      throw new Refusal(error instanceof BackendLostError ? 'closing' : 'internal');
    }
  }

  async function handleRequest(connection: Connection, line: string): Promise<void> {
    let request: DoorCliRequest;
    // Native code parses the line, compares the token in constant time and checks protocol, shutdown, op and arguments in order.
    try { request = native().doorCliRequest(line, token, rules, disposed || deps.quitting()); } catch { connection.socket.destroy(); return; }
    if (request.action === 'drop') { connection.socket.destroy(); return; }
    if (request.action === 'reply') { reply(connection, { ok: false, code: request.code as CliFailureCode }); return; }
    const op = request.op as CliOp;
    // Use one timeout per connection. Allow 10 minutes for user sends, clearing expired tickets, and 30 seconds otherwise.
    connection.timer = setTimeout(() => reply(connection, { ok: false, code: 'timeout' }), request.wait ? CLI_WAIT_LIMIT_MS : CLI_QUICK_LIMIT_MS);
    try {
      if (!request.valid) throw new Refusal('bad-request');
      const outcome = await OPS[op](request, connection);
      if (outcome !== 'wait') reply(connection, outcome);
      else if (connection.settled) dropQueuedTicketOf(connection);
    } catch (error) {
      if (!(error instanceof Refusal)) log(`명령 ${op} 처리에 실패했어 · ${error instanceof Error ? error.message : String(error)}`);
      reply(connection, { ok: false, code: error instanceof Refusal ? error.code : 'internal' });
    }
  }

  /** Avoid leaving a ticket if the connection closes during creation. */
  function dropQueuedTicketOf(connection: Connection): void {
    for (const [ticket, owner] of tickets) if (owner === connection) { tickets.delete(ticket); ticketPages.delete(ticket); dropQueuedTicket(ticket); }
  }

  function onConnection(socket: Socket): void {
    socket.on('error', () => undefined);
    if (disposed || connections.size >= MAX_CONNECTIONS) {
      socket.end(`${JSON.stringify({ ok: false, code: disposed ? 'closing' : 'busy' })}\n`);
      return;
    }
    const connection: Connection = { socket, timer: null, ackTimer: null, ticket: null, prepared: false, ackResult: null, settled: false };
    connections.add(connection);
    connection.timer = setTimeout(() => socket.destroy(), FIRST_LINE_MS);
    const chunks: Buffer[] = [];
    let size = 0;
    let received = false;
    socket.on('data', chunk => {
      // Accept one request per connection. Discard bytes after the first line.
      if (received) return;
      const newline = chunk.indexOf(0x0a);
      size += newline >= 0 ? newline : chunk.length;
      if (size > CLI_LINE_MAX_BYTES) { socket.destroy(); return; }
      chunks.push(newline >= 0 ? chunk.subarray(0, newline) : chunk);
      if (newline < 0) return;
      received = true;
      if (connection.timer) { clearTimeout(connection.timer); connection.timer = null; }
      void handleRequest(connection, Buffer.concat(chunks).toString('utf8'));
    });
    socket.on('close', () => {
      connections.delete(connection);
      clearTimers(connection);
      // On early disconnect remove tickets and unsent prefills. Leave text already in the UI intact.
      if (!connection.settled) { connection.settled = true; dropQueuedTicketOf(connection); connection.ticket = null; }
    });
  }

  // Startup and shutdown

  function listen(address: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const created = createServer(onConnection);
      server = created;
      created.once('error', reject);
      created.listen(address, () => {
        created.removeListener('error', reject);
        created.on('error', error => log(`명령 문 서버 오류 · ${error.message}`));
        resolve();
      });
    });
  }

  async function open(): Promise<void> {
    const real = realpathSync(deps.dataDirectory);
    dataDir = real;
    const privateDir = join(real, dirname(CLI_DOOR_RECORD_PATH));
    recordPath = join(real, CLI_DOOR_RECORD_PATH);
    mkdirPrivate(privateDir);
    if (process.platform === 'win32') {
      // Generate a random pipe name per launch and store it only in the protected record. Before opening, asynchronously
      // check both directory ACLs once by SID. Allow inherited reads on the data directory but reject other principals' writes.
      // Apply the same write check before locking down private. Reject existing write access because open handles could survive.
      // Then lock down private and check reads strictly. Reject links including junctions.
      const dataReason = ACL_REASON[await readDataDirectoryVerdict(real, false)];
      if (dataReason) throw new DoorDeclined(dataReason, 'data-directory');
      await assertAclSafe(privateDir, true, ACL_MODIFY_MASK, 'private-directory');
      await assertAclSafe(privateDir, true, ACL_UNSAFE_MASK, 'private-directory', true);
      native().doorCliRemoveStale(recordPath);
      socketPath = `\\\\.\\pipe\\lair-${randomBytes(16).toString('hex')}`;
    } else {
      assertPrivateDirectory(privateDir);
      native().doorCliRemoveStale(recordPath);
      socketPath = chooseSocketPath(privateDir, `c-${randomBytes(4).toString('hex')}.sock`);
    }
    if (disposed) return;
    try { await listen(socketPath); } catch (error) { throw new DoorDeclined('listen', error instanceof Error ? error.message : String(error)); }
    if (disposed) { closeServer(); return; }
    if (process.platform !== 'win32') {
      // Set socket mode 0600 and recheck the final path. The 0700 directory protects it from creation.
      throwFailed(native().doorCliProtect(socketPath), socketPath);
      assertSocketFile(socketPath);
    }
    try {
      writeDoorRecord(recordPath, { protocol: CLI_DOOR_PROTOCOL, address: socketPath, token, nonce, pid: process.pid, build: deps.appBuild, dataDir: real });
    } catch (error) { throw new DoorDeclined('record', error instanceof Error ? error.message : String(error)); }
    if (process.platform === 'win32') {
      // Check the written record ACL once by the same rules. On failure remove the record and let start close the server.
      try { await assertAclSafe(recordPath, true, ACL_UNSAFE_MASK, 'record-file'); } catch (error) { removeOwnRecord(recordPath, nonce); throw error; }
      if (disposed) { removeOwnRecord(recordPath, nonce); closeServer(); return; }
    }
    state = { state: 'open' };
    log(`명령 문을 열었어 · ${process.platform === 'win32' ? '이름 있는 파이프' : '유닉스 소켓'}.`);
  }

  function closeServer(): void {
    const closing = server;
    server = null;
    try { closing?.close(); } catch { /* Already closed. */ }
    if (process.platform !== 'win32' && socketPath) { try { native().doorCliRemove(socketPath); } catch { /* Native module unavailable. */ } }
  }

  /** Open after backend readiness. On failure store the reason code and log it while keeping the app usable. */
  async function start(): Promise<void> {
    if (starting || disposed) return;
    starting = true;
    try { await deps.backendReady(); } catch { state = { state: 'refused', reason: 'backend' }; return; }
    if (disposed) return;
    try { await open(); }
    catch (error) {
      const reason = error instanceof DoorDeclined ? error.reason : 'listen';
      state = { state: 'refused', reason };
      log(`명령 문을 열지 않았어 · 까닭 ${reason}${error instanceof Error && error.message !== reason ? ` (${error.message})` : ''}.`);
      closeServer();
    }
  }

  /** Close after socket.end flushes or disconnect after SHUTDOWN_FLUSH_MS. Clear the timer on completion and let the process exit. */
  function closeAfterFlush(sockets: Socket[]): void {
    if (!sockets.length) return;
    let remaining = sockets.length;
    const limit = setTimeout(() => { for (const socket of sockets) socket.destroy(); }, SHUTDOWN_FLUSH_MS);
    limit.unref();
    for (const socket of sockets) {
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        socket.destroy();
        remaining -= 1;
        if (remaining === 0) clearTimeout(limit);
      };
      if (socket.writableFinished) release();
      else { socket.once('finish', release); socket.once('close', release); }
    }
  }

  /**
   * On exit remove the nonce-matched record, cancel pending commands, close open connections and then close the server.
   * Give cancellation replies a short bounded flush period before closing. Complete all other cleanup synchronously.
   */
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    if (recordPath) removeOwnRecord(recordPath, nonce);
    cancelWaiting();
    const flushing: Socket[] = [];
    for (const connection of [...connections]) {
      clearTimers(connection);
      if (connection.socket.writableEnded && !connection.socket.destroyed) flushing.push(connection.socket); else connection.socket.destroy();
    }
    connections.clear();
    closeAfterFlush(flushing);
    closeServer();
    prefills.length = 0;
    mcpLinks.length = 0;
    stopLinkListener();
    stopReady();
    stopDone();
    stopLinkDone();
    for (const watched of pages.values()) watched.detach();
    pages.clear();
    for (const finish of browserTickets.values()) finish();
    ticketPages.clear();
    state = { state: 'off' };
  }

  // Register installation and link handler IPC for command-line and link settings once alongside this endpoint.
  registerCliInstall(deps.ipc, () => state);
  const stopReady = deps.ipc.on('lair:cli-ready', event => { markReady(deps.fromSender(event)); });
  const stopLinkDone = deps.ipc.on('lair:mcp-link-done', (_event, id: unknown) => {
    // Remove only retained IDs. Ignore unknown IDs, nonstrings and late duplicate notifications.
    if (typeof id !== 'string') return;
    const index = mcpLinks.findIndex(link => link.id === id);
    if (index < 0) return;
    mcpLinks.splice(index, 1);
    for (const watched of pages.values()) watched.sentMcpIds.delete(id);
  });
  const stopDone = deps.ipc.on('lair:cli-ticket-done', (event, raw: unknown) => {
    const done = asRecord(raw);
    if (typeof done.ticket === 'string' && browserTickets.has(done.ticket)) {
      const page = deps.fromSender(event);
      if (!page || !samePage(ticketPages.get(done.ticket), page)) return;
      const result = done.browser as BrowserPrefillResult | undefined;
      // Raise Lair on renderer refusal (missing workspace or locked field) so the user sees the toast.
      if (!result || typeof result !== 'object' || 'refused' in result) bringFront();
      browserTickets.get(done.ticket)?.(result);
      return;
    }
    const connection = typeof done.ticket === 'string' ? tickets.get(done.ticket) : undefined;
    // Completed IDs have left the ticket table, so ignore late or duplicate replies.
    if (!connection) return;
    if (done.prepared === true) {
      // Accept once per ID. Finish nonwaiting commands here and keep waiting connections open until send or discard.
      if (connection.prepared) return;
      connection.prepared = true;
      if (connection.ackTimer) { clearTimeout(connection.ackTimer); connection.ackTimer = null; }
      if (connection.ackResult) {
        // Add held while awaiting replacement confirmation before filling the input. ackResult has shape { ok: true, dataDir, result }.
        // Only new and send have status 'prepared'. Check it to keep held out of open's { prepared: true } result.
        const ack = connection.ackResult;
        reply(connection, done.held === true && ack.ok && typeof ack.result === 'object' && ack.result !== null
          && (ack.result as { status?: unknown }).status === 'prepared'
          ? { ...ack, result: { ...ack.result, held: true } } as CliResponse
          : ack);
      }
      return;
    }
    // The renderer refused preparation. Native code checks the reason and maps it to a code; the message carries the reason.
    const refusal = typeof done.refused === 'string' ? native().doorCliRefusal(done.refused) : null;
    if (refusal?.valid) {
      const code = refusal.code as CliFailureCode;
      reply(connection, refusal.message ? { ok: false, code, message: refusal.message } : { ok: false, code });
    } else if (done.cancelled === true) reply(connection, { ok: false, code: 'cancelled' });
    else if (!connection.ackResult && typeof done.sessionId === 'string' && typeof done.turnId === 'string' && done.sessionId.length <= 200 && done.turnId.length <= 200) {
      reply(connection, success({ status: 'sent', sessionId: done.sessionId, turnId: done.turnId }));
    }
  });

  // Share the Settings installer with remote windows via remote:host-admin.
  return { start, dispose, browserPrefill, status: (): CliDoorStatus => state, cli: cliAdminOps(() => state) };
}

/** The Chrome extension endpoint opens alongside this one and is injected into the remote web Chrome tab view. */
export type LairCommandDoor = ReturnType<typeof createLairCommandDoor> & { chrome: ChromeDoor };

/** Create and start the endpoint and register link handlers for local and remote windows. start records failures such as a missing lock. */
export function startLairDoor(deps: LairCommandDoorDeps, registerLink: () => void): LairCommandDoor {
  // Clear stale upload copies once before windows or Chrome connect and tabs acquire files. Backend-only restarts skip this.
  uploadCopies.start(deps.dataDirectory);
  const door = createLairCommandDoor(deps);
  void door.start();
  registerLink();
  // Open and close chrome/door.ts alongside this local endpoint once the local app instance is known.
  const chrome = startChromeDoor({
    dataDirectory: deps.dataDirectory, log: deps.log, ipc: deps.ipc, browserPrefill: door.browserPrefill,
  });
  return { ...door, chrome, dispose: () => { door.dispose(); chrome.dispose(); } };
}
