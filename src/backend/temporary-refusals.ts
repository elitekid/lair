import type { AppRequest } from '../shared/contracts';
import { WireError, wire } from '../shared/i18n/wire';
import { TEMPORARY_UNAVAILABLE } from './requests/common';
import { AsyncLocalStorage } from 'node:async_hooks';

// ---- Requests rejected in temporary sessions ----
// Reject operations requiring session persistence, disk writes or an engine session.
// These include compaction, handoff summaries, restart, undo, branching, naming, pinning, membership, moving folders, changing workspace, stopping delegations, deletion (use end only) and browser capture.
export const TEMPORARY_BLOCKED_KINDS: ReadonlySet<string> = new Set<string>(['compact', 'summarize-handoff', 'restart-session', 'restore-plan', 'restore-run', 'restore-undo',
  'branch-create', 'set-session-project', 'relocate-session', 'set-session-pinned', 'rename-session', 'set-session-tag', 'set-file-favorite', 'create-tag', 'delete-session', 'undo-delete-session',
  'move-session-folder', 'stop-delegation', 'delegation-retry', 'delegation-release', 'delegate-direct', 'browser-capture', 'browser-stop', 'terminal-signal', 'conversation-summary-run', 'reply-summary-run']);

// Enable this flag only during remote requests without temporary session visibility. branchBlocked omits active temporary session titles
// from blocking text, errors and wire arguments and uses untitled wording. Desktop UI requests never enable it. Clear it when the request ends.
const tempHiddenStorage = new AsyncLocalStorage<{ on: boolean }>();

/** Placeholder for hidden temporary sessions in legacy Korean blocking messages. The UI uses runningUntitled. */
export const HIDDEN_HOLDER_TITLE = /* i18n-keep: fallback for legacy connections */ '제목 없는 대화';

export const tempHiddenScope = {
  /** When on, active() stays true through fn including its async flow. Otherwise call fn directly. */
  run<T>(on: boolean, fn: () => Promise<T>): Promise<T> {
    if (!on) return fn();
    const store = { on: true };
    return tempHiddenStorage.run(store, async () => { try { return await fn(); } finally { store.on = false; } });
  },
  active(): boolean { return tempHiddenStorage.getStore()?.on === true; },
};

/** Return true to reject this request in temporary sessions. For branch-view block only file comparison. */
export function temporaryBlocked(kind: string, action: unknown): boolean {
  return TEMPORARY_BLOCKED_KINDS.has(kind) || (kind === 'branch-view' && (action === 'compare-files' || action === 'compare-file'));
}

/**
 * Temporary sessions reject requests requiring persistence, disk writes or an engine session.
 * These include compaction, handoff summaries, restart, undo, branching, naming, pinning, membership, moving folders, changing workspace, stopping delegations, deletion (use end only) and browser capture.
 */
export function assertTemporaryAllowed(request: AppRequest, temporary: (id: string) => boolean): void {
  const loose = request as { sessionId?: unknown; kind: string; action?: unknown };
  if (typeof loose.sessionId !== 'string' || !temporary(loose.sessionId)) return;
  if (temporaryBlocked(loose.kind, loose.action)) throw new WireError(wire('wireRequests.service.temporaryUnavailable'), TEMPORARY_UNAVAILABLE, loose.kind === 'set-file-favorite' ? 'temporary' : undefined);
}
