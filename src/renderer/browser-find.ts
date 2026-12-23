// Browser find bar below the toolbar with input, N/M count, previous, next and close controls.
// Reuse the chat find bar classes (.pane-find in find.ts). Debounce new queries by 100 ms. Enter and navigation buttons step through matches.
// Increment gen for each search and pass it in options. Only update the count on matching gen and tab ID in onFound, without redrawing the panel.
// dispose releases timers and subscriptions on teardown. Avoid importing find.ts because chat find commands call browserFindFromMenu here.
// screen.browser-find can search hidden shared tabs without the panel. Cache late final results briefly per tab for screen.browser-find-result.
// Keep the cache's onFound subscription and expiry timer only while AI searches are cached or pending.
// Even completed results expire on navigation or a new search, so stay subscribed until the last entry expires.
import type { PreviewBrowserBridge, PreviewTab } from '../shared/contracts.js';
import type { PreviewFound } from '../shared/preview-tab.js';
import { t } from '../shared/i18n/browser.js';
import { MAC_KEYS } from './mac-keys.js';
import { icon } from './icon-render.js';
import { node } from './util.js';

/** Input debounce interval */
const DEBOUNCE_MS = 100;
/** Maximum wait for an AI screen command */
const AI_WAIT_MS = 1500;
/** Retention period for late results read via screen.browser-find-result. Delete expired entries. */
const AI_RESULT_TTL_MS = 60_000;
/** AI search limit per tab. Evict oldest first. */
const AI_RESULTS_PER_TAB = 4;

export interface FindDeps {
  /** Tab currently displayed in the panel */
  tab(): PreviewTab | undefined;
  /** Find bridge, undefined for image-based tabs, web and remote windows. Also hide find if the method is missing. */
  bridge(tab: PreviewTab | undefined): PreviewBrowserBridge | undefined;
  /** Bridge for onFound and onFindShortcut subscriptions */
  events(): PreviewBrowserBridge | undefined;
  /** Panel root used by app menu find to check focus */
  root(): HTMLElement | undefined;
  /** Resend bounds when the bar appears or disappears */
  schedule(): void;
  fail(reason: unknown): void;
}

export type FindWhat = 'open' | 'next' | 'previous';

export interface FindBar {
  el: HTMLElement;
  /** On tab updates, close the bar and stop searching only if the tab changed or find became unavailable. */
  update(): void;
  /** Open and focus the input. Return false if unavailable. */
  open(): boolean;
  /** AI search in this tab. Return null on empty input (also stop) or dispatch failure. On timeout, found is null. */
  search(tab: PreviewTab, text: string, forward: boolean, next: boolean, sessionId: string): Promise<AiFindOutcome | null>;
  dispose(): void;
}

/** found holds the final result if received in time, otherwise null. Use findId with aiFindResult for late results. */
export interface AiFindOutcome { found: PreviewFound | null; findId: string }
/** aiFindResult returns null for missing, navigated, closed, replaced, superseded or expired searches. failed indicates desktop rejection after the initial reply. */
export type AiFindRead = { state: 'pending' } | { state: 'failed' } | { state: 'done'; active: number; matches: number };

/**
 * One AI search. Only the calling sessionId can read it. The desktop echoes gen in results.
 * doc records the initial URL without the fragment. A change at read time invalidates results even for remote tabs without reset events.
 */
/** loading records whether the tab was loading at search start. A subsequent load invalidates results even at the same URL. */
interface AiFindEntry { findId: string; sessionId: string; gen: number; doc: string; loading: boolean; at: number; state: 'pending' | 'done' | 'failed' | 'invalid'; active: number; matches: number }
/** Initial hidden-tab wait. done receives the final result or null on timeout or invalidation. fail handles rejection before the first reply. */
interface HiddenWait { gen: number; done(found: PreviewFound | null): void; fail(reason: unknown): void }

/** Cache the latest AI_RESULTS_PER_TAB searches per tab for AI_RESULT_TTL_MS */
const aiResults = new Map<string, AiFindEntry[]>();
/** Hidden searches awaiting initial replies, one per tab */
const hiddenWaits = new Map<string, HiddenWait>();
/**
 * Last hidden query and generation. Step through matches only for identical queries. This state outlives cache entries.
 * Clear only on stop (empty input, stop event, rejection or user search) or tab change (navigation, reload or close).
 */
const hiddenSent = new Map<string, { text: string; gen: number }>();
/** Release onFound, onTab and the expiry timer together once the cache and wait list are empty. */
let aiEvents: PreviewBrowserBridge | undefined;
let aiStopFound: (() => void) | undefined;
let aiStopTab: (() => void) | undefined;
let aiTimer: number | undefined;
/** Scheduled expiry or Infinity without a timer. Reuse the timer if the earliest expiry stays unchanged. */
let aiTimerAt = Infinity;

/** Document URL excluding same-document fragment navigation */
const docOf = (url: string): string => url.split('#', 1)[0] ?? '';

/** Clear cached searches and the last hidden query together only on actual stop or tab change. */
function dropAiTab(tabId: string): void {
  aiResults.delete(tabId);
  hiddenSent.delete(tabId);
}

/** Purge expired entries on access or timer ticks only. Preserve the last hidden query for stepping through matches. */
function pruneAi(now: number): void {
  for (const [tabId, list] of aiResults) {
    const kept = list.filter(entry => now - entry.at <= AI_RESULT_TTL_MS);
    if (!kept.length) aiResults.delete(tabId);
    else if (kept.length !== list.length) aiResults.set(tabId, kept);
  }
}

/** Check for cached searches or pending initial replies. Even completed results need navigation events for invalidation. */
const aiHeld = (): boolean => hiddenWaits.size > 0 || aiResults.size > 0;

/** Release subscriptions and timer when idle. */
function releaseAiIfIdle(): void {
  if (aiHeld()) return;
  aiStopFound?.();
  aiStopFound = undefined;
  aiStopTab?.();
  aiStopTab = undefined;
  aiEvents = undefined;
  window.clearTimeout(aiTimer);
  aiTimer = undefined;
  aiTimerAt = Infinity;
}

/** Schedule cleanup at the earliest expiry including completed searches. Keep unchanged deadlines. With no entries, remove the timer and release subscriptions if idle. */
function scheduleSweep(): void {
  let first = Infinity;
  for (const list of aiResults.values()) for (const entry of list) first = Math.min(first, entry.at + AI_RESULT_TTL_MS);
  if (first !== Infinity && aiTimer !== undefined && first === aiTimerAt) return;
  window.clearTimeout(aiTimer);
  aiTimer = undefined;
  aiTimerAt = Infinity;
  if (first !== Infinity) {
    aiTimerAt = first;
    aiTimer = window.setTimeout(sweepAi, Math.max(0, first - Date.now()) + 1);
  } else releaseAiIfIdle();
}

function sweepAi(): void {
  aiTimer = undefined;
  aiTimerAt = Infinity;
  pruneAi(Date.now());
  scheduleSweep();
}

/** Finish the hidden-tab wait, matching the generation if gen is supplied. */
function endHiddenWait(tabId: string, found: PreviewFound | null = null, gen?: number): void {
  const wait = hiddenWaits.get(tabId);
  if (!wait || (gen !== undefined && wait.gen !== gen)) return;
  hiddenWaits.delete(tabId);
  wait.done(found);
}

/** Update the cache from onFound. Reset clears entries and last query on main navigation, tab closure, stop, replacement or ownership change. */
function aiFound(event: PreviewFound): void {
  const list = aiResults.get(event.tabId);
  // Recheck the timer only after deletions or result updates that can change expiry. Skip scans for tabs without AI entries.
  let moved = false;
  if (event.reset) {
    endHiddenWait(event.tabId);
    dropAiTab(event.tabId);
    moved = Boolean(list);
  } else {
    endHiddenWait(event.tabId, event, event.gen);
    for (const entry of list ?? []) {
      if (entry.state === 'invalid') continue;
      if (entry.gen === event.gen && entry.state === 'pending') {
        entry.state = 'done';
        entry.active = event.active;
        entry.matches = event.matches;
        entry.at = Date.now();
        moved = true;
      } else if (entry.gen < event.gen) {
        // A newer search on this tab, including a user search, supersedes even completed results with stale positions.
        entry.state = 'invalid';
      }
    }
  }
  if (moved) scheduleSweep(); else releaseAiIfIdle();
}

/**
 * Update from tab events. Close clears entries and the last query. A new load, including reload, invalidates earlier searches.
 * Hidden remote tabs lack reset events, so URL comparisons alone miss reloads.
 */
function aiTab(tab: PreviewTab | { id: string; closed: true }): void {
  const list = aiResults.get(tab.id);
  if ('closed' in tab && tab.closed) {
    endHiddenWait(tab.id);
    dropAiTab(tab.id);
    if (list) scheduleSweep(); else releaseAiIfIdle();
    return;
  }
  if (!list || !('loading' in tab)) return;
  if (!tab.loading) { for (const entry of list) entry.loading = false; return; }
  let reloaded = false;
  for (const entry of list) {
    if (entry.loading || entry.state === 'invalid') continue;
    entry.state = 'invalid';
    reloaded = true;
  }
  if (reloaded) hiddenSent.delete(tab.id);
}

/** Subscribe unless already using this bridge. scheduleSweep sets the timer. Release only via releaseAiIfIdle. */
function watchAi(events: PreviewBrowserBridge | undefined): void {
  if (events === aiEvents) return;
  aiStopFound?.();
  aiStopTab?.();
  aiStopFound = events?.onFound?.(aiFound);
  aiStopTab = aiStopFound ? events?.onTab(aiTab) : undefined;
  aiEvents = aiStopFound ? events : undefined;
}

/** Supersede prior AI searches on this tab, including completed results and the last hidden query. */
function supersedeAi(tabId: string): void {
  hiddenSent.delete(tabId);
  for (const entry of aiResults.get(tabId) ?? []) entry.state = 'invalid';
}

/** Cache before dispatch and return findId. Invalidate earlier searches on the same tab. */
function beginAiFind(events: PreviewBrowserBridge | undefined, tab: PreviewTab, sessionId: string, gen: number): string {
  pruneAi(Date.now());
  supersedeAi(tab.id);
  const findId = crypto.randomUUID();
  const list = aiResults.get(tab.id) ?? [];
  list.push({ findId, sessionId, gen, doc: docOf(tab.url), loading: tab.loading, at: Date.now(), state: 'pending', active: 0, matches: 0 });
  while (list.length > AI_RESULTS_PER_TAB) list.shift();
  aiResults.set(tab.id, list);
  watchAi(events);
  scheduleSweep();
  return findId;
}

/** Invalidate pending searches that cannot receive final results after stopping. Preserve received results. */
function stopAiPending(tabId: string): void {
  const list = aiResults.get(tabId);
  if (!list) return;
  for (const entry of list) if (entry.state === 'pending') entry.state = 'invalid';
  scheduleSweep();
}

/** Mark this generation's pending search failed on desktop rejection after the initial reply. */
function failAiFind(tabId: string, gen: number): void {
  for (const entry of aiResults.get(tabId) ?? []) {
    if (entry.gen !== gen || entry.state !== 'pending') continue;
    entry.state = 'failed';
    entry.at = Date.now();
  }
  scheduleSweep();
}

/** Remove an unsent AI search from the cache. */
function dropAiFind(tabId: string, findId: string): void {
  const list = aiResults.get(tabId);
  if (!list) return;
  const kept = list.filter(entry => entry.findId !== findId);
  if (kept.length) aiResults.set(tabId, kept); else aiResults.delete(tabId);
  scheduleSweep();
}

/**
 * screen.browser-find-result returns the calling session's final result for this tab or null if missing or invalid. Caller checks current sharing.
 * Use the latest tab snapshot. Invalidate on URL change or a new load since search start, including same-URL reloads.
 */
export function aiFindResult(tab: PreviewTab, findId: string, sessionId: string): AiFindRead | null {
  pruneAi(Date.now());
  const entry = aiResults.get(tab.id)?.find(item => item.findId === findId && item.sessionId === sessionId);
  if (!entry || entry.state === 'invalid') return null;
  if (entry.doc !== docOf(tab.url) || (tab.loading && !entry.loading)) { entry.state = 'invalid'; return null; }
  if (entry.state === 'failed') return { state: 'failed' };
  return entry.state === 'pending' ? { state: 'pending' } : { state: 'done', active: entry.active, matches: entry.matches };
}

/** On stop, clear the hidden query, initial wait and pending cache entries. Caller sends stop exactly once. */
function forgetHidden(tabId: string): void {
  hiddenSent.delete(tabId);
  endHiddenWait(tabId);
  stopAiPending(tabId);
}

/** Propagate hidden search rejection through the initial wait or record failure under findId after the initial reply. */
function failHiddenFind(tabId: string, gen: number, reason: unknown): void {
  if (hiddenSent.get(tabId)?.gen === gen) hiddenSent.delete(tabId);
  const wait = hiddenWaits.get(tabId);
  if (wait?.gen === gen) {
    hiddenWaits.delete(tabId);
    wait.fail(reason);
    return;
  }
  failAiFind(tabId, gen);
}

/**
 * Search a hidden tab without opening the panel or changing the user's find bar or count. Empty input stops that tab's search and returns null.
 * Reply on rejection (throw), final event or AI_WAIT_MS, whichever comes first. Do not await remote find calls as web and connected windows wait for final results.
 * On timeout found is null. Cache late results and rejections for aiFindResult.
 */
export async function searchHiddenForAi(bridge: PreviewBrowserBridge, tab: PreviewTab, text: string, forward: boolean, next: boolean, sessionId: string): Promise<AiFindOutcome | null> {
  const find = bridge.find;
  const stopFind = bridge.stopFind;
  if (!find || !stopFind) return null;
  if (!text) {
    forgetHidden(tab.id);
    await stopFind.call(bridge, tab.id);
    return null;
  }
  const gen = ++lastGen;
  const again = next && hiddenSent.get(tab.id)?.text === text;
  endHiddenWait(tab.id);
  const findId = beginAiFind(bridge, tab, sessionId, gen);
  hiddenSent.set(tab.id, { text, gen });
  const first = new Promise<PreviewFound | null>((resolve, reject) => {
    const timer = window.setTimeout(() => endHiddenWait(tab.id, null, gen), AI_WAIT_MS);
    hiddenWaits.set(tab.id, {
      gen,
      done: value => { window.clearTimeout(timer); resolve(value); },
      fail: reason => { window.clearTimeout(timer); reject(reason); },
    });
  });
  void (async () => { await find.call(bridge, tab.id, text, { forward, next: again, gen }); })().catch(reason => failHiddenFind(tab.id, gen, reason));
  try {
    return { found: await first, findId };
  } catch (reason) {
    dropAiFind(tab.id, findId);
    throw reason;
  }
}

let live: { fromMenu(action: FindWhat): boolean } | null = null;
let lastGen = 0;

/** Called by runFind in find.ts. Handle menu Cmd/Ctrl+F or G and return true when browser panel focus routes find here instead of chat. */
export function browserFindFromMenu(action: FindWhat): boolean {
  return live ? live.fromMenu(action) : false;
}

const composing = (event: KeyboardEvent): boolean => event.isComposing || event.keyCode === 229;
const mac = (): boolean => MAC_KEYS;

export function createFindBar(deps: FindDeps): FindBar {
  const el = node('div', 'pane-find browser-find');
  el.hidden = true;
  el.setAttribute('role', 'search');
  const input = node('input', 'pane-find-input');
  input.type = 'text';
  input.spellcheck = false;
  input.placeholder = t('browser.find.placeholder');
  input.setAttribute('aria-label', t('browser.find.placeholder'));
  const count = node('span', 'pane-find-count');
  count.setAttribute('aria-live', 'polite');
  const button = (name: string, title: string, iconName: string): HTMLButtonElement => {
    const item = node('button', 'pane-action-btn pane-find-btn');
    item.type = 'button';
    item.dataset.find = name;
    item.title = title;
    item.setAttribute('aria-label', title);
    item.innerHTML = icon(iconName, 12);
    return item;
  };
  el.append(input, count,
    button('previous', `${t('browser.find.previous')} (${mac() ? '⇧⌘G' : 'Ctrl+Shift+G'})`, 'caret-up'),
    button('next', `${t('browser.find.next')} (${mac() ? '⌘G' : 'Ctrl+G'})`, 'caret-down'),
    button('close', `${t('browser.find.close')} (Esc)`, 'x'));

  let shown = false;
  let disposed = false;
  /** Tab where the bar opened */
  let shownTab = '';
  /** Last dispatched tab, bridge, query and generation. Accept only matching tab and generation. */
  let sent: { tabId: string; bridge: PreviewBrowserBridge; text: string; gen: number } | null = null;
  let timer: number | undefined;
  /** Result awaited by the AI command. Use reject to report desktop rejection to the command. */
  let waiting: { gen: number; resolve: (found: PreviewFound | null) => void; reject: (reason: unknown) => void; timer: number } | null = null;

  const setCount = (text: string, empty = false): void => {
    if (count.textContent !== text) count.textContent = text;
    count.classList.toggle('is-empty', empty);
  };
  const settle = (found: PreviewFound | null): void => {
    if (!waiting) return;
    const current = waiting;
    waiting = null;
    window.clearTimeout(current.timer);
    current.resolve(found);
  };
  const supported = (): boolean => {
    const tab = deps.tab();
    const bridge = deps.bridge(tab);
    return Boolean(tab && bridge && typeof bridge.find === 'function' && typeof bridge.stopFind === 'function');
  };

  /** Discard the search by changing generation to ignore late results and stop desktop find. */
  function stop(): void {
    window.clearTimeout(timer);
    timer = undefined;
    settle(null);
    setCount('');
    const last = sent;
    sent = null;
    lastGen = lastGen + 1;
    if (last) {
      stopAiPending(last.tabId);
      void last.bridge.stopFind?.(last.tabId)?.catch(() => undefined);
    }
  }

  /** Dispatch and return the generation or 0 on failure. Set next only for the same tab and query. */
  function run(text: string, forward: boolean, next: boolean): number {
    window.clearTimeout(timer);
    timer = undefined;
    const tab = deps.tab();
    const bridge = deps.bridge(tab);
    if (!tab || !bridge?.find) return 0;
    if (!text) { stop(); return 0; }
    const gen = ++lastGen;
    const again = next && sent?.tabId === tab.id && sent.text === text;
    sent = { tabId: tab.id, bridge, text, gen };
    // Supersede prior AI results on this tab, including searches started while hidden.
    supersedeAi(tab.id);
    void bridge.find(tab.id, text, { forward, next: again, gen }).catch(reason => {
      // Record rejection after the initial reply as failure. Superseded searches remain invalid.
      failAiFind(tab.id, gen);
      if (sent?.gen !== gen) return;
      setCount('');
      const current = waiting;
      if (current?.gen === gen) {
        waiting = null;
        window.clearTimeout(current.timer);
        current.reject(reason);
        return;
      }
      deps.fail(reason);
    });
    return gen;
  }

  function step(forward: boolean): void {
    // Start a new search if input is still pending.
    run(input.value, forward, timer === undefined);
  }

  function openBar(focus: boolean): boolean {
    if (disposed || !supported()) return false;
    if (!shown) {
      shown = true;
      shownTab = deps.tab()!.id;
      el.hidden = false;
      deps.schedule();
    }
    if (focus) { input.focus(); input.select(); }
    return true;
  }

  function closeBar(): void {
    if (!shown) return;
    shown = false;
    shownTab = '';
    stop();
    el.hidden = true;
    deps.schedule();
  }

  /** Shared page shortcut and menu handler. Next and previous only open the bar if closed or empty. */
  function perform(action: FindWhat): void {
    if (action === 'open' || !shown || !input.value) { openBar(true); return; }
    step(action === 'next');
  }

  input.addEventListener('input', () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => { timer = undefined; run(input.value, true, false); }, DEBOUNCE_MS);
  });
  input.addEventListener('keydown', event => {
    if (composing(event)) return;
    if (event.key === 'Enter') { if ((event.metaKey || event.ctrlKey) && event.shiftKey) return; event.preventDefault(); step(!event.shiftKey); }
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeBar(); }
    else if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'g') { event.preventDefault(); event.stopPropagation(); step(!event.shiftKey); }
  });
  el.addEventListener('click', event => {
    const target = (event.target as HTMLElement).closest<HTMLElement>('[data-find]');
    if (!target) return;
    if (target.dataset.find === 'close') closeBar();
    else step(target.dataset.find !== 'previous');
  });

  const events = deps.events();
  const stopFound = events?.onFound?.(event => {
    if (disposed) return;
    // Main document navigation invalidates scheduled input, dispatched searches and waits for this tab across all generations.
    if (event.reset) {
      if (event.tabId !== (sent?.tabId ?? shownTab)) return;
      window.clearTimeout(timer);
      timer = undefined;
      sent = null;
      lastGen = lastGen + 1;
      setCount('');
      settle(null);
      return;
    }
    if (!sent || event.tabId !== sent.tabId || event.gen !== sent.gen) return;
    setCount(event.matches > 0 ? t('browser.find.count', { n: event.active, m: event.matches }) : t('browser.find.none'), event.matches === 0);
    if (waiting?.gen === event.gen) settle(event);
  });
  const stopShortcut = events?.onFindShortcut?.(event => {
    if (disposed || deps.tab()?.id !== event.tabId) return;
    perform(event.action);
  });

  const self = {
    fromMenu(action: FindWhat): boolean {
      const root = deps.root();
      if (disposed || !root?.isConnected || !root.contains(root.ownerDocument.activeElement) || !supported()) return false;
      perform(action);
      return true;
    },
  };
  live = self;

  return {
    el,
    update() {
      if (disposed || !shown) return;
      if (!supported() || deps.tab()?.id !== shownTab) closeBar();
    },
    open: () => openBar(true),
    async search(tab, text, forward, next, sessionId) {
      if (disposed || deps.tab()?.id !== tab.id || !supported()) return null;
      if (!text) {
        // If the bar searched this tab, closeBar already called stop. Only clear hidden state so a second remote failure cannot override success.
        const stopSent = shown && sent?.tabId === tab.id;
        input.value = '';
        closeBar();
        if (stopSent) { forgetHidden(tab.id); return null; }
        // Otherwise stop the actual search, including searches started while hidden outside the bar, and clear hidden state.
        const bridge = deps.bridge(tab);
        return bridge ? await searchHiddenForAi(bridge, tab, '', forward, next, sessionId) : null;
      }
      openBar(false);
      input.value = text;
      settle(null);
      const gen = run(text, forward, next);
      if (!gen) return null;
      // Result events follow the bridge call, so caching here still catches late final results.
      const findId = beginAiFind(deps.events(), tab, sessionId, gen);
      try {
        const found = await new Promise<PreviewFound | null>((resolve, reject) => {
          waiting = { gen, resolve, reject, timer: window.setTimeout(() => settle(null), AI_WAIT_MS) };
        });
        return { found, findId };
      } catch (reason) {
        dropAiFind(tab.id, findId);
        throw reason;
      }
    },
    dispose() {
      if (disposed) return;
      stopFound?.();
      stopShortcut?.();
      if (shown) closeBar(); else stop();
      disposed = true;
      if (live === self) live = null;
    },
  };
}
