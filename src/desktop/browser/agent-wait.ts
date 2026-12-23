import { engineText, type EngineTextEntry } from '../../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import type { BrowserAction, BrowserCall, BrowserOutcome, BrowserResult } from '../../shared/preview-agent';

/**
 * Handle browser_wait.
 * Poll text and elements (selector or ref) every 200 ms for waitSeconds (1–15 seconds) using only ctx.sleep without extra timers.
 * perform runs frameRefGate origin and document checks before this call. Only required functions are supplied.
 */

const WAIT_TEXT_LIMIT = 200 * 1024;
const WAIT_POLL_MS = 200;

/** Visible elements are attached, have size and lack visibility hidden or display none in styles computed by their document's window. */
const VISIBLE_SCRIPT = `function () {
  if (!this.isConnected || typeof this.getBoundingClientRect !== 'function') return { shown: false };
  const view = (this.ownerDocument && this.ownerDocument.defaultView) || window;
  const style = view.getComputedStyle(this);
  const r = this.getBoundingClientRect();
  return { shown: r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' };
}`;

/** True for any visible match. Return 'bad' for invalid selector syntax. */
const selectorScript = (selector: string): string => `(() => {
  let list;
  try { list = document.querySelectorAll(${JSON.stringify(selector.slice(0, 200))}); } catch (error) { return 'bad'; }
  const shown = ${VISIBLE_SCRIPT};
  for (const el of list) if (shown.call(el).shown) return true;
  return false;
})()`;

export interface WaitContext { language: BrowserCall['language']; sleep(ms: number): Promise<void> }
type WaitAction = Extract<BrowserAction, { op: 'wait' }>;

export interface AgentWaitDeps<T, C extends WaitContext, R> {
  waitSeconds(action: BrowserAction): number;
  evalIso(tab: T, ctx: C, expression: string): Promise<unknown>;
  /** Require a ref table entry for the current read and document. Null means stale. */
  refEntry(tab: T, ref: string): R | null;
  /** Run a function on the ref element or return null if unresolved. */
  callOnRef(tab: T, ctx: C, target: R, fn: string): Promise<Record<string, any> | null>; // eslint-disable-line @typescript-eslint/no-explicit-any
  /** Whether to propagate errors such as cancellation unchanged. */
  isAbort(error: unknown): boolean;
  pageResult(call: BrowserCall, tab: T, ctx: C, outcome: BrowserOutcome, body: string): BrowserResult;
}

export function createAgentWait<T, C extends WaitContext, R>(deps: AgentWaitDeps<T, C, R>) {
  const { waitSeconds, evalIso, refEntry, callOnRef, isAbort, pageResult } = deps;

  /** Check the condition now. Return null on transient uncertainty or a terminal result when available. */
  async function check(call: BrowserCall, tab: T, ctx: C, action: WaitAction): Promise<boolean | null | BrowserResult> {
    try {
      if (action.text) return (await evalIso(tab, ctx, `(document.body ? document.body.innerText : '').slice(0, ${WAIT_TEXT_LIMIT})`) as string).includes(action.text);
      if (action.selector) {
        const value = await evalIso(tab, ctx, selectorScript(action.selector));
        if (value === 'bad') return pageResult(call, tab, ctx, 'refused', engineText(RT.selectorUnreadable, ctx.language));
        return typeof value === 'boolean' ? value : null;
      }
      // Return stale for outdated refs instead of treating them as disappeared.
      const entry = refEntry(tab, action.ref ?? '');
      if (!entry) return pageResult(call, tab, ctx, 'stale', engineText(RT.staleRef, ctx.language));
      // An unresolved node from the current read is detached and therefore invisible.
      const got = await callOnRef(tab, ctx, entry, VISIBLE_SCRIPT);
      return got?.shown === true;
    } catch (error) {
      if (isAbort(error)) throw error;
      return null;
    }
  }

  async function waitTab(call: BrowserCall, tab: T, ctx: C, action: WaitAction): Promise<BrowserResult> {
    const seconds = waitSeconds(action);
    const deadline = Date.now() + seconds * 1000;
    if (!action.text && !action.selector && !action.ref) {
      await ctx.sleep(seconds * 1000);
      return pageResult(call, tab, ctx, 'done', engineText(RT.waited, ctx.language)(seconds));
    }
    const element = !action.text;
    for (;;) {
      const found = await check(call, tab, ctx, action);
      if (found !== null && typeof found === 'object') return found;
      if (found !== null && found === !action.gone) {
        const body: EngineTextEntry<string> = element ? (action.gone ? RT.waitHidden : RT.waitShown) : (action.gone ? RT.waitGone : RT.waitAppeared);
        return pageResult(call, tab, ctx, 'done', engineText(body, ctx.language));
      }
      if (Date.now() >= deadline) {
        return pageResult(call, tab, ctx, 'timeout', element ? engineText(RT.waitElementTimeout, ctx.language)(seconds, action.gone === true) : engineText(RT.waitTimeout, ctx.language)(seconds, action.gone === true));
      }
      await ctx.sleep(Math.min(WAIT_POLL_MS, Math.max(0, deadline - Date.now())));
    }
  }

  return { waitTab };
}
