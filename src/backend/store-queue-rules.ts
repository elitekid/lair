// Values for the queue rule calls (store_queue_rules.pruv). Pruv judges and updates the queue.
import { liveCall, checkLive, putLive, settleLive } from './store-live';
import type { PendingRecovery, QueuedRequest, Session, Turn } from '../shared/contracts';
import type { WireText } from '../shared/i18n/wire';
import type { SaveResult, SaveRows } from './store-delegations';
import { storeNative, type SessionDb } from './store-native';
import { queueOf } from './live-copies';

export type ChainHold = { ids: string[]; reason: string; i18n: WireText };
export type QueueRule = ({ kind: 'chain' } & ChainHold) | { kind: 'stuck'; holder: string; stuck: string };

const json = (value: unknown): string => JSON.stringify(value) ?? '';

function heldRows(queue: QueuedRequest[]) {
  return queue.map(item => ({
    state: item.state, heldFor: item.heldFor ?? '', key: item.heldReasonI18n?.key ?? '',
    reason: item.heldReasonI18n ? '' : item.heldReason ?? '', delivery: !!item.delivery,
  }));
}

export interface RecoveryHold {
  waiting: boolean; origin: string; legacy: string; reason: string; i18n: WireText;
}

export function saveRecovery(db: SessionDb, session: Session, recovery: PendingRecovery | undefined,
  hold: RecoveryHold | undefined, save: () => void): void {
  const { id } = session;
  let keep = false;
  try {
    const queue = hold && queueOf(session);
    if (hold && queue?.length) {
      const result = liveCall(id, () => queueRulesNative().wrLiveHeld(db, id, heldRows(queue),
        hold.waiting, hold.origin, hold.legacy, json(hold.reason), json(hold.i18n), true));
      checkLive(result.code);
    }
    putLive(db, id, { recovery });
    save();
    keep = true;
  } finally {
    settleLive(db, id, keep);
  }
}

export interface NextInstruction {
  queue: Array<{ id: string; user: boolean }>;
  id: string; text: string; continuation: string;
  owner: Pick<Turn, 'sentFrom' | 'noParentReport' | 'execution' | 'restartAsk'> | undefined;
  /** Why the instruction waits when a person wrote first. */
  hold: { reason: string; i18n: WireText };
}

/** What wr_next_place reads to place the next instruction. */
export function nextValues(next: NextInstruction) {
  const { owner } = next;
  const execution = owner?.execution;
  return {
    queue: next.queue, id: next.id, kind: owner?.restartAsk?.kind ?? '', text: json(next.text),
    created: json(new Date().toISOString()), continuation: json(next.continuation),
    sender: owner?.sentFrom ? json(owner.sentFrom) : '', quiet: !!owner?.noParentReport, pinned: !!execution?.requestScoped,
    engine: json(execution?.engine), model: json(execution?.model),
    account: execution?.account ? json(execution.account.id) : '', effort: execution?.effort ? json(execution.effort) : '',
    reason: json(next.hold.reason), i18n: json(next.hold.i18n),
  };
}

/** What wr_settle reads to take announced delegation IDs out of delivery entries. */
export function settleRows(queue: QueuedRequest[]) {
  return queue.map(item => ({ ids: item.delivery ?? [], text: !!item.text, files: item.attachments?.length ?? 0 }));
}

// A restart settles deliveries inside wnNextSave. Only standalone cleanup uses this call.
export function settleDeliveryQueue(db: SessionDb, session: Session, ids: string[]): boolean {
  const queue = queueOf(session);
  if (!queue?.length || !ids.length) return false;
  const result = liveCall(session.id, () => queueRulesNative().wrLiveSettle(db, session.id, settleRows(queue), ids));
  checkLive(result.code);
  return result.changed;
}

/** order is store-settlement's key order helper, passed in so that handoff and run-end do not import settlement. */
export function queueRuleInput(session: Session, rule: QueueRule, order: (value: object) => string[]) {
  const chain = rule.kind === 'chain' ? rule : undefined;
  const stuck = rule.kind === 'stuck' ? rule : undefined;
  return {
    kind: rule.kind, ids: chain?.ids ?? [], holder: stuck?.holder ?? '', stuck: json(stuck?.stuck),
    reason: json(chain?.reason), i18n: json(chain?.i18n),
    headOrder: [] as string[],
    queue: (queueOf(session) ?? []).map(item => ({
      id: item.id, state: item.state, waiting: !!item.waitingFor, prep: !!item.waitingFor?.prep,
      holder: item.waitingFor?.sessionId ?? '', order: order(item), waitOrder: order(item.waitingFor ?? {}),
    })),
  };
}

export type QueueRuleInput = ReturnType<typeof queueRuleInput>;

interface QueueRulesNative {
  wrLiveHeld(db: SessionDb, id: string, rows: ReturnType<typeof heldRows>, waiting: boolean, origin: string,
    legacy: string, reason: string, i18n: string, stage: boolean): { code: number; changed: boolean };
  wrLiveSettle(db: SessionDb, id: string, rows: ReturnType<typeof settleRows>, ids: string[]): { code: number; changed: boolean };
  wrHoldTargets(input: QueueRuleInput): number[];
  wrQueueSave(db: SessionDb, input: QueueRuleInput, save: boolean,
    ...rows: ReturnType<SaveRows['sessionValues']>): { saved: SaveResult; edits: number[] };
}

export const queueRulesNative = () => storeNative<QueueRulesNative>();
