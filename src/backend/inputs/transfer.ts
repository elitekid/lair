import * as v from 'valibot';
import { PANE_SETS_MAX } from '../../shared/pane-sets-policy';
import type { TransferRequest } from '../../shared/requests/transfer';
import { FOLDER_ENTRIES_MAX, idSchema } from '../transfer/schema';
import { PATH_MAX } from '../input-limits';
import { fits, type InputReaders } from './common';

const path = v.pipe(v.string(), v.minLength(1), v.maxLength(PATH_MAX));
const selection = v.variant('kind', [
  v.object({ kind: v.literal('notes'), ids: v.union([v.literal('all'), v.pipe(v.array(idSchema), v.maxLength(10000))]) }),
  v.object({ kind: v.literal('boards'), boardId: idSchema, cardIds: v.optional(v.pipe(v.array(idSchema), v.maxLength(10000))) }),
  v.object({ kind: v.literal('folder'), path, include: v.optional(v.pipe(v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(1024))), v.maxLength(10000))), git: v.boolean(), exportId: v.optional(idSchema) }),
  v.object({ kind: v.literal('sessions'), ids: v.pipe(v.array(idSchema), v.minLength(1), v.maxLength(10000)), withChildren: v.optional(v.boolean()) }),
  // Limits match registration caps (64 skills, 32 MCP servers). The handler checks directory contents (SKILL.md and skills folders).
  v.object({ kind: v.literal('skills'), folders: v.pipe(v.array(path), v.minLength(1), v.maxLength(64)) }),
  v.object({ kind: v.literal('mcp'), ids: v.pipe(v.array(idSchema), v.minLength(1), v.maxLength(32)) }),
  v.object({ kind: v.literal('pane-sets'), ids: v.pipe(v.array(idSchema), v.minLength(1), v.maxLength(PANE_SETS_MAX)) }),
]);
const choices = v.pipe(v.array(v.object({ key: v.pipe(v.string(), v.maxLength(500)), choice: v.picklist(['create', 'copy', 'skip', 'overwrite', 'append']) })), v.maxLength(FOLDER_ENTRIES_MAX));
const target = (r: Record<string, unknown>) => (r.target === undefined ? {} : { target: r.target as string });
export const TRANSFER_INPUTS: InputReaders<TransferRequest['kind']> = {
  'transfer-export': r => fits(v.object({ selection }), r) ? { kind: 'transfer-export', selection: r.selection as Extract<TransferRequest, { kind: 'transfer-export' }>['selection'] } : undefined,
  'transfer-inspect': r => fits(v.object({ packageId: idSchema, target: v.optional(path) }), r) ? { kind: 'transfer-inspect', packageId: r.packageId as string, ...target(r) } : undefined,
  'transfer-discard': r => fits(v.object({ packageId: idSchema, side: v.picklist(['in', 'out']) }), r) ? { kind: 'transfer-discard', packageId: r.packageId as string, side: r.side as 'in' | 'out' } : undefined,
  'transfer-export-cancel': r => fits(v.object({ exportId: idSchema }), r) ? { kind: 'transfer-export-cancel', exportId: r.exportId as string } : undefined,
  'transfer-undo': r => fits(v.object({ undoId: idSchema }), r) ? { kind: 'transfer-undo', undoId: r.undoId as string } : undefined,
  'transfer-skill-candidates': r => fits(v.object({ query: v.optional(v.pipe(v.string(), v.maxLength(PATH_MAX))) }), r)
    ? { kind: 'transfer-skill-candidates', ...(r.query === undefined ? {} : { query: r.query as string }) } : undefined,
  // projectTarget is a destination project ID or 'none'. Both fit idSchema. The handler rejects unknown IDs.
  'transfer-apply': r => fits(v.object({ packageId: idSchema, choices, confirmed: v.literal(true), boardTarget: v.optional(idSchema), projectTarget: v.optional(idSchema), target: v.optional(path) }), r)
    ? { kind: 'transfer-apply', packageId: r.packageId as string, choices: r.choices as Extract<TransferRequest, { kind: 'transfer-apply' }>['choices'], confirmed: true,
      ...(r.boardTarget === undefined ? {} : { boardTarget: r.boardTarget as string }), ...(r.projectTarget === undefined ? {} : { projectTarget: r.projectTarget as string }), ...target(r) } : undefined,
};
