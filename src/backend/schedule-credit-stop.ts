import { decisionRatings, decisionRemedy } from './process-decision-state';
import { SCHEDULE_ALL_BLOCKED, type ScheduleStart } from '../shared/schedules';
import { wire, type WireText } from '../shared/i18n/wire';
import { t as workText } from '../shared/i18n/work-panels';
import type { EngineId } from '../shared/contracts';
import { choiceAccount, fixedStartCandidate, startRules, type StartAccountDeps } from './start-account';
import { delegationsOf } from './live-copies';
// Trace scheduled origins using existing records only, without adding fields.
import type { Session, Turn } from '../shared/contracts';
import type { BudgetOrigin, BudgetRef } from '../shared/request-budget';

/** Minimal service dependencies for this decision. */
export interface ScheduleOriginDeps {
  /** Read a session by ID. */
  session(id: string): Session | undefined;
  /** Does this ID match a scheduled run's turnId regardless of trigger or stage? */
  isRunTurn(turnId: string): boolean;
  /** Origin that opened the referenced budget, or undefined if absent. */
  budgetOrigin(ref: BudgetRef): BudgetOrigin | undefined;
}

/**
 * A turn originates from a schedule if its ID matches a scheduled run's turnId, its budget origin is schedule,
 * or its recovery origin (TurnRecovery.origin), AI sender (Turn.sentFrom.via 'ai') or caller of a delegation delivered to it (deliveredTurnId) originated from a schedule.
 * seen prevents cycles. Traverse only once at delegation startup or recovery.
 */
export function fromScheduleRun(deps: ScheduleOriginDeps, sessionId: string, turnId: string, seen: Set<string> = new Set()): boolean {
  const key = `${sessionId}:${turnId}`;
  const rules = startRules();
  let session: Session | undefined, turn: Turn | undefined;
  let stage = 0;
  while (stage < 6) {
    let hit = false;
    switch (stage) {
      case 0: hit = seen.has(key); break;
      case 1:
        seen.add(key);
        hit = deps.isRunTurn(turnId);
        break;
      case 2:
        session = deps.session(sessionId);
        turn = session?.turns.find(item => item.id === turnId);
        if (turn?.budget) hit = deps.budgetOrigin(turn.budget) === 'schedule';
        break;
      case 3:
        if (turn?.recovery && turn.recovery.origin !== turnId) hit = fromScheduleRun(deps, sessionId, turn.recovery.origin, seen);
        break;
      case 4:
        if (turn?.sentFrom?.via === 'ai') hit = fromScheduleRun(deps, turn.sentFrom.sessionId, turn.sentFrom.turnId, seen);
        break;
      case 5:
        hit = ((session && delegationsOf(session)) ?? []).some(item => item.deliveredTurnId === turnId && fromScheduleRun(deps, sessionId, item.turnId, seen));
        break;
    }
    stage = rules[280 + stage * 2 + Number(hit)];
  }
  return stage === 7;
}

// Wrap task panel messages in the existing Korean and English wire format. The UI and failure records read code.
export function scheduleStartReason(reason: string, reasonEn: string, code: string): WireText {
  const args = { reason, reasonEn, code };
  return wire('wireWork.schedule.failureDetail', args);
}

// Avoid loading the task panel dictionary at runner startup unless a scheduled launch fails.
export function scheduleStartUnavailable(): WireText {
  return scheduleStartReason(workText.in('ko', 'workPanels.schedule.startUnavailable'),
    workText.in('en', 'workPanels.schedule.startUnavailable'), 'schedule-start-unavailable');
}

export function scheduleAllBlocked(start: ScheduleStart): WireText {
  const reset = start.choice?.resetAt;
  const label = (lang: 'ko' | 'en') => reset
    // Match other times on the run row. Short dateStyle prepends a two-digit year.
    ? workText.in(lang, 'workPanels.schedule.startAllBlockedUntil', { when: new Intl.DateTimeFormat(lang, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(reset)) })
    : workText.in(lang, 'workPanels.schedule.startAllBlocked');
  return scheduleStartReason(label('ko'), label('en'), SCHEDULE_ALL_BLOCKED);
}

export function appendRemedies(remedies: ScheduleStart['remedies'], engine: EngineId, account: string | undefined,
  flags: number): ScheduleStart['remedies'] {
  const rules = startRules();
  const at = 272 + (flags & 3) * 2;
  for (const action of [rules[at], rules[at + 1]]) {
    if (action) (remedies ??= []).push({ engine, account, code: action === 1 ? 'account-credit-use' : 'account-reset-credit' });
  }
  return remedies;
}

/** Read the selected target's limits and official remedies. */
export function scheduledTargetLimit(start: ScheduleStart, now: number, deps: StartAccountDeps): ScheduleStart | undefined {
  const { engine, model, account } = start;
  if (account === '') return undefined;
  const candidate = fixedStartCandidate(engine, account, deps);
  if (candidate.unusable) return undefined;
  const { data } = decisionRatings({ engine, model: { id: model }, now, creditsAllowed: 'schedule', candidates: [candidate] }, -3, 1);
  const base = data[0];
  const action = startRules()[144 + (data[base + 2] & 127)];
  if (!action) return undefined;
  const reason = action & 2 ? 'model-limit' : 'limit';
  const scope = action & 2 ? candidate.info.limits?.windows?.[data[base + 5] - 1]?.scope || undefined : undefined;
  const reset = data[base + 4];
  const resetAt = Number.isNaN(reset) ? undefined : new Date(reset).toISOString();
  const flags = action & 4 ? decisionRemedy(engine, account) : 0;
  return {
    ...start,
    choice: {
      ...start.choice, engine: start.choice?.engine ?? engine,
      fromAccount: start.choice?.fromAccount ?? choiceAccount(engine, account, deps),
      reason, scope, allBlocked: true, resetAt,
    },
    remedies: appendRemedies(undefined, engine, account, flags),
  };
}
