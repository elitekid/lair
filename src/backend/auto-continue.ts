// Decide, construct and prompt automatic continuation when a main Codex chat finishes normally with work left on its card.
// Use only required dependencies. Filter by engine, status and card before checking queues, avoiding disk access, model calls and full history scans.
import { randomUUID } from 'node:crypto';
import type { EngineId, Session, Turn } from '../shared/contracts';
import { engineText, type EngineTextEntry } from '../shared/engine-text';
import { AUTO_CONTINUE_MAX, type BudgetRef, type RequestBudget, type WorkCard } from '../shared/request-budget';
import { hasOpenWait } from './browser-wait';
import { delegationUndelivered, steerLive } from './delivery-queue';
import { originApprovalOf } from './recovery-turn';
import type { TurnStartSpec } from './turn-start-types';

/** Service dependencies for continuation checks. */
export interface AutoContinueDeps {
  /** The app is shutting down or undergoing maintenance. */
  unavailable(): boolean;
  /** Current chat engine. A change from the request engine prevents continuation. */
  currentEngine(session: Session): EngineId | undefined;
  /** Associated budget, or undefined if replaced. */
  budget(ref: BudgetRef): RequestBudget | undefined;
  /** Set continuation state or clear it with undefined. The caller saves the budget owner's chat header, which may belong to another chat. */
  record(ref: BudgetRef, record: RequestBudget['autoContinue'] | undefined): void;
  /** Are delegation command approvals pending or queued here, including existing cards for retries of failed commands? */
  delegationApprovalPending(sessionId: string): boolean;
  /** Does this chat have running child chats? */
  childRunning(sessionId: string): boolean;
  /** Is this chat applying changes to the main workspace? */
  mainApplying(sessionId: string): boolean;
  /** startTurn throws on failure, including when the folder, an engine update or the child slots are busy, instead of queueing. */
  start(session: Session, spec: TurnStartSpec): Promise<unknown>;
  log(text: string): void;
}

/** Continuation plan. of identifies the first human request in the chain and round starts at 1. */
export interface AutoContinuePlan { ref: BudgetRef; of: string; round: number; card: WorkCard; prev: RequestBudget['autoContinue'] | undefined }

/** Return a plan only if every check passes. Never await between evaluation and submission. */
export function autoContinuePlan(deps: AutoContinueDeps, session: Session, turn: Turn): AutoContinuePlan | undefined {
  // Check engine and status first because they are cheap.
  const exec = turn.execution;
  if (turn.status !== 'completed' || exec?.engine !== 'codex' || !turn.budget) return undefined;
  if (turn.copiedFrom || turn.imported || session.temporary || deps.unavailable()) return undefined;
  // Require an open budget and a working card authored by this chat. Check authorship through by alone.
  // Instructions from another chat use the sender's budget. Record state there and have the caller save the owner's chat.
  const budget = deps.budget(turn.budget);
  const card = budget?.card;
  if (!budget || budget.state !== 'open' || !card || card.state !== 'working' || card.by?.sessionId !== session.id) return undefined;
  // A completed continuation must have updated the card during that request to demonstrate progress.
  if (turn.autoContinue && turn.autoContinue.round > 0 && card.by.turnId !== turn.id) return undefined;
  // Wait for a new human message to clear another chat's chain. Overwriting the shared budget's single record would defeat the cap.
  const record = budget.autoContinue;
  if (record && record.sessionId !== session.id) return undefined;
  if (record && (record.stopped || record.count >= AUTO_CONTINUE_MAX || record.lastFrom === turn.id)) return undefined;
  // The completed request must still be last. Check only exec.engine for per-request runs. Otherwise the current chat engine must also match.
  if (session.turns.at(-1)?.id !== turn.id) return undefined;
  if (!exec.requestScoped && (deps.currentEngine(session) !== 'codex')) return undefined;
  if (waitingReason(deps, session, turn)) return undefined;
  return { ref: { ...turn.budget }, of: record?.userTurnId || turn.autoContinue?.of || turn.id, round: (record?.count ?? 0) + 1, card, prev: record ? structuredClone(record) : undefined };
}

/**
 * Recheck synchronously just before submission for changes during asynchronous startTurn preparation.
 * Require the same last completed request and continuation marker, open budget, working card, no stop flag and no reason to wait.
 */
export function autoContinueStillHolds(deps: AutoContinueDeps, session: Session, from: string, ref: BudgetRef): boolean {
  const turn = session.turns.at(-1);
  if (!turn || turn.id !== from || deps.unavailable()) return false;
  const budget = deps.budget(ref);
  const card = budget?.card;
  if (!budget || budget.state !== 'open' || card?.state !== 'working' || card.by?.sessionId !== session.id) return false;
  if (budget.autoContinue?.sessionId !== session.id || budget.autoContinue.stopped || budget.autoContinue.lastFrom !== from) return false;
  return !waitingReason(deps, session, turn);
}

/** Collect unconfirmed delegation and child IDs in active request follow-ups in one scan, matching inFlightDelivery in delivery-queue.ts. */
function inFlightIds(session: Session): Set<string> {
  const ids = new Set<string>();
  for (const turn of session.turns) {
    if (!steerLive(turn)) continue;
    for (const steer of turn.steers ?? []) if (steer.status !== 'delivered') for (const id of steer.delivery ?? []) ids.add(id);
  }
  return ids;
}

/** Check for other user or app work blocking this chat. Manually held queues never resume automatically and do not block. Shared with turn-segment.ts. */
export function waitingReason(deps: AutoContinueDeps, session: Session, turn: Turn): boolean {
  if (turn.approvals?.some(item => item.status === 'pending')) return true;
  if ((turn.asyncQuestions?.length ?? 0) > 0 || turn.restartAsk?.state === 'pending' || hasOpenWait(turn)) return true;
  if (session.recovery || session.queue?.some(item => item.state === 'pending' || item.state === 'waiting')) return true;
  if (deps.delegationApprovalPending(session.id)) return true;
  // Collect in-flight IDs once if items exist, in O(D) for D delegation and child results.
  let flying: Set<string> | undefined;
  const inFlight = (id: string): boolean => (flying ??= inFlightIds(session)).has(id);
  if (session.delegations?.some(item => item.status === 'running' || item.mainApply?.state === 'scheduled' || (delegationUndelivered(item, false) && !inFlight(item.id)))) return true;
  if (session.childResults?.some(item => !item.deliveredTurnId && !item.droppedAt && !inFlight(item.id))) return true;
  return deps.childRunning(session.id) || deps.mainApplying(session.id);
}

/**
 * Evaluate and start continuation. Return true on start so the caller skips queue processing.
 * Save the round and last continued request on the budget owner synchronously with evaluation. On failure, restore prior state and call otherwise for normal queue processing.
 */
export function startAutoContinue(deps: AutoContinueDeps, session: Session, turn: Turn, otherwise: () => void): boolean {
  const plan = autoContinuePlan(deps, session, turn);
  if (!plan) return false;
  deps.record(plan.ref, { sessionId: session.id, userTurnId: plan.of, count: plan.round, lastFrom: turn.id });
  void deps.start(session, autoContinueTurnSpec(turn, plan)).catch(error => {
    deps.log(/* i18n-keep: app log entry */ `자동 이어가기를 시작하지 못했어. ${error instanceof Error ? error.message : String(error)}`);
    // Roll back via deps.record only if our record is unchanged and unstopped. Preserve user stops, other chats' records and closed budgets.
    const now = deps.budget(plan.ref);
    const cur = now?.autoContinue;
    if (now && now.state !== 'closed' && cur && cur.sessionId === session.id && cur.count === plan.round && cur.lastFrom === turn.id && !cur.stopped) deps.record(plan.ref, plan.prev);
    otherwise();
  });
  return true;
}

/** Pure request builder like recoveryTurnSpec. Inherit budget, reply language, source, parent delivery suppression and per-request target. */
export function autoContinueTurnSpec(turn: Turn, plan: Pick<AutoContinuePlan, 'of' | 'round' | 'card'>): TurnStartSpec {
  const exec = turn.execution!;
  const language = turn.answerLanguage?.code === 'ko' ? 'ko' : 'en';
  return { id: randomUUID(), text: autoContinueText(plan.card, plan.round, language), attachments: [], budget: { ...turn.budget! },
    ...(turn.sentFrom ? { sentFrom: structuredClone(turn.sentFrom) } : {}),
    ...originApprovalOf(turn),
    // Reuse the per-request target without changing chat defaults.
    ...(exec.requestScoped ? { execution: { engine: exec.engine, model: exec.model,
      ...(exec.effort ? { effort: exec.effort } : {}), ...(exec.account ? { account: exec.account.id } : {}) } } : {}),
    ...(turn.noParentReport ? { noParentReport: true as const } : {}),
    autoContinue: { of: plan.of, round: plan.round, from: turn.id, ...(turn.answerLanguage ? { answerLanguage: structuredClone(turn.answerLanguage) } : {}) } };
}

// Model-only prompts use ko for Korean replies and en otherwise. Keep them outside the UI catalog.
const AUTO_CONTINUE_TEXT = {
  head: {
    ko: (round: number) => /* i18n-keep: model-only continuation prompt */ `작업 카드에 남은 일이 있어 앱이 자동으로 이어 간다 (${round}/${AUTO_CONTINUE_MAX}).`,
    en: (round: number) => `The app is continuing automatically because the work card still has work left (${round}/${AUTO_CONTINUE_MAX}).`,
  } as EngineTextEntry<(round: number) => string>,
  deliverable: { ko: /* i18n-keep: model-only continuation prompt */ '산출물', en: 'Deliverable' } as EngineTextEntry<string>,
  done: { ko: /* i18n-keep: model-only continuation prompt */ '완료 조건', en: 'Done conditions' } as EngineTextEntry<string>,
  planned: { ko: /* i18n-keep: model-only continuation prompt */ '아직 안 한 확인 계획', en: 'Verification still planned' } as EngineTextEntry<string>,
  tail: {
    ko: /* i18n-keep: model-only continuation prompt */ '남은 일을 이어서 해라. 맡길 수 있는 일은 delegate 로 맡겨라. 다 끝났으면 work_card 상태를 done 으로 바꾸고 최종 답을 내라. 사용자 답이 필요하면 waiting-user, 막혔으면 blocked 로 바꾸고 이유를 적고 끝내라.',
    en: 'Continue the remaining work. Delegate what can be delegated with delegate. If everything is finished, set the work_card state to done and give the final answer. If you need a user answer set it to waiting-user, and if you are blocked set it to blocked, write the reason and finish.',
  } as EngineTextEntry<string>,
};

/** Prompt the engine with the round, deliverable, completion criteria, remaining planned checks and next steps. */
export function autoContinueText(card: WorkCard, round: number, language: 'ko' | 'en'): string {
  const text = (entry: EngineTextEntry<string>) => engineText(entry, language);
  const planned = (card.verify ?? []).filter(item => item.status === 'planned').map(item => `- ${item.label}`);
  return [engineText(AUTO_CONTINUE_TEXT.head, language)(round), `${text(AUTO_CONTINUE_TEXT.deliverable)}: ${card.deliverable}`,
    `${text(AUTO_CONTINUE_TEXT.done)}:\n${card.done.map(line => `- ${line}`).join('\n')}`,
    ...(planned.length ? [`${text(AUTO_CONTINUE_TEXT.planned)}:\n${planned.join('\n')}`] : []), text(AUTO_CONTINUE_TEXT.tail)].join('\n\n');
}
