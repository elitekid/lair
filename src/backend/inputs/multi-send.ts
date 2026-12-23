// Validate multi-conversation sends. Schemas check shape via fits and readers build results.
// Each destination's normal send validation enforces text length.
import * as v from 'valibot';
import { isAbsolute } from 'node:path';
import type { MultiSendTarget } from '../../shared/requests/multi-send';
import { BUDGET_SIZES } from '../../shared/request-budget';
import { ATTACHMENTS_PER_REQUEST, PANES_MAX } from '../../shared/session-run';
import { FILE_PATH_MAX, fits, idSchema, validId, type InputReaders } from './common';

const stageSchema = v.object({ stageId: idSchema });
const addSchema = v.object({
  stageId: idSchema,
  paths: v.custom<string[]>(value => Array.isArray(value) && value.length >= 1 && value.length <= ATTACHMENTS_PER_REQUEST
    && value.every(path => typeof path === 'string' && path.length <= FILE_PATH_MAX && isAbsolute(path))),
});
const removeSchema = v.object({ stageId: idSchema, attachmentId: idSchema });
const targetSchema = v.object({ sessionId: idSchema, requestId: idSchema, budgetSize: v.optional(v.picklist(BUDGET_SIZES)), terminal: v.optional(v.literal(true)) });
const sendSchema = v.object({
  stageId: v.optional(idSchema),
  text: v.string(),
  targets: v.custom<unknown[]>(value => Array.isArray(value) && value.length >= 1 && value.length <= PANES_MAX
    && value.every(item => fits(targetSchema, item)) && new Set(value.map(item => (item as { sessionId: string }).sessionId)).size === value.length
    && value.every(item => validId((item as { requestId: unknown }).requestId))
    && new Set(value.map(item => (item as { requestId: string }).requestId)).size === value.length),
});

export const MULTI_SEND_INPUTS = {
  'multi-stage-add': r => {
    if (!fits(addSchema, r)) return undefined;
    return { kind: 'multi-stage-add', stageId: r.stageId as string, paths: r.paths as string[] };
  },
  'multi-stage-remove': r => {
    if (!fits(removeSchema, r)) return undefined;
    return { kind: 'multi-stage-remove', stageId: r.stageId as string, attachmentId: r.attachmentId as string };
  },
  'multi-stage-clear': r => {
    if (!fits(stageSchema, r)) return undefined;
    return { kind: 'multi-stage-clear', stageId: r.stageId as string };
  },
  'multi-send': r => {
    if (!fits(sendSchema, r)) return undefined;
    return { kind: 'multi-send', ...(typeof r.stageId === 'string' ? { stageId: r.stageId } : {}), text: r.text as string,
      targets: (r.targets as MultiSendTarget[]).map(item => ({ sessionId: item.sessionId, requestId: item.requestId,
        ...(item.budgetSize ? { budgetSize: item.budgetSize } : {}), ...(item.terminal ? { terminal: true as const } : {}) })) };
  },
} satisfies InputReaders<'multi-stage-add' | 'multi-stage-remove' | 'multi-stage-clear' | 'multi-send'>;
