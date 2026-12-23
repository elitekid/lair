// State machine for the entire request budget.
// Accept narrow dependencies only. Wiring supplies operations such as stopping and holding through deps.
import { randomUUID } from 'node:crypto';
import { BUDGET_COUNT_KEYS, DEFAULT_BUDGET } from '../shared/request-budget';
import type { BudgetCounter, BudgetLimits, BudgetOrigin, BudgetRef, BudgetSize, BudgetUnit, RequestBudget, WorkCard } from '../shared/request-budget';
import { engineText, type EngineTextEntry, type InstructionLanguage } from '../shared/engine-text';
import type { WireText } from '../shared/i18n/wire';
import { WORK_CARD_STATES, WORK_CARD_VERIFY_STATUSES } from '../shared/schedule-lists';

/** Minimal conversation shape requiring only the budget field, compatible with Session in contracts. */
export type BudgetSession = { id: string; budget?: RequestBudget };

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
  carryHeld(owner: BudgetSession, oldBudgetId: string, newRef: BudgetRef): void;
  /** Queue a continuation with the extended counter (reason) and usage/limit. Wake if requested. A null reason only wakes without adding text. */
  queueContinue(session: BudgetSession, budgetId: string, reason: BudgetCounter | null, wake: boolean): void;
  /** Delete held items for this budget. */
  dropHeld(session: BudgetSession, budgetId: string): void;
  /** Cancel scheduled recovery (session.recovery). */
  cancelRecovery(session: BudgetSession): void;
  /** No remaining service work means no active turn, preparation, pending queue item, scheduled recovery or pending fresh start. */
  isQuiet(session: BudgetSession): boolean;
  /** Flag the reached budget limit for attention. */
  announce(session: BudgetSession): void;
}

export type ChargeWhat = { delegations?: number; commands?: number; reviews?: number; checks?: number; retries?: number };
export type ChargeResult = { ok: true } | { ok: false; reason: BudgetCounter };
export type DecideResult = { ok: true } | { ok: false; code: 'not-found' | 'not-halted' };
export type SetCardResult = { ok: true; budget: RequestBudget } | { ok: false; error: string };

/** Per-budget runs and time tracking exist only in memory. */
interface BudgetClock {
  sessionId: string;
  runs: Map<string, { waiting: boolean }>;
  /** Start of active consumption, absent when idle. */
  since?: number;
  timer?: ReturnType<typeof setTimeout>;
}

const CARD_TEXT_MAX = 300;
/** Five capped counters shared by sizing and extensions. */
const LIMIT_KEYS: readonly (keyof BudgetLimits)[] = ['timeMinutes', ...BUDGET_COUNT_KEYS];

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
  cardMissing: {
    ko: /* i18n-keep: Work card requirement for the model only */ '위임 전에 work_card 도구로 산출물과 완료 조건을 먼저 적는다. 예: work_card {deliverable: "조사 결과 표 한 장", done: ["항목마다 근거 파일:줄"]}. 적은 뒤 같은 위임을 다시 부른다.',
    en: 'Before delegating, write the deliverable and the done conditions with the work_card tool. Example: work_card {deliverable: "one results table", done: ["each row cites file:line"]}. Then call the same delegation again.',
  } as EngineTextEntry<string>,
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

/** Require a work card if missing before the first delegation. */
export function cardMissing(language: InstructionLanguage = 'ko'): string {
  return engineText(BUDGET_TEXT.cardMissing, language);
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
  private readonly cardWriters = new Map<string, Set<string>>();

  constructor(private readonly deps: RequestBudgetDeps) {}

  /** Current budget for ref, or undefined if absent or replaced by a different ID. */
  current(ref: BudgetRef): RequestBudget | undefined {
    const budget = this.deps.findSession(ref.sessionId)?.budget;
    return budget && budget.id === ref.budgetId ? budget : undefined;
  }

  /** Shared halt check for all start paths. */
  isHalted(ref: BudgetRef): boolean {
    return this.current(ref)?.state === 'halted';
  }

  /** Return open or halted budgets unchanged (isHalted blocks starts). Open a new budget if absent or closed. */
  attach(session: BudgetSession, origin: BudgetOrigin, size?: BudgetSize): BudgetRef {
    const budget = session.budget;
    if (budget && budget.state !== 'closed') return { sessionId: session.id, budgetId: budget.id };
    return this.open(session, origin, size);
  }

  /**
   * For new user messages, replace halted budgets and reuse open ones (startHumanRequest clears the previous card at acceptance). User-created schedules with origin 'schedule' follow the same replacement rule.
   * Only new user messages set follows and carry held items from other conversations via carryHeld. Scheduled runs are separate from user continuations.
   */
  replaceForUserMessage(session: BudgetSession, size?: BudgetSize, origin: BudgetOrigin = 'user'): BudgetRef {
    const budget = session.budget;
    if (budget?.state === 'halted') {
      this.close(budget, session.id, 'user-message');
      const ref = this.open(session, origin, size);
      if (origin === 'schedule') return ref;
      if (session.budget) session.budget.follows = budget.id;
      // Move and release other conversations' queued items on the old budget because the user continued the request.
      this.deps.carryHeld(session, budget.id, ref);
      return ref;
    }
    return this.attach(session, origin, size);
  }

  /** Default to the configured size if omitted (unlimited without settings, otherwise one unit). Preserve unit values in limits for display even when unlimited. */
  private open(session: BudgetSession, origin: BudgetOrigin, size?: BudgetSize): BudgetRef {
    const stale = session.budget;
    if (stale) this.dropClock(stale.id);
    const unit = this.deps.unit();
    const chosen = size ?? (unit.defaultUnlimited ? 'unlimited' : 1);
    const times = chosen === 'unlimited' ? 1 : chosen;
    const budget: RequestBudget = {
      id: randomUUID(),
      openedAt: new Date(this.deps.now()).toISOString(),
      origin,
      state: 'open',
      limits: { timeMinutes: unit.timeMinutes * times, delegations: unit.delegations * times, commands: unit.commands * times, reviews: unit.reviews * times, checks: unit.checks * times },
      ...(chosen === 'unlimited' ? { unlimited: true as const } : {}),
      used: { activeMs: 0, delegations: 0, commands: 0, reviews: 0, checks: 0, tools: 0, failures: 0, retries: 0 },
    };
    session.budget = budget;
    // The caller opens before its existing turn acceptance or delegation launch save, so skip saving here.
    this.deps.changed();
    return { sessionId: session.id, budgetId: budget.id };
  }

  /** Reopen the same quietly closed budget referenced by a schedule. Return false for user-ended or replaced budgets. The caller saves. */
  reopen(ref: BudgetRef): boolean {
    const budget = this.current(ref);
    if (!budget || budget.state !== 'closed' || budget.ended?.how !== 'quiet') return false;
    budget.state = 'open';
    delete budget.ended;
    this.deps.changed();
    return true;
  }

  private close(budget: RequestBudget, sessionId: string, how: 'quiet' | 'user-end' | 'user-message'): void {
    this.settle(budget, sessionId);
    budget.state = 'closed';
    budget.ended = { how, at: new Date(this.deps.now()).toISOString() };
    this.dropClock(budget.id);
  }

  /**
   * Allow charges up to the limit. If exceeded, halt without charging anything and return false.
   * Missing or closed budgets do not block. Unlimited budgets record charges without halting on limits. Use the caller's existing conversation save.
   */
  charge(ref: BudgetRef, what: ChargeWhat): ChargeResult {
    const budget = this.current(ref);
    if (!budget || budget.state === 'closed') return { ok: true };
    if (budget.state === 'halted') return { ok: false, reason: budget.halt?.reason ?? 'delegations' };
    for (const key of BUDGET_COUNT_KEYS) {
      const amount = what[key] ?? 0;
      if (!budget.unlimited && amount > 0 && budget.used[key] + amount > budget.limits[key]) {
        this.halt(ref, key);
        return { ok: false, reason: key };
      }
    }
    for (const key of BUDGET_COUNT_KEYS) budget.used[key] += what[key] ?? 0;
    budget.used.retries += what.retries ?? 0;
    return { ok: true };
  }

  noteFailure(ref: BudgetRef): void {
    const budget = this.current(ref);
    if (budget) budget.used.failures += 1;
  }

  /** Count each tool activity ID once per turn with a Set lookup and increment. */
  noteTool(ref: BudgetRef, turnId: string, activityId: string): void {
    let seen = this.toolSeen.get(turnId);
    if (!seen) this.toolSeen.set(turnId, seen = new Set());
    if (seen.has(activityId)) return;
    seen.add(activityId);
    const budget = this.current(ref);
    if (budget) budget.used.tools += 1;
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
    const budget = this.current(ref);
    const clock = this.clocks.get(ref.budgetId);
    if (!budget || !clock) return;
    const consuming = budget.state === 'open' && clock.runs.size > 0 && [...clock.runs.values()].some(run => !run.waiting);
    if (consuming === (clock.since !== undefined)) return;
    // Settle before the existing turn or delegation completion save. Skip a separate save here.
    if (!consuming) {
      this.settle(budget, ref.sessionId);
      return;
    }
    this.begin(budget, clock);
    this.arm(ref, budget, clock);
  }

  /** Start consumption and record its start on the budget so the UI can calculate ongoing minutes. Persist on the next existing save. */
  private begin(budget: RequestBudget, clock: BudgetClock): void {
    clock.since = this.deps.now();
    budget.activeSince = new Date(clock.since).toISOString();
  }

  private arm(ref: BudgetRef, budget: RequestBudget, clock: BudgetClock): void {
    if (budget.unlimited) return;
    const left = budget.limits.timeMinutes * 60000 - budget.used.activeMs;
    if (left <= 0) {
      this.fire(ref);
      return;
    }
    clock.timer = setTimeout(() => this.fire(ref), left);
    clock.timer.unref?.();
  }

  private fire(ref: BudgetRef): void {
    const budget = this.current(ref);
    const clock = this.clocks.get(ref.budgetId);
    if (clock) clock.timer = undefined;
    // Ignore late firings after switching to unlimited.
    if (!budget || budget.state !== 'open' || budget.unlimited) return;
    this.settle(budget, ref.sessionId);
    // Reschedule the remaining time if the timer fired slightly early.
    if (clock && budget.used.activeMs < budget.limits.timeMinutes * 60000 && clock.runs.size > 0) {
      this.begin(budget, clock);
      this.arm(ref, budget, clock);
      return;
    }
    this.halt(ref, 'time');
  }

  /** Add the current interval to activeMs, clear the timer and return milliseconds added. */
  private settle(budget: RequestBudget, sessionId: string): number {
    const clock = this.clocks.get(budget.id);
    if (!clock || clock.sessionId !== sessionId) return 0;
    if (clock.timer) clearTimeout(clock.timer);
    clock.timer = undefined;
    if (clock.since === undefined) return 0;
    const added = Math.max(0, this.deps.now() - clock.since);
    clock.since = undefined;
    delete budget.activeSince;
    budget.used.activeMs += added;
    return added;
  }

  private dropClock(budgetId: string): void {
    const clock = this.clocks.get(budgetId);
    if (clock?.timer) clearTimeout(clock.timer);
    this.clocks.delete(budgetId);
  }

  /** Halt only open budgets and ignore duplicate entries for the same budget. Never run a model to summarize. */
  halt(ref: BudgetRef, reason: BudgetCounter): void {
    const session = this.deps.findSession(ref.sessionId);
    const budget = this.current(ref);
    if (!session || !budget || budget.state !== 'open') return;
    this.settle(budget, ref.sessionId);
    const stopped = this.deps.runningDelegationIds(ref);
    budget.state = 'halted';
    budget.halt = { reason, at: new Date(this.deps.now()).toISOString(), stoppedDelegationIds: [...stopped] };
    this.deps.cancelRecovery(session);
    this.deps.stopMain(ref.sessionId);
    for (const delegationId of stopped) this.deps.stopDelegation(ref.sessionId, delegationId);
    this.deps.stopAttachedTurns(ref);
    this.deps.holdQueued(session, budget.id);
    this.deps.save(session);
    this.deps.changed();
    this.deps.announce(session);
  }

  /** Close only open budgets when the conversation goes idle. Return true if closed. Never automatically close halted budgets. */
  maybeClose(session: BudgetSession): boolean {
    const budget = session.budget;
    if (!budget || budget.state !== 'open') return false;
    if ((this.clocks.get(budget.id)?.runs.size ?? 0) > 0 || !this.deps.isQuiet(session)) return false;
    // closeAndKeep in budget-wiring.ts saves only the header to avoid rewriting the conversation for every short request.
    this.close(budget, session.id, 'quiet');
    this.deps.changed();
    return true;
  }

  /**
   * Only raise open or halted limits to the size selected at send time. Use max(current, n × unit) per counter. Unlimited remains unlimited.
   * Return false for one unit or no change. The caller (raise in budget-wiring.ts) saves.
   */
  raise(ref: BudgetRef, size: BudgetSize): boolean {
    const budget = this.current(ref);
    if (!budget || budget.state === 'closed') return false;
    const clock = this.clocks.get(ref.budgetId);
    if (size === 'unlimited') {
      if (budget.unlimited) return false;
      budget.unlimited = true;
      // Cancel the timer while keeping the current interval active so time still accrues.
      if (clock?.timer) clearTimeout(clock.timer);
      if (clock) clock.timer = undefined;
      this.deps.changed();
      return true;
    }
    if (size === 1) return false;
    const unit = this.deps.unit();
    let changed = false;
    let timeRaised = false;
    for (const key of LIMIT_KEYS) {
      const next = Math.max(budget.limits[key], size * unit[key]);
      if (next === budget.limits[key]) continue;
      budget.limits[key] = next;
      changed = true;
      if (key === 'timeMinutes') timeRaised = true;
    }
    if (!changed) return false;
    // When the time limit increases, settle active consumption and reset the timer for the remaining time.
    if (timeRaised && clock?.since !== undefined && !budget.unlimited) {
      this.settle(budget, ref.sessionId);
      this.refresh(ref);
    }
    this.deps.changed();
    return true;
  }

  /** On user extension, add size × unit to every limit (default size 1), preserving usage. Mark unlimited for 'unlimited'. */
  decide(sessionId: string, budgetId: string, choice: 'extend' | 'end', size?: BudgetSize): DecideResult {
    const session = this.deps.findSession(sessionId);
    const budget = session?.budget;
    if (!session || !budget || budget.id !== budgetId) return { ok: false, code: 'not-found' };
    if (budget.state !== 'halted') return { ok: false, code: 'not-halted' };
    if (choice === 'extend') {
      const reason = budget.halt?.reason;
      if (size === 'unlimited') budget.unlimited = true;
      else {
        const unit = this.deps.unit();
        for (const key of LIMIT_KEYS) budget.limits[key] += (size ?? 1) * unit[key];
      }
      budget.state = 'open';
      delete budget.halt;
      this.deps.save(session);
      this.deps.changed();
      // Resume time accounting if halted runs are still listed.
      this.refresh({ sessionId, budgetId });
      // Queue continuation without waking, then release held results and wake. A shared budget ref merges them into one turn. Wake once if nothing was held.
      if (reason) this.deps.queueContinue(session, budget.id, reason, false);
      if (!this.deps.releaseHeld(session, budget.id)) this.deps.queueContinue(session, budget.id, null, true);
      return { ok: true };
    }
    this.close(budget, sessionId, 'user-end');
    this.deps.dropHeld(session, budget.id);
    this.deps.save(session);
    this.deps.changed();
    return { ok: true };
  }

  /** Validate and save a work card. Return error for invalid input without throwing. */
  setCard(ref: BudgetRef, card: Omit<WorkCard, 'updatedAt' | 'by'>, language: InstructionLanguage = 'ko', by?: WorkCard['by']): SetCardResult {
    const text = engineText(BUDGET_TEXT.card, language);
    const session = this.deps.findSession(ref.sessionId);
    const budget = this.current(ref);
    if (!session || !budget || budget.state === 'closed') return { ok: false, error: text.missing };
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
    if (by) {
      next.by = { sessionId: by.sessionId, turnId: by.turnId };
      this.cardWriters.set(budget.id, (this.cardWriters.get(budget.id) ?? new Set()).add(by.sessionId));
    }
    budget.card = next;
    this.deps.save(session);
    this.deps.changed();
    return { ok: true, budget };
  }

  /**
   * Accept cards written by this conversation or the budget owner, including legacy cards without authorship. Exclude other conversations sharing the budget.
   * Since there is only one card slot, remember prior writers for this request even after overwrites so conversations cannot repeatedly block one another.
   */
  hasCard(ref: BudgetRef, sessionId: string): boolean {
    const card = this.current(ref)?.card;
    return Boolean(card && (!card.by || card.by.sessionId === sessionId || card.by.sessionId === ref.sessionId
      || this.cardWriters.get(ref.budgetId)?.has(sessionId)));
  }

  /**
   * Just before store.accept for a human request, clear automatic continuation attempts and stop flags. For newRequest on this conversation's own budget
   * left open by earlier work (excluding queued text, steering and schedules), clear the previous card so cardGate requires a new one before delegation.
   * Edit the accepted copy of the local budget so failed acceptance preserves the live card. The caller (store.accept) saves.
   */
  startHumanRequest(ref: BudgetRef, accepted: BudgetSession, newRequest: boolean): void {
    const own = accepted.id === ref.sessionId;
    const budget = own ? (accepted.budget?.id === ref.budgetId ? accepted.budget : undefined) : this.current(ref);
    if (!budget) return;
    if (budget.autoContinue) delete budget.autoContinue;
    if (own && newRequest) { delete budget.card; this.cardWriters.delete(ref.budgetId); }
  }

  /** Record automatic continuation acceptance (attempt and last continued turn). Clear on undefined. Return true if recorded. recordAutoContinue in budget-wiring.ts saves the owner conversation. */
  recordAutoContinue(ref: BudgetRef, record: RequestBudget['autoContinue'] | undefined): boolean {
    const budget = this.current(ref);
    if (!budget) return false;
    if (record) budget.autoContinue = record; else delete budget.autoContinue;
    return true;
  }

  /**
   * On user stop, mark automatic continuation stopped for the open budget. Prefer the last turn's ref, possibly owned elsewhere,
   * then this conversation's own budget. For its own record set only stopped. Only if no record exists and this conversation wrote a working card,
   * create a stopped record at attempt zero. Never overwrite another conversation's record. Save the budget owner on change.
   */
  stopAutoContinue(sessionId: string, ref?: BudgetRef): void {
    const pointed = ref ? this.current(ref) : undefined;
    const owner = this.deps.findSession(pointed && ref ? ref.sessionId : sessionId);
    const budget = pointed ?? owner?.budget;
    if (!owner || !budget || budget.state !== 'open') return;
    const record = budget.autoContinue;
    if (record?.sessionId === sessionId) {
      if (record.stopped) return;
      record.stopped = true;
    } else if (!record && budget.card?.state === 'working' && budget.card.by?.sessionId === sessionId) {
      budget.autoContinue = { sessionId, userTurnId: '', count: 0, stopped: true };
    } else return;
    this.deps.save(owner);
    this.deps.changed();
  }

  /** On startup, preserve saved usage and state including halted. Set no timers and discard open intervals, favoring undercounting. */
  bootRestore(session: BudgetSession): void {
    if (!session.budget) return;
    this.dropClock(session.budget.id);
    delete session.budget.activeSince;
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
