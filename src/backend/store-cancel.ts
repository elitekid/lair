// Native connector for the queue rules of sent message cancellation (native/checkpoints/store_cancel.pruv).
// The judgment reads memory only and writes nothing. The caller saves the result in its own transaction.
import type { EngineId, QueuedRequest, Session, Turn } from '../shared/contracts';
import { personSent } from '../logic/send-cancel';
import { replaceOrDeleteQueue } from './queue-state';
import { stoppedHold } from './run-end';
import type { RewindCapability } from './send-cancel';
import { storeNative } from './store-native';

export const CANCEL_GONE = 0, CANCEL_TURN = 1, CANCEL_QUEUED = 2, CANCEL_CUT = 3, CANCEL_UNCONFIRMED = 4;

interface Row { id: string; delivery: boolean; person: boolean; ids: string[] }

export interface CancelPlan {
  way: number;
  /** Position of the requested instruction in turn.steers, or -1. */
  steer: number;
  /** Position of the requeued instruction in the queue, or -1. */
  item: number;
  rebuild: boolean;
  slots: { source: number; held: number; pruned: boolean; ids: string[] }[];
  held: { steer: number; fields: { name: string; value: string }[] }[];
  /** Positions in turn.steers that go back to the composer on whole-turn cancellation. */
  returned: number[];
  /** Delegation IDs whose results must be withheld. */
  canceled: string[];
}

interface CancelNative {
  wxCancelQueue(input: {
    turn: string; wanted: string; picked: boolean; message: boolean; end: boolean; reason: string; i18n: string;
    present: boolean; queue: Row[];
    steers: { id: string; status: string; snapshot: boolean; cutAt: string; delivery: boolean; person: boolean;
      attachments: boolean; sender: boolean; ai: boolean; source: boolean; report: boolean; execution: boolean }[];
    delegations: { id: string; turn: string; created: string }[];
  }): CancelPlan;
  wxRequeued(wanted: string, steers: string[], queue: Row[]): boolean;
}
const native = () => storeNative<CancelNative>();

function rows(session: Session): Row[] {
  return (session.queue ?? []).map(item => ({ id: item.id, delivery: !!item.delivery, person: personSent(item.sentFrom), ids: item.delivery ?? [] }));
}

/** Choose the cancellation way and every queue and delegation consequence of it. */
export function judgeCancel(session: Session, turn: Turn, steerId: string | undefined, capabilityOf: RewindCapability): CancelPlan {
  const hold = stoppedHold();
  const engine = (turn.execution?.engine ?? session.engine ?? 'codex') as EngineId;
  return native().wxCancelQueue({
    turn: turn.id, wanted: steerId ?? '', picked: steerId !== undefined,
    message: steerId !== undefined && capabilityOf(engine) === 'message', end: !!turn.engineEndId,
    reason: JSON.stringify(hold.text), i18n: JSON.stringify(hold.i18n),
    present: !!session.queue, queue: rows(session),
    steers: (turn.steers ?? []).map(item => ({
      id: item.id, status: item.status, snapshot: item.cut?.reply !== undefined, cutAt: item.cut?.at ?? '',
      delivery: !!item.delivery, person: personSent(item.sentFrom), attachments: !!item.attachments,
      sender: !!item.sentFrom, ai: item.sentFrom?.via === 'ai', source: !!item.requestSource,
      report: !!item.parentReport, execution: !!item.execution,
    })),
    delegations: (session.delegations ?? []).map(item => ({ id: item.id, turn: item.turnId, created: item.createdAt ?? '' })),
  });
}

/** Whether an instruction that left turn.steers still waits in the queue as the person's own. */
export function cancelRequeued(session: Session, turn: Turn, steerId: string): boolean {
  return native().wxRequeued(steerId, (turn.steers ?? []).map(item => item.id), rows(session));
}

/** Put the judged queue on the plan clone. turn is the one that was judged. Unchanged entries keep their object. */
export function applyCancelQueue(next: Session, turn: Turn, plan: CancelPlan): void {
  if (!plan.rebuild) return;
  const held = plan.held.map(({ steer, fields }) => {
    const source = turn.steers![steer];
    return structuredClone(Object.fromEntries(fields.map(({ name, value }) => [name, value ? JSON.parse(value) : Reflect.get(source, name)]))) as unknown as QueuedRequest;
  });
  replaceOrDeleteQueue(next, plan.slots.map(slot => {
    if (slot.held >= 0) return held[slot.held];
    const item = next.queue![slot.source];
    return slot.pruned ? { ...item, delivery: slot.ids } : item;
  }));
}
