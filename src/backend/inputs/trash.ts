// Check the shape of the trash requests.
import * as v from 'valibot';
import { TRASH_KEEP_DAYS, TRASH_PURGE_MAX, type TrashRequest } from '../../shared/requests/trash';
import { fits, idSchema, sessionSchema, type InputReaders } from './common';

const purgeSchema = v.object({ sessionIds: v.pipe(v.array(idSchema), v.minLength(1), v.maxLength(TRASH_PURGE_MAX)) });
const keepSchema = v.object({ days: v.nullable(v.picklist(TRASH_KEEP_DAYS)) });

export const TRASH_INPUTS = {
  'undo-delete-session': r => fits(sessionSchema, r) ? { kind: 'undo-delete-session', sessionId: r.sessionId as string } : undefined,
  'read-trash': () => ({ kind: 'read-trash' }),
  'purge-trash': r => fits(purgeSchema, r) ? { kind: 'purge-trash', sessionIds: r.sessionIds as string[] } : undefined,
  'set-trash-keep': r => fits(keepSchema, r) ? { kind: 'set-trash-keep', days: r.days as number | null } : undefined,
} satisfies InputReaders<TrashRequest['kind']>;
