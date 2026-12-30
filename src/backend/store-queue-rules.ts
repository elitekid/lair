// Values for the queue rule calls (store_queue_rules.pruv). Pruv decides; queue-state applies the answers.
import type { QueuedRequest, Session, Turn } from '../shared/contracts';
import type { WireText } from '../shared/i18n/wire';
import { applySettledQueue } from './queue-state';
import type { SaveResult, SaveRows } from './store-delegations';
import { storeNative, type SessionDb } from './store-native';

export type ChainHold = { ids: string[]; reason: string; i18n: WireText };
export type QueueRule = ({ kind: 'chain' } & ChainHold) | { kind: 'stuck'; holder: string; stuck: string };
export type SettledEntry = { index: number; shape: number; ids: string[] };

const json = (value: unknown): string => JSON.stringify(value) ?? '';

function heldRows(queue: QueuedRequest[]) {
  return queue.map(item => ({
    state: item.state, heldFor: item.heldFor ?? '', key: item.heldReasonI18n?.key ?? '',
    reason: item.heldReasonI18n ? '' : item.heldReason ?? '', delivery: !!item.delivery,
  }));
}

/** Positions of the holds of this chain that lose their schedule. legacy is the stored text of holds without a key. */
export function heldReleases(queue: QueuedRequest[] | undefined, origin: string, legacy: string): number[] {
  return queue?.length ? queueRulesNative().wrHeldReleases(heldRows(queue), origin, legacy) : [];
}

/** Positions of the delivery holds a new schedule takes over. */
export function heldWaits(queue: QueuedRequest[] | undefined, legacy: string): number[] {
  return queue?.length ? queueRulesNative().wrHeldWaits(heldRows(queue), legacy) : [];
}

export interface NextInstruction {
  queue: Array<{ id: string; user: boolean }>;
  id: string; text: string; continuation: string;
  owner: Pick<Turn, 'sentFrom' | 'noParentReport' | 'execution' | 'restartAsk'> | undefined;
  /** Why the instruction waits when a person wrote first. */
  hold: { reason: string; i18n: WireText };
}

export function placeNextInstruction(next: NextInstruction): { from: number[]; item: QueuedRequest } {
  const { owner } = next;
  const execution = owner?.execution;
  const placed = queueRulesNative().wrNextPlace({
    queue: next.queue, id: next.id, kind: owner?.restartAsk?.kind ?? '', text: json(next.text),
    created: json(new Date().toISOString()), continuation: json(next.continuation),
    sender: owner?.sentFrom ? json(owner.sentFrom) : '', quiet: !!owner?.noParentReport, pinned: !!execution?.requestScoped,
    engine: json(execution?.engine), model: json(execution?.model),
    account: execution?.account ? json(execution.account.id) : '', effort: execution?.effort ? json(execution.effort) : '',
    reason: json(next.hold.reason), i18n: json(next.hold.i18n),
  });
  return { from: placed.from, item: JSON.parse(placed.item) as QueuedRequest };
}

/** Take announced delegation IDs out of delivery entries. Always leaves an array. */
export function settleDeliveries(session: Session, ids: ReadonlySet<string>): void {
  const rows = (session.queue ?? []).map(item => ({ ids: item.delivery ?? [], text: !!item.text, files: item.attachments?.length ?? 0 }));
  applySettledQueue(session, queueRulesNative().wrSettle(rows, [...ids]));
}

/** order is store-settlement's key order helper, passed in so that handoff and run-end do not import settlement. */
export function queueRuleInput(session: Session, rule: QueueRule, order: (value: object) => string[]) {
  const chain = rule.kind === 'chain' ? rule : undefined;
  const stuck = rule.kind === 'stuck' ? rule : undefined;
  return {
    kind: rule.kind, ids: chain?.ids ?? [], holder: stuck?.holder ?? '', stuck: json(stuck?.stuck),
    reason: json(chain?.reason), i18n: json(chain?.i18n),
    headOrder: Object.keys(session).filter(key => !['turns', 'delegations', 'compactions'].includes(key)).map(key => JSON.stringify(key)),
    queue: (session.queue ?? []).map(item => ({
      id: item.id, state: item.state, waiting: !!item.waitingFor, prep: !!item.waitingFor?.prep,
      holder: item.waitingFor?.sessionId ?? '', order: order(item), waitOrder: order(item.waitingFor ?? {}),
    })),
  };
}

export type QueueRuleInput = ReturnType<typeof queueRuleInput>;

interface QueueRulesNative {
  wrHeldReleases(rows: ReturnType<typeof heldRows>, origin: string, legacy: string): number[];
  wrHeldWaits(rows: ReturnType<typeof heldRows>, legacy: string): number[];
  wrNextPlace(input: Record<string, unknown>): { from: number[]; item: string };
  wrSettle(rows: Array<{ ids: string[]; text: boolean; files: number }>, ids: string[]): SettledEntry[];
  wrHoldTargets(input: QueueRuleInput): number[];
  wrQueueSave(db: SessionDb, input: QueueRuleInput, save: boolean,
    ...rows: ReturnType<SaveRows['sessionValues']>): { saved: SaveResult; edits: number[] };
}

export const queueRulesNative = () => storeNative<QueueRulesNative>();
