// Validate seven conversation and reply summary requests. Schemas check shape via fits and readers build results. Handlers report too-short or too-long.
import * as v from 'valibot';
import { ENGINE_IDS, type EngineId } from '../../shared/contracts';
import { fits, idSchema, plainObjectSchema, sessionSchema, validModel, type InputReaders } from './common';

type ReplySummaryInputKind = 'conversation-summary-run' | 'reply-summary-list' | 'reply-summary-get' | 'reply-summary-run' | 'reply-summary-delete' | 'reply-summary-settings' | 'reply-summary-settings-set';

const turnSchema = v.object({ sessionId: idSchema, turnId: idSchema });
const deleteSchema = v.object({ sessionId: idSchema, turnId: idSchema, id: idSchema });
const runSchema = v.object({ sessionId: idSchema, turnId: v.optional(idSchema), scope: v.optional(v.picklist(['reply', 'selection'])), text: v.optional(v.string()), refresh: v.optional(v.boolean()) });
const settingsSetSchema = v.object({ models: plainObjectSchema });

export const REPLY_SUMMARY_INPUTS = {
  'conversation-summary-run': r => fits(sessionSchema, r) ? { kind: 'conversation-summary-run', sessionId: r.sessionId as string } : undefined,
  'reply-summary-list': r => {
    if (!fits(sessionSchema, r)) return undefined;
    return { kind: 'reply-summary-list', sessionId: r.sessionId as string };
  },
  'reply-summary-get': r => {
    if (!fits(turnSchema, r)) return undefined;
    return { kind: 'reply-summary-get', sessionId: r.sessionId as string, turnId: r.turnId as string };
  },
  'reply-summary-run': r => {
    if (!fits(runSchema, r)) return undefined;
    const scope = (r.scope ?? 'reply') as 'reply' | 'selection'; // Default to reply when omitted.
    // Require text for selection. For reply, reject supplied text and read the stored turn.
    if (scope === 'selection' ? typeof r.text !== 'string' : r.text !== undefined) return undefined;
    return { kind: 'reply-summary-run', sessionId: r.sessionId as string, ...(r.turnId !== undefined ? { turnId: r.turnId as string } : {}), scope,
      ...(scope === 'selection' ? { text: r.text as string } : {}), ...(r.refresh !== undefined ? { refresh: r.refresh as boolean } : {}) };
  },
  'reply-summary-delete': r => {
    if (!fits(deleteSchema, r)) return undefined;
    return { kind: 'reply-summary-delete', sessionId: r.sessionId as string, turnId: r.turnId as string, id: r.id as string };
  },
  'reply-summary-settings': () => ({ kind: 'reply-summary-settings' }),
  'reply-summary-settings-set': r => {
    if (!fits(settingsSetSchema, r)) return undefined;
    // Allow one model ID per engine ID. Unknown engines or malformed model names invalidate the entire request.
    const models: Partial<Record<string, string>> = {};
    for (const [engine, model] of Object.entries(r.models as Record<string, unknown>)) {
      if (!ENGINE_IDS.includes(engine as EngineId) || !validModel(model)) return undefined;
      models[engine] = model as string;
    }
    return { kind: 'reply-summary-settings-set', models };
  },
} satisfies InputReaders<ReplySummaryInputKind>;
