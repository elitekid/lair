// Every write to Session.queue and to the fields of queued items lives here, so the queue's owner can move to the native store.
// Writes to Session.childResults and Session.recovery live here for the same reason.
// Keep this module a leaf: import only types and constants from src/shared, turn writes and live-copies. Saving, notifying and
// deciding stay with the callers.
//
// Callers rely on two properties of each function: whether it replaces the queue array or changes it in place, and whether it
// leaves an empty array, an undefined property or no property. Other code may still hold the earlier array or item.
import type { ChildResult, PendingRecovery, Session } from '../shared/contracts';
import type { WireText } from '../shared/i18n/wire';
import type { QueuedRequest } from '../shared/queued-request';
import { setRecoveryEnd } from './turn-state';
import { queueOf, recoveryOf } from './live-copies';
import type { BudgetRef } from '../shared/request-budget';

// The service takes the readers from here together with the writers.
export { queueOf, recoveryOf };

type Holder = { queue?: QueuedRequest[] };
type ChildHolder = { childResults?: ChildResult[] };
type RecoveryHolder = { recovery?: PendingRecovery };

// ---- Child results ----

/** Replace the list with one the caller built. An absent list leaves an undefined property. */
export function setChildResults(session: ChildHolder, results: ChildResult[] | undefined): void {
  session.childResults = results;
}

/** Change one entry of the current list in place. */
export function editChildResult(session: ChildHolder, index: number, edit: (child: ChildResult) => void): void {
  edit(session.childResults![index]!);
}

// ---- The scheduled recovery ----

/** Store the caller's object itself. */
export function setPendingRecovery(session: RecoveryHolder, pending: PendingRecovery): void {
  session.recovery = pending;
}

export function removePendingRecovery(session: RecoveryHolder): void {
  delete session.recovery;
}

/** Change the due time of the current object in place. */
export function setPendingDueAt(session: RecoveryHolder, dueAt: string): void {
  session.recovery!.dueAt = dueAt;
}

// ---- The queue ----

/** Replace the queue with an array the caller built. */
export function replaceQueue(session: Holder, queue: QueuedRequest[]): void {
  session.queue = queue;
}

/** Replace the queue, removing the property when nothing is left. */
export function replaceOrDeleteQueue(session: Holder, queue: QueuedRequest[]): void {
  if (queue.length) session.queue = queue; else delete session.queue;
}

/** A source refers to the current queue, a step to the retained chain.
 * Reuse untouched entries and preserve undefined properties of restored items. */
export function applySteerQueue(session: Holder, slots: {
  source: number; step: number; fields: { name: string; value: string }[]; delivery: boolean; ids: string[];
}[], steps: { original: Partial<QueuedRequest> }[] = []): void {
  const queue = slots.map(slot => {
    const item = slot.source >= 0 ? session.queue![slot.source] : { ...steps[slot.step].original } as QueuedRequest;
    for (const field of slot.fields) Reflect.set(item, field.name, JSON.parse(field.value));
    return slot.delivery ? { ...item, delivery: slot.ids } : item;
  });
  replaceOrDeleteQueue(session, queue);
}

/** Publish only a committed queue delta. Retain live objects for every unchanged entry. */
export function applyQueueResult(session: Session, result: {
  from: number[]; items: string[]; pendingAttachments: string; childResults: string;
  recoveryTurnId: string; recoveryEnd: 'cancelled' | '';
}): void {
  const prior = queueOf(session);
  replaceOrDeleteQueue(session, result.from.map((index, i) => result.items[i] ? JSON.parse(result.items[i]) : prior![index]));
  if (result.pendingAttachments) session.pendingAttachments = JSON.parse(result.pendingAttachments);
  if (result.childResults) setChildResults(session, JSON.parse(result.childResults));
  if (result.recoveryEnd) {
    const turn = session.turns.find(item => item.id === result.recoveryTurnId);
    if (turn) setRecoveryEnd(turn, result.recoveryEnd);
    removePendingRecovery(session);
  }
}

/** A clone of the queue, as the override for a session copy that will change its items. */
function queueCloneOf(session: Holder): Holder {
  return { queue: structuredClone(session.queue) };
}

/** Publish another copy's queue by sharing the same array. */
export function shareQueue(target: Holder, source: Holder): void {
  target.queue = source.queue;
}

/** Publish a clone of another copy's queue. An absent source queue leaves an undefined property. */
export function publishQueueClone(target: Holder, source: Holder): void {
  target.queue = structuredClone(source.queue);
}

/** Remove the property if it holds no array. An empty array stays. */
export function dropUnsetQueue(session: Holder): void {
  if (!session.queue) delete session.queue;
}

/** Append to the current array, creating it if absent. */
export function pushItem(session: Holder, item: QueuedRequest): void {
  (session.queue ??= []).push(item);
}

/** Overwrite one position of the current array. */
export function setItemAt(session: Holder, index: number, item: QueuedRequest): void {
  session.queue![index] = item;
}

/** Keep only these positions, in the given order, removing the property when none are given. */
export function keepItemsAt(session: Holder, indexes: readonly number[]): void {
  if (indexes.length) session.queue = indexes.map(index => session.queue![index]!);
  else delete session.queue;
}

/**
 * Apply judged delivery removals (store-queue-rules.ts). Shape 0 keeps the entry object, 1 narrows its IDs and 2 removes
 * the delivery field. Unlisted entries go. Always leaves an array.
 */
export function applySettledQueue(session: Holder, rows: readonly { index: number; shape: number; ids: string[] }[]): void {
  const prior = session.queue ?? [];
  session.queue = rows.map(({ index, shape, ids }) => {
    const item = prior[index]!;
    if (shape === 0) return item;
    if (shape === 1) return { ...item, delivery: ids };
    const { delivery: _gone, ...keep } = item;
    return keep;
  });
}

/** A new queue in the judged order. -1 stands for the new item. */
export function placedQueue(queue: QueuedRequest[], from: readonly number[], item: QueuedRequest): QueuedRequest[] {
  return from.map(index => index < 0 ? item : queue[index]!);
}

/** Replace the judged positions with held copies marked as stopped by the child result chain limit, in a new array. */
export function applyChainHold(session: Holder, edits: readonly number[], reason: string, i18n: WireText): void {
  const held = new Set(edits);
  session.queue = (session.queue ?? []).map((item, index) => held.has(index) ? { ...item, state: 'held' as const, heldReason: reason, heldReasonI18n: i18n, chainHeld: true as const } : item);
}

/** Publish the judged stuck reasons on a clone of the queue. */
export function applyStuck(session: Holder, edits: readonly number[], stuck: string): void {
  const next = queueCloneOf(session);
  for (const index of edits) setStuck(next.queue![index]!, stuck);
  shareQueue(session, next);
}

// ---- Queued items, changed in place ----

/** A copy of the item carrying other attachments. */
export function withAttachments(item: QueuedRequest, attachments: NonNullable<QueuedRequest['attachments']>): QueuedRequest {
  return { ...item, attachments };
}

/** Change why a held item is held. */
export function setHeldReason(item: QueuedRequest, reason: string, reasonI18n: WireText): void {
  item.heldReason = reason;
  item.heldReasonI18n = reasonI18n;
}

/** Tie a held item to the failure chain whose successful continuation releases it. */
export function holdForOrigin(item: QueuedRequest, origin: string, reason: string, reasonI18n: WireText): void {
  item.heldFor = origin;
  setHeldReason(item, reason, reasonI18n);
}

/** Record that the awaited resource cannot be confirmed released. Items may share one waitingFor object. */
function setStuck(item: QueuedRequest, stuck: string): void {
  item.waitingFor!.stuck = stuck;
}

/** Holds edit existing entries. New deliveries replace the array and retain earlier objects. */
export function applyDeliveryChanges(session: Holder, changes: {
  edits: { index: number; fields: { name: string; value: string }[] }[]; additions: string[];
}): void {
  for (const { index, fields } of changes.edits) {
    const entry = session.queue![index] as unknown as Record<string, unknown>;
    for (const { name, value } of fields) {
      if (value) entry[name] = JSON.parse(value);
      else delete entry[name];
    }
  }
  if (changes.additions.length) session.queue = [...(session.queue ?? []), ...changes.additions.map(value => JSON.parse(value))];
}

/** Edits address the original positions. Folder waits publish a detached
 * queue while appending during a run retains existing item identities. */
export function applyAdmissionQueue(session: Holder, changes: {
  from: number[]; edits: { index: number; fields: { name: string; value: string }[] }[];
}, item: QueuedRequest | undefined, clone: boolean): void {
  const source = clone ? queueCloneOf(session) : session;
  applyDeliveryChanges(source, { edits: changes.edits, additions: [] });
  replaceOrDeleteQueue(session, changes.from.map(index => index < 0 ? item! : source.queue![index]));
}

/** Holds and releases publish a detached queue. Pruning retains the surviving objects. */
export function applyQueueFlow(session: Session, changes: {
  from: number[]; edits: number[]; fields: { name: string; value: string }[];
}): void {
  if (!changes.edits.length) return keepItemsAt(session, changes.from);
  const next = queueCloneOf(session);
  applyDeliveryChanges(next, {
    edits: changes.edits.map(index => ({ index, fields: changes.fields })), additions: [],
  });
  shareQueue(session, next);
}
