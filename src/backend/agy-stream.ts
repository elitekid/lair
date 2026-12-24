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
import { agyReader } from './engine-rpc-native';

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
      const parser = agyReader(MAX_LINE, event => {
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
      child.stdout.on('data', (chunk: Buffer) => {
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
