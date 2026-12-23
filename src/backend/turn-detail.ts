import type { Session, Turn } from '../shared/contracts';

/** Marker for a turn loaded as a skeleton. This ordinary property survives spread, structuredClone and JSON round trips. Absent from shared Turn. */
export const DEFERRED_DETAIL_KEY = 'deferredDetail';

/** Raw turn row address in the turns table (turns.session_id, turns.position and turns.id at read time). */
export interface DeferredDetail { sessionId: string; turnId: string; position: number }

export function lazyReply(turn: Turn): PropertyDescriptor | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(turn, 'reply');
  return descriptor?.get ? descriptor : undefined;
}

/** Compare in index key order without touching the reply, or supply raw text for copying. */
export function withReply(turn: Turn, reply: unknown): Record<string, unknown> {
  const source = turn as unknown as Record<string, unknown>;
  return Object.fromEntries(Object.keys(source).map(key => [key, key === 'reply' ? reply : source[key]]));
}

/**
 * Chat copy for full saves. structuredClone alone materializes old reply getters, causing storage to rewrite all those request rows as changed.
 * Preserve unread replies as getters reading through the original turn. Use store.copyForSave where the store is available.
 */
export function copySession(session: Session): Session {
  const lazy = new Map<number, Turn>();
  const turns = session.turns.map((turn, position) => {
    if (!deferredOf(turn) || !lazyReply(turn)) return turn;
    lazy.set(position, turn);
    return withReply(turn, null) as unknown as Turn;
  });
  const copy = structuredClone({ ...session, turns });
  for (const [position, original] of lazy) {
    Object.defineProperty(copy.turns[position], 'reply', {
      enumerable: true, configurable: true,
      get: () => original.reply,
      set(reply: string) { Object.defineProperty(this, 'reply', { value: reply, enumerable: true, configurable: true, writable: true }); },
    });
  }
  return copy;
}

export function deferredOf(turn: Turn): DeferredDetail | undefined {
  const mark = (turn as unknown as Record<string, unknown>)[DEFERRED_DETAIL_KEY];
  return mark === undefined ? undefined : mark as DeferredDetail;
}

export function markDeferred(turn: Turn, sessionId: string, turnId: string, position: number): void {
  (turn as unknown as Record<string, unknown>)[DEFERRED_DETAIL_KEY] = { sessionId, turnId, position };
}

export function clearDeferred(turn: Turn): void {
  delete (turn as unknown as Record<string, unknown>)[DEFERRED_DETAIL_KEY];
}

/** Turn text for storage. Omit the nonpersistent marker while preserving key order. */
export function storedText(turn: Turn): string {
  if (deferredOf(turn) === undefined) return JSON.stringify(turn);
  const { [DEFERRED_DETAIL_KEY]: _mark, ...rest } = turn as unknown as Record<string, unknown>;
  return JSON.stringify(rest);
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Merge three sidecar fields into the skeleton text. If supplied, mutate the already parsed skeleton directly.
 * Add only present fields. Append activity and approvals to the object and delivery.text to delivery if it is an object. */
export function joinStored(skeletonText: string, detailText: string, skeleton: unknown = JSON.parse(skeletonText)): string {
  const detail = JSON.parse(detailText) as unknown;
  if (!plainObject(skeleton) || !plainObject(detail)) return skeletonText;
  for (const key of ['activity', 'approvals']) if (key in detail) { delete skeleton[key]; skeleton[key] = detail[key]; }
  if (plainObject(detail.delivery) && 'text' in detail.delivery && plainObject(skeleton.delivery)) {
    delete skeleton.delivery.text;
    skeleton.delivery.text = detail.delivery.text;
  }
  return JSON.stringify(skeleton);
}

/** Split a stored turn into skeleton text without the marker or three fields and a sidecar containing only those fields. Use '{}' if absent. */
export function splitStored(turn: Turn): { skeleton: string; detail: string } {
  const { [DEFERRED_DETAIL_KEY]: _mark, ...rest } = turn as unknown as Record<string, unknown>;
  const detail: Record<string, unknown> = {};
  for (const key of ['activity', 'approvals']) if (key in rest) { detail[key] = rest[key]; delete rest[key]; }
  if (plainObject(rest.delivery) && 'text' in rest.delivery) {
    const { text, ...others } = rest.delivery;
    detail.delivery = { text };
    rest.delivery = others;
  }
  return { skeleton: JSON.stringify(rest), detail: JSON.stringify(detail) };
}
