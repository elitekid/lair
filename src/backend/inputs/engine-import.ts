// Validate three requests for resuming external terminal engine conversations. Schemas check shape via fits and readers build results.
// Resolve source paths from IDs. Check only the shape of the proposed working folder here and leave validation to the handler.
import * as v from 'valibot';
import { absolutePathSchema, accountSchema, fits, type InputReaders } from './common';

type EngineImportInputKind = 'engine-import-sources' | 'engine-import-list' | 'engine-import-open';

const sourceSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(80));
const threadSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(200), v.regex(/^[\w.-]+$/));
const listSchema = v.object({ source: sourceSchema, folder: absolutePathSchema });
const openSchema = v.object({
  source: sourceSchema, folder: absolutePathSchema, thread: threadSchema, mode: v.picklist(['fork', 'same']),
  targetAccount: v.optional(accountSchema),
});

export const ENGINE_IMPORT_INPUTS = {
  'engine-import-sources': () => ({ kind: 'engine-import-sources' }),
  'engine-import-list': r => {
    if (!fits(listSchema, { source: r.source, folder: r.folder })) return undefined;
    return { kind: 'engine-import-list', source: r.source as string, folder: r.folder as string };
  },
  'engine-import-open': r => {
    if (!fits(openSchema, { source: r.source, folder: r.folder, thread: r.thread, mode: r.mode, targetAccount: r.targetAccount })) return undefined;
    return { kind: 'engine-import-open', source: r.source as string, folder: r.folder as string, thread: r.thread as string, mode: r.mode as 'fork' | 'same',
      ...(r.targetAccount !== undefined ? { targetAccount: r.targetAccount as string } : {}) };
  },
} satisfies InputReaders<EngineImportInputKind>;
