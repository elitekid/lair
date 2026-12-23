// Allow blocked origins once or for a project. The desktop main process enforces the trust boundary.
// The renderer supplies only tab, block ID and scope. Derive folder, origin and attempt from tab state and live attempts.
// Accept only required fields and functions without tab type or Electron dependencies.
import type { BrowserAllowBlockedResult, BrowserAllowBlockedScope, BrowserOriginsRequest, BrowserOriginsResult } from '../../shared/browser-origins';
import { t } from '../../shared/i18n/desktop-browser';
import { WireError, wire } from '../../shared/i18n/wire';
import type { BlockedMove } from './nav-guard';

/** Tab fields read or written when allowing an origin. */
export interface BlockedOriginTab {
  closed: boolean;
  info: { folder: string; ownerSessionId?: string; sharedSessionId?: string; blocked?: BlockedMove };
  guard: { sessionId: string; key: string; origins: Set<string> } | null;
}

/** One active attempt record. */
export interface BlockedOriginAttempt { sessionId: string; turnId: string; attemptId: string }

export interface BlockedOriginDeps<T extends BlockedOriginTab> {
  find(tabId: string): T | undefined;
  /** Live attempts keyed by attemptKeyOf. */
  liveAttempts: ReadonlyMap<string, BlockedOriginAttempt>;
  attemptKeyOf(value: BlockedOriginAttempt): string;
  /** Notify the UI of tab changes. */
  changed(tab: T): void;
  /** Attempt key when blocked (nav-guard blockedKeyOf). */
  blockedKeyOf(tab: T): string | undefined;
  /** Display a notice on the tab. */
  notice(tab: T, text: string): void;
}

/** Main process sender for backend browser-origins requests. */
export type BlockedOriginSend = (request: BrowserOriginsRequest) => Promise<unknown>;

function allowedResult(value: unknown): BrowserAllowBlockedResult {
  const allowed = (value as Partial<BrowserOriginsResult> | null | undefined)?.allowed;
  const strings = (rows: unknown): rows is string[] => Array.isArray(rows) && rows.every(row => typeof row === 'string');
  if (!allowed || !strings(allowed.projectOrigins) || !strings(allowed.attemptOrigins) || (allowed.effectiveScope !== 'once' && allowed.effectiveScope !== 'project')) {
    throw new Error(t('desktopBrowser.error.allowBlockedGone'));
  }
  return allowed;
}

export function createBlockedOrigin<T extends BlockedOriginTab>(deps: BlockedOriginDeps<T>) {
  /**
   * Allow one blocked origin. Throw an expiry error for missing or closed tabs or stale block IDs after replacement or dismissal.
   * Reject absent canAllow, missing live attempts or mismatched tab attempt keys.
   * On success update tab.guard.origins for the same attempt and clear the block. Notify if project persistence failed and permission applies only once.
   */
  return async function allowBlockedOrigin(tabId: string, id: number, scope: BrowserAllowBlockedScope, send: BlockedOriginSend): Promise<void> {
    const tab = deps.find(tabId);
    const blocked = tab?.info.blocked;
    if (!tab || tab.closed || !blocked || blocked.id !== id) {
      throw new WireError(wire('wireExtra.browser.staleTarget'), undefined, 'stale');
    }
    const guard = tab.guard;
    const live = guard ? deps.liveAttempts.get(guard.key) : undefined;
    const sessionId = tab.info.ownerSessionId ?? tab.info.sharedSessionId;
    if (!blocked.canAllow || !guard || !live || deps.attemptKeyOf(live) !== guard.key || live.sessionId !== guard.sessionId || live.sessionId !== sessionId || !blocked.origin || deps.blockedKeyOf(tab) !== guard.key) {
      throw new WireError(wire('wireExtra.browser.staleTarget'), undefined, 'stale');
    }
    const allowed = allowedResult(await send({ kind: 'browser-origins', folder: tab.info.folder, action: 'allow-blocked', origin: blocked.origin, scope,
      sessionId: live.sessionId, turnId: live.turnId, attemptId: live.attemptId }));
    // Ignore responses if the tab, attempt or block changed while awaiting the backend.
    if (tab.closed || tab.guard?.key !== guard.key || tab.info.blocked?.id !== id) return;
    for (const origin of [...allowed.projectOrigins, ...allowed.attemptOrigins]) tab.guard.origins.add(origin);
    delete tab.info.blocked;
    if (allowed.effectiveScope !== scope) deps.notice(tab, t('desktopBrowser.notice.allowBlockedSaveFailed'));
    else deps.changed(tab);
  };
}
