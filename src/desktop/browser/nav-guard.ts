// Preview navigation limits, download attribution and AI frame access. Only blocking navigation mutates the blocked count.
// Inject only required fields and functions to avoid tab type and service dependencies.
import type { BrowserCall } from '../../shared/preview-agent';
import { originAllowedIn } from '../browser-origin-allow';
import { isFileUrl } from './local-file';
import { redactAgentUrl } from './net-redact';

/** Tab fields read by these checks. */
export interface GuardTab {
  human: unknown;
  run: { blockedUrls: string[] } | null;
  guard: { key: string; origins: Set<string>; autoApproveOrigins?: boolean } | null;
  blocked: number;
  lastBlock: { url: string; at: number } | null;
  userTurn: boolean;
  info: { folder: string; ownerSessionId?: string; sharedSessionId?: string; takeover?: { state: string }; blocked?: BlockedMove };
}

/** Blocked navigation matching PreviewTab.blocked. Include only the origin. */
export interface BlockedMove { id: number; origin: string; kind: 'navigate' | 'redirect' | 'popup'; canAllow?: true; file?: 'outside' | 'popup' }

/** History marker matching VisitMark in preview-browser.ts. */
export interface GuardMark { who: 'user' | 'agent'; sid?: string }

export interface NavGuardDeps {
  isWebUrl(url: string): boolean;
  isLocalUrl(url: string): boolean;
  /** Does this file URL point inside the working folder? Always false for guest windows. */
  fileInside(url: string, folder: string): boolean;
  /** Does the conversation have an active attempt? */
  hasLiveAttempt(sessionId: string): boolean;
}

export function originOf(url: string): string {
  try { return new URL(url).origin; } catch { return ''; }
}

export function createNavGuard(deps: NavGuardDeps) {
  const { isWebUrl, isLocalUrl, hasLiveAttempt } = deps;
  /** Accept only file URLs inside this tab's working folder. Restricted tabs treat them like local web addresses. */
  const localFilePasses = (tab: GuardTab, url: string): boolean => isFileUrl(url) && deps.fileInside(url, tab.info.folder);

  /** Combine project and one-time external origin grants for this call only. Exclude other attempts and conversations. */
  const callOrigins = (call: Pick<BrowserCall, 'projectOrigins' | 'attemptOrigins'>): Set<string> => new Set([...call.projectOrigins, ...call.attemptOrigins]);
  const webAutoApproved = (auto: boolean | undefined, url: string): boolean => auto === true && isWebUrl(url);
  const callAllows = (call: Pick<BrowserCall, 'projectOrigins' | 'attemptOrigins' | 'riskModes'>, url: string): boolean =>
    isLocalUrl(url) || webAutoApproved(call.riskModes?.autoApproveOrigins, url) || originAllowedIn(callOrigins(call), url);
  /** Is the origin local or allowed for this tab? */
  function originAllowed(tab: GuardTab, url: string): boolean {
    return isLocalUrl(url) || webAutoApproved(tab.guard?.autoApproveOrigins, url) || originAllowedIn(tab.guard?.origins ?? new Set(), url);
  }
  /**
   * Manual control includes starting takeover, held control and AI handoff (human). Attempt completion and userTurn alone are insufficient.
   * Include starting so navigation from the initial click, such as login progression, can proceed while cleanup runs.
   */
  const humanControl = (tab: GuardTab): boolean => tab.info.takeover !== undefined || Boolean(tab.human);
  /** Restrict agent tabs and shared user tabs during agent actions. Exempt tabs under confirmed manual control. */
  const restricted = (tab: GuardTab): boolean => !humanControl(tab) && (Boolean(tab.info.ownerSessionId) || (Boolean(tab.info.sharedSessionId) && tab.run !== null));
  const agentUses = (tab: GuardTab): boolean => Boolean(tab.info.ownerSessionId || tab.info.sharedSessionId);
  /** Disallow manual decisions such as device permissions during agent actions without manual control. */
  const agentBusy = (tab: GuardTab): boolean => restricted(tab);
  /** Whether to block find-in-page. Allow it even in restricted tabs when no attempt is active. No side effects. */
  function findBlocked(tab: GuardTab): boolean {
    const sid = tab.info.ownerSessionId ?? tab.info.sharedSessionId;
    return restricted(tab) && (!sid || hasLiveAttempt(sid));
  }
  /**
   * Determine manual downloads consistently for will-download and the page menu's image save action.
   * Include manual control, unshared or user-touched non-agent tabs and shared tabs without active attempts.
   */
  function humanDownloads(tab: GuardTab): boolean {
    if (humanControl(tab)) return true;
    const owner = tab.info.ownerSessionId;
    const shared = tab.info.sharedSessionId;
    if ((!owner && !shared) || (!owner && tab.userTurn)) return true;
    return !owner && !hasLiveAttempt(shared!);
  }
  /** Mark restricted visits as agent and others, including manual control, as human. sid identifies the owning or sharing conversation. */
  function markOf(tab: GuardTab): GuardMark {
    const sid = tab.info.ownerSessionId ?? tab.info.sharedSessionId;
    const who = restricted(tab) ? 'agent' : 'user';
    return sid ? { who, sid } : { who };
  }

  /**
   * Pure navigation check. Allow web URLs for unrestricted tabs and local development or approved external origins for restricted tabs.
   * Used only by will-navigate, will-frame-navigate, will-redirect and popup blocking. Confirmed manual control lifts restrictions.
   */
  const navigationPasses = (tab: GuardTab, url: string): boolean => localFilePasses(tab, url) || (isWebUrl(url) && (!restricted(tab) || originAllowed(tab, url)));
  /**
   * Pure AI frame read and interaction check. Require allowed origins even during confirmed manual control.
   * A takeover cannot grant AI access to unapproved frames. Skip the restricted manual exception and retain only the tab.human exclusion.
   */
  const framePasses = (tab: GuardTab, url: string): boolean => {
    const owned = !tab.human && (Boolean(tab.info.ownerSessionId) || (Boolean(tab.info.sharedSessionId) && tab.run !== null));
    return localFilePasses(tab, url) || (isWebUrl(url) && (!owned || originAllowed(tab, url)));
  };
  /** Increment blocked and notify the running action when blocking navigation. Allow user navigation in user tabs. */
  function navigationAllowed(tab: GuardTab, url: string, _kind: 'navigate' | 'redirect' | 'popup'): boolean {
    if (!isWebUrl(url) && !localFilePasses(tab, url)) return false;
    if (navigationPasses(tab, url)) return true;
    // Deduplicate the same URL briefly because both will-navigate and will-frame-navigate can report one navigation.
    const now = Date.now();
    if (tab.lastBlock?.url !== url || now - tab.lastBlock.at > 500) {
      tab.blocked++;
      tab.run?.blockedUrls.push(redactAgentUrl(url).slice(0, 200));
    }
    tab.lastBlock = { url, at: now };
    return false;
  }

  /** Monotonic per-tab blocked navigation sequence checked by dismissBlocked. */
  const blockedSeq = new WeakMap<GuardTab, number>();
  const blockedKeys = new WeakMap<GuardTab, string>();
  /**
   * Store only the origin in tab.info.blocked for display. The caller notifies via changed.
   * Set canAllow for active conversation attempts so the UI can show approval.
   * For file URLs, use file to carry the reason in place of origin.
   */
  function recordBlocked(tab: GuardTab, url: string, kind: BlockedMove['kind']): void {
    const id = (blockedSeq.get(tab) ?? 0) + 1;
    blockedSeq.set(tab, id);
    if (isFileUrl(url)) {
      tab.info.blocked = { id, origin: '', kind, file: kind === 'popup' && deps.fileInside(url, tab.info.folder) ? 'popup' : 'outside' };
      if (tab.guard) blockedKeys.set(tab, tab.guard.key);
      else blockedKeys.delete(tab);
      return;
    }
    const sid = tab.info.ownerSessionId ?? tab.info.sharedSessionId;
    tab.info.blocked = { id, origin: originOf(url), kind, ...(sid && hasLiveAttempt(sid) ? { canAllow: true as const } : {}) };
    if (tab.guard) blockedKeys.set(tab, tab.guard.key);
    else blockedKeys.delete(tab);
  }
  /** Keep the last blocked attempt key off the UI and compare it to prevent approval crossing attempts. */
  const blockedKeyOf = (tab: GuardTab): string | undefined => blockedKeys.get(tab);

  return { callOrigins, callAllows, originAllowed, humanControl, agentUses, agentBusy, findBlocked, humanDownloads, markOf, navigationAllowed, framePasses, recordBlocked, blockedKeyOf };
}
