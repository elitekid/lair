// Parse agy stream-json events and launch the process.
// Events include init (conversation_id, model, cwd), step_update (agent_response text_delta or tool_name, tool_info.parameters and state for tool steps), and result (status, response, usage, denied_actions).
// The format is undocumented. Accept fields at the top level or inside step or data.
import type { WorkerActivityKind } from '../shared/delegation-types';
import type { UiLanguage } from '../shared/i18n/core';
import { wire, wireLocal, WireError } from '../shared/i18n/wire';
import { spawnEngine } from './engine-children';
import { trackWorkerRun } from './worker-run';
import { captureStartId, terminateProcessTree, type StartId, type TerminateResult } from './process-tree';
import { attachWindowsJob } from './win-job';
import { AGY_START_WAIT_MS, addAgyMcp, withAgyStart, writeAgyRules, type AgyMcpEntry, type AgyRules } from './agy-home';

type RecordValue = Record<string, unknown>;

/** Match the claude-cli.ts and Grok line limit. Fail if a line exceeds it before a newline. */
const MAX_LINE = 16 * 1024 * 1024;
/** Retain only this stderr tail. Also discard truncated leading fragments in failure diagnostics. */
export const AGY_STDERR_KEEP = 8 * 1024;
/** Extra wait before closing streams if close never arrives after descendant cleanup. */
const CLOSE_AFTER_REAP_MS = 2_000;

export interface AgyUsage { inputTokens: number; outputTokens: number; thinkingTokens: number; cacheReadTokens: number }
export interface AgyDenied { action: string; displayName: string }
export interface AgyResult { status: string; response: string; usage?: AgyUsage; denied: AgyDenied[]; error?: string }

/** Repeated events for a step share an ID. Count only the last usage per ID when totaling without a final result. */
export interface AgyStepUsage { id: string; usage: AgyUsage }

export type AgyEvent =
  | { kind: 'init'; conversationId?: string; model?: string; cwd?: string }
  | { kind: 'text'; delta: string; stepUsage?: AgyStepUsage }
  | { kind: 'tool'; id: string; name: string; target?: string; state: 'active' | 'done' | 'error' | 'other'; stepUsage?: AgyStepUsage }
  | { kind: 'usage'; stepUsage: AgyStepUsage | undefined; checkpoint?: AgyUsage }
  | { kind: 'result'; result: AgyResult };

/**
 * Map documented agy tool names to worker activity types. Samples include view_file and older versions included list_dir,
 * removed from the default tools in agy 1.2.7. Unverified command, write and web tool names fall through to other.
 */
const AGY_TOOL_KIND: Record<string, WorkerActivityKind> = { view_file: 'read', list_dir: 'list' };
export function agyActivityKind(name: string): WorkerActivityKind { return AGY_TOOL_KIND[name] ?? 'other'; }

function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}
function text(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined; }
function count(value: unknown): number { return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0; }

/** Search the top level, event key (e.g. agy 1.2.16 nests step_update, result and init under their names), step and data in order. */
function field(record: RecordValue, name: string): unknown {
  for (const holder of [record, object(record.step_update), object(record.result), object(record.init), object(record.step), object(record.data)]) {
    const value = holder?.[name];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

/** Pick a readable path, command or URL from the tool arguments. */
function targetOf(parameters: RecordValue | undefined): string | undefined {
  if (!parameters) return undefined;
  for (const key of ['AbsolutePath', 'absolute_path', 'path', 'file_path', 'target_file', 'TargetFile', 'CommandLine', 'command', 'Url', 'url', 'query', 'Query', 'pattern', 'Pattern']) {
    const value = parameters[key];
    if (typeof value === 'string' && value.trim()) return value.trim().split('\n')[0].slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
  }
  for (const value of Object.values(parameters)) if (typeof value === 'string' && value.trim()) return value.trim().split('\n')[0].slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
  return undefined;
}

function parseUsage(usage: RecordValue): AgyUsage {
  return { inputTokens: count(usage.input_tokens), outputTokens: count(usage.output_tokens), thinkingTokens: count(usage.thinking_tokens), cacheReadTokens: count(usage.cache_read_tokens) };
}

function parseResult(record: RecordValue): AgyResult {
  const usage = object(field(record, 'usage'));
  const denied: AgyDenied[] = [];
  const list = field(record, 'denied_actions');
  for (const item of Array.isArray(list) ? list : []) {
    const entry = object(item);
    if (!entry) continue;
    const action = text(entry.action) ?? '';
    const displayName = text(entry.display_name) ?? '';
    if (action || displayName) denied.push({ action: action.slice(0, 80).replace(/[\uD800-\uDBFF]$/, ''), displayName: displayName.slice(0, 120).replace(/[\uD800-\uDBFF]$/, '') });
    if (denied.length >= 50) break;
  }
  const error = field(record, 'error');
  return {
    status: text(field(record, 'status')) ?? '',
    response: text(field(record, 'response')) ?? '',
    ...(usage ? { usage: parseUsage(usage) } : {}),
    denied,
    ...(typeof error === 'string' ? { error } : object(error) ? { error: text(object(error)!.message) ?? JSON.stringify(error).slice(0, 500).replace(/[\uD800-\uDBFF]$/, '') } : {}),
  };
}

/** Parse one JSON line as an event. Return undefined for unknown lines or shapes. */
export function parseAgyLine(line: string): AgyEvent | undefined {
  let record: RecordValue | undefined;
  try { record = object(JSON.parse(line)); } catch { return undefined; }
  if (!record) return undefined;
  const kind = text(record.event) ?? text(record.type);
  if (kind === 'init') {
    return { kind: 'init', conversationId: text(field(record, 'conversation_id')), model: text(field(record, 'model')), cwd: text(field(record, 'cwd')) };
  }
  if (kind === 'result') return { kind: 'result', result: parseResult(record) };
  if (kind !== 'step_update') return undefined;
  const stepType = text(field(record, 'step_type'));
  const stepId = field(record, 'step_id') ?? field(record, 'id') ?? field(record, 'idx') ?? field(record, 'step_index');
  // Exclude unnumbered steps from worker totals. Compaction uses the single checkpoint's usage directly.
  const raw = object(field(record, 'usage'));
  const usage = raw && parseUsage(raw);
  const stepUsage = usage && stepId !== undefined ? { id: String(stepId).slice(0, 100), usage } : undefined;
  if (stepType === 'checkpoint' && usage && typeof raw?.input_tokens === 'number' && typeof raw.output_tokens === 'number') {
    return { kind: 'usage', stepUsage, checkpoint: usage };
  }
  if (stepType === 'agent_response') {
    const delta = text(field(record, 'text_delta'));
    if (delta) return { kind: 'text', delta, ...(stepUsage ? { stepUsage } : {}) };
    return stepUsage ? { kind: 'usage', stepUsage } : undefined;
  }
  const info = object(field(record, 'tool_info'));
  const name = text(field(record, 'tool_name')) ?? text(info?.tool_name) ?? text(info?.name);
  if (stepType !== 'tool' && !name) return stepUsage ? { kind: 'usage', stepUsage } : undefined;
  if (!name) return stepUsage ? { kind: 'usage', stepUsage } : undefined;
  const parameters = object(info?.parameters) ?? object(field(record, 'parameters'));
  const state = String(field(record, 'state') ?? '').toUpperCase();
  const target = name === 'call_mcp_tool' ? [text(parameters?.ServerName)?.replace(/_\d+_[0-9a-f]{8}$/, ''), text(parameters?.ToolName)].filter(Boolean).join('.') : targetOf(parameters);
  return { kind: 'tool', id: stepId !== undefined ? String(stepId).slice(0, 100) : `${name}:${target ?? ''}`, name, ...(target ? { target } : {}),
    state: state === 'ACTIVE' ? 'active' : state === 'DONE' ? 'done' : state === 'ERROR' ? 'error' : 'other', ...(stepUsage ? { stepUsage } : {}) };
}

/** Feed chunks and call onEvent for each complete line. Set overflow if a line exceeds the limit. */
export function createAgyParser(onEvent: (event: AgyEvent) => void): { push(chunk: string): void; end(): void; readonly overflow: boolean } {
  let buffer = '';
  let overflow = false;
  const handle = (raw: string) => {
    const line = raw.trim();
    if (!line) return;
    const event = parseAgyLine(line);
    if (event) onEvent(event);
  };
  return {
    push(chunk) {
      if (overflow) return;
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, index); buffer = buffer.slice(index + 1); handle(line); }
      if (buffer.length > MAX_LINE) { overflow = true; buffer = ''; }
    },
    end() { if (!overflow) handle(buffer); buffer = ''; },
    get overflow() { return overflow; },
  };
}

/** Format denied actions for display, keeping agy's names for unknown actions. */
function deniedName(item: AgyDenied, language: UiLanguage): string {
  const key = `${item.action} ${item.displayName}`.toLowerCase();
  if (/write|edit|create|replace/.test(key)) return wireLocal(wire('wireExtra.agy.denied.write'), '파일 쓰기', language);
  if (/command|shell|bash|terminal/.test(key)) return wireLocal(wire('wireExtra.agy.denied.command'), '명령 실행', language);
  if (/read_url|fetch|browse/.test(key)) return wireLocal(wire('wireExtra.agy.denied.url'), '주소 읽기', language);
  if (/read|view|list|grep|search/.test(key)) return wireLocal(wire('wireExtra.agy.denied.read'), '파일 읽기', language);
  if (/mcp/.test(key)) return wireLocal(wire('wireExtra.agy.denied.mcp'), 'MCP 도구', language);
  return (item.displayName || item.action).slice(0, 60).replace(/[\uD800-\uDBFF]$/, '');
}

/** Append denials in the run's instructionLanguage since they become part of the reply. Return empty text if absent. Never assume denied_actions succeeded. */
export function deniedNote(denied: AgyDenied[], language: UiLanguage): string {
  const names = [...new Set(denied.map(item => deniedName(item, language)).filter(Boolean))];
  return names.length ? wireLocal(wire('wireExtra.agy.deniedNote', { names: names.join(', ') }), `agy 가 허용받지 못한 동작: ${names.join(', ')}`, language) : '';
}

export interface AgyLaunch {
  binary: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  home: string;
  rules: AgyRules;
  prepareHooks?(): Promise<{ env: NodeJS.ProcessEnv; rules: AgyRules } | undefined>;
  /** Add this run's MCP entries to mcp_config.json before launch. The caller that opened the gateway calls removeAgyMcp after the run. */
  mcp?: AgyMcpEntry[];
  signal?: AbortSignal;
  /** Report PID and start time (ms) immediately after spawn, before init. */
  onSpawn?(pid: number, startedAt: number): void;
  onEvent(event: AgyEvent): void;
}

export interface AgyOutcome {
  result?: AgyResult;
  exitCode: number | null;
  /** Termination signal, if any. The exit code is then null. */
  signal?: NodeJS.Signals | null;
  stderr: string;
  /** Launch or output failure, such as a missing executable or oversized line. */
  failure?: Error;
  /** terminateProcessTree.reaped is true for verified Windows cleanup, false for failed verification or surviving descendants, null if unchecked (macOS/Linux send signals only), and absent if launch failed before cleanup. */
  treeReaped?: boolean | null;
}

export interface AgyRun {
  pid?: number;
  startedAt: number;
  startId: Promise<StartId>;
  /** Check start time and terminate this process tree. Callers may ignore the returned reaped result. */
  stop(): Promise<TerminateResult>;
  done: Promise<AgyOutcome>;
}

/**
 * Serialize rule writes and launches per HOME. Start agy and wait for init, exit or failure.
 * Kill the process and throw if init takes over 60 seconds. run.done settles on process exit.
 */
export function launchAgy(launch: AgyLaunch): Promise<AgyRun> {
  const aborted = () => Object.assign(new Error('agy 시작 전에 중지했습니다.'), { name: 'AbortError', i18n: wire('wireEngine.agy.startAborted') });
  return withAgyStart(launch.home, launch.signal, async section => {
    if (launch.signal?.aborted) throw aborted();
    const hooks = await launch.prepareHooks?.();
    const env = { ...launch.env };
    for (const key of Object.keys(env)) {
      if (/^(LAIR_AGY_(HOOK|STEER)_|ELECTRON_RUN_AS_NODE$)/i.test(key)) delete env[key];
    }
    if (hooks) Object.assign(env, hooks.env);
    await writeAgyRules(launch.home, hooks?.rules ?? launch.rules);
    if (launch.mcp?.length) await addAgyMcp(launch.home, launch.mcp);
    // Skip launch if cancelled while writing rules. The next launch overwrites them.
    if (launch.signal?.aborted) throw aborted();
    return new Promise<AgyRun>((resolveRun, rejectRun) => {
      let child;
      try {
        child = spawnEngine('agy', launch.binary, launch.args, {
          cwd: launch.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true,
        });
      } catch (error) { rejectRun(error instanceof Error ? error : new Error(String(error))); return; }
      const startedAt = Date.now();
      if (child.pid) { try { launch.onSpawn?.(child.pid, startedAt); } catch { /* Ignore notification failures. */ } }
      // Immediately attach the process and descendants to a Windows job object. Log failures and fall back to taskkill. No effect on macOS/Linux.
      attachWindowsJob(child);
      const startId = captureStartId(child.pid);
      // Track descendants on macOS/Linux even when shell tools start separate process groups. terminateProcessTree stops tracking after cleanup.
      const trackKey = trackWorkerRun('agy', child.pid);
      // Save the first stop cleanup result for outcome.treeReaped. On normal exit, clean up once at close.
      let reaping: Promise<TerminateResult> | undefined;
      const stop = () => { const stopping = terminateProcessTree(child.pid, { graceMs: 1_500, startId, trackKey, owned: () => child.exitCode === null && child.signalCode === null }); reaping ??= stopping; return stopping; };
      let stderr = '';
      let failure: Error | undefined;
      let result: AgyResult | undefined;
      let started = false;
      // Startup ends on init (markStarted) or pre-init termination (close or error). On timeout, wait for confirmed exit.
      const markStarted = () => { section.finish(); if (started) return; started = true; clearTimeout(startTimer); resolveRun(run); };
      const parser = createAgyParser(event => {
        if (event.kind === 'init') markStarted();
        else if (event.kind === 'result') result = event.result;
        launch.onEvent(event);
      });
      const done = new Promise<AgyOutcome>(settle => {
        child.once('error', error => { failure = new WireError(wire('wireEngine.agy.launchFailed', { reason: error.message }), `agy 를 실행하지 못했습니다. ${error.message}`); markStarted(); settle({ exitCode: null, stderr, failure }); });
        let finished = false;
        const finish = (code: number | null) => {
          if (finished) return;
          finished = true;
          parser.end();
          if (parser.overflow && !failure) failure = new WireError(wire('wireEngine.agy.lineTooLong'), 'agy 가 너무 긴 한 줄을 보냈습니다.');
          markStarted();
          // Reap leftover descendants such as test servers even on normal worker exit via process groups or Windows jobs. terminateProcessTree checks start time.
          if (child.pid) reaping ??= terminateProcessTree(child.pid, { graceMs: 1_500, startId, trackKey, owned: () => child.exitCode === null && child.signalCode === null });
          void (reaping ?? Promise.resolve(undefined)).then(cleanup => {
            settle({ ...(result ? { result } : {}), exitCode: code, signal: child.signalCode, stderr, ...(failure ? { failure } : {}), ...(cleanup ? { treeReaped: cleanup.reaped } : {}) });
          });
        };
        // Start cleanup at exit because descendants holding stdout or stderr can block close. Return after close or a short timeout.
        let closed = false;
        let onClosed = () => {};
        child.once('exit', code => {
          if (finished) return;
          if (child.pid) reaping ??= terminateProcessTree(child.pid, { graceMs: 1_500, startId, trackKey, owned: () => child.exitCode === null && child.signalCode === null });
          void (reaping ?? Promise.resolve(undefined)).then(async () => {
            if (!closed) {
              const timer = new Promise<void>(resolve => { const handle = setTimeout(resolve, CLOSE_AFTER_REAP_MS); handle.unref(); });
              await Promise.race([new Promise<void>(resolve => { onClosed = resolve; }), timer]);
            }
            if (finished) return;
            // If close still hasn't arrived after cleanup, close streams and return. Pending output may be lost.
            if (!closed) { try { child.stdout.destroy(); child.stderr.destroy(); } catch { /* Already closed. */ } }
            finish(code);
          });
        });
        child.once('close', code => { closed = true; onClosed(); finish(code); });
      });
      const run: AgyRun = { pid: child.pid, startedAt, startId, stop, done };
      const startTimer = setTimeout(() => {
        if (started) return;
        started = true;
        stop();
        section.finish(done);
        rejectRun(new WireError(wire('wireEngine.agy.startTimeout', { seconds: Math.round(AGY_START_WAIT_MS / 1000) }), `agy 가 ${Math.round(AGY_START_WAIT_MS / 1000)}초 안에 시작하지 않아 멈췄습니다.`));
      }, AGY_START_WAIT_MS);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        try { parser.push(chunk); } catch (error) { failure = error instanceof Error ? error : new Error(String(error)); stop(); }
        if (parser.overflow) { failure ??= new WireError(wire('wireEngine.agy.lineTooLong'), 'agy 가 너무 긴 한 줄을 보냈습니다.'); stop(); }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-AGY_STDERR_KEEP); });
      const onAbort = () => stop();
      if (launch.signal?.aborted) onAbort();
      else {
        launch.signal?.addEventListener('abort', onAbort, { once: true });
        void done.then(() => launch.signal?.removeEventListener('abort', onAbort));
      }
    });
  });
}
