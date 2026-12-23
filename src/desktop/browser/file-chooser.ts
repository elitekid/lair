import { engineText } from '../../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import type { BrowserCall, BrowserOutcome, BrowserResult } from '../../shared/preview-agent';
import type { FrameRef } from './frames';

/**
 * File chooser interception.
 * Sessions with Page.setInterceptFileChooserDialog enabled receive Page.fileChooserOpened events in place of OS dialogs.
 * Each call owns its enabled sessions, one waiter and events during the action. Inject only required functions, excluding tab management and settings.
 */

/** info.dialog exists only while a JS dialog such as alert or confirm is open. */
export interface ChooserTab { info: { id: string; dialog?: unknown }; doc: number }
/** Use only the abort signal and tab queue hold that prevents another action before interception is disabled. */
export interface ChooserCtx { hold(): () => void; controller: { signal: AbortSignal } }
/** One chooser event. Empty sessionId means top level, empty frameId means unknown frame, doc records document generation at receipt and missing backendNodeId means unknown input. */
export interface ChooserEvent { sessionId: string; frameId: string; mode: string; backendNodeId?: number; doc: number }
export interface ChooserRef { frame?: FrameRef }

export interface FileChooserDeps<T extends ChooserTab, C extends ChooserCtx> {
  /** Send timed session-specific CDP commands independently of call cancellation so cleanup can finish. */
  send(tab: T, method: string, params: Record<string, unknown>, sessionId?: string): Promise<unknown>;
  refEntry(tab: T, ref: string): ChooserRef | null;
  pageResult(call: BrowserCall, tab: T, ctx: C, outcome: BrowserOutcome, body: string): BrowserResult;
  /** Top frame ID or null if unknown. */
  mainFrameId(tab: T): string | null;
  /** Whether frame session and document generation still match (frames.valid). */
  frameValid(tab: T, frame: FrameRef): boolean;
  clip(text: string): string;
}

/** One interception owned by the enabling call. Repeated release calls disable it only once. */
export interface ChooserLease {
  /** Register the next chooser waiter before clicking and return a function to start waiting. */
  expect(): (ms: number) => Promise<ChooserEvent | null>;
  release(): Promise<{ ok: boolean; opened: ChooserEvent[] }>;
}

/**
 * Retain one chooser event during approval so a granted retry can fill its file input without clicking again.
 * token must match the retry grant, doc records the saved generation and button* identifies the clicked node, session and frame (empty for top level).
 */
export interface HeldChooser { token: string; doc: number; buttonNodeId: number; buttonSessionId: string; buttonFrameId: string; event: ChooserEvent }

/** Minimal interface for upload buttons. */
export interface FileChooserPort<T extends ChooserTab> {
  /** Save one timestamped event per tab, replacing any previous event. */
  keep(tab: T, held: HeldChooser): void;
  /** Consume the saved event. Return null if absent or older than 10 minutes. */
  take(tab: T): HeldChooser | null;
  /** Enable interception on all sessions. Roll back and return null on any failure. */
  arm(tab: T, ctx: ChooserCtx, sessions: ReadonlyArray<string | undefined>): Promise<ChooserLease | null>;
  /** Require a known, still-valid button frame matching the event frame. */
  owns(tab: T, entry: ChooserRef, event: ChooserEvent): boolean;
}

interface Waiter { resolve(event: ChooserEvent | null): void; timer?: ReturnType<typeof setTimeout> }
interface State {
  sessions: Set<string>;
  waiter: Waiter | null;
  opened: ChooserEvent[];
  dropped: boolean;
  closing: Promise<{ ok: boolean; opened: ChooserEvent[] }> | null;
}

/** Timeout for a single disable command. */
const OFF_LIMIT_MS = 2000;
const OPENED_KEEP = 8;
/** Check retained event expiry on retrieval without a separate timer. */
const HELD_KEEP_MS = 10 * 60 * 1000;

export function createFileChooser<T extends ChooserTab, C extends ChooserCtx>(deps: FileChooserDeps<T, C>) {
  const { send, refEntry, pageResult, mainFrameId, frameValid, clip } = deps;
  const states = new Map<string, State>();
  const heldByTab = new Map<string, { held: HeldChooser; at: number }>();
  /** Tabs where disabling timed out, counted as successful, then failed. Warn and clear on the next click or press result. */
  const lateOffFailed = new Set<string>();

  function keep(tab: T, held: HeldChooser): void {
    heldByTab.set(tab.info.id, { held, at: Date.now() });
  }

  function take(tab: T): HeldChooser | null {
    const slot = heldByTab.get(tab.info.id);
    if (!slot) return null;
    heldByTab.delete(tab.info.id);
    return Date.now() - slot.at > HELD_KEEP_MS ? null : slot.held;
  }

  function wake(state: State, event: ChooserEvent | null): void {
    const waiter = state.waiter;
    if (!waiter) return;
    state.waiter = null;
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.resolve(event);
  }

  /** Handle frequent debugger events in O(1). Run before filtering sessionId to include frame sessions. */
  function onMessage(tab: T, method: string, params: Record<string, any>, sessionId: string): void { // eslint-disable-line @typescript-eslint/no-explicit-any
    if (method !== 'Page.fileChooserOpened') return;
    const state = states.get(tab.info.id);
    if (!state) return;
    const event: ChooserEvent = {
      sessionId, frameId: typeof params.frameId === 'string' ? params.frameId : '', mode: typeof params.mode === 'string' ? params.mode : '', doc: tab.doc,
      ...(typeof params.backendNodeId === 'number' ? { backendNodeId: params.backendNodeId } : {}),
    };
    if (state.opened.length < OPENED_KEEP) state.opened.push(event);
    wake(state, event);
  }

  /** Ignore call cancellation. Return 'timeout' after OFF_LIMIT_MS without a reply or 'failed' on explicit rejection. */
  function off(tab: T, sessionId: string): Promise<'ok' | 'timeout' | 'failed'> {
    return new Promise(done => {
      let late = false;
      const timer = setTimeout(() => { late = true; done('timeout'); }, OFF_LIMIT_MS);
      Promise.resolve().then(() => send(tab, 'Page.setInterceptFileChooserDialog', { enabled: false }, sessionId || undefined)).then(() => { clearTimeout(timer); done('ok'); }, () => { clearTimeout(timer); done('failed'); if (late) lateOffFailed.add(tab.info.id); });
    });
  }

  /** Disable owned sessions once and release waiters and timers. Treat discarded closed-tab state as success without sending commands. */
  function close(tab: T, state: State): Promise<{ ok: boolean; opened: ChooserEvent[] }> {
    state.closing ??= (async () => {
      if (states.get(tab.info.id) === state) states.delete(tab.info.id);
      wake(state, null);
      if (state.dropped) return { ok: true, opened: state.opened };
      const done = await Promise.all([...state.sessions].map(id => off(tab, id)));
      // A JS dialog queues commands until dismissal, so a timeout alone is harmless while blocked. Explicit errors always count as failures.
      return { ok: done.every(result => result === 'ok' || (result === 'timeout' && tab.info.dialog !== undefined)), opened: state.opened };
    })();
    return state.closing;
  }

  /**
   * Enable all sessions (empty or undefined means top level). Return only on complete success, otherwise roll back and return null.
   * Hold the tab queue until release completes because disabling must finish even after cancellation.
   */
  async function arm(tab: T, ctx: ChooserCtx, sessions: ReadonlyArray<string | undefined>): Promise<ChooserLease | null> {
    const open = ctx.hold();
    const previous = states.get(tab.info.id);
    if (previous) await close(tab, previous);
    const state: State = { sessions: new Set<string>(), waiter: null, opened: [], dropped: false, closing: null };
    states.set(tab.info.id, state);
    const lease: ChooserLease = {
      expect: () => expect(state, ctx.controller.signal),
      release: () => close(tab, state).finally(open),
    };
    let ok = true;
    for (const id of new Set(sessions.map(session => session ?? ''))) {
      state.sessions.add(id);
      try { await send(tab, 'Page.setInterceptFileChooserDialog', { enabled: true }, id || undefined); } catch { ok = false; break; }
    }
    if (ok) return lease;
    await lease.release();
    return null;
  }

  /**
   * Register before clicking. The returned function retrieves an existing event or waits up to ms from invocation, returning null on timeout.
   * Remove the timer and abort listener on receipt, release, drop, cancellation or timeout.
   */
  function expect(state: State, signal: AbortSignal): (ms: number) => Promise<ChooserEvent | null> {
    const waiter = {} as Waiter;
    const promise = new Promise<ChooserEvent | null>(resolve => { waiter.resolve = resolve; });
    state.waiter = waiter;
    return ms => {
      const cancel = (): void => { if (state.waiter === waiter) state.waiter = null; waiter.resolve(null); };
      waiter.timer = setTimeout(cancel, ms);
      if (signal.aborted) cancel();
      else signal.addEventListener('abort', cancel, { once: true });
      return promise.finally(() => { clearTimeout(waiter.timer); signal.removeEventListener('abort', cancel); });
    };
  }

  /** Require matching session and still-valid frame for event and button. Compare top-level buttons against the top frame ID. */
  function owns(tab: T, entry: ChooserRef, event: ChooserEvent): boolean {
    const frameId = entry.frame?.frameId ?? mainFrameId(tab);
    if (!frameId || event.frameId !== frameId) return false;
    if (event.sessionId !== (entry.frame?.sessionId ?? '')) return false;
    return !entry.frame || frameValid(tab, entry.frame);
  }

  /** Tab close or debugger detach leaves no command channel. Clear state and timers only. */
  function drop(tab: T): void {
    heldByTab.delete(tab.info.id);
    lateOffFailed.delete(tab.info.id);
    const state = states.get(tab.info.id);
    if (!state) return;
    state.dropped = true;
    states.delete(tab.info.id);
    wake(state, null);
  }

  /**
   * Intercept in the top and target ref sessions throughout agent click or press, including settle until work returns a result. Do not wait for a chooser.
   * Append a notice if a chooser opened or interception could not be disabled.
   * Reject before clicking if any required session fails. If the target frame vanished, proceed with the top session alone.
   */
  async function around(call: BrowserCall, tab: T, ctx: C, work: () => Promise<BrowserResult>): Promise<BrowserResult> {
    const action = call.action;
    if (action.op !== 'click' && action.op !== 'press') return work();
    const byRef = action.op === 'click' && action.ref !== undefined && action.x === undefined && action.y === undefined;
    const lease = await arm(tab, ctx, ['', byRef ? refEntry(tab, action.ref!)?.frame?.sessionId : undefined]);
    if (!lease) return pageResult(call, tab, ctx, 'refused', engineText(RT.chooserArmFailed, call.language));
    let out: BrowserResult;
    let closed = { ok: true, opened: [] as ChooserEvent[] };
    try { out = await work(); } finally { closed = await lease.release(); }
    const lateBad = lateOffFailed.delete(tab.info.id);
    const note = `${closed.opened.length ? engineText(byRef ? RT.chooserOpenedByRef : RT.chooserOpenedByPoint, call.language) : ''}${closed.ok && !lateBad ? '' : engineText(RT.chooserOffFailed, call.language)}`;
    return note ? { ...out, text: clip(out.text + note) } : out;
  }

  return { onMessage, arm, owns, keep, take, drop, around };
}
