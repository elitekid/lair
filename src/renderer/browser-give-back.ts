// Countdown until an idle tab under user control automatically returns to the AI.
// Track each element's tab ID and update only its text on one shared one-second timer, like agentClocks in browser-agent-bar.ts. Avoid rerendering cards or rows.
// Import only shared and ./util.js to avoid cycles. The panel supplies tab lookup via setGiveBackTabs when wiring row components.
import type { PreviewTab } from '../shared/contracts.js';
import { BROWSER_GIVE_BACK_IDLE_MS } from '../shared/browser-wait.js';
import { t } from '../shared/i18n/browser.js';
import { node } from './util.js';

let lookup: ((tabId: string) => PreviewTab | undefined) | null = null;

/** Store a lookup for the latest tab data by ID. */
export function setGiveBackTabs(find: (tabId: string) => PreviewTab | undefined): void {
  lookup = find;
}

// Hide and unregister elements this long after the last known deadline or creation so missing deadlines cannot keep the timer running forever, e.g. after restart without a tab.
// Allow several 2–5 second tab polls because web tasks and remote windows can render cards before tab data arrives.
const MISS_LIMIT_MS = 30_000;
const clocks = new Map<HTMLElement, { tabId: string; seenAt: number }>();
let timer = 0;

/** Time remaining until giveBackAt, or undefined without a deadline. */
function remainText(tabId: string): string | undefined {
  const at = lookup?.(tabId)?.giveBackAt;
  if (at === undefined) return undefined;
  const ms = at - Date.now();
  if (ms <= 0) return t('browser.giveBack.soon');
  const total = Math.ceil(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  const time = m > 0 ? t('browser.giveBack.minSec', { m, s }) : t('browser.giveBack.sec', { s });
  return t('browser.giveBack.in', { time });
}

/** Update the text and return true if a deadline was found. */
function paintClock(el: HTMLElement, tabId: string): boolean {
  const text = remainText(tabId);
  const hide = text === undefined;
  if (el.hidden !== hide) el.hidden = hide;
  if (text !== undefined && el.textContent !== text) el.textContent = text;
  return !hide;
}

function stopIfIdle(): void {
  if (!clocks.size && timer) { window.clearInterval(timer); timer = 0; }
}

/** Paint the countdown immediately and register it for one-second updates. The timer drops detached elements. */
export function giveBackCountdown(tabId: string): HTMLElement {
  const el = node('span', 'browser-give-back');
  el.title = t('browser.giveBack.hint', { minutes: BROWSER_GIVE_BACK_IDLE_MS / 60000 });
  paintClock(el, tabId);
  clocks.set(el, { tabId, seenAt: Date.now() });
  if (!timer) {
    timer = window.setInterval(() => {
      for (const [element, entry] of Array.from(clocks)) {
        if (!element.isConnected) { clocks.delete(element); continue; }
        if (paintClock(element, entry.tabId)) { entry.seenAt = Date.now(); continue; }
        if (Date.now() - entry.seenAt >= MISS_LIMIT_MS) { element.hidden = true; clocks.delete(element); }
      }
      stopIfIdle();
    }, 1000);
  }
  return el;
}
