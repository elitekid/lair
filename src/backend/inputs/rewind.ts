// Validate five branch and file rewind requests. Schemas check shape via fits and readers build results.
import * as v from 'valibot';
import { BRANCH_KINDS, type BranchInput, type BranchKind, type EngineId } from '../../shared/contracts';
import { FILE_PATH_MAX, TEXT_MAX, engineSchema, filePathOrEmptySchema, fits, idSchema, modelSchema, noNulTextSchema, optionalEffortSchema, sha256Schema, validId, type InputReaders } from './common';

type RewindInputKind = 'branch-create' | 'restore-plan' | 'restore-run' | 'restore-undo' | 'restore-trashed';

const requestNumberSchema = v.pipe(v.string(), v.regex(/^[A-Za-z0-9._-]{8,200}$/));

// Branch creation requests.
const branchCreateSchema = v.object({
  sessionId: idSchema,
  atTurnId: idSchema,
  branchKind: v.picklist(BRANCH_KINDS),
  requestId: requestNumberSchema,
  startOp: v.optional(idSchema),
  engine: v.optional(engineSchema),
  model: v.optional(modelSchema),
  effort: optionalEffortSchema,
  whole: v.optional(v.boolean()),
});

/**
 * For branch-create, prefilled text and attachments exclude first-request send. send supports only edit and regenerate.
 * Regeneration reuses the original input and rejects edits, extra instructions and attachment selections.
 */
function branchInputOk(value: unknown, kind: BranchKind): boolean {
  if (value === undefined) return true;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const input = value as { text?: unknown; attachments?: unknown; send?: unknown };
  if (input.text !== undefined && (typeof input.text !== 'string' || input.text.length > TEXT_MAX)) return false;
  if (input.attachments !== undefined && typeof input.attachments !== 'boolean') return false;
  if (input.send === undefined) return true;
  if ((kind !== 'edit' && kind !== 'regenerate' && kind !== 'compare') || input.text !== undefined || input.attachments !== undefined) return false;
  if (typeof input.send !== 'object' || input.send === null || Array.isArray(input.send)) return false;
  const send = input.send as { text?: unknown; extra?: unknown; attachmentIds?: unknown; allowMissing?: unknown; check?: unknown };
  if (send.allowMissing !== undefined && send.allowMissing !== true) return false;
  if (send.check !== undefined && send.check !== true) return false;
  if (send.text !== undefined && (typeof send.text !== 'string' || send.text.length > TEXT_MAX)) return false;
  if (send.extra !== undefined && (typeof send.extra !== 'string' || send.extra.length > TEXT_MAX)) return false;
  if (send.attachmentIds !== undefined && !(Array.isArray(send.attachmentIds) && send.attachmentIds.length <= 100
    && send.attachmentIds.every(id => validId(id)))) return false;
  // compare also reuses the input, changing only engine, model and reasoning effort.
  if ((kind === 'regenerate' || kind === 'compare') && (send.text !== undefined || send.extra !== undefined || send.attachmentIds !== undefined)) return false;
  return true;
}

// File rewind requests.
const restorePlanSchema = v.object({
  sessionId: idSchema,
  turnId: v.optional(idSchema),
  opId: v.optional(idSchema),
  applyTurnId: v.optional(idSchema),
});
const restoreRunSchema = v.object({ sessionId: idSchema, turnId: idSchema, apply: v.optional(v.literal(true)) });
const restoreUndoSchema = v.object({ sessionId: idSchema, opId: idSchema });
const restoreInputSchema = v.object({ requestId: requestNumberSchema, planHash: sha256Schema });
const overwritePathSchema = noNulTextSchema(FILE_PATH_MAX);

// Check length before entries using every to skip sparse holes instead of v.array.
function restoreInput(r: Readonly<Record<string, unknown>>): { requestId: string; planHash: string; overwrite: string[] } | undefined {
  if (!fits(restoreInputSchema, r)) return undefined;
  if (!Array.isArray(r.overwrite) || r.overwrite.length > 5000 || !r.overwrite.every(item => fits(overwritePathSchema, item))) return undefined;
  return { requestId: r.requestId as string, planHash: r.planHash as string, overwrite: r.overwrite as string[] };
}

// Accept arrays as object entries like v.object.
const restoreTrashedItemSchema = v.object({
  path: filePathOrEmptySchema,
  trashed: v.boolean(),
  unknown: v.optional(v.literal(true)),
  reason: v.optional(v.string()),
});
const restoreTrashedSchema = v.object({
  opId: idSchema,
  results: v.custom<Array<{ path: string; trashed: boolean; unknown?: true; reason?: string }>>(value => Array.isArray(value) && value.length <= 5000
    && value.every(item => fits(restoreTrashedItemSchema, item))),
});

export const REWIND_INPUTS = {
  'branch-create': r => {
    if (!fits(branchCreateSchema, r)) return undefined;
    if (!branchInputOk(r.input, r.branchKind as BranchKind)) return undefined;
    if (!(r.branchKind === 'compare' || (r.engine === undefined && r.model === undefined && r.effort === undefined))) return undefined;
    // Whole conversation copies require rewind branching and exclude composer input, first requests and rewind operation IDs.
    if (r.whole === true && (r.branchKind !== 'rewind' || r.input !== undefined || r.startOp !== undefined)) return undefined;
    const input = r.input as BranchInput | undefined;
    const send = input?.send;
    return { kind: 'branch-create', sessionId: r.sessionId as string, atTurnId: r.atTurnId as string, branchKind: r.branchKind as BranchKind, requestId: r.requestId as string,
      ...(r.whole ? { whole: true } : {}),
      ...(r.startOp !== undefined ? { startOp: r.startOp as string } : {}), ...(r.engine !== undefined ? { engine: r.engine as EngineId } : {}),
      ...(r.model !== undefined ? { model: r.model as string } : {}), ...(r.effort !== undefined ? { effort: r.effort as string | null } : {}),
      ...(input ? { input: { ...(input.text !== undefined ? { text: input.text } : {}), ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
        ...(send ? { send: { ...(send.text !== undefined ? { text: send.text } : {}), ...(send.extra !== undefined ? { extra: send.extra } : {}),
          ...(send.attachmentIds !== undefined ? { attachmentIds: send.attachmentIds } : {}),
          ...(send.allowMissing ? { allowMissing: true as const } : {}), ...(send.check ? { check: true as const } : {}) } } : {}) } } : {}) };
  },
  'restore-plan': r => {
    if (!fits(restorePlanSchema, r)) return undefined;
    if ([r.turnId, r.opId, r.applyTurnId].filter(item => item !== undefined).length !== 1) return undefined;
    return { kind: 'restore-plan', sessionId: r.sessionId as string, ...(r.turnId !== undefined ? { turnId: r.turnId as string } : r.opId !== undefined ? { opId: r.opId as string } : { applyTurnId: r.applyTurnId as string }) };
  },
  'restore-run': r => {
    if (!fits(restoreRunSchema, r)) return undefined;
    const input = restoreInput(r);
    if (!input) return undefined;
    return { kind: 'restore-run', sessionId: r.sessionId as string, turnId: r.turnId as string, ...(r.apply ? { apply: true as const } : {}), ...input };
  },
  'restore-undo': r => {
    if (!fits(restoreUndoSchema, r)) return undefined;
    const input = restoreInput(r);
    if (!input) return undefined;
    return { kind: 'restore-undo', sessionId: r.sessionId as string, opId: r.opId as string, ...input };
  },
  'restore-trashed': r => {
    if (!fits(restoreTrashedSchema, r)) return undefined;
    return { kind: 'restore-trashed', opId: r.opId as string, results: (r.results as Array<{ path: string; trashed: boolean; unknown?: true; reason?: string }>)
      .map(item => ({ path: item.path, trashed: item.trashed, ...(item.unknown && !item.trashed ? { unknown: true as const } : {}), ...(item.reason !== undefined ? { reason: item.reason.slice(0, 500).replace(/[\uD800-\uDBFF]$/, '') } : {}) })) };
  },
} satisfies InputReaders<RewindInputKind>;
