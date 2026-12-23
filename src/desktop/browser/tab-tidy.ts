// After completion, failure, cancellation or unknown outcome, close only agent tabs owned by that conversation with no reason to stay open.
// Accept minimal inputs independent of Electron and tab types. The caller supplies protection checks via blocked.
// createTurnTidy combines tidyBlock, selection and closing using only the tab fields it reads.
// At capacity, makeRoom closes least recently used project agent tabs (including keep) whose owning requests have ended.

import type { IpcEventChannel } from '../../shared/ipc-channels';
import type { BrowserCancel } from '../../shared/preview-agent';
import type { TabLimit } from './tab-store';

/** Maximum attempt keys tracked for last-used tabs. */
const LAST_TAB_LIMIT = 500;

/** Tab under consideration. blocked covers keep, pinning, takeover, visibility, downloads and other protections. */
export interface TidyInput { id: string; projectKey: string; humanGen: number; blocked: boolean }

/** Recheck humanGen immediately before closing a candidate. */
export interface TidyPlan { id: string; projectKey: string; humanGen: number }

/** Select unprotected tabs except the last tab used by this attempt (the result tab). */
export function planTidy(tabs: Iterable<TidyInput>, lastTabId: string | null): TidyPlan[] {
  const plan: TidyPlan[] = [];
  for (const tab of tabs) {
    if (tab.blocked || tab.id === lastTabId) continue;
    plan.push({ id: tab.id, projectKey: tab.projectKey, humanGen: tab.humanGen });
  }
  return plan;
}

/** Count closures per project key for one notification per project. */
export function countByProject(closed: Iterable<{ projectKey: string }>): Array<{ projectKey: string; count: number }> {
  const counts = new Map<string, number>();
  for (const tab of closed) counts.set(tab.projectKey, (counts.get(tab.projectKey) ?? 0) + 1);
  return [...counts].map(([projectKey, count]) => ({ projectKey, count }));
}

/** Map attempt keys to last-used tab IDs on each execute. Evict oldest keys first. */
export function createLastTabs() {
  const last = new Map<string, string>();
  return {
    note(attemptKey: string, tabId: string): void {
      last.delete(attemptKey);
      last.set(attemptKey, tabId);
      if (last.size > LAST_TAB_LIMIT) last.delete(last.keys().next().value as string);
    },
    get(attemptKey: string): string | null { return last.get(attemptKey) ?? null; },
    /** Call only on 'ended'. Retain up to 500 entries through 'stopped' or 'user' so end cleanup preserves the result tab. */
    forget(attemptKey: string): void { last.delete(attemptKey); },
    clear(): void { last.clear(); },
  };
}

export type LastTabs = ReturnType<typeof createLastTabs>;

/** Fields read by turn cleanup. Pass Tab from preview-browser.ts directly. */
export interface TurnTidyTab {
  closed: boolean;
  suspended: boolean;
  shown: boolean;
  starting: boolean;
  reviving: Promise<void> | null;
  opening?: string;
  userTurn: boolean;
  human: object | null;
  dialogCallback: unknown;
  dls: { size: number };
  remoteLease: object | null;
  capturing: number;
  picking: boolean;
  pickBusy: boolean;
  pickTimer: NodeJS.Timeout | null;
  calls: number;
  active: number;
  running: { size: number };
  run: object | null;
  dispatching: number;
  humanGen: number;
  view: { webContents: { isDestroyed(): boolean; getURL(): string } };
  info: { id: string; projectKey: string; url: string; lastUsed: number; ownerSessionId?: string; keep?: true; pinned?: true; takeover?: unknown; handoff?: unknown; dialog?: unknown; certificate?: unknown };
}

export interface TurnTidyDeps<T extends TurnTidyTab> {
  /** Tab map from preview-browser.ts. */
  tabs: Pick<Map<string, T>, 'get' | 'values'>;
  /** Share the live attempt map keyed by attempt ID. */
  liveAttempts: Iterable<[string, { sessionId: string }]>;
  lastTabs: Pick<LastTabs, 'get'>;
  /** Check only for pending risk approval tokens for this tab. */
  riskTokens: { hasTab(tabId: string): boolean };
  /** Read the latest show() request. */
  lastShow(): { tabId: string | null };
  parking: { has(tab: T): boolean };
  boardAreas: { has(tab: T): boolean };
  isVisible(tab: T): boolean;
  isWebUrl(url: string): boolean;
  /** Record a closed tab via tab-store rememberClosed. */
  tabStore: { rememberClosed(tab: T, url: string): void; limit(projectKey: string, restoring: boolean): TabLimit | null };
  /** Include the reason in closed tab history (closed-tabs.ts). */
  removeTab(tab: T, reason: 'tidy' | 'room'): void;
  send(channel: IpcEventChannel, payload: unknown): void;
  saveTabs(projectKey: string): void;
}

export function createTurnTidy<T extends TurnTidyTab>(deps: TurnTidyDeps<T>) {
  const { tabs, liveAttempts, lastTabs, riskTokens, lastShow, parking, boardAreas, isVisible, isWebUrl, tabStore, removeTab, send, saveTabs } = deps;

  /**
   * Return null or a reason to retain the tab: pin, takeover, human turn, handoff, dialog, certificate, visibility, selection, download, lease, capture, parking in progress, picking, active call, pending approval or keep.
   * Return keep last so makeRoom can override keep alone without bypassing protections such as pinning or visibility.
   * Ignore tab.parked itself. Hidden agent tabs remain parked until cancellation cleanup and would otherwise never close.
   * Likewise ignore tab.guard, which marks continued use by the same run.
   */
  function tidyBlock(tab: T): string | null {
    if (tab.closed) return 'gone';
    if (tab.info.pinned) return 'pinned';
    if (tab.info.takeover) return 'takeover';
    if (tab.userTurn || tab.human || tab.info.handoff) return 'human-turn';
    if (tab.info.dialog || tab.dialogCallback || tab.info.certificate) return 'dialog';
    if (tab.shown || isVisible(tab) || lastShow().tabId === tab.info.id) return 'visible';
    if (tab.dls.size > 0) return 'download';
    if (tab.remoteLease) return 'remote-lease';
    if (tab.capturing > 0 || parking.has(tab)) return 'capture';
    if (tab.picking || tab.pickBusy || tab.pickTimer || boardAreas.has(tab)) return 'picking';
    if (tab.calls > 0 || tab.active > 0 || tab.running.size > 0 || tab.run || tab.dispatching > 0) return 'agent-call';
    if (tab.starting || tab.reviving) return 'opening';
    if (riskTokens.hasTab(tab.info.id)) return 'approval';
    if (tab.info.keep) return 'keep';
    return null;
  }
  /** Select unprotected agent tabs owned by this conversation except the attempt's result tab. Select none if another attempt is live for this conversation. */
  function planTurnTidy(message: BrowserCancel, key: string): TidyPlan[] {
    for (const [other, live] of liveAttempts) if (other !== key && live.sessionId === message.sessionId) return [];
    const owned = [...tabs.values()].filter(tab => tab.info.ownerSessionId === message.sessionId);
    return planTidy(owned.map(tab => ({ id: tab.info.id, projectKey: tab.info.projectKey, humanGen: tab.humanGen, blocked: tidyBlock(tab) !== null })), lastTabs.get(key));
  }
  /**
   * After cancellation cleanup, recheck eligibility and human generation per candidate. Follow manual closure (record web URLs, remove, notify and save).
   * Emit one 'lair:browser-tidied' event per project key with closures. */
  function runTidy(sessionId: string, plan: TidyPlan[]): void {
    const closed: Array<{ projectKey: string }> = [];
    for (const item of plan) {
      const tab = tabs.get(item.id);
      if (!tab || tab.closed || tab.info.ownerSessionId !== sessionId || tab.humanGen !== item.humanGen || tidyBlock(tab) !== null) continue;
      const contents = tab.suspended || tab.view.webContents.isDestroyed() ? null : tab.view.webContents;
      const address = tab.opening ?? (tab.suspended ? tab.info.url : contents ? contents.getURL() : '');
      if (isWebUrl(address)) tabStore.rememberClosed(tab, address);
      removeTab(tab, 'tidy');
      send('lair:browser-tab', { id: tab.info.id, closed: true });
      saveTabs(tab.info.projectKey);
      closed.push({ projectKey: tab.info.projectKey });
    }
    for (const group of countByProject(closed)) send('lair:browser-tidied', { projectKey: group.projectKey, sessionId, count: group.count });
  }

  /**
   * At any limit, close this project's least recently used agent tabs with ended requests (including keep), recounting after each. During restoration only report the limit.
   * Exclude user tabs, live conversations, other projects and protections beyond keep. Return the limit if none qualify. Emit one 'lair:browser-tidied' event for the project.
   */
  function makeRoom(projectKey: string, restoring: boolean): TabLimit | null {
    let full = tabStore.limit(projectKey, restoring);
    if (restoring) return full;
    const live = new Set<string>();
    for (const [, attempt] of liveAttempts) live.add(attempt.sessionId);
    let count = 0;
    let lastSession: string | undefined;
    while (full) {
      const candidates = [...tabs.values()].filter(tab => {
        const owner = tab.info.ownerSessionId;
        if (!owner || live.has(owner) || tab.info.projectKey !== projectKey) return false;
        const block = tidyBlock(tab);
        return block === null || block === 'keep';
      }).sort((a, b) => Number(Boolean(a.info.keep)) - Number(Boolean(b.info.keep)) || a.info.lastUsed - b.info.lastUsed);
      const tab = candidates[0];
      if (!tab) break;
      const contents = tab.suspended || tab.view.webContents.isDestroyed() ? null : tab.view.webContents;
      const address = tab.opening ?? (tab.suspended ? tab.info.url : contents ? contents.getURL() : '');
      if (isWebUrl(address)) tabStore.rememberClosed(tab, address);
      lastSession = tab.info.ownerSessionId;
      removeTab(tab, 'room');
      send('lair:browser-tab', { id: tab.info.id, closed: true });
      saveTabs(tab.info.projectKey);
      count += 1;
      full = tabStore.limit(projectKey, restoring);
    }
    if (count > 0) send('lair:browser-tidied', { projectKey, sessionId: lastSession, count, limit: true });
    return full;
  }

  return { tidyBlock, planTurnTidy, runTidy, makeRoom };
}
