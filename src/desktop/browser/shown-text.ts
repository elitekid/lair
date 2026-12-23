// Tab visibility messages for tool results (panel or separate window). Accept only the required fields and functions.
import type { PreviewTab } from '../../shared/preview-tab';
import type { BrowserCall } from '../../shared/preview-agent';
import { engineText } from '../../shared/engine-text';
import { redactAgentTitle, redactAgentUrl } from './net-redact';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import { chromeSeenHere } from './chrome/seen-here';

/** Tab fields used in messages. */
export interface ShownTextTab { closed: boolean; shown: boolean; info: { ownerSessionId?: string } }

export interface ShownTextDeps<T extends ShownTextTab> {
  surface(): 'panel' | 'window';
  isVisible(tab: T): boolean;
  /** All open tabs. */
  allTabs(): Iterable<T>;
  /** Whether the separate window is minimized. May throw if absent. */
  hostMinimized(): boolean;
  /** Is a connected computer or web window receiving and displaying this tab's frames? */
  remoteShown(tab: T): boolean;
  /** If a protection message replaces the entire result, leave the visibility notice unreported. */
  replaced(tab: T): boolean;
}

/** Maximum wait for a newly opened tab to attach to the local panel before reporting visibility. */
export const PANEL_WAIT_MS = 800;
/** Allow longer for connected windows to open the panel and request a first frame after the open event. */
export const REMOTE_PANEL_WAIT_MS = 2500;

/** Tab fields for checking project membership and remote leases while waiting. */
export interface OpenWaitTab extends ShownTextTab { remoteLease: unknown; info: { ownerSessionId?: string; projectKey: string } }

export interface OpenWaitState<T extends OpenWaitTab> {
  tab: T;
  allTabs: Iterable<T>;
  remoteShown(tab: T): boolean;
  /** Did a connected window, web client or phone send the request (BrowserCall.remote)? */
  remote?: boolean;
}

export interface OpenWaitArgs<T extends OpenWaitTab> extends OpenWaitState<T> {
  /** Local visibility check used in result messages. */
  isVisible(tab: T): boolean;
  /** Action deadline in epoch milliseconds. */
  limitAt: number;
  signal: AbortSignal;
  pollMs: number;
}

/** With its panel closed, a connected window polls tabs every 5 s before opening the panel and receiving a frame (relay-browser.ts). */
export const REMOTE_FIRST_WAIT_MS = 6000;
/** Expect a remote panel (window, web or phone) to render soon if it polled within this interval (5 s idle poll plus margin). */
const REMOTE_LIST_FRESH_MS = 7000;
let remoteListAt = 0;

/** Called on each remote tab list read (remote-browser.ts). Hidden clients and clients without a panel skip polling and incur no wait. */
export function noteRemoteTabsRead(): void {
  remoteListAt = Date.now();
}

/** Wait in ms: 6000 for remote requests with recent polling, 2500 for a remotely visible or leased project tab, 800 for a local panel alone, otherwise 0. */
export function openWaitMs<T extends OpenWaitTab>(state: OpenWaitState<T>): number {
  const { tab, allTabs, remoteShown, remote } = state;
  if (remote && Date.now() - remoteListAt <= REMOTE_LIST_FRESH_MS) return REMOTE_FIRST_WAIT_MS;
  const others = [...allTabs];
  if (others.some(other => other.info.projectKey === tab.info.projectKey && !other.closed && (remoteShown(other) || Boolean(other.remoteLease)))) return REMOTE_PANEL_WAIT_MS;
  return others.some(other => other.shown) ? PANEL_WAIT_MS : 0;
}

/**
 * Wait briefly for the new tab to appear locally (isVisible) or in a connected window (remoteShown).
 * Cap openWaitMs at the action deadline to avoid accumulating delays.
 */
export async function waitOpenShown<T extends OpenWaitTab>(args: OpenWaitArgs<T>): Promise<void> {
  const { tab, remoteShown, isVisible, limitAt, signal, pollMs } = args;
  const until = Math.min(Date.now() + openWaitMs(args), limitAt);
  while (!isVisible(tab) && !remoteShown(tab) && !tab.closed && !signal.aborted && Date.now() < until) {
    await new Promise<void>(done => setTimeout(done, Math.max(1, Math.min(pollMs, until - Date.now()))));
  }
}

export function createShownText<T extends ShownTextTab>(deps: ShownTextDeps<T>) {
  const { surface, isVisible, allTabs, hostMinimized, remoteShown, replaced } = deps;
  /** A tab drawn in a connected computer or web panel counts as visible even when hidden locally. */
  const remoteSeen = (tab: T): boolean => !tab.closed && remoteShown(tab) && !isVisible(tab);
  /** Track tabs already reported hidden. Reset on visibility to avoid repeated notices and token costs. */
  const hiddenTold = new WeakSet<T>();
  /** Prefix messages with a newline. Report visibility every time and hidden state once per tab (then empty), using the current panel or separate window. */
  const shownText = (tab: T, language: BrowserCall['language']): string => {
    if (remoteSeen(tab)) { hiddenTold.delete(tab); return `\n${engineText(RT.remoteShown, language)}`; }
    const visible = isVisible(tab);
    if (visible) hiddenTold.delete(tab);
    else if (hiddenTold.has(tab)) return '';
    else if (!replaced(tab)) hiddenTold.add(tab);
    return `\n${engineText(surface() === 'window' ? (visible ? RT.windowShown : RT.windowHidden) : (visible ? RT.panelShown : RT.panelHidden), language)}`;
  };
  /** Report only known causes (panel closed with no tabs, another tab displayed or separate window minimized). Otherwise return null. */
  function hiddenWhy(tab: T): 'closed' | 'other' | 'minimized' | null {
    if (tab.closed || isVisible(tab) || remoteSeen(tab)) return null;
    if (surface() === 'window') {
      try {
        return tab.shown && hostMinimized() ? 'minimized' : null;
      } catch {
        return null;
      }
    }
    // A Chrome tab in the panel (e.g. hold) also counts as another tab. Counting only Lair tabs misreports the panel as closed.
    return [...allTabs()].some(other => other !== tab && other.shown && !other.closed) || chromeSeenHere() ? 'other' : tab.shown ? null : 'closed';
  }
  const shownShortText = (tab: T, language: BrowserCall['language']): string => {
    const why = hiddenWhy(tab);
    if (why) return engineText(why === 'closed' ? RT.panelHiddenClosed : why === 'other' ? RT.panelHiddenOther : RT.windowHiddenMinimized, language);
    if (remoteSeen(tab)) return engineText(RT.remoteShownShort, language);
    return engineText(surface() === 'window' ? (isVisible(tab) ? RT.windowShownShort : RT.windowHiddenShort) : (isVisible(tab) ? RT.panelShownShort : RT.panelHiddenShort), language);
  };
  /** One browser_list row using outgoing info. Trust the tab ID and mask only text fields such as title, URL and origin. */
  const tabListLine = (tab: T, info: Pick<PreviewTab, 'id' | 'url' | 'title' | 'permission' | 'blocked'>, call: BrowserCall, mask: (text: string) => string = text => text): string => {
    const title = redactAgentTitle(mask(info.title)) || engineText(RT.untitled, call.language);
    const { permission, blocked } = info;
    const line = `${info.id} · ${redactAgentUrl(mask(info.url)) || engineText(RT.blankTab, call.language)} · ${title} · ${engineText(tab.info.ownerSessionId === call.sessionId ? RT.agentTab : RT.sharedUserTab, call.language)} · ${shownShortText(tab, call.language)}`;
    const pending = permission ? ` · ${engineText(RT.tabPermission, call.language)}: ${permission.id} · ${redactAgentUrl(mask(permission.origin))} · ${permission.kinds.join(', ')}` : '';
    const move = blocked ? ` · ${engineText(RT.tabBlockedMove, call.language)}: ${blocked.id} · ${redactAgentUrl(mask(blocked.origin))}` : '';
    return line + pending + move;
  };
  /** Signal panel display immediately so even brief visibility between calls resets the hidden notice. */
  const noteSeen = (tab: T): void => { hiddenTold.delete(tab); };
  return { shownText, shownShortText, tabListLine, noteSeen };
}
