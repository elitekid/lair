// Dependency-free MCP client for stdio (line-delimited JSON-RPC) and Streamable HTTP.
// Never log secrets (environment or headers) or request bodies. Include only the command name or URL host in failure text.
import { spawn, type ChildProcess } from 'node:child_process';
import { agentTools } from './agent-tools-native';
import type { McpToolInfo, McpTransport } from '../shared/contracts';
import { wire, wire as wireText, WireError, wireLocal, wireOf, type WireText } from '../shared/i18n/wire';
import { systemTaskkillPath } from './windows-system';

export interface McpLaunch { transport: McpTransport; env: Record<string, string>; headers: Record<string, string>; cwd: string; baseEnv: NodeJS.ProcessEnv;
  /** For authenticated connections, never follow redirects. On initial HTTP 401 refresh once per logical request using the POST's actual Authorization value and retry. Refresh updates launch.headers. */
  oauth?: { refresh: (used: string | undefined) => Promise<boolean> } }
export type McpStage = 'start' | 'connect' | 'list';

export class McpFailure extends Error {
  readonly stage: McpStage;
  /** Localized message payload for messageI18n in test results. */
  readonly i18n?: WireText;
  constructor(stage: McpStage, message: string, i18n?: WireText) {
    super(message);
    this.name = 'McpFailure';
    this.stage = stage;
    if (i18n) this.i18n = i18n;
  }
}

/** Authenticated connection received 401 even after retry, or 403. */
export class McpAuthFailure extends McpFailure {
  readonly status: 401 | 403;
  readonly scope?: string;
  readonly authError?: string;
  constructor(status: 401 | 403, message: string, details: { scope?: string; authError?: string } = {}, i18n?: WireText) {
    super('connect', message, i18n);
    this.name = 'McpAuthFailure';
    this.status = status;
    if (details.scope) this.scope = details.scope;
    if (details.authError) this.authError = details.authError;
  }
}

/** Read one quoted or unquoted WWW-Authenticate parameter. */
function challengeParam(header: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|[\\s,])${name}\\s*=\\s*(?:"([^"]*)"|([^\\s,"]+))`, 'i').exec(header);
  const value = match?.[1] ?? match?.[2];
  return value ? oneLine(value, 200) : undefined;
}

export interface McpSession {
  /** Raw server tool definitions, following cursors for up to 5 pages or 500 tools. */
  tools(signal: AbortSignal): Promise<Record<string, unknown>[]>;
  /** Return tools/call CallToolResult unchanged. Convert JSON-RPC errors to { content:[{type:'text',text:error}], isError:true }. */
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>>;
  /** Clean up the process group and connection and wait for confirmed termination. Safe to call repeatedly. */
  close(): Promise<void>;
  readonly closed: boolean;
}

type RecordValue = Record<string, unknown>;

const MAX_LINE = 4 * 1024 * 1024;
const STDERR_KEEP = 1024;
const MAX_PAGES = 5;
const MAX_TOOLS = 500;
const INIT_TIMEOUT = 30_000;
const TERM_WAIT = 2000;
const KILL_WAIT = 3000;
const NEW_PROTOCOL = '2025-11-25';
const OLD_PROTOCOL = '2025-06-18';
const UNSUPPORTED = { code: -32601, message: 'Lair 앱은 이 요청을 지원하지 않아.' };

/** No response after sending tools/call (disconnect or interrupted SSE). Server execution is unknown. */
export class McpUnknownOutcome extends Error {
  constructor(message: string) { super(message); this.name = 'McpUnknownOutcome'; }
}

class RpcError extends Error {
  readonly code: number;
  /** Present only for app fallback text when the server provided none. */
  readonly i18n?: WireText;
  constructor(code: number, message: string, i18n?: WireText) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    if (i18n) this.i18n = i18n;
  }
}

/** Build RpcError from the server error object. Fall back to the app's server error message. */
function rpcErrorOf(error: RecordValue): RpcError {
  const code = typeof error.code === 'number' ? error.code : -32603;
  return typeof error.message === 'string' ? new RpcError(code, error.message) : new RpcError(code, '서버 오류', wire('wireMcp.client.serverError'));
}

function closedError(): Error {
  return new WireError(wire('wireMcp.client.closed'), '연결이 닫혔어.');
}

/** Send a request and receive its result. Throw RpcError for error responses. */
interface Wire {
  request(method: string, params: RecordValue | undefined, signal: AbortSignal): Promise<unknown>;
  notify(method: string, params?: RecordValue): void;
  /** Signal initialization completion to update HTTP headers and shutdown text. */
  ready(protocolVersion: string): void;
  close(): Promise<void>;
  readonly closed: boolean;
}

const object = (value: unknown): RecordValue | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;

function abortError(): Error {
  const error = Object.assign(new Error('중단됐어.'), { i18n: wire('wireMcp.client.aborted') });
  error.name = 'AbortError';
  return error;
}

function oneLine(text: string, max = 300): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? line.slice(0, max).replace(/[\uD800-\uDBFF]$/, '') : line;
}

function lastLine(text: string): string {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return oneLine(lines[lines.length - 1] ?? '', 200);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function serverRequestReply(message: RecordValue): RecordValue {
  const id = message.id as string | number;
  return message.method === 'ping' ? { jsonrpc: '2.0', id, result: {} } : { jsonrpc: '2.0', id, error: UNSUPPORTED };
}

function cancelParams(id: number): RecordValue {
  return { requestId: id, reason: 'cancelled' };
}

// ───────────────────────── stdio ─────────────────────────

function stdioWire(launch: McpLaunch, command: string, args: string[]): Wire {
  let child: ChildProcess;
  let nextId = 1;
  let fatal: Error | undefined;
  let exited = false;
  let isReady = false;
  let isClosed = false;
  let stderrTail = '';
  const parts: string[] = [];
  let pendingChars = 0;
  let unread = '';
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const exitWaiters: Array<() => void> = [];

  const failAll = (error: Error) => {
    fatal ??= error;
    for (const entry of [...pending.values()]) entry.reject(error);
    pending.clear();
  };
  const write = (message: RecordValue) => {
    if (exited || !child.stdin || child.stdin.destroyed) return;
    try { child.stdin.write(`${JSON.stringify(message)}\n`); } catch { /* Exit handling covers broken pipes. */ }
  };

  const onMessage = (message: RecordValue) => {
    if (message.id !== undefined && typeof message.method === 'string') { write(serverRequestReply(message)); return; }
    if (typeof message.id !== 'number') return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    const error = object(message.error);
    if (error) entry.reject(rpcErrorOf(error));
    else entry.resolve(message.result);
  };
  const onLine = (line: string) => {
    const text = line.trim();
    if (!text.startsWith('{')) return;
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return; }
    const message = object(parsed);
    if (message) onMessage(message);
  };

  try {
    child = spawn(command, args, {
      cwd: launch.cwd,
      env: { ...launch.baseEnv, ...launch.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      shell: false,
      windowsHide: true,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    fatal = code === 'ENOENT' ? new McpFailure('start', `명령을 찾지 못했어: ${command}`, wire('wireMcp.client.commandNotFound', { command }))
      : new McpFailure('start', `명령을 시작하지 못했어: ${command}`, wire('wireMcp.client.commandStartFailed', { command }));
    exited = true;
    child = undefined as unknown as ChildProcess;
  }

  if (child!) {
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      // A failed complete line leaves the unexamined tail for the next event.
      if (unread) { chunk = unread + chunk; unread = ''; }
      let start = 0;
      for (let at = chunk.indexOf('\n'); at >= 0; at = chunk.indexOf('\n', start)) {
        const size = pendingChars + at - start;
        if (size > MAX_LINE) {
          parts.length = 0;
          pendingChars = 0;
          unread = chunk.slice(at + 1);
          failAll(new McpFailure('connect', '서버가 너무 긴 줄을 보냈어.', wire('wireMcp.client.lineTooLong')));
          return;
        }
        const last = chunk.slice(start, at);
        if (parts.length) parts.push(last);
        const line = parts.length ? parts.join('') : last;
        parts.length = 0;
        pendingChars = 0;
        onLine(line);
        start = at + 1;
      }
      pendingChars += chunk.length - start;
      if (pendingChars > MAX_LINE) {
        parts.length = 0;
        pendingChars = 0;
        failAll(new McpFailure('connect', '서버가 너무 긴 줄을 보냈어.', wire('wireMcp.client.lineTooLong')));
      } else if (start < chunk.length) parts.push(chunk.slice(start));
    });
    child.stderr?.on('data', (chunk: string) => { stderrTail = (stderrTail + chunk).slice(-STDERR_KEEP).replace(/^[\uDC00-\uDFFF]/, ''); });
    child.stdin?.on('error', () => { /* Exit handling covers EPIPE. */ });
    child.on('error', error => {
      const code = (error as NodeJS.ErrnoException).code;
      exited = true;
      failAll(code === 'ENOENT' ? new McpFailure('start', `명령을 찾지 못했어: ${command}`, wire('wireMcp.client.commandNotFound', { command }))
        : new McpFailure('start', `명령을 시작하지 못했어: ${command}${code ? ` (${code})` : ''}`,
          code ? wire('wireMcp.client.commandStartFailedCode', { command, code }) : wire('wireMcp.client.commandStartFailed', { command })));
      for (const waiter of exitWaiters.splice(0)) waiter();
    });
    child.on('exit', (code, signal) => {
      exited = true;
      const tail = lastLine(stderrTail);
      const how = code !== null ? `종료 코드 ${code}` : `신호 ${signal}`;
      const howEn = code !== null ? `exit code ${code}` : `signal ${signal}`;
      const reason = isReady
        ? `서버가 끝났어(${how})`
        : `서버가 시작 직후 끝났어(${how})`;
      // Pass howEn via a variable as in wire-work because the dictionary shape omits the English placeholder.
      const howArgs = { how, howEn };
      const tailArgs = { how, howEn, tail };
      const i18n = isReady
        ? (tail ? wire('wireMcp.client.exitedTail', tailArgs) : wire('wireMcp.client.exited', howArgs))
        : (tail ? wire('wireMcp.client.exitEarlyTail', tailArgs) : wire('wireMcp.client.exitEarly', howArgs));
      failAll(isReady ? new WireError(i18n, tail ? `${reason}: ${tail}` : reason) : new McpFailure('connect', tail ? `${reason}: ${tail}` : reason, i18n));
      for (const waiter of exitWaiters.splice(0)) waiter();
    });
  }

  const waitExit = (ms: number) => new Promise<void>(resolve => {
    if (exited) { resolve(); return; }
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); const at = exitWaiters.indexOf(done); if (at >= 0) exitWaiters.splice(at, 1); resolve(); }
    exitWaiters.push(done);
  });

  const killGroup = (signal: NodeJS.Signals) => {
    const pid = child.pid;
    if (pid === undefined) return;
    try { process.kill(-pid, signal); } catch { try { process.kill(pid, signal); } catch { /* Already gone. */ } }
  };

  return {
    get closed() { return isClosed; },
    ready() { isReady = true; },
    request(method, params, signal) {
      if (fatal) return Promise.reject(fatal);
      if (isClosed) return Promise.reject(closedError());
      if (signal.aborted) return Promise.reject(abortError());
      const id = nextId++;
      return new Promise<unknown>((resolve, reject) => {
        const onAbort = () => {
          if (!pending.delete(id)) return;
          write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: cancelParams(id) });
          reject(abortError());
        };
        pending.set(id, {
          resolve: value => { signal.removeEventListener('abort', onAbort); resolve(value); },
          reject: error => { signal.removeEventListener('abort', onAbort); reject(error); },
        });
        signal.addEventListener('abort', onAbort, { once: true });
        write({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
      });
    },
    notify(method, params) { write({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }); },
    async close() {
      if (isClosed) return;
      isClosed = true;
      failAll(closedError());
      if (!child) return;
      try { child.stdin?.end(); } catch { /* Already closed. */ }
      if (process.platform === 'win32') {
        if (child.pid !== undefined && !exited) {
          await new Promise<void>(resolve => {
            try {
              const killer = spawn(systemTaskkillPath(), ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
              killer.once('error', () => resolve());
              killer.once('exit', () => resolve());
            } catch { resolve(); }
          });
        }
        await waitExit(KILL_WAIT);
        return;
      }
      killGroup('SIGTERM');
      await waitExit(TERM_WAIT);
      if (!exited) {
        killGroup('SIGKILL');
        await waitExit(KILL_WAIT);
      } else {
        // Children may remain in the group after its leader exits.
        killGroup('SIGKILL');
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
    },
  };
}

// ───────────────────────── http ─────────────────────────

function httpWire(launch: McpLaunch, url: string): Wire {
  let nextId = 1;
  let sessionId: string | undefined;
  let protocol: string | undefined;
  let reached = false;
  let isClosed = false;
  const controller = new AbortController();

  let host = '서버';
  try { host = new URL(url).host; } catch { /* fetch below will fail for invalid URLs. */ }

  const headers = (): Record<string, string> => ({
    ...launch.headers,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(protocol ? { 'MCP-Protocol-Version': protocol } : {}),
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
  });

  const post = async (body: RecordValue, signal: AbortSignal, usedOut?: { value?: string }): Promise<Response> => {
    let response: Response;
    const sent = headers();
    if (usedOut) usedOut.value = sent.Authorization;
    try {
      response = await fetch(url, { method: 'POST', headers: sent, body: JSON.stringify(body), signal, ...(launch.oauth ? { redirect: 'error' as const } : {}) });
    } catch (error) {
      if (signal.aborted) throw abortError();
      if (!reached) throw new McpFailure('start', `주소에 연결하지 못했어: ${host}`, wire('wireMcp.client.startUnreachable', { host }));
      throw new WireError(wire('wireMcp.client.connectFailed', { host }), `서버에 연결하지 못했어: ${host}`);
    }
    reached = true;
    return response;
  };

  const statusFailure = (status: number, res?: Response): Error => {
    if (launch.oauth && res && (status === 401 || status === 403)) {
      const challenge = res.headers.get('www-authenticate') ?? '';
      const scope = challengeParam(challenge, 'scope');
      const authError = challengeParam(challenge, 'error');
      const message = status === 401
        ? '로그인이 풀렸어. 설정 MCP 연결에서 다시 로그인해 줘'
        : authError === 'insufficient_scope'
          ? `권한이 더 필요해${scope ? `(${scope})` : ''}. 다시 로그인해 줘`
          : '이 계정에는 권한이 없어(HTTP 403)';
      const i18n = status === 401 ? wire('wireWork.mcp.auth.loginLost')
        : authError === 'insufficient_scope' ? (scope ? wire('wireMcp.client.scopeNeeded', { scope }) : wire('wireMcp.client.scopeNeededPlain'))
          : wire('wireMcp.client.forbidden');
      return new McpAuthFailure(status, message, { scope, authError }, i18n);
    }
    if (status === 401 || status === 403) return new McpFailure('connect', `로그인이 필요한 서버야(HTTP ${status})`, wire('wireMcp.client.loginNeededStatus', { status }));
    return new McpFailure('connect', `HTTP ${status}`);
  };

  const answerServerRequest = (message: RecordValue, signal: AbortSignal) => {
    post(serverRequestReply(message), signal).then(res => res.body?.cancel().catch(() => undefined), () => undefined);
  };

  /** Find the response with this ID and answer server requests. */
  const pick = (message: RecordValue, id: number, signal: AbortSignal): RecordValue | undefined => {
    if (message.id !== undefined && typeof message.method === 'string') { answerServerRequest(message, signal); return undefined; }
    return message.id === id ? message : undefined;
  };

  const readSse = async (res: Response, id: number, signal: AbortSignal): Promise<RecordValue | undefined> => {
    const reader = res.body?.getReader();
    if (!reader) return undefined;
    const decoder = new TextDecoder();
    let text = '';
    let data: string[] = [];
    let found: RecordValue | undefined;
    let afterCr = false;
    const dispatch = () => {
      if (!data.length) return;
      const joined = data.join('\n');
      data = [];
      let parsed: unknown;
      try { parsed = JSON.parse(joined); } catch { return; }
      for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
        const message = object(item);
        const hit = message ? pick(message, id, signal) : undefined;
        if (hit) found = hit;
      }
    };
    const eat = (line: string) => {
      if (line === '') { dispatch(); return; }
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    };
    try {
      while (!found) {
        const { done, value } = await reader.read();
        if (done) break;
        // text never holds a line break, so only the new chunk has to be searched.
        let chunk = decoder.decode(value, { stream: true });
        if (!chunk) continue;
        // A CRLF split between two chunks: its LF belongs to the line already read, it is not an empty line.
        if (afterCr && chunk.startsWith('\n')) chunk = chunk.slice(1);
        afterCr = chunk.endsWith('\r');
        if (text.length + chunk.length > MAX_LINE * 2) throw new McpFailure('connect', '서버 응답이 너무 커.', wire('wireMcp.client.tooBig'));
        for (let at = chunk.search(/\r\n|\n|\r/); at >= 0; at = chunk.search(/\r\n|\n|\r/)) {
          const sep = chunk.startsWith('\r\n', at) ? 2 : 1;
          eat(text + chunk.slice(0, at));
          text = '';
          chunk = chunk.slice(at + sep);
          if (found) break;
        }
        text += chunk;
      }
      if (!found) { eat(text); dispatch(); }
    } catch (error) {
      if (signal.aborted) throw abortError();
      throw error;
    } finally {
      reader.cancel().catch(() => undefined);
    }
    return found;
  };

  return {
    get closed() { return isClosed; },
    ready(version) { protocol = version; },
    async request(method, params, signal) {
      if (isClosed) throw closedError();
      if (signal.aborted) throw abortError();
      const id = nextId++;
      const both = AbortSignal.any([signal, controller.signal]);
      const onAbort = () => {
        post({ jsonrpc: '2.0', method: 'notifications/cancelled', params: cancelParams(id) }, controller.signal).then(res => res.body?.cancel().catch(() => undefined), () => undefined);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        const body = { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) };
        const used: { value?: string } = {};
        let res: Response;
        try { res = await post(body, both, used); } catch (error) {
          if (method === 'tools/call' && !(error instanceof McpFailure) && !both.aborted && reached) throw new McpUnknownOutcome(errorText(error));
          throw error;
        }
        if (res.status === 401 && launch.oauth) {
          const first = res;
          first.body?.cancel().catch(() => undefined);
          let renewed = false;
          try { renewed = await launch.oauth.refresh(used.value?.replace(/^Bearer /, '')); } catch { renewed = false; }
          if (both.aborted) throw abortError();
          if (renewed) {
            try { res = await post(body, both); } catch (error) {
              if (method === 'tools/call' && !(error instanceof McpFailure) && !both.aborted) throw new McpUnknownOutcome(errorText(error));
              throw error;
            }
          }
        }
        const session = res.headers.get('mcp-session-id');
        if (session && method === 'initialize') sessionId = session;
        if (!res.ok) { res.body?.cancel().catch(() => undefined); throw statusFailure(res.status, res); }
        const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
        let message: RecordValue | undefined;
        // Without a response after dispatch, tools/call execution is unknown.
        const lost = (text: string, i18n: WireText): Error => method === 'tools/call' ? new McpUnknownOutcome(text) : new McpFailure('connect', text, i18n);
        try {
          if (type === 'text/event-stream') {
            message = await readSse(res, id, both);
          } else {
            const raw = await res.text();
            if (raw.length > MAX_LINE) throw lost('서버 응답이 너무 커.', wire('wireMcp.client.tooBig'));
            let parsed: unknown;
            try { parsed = JSON.parse(raw); } catch { throw lost('서버 응답이 JSON 이 아니야.', wire('wireMcp.client.notJson')); }
            for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
              const one = object(item);
              const hit = one ? pick(one, id, both) : undefined;
              if (hit) message = hit;
            }
          }
        } catch (error) {
          if (both.aborted) throw abortError();
          if (method === 'tools/call' && !(error instanceof McpUnknownOutcome)) throw new McpUnknownOutcome(errorText(error));
          throw error;
        }
        if (both.aborted) throw abortError();
        if (!message) throw lost('서버가 답을 주지 않았어.', wire('wireMcp.client.noAnswer'));
        const error = object(message.error);
        if (error) throw rpcErrorOf(error);
        return message.result;
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    },
    notify(method, params) {
      if (isClosed) return;
      post({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }, controller.signal)
        .then(res => res.body?.cancel().catch(() => undefined), () => undefined);
    },
    async close() {
      if (isClosed) return;
      isClosed = true;
      controller.abort();
      if (!sessionId || !reached) return;
      try {
        await fetch(url, { method: 'DELETE', headers: { ...launch.headers, 'Mcp-Session-Id': sessionId, ...(protocol ? { 'MCP-Protocol-Version': protocol } : {}) }, signal: AbortSignal.timeout(2000), ...(launch.oauth ? { redirect: 'error' as const } : {}) });
      } catch { /* Ignore failure. */ }
    },
  };
}

// ───────────────────────── Session ─────────────────────────

function makeSession(wire: Wire): McpSession {
  return {
    get closed() { return wire.closed; },
    async tools(signal) {
      const out: RecordValue[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        let result: unknown;
        try {
          result = await wire.request('tools/list', cursor ? { cursor } : undefined, signal);
        } catch (error) {
          if (error instanceof McpFailure || (error as Error).name === 'AbortError') throw error;
          throw new McpFailure('list', oneLine(errorText(error)), wireOf(error));
        }
        const body = object(result);
        const list = Array.isArray(body?.tools) ? body.tools : [];
        for (const item of list) {
          const tool = object(item);
          if (tool) out.push(tool);
          if (out.length >= MAX_TOOLS) return out;
        }
        cursor = typeof body?.nextCursor === 'string' && body.nextCursor ? body.nextCursor : undefined;
        if (!cursor) break;
      }
      return out;
    },
    async call(name, args, signal) {
      try {
        return object(await wire.request('tools/call', { name, arguments: args }, signal)) ?? { content: [], isError: false };
      } catch (error) {
        if (error instanceof RpcError) return { content: [{ type: 'text', text: error.message }], isError: true };
        // A disconnect or server exit after sending (plain Error) leaves the outcome unknown. Explicit HTTP or authentication errors (McpFailure) indicate failure.
        if (error instanceof McpFailure || error instanceof McpUnknownOutcome || (error as Error).name === 'AbortError') throw error;
        throw new McpUnknownOutcome(errorText(error));
      }
    },
    close: () => wire.close(),
  };
}

export async function connectMcp(launch: McpLaunch, signal: AbortSignal): Promise<McpSession> {
  if (signal.aborted) throw abortError();
  const transport = launch.transport;
  const wire = transport.kind === 'stdio' ? stdioWire(launch, transport.command, transport.args) : httpWire(launch, transport.url);
  const limit = AbortSignal.any([signal, AbortSignal.timeout(INIT_TIMEOUT)]);
  try {
    let result: unknown;
    let sent = NEW_PROTOCOL;
    const initialize = (version: string) => wire.request('initialize', {
      protocolVersion: version, capabilities: {}, clientInfo: { name: 'lair', version: '1' },
    }, limit);
    try {
      result = await initialize(sent);
    } catch (error) {
      if (!(error instanceof RpcError)) throw error;
      sent = OLD_PROTOCOL;
      result = await initialize(sent);
    }
    const negotiated = object(result)?.protocolVersion;
    wire.ready(typeof negotiated === 'string' && negotiated ? negotiated : sent);
    wire.notify('notifications/initialized');
    return makeSession(wire);
  } catch (error) {
    await wire.close();
    if (signal.aborted) throw abortError();
    if (error instanceof McpFailure) throw error;
    if (limit.aborted) throw new McpFailure('connect', `초기화 응답이 ${INIT_TIMEOUT / 1000}초 안에 오지 않았어.`, wireText('wireMcp.client.initTimeout', { seconds: INIT_TIMEOUT / 1000 }));
    if (error instanceof RpcError) {
      const args = { reason: oneLine(wireLocal(error.i18n, error.message, 'ko')), reasonEn: oneLine(wireLocal(error.i18n, error.message, 'en')) };
      throw new McpFailure('connect', oneLine(`초기화를 거절했어: ${error.message}`), wireText('wireMcp.client.initRejected', args));
    }
    throw new McpFailure('connect', oneLine(errorText(error)), wireOf(error));
  }
}

export async function checkMcp(launch: McpLaunch, timeoutMs = 15_000, outer?: AbortSignal): Promise<{ ok: boolean; stage: McpStage; message?: string; messageI18n?: WireText; tools: McpToolInfo[] }> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const onOuter = () => controller.abort();
  if (outer?.aborted) controller.abort(); else outer?.addEventListener('abort', onOuter, { once: true });
  let stage: McpStage = 'connect';
  let session: McpSession | undefined;
  try {
    session = await connectMcp(launch, controller.signal);
    stage = 'list';
    const raw = await session.tools(controller.signal);
    const tools = raw.map(toolInfo).filter((tool): tool is McpToolInfo => tool !== undefined);
    return { ok: true, stage: 'list', tools };
  } catch (error) {
    if (timedOut) return { ok: false, stage, message: `시간 초과: ${Math.round(timeoutMs / 1000)}초 안에 끝나지 않았어.`, messageI18n: wire('wireMcp.client.checkTimeout', { seconds: Math.round(timeoutMs / 1000) }), tools: [] };
    const i18n = wireOf(error);
    if (error instanceof McpFailure) return { ok: false, stage: error.stage, message: oneLine(error.message), ...(i18n ? { messageI18n: i18n } : {}), tools: [] };
    if ((error as Error).name === 'AbortError') return { ok: false, stage, message: '시험이 중단됐어.', messageI18n: wire('wireMcp.client.checkAborted'), tools: [] };
    return { ok: false, stage, message: oneLine(errorText(error)), ...(i18n ? { messageI18n: i18n } : {}), tools: [] };
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', onOuter);
    if (session) await session.close().catch(() => undefined);
  }
}

// ───────────────────────── Tool metadata ─────────────────────────

export function toolFingerprint(raw: Record<string, unknown>): string {
  const text = JSON.stringify({
    name: raw.name, description: raw.description, inputSchema: raw.inputSchema, annotations: raw.annotations,
  }) ?? '';
  return agentTools().toolFingerprint(text);
}

/** Proxy tool names must contain 1–200 characters and no control characters. */
export function usableToolName(name: unknown): name is string {
  return typeof name === 'string' && name.length >= 1 && name.length <= 200 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name);
}

export function toolInfo(raw: Record<string, unknown>): McpToolInfo | undefined {
  if (!usableToolName(raw.name)) return undefined;
  const annotations = object(raw.annotations);
  return {
    name: raw.name,
    ...(typeof raw.title === 'string' && raw.title ? { title: raw.title } : {}),
    // Reject only oversized values here. Storage redacts secrets before truncating descriptions to 300 characters to avoid exposing partial secrets at the cutoff.
    ...(typeof raw.description === 'string' ? { description: raw.description.slice(0, 65536).replace(/[\uD800-\uDBFF]$/, '') } : {}),
    readOnly: annotations?.readOnlyHint === true,
    ...(typeof annotations?.destructiveHint === 'boolean' ? { destructive: annotations.destructiveHint } : {}),
    fingerprint: toolFingerprint(raw),
  };
}
