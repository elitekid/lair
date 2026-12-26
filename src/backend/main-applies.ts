// Applies scheduled by the main AI, the user or the automatic setting for write delegation candidates.
// Only conversations that hold a schedule are visited when a folder is released, so the cost does not grow with the number of conversations.
import type { AppRequest, DelegationApplyPreview, DelegationChangeResult, Session } from '../shared/contracts';
import type { Delegation, DelegationWrite } from '../shared/delegation-types';
import { ENGINE_TEXT, engineText, type InstructionLanguage } from '../shared/engine-text';
import { logLine } from './app-log';
import { mainApplyOutcome } from './delegation-write';
import type { DeliveryBatches } from './delegation/delivery-batch';
import { message } from './requests/common';

export interface MainAppliesDeps {
  session(id: string): Session | undefined;
  sessions(): Iterable<Session>;
  /** Delegations locked for apply, undo or discard. */
  writeLocks: { has(id: string): boolean };
  /** The app is closing or in maintenance. */
  stopped(): boolean;
  preparing(id: string): boolean;
  active(id: string): boolean;
  restarting(id: string): boolean;
  /** Conversations taking post-turn checkpoints. */
  turnEnding: { has(id: string): boolean };
  /** Conversations to wake once their preparation ends. */
  preparingSkipped: Set<string>;
  /** Delegations whose candidate result was already delivered, so only the apply result is sent. */
  applyOnlyDelivery: Set<string>;
  runningFolders(): Map<string, string>;
  folderBusy(root: string, running: Map<string, string>, ownSession: string): boolean;
  mutateWrite(sessionId: string, id: string, change: (write: DelegationWrite, item: Delegation) => void): void;
  writeItem(sessionId: string, id: string): { item: Delegation; write: DelegationWrite } | undefined;
  delegationView(request: Extract<AppRequest, { kind: 'delegation-view' }>): Promise<DelegationApplyPreview>;
  delegationChange(request: Extract<AppRequest, { kind: 'delegation-change' }>): Promise<DelegationChangeResult>;
  textLanguageOf(session: Session | undefined): InstructionLanguage;
  batches: Pick<DeliveryBatches, 'settle' | 'queueApplied'>;
  steerQueued(session: Session): void;
  saveSessionQuietly(session: Session): void;
  drain(session: Session): void;
  changed(): void;
  reportError(text: string): void;
}

export type MainApplies = ReturnType<typeof createMainApplies>;

export function createMainApplies(deps: MainAppliesDeps) {
  /** Conversations running scheduled applies. Do not start their queues meanwhile. */
  const applying = new Set<string>();
  /** Apply promises by conversation until completion. Request finalization awaits them before the post-turn checkpoint. */
  const runs = new Map<string, Promise<void>>();
  /** Conversations that may hold a schedule. Filled once from the loaded delegations, then kept by note(). */
  let held: Set<string> | undefined;

  function holdsSchedule(session: Session): boolean {
    return (session.delegations ?? []).some(item => item.mainApply?.state === 'scheduled');
  }

  function scheduled(): Set<string> {
    if (!held) {
      held = new Set();
      for (const session of deps.sessions()) if (holdsSchedule(session)) held.add(session.id);
    }
    return held;
  }

  /** Call after a delegation record of this conversation was saved. */
  function note(session: Session): void {
    if (holdsSchedule(session)) scheduled().add(session.id);
  }

  /** Runnable scheduled applies. Return none while commands, verification workers, or other session runs can write to the folder. */
  function ready(session: Session): Delegation[] {
    // Exclude delegations locked for apply, undo, or discard-all. delegationChange retries after unlocking.
    const waiting = (session.delegations ?? []).filter(item => item.mode === 'write' && item.write && item.mainApply?.state === 'scheduled' && !deps.writeLocks.has(item.id));
    if (!waiting.length || deps.stopped()) return [];
    if (deps.preparing(session.id) && !deps.active(session.id)) deps.preparingSkipped.add(session.id);
    if (deps.preparing(session.id) || deps.restarting(session.id) || applying.has(session.id)) return [];
    // Return none during post-turn checkpoints. afterRun retries schedules afterward.
    if (deps.turnEnding.has(session.id)) return [];
    // Check app-wide write claims including other sessions' commands and verification workers, plus other active requests using the folder.
    // Main and automatic schedules skip this session's request claims and runs so they can proceed mid-request.
    const running = deps.runningFolders();
    return waiting.filter(item => !deps.folderBusy(item.write!.root, running, session.id));
  }

  /** If the request ends unsuccessfully, withdraw unapplied main schedules for possible rescheduling. Keep user and automatic schedules regardless of outcome. */
  function cancel(session: Session): void {
    for (const item of session.delegations ?? []) {
      if (item.mode !== 'write' || item.mainApply?.state !== 'scheduled' || item.mainApply.by === 'user' || item.mainApply.by === 'auto') continue;
      try { deps.mutateWrite(session.id, item.id, (_write, target) => { delete target.mainApply; }); } catch { /* Persist on next save. */ }
    }
  }

  /** On claim release check whether other sessions' main applies waiting for this folder can run. Visits only conversations holding a schedule. */
  function settleAll(except?: string): void {
    for (const id of [...scheduled()]) {
      const session = deps.session(id);
      if (!session || !holdsSchedule(session)) scheduled().delete(id);
      else if (id !== except) settle(session);
    }
  }

  /** When command or verification helpers finish, run remaining schedules if idle. Call before queue start. */
  function settle(live: Session): void {
    const session = deps.session(live.id);
    if (!session || !ready(session).length) return;
    const started: Promise<void> = run(session)
      .catch(error => { logLine('backend', `메인 적용을 돌리지 못했어. ${message(error)}`); return new Set<string>(); })
      .then(handled => {
        if (runs.get(live.id) === started) runs.delete(live.id);
        const current = deps.session(live.id);
        if (!current) return;
        // Rerun for schedules received during apply without waiting for request end.
        // Leave just-processed entries still scheduled after save failure for the next trigger. Do not automatically rerun them now.
        if (ready(current).some(item => !handled.has(item.id))) settle(current);
        else deps.drain(current);
      });
    runs.set(live.id, started);
  }

  /** Run scheduled applies sequentially and queue results for delivery. Block this session's queue start meanwhile. */
  async function run(live: Session): Promise<Set<string>> {
    const handled = new Set<string>();
    const session = deps.session(live.id);
    if (!session) return handled;
    const items = ready(session);
    if (!items.length) return handled;
    applying.add(session.id);
    // Return delegation IDs processed in this run.
    try { for (const item of items) { handled.add(item.id); await execute(session.id, item.id); } }
    finally { applying.delete(session.id); deps.changed(); }
    return handled;
  }

  async function execute(sessionId: string, id: string): Promise<void> {
    const found = deps.writeItem(sessionId, id);
    const plan = found?.item.mainApply;
    if (!found || !plan || plan.state !== 'scheduled') return;
    const A = engineText(ENGINE_TEXT.applyTool, deps.textLanguageOf(deps.session(sessionId)));
    const attempt = found.write.attempts.find(candidate => candidate.index === plan.attempt);
    let conflicts = 0;
    let state: NonNullable<Delegation['mainApply']>['state'] = 'failed';
    let detail = A.resultFailed;
    const sessionNow = deps.session(sessionId);
    if (!attempt) detail = `${A.resultHead(plan.attempt)} ${A.attemptMissing(plan.attempt, found.write.attempts.length)}`;
    else if ((found.write.ops ?? []).some(op => op.kind === 'undo' && op.stage === 'done')) detail = `${A.resultHead(plan.attempt)} ${A.userUndone}`;
    else {
      const head = A.resultHead(plan.attempt);
      try {
        // Report conflicts remaining after auto-merge to the main session.
        const skipArg = { skipConflicts: true as const };
        const view = () => deps.delegationView({ kind: 'delegation-view', action: 'apply', sessionId, delegationId: id, attemptId: attempt.id, ...skipArg });
        const change = (version: string) => deps.delegationChange({ kind: 'delegation-change', action: 'apply', sessionId, delegationId: id, attemptId: attempt.id, version, ...skipArg });
        // Write nothing if the schedule was canceled or replaced while awaiting preview.
        const planned = () => { const current = deps.writeItem(sessionId, id)?.item.mainApply; return Boolean(current) && current!.state === 'scheduled' && current!.attempt === plan.attempt; };
        let preview = await view();
        if (!planned()) return;
        if (preview.error || preview.blocked) { state = 'failed'; detail = `${head} ${A.resultBlocked(preview.error ?? preview.blocked ?? '')}`; }
        else {
          let result = await change(preview.version);
          // If the folder changed after preview, restart from preview only once for main and automatic schedules.
          if (result.outcome === 'stale') {
            const again = await view();
            if (!planned()) return;
            if (!again.error && !again.blocked) { preview = again; result = await change(again.version); }
          }
          const placeDirNow = deps.writeItem(sessionId, id)?.write.attempts.find(candidate => candidate.id === attempt.id)?.place?.dir;
          ({ state, detail, conflicts } = mainApplyOutcome(A, head, preview, result, placeDirNow, deps.textLanguageOf(sessionNow)));
        }
      } catch (error) { state = 'failed'; detail = `${head} ${A.resultFailed} ${message(error)}`; }
    }
    // If candidate results were already received, resend only the apply result. Save records together.
    const current = deps.writeItem(sessionId, id);
    if (!current) return;
    const wasDelivered = Boolean(current.item.deliveredTurnId);
    try {
      deps.mutateWrite(sessionId, id, (_write, item) => {
        item.mainApply = { attempt: plan.attempt, at: new Date().toISOString(), state, ...(conflicts ? { conflicts } : {}), detail: detail.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, ''), ...(plan.by ? { by: plan.by } : {}) };
        delete item.deliveredTurnId;
      });
    } catch (error) { deps.reportError(`메인 적용 결과를 저장하지 못했습니다. ${message(error)}`); return; }
    const session = deps.session(sessionId);
    if (!session) return;
    if (wasDelivered) deps.applyOnlyDelivery.add(id); else deps.applyOnlyDelivery.delete(id);
    // Check batching for undelivered candidate results. Otherwise queue only the apply result immediately.
    if (wasDelivered) deps.batches.queueApplied(session, id); else deps.batches.settle(session, id);
    // Attach results immediately if the active request's engine supports follow-ups.
    deps.steerQueued(session);
    deps.saveSessionQuietly(session);
    deps.changed();
  }

  return { applying, runs, note, ready, cancel, settle, settleAll, run };
}
