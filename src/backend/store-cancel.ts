// Values for cancelling a sent message and for withdrawing an unsent request. The judgment, the change and the
// save are one native call (native/checkpoints/store_cancel.pruv and store_cancel_save.pruv).
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { EngineId, QueuedRequest, Session, Turn } from '../shared/contracts';
import { ATTACHMENTS_PER_REQUEST } from '../shared/session-run';
import { copiedTurn, threadSlot } from '../logic/records';
import { personSent } from '../logic/send-cancel';
import type { WireText } from '../shared/i18n/wire';
import { replaceOrDeleteQueue } from './queue-state';
import { queueOf } from './live-copies';
import { SaveRows, type SaveResult, swNative } from './store-delegations';
import { storeNative, type SessionDb } from './store-native';
import { commitSessions, readDraft, refuseArchived, writeSession, type SaveState } from './store-native-save';
import { applySteerFields } from './store-steer';
import { sessionHead } from './turn-facts';
import { lazyReply, storedText, withReply } from './turn-detail';
import { applyTurnFields } from './turn-state';

interface Row { id: string; delivery: boolean; person: boolean; ids: string[] }
type Fields = { name: string; value: string }[];
type Ref = { hostId: string; requestId: string };

interface CancelPlan {
  way: number;
  /** Position of the requested instruction in turn.steers, or -1. */
  steer: number;
  /** Position of the requeued instruction in the queue, or -1. */
  item: number;
  rebuild: boolean;
  slots: { source: number; held: number; pruned: boolean; ids: string[] }[];
  held: { steer: number; fields: Fields }[];
  /** Positions in turn.steers that go back to the composer on whole-turn cancellation. */
  returned: number[];
  /** Delegation IDs whose results must be withheld. */
  canceled: string[];
}

interface CancelChanges {
  refusal: number; queue: CancelPlan; removed: boolean; head: Fields; turn: Fields; relocations: number[];
  refs: Ref[]; receipts: string[]; dropped: string[]; text: string;
}

export interface SendCancelCommand {
  /** Return an unsent request to the composer whole. Otherwise cancel a sent message. */
  withdraw: boolean;
  /** Only report whether it would be refused, changing and saving nothing. */
  judgeOnly: boolean;
  steerId?: string;
  /** Reason put on requeued instructions that the cancellation holds. Absent when withdrawing. */
  hold?: { text: string; i18n: WireText };
  /** The requested target is still the cancellable one. A requeued instruction is recognized natively. */
  current: boolean;
  capabilityOf?: (engine: EngineId) => 'message' | 'turn' | undefined;
  draft: { text: string; revision: number };
  /** Canceled usage totals including this turn. */
  usage?: Session['canceledUsage'];
  at: string;
  /** Host recording discarded request IDs. Empty without a host and for temporary chats. */
  hostId: string;
  /** Receipt rows of the request IDs that may be involved. */
  refs: Ref[];
}

export type SendCancelOutcome =
  | { refused: 'gone' | 'too-long' | 'draft' }
  | { refused?: undefined; receiptIds: string[]; canceledDelegations: string[]; dropTurns: string[] };

type CancelInput = ReturnType<typeof cancelInput>;

interface CancelNative {
  swSendCancel(db: SessionDb, input: CancelInput, save: boolean, ...rows: ReturnType<SaveRows['sessionValues']>): { saved: SaveResult; changes: CancelChanges };
}
const native = () => storeNative<CancelNative>();

function rows(session: Session): Row[] {
  return (queueOf(session) ?? []).map(item => ({ id: item.id, delivery: !!item.delivery, person: personSent(item.sentFrom), ids: item.delivery ?? [] }));
}

function engineOf(session: Session, turn: Turn): EngineId {
  return (turn.execution?.engine ?? session.engine ?? 'codex') as EngineId;
}

/** Facts for choosing the way and its queue and delegation consequences. A withdrawal has nothing to choose. */
function queueFacts(session: Session, turn: Turn, command: SendCancelCommand) {
  const { withdraw, steerId } = command;
  const { hold } = command;
  return {
    turn: turn.id, wanted: steerId ?? '', picked: steerId !== undefined,
    message: steerId !== undefined && command.capabilityOf?.(engineOf(session, turn)) === 'message', end: !!turn.engineEndId,
    reason: JSON.stringify(hold?.text) ?? '', i18n: JSON.stringify(hold?.i18n) ?? '',
    present: !withdraw && !!queueOf(session), queue: withdraw ? [] : rows(session),
    steers: (withdraw ? [] : turn.steers ?? []).map(item => ({
      id: item.id, status: item.status, snapshot: item.cut?.reply !== undefined, cutAt: item.cut?.at ?? '',
      delivery: !!item.delivery, person: personSent(item.sentFrom), attachments: !!item.attachments,
      sender: !!item.sentFrom, ai: item.sentFrom?.via === 'ai', source: !!item.requestSource,
      report: !!item.parentReport, execution: !!item.execution,
    })),
    delegations: (withdraw ? [] : session.delegations ?? []).map(item => ({ id: item.id, turn: item.turnId, created: item.createdAt ?? '' })),
  };
}

/** The target is the last turn. Of the earlier ones only the engine rewind point needs a few head values. */
function cancelInput(session: Session, turn: Turn, command: SendCancelCommand, removed: boolean) {
  const { withdraw } = command;
  const engine = engineOf(session, turn);
  const slot = threadSlot(engine, turn.execution?.account?.id);
  const binding = withdraw ? undefined : session.engineThreads?.[slot];
  const queue = withdraw ? [] : queueOf(session) ?? [];
  return {
    cancel: queueFacts(session, turn, command), withdraw, judgeOnly: command.judgeOnly, current: command.current,
    session: session.id, now: command.at, temporary: !!session.temporary, removed,
    revision: String(command.draft.revision), draft: command.draft.text, limit: ATTACHMENTS_PER_REQUEST,
    turn: storedText(turn), prompt: turn.prompt,
    steerTexts: (turn.steers ?? []).map(item => item.text), queueTexts: queue.map(item => item.text),
    entries: queue.map(item => JSON.stringify(item)),
    pending: JSON.stringify(session.pendingAttachments ?? []),
    delivered: (session.relocations ?? []).map(item => item.deliveredTurnId ?? ''),
    proposals: withdraw ? '' : JSON.stringify(session.settingsProposals) ?? '',
    usage: JSON.stringify(command.usage) ?? '', previous: session.lastCanceled?.id ?? '',
    slot, threads: binding ? JSON.stringify(session.engineThreads) : '', binding: binding ? JSON.stringify(binding) : '',
    capability: binding ? command.capabilityOf?.(engine) ?? '' : '',
    past: binding ? session.turns.slice(0, -1).map(item => ({
      id: item.id, sent: item.dispatch === 'sent', copied: copiedTurn(item),
      slot: threadSlot(engineOf(session, item), item.execution?.account?.id), end: item.engineEndId ?? '',
    })) : [],
    host: command.hostId, refs: command.refs,
  };
}

/** Put the judged queue on the live chat. turn is the one that was judged. Unchanged entries keep their object. */
function applyCancelQueue(session: Session, turn: Turn, plan: CancelPlan): void {
  if (!plan.rebuild) return;
  const held = plan.held.map(({ steer, fields }) => {
    const source = turn.steers![steer];
    return structuredClone(Object.fromEntries(fields.map(({ name, value }) => [name, value ? JSON.parse(value) : Reflect.get(source, name)]))) as unknown as QueuedRequest;
  });
  replaceOrDeleteQueue(session, plan.slots.map(slot => {
    if (slot.held >= 0) return held[slot.held];
    const item = queueOf(session)![slot.source];
    return slot.pruned ? { ...item, delivery: slot.ids } : item;
  }));
}

/** Delegation flags stay with the caller, which also stops the running ones. */
function publishCancel(session: Session, turn: Turn, changes: CancelChanges): void {
  applyCancelQueue(session, turn, changes.queue);
  applySteerFields(session, changes.head);
  for (const index of changes.relocations) delete session.relocations![index]!.deliveredTurnId;
  if (changes.removed) session.turns = session.turns.slice(0, -1);
  else if (changes.turn.length) {
    const next = { ...turn };
    applyTurnFields(next, changes.turn);
    session.turns = [...session.turns.slice(0, -1), next];
  }
}

/**
 * Judge, change and save in one transaction, then publish the changed values. The caller has checked that the
 * target is the last turn. A refusal or a failed save changes nothing.
 */
export function sendCancel(db: SessionDb, ctx: SaveState, session: Session, command: SendCancelCommand): SendCancelOutcome {
  const temporary = ctx.isTemporary(session.id);
  const removed = ctx.removed.has(session.id);
  const save = !command.judgeOnly && !temporary && !removed;
  const last = session.turns.at(-1)!;
  // A patched row must hold its answer, so read a lazy one into a copy. The live turn stays as it is.
  const turn = lazyReply(last) ? withReply(last, last.reply) as unknown as Turn : last;
  const input = cancelInput(session, turn, command, removed);
  let changes: CancelChanges | undefined;
  if (save) {
    refuseArchived(ctx, session.id);
    const values = new SaveRows();
    const view = turn === last ? session : { ...sessionHead(session), turns: [...session.turns.slice(0, -1), turn] } as Session;
    writeSession(db, ctx, view, false, undefined, values);
    const saved = commitSessions(db, ctx, values, () => {
      const result = native().swSendCancel(db, input, true, ...values.sessionValues());
      changes = result.changes;
      return result.saved;
    });
    if (saved.code === 19) return { refused: 'draft' };
  } else {
    const result = native().swSendCancel(db, input, false, ...new SaveRows().sessionValues());
    changes = result.changes;
    if (result.saved.code === 19) return { refused: 'draft' };
    if (result.saved.code !== 0) throw new Error(result.saved.message);
  }
  const done = changes!;
  if (done.refusal) return { refused: done.refusal === 2 ? 'too-long' : 'gone' };
  const outcome = { receiptIds: done.receipts, canceledDelegations: done.queue.canceled, dropTurns: done.dropped };
  if (command.judgeOnly) return outcome;
  if (temporary) {
    // Temporary chats keep their draft and receipts in the memory store only.
    if (ctx.endedTemporaryIds.has(session.id) || readDraft(db, ctx, session.id).revision !== command.draft.revision) return { refused: 'draft' };
    const withdrawn = done.refs.flatMap(ref => [command.at, ref.hostId, ref.requestId, session.id]);
    const result = swNative().swTemporaryWithdraw(ctx.temporaryDb(), [session.id, command.draft.revision.toString(), done.text], withdrawn);
    if (result.code !== 0) throw new Error(result.message);
  } else if (done.removed) {
    try { unlinkSync(join(ctx.outcomeDirectory, `${session.id}-${last.id}.json`)); } catch { /* Leftover files are harmless. */ }
  }
  publishCancel(session, turn, done);
  return outcome;
}
