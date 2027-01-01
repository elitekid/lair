// Project batch metadata independently of the save plan, which may omit packed turns.
import { randomUUID } from 'node:crypto';
import type { Delegation, DelegationAttempt, DelegationStatus, Session, Turn } from '../shared/contracts';
import { FIRST_ATTEMPT, REPORT_END, REPORT_LIMITS, REPORT_MARKER, REPORT_VERSION } from '../shared/delegation-types';
import type { WireText } from '../shared/i18n/wire';
import { platformCode } from './checkpoint-native';
import type { SaveResult } from './store-delegations';
import { liveCall } from './store-live';
import { storeNative, sqliteError, type SessionDb } from './store-native';
import { applySettlementRows } from './delegation-state';
import { turnsOnce, unreadFacts } from './turn-facts';
import { RUNNING } from './requests/common';
import { childResultsOf, delegationsOf, queueOf, recoveryOf } from './live-copies';

export type Hold = { text: string; i18n?: WireText; heldFor?: string };
type Field = { name: string; value: string };
type Edit = { index: number; fields: Field[] };
export interface WriteRecovery {
  delegationId: string;
  attemptIds: string[];
  answered: string[];
  ops: Array<{ id: string; wasWriting: boolean }>;
}
export interface RecoveryFacts {
  result?: Record<string, unknown>; answer?: Record<string, unknown>; answers?: Map<string, Record<string, unknown>>;
  exists?: boolean; marker?: string | null; watched?: boolean; checked?: boolean;
  held?: boolean; unconfirmed?: boolean; target?: string;
}
export interface Settlement {
  patches: { index: number; dropKeys: string[]; fields: Field[]; runs: Edit[]; clocks: Edit[]; ops: Edit[]; candidates: Edit[]; plan: Field[] }[];
  writes: WriteRecovery[]; review: boolean; pending: boolean; steer: string[]; release: string[]; claims: { id: string; key: string }[];
  target: number; fields: Field[]; run: Field[]; times: Field[];
  waiting: number[]; leaving: number[]; stamps: { row: number; run: number }[];
  edits: { index: number; fields: Field[] }[]; additions: string[];
  reset: string[]; notify: string[]; timers: { turn: string; at: number }[]; clearTimers: boolean;
  deliver: boolean; unknown: boolean; changed: boolean; drain: boolean; persist: boolean;
}
export interface SettlementCommand {
  kind: 'worker' | 'command' | 'write' | 'recover' | 'recheck' | 'orphan' | 'ack' | 'unconfirmed' | 'activity' | 'settle' | 'applied' | 'ended' | 'opened' | 'expire' | 'enqueue';
  id?: string; ids?: string[]; state?: string; recovered?: boolean; at?: string;
  data?: Record<string, unknown>; attempts?: DelegationAttempt[];
  answerFolder?: string; details?: Record<string, string>[]; limit?: number;
  total?: number; hold?: Hold; observations?: Map<string, RecoveryFacts>;
  restored?: Hold; interrupted?: Hold; missing?: Hold; steering?: boolean;
}
interface BatchFacts {
  closing: boolean; steering: boolean; wait: number; resumed: ReadonlySet<string>;
  hold?: (session: Session, item: Delegation, applied?: boolean, turn?: Turn | null) => Hold | undefined;
  applyOnly?: ReadonlySet<string>; restored: Hold; interrupted: Hold; after?: Hold; recovery?: Hold;
}

export function encodedFields(values: Record<string, unknown>): Field[] {
  return Object.entries(values).flatMap(([name, value]) => value === undefined ? [] : [{ name, value: JSON.stringify(value) }]);
}

function holdValue(hold?: Hold) {
  return { text: JSON.stringify(hold?.text) ?? '', i18n: JSON.stringify(hold?.i18n) ?? '', origin: hold?.heldFor ?? '' };
}

function candidates(attempts: DelegationAttempt[]) {
  return attempts.map(attempt => ({
    status: attempt.status, error: JSON.stringify(attempt.error) ?? '', i18n: JSON.stringify(attempt.errorI18n) ?? '',
  }));
}

// JSON.stringify omits undefined properties. Retain their positions if settlement assigns one.
export function order(value: object): string[] {
  return Object.values(value).includes(undefined) ? Object.keys(value).map(key => JSON.stringify(key)) : [];
}

function observation(item: Delegation, facts: RecoveryFacts = {}) {
  const plan = item.mainApply;
  const write = item.write;
  const process = item.mode === 'command' ? item.supervisor : item.worker;
  return {
    checked: !!facts.checked, watched: !!facts.watched, present: !!facts.exists, pid: process?.pid !== undefined,
    started: process?.startedAt ?? '', marker: facts.marker ?? '', captured: facts.marker != null,
    held: !!facts.held, unconfirmed: !!facts.unconfirmed, target: facts.target ?? '',
    reason: item.unknownReasonI18n?.key ?? '', process: item.unknownProcess ?? '', released: item.unknownReleasedAt ?? '',
    stop: item.stopReason ?? '', attempt: item.attempt ?? FIRST_ATTEMPT, retry: item.retryOf ?? '',
    queued: !!item.restartQueued, exit: item.interruption === 'app-exit', hasResult: item.result !== undefined,
    completed: item.completedAt != null, result: encodedFields(facts.result ?? {}),
    originals: facts.answer, answer: encodedFields(facts.answer ?? {}),
    write: !!write, review: item.applyReview ?? '', outcome: write?.outcome?.kind ?? '',
    applied: write?.outcome?.kind === 'applied' ? write.outcome.opId : '',
    plan: plan?.state ?? '', planAt: plan?.at ?? '', by: plan?.by ?? '', conflicts: plan?.conflicts ?? 0,
    choice: plan?.attempt ?? -1, planOrder: order(plan ?? {}),
    ops: (write?.ops ?? []).map(op => ({ id: op.id, kind: op.kind, stage: op.stage, attempt: op.attemptId,
      started: op.startedAt, completed: op.completedAt != null, order: order(op), skips: op.files.map(file => file.skip ?? '') })),
    candidates: (write?.attempts ?? []).map(candidate => ({
      id: candidate.id, index: candidate.index, status: candidate.status, order: order(candidate),
      completed: candidate.completedAt != null, pid: candidate.pid !== undefined, place: candidate.place !== undefined,
      removed: candidate.placeRemoved?.reason ?? '', listed: !!candidate.files, files: candidate.files?.length ?? 0,
      error: !!candidate.filesError, blocked: !!candidate.blocked, reapFailed: !!candidate.reapFailed,
      answer: encodedFields(facts.answers?.get(candidate.id) ?? {}),
    })),
  };
}

export const turnRow = (turn: Turn) => ({
  id: turn.id, status: turn.status, completed: Date.parse(turn.completedAt ?? '') || 0, origin: turn.recovery?.origin ?? '',
  budget: JSON.stringify(turn.budget) ?? '', budgetId: turn.budget?.budgetId ?? '',
  steers: (turn.steers ?? []).map(steer => ({ status: steer.status, ids: steer.delivery ?? [] })),
});

/** A queued entry takes its budget reference from the originating turn, which a quiet recovery was judged without. */
export function withBudgetTurns(session: Session, input: SettlementInput): SettlementInput {
  const recovery = input.kind === 'recover' || input.kind === 'recheck';
  if (!recovery || input.turns.length || !delegationsOf(session)?.some(item => item.budgetId)) return input;
  return { ...input, turns: turnsOnce(session).map(turnRow) };
}

export function settlementInput(session: Session, command: SettlementCommand, batch?: BatchFacts) {
  const now = Date.now();
  const rows = delegationsOf(session) ?? [];
  const queue = queueOf(session) ?? [];
  const budget = batch?.hold;
  const recovery = command.kind === 'recover' || command.kind === 'recheck' || command.kind === 'orphan';
  // Judging a recovery needs turns only for steers in flight. With nothing running they are left out,
  // and withBudgetTurns adds them if the judgment turns out to save.
  const facts = recovery ? unreadFacts(session) : undefined;
  const quiet = recovery && (facts ? facts.open === 0 : !session.turns.some(turn => RUNNING.has(turn.status)));
  const skipTurns = command.kind === 'activity' || command.kind === 'orphan' || quiet;
  const turns = skipTurns ? [] : recovery ? turnsOnce(session) : session.turns;
  // One lookup table: finding each delegation's request by scanning grows with delegations times requests.
  // Reversed so that the first of two turns with one id wins, as find did.
  const turnOf = batch?.hold ? new Map([...turns].reverse().map(turn => [turn.id, turn])) : undefined;
  const capacity = recovery || command.kind === 'ack' || command.kind === 'opened' ? rows.length : command.kind === 'ended' ? queue.length + 1 : 1;
  return {
    kind: command.kind, id: command.id ?? '', state: command.state ?? '', requested: command.ids ?? [],
    session: session.id, recovery: recoveryOf(session)?.turnId ?? '',
    headOrder: [] as string[],
    now, at: command.at ?? new Date(now).toISOString(), recovered: !!command.recovered,
    closing: !!batch?.closing, steering: command.steering ?? !!batch?.steering, wait: batch?.wait ?? 0,
    // The native projection only reads data. Retain owner references for unchanged nested values.
    originals: command.data, data: encodedFields(command.data ?? {}), total: command.total ?? 0, limit: command.limit ?? 0,
    details: (command.details ?? []).map(entry => ({ fields: encodedFields(entry) })),
    attempts: candidates(command.attempts ?? []), limits: REPORT_LIMITS,
    marker: '<<<' + REPORT_MARKER + ' ' + REPORT_VERSION + ' ', endMarker: REPORT_END,
    answerFolder: command.answerFolder ?? '', platform: platformCode(process.platform),
    hold: holdValue(command.hold), restored: holdValue(command.restored ?? batch?.restored),
    interrupted: holdValue(command.interrupted ?? batch?.interrupted), missing: holdValue(command.missing),
    observations: recovery ? rows.map(item => observation(item, command.observations?.get(item.id))) : [],
    after: holdValue(batch?.after), recoveryHold: holdValue(batch?.recovery),
    fresh: Array.from({ length: capacity }, () => randomUUID()),
    resumed: [...(batch?.resumed ?? [])],
    rows: rows.map(item => ({
      id: item.id, turn: item.turnId, status: item.status, mode: item.mode, order: order(item),
      completed: Date.parse(item.completedAt ?? '') || 0, canceled: !!item.deliveryCanceled, waiting: item.deliveryWait === true,
      restart: item.restartNotice === true, delivered: !!item.deliveredTurnId, corrected: item.correctedAt !== undefined,
      correctionSent: item.correctionDeliveredTurnId !== undefined, budget: item.budgetId ?? '', budgetOwner: item.budgetOwner ?? '',
      hold: holdValue(item.budgetId ? budget?.(session, item, false, turnOf?.get(item.turnId) ?? null) : undefined),
      applied: holdValue(
        (command.kind === 'applied' && item.id === command.id) || (command.kind === 'ended' && batch?.applyOnly?.has(item.id))
          ? budget?.(session, item, true, turnOf?.get(item.turnId) ?? null) : undefined),
      applyOnly: !!batch?.applyOnly?.has(item.id),
      runs: (item.runs ?? []).map(run => ({ id: run.id, end: run.end ?? '', attempt: run.attemptId ?? '', queued: run.times.queuedAt != null,
        order: order(run), timeOrder: order(run.times) })),
    })),
    turns: turns.map(turnRow),
    children: (childResultsOf(session) ?? []).map(child => ({ id: child.id, delivered: !!child.deliveredTurnId, dropped: !!child.droppedAt })),
    queue: queue.map(item => ({ id: item.id, state: item.state, ids: item.delivery ?? [], text: !!item.text, files: item.attachments?.length ?? 0, order: order(item) })),
  };
}

export type SettlementInput = ReturnType<typeof settlementInput>;
interface SettlementNative {
  swDelegationAct(db: SessionDb, input: SettlementInput, save: boolean, head: string[], notice: string[], cold: string[],
    compact: string[], ids: string[], texts: string[], plan: number[]): { saved: SaveResult; changes: Settlement };
  wdAct(input: SettlementInput): Settlement;
  wdLiveAct(db: SessionDb, input: SettlementInput): { saved: SaveResult; changes: Settlement };
  wdAggregate(attempts: ReturnType<typeof candidates>, recovered: boolean): DelegationStatus;
  wdEmptyDetail(details: { fields: Field[] }[], tool: string, usage: string, absent: boolean): string;
}
export const settlementNative = () => storeNative<SettlementNative>();

export function aggregateAttempts(attempts: DelegationAttempt[], recovered: boolean): DelegationStatus {
  return settlementNative().wdAggregate(candidates(attempts), recovered);
}

export function applySettlement(session: Session, changes: Settlement, input: SettlementInput): void {
  applySettlementRows(session, changes, input.at, input.originals, input.data, input.observations);
}

export type ChangeDelivery = (session: Session, input: SettlementInput) => Settlement;

export function changeDelivery(db: SessionDb, session: Session, input: SettlementInput): Settlement {
  const { saved, changes } = liveCall(session.id, () => settlementNative().wdLiveAct(db, input));
  if (saved.code) throw sqliteError(saved);
  applySettlement(session, changes, input);
  return changes;
}
