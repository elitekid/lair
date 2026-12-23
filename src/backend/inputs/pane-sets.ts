// Validate three pane set list requests. Schemas check shape via fits and readers build results.
// Check only string id and name, object layout, numeric auto and copy. The UI interprets layout and the handler reports overflow.
import * as v from 'valibot';
import { PANE_SETS_IMPORT_MAX } from '../../shared/pane-sets-policy';
import type { PaneSetRecord } from '../../shared/requests/pane-sets';
import { fits, plainObjectSchema, type InputReaders } from './common';

type PaneSetsInputKind = 'pane-sets-read' | 'pane-sets-save' | 'pane-sets-import';

/** Per-request set and ID count limit shared via src/shared/pane-sets-policy.ts. */
const LIST_MAX = PANE_SETS_IMPORT_MAX;
const idText = v.pipe(v.string(), v.minLength(1), v.maxLength(200));
/** Set copy field shape shared with bundle validation in transfer/schema.ts. */
export const paneSetCopySchema = v.object({ base: v.union([v.number(), v.string()]), depth: v.number() });
const recordSchema = v.object({
  id: idText,
  name: v.string(),
  layout: plainObjectSchema,
  auto: v.optional(v.number()),
  manual: v.optional(v.boolean()),
  copy: v.optional(paneSetCopySchema),
});
const saveSchema = v.object({
  upsert: v.optional(v.pipe(v.array(recordSchema), v.maxLength(LIST_MAX))),
  removed: v.optional(v.pipe(v.array(idText), v.maxLength(LIST_MAX))),
  order: v.optional(v.pipe(v.array(idText), v.maxLength(LIST_MAX))),
  revision: v.optional(v.pipe(v.number(), v.finite())),
});
const importSchema = v.object({ sets: v.pipe(v.array(recordSchema), v.maxLength(LIST_MAX)) });

/** Copy known fields only from validated records. */
function readRecord(value: unknown): PaneSetRecord {
  const r = value as Record<string, unknown>;
  return { id: r.id as string, name: r.name as string, layout: r.layout as object, ...(r.manual ? { manual: true } : {}),
    ...(r.auto !== undefined ? { auto: r.auto as number } : {}), ...(r.copy !== undefined ? { copy: r.copy as NonNullable<PaneSetRecord['copy']> } : {}) };
}

export const PANE_SETS_INPUTS = {
  'pane-sets-read': () => ({ kind: 'pane-sets-read' }),
  'pane-sets-save': r => {
    if (!fits(saveSchema, r)) return undefined;
    return { kind: 'pane-sets-save', ...(r.upsert !== undefined ? { upsert: (r.upsert as unknown[]).map(readRecord) } : {}),
      ...(r.removed !== undefined ? { removed: r.removed as string[] } : {}), ...(r.order !== undefined ? { order: r.order as string[] } : {}),
      ...(r.revision !== undefined ? { revision: r.revision as number } : {}) };
  },
  'pane-sets-import': r => {
    if (!fits(importSchema, r)) return undefined;
    return { kind: 'pane-sets-import', sets: (r.sets as unknown[]).map(readRecord) };
  },
} satisfies InputReaders<PaneSetsInputKind>;
