// Validate 12 conversation list, queue, read status and deletion requests. Schemas check shape via fits and readers build results.
import * as v from 'valibot';
import { readRecordScope } from '../session-record-view';
import { TEXT_MAX, fits, idSchema, sessionSchema, type InputReaders } from './common';

type SessionListInputKind = 'snapshot' | 'queue-edit' | 'queue-cancel' | 'queue-send' | 'queue-resume' | 'queue-clear' | 'mark-seen'
  | 'mark-all-seen' | 'delete-session' | 'undo-delete-session' | 'end-temporary';

const snapshotSchema = v.object({
  sessionId: v.optional(idSchema),
  turnLimit: v.optional(v.custom<number>(value => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 100_000)),
});
const queueEditSchema = v.object({ sessionId: idSchema, itemId: idSchema, text: v.pipe(v.string(), v.maxLength(TEXT_MAX)) });
const queueItemSchema = v.object({ sessionId: idSchema, itemId: idSchema });
const markSeenSchema = v.object({
  sessionId: idSchema,
  through: v.pipe(v.string(), v.maxLength(40), v.check(value => Number.isFinite(Date.parse(value)))),
});
const endTemporarySchema = v.object({ sessionId: idSchema, stop: v.optional(v.literal(true)) });

export const SESSION_LIST_INPUTS = {
  'snapshot': r => {
    if (!fits(snapshotSchema, r)) return undefined;
    const recordScope = readRecordScope(r.recordScope);
    return { kind: 'snapshot', ...(r.sessionId ? { sessionId: r.sessionId as string } : {}), ...(r.turnLimit ? { turnLimit: r.turnLimit as number } : {}),
      // Delegation and compaction ranges accept 'view' or a preceding segment object. Treat other values as omitted.
      ...(recordScope ? { recordScope } : {}) };
  },
  'queue-edit': r => {
    if (!fits(queueEditSchema, r)) return undefined;
    return { kind: 'queue-edit', sessionId: r.sessionId as string, itemId: r.itemId as string, text: r.text as string };
  },
  'queue-cancel': r => {
    if (!fits(queueItemSchema, r)) return undefined;
    return { kind: r.kind as 'queue-cancel', sessionId: r.sessionId as string, itemId: r.itemId as string };
  },
  'queue-send': r => {
    if (!fits(queueItemSchema, r)) return undefined;
    return { kind: r.kind as 'queue-send', sessionId: r.sessionId as string, itemId: r.itemId as string };
  },
  'queue-resume': r => {
    if (!fits(sessionSchema, r)) return undefined;
    return { kind: r.kind as 'queue-resume', sessionId: r.sessionId as string };
  },
  'queue-clear': r => {
    if (!fits(sessionSchema, r)) return undefined;
    return { kind: r.kind as 'queue-clear', sessionId: r.sessionId as string };
  },
  'mark-seen': r => {
    if (!fits(markSeenSchema, r)) return undefined;
    return { kind: 'mark-seen', sessionId: r.sessionId as string, through: r.through as string };
  },
  'mark-all-seen': () => ({ kind: 'mark-all-seen' }),
  'delete-session': r => {
    if (!fits(sessionSchema, r)) return undefined;
    return { kind: 'delete-session', sessionId: r.sessionId as string };
  },
  'undo-delete-session': r => {
    if (!fits(sessionSchema, r)) return undefined;
    return { kind: 'undo-delete-session', sessionId: r.sessionId as string };
  },
  'end-temporary': r => {
    if (!fits(endTemporarySchema, r)) return undefined;
    return { kind: 'end-temporary', sessionId: r.sessionId as string, ...(r.stop ? { stop: true as const } : {}) };
  },
} satisfies InputReaders<SessionListInputKind>;
