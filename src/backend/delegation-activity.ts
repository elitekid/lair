// Aggregate worker tool calls for live progress (count and latest title) and retain details and a summary on completion.
// Use only callbacks for running status and UI notifications, without a service object. Each event takes constant time. Copy the full list just once at the end.
import type { Delegation } from '../shared/contracts';
import { DELEGATION_ACTIVITY_MAX, DELEGATION_ACTIVITY_OUTPUT_MAX, DELEGATION_ACTIVITY_TARGET_MAX, WORKER_ACTIVITY_KINDS, WORKER_ACTIVITY_STATES,
  type DelegationActivity, type DelegationActivitySummary, type DelegationProgress, type WorkerActivityKind, type WorkerActivityState } from '../shared/delegation-types';

/** Maximum activity IDs retained for deduplication. Stop counting new IDs beyond this limit. */
const SEEN_MAX = 10_000;
const NOTIFY_MS = 1000;

/** One worker tool call (engine-contract.ts onActivity). Start and finish may both arrive with the same ID. */
export interface ActivityEvent { id: string; title: string; kind?: WorkerActivityKind; tool?: string; target?: string; state?: WorkerActivityState;
  exitCode?: number; outputTail?: string; outputTruncated?: true }

/** Two callbacks supplied by the service. */
export interface ActivityHooks {
  /** Is this delegation running? Ignore late notifications after completion. */
  isRunning(sessionId: string, delegationId: string): boolean;
  /** Resend UI state. */
  notify(sessionId: string): void;
}

interface Run {
  tools: number;
  last: string;
  at: number;
  notified: number;
  timer?: ReturnType<typeof setTimeout>;
  /** Activity ID to current kind and status for deduplication and per-kind and per-status counts. Limited to 10,000. */
  ids: Map<string, { kind: WorkerActivityKind; state: WorkerActivityState }>;
  /** Activity details by ID in first-seen order, limited to 300 entries. */
  details: Map<string, DelegationActivity>;
  kinds: Record<WorkerActivityKind, number>;
  states: Record<WorkerActivityState, number>;
  capped: boolean;
}

/** Save activity details and summary even on failure, timeout or stop without result text. Add nothing if there was no activity. */
export function attachActivity(item: Delegation, taken: { activity: DelegationActivity[]; summary: DelegationActivitySummary }): void {
  if (taken.summary.total <= 0) return;
  item.activitySummary = taken.summary;
  if (taken.activity.length) item.activity = taken.activity;
}

export interface DelegationActivityTracker {
  record(sessionId: string, delegationId: string, item: ActivityEvent): void;
  /** Mark the summary capped when the engine reports dropping events beyond the display history limit. */
  markDropped(sessionId: string, delegationId: string): void;
  /** Completed details and summary without mutating state. Return an empty list and zero total when no events were recorded. */
  take(delegationId: string): { activity: DelegationActivity[]; summary: DelegationActivitySummary };
  /** Live progress or undefined if absent. */
  progress(delegationId: string): DelegationProgress | undefined;
  /** Clear this delegation's records and notification timer. */
  drop(delegationId: string): void;
}

export function createDelegationActivity(hooks: ActivityHooks): DelegationActivityTracker {
  const runs = new Map<string, Run>();

  function create(): Run {
    return { tools: 0, last: '', at: 0, notified: 0, ids: new Map(), details: new Map(), capped: false,
      kinds: Object.fromEntries(WORKER_ACTIVITY_KINDS.map(kind => [kind, 0])) as Record<WorkerActivityKind, number>,
      states: Object.fromEntries(WORKER_ACTIVITY_STATES.map(state => [state, 0])) as Record<WorkerActivityState, number> };
  }

  /** Coalesce UI notifications to one per second per delegation. */
  function schedule(sessionId: string, run: Run): void {
    const wait = NOTIFY_MS - (Date.now() - run.notified);
    if (wait <= 0) { run.notified = Date.now(); hooks.notify(sessionId); return; }
    if (run.timer) return;
    run.timer = setTimeout(() => { run.timer = undefined; run.notified = Date.now(); hooks.notify(sessionId); }, wait);
    run.timer.unref?.();
  }

  function record(sessionId: string, delegationId: string, item: ActivityEvent): void {
    if (!hooks.isRunning(sessionId, delegationId)) return;
    let run = runs.get(delegationId);
    if (!run) { run = create(); runs.set(delegationId, run); }
    const known = run.ids.get(item.id);
    if (!known) {
      if (run.ids.size >= SEEN_MAX) { run.capped = true; return; }
      const kind = item.kind ?? 'other';
      const state = item.state ?? 'unknown';
      run.ids.set(item.id, { kind, state });
      run.kinds[kind]++;
      run.states[state]++;
      run.tools++;
      run.last = item.title.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
      run.at = Date.now();
      if (run.details.size < DELEGATION_ACTIVITY_MAX) {
        run.details.set(item.id, { id: item.id, kind, tool: item.tool ?? item.title.slice(0, 100).replace(/[\uD800-\uDBFF]$/, ''), state, at: new Date(run.at).toISOString(),
          ...(item.target ? { target: item.target.slice(0, DELEGATION_ACTIVITY_TARGET_MAX).replace(/[\uD800-\uDBFF]$/, '') } : {}), ...(item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
          ...(item.outputTail ? { outputTail: item.outputTail.slice(-DELEGATION_ACTIVITY_OUTPUT_MAX).replace(/^[\uDC00-\uDFFF]/, '') } : {}), ...(item.outputTruncated ? { outputTruncated: true as const } : {}) });
      } else run.capped = true;
      schedule(sessionId, run);
      return;
    }
    // Merge the second notification (finish) for an ID without incrementing counts. Never revert a finished state to started.
    const state = item.state && (item.state !== 'started' || known.state === 'started') ? item.state : known.state;
    const kind = item.kind ?? known.kind;
    if (state !== known.state) { run.states[known.state]--; run.states[state]++; known.state = state; }
    if (kind !== known.kind) { run.kinds[known.kind]--; run.kinds[kind]++; known.kind = kind; }
    const detail = run.details.get(item.id);
    if (!detail) return;
    detail.state = state;
    detail.kind = kind;
    if (item.tool) detail.tool = item.tool;
    if (item.target) detail.target = item.target.slice(0, DELEGATION_ACTIVITY_TARGET_MAX).replace(/[\uD800-\uDBFF]$/, '');
    if (item.exitCode !== undefined) detail.exitCode = item.exitCode;
    if (item.outputTail) detail.outputTail = item.outputTail.slice(-DELEGATION_ACTIVITY_OUTPUT_MAX).replace(/^[\uDC00-\uDFFF]/, '');
    if (item.outputTruncated) detail.outputTruncated = true;
  }

  function take(delegationId: string): { activity: DelegationActivity[]; summary: DelegationActivitySummary } {
    const run = runs.get(delegationId);
    if (!run) return { activity: [], summary: { total: 0, read: 0, search: 0, list: 0, command: 0, web: 0, edit: 0, other: 0, failed: 0, unconfirmed: 0 } };
    // Count remaining started or unknown entries as unconfirmed results after completion. Preserve recorded statuses.
    return { activity: [...run.details.values()].map(entry => ({ ...entry })),
      summary: { total: run.ids.size, ...run.kinds, failed: run.states.error, unconfirmed: run.states.started + run.states.unknown, ...(run.capped ? { capped: true as const } : {}) } };
  }

  function progress(delegationId: string): DelegationProgress | undefined {
    const run = runs.get(delegationId);
    return run ? { tools: run.tools, ...(run.last ? { last: run.last } : {}), at: new Date(run.at).toISOString() } : undefined;
  }

  function markDropped(sessionId: string, delegationId: string): void {
    if (!hooks.isRunning(sessionId, delegationId)) return;
    let run = runs.get(delegationId);
    if (!run) { run = create(); runs.set(delegationId, run); }
    run.capped = true;
  }

  function drop(delegationId: string): void {
    const run = runs.get(delegationId);
    if (run?.timer) clearTimeout(run.timer);
    runs.delete(delegationId);
  }

  return { record, markDropped, take, progress, drop };
}
