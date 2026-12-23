// Validate six engine status, executable, installation and update requests. Schemas check shape via fits and readers build results.
import * as v from 'valibot';
import { ENGINE_IDS, type EngineId } from '../../shared/contracts';
import { ENGINE_PATH_MAX } from '../input-limits';
import type { EngineKind } from '../requests/engines';
import { engineSchema, fits, idSchema, noNulTextSchema, type InputReaders } from './common';

const checkEngineSchema = v.object({ engine: v.optional(engineSchema) });
const engineRequestSchema = v.object({ engine: engineSchema });
// Accept paths up to 4096 characters without NUL or null to reset. The handler rejects relative paths after trimming.
const enginePathSchema = v.object({
  engine: engineSchema,
  path: v.nullable(noNulTextSchema(ENGINE_PATH_MAX, true)),
});
const engineJobSchema = v.object({ engine: engineSchema, jobId: idSchema });
// Bulk updates accept an optional engine list bounded by engine count. Cancellation uses a batch ID up to 100 characters.
const engineUpdateAllSchema = v.object({ engines: v.optional(v.pipe(v.array(engineSchema), v.maxLength(ENGINE_IDS.length))) });
const engineBatchCancelSchema = v.object({ batchId: v.pipe(v.string(), v.minLength(1), v.maxLength(100)) });

export const ENGINES_INPUTS = {
  'check-engine': r => {
    if (!fits(checkEngineSchema, r)) return undefined;
    return { kind: 'check-engine', ...(r.engine ? { engine: r.engine as EngineId } : {}) };
  },
  // Select executables by engine ID and path string or null to reset.
  'engine-path': r => {
    if (!fits(enginePathSchema, r)) return undefined;
    return { kind: 'engine-path', engine: r.engine as EngineId, path: r.path as string | null };
  },
  'engine-install': r => {
    if (!fits(engineRequestSchema, r)) return undefined;
    return { kind: 'engine-install', engine: r.engine as EngineId };
  },
  'engine-install-cancel': r => {
    if (!fits(engineJobSchema, r)) return undefined;
    return { kind: 'engine-install-cancel', engine: r.engine as EngineId, jobId: r.jobId as string };
  },
  'engine-update': r => {
    if (!fits(engineRequestSchema, r)) return undefined;
    return { kind: 'engine-update', engine: r.engine as EngineId };
  },
  'engine-update-cancel': r => {
    if (!fits(engineJobSchema, r)) return undefined;
    return { kind: 'engine-update-cancel', engine: r.engine as EngineId, jobId: r.jobId as string };
  },
  'engine-update-all': r => {
    if (!fits(engineUpdateAllSchema, r)) return undefined;
    // Keep only the first occurrence of duplicates.
    const engines = r.engines ? [...new Set(r.engines as EngineId[])] : undefined;
    return { kind: 'engine-update-all', ...(engines ? { engines } : {}) };
  },
  'engine-update-all-cancel': r => {
    if (!fits(engineBatchCancelSchema, r)) return undefined;
    return { kind: 'engine-update-all-cancel', batchId: r.batchId as string };
  },
  'engine-auto-update-state': () => ({ kind: 'engine-auto-update-state' }),
} satisfies InputReaders<EngineKind>;
