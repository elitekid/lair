// Connect request-wide budgets to the service through the narrow BudgetHost interface.
// RequestBudgets in request-budget.ts owns state transitions. Provide dependencies, admission checks, delegation charges, work card tools and request handlers here.
import type { AttentionEvent, QueuedRequest, SentFrom, Session, Snapshot, Turn } from '../shared/contracts';
import type { Delegation } from '../shared/delegation-types';
import { engineText, type EngineTextEntry, type InstructionLanguage } from '../shared/engine-text';
import { WireError, wire, wireKo, type WireText } from '../shared/i18n/wire';
import { unreadFacts } from './turn-facts';
import { BUDGET_SIZES } from '../shared/request-budget';
import { WORK_CARD_STATES, WORK_CARD_VERIFY_STATUSES } from '../shared/schedule-lists';
import type { BudgetCounter, BudgetRef, BudgetSize, BudgetUnit, RequestBudget } from '../shared/request-budget';
import type { AutoContinueDeps } from './auto-continue';
import { delegationBudgetRef } from './budget-ref';
import { setBudget } from './turn-state';
import { budgetOf, delegationOf, delegationsOf, queueOf, recoveryOf } from './live-copies';
import type { AppTool } from './engine-contract';
import { RequestBudgets, continueText, limitText, missingCard, refusal, refusalWire, type ChargeWhat } from './request-budget';
import { SEGMENT_END_CODE, TurnSegments, segmentRefusal, sendSegmentNotice, startSegmentContinue, type SegmentNoticeDeps } from './turn-segment';
import { RUNNING, firstLine } from './requests/common';
// Re-export the conversion from settings to one budget unit for service snapshots.
export { budgetUnitOf } from './request-budget';
import type { AppRequestHandlers } from './requests/types';
import { budgetInput, budgetNative, publishBudget, type BudgetPublish, type BudgetCommand, type BudgetInput } from './store-budget';

/** What a write delegation's runner calls on the budget. It is created before the budget, so take it lazily. */
export const writeBudget = (budget: () => BudgetWiring) => ({
  chargeForWrite: (...args: Parameters<BudgetWiring['chargeForWrite']>) => budget().chargeForWrite(...args),
  delegationStarted: (sessionId: string, id: string) => budget().delegationStarted(sessionId, id),
  delegationDone: (sessionId: string, id: string) => budget().delegationDone(sessionId, id),
});

/** Service functions required for budget integration. */
export interface BudgetHost {
  session(id: string): Session | undefined;
  sessions(): Iterable<Session>;
  /** Save a chat without throwing on failure. */
  save(session: Session): void;
  /** Save a chat with the changes of a budget decision without throwing on failure. publish applies them to memory, also when saving fails. */
  commit(session: Session, input: BudgetInput, publish: BudgetPublish, memoryOnly?: boolean): void;
  /** Persist closure by saving only the header including session.budget, avoiding serialization of all requests. May throw. */
  saveHead(session: Session): void;
  changed(): void;
  /** Stop the main turn with stopReason 'budget'. */
  stopMain(sessionId: string): void;
  /** Stop a delegation using its containing chat ID. */
  stopDelegation(sessionId: string, delegationId: string): void;
  /** Silently mark all pending queue items held. */
  holdQueue(session: Session, reason: string, reasonI18n: WireText): void;
  drain(session: Session): void;
  /** Cancel scheduled recovery. */
  cancelRecovery(session: Session): void;
  /** Check for active turns, run preparation including sendPreparing, restarts or recovery checks. */
  busy(sessionId: string): boolean;
  /** Budget reference for the request being prepared in this chat, or undefined outside preparation. */
  preparingBudget(sessionId: string): BudgetRef | undefined;
  announce(session: Session, event: Omit<AttentionEvent, 'sessionId' | 'title'>): void;
  /** An end covers these delegations; heldItems are the queue items it held (delivery-batch.ts). */
  resultsEnded(session: Session, ids: readonly string[], heldItems: string[]): void;
  /** Human-readable queued continuation and rejection text. */
  textLanguageOf(session: Session): InstructionLanguage;
  /** Model-facing tool descriptions, results, rejections and follow-up instructions to finish. */
  engineLanguageOf(session: Session): InstructionLanguage;
  now(): number;
}

/** Reason for holding queued items after a halt. Use the Korean fallback from budget.attention.note in src/shared/i18n/budget.ts. */
const HOLD_I18N: WireText = wire('budget.attention.note');
const HOLD_REASON = wireKo(HOLD_I18N);
/** Use budget.held.ended for late results on ended or replaced budgets to distinguish them from limit halts. */
const ENDED_I18N: WireText = wire('budget.held.ended');
const ENDED_REASON = wireKo(ENDED_I18N);
/** Items a limit halt held on a borrowed budget that offers nothing to decide anymore. The text stays true if it does again. */
const LENDER_GONE_I18N: WireText = wire('budget.held.lenderGone');
/** Main Activity.kind values counted as tool executions. */
const TOOL_KINDS: ReadonlySet<string> = new Set(['command', 'file-change', 'tool', 'web-search', 'agent']);

// As in request-budget.ts, engineText uses the instruction language for model messages and defaults to ko.
const CARD_TOOL_TEXT = {
  description: {
    ko: /* i18n-keep: model-only work_card description */ '여러 단계가 필요한 요청을 시작할 때 산출물과 완료 조건을 먼저 적는다. 범위 밖이라 하지 않을 일은 conflicts 에 적고 사용자에게 넘긴다. 예산은 앱이 정하고 모델은 늘릴 수 없다. 다시 불러 갱신한다.',
    en: 'Before multi-step work, record the deliverable and done conditions; put out-of-scope work in conflicts for the user. Call again to update. The app sets the budget. Write text fields in the answer language.',
  } as EngineTextEntry<string>,
  deliverable: { ko: /* i18n-keep: model-only work_card parameter description */ '산출물 한 줄(1~300자)', en: 'One-line deliverable.' } as EngineTextEntry<string>,
  done: { ko: /* i18n-keep: model-only work_card parameter description */ '완료 조건 1~5줄. 탐색형이면 답할 질문과 조사 경계', en: '1-5 done conditions. For exploration, the question to answer and the research boundary.' } as EngineTextEntry<string>,
  targets: { ko: /* i18n-keep: model-only work_card parameter description */ '대상 수(확정·후보·미확인, 0 이상 정수)와 메모', en: 'Target counts and a note.' } as EngineTextEntry<string>,
  verify: { ko: /* i18n-keep: model-only work_card parameter description */ '검증 계획 0~5개(planned·done·skipped)', en: '0-5 verification items with status.' } as EngineTextEntry<string>,
  conflicts: { ko: /* i18n-keep: model-only work_card parameter description */ '범위 밖이라 하지 않고 사용자에게 넘기는 일 0~5줄', en: '0-5 out-of-scope items.' } as EngineTextEntry<string>,
  /** Codex-only card state parameter description and missing-state error. */
  state: {
    ko: /* i18n-keep: Codex-only work_card parameter description */ '일이 남았으면 working, 다 끝났으면 done, 사용자 답·결정이 필요하면 waiting-user, 외부 조건으로 막혔으면 blocked.',
    en: 'working if work remains, done if everything is finished, waiting-user if a user answer or decision is needed, blocked if an external condition blocks the work.',
  } as EngineTextEntry<string>,
  stateRequiredNote: {
    ko: /* i18n-keep: Codex-only work_card description */ ' state 는 필수다(working·done·waiting-user·blocked 중 하나).',
    en: ' state is required (one of working, done, waiting-user, blocked).',
  } as EngineTextEntry<string>,
  stateMissing: {
    ko: /* i18n-keep: Codex-only work_card error */ 'state 가 필요하다. working·done·waiting-user·blocked 중 하나를 넣어 다시 부른다.',
    en: 'state is required. Call again with one of working, done, waiting-user or blocked.',
  } as EngineTextEntry<string>,
  saved: {
    ko: (usage: string) => /* i18n-keep: model-only work_card result */ `작업 카드를 저장했다. 지금 사용량: ${usage}. 예산은 앱이 정하고 늘릴 수 없다.`,
    en: (usage: string) => `The work card was saved. Usage so far: ${usage}. The app sets the budget and it cannot be raised.`,
  } as EngineTextEntry<(usage: string) => string>,
  usage: {
    ko: (v: UsageNumbers) => /* i18n-keep: model-only work_card result */ `시간 ${v.minutes}/${v.limitMinutes}, 위임 ${v.delegations}/${v.limitDelegations}, 빌드·명령 ${v.commands}/${v.limitCommands}, 감사 ${v.reviews}/${v.limitReviews}, 실제 확인 ${v.checks}/${v.limitChecks}`,
    en: (v: UsageNumbers) => `time ${v.minutes}/${v.limitMinutes}, delegations ${v.delegations}/${v.limitDelegations}, builds·commands ${v.commands}/${v.limitCommands}, reviews ${v.reviews}/${v.limitReviews}, real checks ${v.checks}/${v.limitChecks}`,
  } as EngineTextEntry<(v: UsageNumbers) => string>,
  /** Include minutes in time limits. Use limitText for unlimited budgets. */
  minutes: { ko: (n: number) => /* i18n-keep: model-only work_card result */ `${n}분`, en: (n: number) => `${n} min` } as EngineTextEntry<(n: number) => string>,
};

/** Limits are strings. Use 'no limit' for unlimited budgets and include units for time. */
interface UsageNumbers { minutes: number; limitMinutes: string; delegations: number; limitDelegations: string; commands: number; limitCommands: string; reviews: number; limitReviews: string; checks: number; limitChecks: string }

/** On rejection, return refuse for the model, refuseText for people and refuseI18n for user-facing wire errors. */
export type ChargeOutcome = { ref?: BudgetRef; refuse?: string; refuseText?: string; refuseI18n?: WireText;/** Rejected at the turn segment boundary, independently of the budget limit (turn-segment.ts). */ refuseCode?: typeof SEGMENT_END_CODE };

/** Largest supplied size (1 < 2 < 4 < 8 < 'unlimited'), or undefined if none. */
function largestSize(sizes: Array<BudgetSize | undefined>): BudgetSize | undefined {
  let best: BudgetSize | undefined;
  for (const size of sizes) {
    if (size === undefined) continue;
    if (best === undefined || BUDGET_SIZES.indexOf(size) > BUDGET_SIZES.indexOf(best)) best = size;
  }
  return best;
}

/** Request fields startTurn uses to select a budget. */
export interface BudgetStartSpec { text: string; fromQueue?: QueuedRequest[]; budget?: BudgetRef; recovery?: { turnId: string }; sentFrom?: SentFrom; budgetSize?: BudgetSize }

export class BudgetWiring {
  readonly budgets: RequestBudgets;
  /** Track one segment per main turn separately from the shared budget (src/backend/turn-segment.ts). */
  private readonly segments: TurnSegments;

  /** unit sets the increment for opening and extending budgets. Missing settings use DEFAULT_BUDGET values with defaultUnlimited. */
  constructor(private readonly host: BudgetHost, deps: { unit: () => BudgetUnit }) {
    this.segments = new TurnSegments(() => host.now());
    this.budgets = new RequestBudgets({
      now: () => host.now(),
      unit: () => deps.unit(),
      findSession: id => host.session(id),
      save: session => host.save(host.session(session.id) ?? (session as Session)),
      changed: () => host.changed(),
      stopMain: sessionId => host.stopMain(sessionId),
      stopDelegation: (_sessionId, delegationId) => this.stopDelegation(delegationId),
      runningDelegationIds: ref => this.runningDelegations(ref).map(item => item.id),
      stopAttachedTurns: ref => this.stopAttachedTurns(ref),
      holdQueued: (session, budgetId) => this.holdQueued(session as Session, { sessionId: session.id, budgetId }),
      releaseHeld: (session, budgetId) => this.releaseHeld(session as Session, budgetId),
      carryHeld: (owner, oldId, openedAt, newRef) => this.carryHeld(owner as Session, oldId, openedAt, newRef),
      queueContinue: (session, budgetId, reason, wake) => this.queueContinue(session as Session, budgetId, reason, wake),
      dropHeld: (session, budgetId) => this.dropHeld(session as Session, budgetId),
      cancelRecovery: session => host.cancelRecovery(session as Session),
      isQuiet: session => this.isQuiet(session as Session),
      announce: session => host.announce(session as Session, { kind: 'budget', body: wireKo(wire('budget.attention.halted')), bodyI18n: wire('budget.attention.halted') }),
    });
  }

  // ---- Halt dependencies ----

  /** Running delegations attached to this budget, possibly across chats. */
  private runningDelegations(ref: BudgetRef): Array<{ id: string; sessionId: string }> {
    const found: Array<{ id: string; sessionId: string }> = [];
    for (const session of this.host.sessions()) {
      for (const item of delegationsOf(session) ?? []) {
        if (item.status === 'running' && item.budgetId === ref.budgetId && (session.id === ref.sessionId || delegationBudgetRef(session, item)?.sessionId === ref.sessionId)) found.push({ id: item.id, sessionId: session.id });
      }
    }
    return found;
  }

  private stopDelegation(delegationId: string): void {
    for (const session of this.host.sessions()) {
      if (!delegationsOf(session)?.some(item => item.id === delegationId)) continue;
      // A delegation that already finished must not prevent stopping others, stopping turns or holding queued items.
      try { this.host.stopDelegation(session.id, delegationId); } catch { /* Already finished or missing. */ }
      return;
    }
  }

  /** Stop active turns using this budget in other chats. */
  private stopAttachedTurns(ref: BudgetRef): void {
    for (const session of this.host.sessions()) {
      if (session.id === ref.sessionId) continue;
      // Mark preparing requests canceled to prevent startup. Recheck the stop immediately before acceptance too.
      const preparing = this.host.preparingBudget(session.id);
      if (!unreadFacts(session) && session.turns.some(turn => RUNNING.has(turn.status) && turn.budget?.budgetId === ref.budgetId && turn.budget.sessionId === ref.sessionId)
        || (preparing?.budgetId === ref.budgetId && preparing.sessionId === ref.sessionId)) this.host.stopMain(session.id);
    }
  }

  // ---- Queue and reference changes (store_budget.pruv decides them) ----

  /** Judge one command for one conversation, then save and publish what it changes. Return false when nothing did. */
  private change(session: Session, command: BudgetCommand): boolean {
    const input = budgetInput(session, command);
    // A release or a carry reaches only conversations that name the budget.
    if ((command.kind === 'release' || command.kind === 'carry') && !input.rows.length && !input.turns.length
      && !input.queue.some(item => item.budgetId === command.budgetId)) return false;
    const changes = budgetNative().wbAct(input);
    if (!changes.changed) return false;
    this.host.commit(session, input, () => publishBudget(session, changes, command.ref));
    return true;
  }

  /** Record the owner's budget reference on queued items so release can identify the cause, then hold them all. */
  private holdQueued(session: Session, ref: BudgetRef, blocked?: string[]): void {
    // Not saved here: the hold below, or the halt's own save, includes the references.
    if (queueOf(session)?.length) {
      const input = budgetInput(session, { kind: 'halt', owner: ref.sessionId, budgetId: ref.budgetId, ref, blocked });
      this.host.commit(session, input, () => {}, true);
    }
    this.host.holdQueue(session, HOLD_REASON, HOLD_I18N);
  }

  /** Return items held by this budget to pending across all matching chats and wake them. Return true if anything was released. */
  private releaseHeld(_owner: Session, budgetId: string): boolean {
    let released = false;
    for (const session of this.host.sessions()) {
      if (!queueOf(session)?.length || !this.change(session, { kind: 'release', budgetId })) continue;
      this.host.changed();
      this.host.drain(session);
      released = true;
    }
    return released;
  }

  /** When a human message replaces a halted budget, migrate queued items and references in other chats and wake released items. */
  private carryHeld(owner: Session, oldId: string, openedAt: string, newRef: BudgetRef): void {
    for (const session of this.host.sessions()) {
      if (!this.change(session, { kind: 'carry', owner: owner.id, budgetId: oldId, opened: openedAt, ref: newRef })) continue;
      this.host.changed();
      this.host.drain(session);
    }
  }

  /** Return the owner's current open reference if it follows a missing budget, otherwise undefined. */
  private followedRef(ref: BudgetRef): BudgetRef | undefined {
    if (this.budgets.current(ref)) return undefined;
    const budget = budgetOf(this.host.session(ref.sessionId));
    // Identify successors only (open or halted). Admission checks decide whether they can run.
    return budget && budget.state !== 'closed' && budget.follows === ref.budgetId ? { sessionId: ref.sessionId, budgetId: budget.id } : undefined;
  }

  private queueContinue(session: Session, budgetId: string, reason: BudgetCounter | null, wake: boolean): void {
    const budget = this.budgets.current({ sessionId: session.id, budgetId });
    if (reason && budget) {
      this.change(session, { kind: 'continue', budgetId, ref: { sessionId: session.id, budgetId }, text: continueText(reason, budget, this.host.textLanguageOf(session)), at: new Date(this.host.now()).toISOString() });
      this.host.changed();
    }
    if (wake) this.host.drain(session);
  }

  /**
   * Clear held items across chats sharing the budget reference, and note the end on what other chats delegated under it.
   * Its results still waiting to run, as after a resume, are held: the end came later. Those the running engine
   * has not taken yet are judged again if they come back.
   */
  private dropHeld(owner: Session, budgetId: string): void {
    for (const session of this.host.sessions()) {
      const input = budgetInput(session, { kind: 'drop', owner: owner.id, budgetId, reason: ENDED_I18N });
      if (!input.rows.length && !input.queue.some(item => item.budgetId === budgetId)) continue;
      const changes = budgetNative().wbAct(input);
      this.host.resultsEnded(session, changes.dropped, changes.notify);
      if (changes.changed) this.host.commit(session, input, () => publishBudget(session, changes, undefined));
    }
  }

  /**
   * Require no active or preparing turns, pending or waiting items, scheduled recovery, or queues and preparations in other chats referencing this budget.
   * Scanning chats is affordable because closure checks run infrequently at turn or delegation completion.
   */
  private isQuiet(session: Session): boolean {
    if (this.host.busy(session.id) || recoveryOf(session) || (queueOf(session) ?? []).some(item => item.state === 'pending' || item.state === 'waiting')) return false;
    const budgetId = budgetOf(session)?.id;
    if (!budgetId) return true;
    for (const other of this.host.sessions()) {
      if (other.id === session.id) continue;
      if (this.host.preparingBudget(other.id)?.budgetId === budgetId) return false;
      if ((queueOf(other) ?? []).some(item => (item.state === 'pending' || item.state === 'waiting') && item.budget?.budgetId === budgetId)) return false;
    }
    return true;
  }

  // ---- Use RequestBudgets.isHalted for all halt checks. ----

  /** Check this chat's current budget before restart summaries or compaction. */
  sessionHalted(session: Session): boolean {
    const budget = budgetOf(session);
    return budget !== undefined && this.budgets.isHalted({ sessionId: session.id, budgetId: budget.id });
  }

  /** Check the active request's budget for a halt before accepting follow-ups. */
  turnHalted(turn: Turn): boolean {
    return turn.budget !== undefined && this.budgets.isHalted(turn.budget);
  }

  /**
   * Determine why to hold a delegation result during batch insertion. Use the delegation's budgetId and owner so direct human delegations work without a Turn.
   * Use budget.attention.note for limit halts and budget.held.ended for late results after a user end, or after this chat's own budget was replaced.
   * A borrowed budget of another chat that is gone or replaced does not end this chat's request unless the user had ended it.
   * Otherwise return undefined, including unbudgeted delegations.
   */
  deliveryHold(session: Session, item: Delegation, applied = false, turn?: Turn | null): { text: string; i18n: WireText } | undefined {
    const ref = delegationBudgetRef(session, item, turn);
    if (!ref) return undefined;
    const budget = this.budgets.current(ref);
    if (budget?.state === 'halted') return { text: HOLD_REASON, i18n: HOLD_I18N };
    // An apply result can come long after its request (applied), so a later request replacing that budget did not end it.
    const ended = budget ? budget.ended?.how === 'user-end' : !applied && (ref.sessionId === session.id || item.budgetEnded === true);
    return ended ? { text: ENDED_REASON, i18n: ENDED_I18N } : undefined;
  }

  // ---- Turn lifecycle ----

  /**
   * At final admission, startTurn uses the queued item's or request's budget reference, falling back to the receiving chat's budget if closed.
   * Human messages replace halted budgets via replaceForUserMessage. Use 'schedule' for schedules, 'release' for delegation-only deliveries and the open budget otherwise.
   */
  startRef(session: Session, spec: BudgetStartSpec): BudgetRef {
    const ref = this.pickRef(session, spec);
    return ref;
  }

  /** Largest size selected at send time. AI instructions cannot specify size. startTurn applies it via raise on acceptance. */
  startSize(spec: BudgetStartSpec): BudgetSize | undefined {
    const aiSent = spec.sentFrom?.via === 'ai' || Boolean(spec.fromQueue?.some(item => item.sentFrom?.via === 'ai'));
    return aiSent ? undefined : largestSize([spec.budgetSize, ...(spec.fromQueue ?? []).map(item => item.budgetSize)]);
  }

  /** Stage local writes on the copy saved by acceptTurn. Publish timers and external writes only after acceptance. */
  prepareTurn(ref: BudgetRef, accepted: Session, spec: BudgetStartSpec, appMade: boolean): () => void {
    const size = this.startSize(spec);
    if (ref.sessionId !== accepted.id) {
      return () => {
        // Preserve the owner's header save on a raise. Clearing its continuation uses the next existing save.
        this.raise(ref, size);
        if (!appMade) this.budgets.startHumanRequest(ref, false);
      };
    }
    const publish = size === undefined ? undefined : this.budgets.prepareRaise(accepted, ref, size);
    if (!appMade) this.budgets.startHumanRequest(ref, !spec.budget && !spec.fromQueue?.some(item => item.budget), accepted);
    return () => {
      if (!publish) return;
      publish();
      this.host.changed();
    };
  }

  /** Follow-ups and queued messages skip the header save when their own save includes this budget. */
  raise(ref: BudgetRef | undefined, size: BudgetSize | undefined, skipSave = false): void {
    if (!ref || size === undefined) return;
    if (!this.budgets.raise(ref, size)) return;
    const owner = skipSave ? undefined : this.host.session(ref.sessionId);
    if (owner) { try { this.host.saveHead(owner); } catch { /* Persist on the next save. */ } }
    this.host.changed();
  }

  /**
   * Record automatic continuation on the budget and save its owner's header (ref.sessionId). The receiving chat may differ,
   * so its acceptance save may omit this update. A later save includes it if saving throws.
   */
  recordAutoContinue(ref: BudgetRef, record: RequestBudget['autoContinue'] | undefined): void {
    if (!this.budgets.recordAutoContinue(ref, record)) return;
    const owner = this.host.session(ref.sessionId);
    if (owner) { try { this.host.saveHead(owner); } catch { /* Persist on the next save. */ } }
    this.host.changed();
  }

  private pickRef(session: Session, spec: BudgetStartSpec): BudgetRef {
    // Cross-chat instructions use the sender's budget. Runs delegated by a parent to a child count against the child's budget.
    const parentSent = spec.sentFrom?.via === 'ai' && spec.sentFrom.sessionId === session.parent?.sessionId;
    const recoveryTurnId = parentSent ? spec.recovery?.turnId : undefined;
    const recovered = recoveryTurnId ? session.turns.find(turn => turn.id === recoveryTurnId)?.budget : undefined;
    const explicit = spec.budget ?? recovered ?? this.callerBudget(spec.sentFrom, session)
      ?? (parentSent ? undefined : spec.fromQueue?.map(item => this.callerBudget(item.sentFrom)).find(Boolean)
        ?? spec.fromQueue?.find(item => item.budget)?.budget);
    if (explicit) {
      const live = this.budgets.current(explicit);
      if (live && live.state !== 'closed') return { ...explicit };
      return (!live && explicit.sessionId !== session.id ? this.followedRef(explicit) : undefined) ?? this.budgets.attach(session, 'release', this.startSize(spec));
    }
    if (spec.recovery || spec.fromQueue?.some(item => item.continuation)) return this.budgets.attach(session, 'user');
    if (spec.fromQueue && !spec.fromQueue.some(item => !item.delivery)) return this.budgets.attach(session, 'release');
    // For initial and subsequent scheduled runs, launchSchedule sets spec.budget via scheduleFresh or scheduleStart. The explicit branch above handles both.
    return this.budgets.replaceForUserMessage(session, this.startSize(spec));
  }

  /** When limits prevent startup, reject new parent instructions and hold existing queued items. */
  holdForHalt(session: Session, ref: BudgetRef, spec: BudgetStartSpec): void {
    const ownParentRequest = !spec.budget && ref.sessionId === session.id && spec.sentFrom?.via === 'ai' && spec.sentFrom.sessionId === session.parent?.sessionId;
    if (ownParentRequest && !spec.fromQueue && !spec.recovery) throw new WireError(HOLD_I18N, HOLD_REASON);
    // This halted budget is what blocks these requests now, so its choices must find them.
    this.holdQueued(session, ref, spec.fromQueue?.map(item => item.id));
  }

  /**
   * Start segment accounting immediately after active registration. At the time limit, tell engines supporting follow-ups to finish once. Release via turnRunEnded, forgetSession or dispose.
   * Hold the service's steer callback for the timer's lifetime.
   */
  turnStarted<Active>(turn: Turn, session: Session, steer: SegmentNoticeDeps<Active>): void {
    // The lender chat can be removed while the request is being prepared.
    if (turn.budget && turn.budget.sessionId !== session.id && !this.budgets.current(turn.budget)) setBudget(turn, this.budgets.attach(session, 'release'));
    if (turn.budget) this.budgets.runStarted(turn.budget, `turn:${turn.id}`);
    this.segments.begin(session.id, turn.id, () => sendSegmentNotice(steer, session.id, turn.id, target => this.host.engineLanguageOf(target)));
  }

  /** Whether this turn reached its segment limit. The next queue start then puts user text before results. */
  segmentEnded(turn: Turn): boolean {
    return this.segments.over(turn.id);
  }

  /**
   * After queue processing, continue a segmented turn on any engine if it ended normally with nothing to wait for. Then close the budget if its owner is idle.
   * Start continuation first so preparation keeps the budget open.
   */
  afterQueue(deps: AutoContinueDeps, session: Session, turn: Turn): void {
    startSegmentContinue(deps, this.host.busy(session.id), session, turn, this.segments.take(turn.id));
    this.maybeClose(session);
  }

  /** After compaction, apply afterQueue continuation checks to the preceding turnId. If missing, clear its record and check closure. */
  afterCompaction(deps: AutoContinueDeps, session: Session, turnId: string | undefined): void {
    const turn = turnId ? session.turns.find(item => item.id === turnId) : undefined;
    if (turn) { this.afterQueue(deps, session, turn); return; }
    if (turnId) this.segments.take(turnId);
    this.maybeClose(session);
  }

  /** On user stop, cancel segment continuation and mark automatic continuation stopped, even during finalization. */
  userStopped(sessionId: string, ref?: BudgetRef): void {
    this.segments.forget(sessionId);
    this.budgets.stopAutoContinue(sessionId, ref);
  }

  /** Sync waiting status from the turn when an approval or question opens or closes. */
  syncWaiting(turn: Turn): void {
    if (turn.budget) this.budgets.runWaiting(turn.budget, `turn:${turn.id}`, turn.status === 'waiting-approval');
  }

  /** Count main tool executions once per activity ID. Exclude speech, reasoning, plans, images and notifications. */
  noteTool(turn: Turn, activity: { id: string; kind: string }): void {
    if (turn.budget && TOOL_KINDS.has(activity.kind)) this.budgets.noteTool(turn.budget, turn.id, activity.id);
  }

  /** Close the run interval on completion, failure or stop before saving results so the save includes elapsed time. */
  turnRunEnded(turn: Turn): void {
    this.segments.release(turn.id); // Release the segment timer. Keep the boundary marker until afterQueue checks continuation.
    this.budgets.forgetTurn(turn.id);
    if (turn.budget) this.budgets.runEnded(turn.budget, `turn:${turn.id}`);
  }

  /** After turn finalization, close the budget if its owner is idle. */
  turnEnded(turn: Turn): void {
    if (turn.budget) this.closeIfQuiet(turn.budget);
  }

  /** Use the final turn's budget for compaction or summary, even across chats. Fall back to the current chat budget if unreferenced. */
  private compactionRef(session: Session): BudgetRef | undefined {
    const ref = session.turns.at(-1)?.budget;
    if (ref) return ref;
    const budget = budgetOf(session);
    return budget ? { sessionId: session.id, budgetId: budget.id } : undefined;
  }

  /** Charge compaction or summary time in the chat's run slot to the target turn's budget only while open. */
  compactionStarted(session: Session, runId: string): void {
    const ref = this.compactionRef(session);
    if (ref && this.budgets.current(ref)?.state === 'open') this.budgets.runStarted(ref, `cmp:${runId}`);
  }

  compactionEnded(session: Session, runId: string): void {
    const ref = this.compactionRef(session);
    if (ref) this.budgets.runEnded(ref, `cmp:${runId}`);
  }

  /** Exclude time spent awaiting user approval by a delegation worker. */
  delegationWaiting(sessionId: string, delegationId: string, waiting: boolean): void {
    const ref = this.refOfDelegation(sessionId, delegationId);
    if (ref) this.budgets.runWaiting(ref, `del:${delegationId}`, waiting);
  }

  /** Resolve the calling request's budget. Children receiving parent instructions use their own budget and ignore queued parent references. */
  callerBudget(caller: SentFrom | undefined, recipient?: Session): BudgetRef | undefined {
    if (caller?.via !== 'ai') return undefined;
    if (recipient?.parent?.sessionId === caller.sessionId) {
      const own = budgetOf(recipient);
      return own && own.state !== 'closed' ? { sessionId: recipient.id, budgetId: own.id } : undefined;
    }
    const ref = this.host.session(caller.sessionId)?.turns.find(turn => turn.id === caller.turnId)?.budget;
    return ref ? { ...ref } : undefined;
  }

  /** The calling request's budget while it can still count. A caller that stopped meanwhile may have left it closed. */
  private openCallerBudget(caller: SentFrom | undefined, recipient: Session): BudgetRef | undefined {
    const ref = this.callerBudget(caller, recipient);
    const budget = ref && this.budgets.current(ref);
    return budget && budget.state !== 'closed' ? ref : undefined;
  }

  /**
   * For scheduled runs, reject halted, user-ended or missing replaced budgets as halted, ended or replaced respectively.
   * Reopen an idle-closed budget or use the open one and charge one delegation (ref). The owner differs from the new scheduled chat,
   * so explicitly save usage and reopening on the owner.
   */
  scheduleStart(ref: BudgetRef): { ref?: BudgetRef; blocked?: 'halted' | 'ended' | 'replaced' } {
    const budget = this.budgets.current(ref);
    if (!budget) return { blocked: 'replaced' };
    if (budget.ended?.how === 'user-end') return { blocked: 'ended' };
    if (budget.state === 'halted') return { blocked: 'halted' };
    if (budget.state === 'closed' && !this.budgets.reopen(ref)) return { blocked: 'replaced' };
    if (!this.budgets.charge(ref, { delegations: 1 }).ok) return { blocked: 'halted' };
    const owner = this.host.session(ref.sessionId);
    if (owner) this.host.save(owner);
    return { ref: { ...ref } };
  }

  /**
   * Give each human-created schedule run a fresh 'schedule' budget. Close any idle budget in the receiving chat first.
   * Use replaceForUserMessage for halted budgets. Reject busy open budgets as halted, usually caught earlier by scheduleFreshBusy.
   * The subsequent startTurn acceptance save persists the new budget.
   */
  scheduleFresh(session: Session): { ref?: BudgetRef; blocked?: 'halted' } {
    if (this.scheduleFreshBusy(session)) return { blocked: 'halted' };
    return { ref: this.budgets.replaceForUserMessage(session, undefined, 'schedule') };
  }

  /** Only a budget still open after idle closure checks blocks a fresh run. Halted, closed or missing budgets can be replaced or created. */
  scheduleFreshBusy(session: Session): boolean {
    this.closeAndKeep(session);
    return budgetOf(session)?.state === 'open';
  }

  /** Close the budget when its owner is idle. */
  closeIfQuiet(ref: BudgetRef): void {
    const owner = this.host.session(ref.sessionId);
    if (owner) this.closeAndKeep(owner);
  }

  /** Save closure in the header even after results were saved so the DB reflects it. Retry on the next save or recheck during startup recovery. */
  private closeAndKeep(session: Session): void {
    if (!this.budgets.maybeClose(session)) return;
    try { this.host.saveHead(session); } catch { /* Persist on the next save. */ }
  }

  /** Recheck closure after canceling or clearing queued items. */
  maybeClose(session: Session): void {
    this.closeAndKeep(session);
    // Check the last turn's external budget owner too because compaction may have kept that interval open.
    const ref = session.turns.at(-1)?.budget;
    if (ref && ref.sessionId !== session.id) this.closeIfQuiet(ref);
    // A result another chat pays for can leave this queue, canceled or held, without a turn on that budget.
    for (const id of new Set(delegationsOf(session)?.map(item => item.budgetOwner))) {
      const owner = id ? this.host.session(id) : undefined;
      if (owner) this.closeAndKeep(owner);
    }
  }

  // ---- Delegation ----

  /** Once an AI delegation is accepted, show what it is for when its request has no work card yet. Pass its result through. */
  cardFrom<T extends { isError?: boolean }>(session: Session, turn: Turn, args: Record<string, unknown>, result: T): T {
    const deliverable = [args.description, args.command, args.task].find((text): text is string => typeof text === 'string' && Boolean(text.trim()));
    if (!result.isError && turn.budget && deliverable) this.budgets.addDelegationCard(turn.budget, firstLine(deliverable), (Array.isArray(args.done) ? args.done as string[] : []).map(line => line.trim()).filter(Boolean), { sessionId: session.id, turnId: turn.id });
    return result;
  }

  /**
   * Charge immediately before worker startup. Direct human delegations use the open budget ('direct'). AI delegations use the turn's budget,
   * and work an AI hands off through app actions uses the calling request's, or the record's once there is one (item: a write candidate).
   * Allow legacy turns without budgets. On rejection, refuse holds the message and charge has already triggered the halt.
   */
  charge(session: Session, turnId: string, human: boolean, what: ChargeWhat, from?: SentFrom, item?: Delegation): ChargeOutcome {
    // Even with unlimited budgets, reject new AI delegations and command delegations at the segment limit without charging or stopping running workers.
    // Work an AI hands off or retries through app actions counts in the calling request's segment, whichever budget pays.
    const segment = from?.via === 'ai' ? from.turnId : human ? undefined : turnId;
    const counted = segment !== undefined && Boolean(what.delegations);
    // A write handed off through app actions counts per candidate later, so refuse it at acceptance, where the caller still hears.
    // A candidate of a write another chat's AI handed off was accepted already, and the refusal would reach this chat instead of that caller.
    const accepted = item !== undefined && from?.via === 'ai' && from.sessionId !== session.id;
    if (segment !== undefined && !accepted && (counted || from?.via === 'ai') && this.segments.over(segment)) {
      this.segments.refused(segment);
      return { refuse: segmentRefusal(this.host.engineLanguageOf(session)), refuseText: segmentRefusal(this.host.textLanguageOf(session)), refuseCode: SEGMENT_END_CODE };
    }
    const outcome = this.chargeBudget(session, turnId, human, what, from, item);
    if (counted && !outcome.refuse) this.segments.counted(segment);
    return outcome;
  }

  /** Charge only the budget, excluding segment counts. Also used by cross-chat app actions. */
  private chargeBudget(session: Session, turnId: string, human: boolean, what: ChargeWhat, from?: SentFrom, item?: Delegation): ChargeOutcome {
    // A record's reference follows its budget when that is replaced or its chat is removed. The calling request's does not.
    const ref = human
      ? (item && from?.via === 'ai' ? delegationBudgetRef(session, item) : this.openCallerBudget(from, session)) ?? this.budgets.attach(session, 'direct')
      : session.turns.find(turn => turn.id === turnId)?.budget;
    if (!ref) return {};
    return this.chargeRef(session, ref, what);
  }

  /**
   * For the app action instruction charge in app-actions.ts, check halts and charge one delegation for cross-chat instructions without writing a work card.
   * Uncharged actions such as self-messages and scheduled runs only check halts.
   */
  chargeAction(session: Session, turn: Turn, what: { delegations?: number }): { refuse?: string; refuseText?: string; refuseI18n?: WireText } {
    const { refuse, refuseText, refuseI18n } = this.chargeBudget(session, turn.id, false, what);
    return { refuse, refuseText, refuseI18n };
  }

  /** Charge the budget on an existing delegation record, for example when rerunning a target handoff. */
  chargeItem(session: Session, item: Delegation, what: ChargeWhat): string | undefined {
    const ref = delegationBudgetRef(session, item);
    return ref ? this.chargeRef(session, ref, what).refuseText : undefined;
  }

  private chargeRef(session: Session, ref: BudgetRef, what: ChargeWhat): ChargeOutcome {
    const result = this.budgets.charge(ref, what);
    // Another chat's budget is not written by this chat's saves.
    const owner = result.ok && ref.sessionId !== session.id ? this.host.session(ref.sessionId) : undefined;
    if (owner) try { this.host.saveHead(owner); } catch { /* Persist on the next save. */ }
    if (result.ok) return { ref };
    const budget = this.budgets.current(ref);
    if (!budget) return { ref };
    // Send refuse to the model and refuseText to people. Use refuseI18n for direct human delegation and retry errors.
    const engine = this.host.engineLanguageOf(session), text = this.host.textLanguageOf(session);
    return { refuse: refusal(result.reason, budget, engine), refuseText: refusal(result.reason, budget, text), refuseI18n: refusalWire(result.reason, budget) };
  }

  /**
   * Before each candidate starts in write-run.ts, charge {delegations:1, ...} and return any rejection message.
   * Write delegations incur no charge at startDelegation.
   */
  readonly chargeForWrite = (sessionId: string, turnId: string, human: boolean, what: ChargeWhat, from?: SentFrom, item?: Delegation): ChargeOutcome => {
    const session = this.host.session(sessionId);
    return session ? this.charge(session, turnId, human, what, from, item) : {};
  };

  delegationStarted(sessionId: string, delegationId: string): void {
    const ref = this.refOfDelegation(sessionId, delegationId);
    if (ref) this.budgets.runStarted(ref, `del:${delegationId}`);
  }

  /** Close only the run interval when removing finished or stopped delegation records. delegationDone checks closure after queueing results and waking the queue. */
  delegationRunEnded(sessionId: string, delegationId: string): void {
    const ref = this.refOfDelegation(sessionId, delegationId);
    if (ref) this.budgets.runEnded(ref, `del:${delegationId}`);
  }

  /** After queueing delegation results and waking the queue, count failures or timeouts and close the budget if its owner is idle. */
  delegationDone(sessionId: string, delegationId: string): void {
    const session = this.host.session(sessionId);
    const item = delegationOf(session, delegationId);
    if (!session || !item) return;
    const ref = delegationBudgetRef(session, item);
    if (!ref) return;
    if (item.status === 'failed' || item.status === 'timeout') this.budgets.noteFailure(ref);
    this.closeIfQuiet(ref);
  }

  private refOfDelegation(sessionId: string, delegationId: string): BudgetRef | undefined {
    const session = this.host.session(sessionId);
    const item = delegationOf(session, delegationId);
    return session && item ? delegationBudgetRef(session, item) : undefined;
  }

  // ---- Work card tool ----

  cardTool(session: Session, turn: Turn): AppTool {
    const language = this.host.engineLanguageOf(session);
    const text = (entry: EngineTextEntry<string>) => engineText(entry, language);
    // Add state as a required field only when Codex actually runs the request. Preserve other engines' schemas and descriptions.
    const codex = turn.execution?.engine === 'codex';
    return {
      name: 'work_card',
      description: text(CARD_TOOL_TEXT.description) + (codex ? text(CARD_TOOL_TEXT.stateRequiredNote) : ''),
      inputSchema: { type: 'object', additionalProperties: false, required: codex ? ['deliverable', 'done', 'state'] : ['deliverable', 'done'], properties: {
        ...(codex ? { state: { type: 'string', enum: [...WORK_CARD_STATES], description: text(CARD_TOOL_TEXT.state) } } : {}),
        deliverable: { type: 'string', minLength: 1, maxLength: 300, description: text(CARD_TOOL_TEXT.deliverable) },
        done: { type: 'array', minItems: 1, maxItems: 5, items: { type: 'string', maxLength: 300 }, description: text(CARD_TOOL_TEXT.done) },
        targets: { type: 'object', additionalProperties: false, required: ['confirmed', 'candidate', 'unknown'], description: text(CARD_TOOL_TEXT.targets), properties: {
          confirmed: { type: 'integer', minimum: 0 }, candidate: { type: 'integer', minimum: 0 }, unknown: { type: 'integer', minimum: 0 }, note: { type: 'string', maxLength: 300 } } },
        verify: { type: 'array', maxItems: 5, description: text(CARD_TOOL_TEXT.verify), items: { type: 'object', additionalProperties: false, required: ['label', 'status'], properties: {
          label: { type: 'string', maxLength: 300 }, status: { type: 'string', enum: [...WORK_CARD_VERIFY_STATUSES] } } } },
        conflicts: { type: 'array', maxItems: 5, items: { type: 'string', maxLength: 300 }, description: text(CARD_TOOL_TEXT.conflicts) },
      } },
      call: async args => {
        if (codex && (args as { state?: unknown }).state === undefined) return { text: text(CARD_TOOL_TEXT.stateMissing), isError: true };
        const ref = turn.budget ?? { sessionId: session.id, budgetId: budgetOf(session)?.id ?? '' };
        const saved = this.budgets.setCard(ref, args as unknown as Parameters<RequestBudgets['setCard']>[1], language, { sessionId: session.id, turnId: turn.id });
        if (!saved.ok) return { text: saved.error, isError: true };
        const budget = this.budgets.current(ref);
        if (!budget) return { text: missingCard(language), isError: true };
        const { used, limits } = budget;
        const lim = (value: number) => limitText(budget, value, language);
        const usage = engineText(CARD_TOOL_TEXT.usage, language)({ minutes: Math.floor(used.activeMs / 60000), limitMinutes: budget.unlimited ? lim(limits.timeMinutes) : engineText(CARD_TOOL_TEXT.minutes, language)(limits.timeMinutes), delegations: used.delegations, limitDelegations: lim(limits.delegations),
          commands: used.commands, limitCommands: lim(limits.commands), reviews: used.reviews, limitReviews: lim(limits.reviews), checks: used.checks, limitChecks: lim(limits.checks) });
        return { text: engineText(CARD_TOOL_TEXT.saved, language)(usage) };
      },
    };
  }

  // ---- Request handling, startup and shutdown ----

  handlers(snapshot: (sessionId: string) => Snapshot): AppRequestHandlers<'budget-decide'> {
    return {
      'budget-decide': request => {
        const result = this.budgets.decide(request.sessionId, request.budgetId, request.choice, request.size);
        if (!result.ok) throw new WireError(result.code === 'not-found' ? wire('budget.error.notFound') : wire('budget.error.notHalted'));
        return snapshot(request.sessionId);
      },
    };
  }

  /**
   * Startup recovery preserves usage and state but discards open time intervals. Close open budgets only when no pending or held items,
   * unknown delegation outcomes or scheduled recoveries reference them. This keeps new messages off old usage. Leave halted budgets intact.
   */
  bootRestore(sessions: Iterable<Session>): void {
    const all = [...sessions];
    for (const session of all) {
      this.budgets.bootRestore(session);
      const budget = budgetOf(session);
      if (budget?.state === 'open' && !this.referenced(all, session, budget.id)) this.budgets.maybeClose(session);
    }
  }

  /** Check for remaining work at startup, including scheduled recovery, queued items (even unreferenced owner items) and unknown delegation outcomes. */
  private referenced(sessions: Session[], owner: Session, budgetId: string): boolean {
    return sessions.some(session => {
      const mine = session.id === owner.id;
      return (recoveryOf(session) !== undefined && (mine || session.turns.at(-1)?.budget?.budgetId === budgetId))
        || (queueOf(session) ?? []).some(item => (item.state === 'pending' || item.state === 'held') && (item.budget ? item.budget.budgetId === budgetId : mine))
        || (delegationsOf(session) ?? []).some(item => item.status === 'unknown' && item.budgetId === budgetId);
    });
  }

  forgetSession(sessionId: string): void {
    this.segments.forget(sessionId);
    // Move borrowed work first, while the removed chat's clocks still say which runs wait for the user.
    for (const session of this.host.sessions()) if (session.id !== sessionId) this.leaveLender(session, sessionId);
    this.budgets.forgetSession(sessionId);
  }

  /** A chat back from the trash missed what happened to the budgets it borrowed while it was there. */
  restored(session: Session): Session {
    // An end that happened meanwhile is noted now, before the lender's next request replaces that budget. Once replaced,
    // how it ended is gone too: the request of a result still held here is over, so what comes later for it is held as well.
    if (delegationsOf(session)?.some(item => item.budgetId)) this.change(session, { kind: 'restore', lender: id => this.host.session(id) });
    const lenders = new Set((queueOf(session) ?? []).flatMap(item => item.budget && item.budget.sessionId !== session.id ? [item.budget.sessionId] : []));
    if (!lenders.size) return session;
    for (const lenderId of lenders) if (!this.host.session(lenderId)) this.leaveLender(session, lenderId);
    // A lender still here may have raised, ended or replaced its budget.
    if (this.change(session, { kind: 'stale', reason: LENDER_GONE_I18N, halted: ref => this.budgets.isHalted(ref) })) this.host.changed();
    return session;
  }

  /**
   * The chat that lent budgets is removed. Borrowed work still under way moves to this chat's budget, so it is counted,
   * halted and ended there. Held items stay as they are, and those a limit halt held stop offering the removed budget.
   */
  private leaveLender(session: Session, lenderId: string): void {
    // Only a filter that skips building the input: nothing queued or running here can refer to the removed chat. wb_act decides.
    if (!queueOf(session)?.some(item => item.budget?.sessionId === lenderId) && !delegationsOf(session)?.some(item => item.status === 'running')
      && (unreadFacts(session) || !session.turns.some(turn => turn.budget?.sessionId === lenderId))) return;
    const command: BudgetCommand = { kind: 'leave', owner: lenderId, reason: LENDER_GONE_I18N };
    const input = budgetInput(session, command);
    let changes = budgetNative().wbAct(input);
    if (!changes.changed) return;
    if (changes.moving) {
      const ref = command.ref = this.budgets.attach(session, 'release');
      input.reference = JSON.stringify(ref);
      changes = budgetNative().wbAct(input);
      const resume = (from: string, runKey: string) => {
        const waiting = this.budgets.runState(from, runKey);
        if (waiting === undefined) return;
        this.budgets.runStarted(ref, runKey);
        this.budgets.runWaiting(ref, runKey, waiting);
      };
      // Restart clocks using the references captured before the native move.
      this.host.commit(session, input, active => {
        for (const { id, budgetId } of active) resume(budgetId, `del:${id}`);
      }, true);
      for (const index of changes.running) {
        const turn = session.turns[index]!;
        resume(turn.budget!.budgetId, `turn:${turn.id}`);
      }
    }
    const decided = changes;
    this.host.commit(session, input, () => publishBudget(session, decided, command.ref));
    this.host.changed();
  }

  dispose(): void {
    this.segments.dispose();
    this.budgets.dispose();
  }
}
