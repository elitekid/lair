// Project batch metadata independently of the save plan, which may omit packed turns.
import { randomUUID } from 'node:crypto';
import type { Delegation, DelegationAttempt, DelegationStatus, Session } from '../shared/contracts';
import { REPORT_END, REPORT_LIMITS, REPORT_MARKER, REPORT_VERSION, type RunEnd } from '../shared/delegation-types';
import type { WireText } from '../shared/i18n/wire';
import { platformCode } from './checkpoint-native';
import type { SaveResult } from './store-delegations';
import { storeNative, type SessionDb } from './store-native';
import { applySettlementRows } from './delegation-state';
import { applyDeliveryChanges } from './queue-state';

export type Hold = { text: string; i18n?: WireText; heldFor?: string };
type Field = { name: string; value: string };
export interface Settlement {
  target: number; fields: Field[]; run: Field[]; times: Field[];
  waiting: number[]; leaving: number[]; stamps: { row: number; run: number }[];
  edits: { index: number; fields: Field[] }[]; additions: string[];
  reset: string[]; notify: string[]; timers: { turn: string; at: number }[]; clearTimers: boolean;
  deliver: boolean; unknown: boolean; changed: boolean; drain: boolean; persist: boolean;
}
export interface SettlementCommand {
  kind: 'worker' | 'command' | 'write' | 'restoreAnswer' | 'activity' | 'settle' | 'applied' | 'news' | 'boot' | 'ended' | 'opened' | 'expire' | 'enqueue';
  id?: string; ids?: string[]; state?: string; recovered?: boolean; at?: string;
  data?: Record<string, unknown>; attempts?: DelegationAttempt[];
  answerFolder?: string; details?: Record<string, string>[]; limit?: number;
  total?: number; hold?: Hold;
}
interface BatchFacts {
  closing: boolean; steering: boolean; wait: number; resumed: ReadonlySet<string>;
  hold?: (session: Session, item: Delegation, applied?: boolean) => Hold | undefined;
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
function order(value: object): string[] {
  return Object.values(value).includes(undefined) ? Object.keys(value).map(key => JSON.stringify(key)) : [];
}

export function settlementInput(session: Session, command: SettlementCommand, batch?: BatchFacts) {
  const now = Date.now();
  const rows = session.delegations ?? [];
  const queue = session.queue ?? [];
  const budget = batch?.hold;
  // An unread chat without batch markers needs no turn data during boot.
  const skipTurns = command.kind === 'activity' || command.kind === 'restoreAnswer'
    || (command.kind === 'boot' && !rows.some(item => item.deliveryWait));
  const turns = skipTurns ? [] : session.turns;
  return {
    kind: command.kind, id: command.id ?? '', state: command.state ?? '', requested: command.ids ?? [],
    session: session.id, recovery: session.recovery?.turnId ?? '',
    headOrder: Object.keys(session).filter(key => !['turns', 'delegations', 'compactions'].includes(key)).map(key => JSON.stringify(key)),
    now, at: command.at ?? new Date(now).toISOString(), recovered: !!command.recovered,
    closing: !!batch?.closing, steering: !!batch?.steering, wait: batch?.wait ?? 0,
    // The native projection only reads data. Retain owner references for unchanged nested values.
    originals: command.data, data: encodedFields(command.data ?? {}), total: command.total ?? 0, limit: command.limit ?? 0,
    details: (command.details ?? []).map(entry => ({ fields: encodedFields(entry) })),
    attempts: candidates(command.attempts ?? []), limits: REPORT_LIMITS,
    marker: '<<<' + REPORT_MARKER + ' ' + REPORT_VERSION + ' ', endMarker: REPORT_END,
    answerFolder: command.answerFolder ?? '', platform: platformCode(process.platform),
    hold: holdValue(command.hold), restored: holdValue(batch?.restored), interrupted: holdValue(batch?.interrupted),
    after: holdValue(batch?.after), recoveryHold: holdValue(batch?.recovery),
    fresh: Array.from({ length: command.kind === 'opened' ? rows.length : command.kind === 'ended' ? queue.length + 1 : 1 }, () => randomUUID()),
    resumed: [...(batch?.resumed ?? [])],
    rows: rows.map(item => ({
      id: item.id, turn: item.turnId, status: item.status, mode: item.mode, order: order(item),
      completed: Date.parse(item.completedAt ?? '') || 0, canceled: !!item.deliveryCanceled, waiting: item.deliveryWait === true,
      restart: item.restartNotice === true, delivered: !!item.deliveredTurnId, corrected: item.correctedAt !== undefined,
      correctionSent: item.correctionDeliveredTurnId !== undefined, budget: item.budgetId ?? '',
      hold: holdValue(item.budgetId ? budget?.(session, item) : undefined),
      applied: holdValue(
        (command.kind === 'applied' && item.id === command.id) || (command.kind === 'ended' && batch?.applyOnly?.has(item.id))
          ? budget?.(session, item, true) : undefined),
      applyOnly: !!batch?.applyOnly?.has(item.id),
      runs: (item.runs ?? []).map(run => ({ id: run.id, attempt: run.attemptId ?? '', queued: run.times.queuedAt != null,
        order: order(run), timeOrder: order(run.times) })),
    })),
    turns: turns.map(turn => ({
      id: turn.id, status: turn.status, completed: Date.parse(turn.completedAt ?? '') || 0, origin: turn.recovery?.origin ?? '',
      budget: JSON.stringify(turn.budget) ?? '', budgetId: turn.budget?.budgetId ?? '',
      steers: (turn.steers ?? []).map(steer => ({ status: steer.status, ids: steer.delivery ?? [] })),
    })),
    children: (session.childResults ?? []).map(child => ({ id: child.id, delivered: !!child.deliveredTurnId, dropped: !!child.droppedAt })),
    queue: queue.map(item => ({ id: item.id, state: item.state, ids: item.delivery ?? [], text: !!item.text, files: item.attachments?.length ?? 0, order: order(item) })),
  };
}

export type SettlementInput = ReturnType<typeof settlementInput>;
interface SettlementNative {
  swDelegationAct(db: SessionDb, input: SettlementInput, save: boolean, head: string[], notice: string[], cold: string[],
    compact: string[], ids: string[], texts: string[], plan: number[]): { saved: SaveResult; changes: Settlement };
  wdAct(input: SettlementInput): Settlement;
  wdAggregate(attempts: ReturnType<typeof candidates>, recovered: boolean): DelegationStatus;
  wdRunEnd(status: DelegationStatus): RunEnd;
  wdEmptyDetail(details: { fields: Field[] }[], tool: string, usage: string, absent: boolean): string;
  wdCommandErrors(data: Field[], failed: boolean, reaped: boolean): Field[];
  wdOutputError(data: Field[]): Field[];
}
export const settlementNative = () => storeNative<SettlementNative>();

export function aggregateAttempts(attempts: DelegationAttempt[], recovered: boolean): DelegationStatus {
  return settlementNative().wdAggregate(candidates(attempts), recovered);
}

export function applySettlement(session: Session, changes: Settlement, input: SettlementInput): void {
  applySettlementRows(session, changes, input.at, input.originals, input.data);
  applyDeliveryChanges(session, changes);
}

export function changeDelivery(session: Session, input: SettlementInput): Settlement {
  const changes = settlementNative().wdAct(input);
  applySettlement(session, changes, input);
  return changes;
}
