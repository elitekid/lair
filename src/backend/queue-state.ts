// Every write to Session.queue and to the fields of queued items lives here, so the queue's owner can move to the native store.
// Keep this module a leaf: import only types and constants from src/shared. Saving, notifying and deciding stay with the callers.
//
// Callers rely on two properties of each function: whether it replaces the queue array or changes it in place, and whether it
// leaves an empty array, an undefined property or no property. Other code may still hold the earlier array or item.
import type { Session } from '../shared/contracts';
import type { WireText } from '../shared/i18n/wire';
import type { QueuedRequest } from '../shared/queued-request';
import type { BudgetRef } from '../shared/request-budget';

type Holder = { queue?: QueuedRequest[] };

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
  const prior = session.queue;
  replaceOrDeleteQueue(session, result.from.map((index, i) => result.items[i] ? JSON.parse(result.items[i]) : prior![index]));
  if (result.pendingAttachments) session.pendingAttachments = JSON.parse(result.pendingAttachments);
  if (result.childResults) session.childResults = JSON.parse(result.childResults);
  if (result.recoveryEnd) {
    const turn = session.turns.find(item => item.id === result.recoveryTurnId);
    if (turn) turn.recoveryEnd = result.recoveryEnd;
    delete session.recovery;
  }
}

/** A copy of the session carrying another queue. The original stays untouched. */
export function withQueue<T extends Holder>(session: T, queue: QueuedRequest[]): T {
  return { ...session, queue };
}

/** A clone of the queue, as the override for a session copy that will change its items. */
export function queueCloneOf(session: Holder): Holder {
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

/** Remove the property if the queue is an empty array. */
export function dropEmptyQueue(session: Holder): void {
  if (session.queue && !session.queue.length) delete session.queue;
}

/** Remove the property if it holds no array. An empty array stays. */
export function dropUnsetQueue(session: Holder): void {
  if (!session.queue) delete session.queue;
}

/** Append to a new array. */
export function appendItem(session: Holder, item: QueuedRequest): void {
  session.queue = [...(session.queue ?? []), item];
}

/** Append to the current array, creating it if absent. */
export function pushItem(session: Holder, item: QueuedRequest): void {
  (session.queue ??= []).push(item);
}

/** Put items ahead of the current ones in a new array. */
export function prependItems(session: Holder, items: QueuedRequest[]): void {
  session.queue = [...items, ...(session.queue ?? [])];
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

/** Remove these item objects. The queue becomes a new array, possibly empty. */
export function removeEntries(session: Holder, entries: readonly QueuedRequest[]): void {
  session.queue = (session.queue ?? []).filter(item => !entries.includes(item));
}

/** Remove items by ID. The queue becomes a new array, possibly empty. */
export function removeIds(session: Holder, ids: ReadonlySet<string>): void {
  session.queue = (session.queue ?? []).filter(item => !ids.has(item.id));
}

/**
 * Withhold these delegation results from delivery entries and remove entries left without any. Unchanged entries keep
 * their object. The queue becomes a new array, possibly empty.
 */
export function pruneDeliveries(session: Holder, gone: ReadonlySet<string>): void {
  session.queue = session.queue!.flatMap(item => {
    if (!item.delivery) return [item];
    const left = item.delivery.filter(id => !gone.has(id));
    return left.length ? [left.length === item.delivery.length ? item : { ...item, delivery: left }] : [];
  });
}

/** Set the remaining delivery IDs of the listed item objects, removing those left with none. Other entries stay as they are. */
export function keepDeliveries(session: Holder, rests: ReadonlyMap<QueuedRequest, string[]>): void {
  session.queue = (session.queue ?? []).flatMap(item => {
    const rest = rests.get(item);
    if (!rest) return [item];
    return rest.length ? [{ ...item, delivery: rest }] : [];
  });
}

/**
 * Take announced delegation IDs out of delivery entries. An entry left without IDs stays only if it carries text or
 * attachments, then without the delivery field. Always leaves an array.
 */
export function settleDeliveries(session: Holder, ids: ReadonlySet<string>): void {
  const queue: QueuedRequest[] = [];
  for (const queued of session.queue ?? []) {
    if (!queued.delivery?.some(id => ids.has(id))) { queue.push(queued); continue; }
    const rest = queued.delivery.filter(id => !ids.has(id));
    if (rest.length) queue.push({ ...queued, delivery: rest });
    else if (queued.text || queued.attachments?.length) { const { delivery: _gone, ...keep } = queued; queue.push(keep); }
  }
  session.queue = queue;
}

/** A new queue without the item of this ID. */
export function withoutId(queue: QueuedRequest[], id: string): QueuedRequest[] {
  return queue.filter(item => item.id !== id);
}

/** A new queue with the item added first or last. */
export function withItem(queue: QueuedRequest[], item: QueuedRequest, last: boolean): QueuedRequest[] {
  return last ? [...queue, item] : [item, ...queue];
}

/** A new queue with the items of these IDs replaced by held copies marked as stopped by the child result chain limit. */
export function withChainHeld(queue: QueuedRequest[] | undefined, ids: ReadonlySet<string>, reason: string, i18n: WireText): QueuedRequest[] {
  return (queue ?? []).map(item => ids.has(item.id) ? { ...item, state: 'held' as const, heldReason: reason, heldReasonI18n: i18n, chainHeld: true as const } : item);
}

// ---- Queued items, changed in place ----

/** A copy of the item carrying other attachments. */
export function withAttachments(item: QueuedRequest, attachments: NonNullable<QueuedRequest['attachments']>): QueuedRequest {
  return { ...item, attachments };
}

/** Hold a folder or budget wait. Without a localization key drop the earlier one. */
export function holdItem(item: QueuedRequest, reason: string, reasonI18n: WireText | undefined): void {
  item.state = 'held';
  item.heldReason = reason;
  if (reasonI18n) item.heldReasonI18n = reasonI18n; else delete item.heldReasonI18n;
}

/** Return a held item to pending. */
export function releaseItem(item: QueuedRequest): void {
  item.state = 'pending';
  clearHeldReason(item);
  delete item.heldFor;
}

/** Change why a held item is held. */
export function setHeldReason(item: QueuedRequest, reason: string, reasonI18n: WireText): void {
  item.heldReason = reason;
  item.heldReasonI18n = reasonI18n;
}

export function clearHeldReason(item: QueuedRequest): void {
  delete item.heldReason;
  delete item.heldReasonI18n;
}

/** Tie a held item to the failure chain whose successful continuation releases it. */
export function holdForOrigin(item: QueuedRequest, origin: string, reason: string, reasonI18n: WireText): void {
  item.heldFor = origin;
  setHeldReason(item, reason, reasonI18n);
}

export function clearWaitingFor(item: QueuedRequest): void {
  delete item.waitingFor;
}

/** Record that the awaited resource cannot be confirmed released. Items may share one waitingFor object. */
export function setStuck(item: QueuedRequest, stuck: string): void {
  item.waitingFor!.stuck = stuck;
}

/** Attach a copy of the budget reference. */
export function setBudget(item: QueuedRequest, ref: BudgetRef): void {
  item.budget = { ...ref };
}

export function setDelivery(item: QueuedRequest, ids: string[]): void {
  item.delivery = ids;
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
