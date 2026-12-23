import type { WebContents } from 'electron';
import type { IpcEventChannel } from '../../shared/ipc-channels';
import type { PreviewChoice } from '../../shared/preview-bridge';
import { agentInputCovers } from './tab-view';

/**
 * Collect mockup choices marked by AI with data-lair-choice="option label" and data-lair-question="question header" for multiple questions.
 * After each page load install an isolated-world collector and report human clicks via lair:browser-choice without polling or timers.
 * Await one promise for the next choice. release ends it immediately on navigation, tab close or reload.
 * Skip human tabs without a conversation owner assigned by openForAgent.
 */

/** Isolated world separate from picking 1700, page menu 1701 and copying 1702. */
export const CHOICE_WORLD = 1703;
const LABEL_MAX = 200;
/** Await the next choice. Resolve with null when stopped or superseded. */
const NEXT_CODE = 'window.__lairChoice ? window.__lairChoice.next() : null';
const STOP_CODE = 'window.__lairChoice && window.__lairChoice.stop()';
/** Restore the previous selection after discarding a nonhuman choice. */
const undoCode = (question: string): string => `window.__lairChoice && window.__lairChoice.undo(${JSON.stringify(question)})`;

/** Run only in isolation without exposing anything to the main world. Return false without installing on pages lacking options. */
const CHOICE_SCRIPT = `(() => {
  if (window.__lairChoice) return true;
  if (!document.querySelector('[data-lair-choice]')) return false;
  const COLOR = '#4ea1ff';
  const LABEL_MAX = ${LABEL_MAX};
  const queue = [];
  let waiter = null;
  let hover = null;
  const saved = new WeakMap();
  const picked = new Map();
  // Keep each previous selection to restore it if the app rejects the new choice as AI input.
  const prev = new Map();
  const choiceOf = (event) => (event.target && event.target.closest ? event.target.closest('[data-lair-choice]') : null);
  const questionOf = (el) => { const holder = el.closest('[data-lair-question]'); return holder ? String(holder.getAttribute('data-lair-question') || '').trim().slice(0, LABEL_MAX).replace(/[\\uD800-\\uDBFF]$/, '') : ''; };
  const isPicked = (el) => { for (const item of picked.values()) if (item === el) return true; return false; };
  const mark = (el, width, style) => {
    if (!saved.has(el)) saved.set(el, [el.style.outline, el.style.outlineOffset]);
    el.style.outline = width + 'px ' + style + ' ' + COLOR;
    el.style.outlineOffset = '2px';
  };
  const unmark = (el) => {
    const old = saved.get(el);
    if (!old) return;
    el.style.outline = old[0];
    el.style.outlineOffset = old[1];
    saved.delete(el);
  };
  const setHover = (el) => {
    if (el === hover) return;
    if (hover && !isPicked(hover)) unmark(hover);
    hover = el;
    if (el && !isPicked(el)) mark(el, 2, 'dashed');
  };
  const deliver = (item) => {
    if (waiter) { const done = waiter; waiter = null; done(item); return; }
    if (queue.length < 20) queue.push(item);
  };
  const handlers = {
    mouseover: (event) => setHover(choiceOf(event)),
    mouseout: (event) => { if (!event.relatedTarget) setHover(null); },
    click: (event) => {
      // Accept only human clicks outside pick mode, when the overlay has no data-lair-pick host.
      if (!event.isTrusted || document.querySelector('[data-lair-pick]')) return;
      const el = choiceOf(event);
      if (!el) return;
      const label = String(el.getAttribute('data-lair-choice') || '').trim().slice(0, LABEL_MAX).replace(/[\\uD800-\\uDBFF]$/, '');
      if (!label) return;
      const question = questionOf(el);
      const before = picked.get(question);
      prev.set(question, before || null);
      if (before && before !== el) unmark(before);
      unmark(el);
      mark(el, 4, 'solid');
      picked.set(question, el);
      hover = el;
      deliver(question ? { label, question, at: Date.now() } : { label, at: Date.now() });
    },
  };
  for (const name of Object.keys(handlers)) document.addEventListener(name, handlers[name], true);
  window.__lairChoice = {
    next: () => new Promise((resolve) => {
      if (queue.length) { resolve(queue.shift()); return; }
      if (waiter) waiter(null);
      waiter = resolve;
    }),
    undo: (question) => {
      const el = picked.get(question);
      if (el) unmark(el);
      const before = prev.get(question);
      prev.delete(question);
      if (before) { mark(before, 4, 'solid'); picked.set(question, before); } else picked.delete(question);
      hover = null;
    },
    stop: () => {
      for (const name of Object.keys(handlers)) document.removeEventListener(name, handlers[name], true);
      for (const el of [hover, ...picked.values()]) if (el) unmark(el);
      picked.clear();
      prev.clear();
      if (waiter) { const done = waiter; waiter = null; done(null); }
      delete window.__lairChoice;
    },
  };
  return true;
})()`;

/** Required structural subset of preview-browser.ts Tab. */
export interface ChoiceTab {
  closed: boolean;
  picking: boolean;
  view: { webContents: WebContents };
  info: { id: string; ownerSessionId?: string };
}

export interface ChoiceDeps {
  send(channel: IpcEventChannel, payload: unknown): void;
}

/** One wait per tab. Increment gen to invalidate earlier waits and call stop to end them immediately. WeakMap avoids extra tab fields. */
interface Listen { gen: number; stop: (() => void) | null }

/** Convert collector data to a UI choice or null for malformed input. */
function choiceOf(raw: unknown, tabId: string, sessionId: string): PreviewChoice | null {
  if (!raw || typeof raw !== 'object') return null;
  const { label, question } = raw as { label?: unknown; question?: unknown };
  if (typeof label !== 'string' || !label.trim()) return null;
  return {
    tabId, sessionId, label: label.slice(0, LABEL_MAX).replace(/[\uD800-\uDBFF]$/, ''),
    ...(typeof question === 'string' && question.trim() ? { question: question.slice(0, LABEL_MAX).replace(/[\uD800-\uDBFF]$/, '') } : {}),
  };
}

export function createBrowserChoice<T extends ChoiceTab>(deps: ChoiceDeps) {
  const { send } = deps;
  const listens = new WeakMap<T, Listen>();
  const listenOf = (tab: T): Listen => {
    let listen = listens.get(tab);
    if (!listen) { listen = { gen: 0, stop: null }; listens.set(tab, listen); }
    return listen;
  };

  /** Invalidate and immediately resolve one wait. */
  function cancel(entry: Listen): number {
    entry.gen++;
    const stop = entry.stop;
    entry.stop = null;
    stop?.();
    return entry.gen;
  }

  /** Repeatedly forward choices to the UI until null, stale or tab or view removal. */
  async function listen(tab: T, contents: WebContents, gen: number): Promise<void> {
    const state = listenOf(tab);
    while (state.gen === gen && !tab.closed && !contents.isDestroyed() && tab.view.webContents === contents) {
      const ended = new Promise<null>(resolve => { state.stop = () => resolve(null); });
      let raw: unknown;
      try { raw = await Promise.race([contents.executeJavaScriptInIsolatedWorld(CHOICE_WORLD, [{ code: NEXT_CODE }]) as Promise<unknown>, ended]); } catch { return; }
      if (state.gen !== gen || raw === null || raw === undefined) return;
      const sessionId = tab.info.ownerSessionId;
      // Discard clicks from AI commands such as browser_click if timestamps are absent or inside AI input intervals.
      // Restore previous mockup selection on discard to match the question card and banner.
      const at = (raw as { at?: unknown }).at;
      if (!sessionId || tab.picking || typeof at !== 'number' || agentInputCovers(contents, at)) {
        const question = (raw as { question?: unknown }).question;
        contents.executeJavaScriptInIsolatedWorld(CHOICE_WORLD, [{ code: undoCode(typeof question === 'string' ? question : '') }]).catch(() => undefined);
        continue;
      }
      const choice = choiceOf(raw, tab.info.id, sessionId);
      if (choice) send('lair:browser-choice', choice);
    }
  }

  /** Install and wait on did-finish-load except for human tabs without a conversation owner. */
  async function attach(tab: T): Promise<void> {
    if (tab.closed || !tab.info.ownerSessionId) return;
    const contents = tab.view.webContents;
    if (contents.isDestroyed()) return;
    const gen = cancel(listenOf(tab));
    try {
      const installed = await contents.executeJavaScriptInIsolatedWorld(CHOICE_WORLD, [{ code: CHOICE_SCRIPT }]) as unknown;
      if (installed !== true || listenOf(tab).gen !== gen) return;
    } catch { return; }
    await listen(tab, contents, gen);
  }

  /** On navigation or tab close resolve waits immediately and remove collectors from live pages. */
  function release(tab: T): void {
    const state = listens.get(tab);
    if (!state) return;
    cancel(state);
    const contents = tab.view.webContents as WebContents | undefined;
    if (contents && !contents.isDestroyed()) contents.executeJavaScriptInIsolatedWorld(CHOICE_WORLD, [{ code: STOP_CODE }]).catch(() => undefined);
  }

  return { attach, release };
}
