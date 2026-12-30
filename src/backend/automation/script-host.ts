// Task script host.
// Use the local command shell and environment. Exchange JSON lines over stdio. Limit idle time only, with no overall timeout.
// native/checkpoints/script.pruv runs the command and moves the bytes. This module handles the lines.
// Keep raw commands, fill values and stderr out of logs.
import { SITE_DATA_KINDS } from '../../shared/browser-site-data';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TASK_FETCH_METHODS, TASK_FETCH_READS, TASK_NATIVE_LIMITS, TASK_READ_LIMITS, TASK_SELECTOR_MAX, TASK_TAB_EVENTS_MAX, type TaskNativeOp, type TaskOp, type TaskOpResult, type TaskTabEvent } from '../../shared/automation-ops';
import { TASK_EVENT_LIMITS, TASK_TRACE_STEPS, type DryRunStep, type ScriptResult, type TaskEventData, type TaskEventsView, type TaskNeed, type TaskProgress } from '../../shared/task-actions';
import { redact } from '../diagnostics';
import { redactProviderKeys } from '../provider-accounts';
import { clippedTaskOutput } from '../schedules';
import type { EffectActor } from '../store-automation';
import type { Stop } from '../github-native';
import { SCRIPT_LINE, SCRIPT_MODE, SCRIPT_STEP, scriptNative, shellCall, type ScriptRules } from './command-native';
import { LATE_TIMER_MS } from './local-command';
import type { EffectIntent, TaskBrowser } from './action-types';

/** Stop and retry scripts exceeding this stdout line limit. */
const LINE_MAX = 256 * 1024;
/** Time between asking the command to stop and killing it. */
const KILL_GRACE_MS = 3000;
/** A reply ready this soon after its call goes out with the next read instead of interrupting it. */
const REPLY_WAIT_MS = 5;
/** On Windows, time to read what the exited shell had written before ending what it left running. */
const DRAIN_MS = 200;
/** Pause stdout at pending call or character limits until processing catches up. Apply the character limit to unread replies too. */
const PENDING_CALLS_MAX = 32;
const PENDING_CHARS_MAX = 1024 * 1024;
/** Retain only the stderr tail. Without a result, mask secrets in the last line for the note. */
const STDERR_MAX = 16 * 1024;
const STEP_MAX = 500;
const PROGRESS_NOTE_MAX = 500;
const JUDGE_TEXT_MAX = 4000;
/** Wait for voluntary exit after the result line. */
const EXIT_GRACE_MS = 5000;
/** Screenshots retained per task. */
const SHOT_KEEP = 50;
const RESULTS: readonly ScriptResult[] = ['unchanged', 'done', 'judge', 'human', 'retry'];
const PROGRESS = ['queue', 'session-expired', 'hold-expired', 'working'] as const;

export interface ScriptHostDeps {
  browser: TaskBrowser;
  intent: EffectIntent;
  /** Data directory for screenshots under <data>/automation/<task>/shots. */
  directory: string;
  env(): NodeJS.ProcessEnv;
  /**
   * task-events reads closed events and observation gaps since the cutoff, even in dry runs. Missing tasks return undefined.
   */
  taskEvents?(scheduleId: string, since: string): TaskEventsView | undefined;
}

export interface ScriptInput {
  scheduleId: string;
  /** Event ID used as runId in effect records. */
  eventId: string;
  command: string;
  cwd: string;
  idleSeconds: number;
  dryRun: boolean;
  /** First line {type:'event', ...} includes pushed data and lineage plus human responses (values). */
  first: { task: { id: string; name: string; url?: string };
    event: { id: string; at: string; attempts: number; data?: TaskEventData; values?: Record<string, string>; rootId?: string; depth?: number; resumed?: { by: 'person'; at: string } } };
  nativeScope?: string;
  capture?: ScriptCapture;
  signal: AbortSignal;
  progress(progress: TaskProgress): void;
}

/** Let the runner record collected steps even on exceptions. */
export interface ScriptCapture {
  recent: Array<DryRunStep & { n: number }>;
  evidence: { read?: { url: string; text?: string }; firstShot?: string; shot?: string };
}

export interface ScriptOutcome {
  result: ScriptResult;
  note?: string;
  /** Fields requested by a human result. */
  needs?: TaskNeed[];
  steps: DryRunStep[];
  recent?: ScriptCapture['recent'];
  timedOut?: true;
  evidence?: ScriptCapture['evidence'];
  /** Aborted by signal. Skip writing results. */
  aborted: boolean;
}

/** Reset active script idle timers after wake. */
const idleClocks = new Set<() => void>();
export function rearmScriptClocks(): void {
  for (const rearm of idleClocks) { try { rearm(); } catch { /* Isolate failures across runs */ } }
}

type Reply = { ok: true; value: unknown } | { ok: false; error: string; detail?: string; value?: unknown };
/** A call as native/checkpoints/script_calls.pruv checked it. id and op are the values the script sent. */
type Call = { id?: unknown; op?: unknown } & (
  | { verb: 'pass'; call: TaskOp; detail: string }
  | { verb: 'mutate'; call: TaskOp; action: string; target: string; detail: string; label?: string }
  | { verb: 'read'; call: TaskOp; detail: string }
  | { verb: 'screenshot' }
  | { verb: 'native'; call: TaskNativeOp; detail: string }
  /** The URL is resolved here. method is absent when unknown, and badHeaders and badBody mark values over the limits. */
  | { verb: 'fetch'; url?: string; method?: (typeof TASK_FETCH_METHODS)[number]; headers?: Record<string, string>; badHeaders?: true; body?: string; badBody?: true }
  | { verb: 'goto'; url?: string }
  | { verb: 'task-events'; target?: string; since?: string }
  /** detail contains the field name and expected format. step records the rejected call. */
  | { verb: 'invalid'; detail: string; step?: true }
  | { verb: 'unknown' }
);
/** Argument validation error. */
const invalid = (detail: string): Reply => ({ ok: false, error: 'invalid', detail });
/** Preserve value on desktop failures, including the match count for ambiguous. */
const failure = (result: TaskOpResult): Reply => ({ ok: false, error: result.error ?? 'failed', ...(result.value ? { value: result.value } : {}) });
/** Start of a detail text, without splitting a surrogate pair. */
const short = (value: string): string => value.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');

let rules: ScriptRules | undefined;
const scriptRules = (): ScriptRules => rules ??= {
  selectorMax: TASK_SELECTOR_MAX, selectors: TASK_READ_LIMITS.selectors, attrs: TASK_READ_LIMITS.attrs, attrMax: TASK_READ_LIMITS.attrMax,
  perSelector: TASK_READ_LIMITS.perSelector, offsetMax: Number.MAX_SAFE_INTEGER, coord: TASK_READ_LIMITS.coord, index: TASK_READ_LIMITS.index,
  label: TASK_READ_LIMITS.label, urlIncludes: TASK_READ_LIMITS.urlIncludes, expressionMax: TASK_READ_LIMITS.expressionMax, waitMs: TASK_READ_LIMITS.waitMs,
  headers: TASK_READ_LIMITS.headers, headerName: TASK_READ_LIMITS.headerName, headerValue: TASK_READ_LIMITS.headerValue, bodyMax: TASK_READ_LIMITS.bodyMax,
  titleIncludes: TASK_NATIVE_LIMITS.titleIncludes, includes: TASK_NATIVE_LIMITS.includes, accelerator: TASK_NATIVE_LIMITS.accelerator,
  needsMax: TASK_EVENT_LIMITS.needsMax, needNameMax: TASK_EVENT_LIMITS.needNameMax, needLabelMax: TASK_EVENT_LIMITS.needLabelMax,
  progressNoteMax: PROGRESS_NOTE_MAX, results: [...RESULTS], progress: [...PROGRESS], methods: [...TASK_FETCH_METHODS], siteKinds: [...SITE_DATA_KINDS],
};

export function runScript(deps: ScriptHostDeps, input: ScriptInput): Promise<ScriptOutcome> {
  return new Promise(resolve => {
    const { scheduleId, dryRun, signal } = input;
    const actor: EffectActor = { kind: 'task', scheduleId, runId: input.eventId };
    const steps: DryRunStep[] = [];
    const { recent, evidence }: ScriptCapture = input.capture ?? { recent: [], evidence: {} };
    let stepNumber = 0;
    let final: { result: ScriptResult; note?: string; needs?: TaskNeed[] } | undefined;
    let violation: string | undefined;
    let stderr = '';
    let stopped = false;
    let aborted = false;
    let settled = false;
    let inFlight = 0;
    let pendingChars = 0;
    let buffer = '';
    /** An unfinished line passed the limit. */
    let tooLong = false;
    /** Replies not passed to the native side yet, and bytes there that the command has not taken. */
    let outbox = '';
    let unread = 0;
    /** Holds the UTF-8 of the replies being sent. The send reads it in place, so one buffer serves the whole run. */
    let encoded: Buffer | undefined;
    let closeInput = false;
    let terminating = false;
    let exited = false;
    let closed = false;
    /** Ends a wait for output. The same one serves every wait until it has ended one. */
    let flag: Stop | undefined;
    let reading = false;
    /** Ends the wait for a reply before the next read. */
    let answered: (() => void) | undefined;
    /** Calls started since the last read. */
    let started = 0;
    let mode: number = SCRIPT_MODE.read;
    /** Interrupting the script also cancels active calls. */
    const cancel = new AbortController();
    let chain: Promise<void> = Promise.resolve();
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const idleMs = Math.max(1, input.idleSeconds) * 1000;
    const step = (entry: DryRunStep): void => {
      if (dryRun) {
        if (steps.length < STEP_MAX) steps.push(entry);
      } else {
        recent.push({ ...entry, n: ++stepNumber });
        if (recent.length > TASK_TRACE_STEPS) recent.shift();
      }
    };

    const finish = (outcome: Omit<ScriptOutcome, 'steps'>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer); clearTimeout(exitTimer); clearTimeout(drainTimer);
      idleClocks.delete(rearm);
      signal.removeEventListener('abort', onAbort);
      resolve({ ...outcome, steps, ...(!dryRun ? { evidence, recent } : {}) });
    };

    const win = process.platform === 'win32';
    const wake = (): void => {
      if (reading) { flag?.cancel(); flag = undefined; }
      answered?.();
    };
    const terminate = (): void => {
      stopped = true;
      clearTimeout(idleTimer);
      cancel.abort();
      buffer = '';
      outbox = '';
      // Avoid signaling an ended command again.
      if (closed) return;
      terminating = true;
      wake();
    };

    /** Decide after exit. Missing results or protocol violations trigger retry. */
    const decide = (): void => {
      if (aborted) { finish({ result: 'retry', aborted: true }); return; }
      if (violation) { finish({ result: 'retry', note: violation, aborted: false, ...(violation === 'idle' ? { timedOut: true as const } : {}) }); return; }
      if (final) { finish({ result: final.result, ...(final.note ? { note: final.note } : {}), ...(final.needs?.length ? { needs: final.needs } : {}), aborted: false }); return; }
      const tail = scriptNative.reason(redact(redactProviderKeys(stderr.trim())).text);
      finish({ result: 'retry', note: tail ? `no-result: ${tail}` : 'no-result', aborted: false });
    };
    /** Wait for accepted calls to finish or cancel so event handling and retries cannot overlap clicks. */
    const conclude = (): void => { void chain.then(decide, decide); };

    // Reset idle time on call or progress lines. Suspend timing during operations while the script awaits a reply.
    let deadline = 0;
    const onIdle = (): void => {
      idleTimer = undefined;
      if (settled || stopped || inFlight > 0) return;
      if (performance.now() - deadline > LATE_TIMER_MS) { rearm(); return; }
      violation = 'idle';
      terminate();
    };
    function rearm(): void {
      if (settled || stopped || final) return;
      clearTimeout(idleTimer);
      idleTimer = undefined;
      if (inFlight > 0) return;
      deadline = performance.now() + idleMs;
      idleTimer = setTimeout(onIdle, idleMs);
      idleTimer.unref();
    }
    idleClocks.add(rearm);

    function onAbort(): void {
      if (settled || aborted) return;
      aborted = true;
      terminate();
    }

    const send = (message: unknown): void => {
      if (stopped || closed) return;
      outbox += JSON.stringify(message) + '\n';
      wake();
    };

    /** Serialize tab operations via chain. Collect popup, download and stall events in the call's events reply. */
    const tabEvents: TaskTabEvent[] = [];
    const tabOp = async (...args: Parameters<typeof deps.browser.op>): Promise<TaskOpResult> => {
      const result = await deps.browser.op(...args);
      if (Array.isArray(result.events)) tabEvents.push(...result.events.slice(0, TASK_TAB_EVENTS_MAX));
      return result;
    };

    /** Record mutation effects as unknown before dispatch and update with the result. */
    const mutate = async (op: TaskOp, action: string, target: string, detail: string, dryRunSend = false, given?: string): Promise<Reply> => {
      if (dryRun && !input.first.task.url) {
        step({ op: op.op, detail, sent: false, ok: false });
        return { ok: false, error: 'not-found' };
      }
      if (dryRun && dryRunSend) return passThrough(op, detail);
      if (dryRun) { step({ op: op.op, detail, sent: false, ok: true }); return { ok: true, value: { sent: false, dryRun: true } }; }
      if (stopped) return { ok: false, error: 'closing' };
      const settle = deps.intent({ actor, action, target });
      let result: TaskOpResult;
      try { result = await tabOp(scheduleId, op, cancel.signal); }
      catch { result = { kind: 'task-op-result', callId: '', ok: false, error: 'failed', sent: 'unknown' }; }
      // Prefer the script label, then the visible element name from the tab. Never record entered values.
      settle(result.sent === true ? (result.ok ? 'done' : 'failed') : result.sent === false ? 'failed' : 'unknown', given ?? result.value?.label);
      step({ op: op.op, detail, sent: result.sent === true, ok: result.ok });
      return result.ok ? { ok: true, value: { ...result.value, sent: result.sent } } : failure(result);
    };

    /** Dispatch without logging effects for dry-run navigation, GET/HEAD requests and wait. */
    const passThrough = async (op: TaskOp, detail: string): Promise<Reply> => {
      if (stopped) return { ok: false, error: 'closing' };
      let result: TaskOpResult;
      try { result = await tabOp(scheduleId, op, cancel.signal); }
      catch { result = { kind: 'task-op-result', callId: '', ok: false, error: 'failed', sent: 'unknown' }; }
      step({ op: op.op, detail, sent: result.sent === true, ok: result.ok });
      return result.ok ? { ok: true, value: { ...result.value, sent: result.sent } } : failure(result);
    };

    const handle = async (call: Call): Promise<Reply> => {
      const rejected = (op: string, detail: string, raw = ''): Reply => { step({ op, detail: short(raw), sent: false, ok: false }); return invalid(detail); };
      // A known verb means op is its name.
      const op = call.op as string;
      if (call.verb === 'invalid') return call.step ? rejected(op, call.detail) : invalid(call.detail);
      if (call.verb === 'pass') return passThrough(call.call, call.detail);
      if (call.verb === 'mutate') return mutate(call.call, call.action, call.target, call.detail, false, call.label);
      if (call.verb === 'read') {
        const r = await tabOp(scheduleId, call.call, cancel.signal);
        step({ op: 'read', detail: call.detail, sent: false, ok: r.ok });
        if (!r.ok) return failure(r);
        if (r.value) evidence.read = { url: r.value.url, text: r.value.text?.slice(0, JUDGE_TEXT_MAX).replace(/[\uD800-\uDBFF]$/, '') };
        return { ok: true, value: r.value };
      }
      if (call.verb === 'screenshot') {
        const r = await tabOp(scheduleId, { op: 'screenshot' }, cancel.signal);
        if (!r.ok || !r.value?.png) { step({ op: 'screenshot', detail: '', sent: false, ok: false }); return { ok: false, error: r.error ?? 'failed' }; }
        const path = await saveShot(deps.directory, scheduleId, r.value.png);
        // Retain first and last screenshots as before and after evidence.
        evidence.firstShot ??= path;
        evidence.shot = path;
        step({ op: 'screenshot', detail: '', sent: false, ok: true });
        return { ok: true, value: { url: r.value.url, path } };
      }
      if (call.verb === 'fetch') {
        const url = resolved(call.url);
        const { method, headers, body } = call;
        if (!url || !method || call.badHeaders || call.badBody) {
          const L = TASK_READ_LIMITS;
          return rejected(op, !url ? 'fetch.url: http(s) URL up to 4000 chars expected'
            : !method ? `fetch.method: one of ${TASK_FETCH_METHODS.join(', ')} expected`
              : call.badHeaders ? `fetch.headers: object of up to ${L.headers} string values expected (name 1..${L.headerName} chars, value up to ${L.headerValue})`
                : `fetch.body: string up to ${L.bodyMax} chars expected`, call.url);
        }
        const request: TaskOp = { op: 'fetch', url: url.href, method, ...(headers ? { headers } : {}), ...(body !== undefined ? { body } : {}) };
        const detail = `${method} ${url.pathname}`.slice(0, 200);
        // Send GET and HEAD even during dry runs as reads without effect logging.
        if (TASK_FETCH_READS[method]) return dryRun && !input.first.task.url ? mutate(request, 'task-fetch', url.origin + url.pathname, detail) : passThrough(request, detail);
        return mutate(request, 'task-fetch', url.origin + url.pathname, detail);
      }
      if (call.verb === 'goto') {
        const url = resolved(call.url);
        if (!url) return rejected('goto', 'goto.url: http(s) URL up to 4000 chars expected', call.url);
        // Navigate during dry runs so subsequent steps can read the page.
        return mutate({ op: 'goto', url: url.href }, 'task-goto', url.origin + url.pathname, url.pathname.slice(0, 200), true);
      }
      if (call.verb === 'native') {
        const r = await tabOp(input.nativeScope ?? scheduleId, call.call, cancel.signal);
        step({ op, detail: call.detail, sent: false, ok: r.ok });
        if (!r.ok) return { ok: false, error: r.error ?? 'failed' };
        const { url: _url, ...value } = r.value ?? { url: '' };
        return { ok: true, value };
      }
      if (call.verb === 'task-events') {
        // Read another task's closed events and gaps even in dry runs. Scripts distinguish absence from missing coverage.
        const { target, since } = call;
        const at = since ? Date.parse(since) : NaN;
        if (!target || !Number.isFinite(at) || !deps.taskEvents) {
          return rejected('task-events', !target ? 'task-events.scheduleId: non-empty string up to 200 chars expected'
            : !Number.isFinite(at) ? 'task-events.since: date-time string expected' : 'task-events: not available');
        }
        const value = deps.taskEvents(target, new Date(at).toISOString());
        step({ op: 'task-events', detail: target.slice(0, 8), sent: false, ok: value !== undefined });
        return value ? { ok: true, value } : { ok: false, error: 'not-found' };
      }
      return { ok: false, error: 'unknown-op' };
    };
    /** An http(s) address from the script, relative to the origin of the task address. */
    const resolved = (raw: string | undefined): URL | undefined => {
      if (!raw) return undefined;
      try {
        const url = new URL(raw, input.first.task.url ? new URL(input.first.task.url).origin : undefined);
        return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined;
      } catch { return undefined; }
    };

    const onCall = (call: Call, chars: number): void => {
      inFlight++;
      started++;
      pendingChars += chars;
      rearm();
      chain = chain.then(async () => {
        // Suppress remaining calls after cancellation.
        if (stopped) return;
        let reply: Reply;
        try { reply = await handle(call); }
        catch (error) {
          if (typeof call.op === 'string') step({ op: call.op.slice(0, 40), detail: '', sent: false, ok: false });
          reply = { ok: false, error: error instanceof Error ? error.message.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') : 'failed' };
        }
        const events = tabEvents.splice(0);
        send({ type: 'reply', id: call.id, ...reply, ...(events.length ? { events: events.slice(-TASK_TAB_EVENTS_MAX) } : {}) });
      }).finally(() => {
        inFlight--; pendingChars -= chars; rearm(); pump();
        if (wantedMode() !== mode) wake();
      });
    };

    const onLine = (line: string): void => {
      if (!line.trim() || final || stopped) return;
      const { kind, value } = scriptNative.line(line, input.first.task.url ?? '', dryRun, scriptRules());
      if (kind === SCRIPT_LINE.call) { onCall(JSON.parse(value) as Call, line.length); return; }
      if (kind === SCRIPT_LINE.progress) {
        const { state, position, note } = JSON.parse(value) as TaskProgress;
        rearm();
        try {
          input.progress({ state, at: new Date().toISOString(), ...(Number.isFinite(position) ? { position } : {}), ...(note ? { note } : {}) });
        } catch { /* Progress failures cannot block execution */ }
        return;
      }
      if (kind === SCRIPT_LINE.invalidResult) { violation = 'invalid-result'; terminate(); return; }
      if (kind === SCRIPT_LINE.result) {
        // Human results may include needs: [{name,label}], already limited and without malformed entries.
        const message = JSON.parse(value) as { result: ScriptResult; note?: string; needs?: TaskNeed[] };
        const note = message.note === undefined ? undefined : clippedTaskOutput(message.note);
        // Stop accepting lines. Reply to earlier calls before closing stdin.
        final = { result: message.result, ...(note ? { note } : {}), ...(message.needs ? { needs: message.needs } : {}) };
        clearTimeout(idleTimer);
        void chain.then(() => {
          if (settled) return;
          closeInput = true;
          wake();
          exitTimer = setTimeout(terminate, EXIT_GRACE_MS);
          exitTimer.unref();
        });
      }
    };

    /** Check pending calls and unread replies against limits. */
    const full = (): boolean => inFlight >= PENDING_CALLS_MAX || pendingChars >= PENDING_CHARS_MAX
      || (!exited && unread + outbox.length >= PENDING_CHARS_MAX);

    /** Output is dropped after a result or a stop, and left in the pipe while the limits are reached. */
    const wantedMode = (): number => final || stopped ? SCRIPT_MODE.drop : full() ? SCRIPT_MODE.hold : SCRIPT_MODE.read;

    /** Process buffered lines up to the limit. */
    const pump = (): void => {
      if (settled) return;
      let index = buffer.indexOf('\n');
      while (index >= 0 && !stopped && !final && !full()) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.length > LINE_MAX) { violation = 'line-too-long'; terminate(); return; }
        onLine(line);
        index = buffer.indexOf('\n');
      }
      if (stopped || final) buffer = '';
      else if (index < 0 && tooLong) { violation = 'line-too-long'; terminate(); }
    };

    const run = scriptNative.create();
    /** Start the command, pass its output to pump and its replies back, then settle after it ends. */
    const drive = async (): Promise<void> => {
      let spawned = false;
      try { spawned = await scriptNative.start(run, scriptNative.flag(), shellCall(input.cwd, deps.env()), input.command); } catch { /* Reported as a spawn failure */ }
      if (!spawned) {
        violation ??= 'spawn';
        closed = true;
        conclude();
        return;
      }
      let drained = false;
      /** The shell exited on Windows while its output was held back. */
      let heldBack = false;
      while (!terminating && !drained) {
        // The script is likely waiting for the reply now.
        if (started && !outbox) await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, REPLY_WAIT_MS);
          answered = () => { clearTimeout(timer); answered = undefined; resolve(); };
        });
        answered = undefined;
        started = 0;
        if (terminating || drained) break;
        if (outbox) {
          const size = Buffer.byteLength(outbox);
          if (!encoded || encoded.length < size) encoded = Buffer.allocUnsafe(Math.max(size, 65536));
          encoded.write(outbox);
          unread = scriptNative.send(run, encoded.subarray(0, size));
          outbox = '';
          // The write may leave room under the limit, and no other event would handle the lines held back.
          pump();
          if (terminating) break;
        }
        mode = wantedMode();
        // Count the drain time only while the output is being read.
        if (mode === SCRIPT_MODE.hold) { clearTimeout(drainTimer); drainTimer = undefined; }
        else if (heldBack) drainTimer ??= setTimeout(() => { drained = true; wake(); }, DRAIN_MS);
        const current = flag ??= scriptNative.flag();
        reading = true;
        const step = await scriptNative.next(run, current, mode, closeInput);
        reading = false;
        unread = step.pending;
        if (!final && !stopped) buffer += step.text;
        if (step.kind === SCRIPT_STEP.end) break;
        if (step.kind === SCRIPT_STEP.long) tooLong = true;
        if (step.kind === SCRIPT_STEP.held) {
          exited = true;
          // Windows ends the descendants with the shell. macOS and Linux keep reading what they write.
          if (win) { if (mode !== SCRIPT_MODE.hold) break; heldBack = true; }
        }
        pump();
      }
      closed = true;
      exited = true;
      const { err, rest } = await scriptNative.end(run, terminating ? KILL_GRACE_MS : 0);
      stderr = err.slice(-STDERR_MAX).replace(/^[\uDC00-\uDFFF]/, '');
      if (!final && !stopped) buffer += rest;
      // Finish processing lines buffered while reads were held back.
      while (!final && !stopped && buffer.includes('\n')) { await chain; pump(); }
      if (buffer.trim() && !final && !violation && !stopped) onLine(buffer);
      buffer = '';
      // Skip unstarted calls after exit without a result.
      if (!final) { stopped = true; clearTimeout(idleTimer); }
      conclude();
    };

    if (signal.aborted) onAbort();
    else {
      signal.addEventListener('abort', onAbort, { once: true });
      send({ ...input.first, type: 'event', dryRun });
      rearm();
    }
    // A failure here ends the run like an exit without a result.
    void drive().catch(() => {
      stopped = true;
      cancel.abort();
      void Promise.resolve().then(() => scriptNative.end(run, KILL_GRACE_MS)).catch(() => undefined);
      conclude();
    });
  });
}

/** Save a screenshot in the task directory and return its absolute path. Keep the latest SHOT_KEEP per task. removeFolder in samples.ts deletes them with samples. */
async function saveShot(directory: string, scheduleId: string, png: string): Promise<string> {
  const folder = join(directory, 'automation', scheduleId, 'shots');
  await mkdir(folder, { recursive: true });
  const path = join(folder, `${Date.now()}-${randomUUID()}.png`);
  await writeFile(path, Buffer.from(png, 'base64'), { flag: 'wx' });
  try {
    const names = (await readdir(folder)).filter(name => name.endsWith('.png'));
    if (names.length > SHOT_KEEP) {
      const dated = await Promise.all(names.map(async name => ({ name, at: (await stat(join(folder, name)).catch(() => undefined))?.mtimeMs ?? 0 })));
      dated.sort((x, y) => x.at - y.at);
      for (const old of dated.slice(0, dated.length - SHOT_KEEP)) await unlink(join(folder, old.name)).catch(() => undefined);
    }
  } catch { /* Retry cleanup on the next screenshot */ }
  return path;
}

/** Read one trace screenshot as an image URL. Accept only saveShot filenames and return undefined for deleted files.
 * Propagate other errors such as permission failures so the UI retries on expansion without caching a deletion. */
export async function readShot(directory: string, scheduleId: string, name: string): Promise<string | undefined> {
  if (!/^\d{1,16}-[0-9a-f-]{36}\.png$/.test(name)) return undefined;
  const png = await readFile(join(directory, 'automation', scheduleId, 'shots', name)).catch((error: NodeJS.ErrnoException) => {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  });
  return png ? `data:image/png;base64,${png.toString('base64')}` : undefined;
}
