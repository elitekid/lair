import { ENGINE_LABELS } from '../shared/contracts';
import { ADMIN_TASK_KEYS, ADMIN_TASKS, ENGINE_UPDATE_HOLD, PREP_HOLD } from './admin-holds';
import { randomUUID } from 'node:crypto';
import { wire, type WireText } from '../shared/i18n/wire';
import type { Attachment, AttentionEvent, QueuedRequest, SentFrom, Session, Snapshot, Turn } from '../shared/contracts';
import type { TurnStartSpec } from './turn-start-types';
import type { EngineId } from '../shared/core-types';
import type { BudgetWiring } from './budget-wiring';
import type { SessionStore } from './store';
import { RECOVERY_FAILED_HOLD_REASON, RECOVERY_HOLD_REASON, queuedTurnSpec } from './run-end';
import { queueOf } from './live-copies';
import { startRules } from './start-account';
import { message } from './requests/common';
import { heldNotice, wireReason } from './wire-reason';

/** One write reservation. admin reserves space for management operations such as merging or cleanup. */
/** unconfirmed retains the reservation until app restart when command completion, including cleanup of surviving processes, could not be verified. */
export interface WriteHold { kind: 'request' | 'command' | 'terminal' | 'admin'; sessionId: string; key: string; at: number; unconfirmed?: true }

/** Acquire admin reservations synchronously for each path and return a function to release them together when committing a move. */
export function holdAdminPaths(holds: { put(id: string, hold: WriteHold): void }, release: (id: string) => void, paths: string[]): () => void {
  const ids = paths.map(key => {
    const id = `relocate:${randomUUID()}`;
    holds.put(id, { kind: 'admin', sessionId: id, key, at: Date.now() });
    return id;
  });
  return () => { for (const id of ids) release(id); };
}

/** Service dependencies for queuing folder waits. Avoid passing the entire service. */
export interface FolderWaitDeps {
  waitingForOf: (holder: WriteHold) => NonNullable<QueuedRequest['waitingFor']>;
  pendingNotices: Map<string, { title: string; i18n?: WireText }>;
  noticeI18n: ReadonlyMap<string, WireText>;
  callerBudget: BudgetWiring['callerBudget'];
  invalidatePlanning: (sessionId: string) => void;
  admit: SessionStore['admit'];
  clearRecoveryTimer: (sessionId: string) => void;
  changed: (sessionId?: string) => void;
  snapshot: (sessionId: string) => Snapshot;
}

/** Queue a scheduled run behind a running request, which takes it at once. If that request ends first, the run starts next with its own target. */
export function queueForRun(deps: { admit: SessionStore['admit']; drain: (session: Session) => void }, session: Session, turn: Turn, spec: TurnStartSpec): void {
  deps.admit(session, { kind: 'run', spec, fallback: turn.budget });
  deps.drain(session);
}

/**
 * Queue for folder access without starting. Mark existing queued items as waiting, or enqueue a new item preserving
 * the request ID, attachments and receipt. Never merge with other queued items.
 */
export function waitForFolder(deps: FolderWaitDeps, session: Session, spec: TurnStartSpec,
  holder: WriteHold | NonNullable<QueuedRequest['waitingFor']>, notice?: string): Snapshot {
  const waitingFor = 'kind' in holder ? deps.waitingForOf(holder) : holder;
  // Store the delayed start notice (worktree or chat folder) with its UI localization fields because the text-to-i18n map evicts entries after 50.
  if (notice) deps.pendingNotices.set(session.id, { title: notice, i18n: deps.noticeI18n.get(notice) });
  const fallback = !spec.fromQueue && !spec.budget ? deps.callerBudget(spec.sentFrom, session) : undefined;
  deps.invalidatePlanning(session.id);
  const result = deps.admit(session, {
    kind: spec.fromQueue ? 'batch' : 'wait', spec, fallback, waiting: waitingFor,
    switches: spec.fromQueue && spec.startChoice ? startRules().slice(112, 120) : [],
    legacy: RECOVERY_HOLD_REASON, failed: RECOVERY_FAILED_HOLD_REASON, failedI18n: wire('wireWork.held.previousFailed'),
  });
  if (result.cancelled) deps.clearRecoveryTimer(session.id);
  deps.changed();
  return deps.snapshot(session.id);
}

/** Service-owned state tracking wakeup in progress, further releases during wakeup and status checks already registered. */
export interface FolderWakeState {
  waking: boolean;
  wakeAgain: boolean;
  checks: Set<Promise<void>>;
}

/** Service dependencies for waking folder waits. Avoid passing the entire service. */
export interface FolderWakeDeps {
  state: FolderWakeState;
  sessions: () => Map<string, Session>;
  active: ReadonlyMap<string, unknown>;
  preparing: ReadonlySet<string>;
  restarting: ReadonlySet<string>;
  ending: ReadonlySet<string>;
  wakeSkipped: Set<string>;
  closing: () => boolean;
  maintenance: () => boolean;
  engineUpdateHold: string;
  engineUpdateRunning: (engine: EngineId) => boolean;
  targetOf: (session: Session) => { engine: EngineId; account?: { id: string } } | undefined;
  accountCheck: (accountId: string) => Promise<void> | undefined;
  pendingCheck: (engine: EngineId) => Promise<void> | undefined;
  receiptRefsForIds: (sessionId: string, requestIds: string[]) => Array<{ hostId: string; requestId: string }>;
  startTurn: (session: Session, spec: { id: string; text: string; attachments: Attachment[]; fromQueue: QueuedRequest[];
    receiptRefs?: Array<{ hostId: string; requestId: string }>; sentFrom?: SentFrom;
    execution?: QueuedRequest['execution']; startChoice?: QueuedRequest['startChoice']; settingsTopic?: string }) => Promise<unknown>;
  admit: SessionStore['admit'];
  reportError: (message: string, i18n?: WireText) => void;
  changed: (sessionId?: string) => void;
  announce: (session: Session, event: Omit<AttentionEvent, 'sessionId' | 'title'>) => void;
  checkReport: (sessionId: string) => void;
  /** If limits on the actual engine/account selected at wakeup would cost credits, mark the scheduled run failed and return true (requests/schedules.ts stopQueuedForLimit). Remove the item on true. */
  scheduleLimitStop: (itemId: string, engine: EngineId, account?: string) => boolean;
  /** Close any budget that became idle after removal (budget.maybeClose). */
  closeBudget: (session: Session) => void;
}

/** Retry the first folder wait in each idle chat in arrival order. startTurn keeps it waiting if it conflicts again. */
export function wakeFolderWaiters(deps: FolderWakeDeps): void {
  const state = deps.state;
  if (state.waking) { state.wakeAgain = true; return; }
  state.waking = true;
  void (async () => {
    try {
      do {
        state.wakeAgain = false;
        const waiting: Array<{ session: Session; item: QueuedRequest }> = [];
        for (const session of deps.sessions().values()) {
          const item = (queueOf(session) ?? []).find(entry => entry.state === 'waiting');
          if (item) waiting.push({ session, item });
        }
        waiting.sort((a, b) => Date.parse(a.item.createdAt) - Date.parse(b.item.createdAt));
        for (const { session, item } of waiting) {
          if (deps.closing() || deps.maintenance()) return;
          if (deps.preparing.has(session.id)) deps.wakeSkipped.add(session.id);
          if (deps.active.has(session.id) || deps.preparing.has(session.id) || deps.restarting.has(session.id) || deps.ending.has(session.id)) continue;
          // Keep items waiting for an engine update queued while that update runs. Once it ends, startTurn reassesses.
          const waitingEngine = item.waitingFor?.sessionId.startsWith(deps.engineUpdateHold) ? item.waitingFor.sessionId.slice(deps.engineUpdateHold.length) as EngineId : undefined;
          if (waitingEngine && deps.engineUpdateRunning(waitingEngine)) continue;
          const live = deps.sessions().get(session.id);
          if (!live || !(queueOf(live) ?? []).some(entry => entry.id === item.id && entry.state === 'waiting')) continue;
          // Starting during an engine/account status check would cause a not-ready rejection and put the item on hold. Keep it queued and wake it after the check.
          // For a request-specific target, wait for that engine and account's check.
          const pinned = item.execution;
          const target = pinned ? { engine: pinned.engine, ...(pinned.account ? { account: { id: pinned.account } } : {}) } : deps.targetOf(live);
          const targetCheck = target ? (target.account ? deps.accountCheck(target.account.id) : deps.pendingCheck(target.engine)) : undefined;
          if (targetCheck) { wakeAfterCheck(deps, targetCheck); continue; }
          // Skip scheduled runs that would spend credits on a capped Codex account. Remove the item since the run is already marked failed.
          if (target && deps.scheduleLimitStop(item.id, target.engine, target.account?.id)) { dropWaiting(deps, deps.sessions().get(live.id) ?? live, item.id); state.wakeAgain = true; continue; }
          const receiptRefs = deps.receiptRefsForIds(live.id, [item.id]);
          try {
            await deps.startTurn(live, queuedTurnSpec([item], receiptRefs));
          } catch (error) {
            holdWaiting(deps, deps.sessions().get(live.id) ?? live, item.id, `폴더 대기 요청을 시작하지 못해 멈춰 뒀어. ${message(error)}`, wire('wireWork.held.folderWaitStartFailed', wireReason(error)));
          }
        }
      } while (state.wakeAgain && !deps.closing());
    } finally { state.waking = false; }
  })();
}

/** Wake queued items after an ongoing status check finishes. Register only once per check. */
function wakeAfterCheck(deps: FolderWakeDeps, check: Promise<void>): void {
  if (deps.state.checks.has(check)) return;
  deps.state.checks.add(check);
  void check.then(() => undefined, () => undefined).finally(() => {
    deps.state.checks.delete(check);
    if (!deps.closing()) wakeFolderWaiters(deps);
  });
}

/**
 * Remove a folder wait from the chat queue when a limit stops a scheduled run. Holding it would allow manual release to spend credits.
 * Check whether its budget is now idle and can close. Never auto-start even if saving fails.
 */
export function dropWaiting(deps: FolderWakeDeps, session: Session, itemId: string): void {
  const result = deps.admit(session, { kind: 'drop', id: itemId }, error => {
    deps.reportError(`폴더 대기를 지운 상태를 저장하지 못했어. 자동으로 보내지는 않아. ${message(error)}`, wire('wireWork.notice.folderWaitHoldNotSaved', { reason: message(error) }));
  });
  if (!result.changed) return;
  deps.changed();
  deps.closeBudget(session);
  deps.checkReport(session.id);
}

/** Put a folder wait on manual hold after startup failure. Never auto-start even if saving fails. */
export function holdWaiting(deps: FolderWakeDeps, session: Session, itemId: string, reason: string, reasonI18n?: WireText): void {
  const result = deps.admit(session, { kind: 'hold', id: itemId, reason, i18n: reasonI18n }, error => {
    deps.reportError(`폴더 대기를 멈춘 상태를 저장하지 못했어. 자동으로 보내지는 않아. ${message(error)}`, wire('wireWork.notice.folderWaitHoldNotSaved', { reason: message(error) }));
  });
  if (!result.changed) return;
  deps.changed();
  deps.announce(session, heldNotice(itemId, reason, reasonI18n));
  deps.checkReport(session.id);
}

/** Name the blocking chat, indicating if deleted or untitled. */
export function waitingForOf(holder: WriteHold, sessions: ReadonlyMap<string, Pick<Session, 'title'>>): NonNullable<QueuedRequest['waitingFor']> {
  // A worktree preparation reservation means waiting for preparation itself.
  if (holder.kind === 'admin' && holder.sessionId.startsWith(PREP_HOLD)) return { sessionId: holder.sessionId.slice(PREP_HOLD.length), title: '작업트리 준비', titleI18n: wire('wireWork.wait.prep'), prep: true };
  // Show engine updates as admin tasks and indicate that execution starts after the update.
  if (holder.kind === 'admin' && holder.sessionId.startsWith(ENGINE_UPDATE_HOLD)) {
    const task = `${ENGINE_LABELS[holder.sessionId.slice(ENGINE_UPDATE_HOLD.length) as EngineId] ?? '엔진'} 업데이트`;
    return { sessionId: holder.sessionId, title: task, titleI18n: wire('wireWork.wait.engineUpdate', { engine: ENGINE_LABELS[holder.sessionId.slice(ENGINE_UPDATE_HOLD.length) as EngineId] ?? '엔진' }), admin: task, engineUpdate: true };
  }
  // Identify admin reservations by task name instead of chat name.
  if (holder.kind === 'admin') {
    const found = ADMIN_TASKS.find(([prefix]) => holder.sessionId.startsWith(prefix));
    const task = found?.[1];
    if (found && task) return { sessionId: holder.sessionId, title: task, titleI18n: wire(ADMIN_TASK_KEYS[found[0] as keyof typeof ADMIN_TASK_KEYS]), admin: task };
  }
  const title = sessions.get(holder.sessionId)?.title.trim() || '제목 없는 대화';
  // Show in the wait notice when completion of a command holding the reservation is unverified.
  return { sessionId: holder.sessionId, title: holder.unconfirmed ? `${title} · 명령이 끝났는지 확인하지 못했어` : title,
    ...(holder.unconfirmed ? { titleI18n: (sessions.get(holder.sessionId)?.title.trim() ? wire('wireWork.wait.unconfirmedTitle', { title }) : wire('wireWork.wait.unconfirmedUntitled')), stuck: '명령이 끝났는지 확인하지 못했어. 앱을 다시 켜면 풀려.', stuckI18n: wire('wireWork.wait.stuckCommand') } : !sessions.get(holder.sessionId)?.title.trim() ? { titleI18n: wire('wireWork.wait.untitledChat') } : {}) };
}
