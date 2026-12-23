// Remember why tabs closed so agents reusing recent tab IDs can receive specific explanations.
// Record and query without timers or observers. Ownership and missing-tab checks take only the values and functions they need.

import { engineText, type EngineLanguage } from '../../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import type { BrowserCall } from '../../shared/preview-agent';
import { isFileUrl } from './local-file';

/** Maximum closed tabs retained. Evict oldest first. */
const CLOSED_LIMIT = 200;

/** Reasons include request cleanup, eviction at capacity, manual close, browser_close and other cleanup such as storage changes or cancellation. */
export type ClosedReason = 'tidy' | 'room' | 'user' | 'agent' | 'other';

export interface ClosedTab { reason: ClosedReason; sessionId?: string; closedAt: number }

/** Structural type containing only fields needed for recording. */
export interface ClosedTabInfo { id: string; ownerSessionId?: string; sharedSessionId?: string }

/** Closure records by tab ID. Repeated IDs become the newest entry. */
export function createClosedTabs() {
  const closed = new Map<string, ClosedTab>();
  return {
    note(info: ClosedTabInfo, reason: ClosedReason): void {
      closed.delete(info.id);
      closed.set(info.id, { reason, sessionId: info.ownerSessionId ?? info.sharedSessionId, closedAt: Date.now() });
      if (closed.size > CLOSED_LIMIT) closed.delete(closed.keys().next().value as string);
    },
    get(tabId: string): ClosedTab | undefined { return closed.get(tabId); },
  };
}

export type ClosedTabs = ReturnType<typeof createClosedTabs>;

/**
 * Explain why an unavailable tab closed only when the record belongs to this conversation.
 * Use the same generic message for missing and unrelated records to conceal other conversations' tabs.
 */
export function unusableTabText(closed: Pick<ClosedTabs, 'get'>, call: { sessionId: string; language: EngineLanguage }, tabId: string): string {
  const record = closed.get(tabId);
  if (record && record.sessionId === call.sessionId) {
    if (record.reason === 'tidy') return engineText(RT.tabClosedTidy, call.language);
    if (record.reason === 'room') return engineText(RT.tabClosedRoom, call.language);
    if (record.reason === 'user') return engineText(RT.tabClosedUser, call.language);
    if (record.reason === 'agent') return engineText(RT.tabClosedAgent, call.language);
  }
  return engineText(RT.tabNotUsable, call.language);
}

/** Can this conversation use the tab now as owner or collaborator in the same project? */
export const tabUsable = (call: Pick<BrowserCall, 'projectKey' | 'sessionId'>, tab: { closed: boolean; info: { projectKey: string; ownerSessionId?: string; sharedSessionId?: string } }): boolean =>
  !tab.closed && tab.info.projectKey === call.projectKey && (tab.info.ownerSessionId === call.sessionId || tab.info.sharedSessionId === call.sessionId);

export interface TabDeniedDeps {
  closed: Pick<ClosedTabs, 'get'>;
  /** Can this call use the current URL (local or allowed origin)? */
  callAllows(call: BrowserCall, url: string): boolean;
  isWebUrl(url: string): boolean;
  /** Does this file URL point inside the call's working folder? */
  fileInside(url: string, folder: string): boolean;
}

/** Return the reason for denial or null. Recheck the current top-level origin on every call, even for agent tabs. */
export function tabDenied<T extends { closed: boolean; suspended: boolean; info: { id: string; projectKey: string; url: string; ownerSessionId?: string; sharedSessionId?: string }; view: { webContents: { getURL(): string } } }>(
  deps: TabDeniedDeps, call: BrowserCall, tab: T,
): string | null {
  if (!tabUsable(call, tab)) return unusableTabText(deps.closed, call, tab.info.id);
  // Allow navigation back through approval, closing and manual control actions.
  const action = call.action;
  if (action.op === 'close' || action.op === 'handoff-start' || action.op === 'handoff-end' || (action.op === 'navigate' && action.url !== undefined)) return null;
  const current = tab.suspended ? tab.info.url : tab.view.webContents.getURL();
  if (deps.isWebUrl(current) && !deps.callAllows(call, current)) return engineText(RT.outsideAddress, call.language);
  if (isFileUrl(current) && !deps.fileInside(current, call.folder) && !(call.outputFolder && deps.fileInside(current, call.outputFolder))) return engineText(RT.outsideAddress, call.language);
  return null;
}
