// Task script host.
// Use the local command shell and environment. Exchange JSON lines over stdio. Limit idle time only, with no overall timeout.
// native/checkpoints/script.pruv runs the command and moves the bytes. This module handles the lines.
// Keep raw commands, fill values and stderr out of logs.
import { SITE_DATA_KINDS } from '../../shared/browser-site-data';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TASK_FETCH_METHODS, TASK_FETCH_READS, TASK_NATIVE_LIMITS, TASK_READ_LIMITS, TASK_SELECTOR_MAX, TASK_TAB_EVENTS_MAX, type TaskOp, type TaskOpResult, type TaskTabEvent } from '../../shared/automation-ops';
import { TASK_EVENT_LIMITS, TASK_TRACE_STEPS, type DryRunStep, type ScriptResult, type TaskEventData, type TaskEventsView, type TaskNeed, type TaskProgress } from '../../shared/task-actions';
import { redact } from '../diagnostics';
import { redactProviderKeys } from '../provider-accounts';
import { clippedTaskOutput } from '../schedules';
import type { EffectActor } from '../store-automation';
import type { Stop } from '../github-native';
import { SCRIPT_MODE, SCRIPT_STEP, scriptNative, shellCall } from './command-native';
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

type Call = { id: unknown; op: unknown; args: unknown };
type Reply = { ok: true; value: unknown } | { ok: false; error: string; detail?: string; value?: unknown };
const text = (value: unknown, max = 2000): string | undefined => typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;
/** Argument validation error. detail contains the field name and expected format. */
const invalid = (detail: string): Reply => ({ ok: false, error: 'invalid', detail });
/** Expected text field format for detail. */
const wanted = (field: string, max: number): string => `${field}: non-empty string up to ${max} chars expected`;
/** Preserve value on desktop failures, including the match count for ambiguous. */
const failure = (result: TaskOpResult): Reply => ({ ok: false, error: result.error ?? 'failed', ...(result.value ? { value: result.value } : {}) });
/**
 * Diagnose exits without a result line. Node appends version and stack lines after errors.
 * Prefer the last error-like line, falling back to the last line excluding such trailers.
 * Append the first at path:line:column, Python File location or fallback path:line, skipping node: internals.
 */
function stderrReason(text: string): string | undefined {
  const all = text.split('\n').map(line => line.trim()).filter(line => line && !/^Node\.js v\d/.test(line) && !/^\^+$/.test(line));
  const lines = all.filter(line => !/^at\s/.test(line));
  const pick = [...lines].reverse().find(line => /error|not found|cannot find|no such file|denied|enoent|eacces|exception/i.test(line)) ?? lines.at(-1);
  const place = all.find(line => /^at\s.*[^\s:]:\d+:\d+\)?$/.test(line) && !/node:/.test(line))
    // The last Python File "path", line N entry is the innermost frame.
    ?? [...lines].reverse().find(line => /^File ".+", line \d+/.test(line))
    ?? lines.find(line => !line.startsWith('node:') && /\.(?:[cm]?[jt]s|py|sh|rb|ps1):\d+(?::\d+)?$/.test(line));
  // Shorten both lines separately. Trim long paths from the front to preserve line and column.
  const joined = [pick?.slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''), place === pick ? undefined : place?.slice(-199).replace(/^[\uDC00-\uDFFF]/, '')].filter(Boolean).join(' ');
  return joined || undefined;
}

/** Integer from 0 through max. Return undefined if absent and null if invalid. */
const whole = (value: unknown, max: number): number | undefined | null => value === undefined ? undefined
  : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null;

/** Keep valid needs fields up to the limit, taking only the first occurrence of each name. */
function needsOf(raw: unknown): TaskNeed[] {
  if (!Array.isArray(raw)) return [];
  const out = new Map<string, TaskNeed>();
  for (const item of raw) {
    if (out.size >= TASK_EVENT_LIMITS.needsMax) break;
    const entry = item && typeof item === 'object' ? item as Record<string, unknown> : {};
    const name = text(entry.name, TASK_EVENT_LIMITS.needNameMax);
    if (!name || out.has(name)) continue;
    const label = typeof entry.label === 'string' ? entry.label.slice(0, TASK_EVENT_LIMITS.needLabelMax).replace(/[\uD800-\uDBFF]$/, '') : name;
    out.set(name, { name, label });
  }
  return [...out.values()];
}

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
      const tail = stderrReason(redact(redactProviderKeys(stderr.trim())).text);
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
      const a = (call.args && typeof call.args === 'object' ? call.args : {}) as Record<string, unknown>;
      const op = call.op;
      if (op === 'cookies') return passThrough({ op }, '');
      if (op === 'clear-site-data') {
        const kinds = a.kinds;
        if (kinds !== undefined && (!Array.isArray(kinds) || !kinds.every(kind => SITE_DATA_KINDS.includes(kind)))) return invalid('clear-site-data.kinds: array of cookies, storage or cache expected');
        return mutate({ op, ...(kinds !== undefined ? { kinds } : {}) }, 'task-clear-site-data', input.first.task.url ?? '', kinds?.join(', ') ?? 'all');
      }
      if (op === 'read') {
        const L = TASK_READ_LIMITS;
        const strings = (v: unknown, max: number, count: number) => Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && s.length > 0 && s.length <= max).slice(0, count) : undefined;
        const selectors = strings(a.selectors, TASK_SELECTOR_MAX, L.selectors);
        const attrs = strings(a.attrs, L.attrMax, L.attrs);
        const offset = whole(a.offset, Number.MAX_SAFE_INTEGER);
        const limit = whole(a.limit, L.perSelector);
        if (offset === null || limit === null) {
          step({ op: 'read', detail: '', sent: false, ok: false });
          return invalid(offset === null ? 'read.offset: integer >= 0 expected' : `read.limit: integer 0..${L.perSelector} expected`);
        }
        const r = await tabOp(scheduleId, { op: 'read', ...(selectors?.length ? { selectors } : {}), text: a.text !== false,
          ...(attrs?.length ? { attrs } : {}), ...(offset !== undefined ? { offset } : {}), ...(limit !== undefined ? { limit } : {}) }, cancel.signal);
        step({ op: 'read', detail: selectors?.join(', ').slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') ?? '', sent: false, ok: r.ok });
        if (!r.ok) return failure(r);
        if (r.value) evidence.read = { url: r.value.url, text: r.value.text?.slice(0, JUDGE_TEXT_MAX).replace(/[\uD800-\uDBFF]$/, '') };
        return { ok: true, value: r.value };
      }
      if (op === 'screenshot') {
        const r = await tabOp(scheduleId, { op: 'screenshot' }, cancel.signal);
        if (!r.ok || !r.value?.png) { step({ op: 'screenshot', detail: '', sent: false, ok: false }); return { ok: false, error: r.error ?? 'failed' }; }
        const path = await saveShot(deps.directory, scheduleId, r.value.png);
        // Retain first and last screenshots as before and after evidence.
        evidence.firstShot ??= path;
        evidence.shot = path;
        step({ op: 'screenshot', detail: '', sent: false, ok: true });
        return { ok: true, value: { url: r.value.url, path } };
      }
      if (op === 'click' && a.selector === undefined && (a.x !== undefined || a.y !== undefined)) {
        const x = whole(a.x, TASK_READ_LIMITS.coord), y = whole(a.y, TASK_READ_LIMITS.coord);
        if (x === null || x === undefined || y === null || y === undefined) return invalid(`click.x, click.y: integers 0..${TASK_READ_LIMITS.coord} expected (screenshot pixels)`);
        return mutate({ op: 'click', x, y }, 'task-click', `${x},${y}`, `(${x}, ${y})`, false, text(a.label, TASK_READ_LIMITS.label));
      }
      if (op === 'click') {
        const selector = text(a.selector, TASK_SELECTOR_MAX);
        const index = a.index === -1 ? -1 : whole(a.index, TASK_READ_LIMITS.index);
        if (!selector) return invalid(wanted('click.selector', TASK_SELECTOR_MAX));
        if (index === null) return invalid(`click.index: integer >= -1 expected (max ${TASK_READ_LIMITS.index})`);
        return mutate({ op: 'click', selector, ...(index !== undefined ? { index } : {}) }, 'task-click', selector, (index ? `${selector} [${index}]` : selector).slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''), false, text(a.label, TASK_READ_LIMITS.label));
      }
      if (op === 'wait') {
        const L = TASK_READ_LIMITS;
        const fields = [['selector', TASK_SELECTOR_MAX], ['urlIncludes', L.urlIncludes], ['expression', L.expressionMax]] as const;
        const given = fields.filter(([field]) => a[field] !== undefined);
        const only = given.length === 1 ? given[0] : undefined;
        const field = only?.[0];
        const max = only?.[1];
        const condition = field ? text(a[field], max) : undefined;
        const timeoutMs = a.timeoutMs === undefined ? L.waitMs : whole(a.timeoutMs, L.waitMs);
        if (!field || !condition || !timeoutMs) {
          step({ op, detail: '', sent: false, ok: false });
          return invalid(!field ? 'wait: exactly one of selector, urlIncludes, expression expected'
            : !condition ? wanted(`wait.${field}`, max!) : `wait.timeoutMs: integer 1..${L.waitMs} expected`);
        }
        const call: TaskOp = { op: 'wait', [field]: condition, timeoutMs };
        const detail = condition.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
        // Selectors and URLs are reads even in dry runs. Expressions can mutate the page, so log effects like evaluate and skip them in dry runs.
        if (field === 'expression' || (dryRun && !input.first.task.url)) return mutate(call, 'task-wait', detail, detail);
        return passThrough(call, detail);
      }
      if (op === 'evaluate') {
        const expression = text(a.expression, TASK_READ_LIMITS.expressionMax);
        if (!expression) { step({ op, detail: '', sent: false, ok: false }); return invalid(wanted('evaluate.expression', TASK_READ_LIMITS.expressionMax)); }
        const detail = expression.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
        return mutate({ op: 'evaluate', expression }, 'task-evaluate', detail, detail);
      }
      if (op === 'fetch') {
        const L = TASK_READ_LIMITS;
        const raw = text(a.url, 4000);
        let url: URL | undefined;
        try { url = raw ? new URL(raw, input.first.task.url ? new URL(input.first.task.url).origin : undefined) : undefined; } catch { url = undefined; }
        const method = a.method === undefined ? 'GET' : (TASK_FETCH_METHODS as readonly unknown[]).includes(a.method) ? a.method as (typeof TASK_FETCH_METHODS)[number] : undefined;
        const headers = a.headers === undefined ? undefined : a.headers && typeof a.headers === 'object' && !Array.isArray(a.headers)
          && Object.keys(a.headers).length <= L.headers && Object.entries(a.headers).every(([k, v]) => k.length > 0 && k.length <= L.headerName && typeof v === 'string' && v.length <= L.headerValue)
          ? a.headers as Record<string, string> : null;
        const body = a.body === undefined ? undefined : typeof a.body === 'string' && a.body.length <= L.bodyMax ? a.body : null;
        if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || !method || headers === null || body === null) {
          step({ op, detail: raw?.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') ?? '', sent: false, ok: false });
          return invalid(!url || (url.protocol !== 'http:' && url.protocol !== 'https:') ? 'fetch.url: http(s) URL up to 4000 chars expected'
            : !method ? `fetch.method: one of ${TASK_FETCH_METHODS.join(', ')} expected`
              : headers === null ? `fetch.headers: object of up to ${L.headers} string values expected (name 1..${L.headerName} chars, value up to ${L.headerValue})`
                : `fetch.body: string up to ${L.bodyMax} chars expected`);
        }
        const call: TaskOp = { op: 'fetch', url: url.href, method, ...(headers ? { headers } : {}), ...(body !== undefined ? { body } : {}) };
        const detail = `${method} ${url.pathname}`.slice(0, 200);
        // Send GET and HEAD even during dry runs as reads without effect logging.
        if (TASK_FETCH_READS[method]) return dryRun && !input.first.task.url ? mutate(call, 'task-fetch', url.origin + url.pathname, detail) : passThrough(call, detail);
        return mutate(call, 'task-fetch', url.origin + url.pathname, detail);
      }
      if (op === 'fill') {
        const selector = text(a.selector, TASK_SELECTOR_MAX);
        if (!selector) return invalid(wanted('fill.selector', TASK_SELECTOR_MAX));
        if (typeof a.value !== 'string' || a.value.length > 10_000) return invalid('fill.value: string up to 10000 chars expected');
        return mutate({ op: 'fill', selector, value: a.value }, 'task-fill', selector, selector.slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''), false, text(a.label, TASK_READ_LIMITS.label));
      }
      if (op === 'press') {
        const key = text(a.key, 40);
        if (!key) return invalid(wanted('press.key', 40));
        return mutate({ op: 'press', key }, 'task-press', key, key);
      }
      if (op === 'goto') {
        const raw = text(a.url, 4000);
        let url: URL | undefined;
        try {
          const base = input.first.task.url ? new URL(input.first.task.url).origin : undefined;
          url = raw ? new URL(raw, base) : undefined;
        } catch { url = undefined; }
        if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) { step({ op: 'goto', detail: raw?.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') ?? '', sent: false, ok: false }); return invalid('goto.url: http(s) URL up to 4000 chars expected'); }
        // Navigate during dry runs so subsequent steps can read the page.
        return mutate({ op: 'goto', url: url.href }, 'task-goto', url.origin + url.pathname, url.pathname.slice(0, 200), true);
      }
      if (op === 'windows' || op === 'clipboard' || op === 'hotkey') {
        const limits = TASK_NATIVE_LIMITS;
        // Report removed app conditions in older scripts as invalid to avoid silently broadening the search.
        const native: TaskOp | undefined = op === 'windows' ? (a.app === undefined && text(a.titleIncludes, limits.titleIncludes) ? { op, titleIncludes: a.titleIncludes as string } : undefined)
          : op === 'clipboard' ? (a.includes === undefined || text(a.includes, limits.includes) ? { op, ...(a.includes !== undefined ? { includes: a.includes as string } : {}) } : undefined)
            : text(a.accelerator, limits.accelerator) ? { op, accelerator: a.accelerator as string } : undefined;
        if (!native) {
          step({ op, detail: '', sent: false, ok: false });
          return invalid(op === 'windows' ? (a.app !== undefined ? 'windows.app: not supported, use titleIncludes' : wanted('windows.titleIncludes', limits.titleIncludes))
            : op === 'clipboard' ? wanted('clipboard.includes', limits.includes) : wanted('hotkey.accelerator', limits.accelerator));
        }
        const r = await tabOp(input.nativeScope ?? scheduleId, native, cancel.signal);
        step({ op, detail: op === 'windows' ? (a.titleIncludes as string).slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') : op === 'hotkey' ? (a.accelerator as string) : '', sent: false, ok: r.ok });
        if (!r.ok) return { ok: false, error: r.error ?? 'failed' };
        const { url: _url, ...value } = r.value ?? { url: '' };
        return { ok: true, value };
      }
      if (op === 'task-events') {
        // Read another task's closed events and gaps even in dry runs. Scripts distinguish absence from missing coverage.
        const target = text(a.scheduleId, 200);
        const since = text(a.since, 64);
        if (!target || !since || !Number.isFinite(Date.parse(since)) || !deps.taskEvents) {
          step({ op: 'task-events', detail: '', sent: false, ok: false });
          return invalid(!target ? wanted('task-events.scheduleId', 200) : !since || !Number.isFinite(Date.parse(since)) ? 'task-events.since: date-time string expected' : 'task-events: not available');
        }
        const value = deps.taskEvents(target, new Date(Date.parse(since)).toISOString());
        step({ op: 'task-events', detail: target.slice(0, 8), sent: false, ok: value !== undefined });
        return value ? { ok: true, value } : { ok: false, error: 'not-found' };
      }
      return { ok: false, error: 'unknown-op' };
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
      let message: Record<string, unknown>;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (!parsed || typeof parsed !== 'object') return;
        message = parsed as Record<string, unknown>;
      } catch { return; }
      if (message.type === 'call') { onCall({ id: message.id, op: message.op, args: message.args }, line.length); return; }
      if (message.type === 'progress') {
        const state = PROGRESS.find(value => value === message.state);
        if (!state) return;
        rearm();
        try {
          input.progress({ state, at: new Date().toISOString(),
            ...(typeof message.position === 'number' && Number.isFinite(message.position) ? { position: message.position } : {}),
            ...(text(message.note, PROGRESS_NOTE_MAX) ? { note: message.note as string } : {}) });
        } catch { /* Progress failures cannot block execution */ }
        return;
      }
      if (message.type === 'result') {
        const result = RESULTS.find(value => value === message.result);
        if (!result) { violation = 'invalid-result'; terminate(); return; }
        const note = typeof message.note === 'string' ? clippedTaskOutput(message.note) : undefined;
        // Human results may include needs: [{name,label}]. Discard malformed fields and enforce the limit.
        const needs = result === 'human' ? needsOf(message.needs) : [];
        // Stop accepting lines. Reply to earlier calls before closing stdin.
        final = { result, ...(note ? { note } : {}), ...(needs.length ? { needs } : {}) };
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
