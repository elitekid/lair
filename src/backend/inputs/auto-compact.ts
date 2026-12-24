// Validate scoped auto-compaction reads and overrides. Schemas check shape via fits and readers build results. settings.ts handles global set-auto-compact.
import * as v from 'valibot';
import { AUTO_COMPACT_MAX_TOKENS, AUTO_COMPACT_MIN_TOKENS, type AutoCompactTokens } from '../../shared/contracts';
import { fits, idSchema, type InputReaders } from './common';

/** Whole token count within the range every engine can store. Model limits apply when the threshold is used. */
export const autoCompactTokensSchema = v.pipe(v.number(), v.integer(), v.minValue(AUTO_COMPACT_MIN_TOKENS), v.maxValue(AUTO_COMPACT_MAX_TOKENS));
const readSchema = v.object({ scope: v.picklist(['global', 'project', 'session']), projectId: v.optional(idSchema), sessionId: v.optional(idSchema) });
const overrideSchema = v.object({
  projectId: v.optional(idSchema),
  sessionId: v.optional(idSchema),
  tokens: v.union([v.null(), autoCompactTokensSchema, v.strictObject({ inherit: v.literal(true) })]),
});

export const AUTO_COMPACT_INPUTS = {
  // Reads accept only projectId for project, sessionId for session and neither for global. Reject extra fields.
  'auto-compact-read': r => {
    if (!fits(readSchema, r)) return undefined;
    const projectId = r.projectId as string | undefined, sessionId = r.sessionId as string | undefined;
    if (r.scope === 'global' && (projectId !== undefined || sessionId !== undefined)) return undefined;
    if (r.scope === 'project' && (projectId === undefined || sessionId !== undefined)) return undefined;
    if (r.scope === 'session' && (sessionId === undefined || projectId !== undefined)) return undefined;
    return { kind: 'auto-compact-read', scope: r.scope as 'global' | 'project' | 'session', ...(projectId !== undefined ? { projectId } : {}), ...(sessionId !== undefined ? { sessionId } : {}) };
  },
  // Writes require exactly one of projectId or sessionId. Use set-auto-compact for global changes.
  'set-auto-compact-override': r => {
    if (!fits(overrideSchema, r) || (r.projectId === undefined) === (r.sessionId === undefined)) return undefined;
    return { kind: 'set-auto-compact-override', ...(r.projectId !== undefined ? { projectId: r.projectId as string } : { sessionId: r.sessionId as string }),
      tokens: r.tokens as AutoCompactTokens | null | { inherit: true } };
  },
} satisfies InputReaders<'auto-compact-read' | 'set-auto-compact-override'>;
