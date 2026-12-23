// Run task script operations on leased task tabs.
// Serialize per task and retain leases on timeout. Execute operations as supplied and return only their results.
import { TASK_FRAME_TEXT_MAX } from '../../shared/automation-frame';
import { SITE_DATA_KINDS } from '../../shared/browser-site-data';
import { listCookies, clearSiteData } from './site-data';
import { TASK_FETCH_METHODS, TASK_OP_MUTATES, TASK_READ_LIMITS, TASK_SELECTOR_MAX, type TaskHandoffClosed, type TaskOp, type TaskOpCall, type TaskOpCancel, type TaskOpError, type TaskOpResult } from '../../shared/automation-ops';
import { TaskFrameFailure, type createTaskLeases, type TaskLease } from './task-lease';

type Leases = ReturnType<typeof createTaskLeases>;
/** Default elements per read selector. An explicit limit can raise this to TASK_READ_LIMITS.perSelector. */
const ELEMENTS_DEFAULT = 50;
const ELEMENT_TEXT_MAX = 2000;
const WORLD = 'lair-task-op';

/** crossed marks dispatch of a mutating command. stop immediately ends undispatched calls. */
interface Ticket { scheduleId: string; callId: string; cancelled: boolean; expired: boolean; crossed: boolean; stop?(): void }

const queues = new Map<string, Promise<void>>();
const tickets = new Set<Ticket>();

function drop(ticket: Ticket): void {
  ticket.cancelled = true;
  if (!ticket.crossed) ticket.stop?.();
}

/** Cancel queued operations on task tab close via releaseTaskFrames in task-frames.ts. */
export function cancelTaskOps(scheduleId?: string): void {
  for (const ticket of tickets) if (scheduleId === undefined || ticket.scheduleId === scheduleId) drop(ticket);
}

class OpFailure extends Error {
  /** value accompanies failure, e.g. match count for an ambiguous click. */
  constructor(readonly code: TaskOpError, readonly sent: TaskOpResult['sent'], readonly value?: TaskOpResult['value']) { super(code); }
}

function validOp(value: unknown): value is TaskOpCall['op'] {
  const op = value as Partial<Record<string, unknown>> | null;
  if (!op || typeof op !== 'object') return false;
  const str = (v: unknown, max = 10_000) => typeof v === 'string' && v.length > 0 && v.length <= max;
  const count = (v: unknown, max: number) => v === undefined || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max);
  const L = TASK_READ_LIMITS;
  switch (op.op) {
    case 'read': return (op.selectors === undefined || (Array.isArray(op.selectors) && op.selectors.length <= L.selectors && op.selectors.every(s => str(s, TASK_SELECTOR_MAX))))
      && (op.text === undefined || typeof op.text === 'boolean')
      && (op.attrs === undefined || (Array.isArray(op.attrs) && op.attrs.length <= L.attrs && op.attrs.every(s => str(s, L.attrMax))))
      && count(op.offset, Number.MAX_SAFE_INTEGER) && count(op.limit, L.perSelector);
    case 'click': return op.selector === undefined ? count(op.x, L.coord) && count(op.y, L.coord) && op.x !== undefined && op.y !== undefined
      : str(op.selector, TASK_SELECTOR_MAX) && (op.index === -1 || count(op.index, L.index));
    case 'wait': return [op.selector, op.urlIncludes, op.expression].filter(v => v !== undefined).length === 1
      && (op.selector === undefined || str(op.selector, TASK_SELECTOR_MAX))
      && (op.urlIncludes === undefined || str(op.urlIncludes, L.urlIncludes))
      && (op.expression === undefined || str(op.expression, L.expressionMax))
      && count(op.timeoutMs, L.waitMs) && op.timeoutMs !== 0;
    case 'evaluate': return str(op.expression, L.expressionMax);
    case 'fetch': return str(op.url) && (op.method === undefined || (TASK_FETCH_METHODS as readonly unknown[]).includes(op.method))
      && (op.body === undefined || (typeof op.body === 'string' && op.body.length <= L.bodyMax))
      && (op.headers === undefined || (!!op.headers && typeof op.headers === 'object' && !Array.isArray(op.headers) && Object.keys(op.headers).length <= L.headers
        && Object.entries(op.headers as Record<string, unknown>).every(([k, v]) => str(k, L.headerName) && typeof v === 'string' && v.length <= L.headerValue)));
    case 'fill': return str(op.selector, TASK_SELECTOR_MAX) && typeof op.value === 'string' && op.value.length <= 10_000;
    case 'press': return str(op.key, 40);
    case 'goto': return str(op.url);
    case 'screenshot': return true;
    case 'cookies': return true;
    case 'clear-site-data': return op.kinds === undefined || (Array.isArray(op.kinds) && op.kinds.every(kind => SITE_DATA_KINDS.includes(kind)));
    case 'handoff-show': return str(op.title);
    default: return false;
  }
}

/** Create an isolated world in the current main frame and return its execution context ID. */
async function isolatedContext(lease: TaskLease): Promise<number> {
  const api = lease.view.webContents.debugger;
  const tree = await api.sendCommand('Page.getFrameTree');
  const world = await api.sendCommand('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: WORLD });
  return world.executionContextId;
}

/** Evaluate in the leased tab's isolated world with separate globals from page scripts. Call cross just before dispatch. */
async function evaluate(lease: TaskLease, expression: string, cross?: () => void, awaitPromise = false): Promise<unknown> {
  const api = lease.view.webContents.debugger;
  const contextId = await isolatedContext(lease);
  cross?.();
  const value = await api.sendCommand('Runtime.evaluate', { contextId, returnByValue: true, expression, ...(awaitPromise ? { awaitPromise: true } : {}) });
  if (value.exceptionDetails) throw new OpFailure('failed', 'unknown');
  return value.result?.value;
}

/** Evaluate in the page's default main frame context. Await promises and transfer values as JSON. Call cross just before dispatch. */
async function evaluateMain(lease: TaskLease, expression: string, cross: () => void): Promise<unknown> {
  const api = lease.view.webContents.debugger;
  cross();
  let value: { result?: { value?: unknown }; exceptionDetails?: unknown };
  try { value = await api.sendCommand('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }); }
  catch { throw new OpFailure('failed', 'unknown'); }
  if (value.exceptionDetails) throw new OpFailure('failed', true);
  return value.result?.value;
}

/** Reject with limit if serialized JSON exceeds resultMax. */
function fitResult(value: unknown): unknown {
  let size = 0;
  try { size = JSON.stringify(value ?? null).length; } catch { throw new OpFailure('failed', true); }
  if (size > TASK_READ_LIMITS.resultMax) throw new OpFailure('limit', true);
  return value;
}

/**
 * Poll every waitPollMs until matched and return elapsed milliseconds. alive throws on task end or tab closure.
 * signal clears timers on early cancellation or deadline. Treat failed checks during navigation as unmatched.
 */
function waitFor(lease: TaskLease, op: Extract<TaskOp, { op: 'wait' }>, alive: () => void, signal: AbortSignal): Promise<number> {
  const wc = lease.view.webContents;
  // Reuse an isolated world for selector checks and recreate it after navigation destroys the context.
  let contextId: number | undefined;
  const selectorFound = async (selector: string): Promise<boolean> => {
    try {
      contextId ??= await isolatedContext(lease);
      const value = await wc.debugger.sendCommand('Runtime.evaluate', { contextId, returnByValue: true,
        expression: `(() => { try { return !!document.querySelector(${JSON.stringify(selector)}); } catch { return false; } })()` });
      return value.result?.value === true;
    } catch (error) {
      contextId = undefined;
      throw error;
    }
  };
  const matches = async (): Promise<boolean> => {
    if (op.selector !== undefined) return selectorFound(op.selector);
    if (op.urlIncludes !== undefined) return wc.getURL().includes(op.urlIncludes);
    // Test truthiness in the page so nontransferable values like 1n and cyclic objects still count as truthy.
    return await evaluateMain(lease, `Promise.resolve((\n${op.expression}\n)).then(v => !!v)`, alive) === true;
  };
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new OpFailure('closing', false)); return; }
    const started = Date.now();
    let done = false;
    let poll: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: unknown): void => {
      if (done) return;
      done = true;
      clearTimeout(limit);
      if (poll) clearTimeout(poll);
      signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(Date.now() - started);
    };
    const abort = (): void => finish(new OpFailure('closing', false));
    const limit = setTimeout(() => finish(new OpFailure('timeout', false)), op.timeoutMs ?? TASK_READ_LIMITS.waitMs);
    signal.addEventListener('abort', abort, { once: true });
    const check = async (): Promise<void> => {
      try {
        alive();
        const met = await matches().catch(() => false);
        if (done) return;
        alive();
        if (met) finish();
        else poll = setTimeout(() => void check(), TASK_READ_LIMITS.waitPollMs);
      } catch (error) { finish(error); }
    };
    void check();
  });
}

/**
 * Name clicked or filled elements using text, aria-label, title then alt. Avoid sources that could reveal input.
 * noText (fill) reads attributes only, skipping text, associated labels and button values. Skip text for editable elements and their containers.
 * Skip value on task-filled button inputs tracked by the window WeakSet. On read failure, leave the name empty and continue clicking.
 * Define labelOf in the page. For coordinate clicks use the nearest clickable ancestor of the hit element.
 */
const LABEL_OF = `const labelOf = (hit, noText) => { try { const t = s => String(s ?? '').replace(/\\s+/g, ' ').trim(); const get = (e, a) => Element.prototype.getAttribute.call(e, a);
  const el = hit.closest?.('button,a,summary,input,select,textarea,[role=button],[role=link],[onclick]') ?? hit;
  const btn = el instanceof HTMLInputElement && ['button', 'submit', 'reset'].includes(el.type);
  const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
  const editable = el.isContentEditable || !!el.querySelector('[contenteditable],input:not([type=button],[type=submit],[type=reset]),textarea,select');
  const filled = window.__lairFilled?.has(el);
  const own = noText ? '' : field ? t(el.labels?.[0]?.innerText) || (btn && !filled ? t(Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').get.call(el)) : '') : editable ? '' : t(el.innerText ?? el.textContent);
  return (own || t(get(el, 'aria-label')) || t(el.title) || t(el.alt) || t(el.querySelector('img[alt]')?.alt) || t(get(el, 'placeholder'))).slice(0, ${TASK_READ_LIMITS.label}).replace(/[\\uD800-\\uDBFF]$/, ''); } catch { return ''; } };`;
/** For read, return input values or visible text for other elements. */
const TEXT_OF = `const textOf = el => (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement ? el.value + ' ' : '') + (el.innerText ?? el.textContent ?? '');`;

const guard = (deadline: number): string =>
  `if (Date.now() >= ${Math.floor(deadline)}) return { sent: false, error: 'timeout' };`;

const KEYS: Record<string, { code: number; text?: string }> = {
  Enter: { code: 13, text: '\r' }, Tab: { code: 9 }, Escape: { code: 27 }, Backspace: { code: 8 }, Delete: { code: 46 }, ' ': { code: 32, text: ' ' },
  ArrowLeft: { code: 37 }, ArrowUp: { code: 38 }, ArrowRight: { code: 39 }, ArrowDown: { code: 40 }, Home: { code: 36 }, End: { code: 35 }, PageUp: { code: 33 }, PageDown: { code: 34 },
};

async function perform(lease: TaskLease, op: TaskOp, deadline: number, cross: () => void, signal: AbortSignal): Promise<NonNullable<TaskOpResult['value']> & { sent: TaskOpResult['sent'] }> {
  const wc = lease.view.webContents;
  if (op.op === 'wait') {
    const alive = (): void => {
      cross();
      if (lease.closed || wc.isDestroyed()) throw new OpFailure('closing', false);
    };
    const elapsedMs = await waitFor(lease, op, alive, signal);
    return { sent: op.expression !== undefined, url: wc.getURL(), result: { elapsedMs } };
  }
  if (op.op === 'cookies') {
    cross();
    return { sent: false, url: wc.getURL(), result: await listCookies(wc) };
  }
  if (op.op === 'clear-site-data') {
    cross();
    return { sent: true, url: wc.getURL(), result: await clearSiteData(wc, op.kinds) };
  }
  if (op.op === 'read') {
    const from = op.offset ?? 0;
    const take = op.limit ?? ELEMENTS_DEFAULT;
    const value = await evaluate(lease, `(() => { ${TEXT_OF} const out = {}, attrsOut = {}, counts = {}; let budget = ${TASK_READ_LIMITS.readChars}, truncated = false;
      const attrs = ${JSON.stringify(op.attrs ?? [])};
      for (const sel of ${JSON.stringify(op.selectors ?? [])}) { let all = []; try { all = [...document.querySelectorAll(sel)]; } catch {} counts[sel] = all.length;
        const list = [], rows = [];
        for (const el of all.slice(${from}, ${from + take})) {
          const text = textOf(el).slice(0, ${ELEMENT_TEXT_MAX}).replace(/[\\uD800-\\uDBFF]$/, ''), row = Object.create(null);
          let cost = text.length, clipped = false;
          for (const name of attrs) { const v = el.getAttribute(name); const cut = v === null ? null : v.slice(0, ${ELEMENT_TEXT_MAX}).replace(/[\\uD800-\\uDBFF]$/, ''); row[name] = cut;
            if (cut !== null) { cost += cut.length; if (v.length > ${ELEMENT_TEXT_MAX}) clipped = true; } }
          if (cost > budget) { truncated = true; budget = 0; break; }
          budget -= cost; list.push(text); if (clipped) truncated = true;
          if (attrs.length) rows.push(row);
        }
        out[sel] = list; if (attrs.length) attrsOut[sel] = rows; }
      return { url: location.href, text: ${op.text === false ? 'undefined' : `(document.body?.innerText || '').slice(0, ${TASK_FRAME_TEXT_MAX}).replace(/[\\uD800-\\uDBFF]$/, '')`}, elements: out, counts,
        ...(attrs.length ? { attributes: attrsOut } : {}), ...(truncated ? { truncated: true } : {}) }; })()`).catch(() => { throw new OpFailure('failed', false); });
    const read = value as { url?: unknown; text?: unknown; elements?: unknown; attributes?: unknown; counts?: unknown; truncated?: unknown } | undefined;
    const obj = (v: unknown) => !!v && typeof v === 'object';
    return { sent: false, url: typeof read?.url === 'string' ? read.url : wc.getURL(), ...(typeof read?.text === 'string' ? { text: read.text } : {}),
      ...(obj(read?.elements) ? { elements: read!.elements as Record<string, string[]> } : {}),
      ...(obj(read?.attributes) ? { attributes: read!.attributes as Record<string, Array<Record<string, string | null>>> } : {}),
      ...(obj(read?.counts) ? { counts: read!.counts as Record<string, number> } : {}), ...(read?.truncated === true ? { truncated: true } : {}) };
  }
  if (op.op === 'evaluate') {
    const result = fitResult(await evaluateMain(lease, op.expression, cross));
    return { sent: true, url: wc.getURL(), ...(result !== undefined ? { result } : {}) };
  }
  if (op.op === 'fetch') {
    // Use the isolated world to avoid page overrides of fetch while retaining the page origin and cookies.
    const max = TASK_READ_LIMITS.resultMax;
    const init = { method: op.method ?? 'GET', credentials: 'include', ...(op.headers ? { headers: op.headers } : {}), ...(op.body !== undefined ? { body: op.body } : {}) };
    const value = await evaluate(lease, `(async () => { const r = await fetch(${JSON.stringify(op.url)}, ${JSON.stringify(init)}); const text = await r.text();
      return { status: r.status, ok: r.ok, url: r.url, headers: Object.fromEntries([...r.headers]), text: text.slice(0, ${max}).replace(/[\\uD800-\\uDBFF]$/, ''), ...(text.length > ${max} ? { truncated: true } : {}) }; })()`, cross, true)
      .catch(error => { throw error instanceof OpFailure ? error : new OpFailure('failed', 'unknown'); });
    const r = value as { status?: unknown; ok?: unknown; url?: unknown; headers?: unknown; text?: unknown; truncated?: unknown } | undefined;
    if (typeof r?.status !== 'number' || typeof r.text !== 'string') throw new OpFailure('failed', true);
    return { sent: true, url: wc.getURL(), response: { status: r.status, ok: r.ok === true, url: typeof r.url === 'string' ? r.url : op.url,
      headers: r.headers && typeof r.headers === 'object' ? r.headers as Record<string, string> : {}, text: r.text, ...(r.truncated === true ? { truncated: true } : {}) } };
  }
  if (op.op === 'screenshot') {
    const shot = await wc.debugger.sendCommand('Page.captureScreenshot', { format: 'png' }).catch(() => { throw new OpFailure('failed', false); }) as { data?: string };
    if (!shot?.data) throw new OpFailure('failed', false);
    return { sent: false, url: wc.getURL(), png: shot.data };
  }
  if (op.op === 'click' && !('selector' in op)) {
    // Convert screenshot device pixels to CSS pixels for clicks. Reject points outside the image.
    // Read viewport size, scale and hit element name together using the coordinate conversion below.
    const view = await evaluate(lease, `(() => { ${LABEL_OF} const r = devicePixelRatio || 1; let label = ''; try { const hit = document.elementFromPoint(${op.x} / r, ${op.y} / r); if (hit) label = labelOf(hit); } catch {} return { w: innerWidth, h: innerHeight, r, label }; })()`).catch(() => { throw new OpFailure('failed', false); }) as { w?: number; h?: number; r?: number; label?: string } | undefined;
    const r = typeof view?.r === 'number' && view.r > 0 ? view.r : 1;
    const x = op.x / r, y = op.y / r;
    if (typeof view?.w !== 'number' || typeof view.h !== 'number' || x >= view.w || y >= view.h) throw new OpFailure('not-found', false);
    if (Date.now() >= deadline) throw new OpFailure('timeout', false);
    const label = view.label;
    cross();
    let down = false;
    try {
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      down = true;
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    } catch { throw new OpFailure('failed', down ? true : 'unknown'); }
    return { sent: true, url: wc.getURL(), ...(typeof label === 'string' && label ? { label: label.slice(0, TASK_READ_LIMITS.label).replace(/[\uD800-\uDBFF]$/, '') } : {}) };
  }
  if (op.op === 'click') {
    const expression = `(() => { ${guard(deadline)}
      let all = []; try { all = document.querySelectorAll(${JSON.stringify(op.selector)}); } catch {}
      ${op.index === undefined ? `if (all.length > 1) return { sent: false, error: 'ambiguous', matched: all.length, url: location.href };` : ''}
      const target = all[${op.index === -1 ? 'all.length - 1' : op.index ?? 0}] ?? null;
      if (!target || target.matches(':disabled')) return { sent: false, error: 'not-found' };
      target.scrollIntoView({ block: 'center' });
      ${guard(deadline)}
      ${LABEL_OF} const label = labelOf(target); target.click(); return { sent: true, url: location.href, label }; })()`;
    return outcomeOf(await evaluate(lease, expression, cross), wc.getURL());
  }
  if (op.op === 'fill') {
    const value = await evaluate(lease, `(() => { ${guard(deadline)} let el = null; try { el = document.querySelector(${JSON.stringify(op.selector)}); } catch {} if (!el) return { sent: false, error: 'not-found' };
      ${LABEL_OF} const label = labelOf(el, true); const value = ${JSON.stringify(op.value)}; el.focus(); (window.__lairFilled ||= new WeakSet()).add(el);
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLInputElement ? HTMLInputElement.prototype : null;
      if (proto) Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value); else if (el.isContentEditable) el.textContent = value; else return { sent: false, error: 'not-found' };
      el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return { sent: true, url: location.href, label }; })()`, cross);
    return outcomeOf(value, wc.getURL());
  }
  if (op.op === 'press') {
    const known = KEYS[op.key];
    const text = known?.text ?? (op.key.length === 1 ? op.key : undefined);
    const base = { key: op.key, ...(known ? { windowsVirtualKeyCode: known.code, nativeVirtualKeyCode: known.code } : {}) };
    cross();
    let down = false;
    try {
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text } : {}) });
      down = true;
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    } catch { throw new OpFailure('failed', down ? true : 'unknown'); }
    return { sent: true, url: wc.getURL() };
  }
  // task-frames.ts routes window, clipboard and shortcut operations separately.
  if (op.op !== 'goto') throw new OpFailure('failed', false);
  let target: URL;
  try { target = new URL(op.url); } catch { throw new OpFailure('failed', false); }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new OpFailure('failed', false);
  cross();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([wc.loadURL(target.href), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new OpFailure('timeout', true)), Math.max(1, deadline - Date.now())); })]);
  } catch (error) {
    throw error instanceof OpFailure ? error : new OpFailure('load-failed', true);
  } finally { if (timer) clearTimeout(timer); }
  return { sent: true, url: wc.getURL() };
}

function outcomeOf(value: unknown, url: string): NonNullable<TaskOpResult['value']> & { sent: TaskOpResult['sent'] } {
  const r = value as { sent?: unknown; error?: unknown; url?: unknown; matched?: unknown; label?: unknown } | undefined;
  if (r?.sent === true) return { sent: true, url: typeof r.url === 'string' ? r.url : url, ...(typeof r.label === 'string' && r.label ? { label: r.label.slice(0, TASK_READ_LIMITS.label).replace(/[\uD800-\uDBFF]$/, '') } : {}) };
  if (r?.sent === false && r.error === 'ambiguous' && typeof r.matched === 'number') {
    throw new OpFailure('ambiguous', false, { url: typeof r.url === 'string' ? r.url : url, matched: r.matched });
  }
  if (r?.sent === false) throw new OpFailure(r.error === 'timeout' ? r.error : 'not-found', false);
  throw new OpFailure('failed', 'unknown');
}

const leaseError = (code: string): TaskOpError =>
  code === 'closing' || code === 'load-failed' || code === 'limit' || code === 'timeout' ? code : 'failed';

/** Queue one task-op-call per task and always return a result. cancel removes only that call's ticket. */
export function answerTaskOp(message: unknown, leases: Leases, mode: () => string, closing: () => boolean,
  post: (result: TaskOpResult | TaskHandoffClosed) => void, log: (line: string) => void): void {
  const cancel = message as Partial<TaskOpCancel> | null;
  if (cancel?.cancel === true) {
    for (const ticket of tickets) if (ticket.callId === cancel.callId) drop(ticket);
    return;
  }
  const call = message as TaskOpCall;
  if (typeof call?.callId !== 'string' || typeof call.scheduleId !== 'string') return;
  const ticket: Ticket = { scheduleId: call.scheduleId, callId: call.callId, cancelled: false, expired: false, crossed: false };
  tickets.add(ticket);
  const before = queues.get(call.scheduleId) ?? Promise.resolve();
  const next = before.then(async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let result: TaskOpResult;
    // Stop outstanding wait polling once this call has a result.
    const settled = new AbortController();
    try {
      if (closing() || ticket.cancelled) throw new OpFailure('closing', false);
      if (!Number.isFinite(call.deadline) || Date.now() >= call.deadline) throw new OpFailure('timeout', false);
      if (typeof call.url !== 'string' || typeof call.folder !== 'string' || (call.profile !== undefined && typeof call.profile !== 'string') || !validOp(call.op)) throw new OpFailure('failed', false);
      const op = call.op;
      // Check immediately before dispatching a mutation. Calls answered with sent:false cannot pass.
      const cross = (): void => {
        if (ticket.cancelled || closing()) throw new OpFailure('closing', false);
        if (ticket.expired || Date.now() >= call.deadline) throw new OpFailure('timeout', false);
        ticket.crossed = TASK_OP_MUTATES[op.op] || (op.op === 'wait' && op.expression !== undefined);
      };
      // Keep the lease on timeout. Once mutation dispatch starts, delivery is uncertain.
      const stopped = new Promise<never>((_, reject) => {
        ticket.stop = () => reject(new OpFailure('closing', false));
        timer = setTimeout(() => {
          ticket.expired = true;
          reject(new OpFailure('timeout', ticket.crossed ? 'unknown' : false));
        }, Math.max(1, call.deadline - Date.now()));
      });
      const work = async (): Promise<TaskOpResult> => {
        let lease: TaskLease;
        try { lease = await leases.acquire(call, mode()); }
        catch (error) { throw new OpFailure(error instanceof TaskFrameFailure ? leaseError(error.code) : 'failed', false); }
        if (ticket.cancelled || closing()) throw new OpFailure('closing', false);
        if (op.op === 'handoff-show') {
          cross();
          if (!leases.share(lease, op.title, () => post({ kind: 'task-handoff-closed', scheduleId: call.scheduleId }))) throw new OpFailure('failed', false);
          return { kind: 'task-op-result', callId: call.callId, ok: true, sent: true };
        }
        if (lease.humanWindow) throw new OpFailure('waiting-human', false);
        const { sent, ...value } = await perform(lease, op, call.deadline, cross, settled.signal);
        try { leases.check(lease); } catch (error) { throw new OpFailure(error instanceof TaskFrameFailure ? leaseError(error.code) : 'failed', sent); }
        return { kind: 'task-op-result', callId: call.callId, ok: true, sent, value };
      };
      result = await Promise.race([work(), stopped]);
    } catch (error) {
      const failure = error instanceof OpFailure ? error : new OpFailure('failed', ticket.crossed ? 'unknown' : false);
      result = { kind: 'task-op-result', callId: call.callId, ok: false, error: ticket.cancelled && !ticket.crossed ? 'closing' : failure.code, sent: failure.sent,
        ...(failure.value ? { value: failure.value } : {}) };
    } finally {
      settled.abort();
      if (timer) clearTimeout(timer);
      tickets.delete(ticket);
    }
    // Include popups, downloads and stalls since the last operation once in this result.
    const events = leases.all().get(call.scheduleId)?.events.splice(0);
    if (events?.length) result = { ...result, events };
    try { post(result); } catch (error) { log(/* i18n-keep: main process log */ `작업 조작 결과 전송 실패 · ${String(error)}`); }
  }).catch(error => { log(/* i18n-keep: main process log */ `작업 조작 처리 실패 · ${String(error)}`); });
  queues.set(call.scheduleId, next);
  void next.finally(() => { if (queues.get(call.scheduleId) === next) queues.delete(call.scheduleId); });
}
