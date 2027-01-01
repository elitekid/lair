// Read-only cli-overview for lair status and list. Inject narrow dependencies without importing the service or runtime.
// Read only needed in-memory conversation fields without a snapshot. Serve local command windows and full or view-only remote windows.
import { CLI_LIST_DEFAULT_LIMIT, CLI_LIST_MAX_LIMIT, type CliOverview, type CliOverviewLine } from '../../shared/cli-door';
import type { Session } from '../../shared/contracts';
import { waitingKind } from '../pending-approval';
import { delegationsOf, queueOf } from '../live-copies';
import { unreadFacts } from '../turn-facts';
import { RUNNING } from './common';
import type { AppRequestHandlers } from './types';

export type CliKind = 'cli-overview';

/** Call service-supplied arrow functions on demand. */
export interface CliDeps {
  /** Iterate all conversations via sessions.values() without copying. */
  sessionList(): Iterable<Session>;
  /** Check store.isTemporary. */
  isTemporary(id: string): boolean;
}

/**
 * List conversations and status counts, excluding temporary conversations as in search.ts and remoteMeta.
 * Include settings assistants as ordinary conversations, consistent with sessionSummary.
 * Count running, queued and delegating conversations and pending questions and approvals (at most one per conversation) across all results regardless of limit.
 * Any of those five states qualifies as busy. Return up to CLI_LIST_MAX_LIMIT busySessions by descending updatedAt.
 */
function overview(deps: CliDeps, limit: number): CliOverview {
  const counts = { running: 0, queued: 0, asking: 0, approvals: 0, delegating: 0 };
  const lines: CliOverviewLine[] = [];
  for (const session of deps.sessionList()) {
    if (session.temporary || deps.isTemporary(session.id)) continue;
    const facts = unreadFacts(session);
    const status = (facts ? facts.last : session.turns.at(-1))?.status ?? 'idle';
    const running = status !== 'idle' && RUNNING.has(status);
    // Use waitingKind like attentionOf for current questions and approvals. Skip past turns and GitHub events.
    const waiting = waitingKind(session);
    const asking = waiting === 'question' ? 1 : 0;
    const approvals = waiting === 'approval' ? 1 : 0;
    // Count folder waits as automatically queued like sessionSummary because the app wakes them.
    const queued = (queueOf(session) ?? []).some(item => item.state !== 'held');
    const delegating = (delegationsOf(session) ?? []).some(item => item.status === 'running');
    if (running) counts.running++;
    if (queued) counts.queued++;
    if (delegating) counts.delegating++;
    counts.asking += asking;
    counts.approvals += approvals;
    lines.push({ id: session.id, title: session.title, folder: session.projectPath, engine: session.engine ?? 'codex', model: session.model, status, updatedAt: session.updatedAt,
      busy: running || queued || asking > 0 || approvals > 0 || delegating });
  }
  lines.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  // Select busy conversations separately from the full set so recent-item limits cannot hide older activity in status.
  return { counts, sessions: lines.slice(0, limit), busySessions: lines.filter(line => line.busy).slice(0, CLI_LIST_MAX_LIMIT) };
}

/** Handlers by kind. inputs/cli.ts requires an integer limit of 1–200. */
export function cliHandlers(deps: CliDeps): AppRequestHandlers<CliKind> {
  return {
    // Gateway access 'view' admits view-only connections. Allow remote lair list and status for both full and view windows.
    'cli-overview': request => overview(deps, request.limit ?? CLI_LIST_DEFAULT_LIMIT),
  };
}
