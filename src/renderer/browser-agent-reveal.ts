// Decide synchronously in constant time whether a new AI tab, initial write or handoff should reveal the closed browser panel. Never scan the list.
// showBrowser in browser-panel.ts (inside openQuietly) opens it. Only event markers change here.
// Callers supply the inputs to avoid a circular import with browser-panel.
import type { PreviewTab } from '../shared/contracts.js';

/** New tabs and handoffs (fresh) may open the panel. Follow writes (seen) only and mark popups (popup) with a dot only. */
export type AgentEvent = 'fresh' | 'seen' | 'popup' | '';

/** When relay-browser refreshes web or connected tabs, agentMissed flags AI actions completed between reads. This UI flag never travels over the wire. */
export type RevealTab = PreviewTab & { agentMissed?: true };

/** Choose before insertion so a popup cannot steal even a fallback selection with no saved history. */
export function selectionOnArrival(
  tab: PreviewTab, before: string | undefined, inSession: boolean, owned: boolean, editing: boolean,
): string | undefined {
  if (tab.openerTabId && before) return before;
  if (inSession) return owned || editing ? before : tab.id;
  return tab.ownerSessionId && before ? before : tab.id;
}

/** Groups loading tabs (key to concurrent read count). Arrivals during restoration are not user-created tabs. */
const reading = new Map<string, number>();

/**
 * Track the read for group key. Skip selectionOnArrival while readingTabs is true.
 * Restored tabs report in page load order. Selecting the last arrival would override and overwrite the saved active tab for each window.
 */
export async function whileReading<T>(key: string, read: () => Promise<T>): Promise<T> {
  reading.set(key, (reading.get(key) ?? 0) + 1);
  try {
    return await read();
  } finally {
    const left = (reading.get(key) ?? 1) - 1;
    if (left > 0) reading.set(key, left); else reading.delete(key);
  }
}

/** Is group key loading tabs? */
export function readingTabs(key: string): boolean {
  return reading.has(key);
}

/** Owned tabs first reported idle. Remove on activation and evict oldest first at QUIET_MAX to bound closed tab IDs. */
const quietNew = new Set<string>();
const QUIET_MAX = 200;

/**
 * Classify one tab update and update wasActive and wasHandoff. owned indicates an owning chat.
 * Writes on an existing tab are 'seen' so closing the panel sticks. A new tab already writing is still 'fresh'.
 */
export function agentEvent(change: RevealTab, isNew: boolean, owned: boolean, wasActive: Set<string>, wasHandoff: Set<string>): AgentEvent {
  let event: AgentEvent = '';
  // Count agentMissed on web or connected refresh as a start, but omit it from wasActive since the action ended.
  if (change.agentActive || change.agentMissed) {
    // A blank page load may announce a new AI tab as idle. Treat its first activity as a new tab too.
    if (!wasActive.has(change.id)) event = owned && (isNew || quietNew.has(change.id)) ? 'fresh' : 'seen';
    quietNew.delete(change.id);
  }
  if (change.agentActive) wasActive.add(change.id); else wasActive.delete(change.id);
  if (change.handoff) {
    if (!wasHandoff.has(change.id)) { wasHandoff.add(change.id); event = 'fresh'; }
  } else wasHandoff.delete(change.id);
  // Follow silently registered owned tabs without opening the panel. Follow popups only from their first AI action or handoff.
  if (!event && isNew && owned && !change.agentActive && !change.handoff) {
    event = change.openerTabId ? 'popup' : 'seen';
    if (quietNew.size >= QUIET_MAX) quietNew.delete(quietNew.values().next().value!);
    quietNew.add(change.id);
  }
  return event;
}

/**
 * Reveal only a closed, unpinned panel for the focused owning chat.
 * As in screen.browser-tab-show, protect file tabs from being cleared by opening. Apply the same test to remote tabs.
 */
export function shouldOpenPanel(owners: readonly string[], focus: string | undefined, pinned: boolean, panelOpen: boolean, viewerTabs: number): boolean {
  if (!focus || pinned || panelOpen || viewerTabs > 0) return false;
  return owners.includes(focus);
}

/**
 * Return false locally if a connected window, web client or phone initiated the AI command using this tab (agentRemote). Only the initiating client opens its panel.
 * Tab events carry this flag even when hidden windows skip chat updates. Return true for connected and web views, local requests and older requests of unknown origin.
 */
export function sentHere(tab: PreviewTab): boolean {
  return window.lair?.remote?.mode === 'remote' || !tab.agentRemote;
}
