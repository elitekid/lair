// State machine for the entire request budget.
// Accept narrow dependencies only. Wiring supplies operations such as stopping and holding through deps.
import { randomUUID } from 'node:crypto';
import { DEFAULT_BUDGET } from '../shared/request-budget';
import type { BudgetCounter, BudgetLimits, BudgetOrigin, BudgetRef, BudgetSize, BudgetUnit, RequestBudget, WorkCard } from '../shared/request-budget';
import { engineText, type EngineTextEntry, type InstructionLanguage } from '../shared/engine-text';
import type { WireText } from '../shared/i18n/wire';
import { WORK_CARD_STATES, WORK_CARD_VERIFY_STATUSES } from '../shared/schedule-lists';
import { budgetOf } from './live-copies';
import * as records from './budget-record';
import type { BudgetSession, ChargeWhat } from './budget-record';
export type { BudgetSession, ChargeWhat } from './budget-record';

export interface RequestBudgetDeps {
  /** Current time in milliseconds. */
  now(): number;
  /** One configured unit (default budget). Sets initial limits and the arithmetic unit for sizing and extensions. */
  unit(): BudgetUnit;
  findSession(id: string): BudgetSession | undefined;
  /** Save the conversation. */
  save(session: BudgetSession): void;
  /** Notify the UI of snapshot changes. */
  changed(): void;
  /** Stop the main turn. Wiring handles stopReason 'budget'. */
  stopMain(sessionId: string): void;
  stopDelegation(sessionId: string, delegationId: string): void;
  /** IDs of active delegations attached to this budget. */
  runningDelegationIds(ref: BudgetRef): string[];
  /** Stop turns using this budget in other conversations. */
  stopAttachedTurns(ref: BudgetRef): void;
  /** Mark all queued items held. */
  holdQueued(session: BudgetSession, budgetId: string): void;
  /** Release held items for this budget. Return true if any were released. */
  releaseHeld(session: BudgetSession, budgetId: string): boolean;
  /** In non-owner conversations, retarget held and pending items from the old budget to the new one. Release held items to pending and wake them. */
  carryHeld(owner: BudgetSession, oldId: string, openedAt: string, newRef: BudgetRef): void;
  /** Queue a continuation with the extended counter (reason) and usage/limit. Wake if requested. A null reason only wakes without adding text. */
  queueContinue(session: BudgetSession, budgetId: string, reason: BudgetCounter | null, wake: boolean): void;
  /** Delete held items for this budget and hold its results still waiting to run. */
  dropHeld(session: BudgetSession, budgetId: string): void;
  /** Cancel scheduled recovery (session.recovery). */
  cancelRecovery(session: BudgetSession): void;
  /** No remaining service work means no active turn, preparation, pending queue item, scheduled recovery or pending fresh start. */
  isQuiet(session: BudgetSession): boolean;
  /** Flag the reached budget limit for attention. */
  announce(session: BudgetSession): void;
}

export type ChargeResult = { ok: true } | { ok: false; reason: BudgetCounter };
export type DecideResult = { ok: true } | { ok: false; code: 'not-found' | 'not-halted' };
export type SetCardResult = { ok: true } | { ok: false; error: string };

/** Per-budget runs and time tracking exist only in memory. */
interface BudgetClock {
  sessionId: string;
  runs: Map<string, { waiting: boolean }>;
  /** Start of active consumption, absent when idle. */
  since?: number;
  timer?: ReturnType<typeof setTimeout>;
}

const CARD_TEXT_MAX = 300;

// Short model messages follow delegation-texts.ts. engineText selects the instruction language and defaults to ko.
// User-facing refusals for direct delegations and retries use wire keys from refusalWire below.
const COUNTER_NAME: Record<BudgetCounter, EngineTextEntry<string>> = {
  time: { ko: /* i18n-keep: Counter label in a model-only refusal */ '시간', en: 'time' },
  delegations: { ko: /* i18n-keep: Counter label in a model-only refusal */ '위임', en: 'delegations' },
  commands: { ko: /* i18n-keep: Counter label in a model-only refusal */ '빌드·명령', en: 'commands' },
  reviews: { ko: /* i18n-keep: Counter label in a model-only refusal */ '감사', en: 'reviews' },
  checks: { ko: /* i18n-keep: Counter label in a model-only refusal */ '실제 확인', en: 'checks' },
};
const BUDGET_TEXT = {
  refusal: {
    ko: (counter: string, amount: string) => /* i18n-keep: Budget refusal for the model only */ `예산 한도(${counter} ${amount})에 닿아 사용자가 늘리거나 끝내기를 고를 때까지 멈춘다. 새 위임·명령을 시도하지 않고 지금까지 결과와 확인하지 못한 것만 짧게 보고한다.`,
    en: (counter: string, amount: string) => `The request budget limit (${counter} ${amount}) was reached, so work is paused until the user extends it or ends it. Do not try new delegations or commands; briefly report the results so far and what you could not verify.`,
  } as EngineTextEntry<(counter: string, amount: string) => string>,
  continueText: {
    ko: (counter: string, amount: string) => /* i18n-keep: Continuation message for the model only */ `사용자가 예산 한도(${counter} ${amount})를 늘렸다. 앞서 끊긴 도구 호출은 사용자 중단이 아니라 이 예산 한도에 닿아 앱이 멈춘 것이다. 멈춘 지점에서 이어 간다.`,
    en: (counter: string, amount: string) => `The user raised the request budget limit (${counter} ${amount}). The tool call that was cut off earlier was stopped by the app at this budget limit, not by the user. Continue from where you stopped.`,
  } as EngineTextEntry<(counter: string, amount: string) => string>,
  card: {
    ko: {
      missing: /* i18n-keep: work_card tool error for the model only */ '지금 예산을 찾을 수 없어 작업 카드를 저장하지 못했다.',
      deliverable: /* i18n-keep: work_card tool error for the model only */ 'deliverable 은 1~300자여야 한다.',
      done: /* i18n-keep: work_card tool error for the model only */ 'done 은 각 300자 이하 1~5줄이어야 한다.',
      targets: /* i18n-keep: work_card tool error for the model only */ 'targets 의 수는 0 이상 정수여야 하고 note 는 300자 이하여야 한다.',
      verify: /* i18n-keep: work_card tool error for the model only */ 'verify 는 label 1~300자와 status(planned·done·skipped)를 가진 0~5개 항목이어야 한다.',
      conflicts: /* i18n-keep: work_card tool error for the model only */ 'conflicts 는 각 300자 이하 0~5줄이어야 한다.',
      state: /* i18n-keep: work_card tool error for the model only */ 'state 는 working·done·waiting-user·blocked 중 하나여야 한다.',
    },
    en: {
      missing: 'The current budget was not found, so the work card was not saved.',
      deliverable: 'deliverable must be 1–300 characters.',
      done: 'done must be 1–5 lines of at most 300 characters each.',
      targets: 'targets counts must be non-negative integers and note at most 300 characters.',
      verify: 'verify must be 0–5 items with a label of 1–300 characters and a status (planned, done or skipped).',
      conflicts: 'conflicts must be 0–5 lines of at most 300 characters each.',
      state: 'state must be one of working, done, waiting-user or blocked.',
    },
  } as EngineTextEntry<Record<'missing' | 'deliverable' | 'done' | 'targets' | 'verify' | 'conflicts' | 'state', string>>,
};

const NO_LIMIT_TEXT: EngineTextEntry<string> = { ko: /* i18n-keep: Limit placeholder in model-only usage text */ '제한 없음', en: 'no limit' };

/** Model-facing limit. Use 'no limit' in place of a number for unlimited budgets. */
export function limitText(budget: RequestBudget, limit: number, language: InstructionLanguage = 'ko'): string {
  return budget.unlimited ? engineText(NO_LIMIT_TEXT, language) : String(limit);
}

/** Usage/limit text with time in minutes. */
function amountText(counter: BudgetCounter, budget: RequestBudget, language: InstructionLanguage): string {
  if (counter === 'time') return `${Math.floor(budget.used.activeMs / 60000)}/${limitText(budget, budget.limits.timeMinutes, language)}`;
  return `${budget.used[counter]}/${limitText(budget, budget.limits[counter], language)}`;
}

/** User-facing direct delegation and retry refusals use budget.refusal.<counter> with {used, limit} and time in minutes. */
export function refusalWire(reason: BudgetCounter, budget: RequestBudget): WireText {
  const used = reason === 'time' ? Math.floor(budget.used.activeMs / 60000) : budget.used[reason];
  const limit = reason === 'time' ? budget.limits.timeMinutes : budget.limits[reason];
  return { key: `budget.refusal.${reason}`, args: { used, limit } };
}

/** Refusal naming the limit reached and actions to avoid. */
export function refusal(reason: BudgetCounter, budget: RequestBudget, language: InstructionLanguage = 'ko'): string {
  return engineText(BUDGET_TEXT.refusal, language)(engineText(COUNTER_NAME[reason], language), amountText(reason, budget, language));
}

/** Continuation naming the extended counter, updated usage/limit and budget interruption of the tool call. */
export function continueText(reason: BudgetCounter, budget: RequestBudget, language: InstructionLanguage = 'ko'): string {
  return engineText(BUDGET_TEXT.continueText, language)(engineText(COUNTER_NAME[reason], language), amountText(reason, budget, language));
}

export function missingCard(language: InstructionLanguage): string {
  return engineText(BUDGET_TEXT.card, language).missing;
}

function validText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length >= 1 && value.trim().length <= CARD_TEXT_MAX;
}

function validLines(value: unknown, min: number, max: number): value is string[] {
  return Array.isArray(value) && value.length >= min && value.length <= max && value.every(validText);
}

const VERIFY_STATUS: ReadonlySet<string> = new Set<string>(WORK_CARD_VERIFY_STATUSES);
const CARD_STATE: ReadonlySet<string> = new Set<string>(WORK_CARD_STATES);

/** Convert settings to one unit. Missing settings default to unlimited with DEFAULT_BUDGET numeric values. */
export function budgetUnitOf(setting: BudgetLimits | undefined): BudgetUnit {
  if (!setting) return { ...DEFAULT_BUDGET, defaultUnlimited: true };
  return { timeMinutes: setting.timeMinutes, delegations: setting.delegations, commands: setting.commands, reviews: setting.reviews, checks: setting.checks };
}

export class RequestBudgets {
  private readonly clocks = new Map<string, BudgetClock>();
  /** Tool activity IDs already counted per turn. Release via forgetTurn when the turn ends. */
  private readonly toolSeen = new Map<string, Set<string>>();

  constructor(private readonly deps: RequestBudgetDeps) {}

  /** Current budget for ref, or undefined if absent or replaced by a different ID. */
  current(ref: BudgetRef): RequestBudget | undefined {
    return records.current(this.deps.findSession(ref.sessionId), ref);
  }

  /** Shared halt check for all start paths. */
  isHalted(ref: BudgetRef): boolean {
    return this.current(ref)?.state === 'halted';
  }

  /** Return open or halted budgets unchanged (isHalted blocks starts). Open a new budget if absent or closed. */
  attach(session: BudgetSession, origin: BudgetOrigin, size?: BudgetSize): BudgetRef {
    const budget = budgetOf(session);
    if (budget && budget.state !== 'closed') return { sessionId: session.id, budgetId: budget.id };
    return this.open(session, origin, size);
  }

  /**
   * For new user messages, replace halted budgets and reuse open ones (startHumanRequest clears the previous card at acceptance). User-created schedules with origin 'schedule' follow the same replacement rule.
   * Only new user messages set follows and carry held items from other conversations via carryHeld. Scheduled runs are separate from user continuations.
   */
  replaceForUserMessage(session: BudgetSession, size?: BudgetSize, origin: BudgetOrigin = 'user'): BudgetRef {
    const budget = budgetOf(session);
    if (budget?.state !== 'halted') return this.attach(session, origin, size);
    const { id, openedAt } = budget;
    this.close(session, { sessionId: session.id, budgetId: id }, 'user-message');
    const ref = this.open(session, origin, size, origin === 'schedule' ? undefined : id);
    if (origin !== 'schedule') this.deps.carryHeld(session, id, openedAt, ref);
    return ref;
  }

  private open(session: BudgetSession, origin: BudgetOrigin, size?: BudgetSize, follows?: string): BudgetRef {
    const stale = budgetOf(session)?.id;
    if (stale) this.dropClock(stale);
    const ref = { sessionId: session.id, budgetId: randomUUID() };
    records.open(session, ref, origin, new Date(this.deps.now()).toISOString(), this.deps.unit(), size, follows);
    // The caller saves at turn acceptance or delegation launch.
    this.deps.changed();
    return ref;
  }

  /** Reopen the same quietly closed budget referenced by a schedule. Return false for user-ended or replaced budgets. The caller saves. */
  reopen(ref: BudgetRef): boolean {
    const owner = this.deps.findSession(ref.sessionId);
    if (!owner || !records.reopen(owner, ref)) return false;
    this.deps.changed();
    return true;
  }

  private close(owner: BudgetSession, ref: BudgetRef, how: 'quiet' | 'user-end' | 'user-message'): void {
    this.settle(owner, ref);
    records.close(owner, ref, how, new Date(this.deps.now()).toISOString());
    this.dropClock(ref.budgetId);
  }

  /** Successful charges use the caller's save. Only a new halt saves here. */
  charge(ref: BudgetRef, what: ChargeWhat): ChargeResult {
    const owner = this.deps.findSession(ref.sessionId);
    const reason = owner && records.charge(owner, ref, what);
    if (!reason) return { ok: true };
    this.halt(ref, reason);
    return { ok: false, reason };
  }

  noteFailure(ref: BudgetRef): void {
    const owner = this.deps.findSession(ref.sessionId);
    if (owner) records.note(owner, ref, 'failures');
  }

  /** Count each tool activity ID once per turn with a Set lookup and increment. */
  noteTool(ref: BudgetRef, turnId: string, activityId: string): void {
    let seen = this.toolSeen.get(turnId);
    if (!seen) this.toolSeen.set(turnId, seen = new Set());
    if (seen.has(activityId)) return;
    seen.add(activityId);
    const owner = this.deps.findSession(ref.sessionId);
    if (owner) records.note(owner, ref, 'tools');
  }

  /** Release counted activity IDs at turn end. */
  forgetTurn(turnId: string): void {
    this.toolSeen.delete(turnId);
  }

  // Count time only with attached runs unless all are waiting solely for user replies.

  runStarted(ref: BudgetRef, runKey: string): void {
    if (!this.current(ref)) return;
    this.clockOf(ref).runs.set(runKey, { waiting: false });
    this.refresh(ref);
  }

  runWaiting(ref: BudgetRef, runKey: string, waiting: boolean): void {
    const run = this.clocks.get(ref.budgetId)?.runs.get(runKey);
    if (!run || run.waiting === waiting) return;
    run.waiting = waiting;
    this.refresh(ref);
  }

  /** Whether an attached run is only waiting for the user, or undefined if no such run is being timed. */
  runState(budgetId: string, runKey: string): boolean | undefined {
    return this.clocks.get(budgetId)?.runs.get(runKey)?.waiting;
  }

  runEnded(ref: BudgetRef, runKey: string): void {
    const clock = this.clocks.get(ref.budgetId);
    if (!clock || !clock.runs.delete(runKey)) return;
    this.refresh(ref);
  }

  private clockOf(ref: BudgetRef): BudgetClock {
    let clock = this.clocks.get(ref.budgetId);
    if (!clock) this.clocks.set(ref.budgetId, clock = { sessionId: ref.sessionId, runs: new Map() });
    return clock;
  }

  /** Recalculate only at consumption transitions. Accumulate ending intervals and schedule the remaining time for new ones. */
  private refresh(ref: BudgetRef): void {
    const owner = this.deps.findSession(ref.sessionId);
    const clock = this.clocks.get(ref.budgetId);
    const state = records.current(owner, ref)?.state;
    if (!owner || !state || !clock) return;
    const consuming = state === 'open' && [...clock.runs.values()].some(run => !run.waiting);
    if (consuming === (clock.since !== undefined)) return;
    // The existing turn or delegation save includes this transition.
    if (consuming) this.begin(owner, ref, clock);
    else this.settle(owner, ref);
  }

  private begin(owner: BudgetSession, ref: BudgetRef, clock: BudgetClock): void {
    clock.since = this.deps.now();
    records.begin(owner, ref, clock.since);
    this.arm(ref, clock);
  }

  private arm(ref: BudgetRef, clock: BudgetClock): void {
    const budget = this.current(ref);
    if (!budget || budget.unlimited) return;
    const left = budget.limits.timeMinutes * 60000 - budget.used.activeMs;
    if (left <= 0) {
      this.fire(ref);
      return;
    }
    clock.timer = setTimeout(() => this.fire(ref), left);
    clock.timer.unref?.();
  }

  private fire(ref: BudgetRef): void {
    const owner = this.deps.findSession(ref.sessionId);
    const clock = this.clocks.get(ref.budgetId);
    if (clock) clock.timer = undefined;
    // Ignore late firings after switching to unlimited.
    const { state, unlimited } = records.current(owner, ref) ?? {};
    if (!owner || state !== 'open' || unlimited) return;
    this.settle(owner, ref);
    // Reschedule the remaining time if the timer fired slightly early.
    const budget = this.current(ref);
    if (clock && budget && budget.used.activeMs < budget.limits.timeMinutes * 60000 && clock.runs.size > 0) {
      this.begin(owner, ref, clock);
      return;
    }
    this.halt(ref, 'time');
  }

  private settle(owner: BudgetSession, ref: BudgetRef): void {
    const clock = this.clocks.get(ref.budgetId);
    if (!clock || clock.sessionId !== ref.sessionId) return;
    if (clock.timer) clearTimeout(clock.timer);
    clock.timer = undefined;
    if (clock.since === undefined) return;
    const added = Math.max(0, this.deps.now() - clock.since);
    clock.since = undefined;
    records.settle(owner, ref, added);
  }

  private dropClock(budgetId: string): void {
    const clock = this.clocks.get(budgetId);
    if (clock?.timer) clearTimeout(clock.timer);
    this.clocks.delete(budgetId);
  }

  /** Halt only open budgets and ignore duplicate entries for the same budget. Never run a model to summarize. */
  halt(ref: BudgetRef, reason: BudgetCounter): void {
    const session = this.deps.findSession(ref.sessionId);
    if (!session || records.current(session, ref)?.state !== 'open') return;
    this.settle(session, ref);
    const stopped = this.deps.runningDelegationIds(ref);
    if (!records.halt(session, ref, reason, new Date(this.deps.now()).toISOString(), stopped)) return;
    this.deps.cancelRecovery(session);
    this.deps.stopMain(ref.sessionId);
    for (const delegationId of stopped) this.deps.stopDelegation(ref.sessionId, delegationId);
    this.deps.stopAttachedTurns(ref);
    this.deps.holdQueued(session, ref.budgetId);
    this.deps.save(session);
    this.deps.changed();
    this.deps.announce(session);
  }

  /** Close only open budgets when the conversation goes idle. Return true if closed. Never automatically close halted budgets. */
  maybeClose(session: BudgetSession): boolean {
    const budget = budgetOf(session);
    if (!budget || budget.state !== 'open') return false;
    if ((this.clocks.get(budget.id)?.runs.size ?? 0) > 0 || !this.deps.isQuiet(session)) return false;
    // closeAndKeep in budget-wiring.ts saves only the header to avoid rewriting the conversation for every short request.
    this.close(session, { sessionId: session.id, budgetId: budget.id }, 'quiet');
    this.deps.changed();
    return true;
  }

  /** Stage the elapsed interval on the admission copy too. Only a successful save may replace the live timer. */
  prepareRaise(owner: BudgetSession, ref: BudgetRef, size: BudgetSize): (() => void) | undefined {
    const change = records.raise(owner, ref, size, this.deps.unit());
    if (!change) return;
    const clock = this.clocks.get(ref.budgetId);
    let since: number | undefined;
    if (change === 'time' && clock?.since !== undefined) {
      records.settle(owner, ref, Math.max(0, this.deps.now() - clock.since));
      since = this.deps.now();
      records.begin(owner, ref, since);
    }
    return () => {
      // Unlimited budgets still accrue time, but no longer need a deadline.
      if (clock && (change === 'unlimited' || since !== undefined)) {
        if (clock.timer) clearTimeout(clock.timer);
        clock.timer = undefined;
        if (since !== undefined) {
          clock.since = since;
          this.arm(ref, clock);
        }
      }
      this.deps.changed();
    };
  }

  /** Follow-ups and external owners update live state immediately. The caller saves. */
  raise(ref: BudgetRef, size: BudgetSize): boolean {
    const owner = this.deps.findSession(ref.sessionId);
    const publish = owner && this.prepareRaise(owner, ref, size);
    if (!publish) return false;
    publish();
    return true;
  }

  /** On user extension, add size × unit to every limit (default size 1), preserving usage. */
  decide(sessionId: string, budgetId: string, choice: 'extend' | 'end', size?: BudgetSize): DecideResult {
    const session = this.deps.findSession(sessionId);
    const ref = { sessionId, budgetId };
    const state = records.current(session, ref)?.state;
    if (!session || !state) return { ok: false, code: 'not-found' };
    if (state !== 'halted') return { ok: false, code: 'not-halted' };
    if (choice === 'extend') {
      const reason = records.extend(session, ref, size ?? 1, this.deps.unit());
      this.deps.save(session);
      this.deps.changed();
      // Resume time accounting if halted runs are still listed.
      this.refresh(ref);
      // Queue continuation without waking, then release held results and wake. Wake once if nothing was held.
      if (reason) this.deps.queueContinue(session, budgetId, reason, false);
      if (!this.deps.releaseHeld(session, budgetId)) this.deps.queueContinue(session, budgetId, null, true);
      return { ok: true };
    }
    this.close(session, ref, 'user-end');
    this.deps.dropHeld(session, budgetId);
    this.deps.save(session);
    this.deps.changed();
    return { ok: true };
  }

  /** Validate and save a work card. Return error for invalid input without throwing. */
  setCard(ref: BudgetRef, card: Omit<WorkCard, 'updatedAt' | 'by'>, language: InstructionLanguage = 'ko', by?: WorkCard['by']): SetCardResult {
    const text = engineText(BUDGET_TEXT.card, language);
    const session = this.deps.findSession(ref.sessionId);
    const state = records.current(session, ref)?.state;
    if (!session || !state || state === 'closed') return { ok: false, error: text.missing };
    const input = card as Record<string, unknown>;
    if (!validText(input.deliverable)) return { ok: false, error: text.deliverable };
    if (!validLines(input.done, 1, 5)) return { ok: false, error: text.done };
    const next: WorkCard = { deliverable: input.deliverable.trim(), done: input.done.map(line => line.trim()), updatedAt: new Date(this.deps.now()).toISOString() };
    if (input.targets !== undefined) {
      const targets = input.targets as Record<string, unknown> | null;
      const counts = [targets?.confirmed, targets?.candidate, targets?.unknown];
      const noteOk = targets?.note === undefined || (typeof targets.note === 'string' && targets.note.length <= CARD_TEXT_MAX);
      if (!targets || !counts.every(count => Number.isInteger(count) && (count as number) >= 0) || !noteOk) return { ok: false, error: text.targets };
      next.targets = { confirmed: counts[0] as number, candidate: counts[1] as number, unknown: counts[2] as number, ...(typeof targets.note === 'string' && targets.note ? { note: targets.note } : {}) };
    }
    if (input.verify !== undefined) {
      const verify = input.verify;
      if (!Array.isArray(verify) || verify.length > 5 || !verify.every(item => item && validText(item.label) && VERIFY_STATUS.has(item.status))) return { ok: false, error: text.verify };
      next.verify = verify.map(item => ({ label: item.label.trim(), status: item.status }));
    }
    if (input.conflicts !== undefined) {
      if (!validLines(input.conflicts, 0, 5)) return { ok: false, error: text.conflicts };
      next.conflicts = input.conflicts.map(line => line.trim());
    }
    if (input.state !== undefined) {
      if (typeof input.state !== 'string' || !CARD_STATE.has(input.state)) return { ok: false, error: text.state };
      next.state = input.state as NonNullable<WorkCard['state']>;
    }
    if (by) next.by = { sessionId: by.sessionId, turnId: by.turnId };
    if (!records.card(session, ref, next)) return { ok: false, error: text.missing };
    this.deps.save(session);
    this.deps.changed();
    return { ok: true };
  }

  /** Fill an empty card slot from the first delegation. Keep done empty when the delegation names no conditions. work_card replaces it. */
  addDelegationCard(ref: BudgetRef, deliverable: string, done: string[], by: NonNullable<WorkCard['by']>): void {
    const session = this.deps.findSession(ref.sessionId);
    if (!session || !deliverable) return;
    const card = { deliverable, done, by, updatedAt: new Date(this.deps.now()).toISOString() };
    if (!records.card(session, ref, card, true)) return;
    this.deps.save(session);
    this.deps.changed();
  }

  /** Local requests use the admission copy. External owners are updated only after acceptance. */
  startHumanRequest(ref: BudgetRef, clearCard: boolean, owner = this.deps.findSession(ref.sessionId)): void {
    if (owner) records.startHumanRequest(owner, ref, clearCard);
  }

  /** The caller saves the owner's header. */
  recordAutoContinue(ref: BudgetRef, record: RequestBudget['autoContinue']): boolean {
    const owner = this.deps.findSession(ref.sessionId);
    return !!owner && records.recordAutoContinue(owner, ref, record);
  }

  /** Prefer the last turn's budget, falling back to this chat's own. Save the owner only on change. */
  stopAutoContinue(sessionId: string, ref?: BudgetRef): void {
    const pointed = ref && this.current(ref) ? ref : undefined;
    const owner = this.deps.findSession(pointed?.sessionId ?? sessionId);
    const budgetId = pointed?.budgetId ?? budgetOf(owner)?.id;
    if (!owner || !budgetId || !records.stopAutoContinue(owner, { sessionId: owner.id, budgetId }, sessionId)) return;
    this.deps.save(owner);
    this.deps.changed();
  }

  /** On startup discard open intervals, favoring undercounting. */
  bootRestore(session: BudgetSession): void {
    const budgetId = budgetOf(session)?.id;
    if (!budgetId) return;
    this.dropClock(budgetId);
    records.settle(session, { sessionId: session.id, budgetId });
  }

  /** Release time state and timers when deleting a conversation. */
  forgetSession(sessionId: string): void {
    for (const [budgetId, clock] of this.clocks) if (clock.sessionId === sessionId) this.dropClock(budgetId);
  }

  /** Clear all timers on app shutdown. */
  dispose(): void {
    for (const clock of this.clocks.values()) if (clock.timer) clearTimeout(clock.timer);
    this.clocks.clear();
    this.toolSeen.clear();
  }
}
