import * as v from 'valibot';
import type { FileFavoriteRequest } from '../../shared/requests/file-favorites';
import { idSchema, pathTextSchema, type InputReaders } from './common';

const file = { sessionId: idSchema, path: v.pipe(pathTextSchema, v.nonEmpty(), v.check(path => !path.includes('\0'))) };
const set = v.object({ ...file, scope: v.optional(v.picklist(['session', 'project'])), on: v.boolean() });
const read = v.object({ sessionId: v.optional(idSchema), projectId: v.optional(idSchema) });
const seen = v.object(file);

export const FILE_FAVORITE_INPUTS = {
  'set-file-favorite': r => {
    const result = v.safeParse(set, r);
    if (result.success) return { kind: 'set-file-favorite', ...result.output };
  },
  'file-favorites': r => {
    const result = v.safeParse(read, r);
    if (result.success) return { kind: 'file-favorites', ...result.output };
  },
  'file-favorite-seen': r => {
    const result = v.safeParse(seen, r);
    if (result.success) return { kind: 'file-favorite-seen', ...result.output };
  },
} satisfies InputReaders<FileFavoriteRequest['kind']>;
