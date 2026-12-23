import type { BrowserGiveBackAuto, BrowserHumanEnd, BrowserHumanNote } from '../../shared/browser-wait';
import type { BrowserAction } from '../../shared/preview-agent';
import { t } from '../../shared/i18n/desktop-browser';
import { startGiveBack, stopGiveBack } from './give-back';

// Helpers for human takeover of agent tabs. Accept only required values and functions without depending on Electron or tab types.
// endHandoff uses the same pattern to end a human turn.
// preview-browser.ts owns tab.info.takeover and the human intervention generation (humanGen).

/** Maximum wait for active agent work to finish before confirming takeover. */
export const TAKEOVER_SETTLE_MS = 10_000;
const TAKEOVER_POLL_MS = 50;

/** Actions still allowed during takeover: list tabs, open tabs, list downloads and start or end handoff. */
const OPEN_OPS: ReadonlySet<BrowserAction['op']> = new Set(['list', 'open', 'downloads', 'handoff-start', 'handoff-end']);

/** Should this action return outcome 'user' (takeover 'active') without running? */
export const takeoverBlocks = (op: BrowserAction['op']): boolean => !OPEN_OPS.has(op);

/** Reasons for ending human control: return, automatic reclaim by another attempt, tab close, sharing change or backend request. */
export type TakeoverEnd = BrowserHumanEnd['why'];

/** Tab fields used when starting and ending takeover. */
export interface TakeoverTab {
  closed: boolean;
  human: unknown;
  dispatching: number;
  humanGen: number;
  userTurn: boolean;
  readSeq: number;
  refs: { clear(): void };
  running: Set<AbortController>;
  info: { id: string; ownerSessionId?: string; sharedSessionId?: string; takeover?: { sessionId: string; state: 'starting' | 'held' }; blocked?: unknown; giveBackAt?: number };
}

export interface TakeoverDeps<T extends TakeoverTab> {
  agentUses(tab: T): boolean;
  glowOff(tab: T): void;
  changed(tab: T): void;
  log(text: string): void;
  /** Increment and return the read sequence to invalidate old refs. */
  nextRead(): number;
  /** Deny unanswered device permission requests on the tab. */
  resetPermissions(tabId: string): void;
  suspend(): void;
  /** Live attempt key for this conversation, or null. */
  liveKey(sessionId: string): string | null;
  /** Desktop notification to the backend when takeover starts or an existing human turn (human or takeover) ends. */
  human(note: BrowserHumanNote): void;
}

/** Human turn end notification. Set auto only for automatic return. */
const endNote = (sessionId: string, tabId: string, why: TakeoverEnd, auto?: BrowserGiveBackAuto): BrowserHumanEnd =>
  ({ kind: 'browser-human-end', sessionId, tabId, why, ...(auto ? { auto } : {}) });

/** Live attempt key of the conversation using the tab at takeover, or null. A different attempt triggers automatic return. */
const takeoverAttempts = new WeakMap<object, string | null>();

/** A missing or different recorded attempt indicates first use of a held tab by this attempt. The same attempt follows takeover rules. */
export const takeoverStale = (tab: TakeoverTab, attemptKey: string): boolean => tab.info.takeover?.state === 'held' && takeoverAttempts.get(tab) !== attemptKey;

/** Clear takeover on return, automatic reclaim, tab close, sharing changes or backend request. Report the reason if takeover was active. */
export function endTakeover<T extends TakeoverTab>(tab: T, why: TakeoverEnd, deps: TakeoverDeps<T>, auto?: BrowserGiveBackAuto): void {
  const had = tab.info.takeover;
  delete tab.info.takeover;
  takeoverAttempts.delete(tab);
  if (had) {
    stopGiveBack(tab);
    // Deny pending device requests so stale prompts cannot grant access after return.
    deps.resetPermissions(tab.info.id);
    // The user may have changed the page. Invalidate refs and clear the human turn marker so the agent reads again.
    tab.humanGen++;
    tab.userTurn = false;
    tab.refs.clear();
    tab.readSeq = deps.nextRead();
  }
  if (had) { deps.changed(tab); deps.suspend(); deps.human(endNote(had.sessionId, tab.info.id, why, auto)); }
}

/** Tab fields used when ending a handoff. */
export interface HandoffTab {
  human: { sessionId: string } | null;
  humanGen: number;
  readSeq: number;
  refs: { clear(): void };
  info: { id: string; handoff?: unknown; giveBackAt?: number };
}

/** On automatic return, end handoff and takeover in the same order as the panel's return button. */
export function giveBackNow<T extends TakeoverTab & HandoffTab>(tab: T, auto: BrowserGiveBackAuto, deps: TakeoverDeps<T>): void {
  if (tab.human) endHandoff(tab, 'returned', deps, auto);
  endTakeover(tab, 'returned', deps, auto);
}

/** Start the automatic return timer for handoff or takeover. touched indicates prior human interaction. */
function startClock<T extends TakeoverTab & HandoffTab>(tab: T, touched: boolean, deps: TakeoverDeps<T>): void {
  startGiveBack(tab, touched, { changed: deps.changed, giveBack: (target, auto) => giveBackNow(target, auto, deps) });
}

/** Record handoff, increment human generation, update tab info, clear the human turn flag and start the timer as untouched. */
export function beginHandoff<T extends TakeoverTab & HandoffTab>(tab: T, human: NonNullable<T['human']> & { reason: string }, deps: TakeoverDeps<T>): void {
  tab.human = human;
  tab.humanGen++;
  tab.info.handoff = { sessionId: human.sessionId, reason: human.reason };
  tab.userTurn = false;
  startClock(tab, false, deps);
}

/** Clear handoff and notify the backend if active and why is set. Null means internal cleanup such as cancellation or generation change. */
export function endHandoff<T extends HandoffTab>(tab: T, why: Exclude<TakeoverEnd, 'taken'> | null, deps: { changed(tab: T): void; nextRead(): number; suspend(): void; human(note: BrowserHumanNote): void }, auto?: BrowserGiveBackAuto): void {
  const had = tab.human;
  tab.human = null;
  delete tab.info.handoff;
  if (had) {
    stopGiveBack(tab);
    tab.humanGen++;
    // On every human turn end, clear refs and increment the read generation because the page may have changed.
    // Increment tab.doc only on actual navigation (did-navigate or frameNavigated) to preserve network body attribution.
    tab.refs.clear();
    tab.readSeq = deps.nextRead();
  }
  if (had) { deps.changed(tab); deps.suspend(); if (why) deps.human(endNote(had.sessionId, tab.info.id, why, auto)); }
}

/**
 * Announce starting, interrupt the active action with 'user' (drag cleanup releases the mouse), then wait up to TAKEOVER_SETTLE_MS.
 * Clear refs and mark held unless returned or closed meanwhile. human-input.ts triggers on the first human click or key in an AI tab. remote-view.ts calls before dispatch.
 */
export async function beginTakeover<T extends TakeoverTab & HandoffTab>(tab: T, deps: TakeoverDeps<T>): Promise<void> {
  if (!deps.agentUses(tab)) throw new Error(t('desktopBrowser.error.takeoverNotAgentTab'));
  if (tab.info.takeover || tab.human) return;
  const sessionId = (tab.info.ownerSessionId ?? tab.info.sharedSessionId) as string;
  tab.info.takeover = { sessionId, state: 'starting' };
  delete tab.info.blocked; // Human control allows navigation, so clear the AI block notice.
  takeoverAttempts.set(tab, deps.liveKey(sessionId));
  // Notify the backend to reclaim this tab on human messages regardless of attempt. endTakeover signals withdrawal.
  deps.human({ kind: 'browser-human-start', sessionId, tabId: tab.info.id });
  tab.humanGen++;
  deps.glowOff(tab);
  for (const controller of [...tab.running]) controller.abort('user');
  deps.changed(tab);
  const taken = (): boolean => !tab.closed && tab.info.takeover !== undefined;
  const settled = await settleTakeover({ idle: () => tab.running.size === 0 && tab.dispatching === 0, gone: () => !taken() });
  if (!taken()) return;
  // If cleanup is incomplete, withdraw takeover and ask the user to retry.
  if (settled === 'timeout') {
    deps.log(`takeover withdrawn: running agent action did not settle · ${tab.info.id}`);
    endTakeover(tab, 'returned', deps);
    throw new Error(t('desktopBrowser.error.takeoverUnsettled'));
  }
  tab.refs.clear();
  tab.readSeq = deps.nextRead();
  tab.info.takeover = { sessionId, state: 'held' };
  tab.humanGen++;
  // Takeover starts with a human press, so count it as touched immediately.
  startClock(tab, true, deps);
  deps.changed(tab);
  deps.suspend();
}

/**
 * Wait up to maxMs for the agent action to become idle. Stop immediately if gone indicates return or closure.
 * 'idle' means cleanup finished, 'timeout' means the deadline elapsed and 'gone' means no further wait is needed.
 */
export async function settleTakeover(deps: { idle(): boolean; gone(): boolean; maxMs?: number }): Promise<'idle' | 'timeout' | 'gone'> {
  const maxMs = deps.maxMs ?? TAKEOVER_SETTLE_MS;
  for (let waited = 0; ; waited += TAKEOVER_POLL_MS) {
    if (deps.gone()) return 'gone';
    if (deps.idle()) return 'idle';
    if (waited >= maxMs) return 'timeout';
    await new Promise<void>(done => setTimeout(done, TAKEOVER_POLL_MS));
  }
}
