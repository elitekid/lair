// Even with unlimited request budget, end each main turn after one segment (DEFAULT_BUDGET time or delegation count).
// Finish the current step and reply gracefully without halt. The app opens the next turn automatically. Count per turn in memory separately from shared RequestBudgets.
// Use only required service and settings values and functions. Clear each turn's single timer on release, session deletion (forget) or shutdown (dispose).
import { randomUUID } from 'node:crypto';
import type { Session, Turn } from '../shared/contracts';
import { engineText, type EngineTextEntry, type InstructionLanguage } from '../shared/engine-text';
import { DEFAULT_BUDGET } from '../shared/request-budget';
import { waitingReason, type AutoContinueDeps } from './auto-continue';
import { CLAUDE_SENT_LIMIT } from './delegation/delivery-batch';
import { originApprovalOf } from './recovery-turn';
import type { TurnStartSpec } from './turn-start-types';

/** Rejection code for new delegations and command delegations from the delegate tool. */
export const SEGMENT_END_CODE = 'segment-end';
/** Segment duration in milliseconds taken directly from DEFAULT_BUDGET. */
const SEGMENT_MS = DEFAULT_BUDGET.timeMinutes * 60_000;

// Model-only engine messages separate from UI strings. Derive limits from DEFAULT_BUDGET.
const SEGMENT_TEXT = {
  limit: {
    ko: (minutes: number, delegations: number) => /* i18n-keep: segment limits for the model only */ `${minutes / 60}시간·위임 ${delegations}건`,
    en: (minutes: number, delegations: number) => `${minutes / 60} hours, ${delegations} delegations`,
  } as EngineTextEntry<(minutes: number, delegations: number) => string>,
  refusal: {
    ko: (limit: string) => /* i18n-keep: segment rejection for the model only */ `[${SEGMENT_END_CODE}] 이번 차례가 1묶음(${limit})에 닿았다. 새 위임·명령을 맡기지 말고 하던 단계를 마친 뒤 지금까지 결과와 확인하지 못한 것을 짧게 보고하고 답을 끝내라. 앱이 다음 차례를 자동으로 열어 이어 간다.`,
    en: (limit: string) => `[${SEGMENT_END_CODE}] This turn reached one segment (${limit}). Do not hand off new delegations or commands. Finish the step you are on, briefly report the results so far and what you could not verify, and end your reply. The app opens the next turn automatically and continues.`,
  } as EngineTextEntry<(limit: string) => string>,
  notice: {
    ko: (limit: string) => /* i18n-keep: segment steering instruction for the model only */ `이번 차례가 1묶음(${limit})에 닿았다. 하던 단계를 마치고 지금까지 결과와 확인하지 못한 것을 짧게 보고한 뒤 답을 끝내라. 앱이 다음 차례를 자동으로 열어 이어 간다.`,
    en: (limit: string) => `This turn reached one segment (${limit}). Finish the step you are on, briefly report the results so far and what you could not verify, and end your reply. The app opens the next turn automatically and continues.`,
  } as EngineTextEntry<(limit: string) => string>,
  resume: {
    ko: /* i18n-keep: segment continuation instruction for the model only */ '앞 차례가 1묶음에서 끊겨 앱이 이어 간다. 맡은 일이 남았으면 이어 가고, 다 끝났으면 최종 답을 낸다.',
    en: 'The previous turn was cut at one segment and the app is continuing. If work is still left, continue it; if everything is finished, give the final answer.',
  } as EngineTextEntry<string>,
};

/** Limit text for two hours and 24 delegations. */
function limitLabel(language: InstructionLanguage): string {
  return engineText(SEGMENT_TEXT.limit, language)(DEFAULT_BUDGET.timeMinutes, DEFAULT_BUDGET.delegations);
}

/** Rejection returned to delegate with the code first. */
export function segmentRefusal(language: InstructionLanguage): string {
  return engineText(SEGMENT_TEXT.refusal, language)(limitLabel(language));
}

interface Segment {
  sessionId: string;
  startedAt: number;
  /** Delegations and command delegations assigned by this turn. */
  delegations: number;
  /** App-detected segment limit flag checked for continuation after completion. */
  ended: boolean;
  /** The model received a finish instruction by rejection or steering. Send the time notice only once. */
  noticed: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/** Track start time and delegation count per main turn by globally unique turn ID. */
export class TurnSegments {
  private readonly segments = new Map<string, Segment>();

  constructor(private readonly now: () => number) {}

  /** Actual turn startup. Call onTimeLimit once at the deadline unless a rejection already notified the model. */
  begin(sessionId: string, turnId: string, onTimeLimit: () => void): void {
    this.drop(turnId);
    // Keep only the latest limit record per session. Drop older records unconsumed by take when a new turn starts.
    for (const [otherId, other] of [...this.segments]) if (other.sessionId === sessionId && other.ended && !other.timer) this.drop(otherId);
    const segment: Segment = { sessionId, startedAt: this.now(), delegations: 0, ended: false, noticed: false };
    segment.timer = setTimeout(() => {
      segment.timer = undefined;
      if (this.segments.get(turnId) !== segment || segment.noticed) return;
      segment.noticed = true;
      segment.ended = true;
      onTimeLimit();
    }, SEGMENT_MS);
    this.segments.set(turnId, segment);
  }

  /** Mark turns reaching time or delegation limits. Always return false for unstarted or legacy turns. */
  over(turnId: string): boolean {
    const segment = this.segments.get(turnId);
    if (!segment) return false;
    if (!segment.ended && (this.now() - segment.startedAt >= SEGMENT_MS || segment.delegations >= DEFAULT_BUDGET.delegations)) segment.ended = true;
    return segment.ended;
  }

  /** A new delegation or command rejection told the model to finish. */
  refused(turnId: string): void {
    const segment = this.segments.get(turnId);
    if (segment) segment.noticed = true;
  }

  /** A new delegation or command delegation passed budget deduction. */
  counted(turnId: string): void {
    const segment = this.segments.get(turnId);
    if (segment) segment.delegations += 1;
  }

  /** On completion clear the timer and delete records for turns below limits. Keep limit flags until take checks continuation. */
  release(turnId: string): void {
    const segment = this.segments.get(turnId);
    if (!segment) return;
    clearTimeout(segment.timer);
    segment.timer = undefined;
    if (!segment.ended) this.segments.delete(turnId);
  }

  /** Report the limit flag once for continuation and delete the record. */
  take(turnId: string): boolean {
    const segment = this.segments.get(turnId);
    this.drop(turnId);
    return segment?.ended === true;
  }

  /** Clear all session records on deletion or user stop to prevent continuation. */
  forget(sessionId: string): void {
    for (const [turnId, segment] of [...this.segments]) if (segment.sessionId === sessionId) this.drop(turnId);
  }

  /** App shutdown. */
  dispose(): void {
    for (const turnId of [...this.segments.keys()]) this.drop(turnId);
  }

  private drop(turnId: string): void {
    clearTimeout(this.segments.get(turnId)?.timer);
    this.segments.delete(turnId);
  }
}

/** Service dependencies for deadline notices. SteerBatchDeps satisfies this shape. */
export interface SegmentNoticeDeps<Active> {
  session: (id: string) => Session | undefined;
  closing: () => boolean;
  /** Current run and turn if steering is possible. Absent for unsupported engines. */
  steerTarget: (session: Session) => { active: Active; turn: Turn } | undefined;
  deliverSteer: (session: Session, turn: Turn, id: string, text: string, active: Active) => void;
}

/**
 * At the deadline send one instruction to finish the current step and reply on supported engines (Claude and Codex). Otherwise the next delegate rejection signals completion.
 * Preserve order by using only the deliverSteer write chain without recording Turn.steers. Rejected notices never return as user messages.
 * Never throw from this timer callback.
 */
export function sendSegmentNotice<Active>(deps: SegmentNoticeDeps<Active>, sessionId: string, turnId: string, engineLanguageOf: (session: Session) => InstructionLanguage): void {
  try {
    const session = deps.session(sessionId);
    if (!session || deps.closing()) return;
    const target = deps.steerTarget(session);
    if (!target || target.turn.id !== turnId) return;
    // Claude limits input count including the original request. Send only if this unrecorded notice also fits, counting as in delivery-batch.ts steerDeliveries.
    if ((target.turn.execution?.engine ?? 'codex') === 'claude' && (target.turn.steers?.length ?? 0) + 2 > CLAUDE_SENT_LIMIT) return;
    const language = engineLanguageOf(session);
    deps.deliverSteer(session, target.turn, randomUUID(), engineText(SEGMENT_TEXT.notice, language)(limitLabel(language)), target.active);
  } catch { /* Optional notice. The next delegate rejection conveys the same message if sending fails. */ }
}

/**
 * Across all engines start one continuation after a limited turn completes normally with no outstanding waits. Return true if started.
 * waitingReason gives queued user messages and results priority through normal queue processing. Never continue after user stop or budget closure.
 * Exclude temporary sessions, imported turns and copied turns. Never await between checking and acceptance. busy indicates another run or preparation in this session.
 * On startup failure log and discard the attempt since no turn exists to record and the previous reply was already saved.
 */
export function startSegmentContinue(deps: AutoContinueDeps, busy: boolean, session: Session, turn: Turn, ended: boolean): boolean {
  if (!ended || busy) return false;
  const exec = turn.execution;
  if (turn.status !== 'completed' || !exec) return false;
  if (turn.copiedFrom || turn.imported || session.temporary || deps.unavailable()) return false;
  if (session.turns.at(-1)?.id !== turn.id) return false;
  if (!exec.requestScoped && (deps.currentEngine(session) !== exec.engine)) return false;
  // Skip continuation for budgets closed by completion, pause or replacement and for user-stopped turns.
  if (turn.budget) {
    const budget = deps.budget(turn.budget);
    if (!budget || budget.state !== 'open' || budget.autoContinue?.stopped) return false;
  }
  if (waitingReason(deps, session, turn)) return false;
  void deps.start(session, segmentTurnSpec(turn)).catch(error => {
    deps.log(/* i18n-keep: app log entry */ `묶음 이어가기를 시작하지 못했어. ${error instanceof Error ? error.message : String(error)}`);
  });
  return true;
}

/** Pure continuation spec like autoContinueTurnSpec. Inherit budget, source and per-turn execution target. Never infer reply language from app-generated text. */
export function segmentTurnSpec(turn: Turn): TurnStartSpec {
  const exec = turn.execution!;
  const language = turn.answerLanguage?.code === 'ko' ? 'ko' : 'en';
  return { id: randomUUID(), text: engineText(SEGMENT_TEXT.resume, language), attachments: [], aiWritten: true,
    // autoContinue round zero uses the standard single-line UI for segment continuation. Skip the pre-acceptance card recheck reserved for positive rounds.
    autoContinue: { of: turn.id, round: 0, from: turn.id, ...(turn.answerLanguage ? { answerLanguage: structuredClone(turn.answerLanguage) } : {}) },
    ...(turn.budget ? { budget: { ...turn.budget } } : {}),
    ...(turn.sentFrom ? { sentFrom: structuredClone(turn.sentFrom) } : {}),
    ...originApprovalOf(turn),
    ...(exec.requestScoped ? { execution: { engine: exec.engine, model: exec.model,
      ...(exec.effort ? { effort: exec.effort } : {}), ...(exec.account ? { account: exec.account.id } : {}) } } : {}),
    ...(turn.noParentReport ? { noParentReport: true as const } : {}) };
}
