import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { ENGINE_TEXT, engineText, type InstructionLanguage } from '../shared/engine-text';
import type { AppMcpHttp } from './app-mcp-http';
import { APP_MCP_SERVER } from './app-tool-names';
import type { AppTool, EngineConnection, McpRelay } from './engine-contract';
import { stdinGone } from './engine-command';
import { PendingCalls } from './rpc-pending';
import { wire, WireError } from '../shared/i18n/wire';

/**
 * Manage one Claude process, line parsing, control dispatch, relay endpoint, initialization and shutdown.
 * Leave answers, approvals, steering and results to the active sink. Deny or return errors for idle control requests.
 * Assign each request a generation to discard stale writes.
 */
type RecordValue = Record<string, unknown>;

export const MAX_LINE = 8 * 1024 * 1024;
const MAX_WRITE = 24 * 1024 * 1024;
/** Initialization waits for user SessionStart hooks. */
const INIT_TIMEOUT = 60_000;
/** Grace period for natural exit after receiving a result and closing input, including exit hooks. */
export const EXIT_GRACE = 5_000;
/** Shutdown grace period for failures, stops and uncertain outcomes. */
export const FAILURE_GRACE = 1_000;
/** Wait for close after process exit, then disconnect pipes to trigger it. */
const CLOSE_AFTER_EXIT_MS = 2_000;

function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}
function text(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined; }
function errorOf(value: unknown): Error { return value instanceof Error ? value : new Error(String(value)); }

/** Connection events delivered to the active request. */
export interface ClaudeSink {
  /** One line excluding control_response and controls handled locally. Treat exceptions as connection errors. */
  line(message: RecordValue): void;
  /** Connection failure (I/O, line limit or initialization timeout). */
  fatal(error: Error): void;
  /** Process exited before the outcome was known. */
  closed(code: number | null, signal: NodeJS.Signals | null, stderr: string): void;
}

/** App tool definitions advertised by the SDK MCP server, fixed at startup. */
export type ClaudeToolDefinition = Pick<AppTool, 'name' | 'description' | 'inputSchema' | 'deferLoading'>;

export interface ClaudeConnectionOptions {
  fingerprint: string;
  child: ChildProcessByStdio<Writable, Readable, Readable>;
  /** Terminate only the PID started by this connection. */
  kill(signal: NodeJS.Signals): void;
  /** Best-effort external cleanup immediately after close. */
  door?: AppMcpHttp;
  sdkTools?: ClaudeToolDefinition[];
  language: InstructionLanguage;
  /** Control request ID prefix. */
  idPrefix: string;
  threadId?: string;
}

export class ClaudeConnection implements EngineConnection {
  readonly engine = 'claude' as const;
  readonly fingerprint: string;
  /** Engine conversation ID of the last completed request. */
  threadId: string | undefined;
  readonly closed: Promise<void>;
  readonly door: AppMcpHttp | undefined;
  /** Resolve on initialization and reject on denial or timeout. */
  readonly ready: Promise<void>;
  /** Latest system init, replayed as the start event on reuse. */
  initMessage: RecordValue | undefined;
  private readonly child: ChildProcessByStdio<Writable, Readable, Readable>;
  private readonly killChild: (signal: NodeJS.Signals) => void;
  private readonly sdkTools: ClaudeToolDefinition[] | undefined;
  private readonly language: InstructionLanguage;
  private readonly idPrefix: string;
  private readonly controls = new PendingCalls<string, RecordValue>();
  private sink: ClaudeSink | undefined;
  private generation = 0;
  private active = 0;
  private readonly lineParts: string[] = [];
  private lineBytes = 0;
  private stderrText = '';
  private didClose = false;
  private closing = false;
  private broken = false;
  /** Original input failure and timer awaiting exit diagnostics. */
  private lostError: Error | undefined;
  private lostTimer: ReturnType<typeof setTimeout> | undefined;
  private termTimer: ReturnType<typeof setTimeout> | undefined;
  private killTimer: ReturnType<typeof setTimeout> | undefined;
  private resolveClosed!: () => void;

  constructor(options: ClaudeConnectionOptions) {
    this.fingerprint = options.fingerprint;
    this.child = options.child;
    this.killChild = options.kill;
    this.door = options.door;
    this.sdkTools = options.sdkTools;
    this.language = options.language;
    this.idPrefix = options.idPrefix;
    this.threadId = options.threadId;
    this.closed = new Promise<void>(resolve => { this.resolveClosed = resolve; });
    const child = this.child;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onData(chunk));
    child.stdout.on('end', () => this.flush());
    child.stderr.on('data', (chunk: string) => { this.stderrText = (this.stderrText + chunk).slice(-16 * 1024).replace(/^[\uDC00-\uDFFF]/, ''); });
    child.on('error', error => this.fatal(error));
    child.stdin.on('error', error => { if (stdinGone(error)) this.stdinLost(error); else this.fatal(error); });
    child.stdout.on('error', error => this.fatal(error));
    child.stderr.on('error', error => this.fatal(error));
    // Descendants holding pipes can prevent close and result persistence. If close is missing 2 seconds after exit,
    // disconnect only the pipes to trigger normal close handling without disturbing descendants.
    child.on('exit', () => {
      this.clearLostTimer();
      if (this.didClose) return;
      const handle = setTimeout(() => {
        if (this.didClose) return;
        // Process the last buffered line before destroy because end may never fire.
        this.flush();
        try { child.stdout.destroy(); } catch { /* Already closed. */ }
        try { child.stderr.destroy(); } catch { /* Already closed. */ }
        try { child.stdin.destroy(); } catch { /* Already closed. */ }
      }, CLOSE_AFTER_EXIT_MS);
      handle.unref();
      child.once('close', () => clearTimeout(handle));
    });
    child.on('close', (code, signal) => { void this.onClose(code, signal); });
    // Initialization confirms Claude loaded settings, hooks and MCP and accepts input without calling a model.
    this.ready = this.control({ subtype: 'initialize', ...(this.sdkTools ? { sdkMcpServers: [APP_MCP_SERVER] } : {}) }, INIT_TIMEOUT).then(() => undefined);
    // Prevent unhandled rejections even without a waiter. Requests handle their own rejection.
    this.ready.catch(() => { /* Handled by the request. */ });
  }

  get stderr(): string { return this.stderrText; }
  isClosed(): boolean { return this.didClose; }
  isWritable(): boolean { return !this.didClose && !this.child.stdin.destroyed && this.child.stdin.writable; }
  /** Does this generation belong to the active request? */
  isCurrent(generation: number): boolean { return generation === this.active && !this.didClose; }

  reusable(): boolean {
    return !this.didClose && !this.closing && !this.broken && !this.lostError && !this.sink && this.child.exitCode === null && this.child.signalCode === null;
  }

  /** Are writes being discarded after input loss? True immediately after writing means nothing was sent. */
  get inputLost(): boolean { return Boolean(this.lostError); }

  /** Attach one request at a time and return its generation. */
  begin(sink: ClaudeSink): number {
    if (this.sink) throw new Error(/* i18n-keep: internal error hidden from users */ 'Claude 연결에 이미 도는 요청이 있어.');
    this.sink = sink;
    this.active = ++this.generation;
    return this.active;
  }

  /** Detach only if the generation still matches. */
  end(generation: number): void {
    if (generation !== this.active) return;
    this.sink = undefined;
    this.active = 0;
  }

  attachDoor(relays?: McpRelay[]): void { this.door?.attach([], relays); }
  detachDoor(): void { try { this.door?.detach(); } catch { /* Already closed. */ } }

  /**
   * On input loss, wait up to FAILURE_GRACE for exit code and stderr.
   * If the process remains alive, report the original connection error. Clear the timer on exit or close.
   */
  private stdinLost(error: unknown): void {
    if (this.didClose) return;
    this.lostError ??= errorOf(error);
    if (this.lostTimer || this.child.exitCode !== null || this.child.signalCode !== null) return;
    this.lostTimer = setTimeout(() => {
      this.lostTimer = undefined;
      if (!this.didClose && this.lostError) this.fatal(this.lostError);
    }, FAILURE_GRACE);
    this.lostTimer.unref();
  }

  private clearLostTimer(): void {
    if (this.lostTimer) clearTimeout(this.lostTimer);
    this.lostTimer = undefined;
  }

  private write(value: unknown): void {
    // Silently discard writes while awaiting exit diagnostics so closed-input errors cannot obscure the cause.
    if (this.lostError && !this.didClose) return;
    if (!this.isWritable()) throw new WireError(wire('wireEngine.claude.connectionClosed'), 'Claude 연결이 닫혔어.');
    const line = JSON.stringify(value);
    if (Buffer.byteLength(line) > MAX_WRITE) throw new WireError(wire('wireEngine.claude.sendOverLimit'), 'Claude에 보낼 내용이 처리 한도를 넘었어.');
    try { this.child.stdin.write(`${line}\n`); } catch (error) { if (stdinGone(error)) { this.stdinLost(error); return; } throw error; }
  }

  /** Discard late request writes from older generations. */
  send(generation: number, value: unknown): void {
    if (generation !== this.active) return;
    this.write(value);
  }

  /**
   * Return the control response body or throw on denial. Track IDs in owned so cancelControls clears only this request's pending controls.
   * Treat timeouts as connection failures.
   */
  control(request: RecordValue, timeout?: number, owned?: Set<string>): Promise<RecordValue> {
    return new Promise((done, failed) => {
      const id = `${this.idPrefix}:${this.controls.next()}`;
      const timer = timeout ? setTimeout(() => {
        this.controls.forget(id);
        owned?.delete(id);
        const error = new WireError(wire('wireEngine.claude.timeout'), 'Claude Code가 제한 시간 안에 응답하지 않았어.');
        failed(error);
        this.fatal(error);
      }, timeout) : undefined;
      owned?.add(id);
      this.controls.add(id, {
        resolve: value => { owned?.delete(id); done(value); },
        reject: error => { owned?.delete(id); failed(error); },
        timer,
      });
      try { this.write({ type: 'control_request', request_id: id, request }); }
      catch (error) { this.controls.take(id); owned?.delete(id); failed(errorOf(error)); }
    });
  }

  /** Reject and clear all pending controls created by the request. */
  cancelControls(owned: Set<string>, error: Error): void {
    for (const id of [...owned]) this.controls.take(id)?.reject(error);
    owned.clear();
  }

  /** Let the active request handle connection failure or close automatically when idle. */
  fatal(error: Error): void {
    if (this.sink) { this.sink.fatal(error); return; }
    this.broken = true;
    void this.shutdown(FAILURE_GRACE);
  }

  /** Close input and await exit. Repeated calls share a Promise. */
  close(): Promise<void> { return this.shutdown(EXIT_GRACE); }

  /** Close input, then signal only this PID with SIGTERM after grace and SIGKILL 3 seconds later. The first grace value wins. */
  shutdown(grace: number): Promise<void> {
    if (this.closing || this.didClose) return this.closed;
    this.closing = true;
    this.stopDoor();
    this.controls.clear(new Error(/* i18n-keep: internal error hidden from users */ 'Claude 실행이 종료됐어.'));
    try { this.child.stdin.end(); } catch { /* Wait for this child to exit. */ }
    // Clean up only the PID started here, leaving other apps and engines untouched.
    const alive = () => !this.didClose && Boolean(this.child.pid) && this.child.exitCode === null && this.child.signalCode === null;
    this.termTimer = setTimeout(() => { if (alive()) { try { this.killChild('SIGTERM'); } catch { /* Check on close. */ } } }, grace);
    this.killTimer = setTimeout(() => { if (alive()) { try { this.killChild('SIGKILL'); } catch { /* Check on close. */ } } }, grace + 3000);
    return this.closed;
  }

  private stopDoor(): void { try { this.door?.stop(); } catch { /* Already closed. */ } }

  private async onClose(code: number | null, signal: NodeJS.Signals | null): Promise<void> {
    this.didClose = true;
    this.clearLostTimer();
    this.stopDoor();
    if (this.termTimer) clearTimeout(this.termTimer);
    if (this.killTimer) clearTimeout(this.killTimer);
    // Settle initialization with exit code and stderr.
    const tail = this.stderrText.trim().split('\n').slice(-5).join('\n');
    this.controls.clear(new WireError(wire('wireEngine.claude.exitedUnconfirmed', { exit: String(signal ?? code), tail: tail ? `\n${tail}` : '' }), `Claude가 완료 확인 전에 종료됐어 (${signal ?? code}).${tail ? `\n${tail}` : ''}`));
    const sink = this.sink;
    this.sink = undefined;
    this.active = 0;
    try { sink?.closed(code, signal, this.stderrText); } catch { /* Request errors must not block connection cleanup. */ }
    this.resolveClosed();
  }

  private onData(chunk: string): void {
    // Read while idle to handle controls. Stop reading during shutdown.
    if (this.closing) return;
    try {
      // No aggregate output cap is needed. Discard parsed lines and limit answers and activity separately.
      let start = 0;
      let newline: number;
      while ((newline = chunk.indexOf('\n', start)) !== -1) {
        const end = chunk.slice(start, newline);
        if (this.lineParts.length) {
          this.lineParts.push(end);
          const bytes = this.lineBytes + Buffer.byteLength(end);
          const line = this.lineParts.join('');
          this.lineParts.length = 0;
          this.lineBytes = 0;
          this.readLine(line, bytes);
        } else {
          this.readLine(end);
        }
        if (this.closing) return;
        start = newline + 1;
      }
      if (start === chunk.length) return;
      const tail = chunk.slice(start);
      this.lineParts.push(tail);
      this.lineBytes += Buffer.byteLength(tail);
      if (this.lineBytes > MAX_LINE) throw new WireError(wire('wireEngine.claude.lineOverLimit'), 'Claude 응답 한 줄이 처리 한도를 넘었어.');
    } catch (error) { this.fatal(errorOf(error)); }
  }

  /** Process the final line once even when cleaning up pipes after exit. */
  private flush(): void {
    if (!this.lineParts.length || this.closing) return;
    const line = this.lineParts.join('');
    const bytes = this.lineBytes;
    this.lineParts.length = 0;
    this.lineBytes = 0;
    try { this.readLine(line, bytes); } catch (error) { this.fatal(errorOf(error)); }
  }

  private readLine(line: string, bytes = Buffer.byteLength(line)): void {
    if (!line.trim()) return;
    if (bytes > MAX_LINE) throw new WireError(wire('wireEngine.claude.lineOverLimit'), 'Claude 응답 한 줄이 처리 한도를 넘었어.');
    let message: RecordValue | undefined;
    try { message = object(JSON.parse(line)); } catch { return; /* Skip non-JSON lines such as diagnostics. */ }
    if (!message) return;
    switch (message.type) {
      case 'control_response': {
        const response = object(message.response);
        const id = text(response?.request_id);
        const pending = id ? this.controls.take(id) : undefined;
        if (!pending || !id) return;
        if (response?.subtype === 'success') pending.resolve(object(response.response) ?? {});
        else pending.reject(new Error(text(response?.error) ?? 'Claude가 요청을 거절했어.'));
        return;
      }
      case 'control_request': this.controlRequest(message); return;
      case 'system': if (message.subtype === 'init') this.initMessage = message; break;
      default:
    }
    // Discard remaining lines while idle.
    this.sink?.line(message);
  }

  private controlRequest(message: RecordValue): void {
    const id = text(message.request_id);
    const request = object(message.request);
    if (!id || id.length > 200 || !request) return;
    if (request.subtype === 'can_use_tool') {
      if (this.sink) { this.sink.line(message); return; }
      // Deny idle approval requests.
      this.write({ type: 'control_response', response: { subtype: 'success', request_id: id,
        response: { behavior: 'deny', message: engineText(ENGINE_TEXT.claudeDenials, this.language).stopped, interrupt: true } } });
      return;
    }
    if (request.subtype === 'mcp_message' && this.sdkTools && request.server_name === APP_MCP_SERVER) { this.mcp(id, object(request.message), message); return; }
    this.write({ type: 'control_response', response: { subtype: 'error', request_id: id, error: `아직 지원하지 않는 Claude 요청이야: ${String(request.subtype)}` } });
  }

  /**
   * Handle built-in MCP initialization and tool lists. Return empty responses for notifications without IDs as in the Claude Agent SDK.
   * Forward tool calls to the active request or return a denial when idle.
   */
  private mcp(requestId: string, message: RecordValue | undefined, raw: RecordValue): void {
    const denials = engineText(ENGINE_TEXT.claudeDenials, this.language);
    const reply = (response: RecordValue) => {
      if (!this.closing && !this.didClose) this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: { mcp_response: response } } });
    };
    const rpcId = message?.id;
    const method = text(message?.method);
    if (!message || rpcId === undefined || rpcId === null) { reply({ jsonrpc: '2.0', result: {}, id: 0 }); return; }
    if (method === 'initialize') {
      reply({ jsonrpc: '2.0', id: rpcId, result: { protocolVersion: text(object(message.params)?.protocolVersion) ?? '2025-06-18',
        capabilities: { tools: {} }, serverInfo: { name: APP_MCP_SERVER, version: '1' } } });
    } else if (method === 'tools/list') {
      // Load app tools upfront except deferLoading tools (browser tools beyond list and open), which use ToolSearch as with the SDK tool() alwaysLoad flag.
      // Claude Code loads everything upfront when search is unavailable (unofficial API URL, ENABLE_TOOL_SEARCH=false or unsupported model). See https://code.claude.com/docs/en/mcp#configure-tool-search.
      reply({ jsonrpc: '2.0', id: rpcId, result: { tools: (this.sdkTools ?? []).map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
        _meta: { 'anthropic/alwaysLoad': !tool.deferLoading } })) } });
    } else if (method === 'tools/call') {
      if (this.sink) { this.sink.line(raw); return; }
      reply({ jsonrpc: '2.0', id: rpcId, result: { content: [{ type: 'text', text: denials.stopped }], isError: true } });
    } else reply({ jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: denials.unsupportedMethod(method ?? '') } });
  }
}
