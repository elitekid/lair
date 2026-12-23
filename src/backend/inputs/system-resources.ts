// Check the shape of three system resource requests. The handler determines whether the address is local.
import * as v from 'valibot';
import { SYSTEM_RESOURCES_LIMITS, type SystemResourcesRequest } from '../../shared/requests/system-resources';
import { fits, modelSchema, type InputReaders } from './common';

const resourcesSchema = v.object({
  detail: v.optional(v.literal(true)),
  cached: v.optional(v.literal(true)),
  hardwareTag: v.optional(v.pipe(v.string(), v.maxLength(SYSTEM_RESOURCES_LIMITS.hardwareTagMax))),
});
const unloadSchema = v.object({ provider: v.literal('ollama'), model: modelSchema, baseUrl: v.optional(v.pipe(v.string(), v.maxLength(SYSTEM_RESOURCES_LIMITS.baseUrlMax))) });

export const SYSTEM_RESOURCES_INPUTS = {
  'system-resources': r => {
    if (!fits(resourcesSchema, r)) return undefined;
    return {
      kind: 'system-resources',
      ...(r.detail === true ? { detail: true as const } : {}),
      ...(r.cached === true ? { cached: true as const } : {}),
      ...(r.hardwareTag !== undefined ? { hardwareTag: r.hardwareTag as string } : {}),
    };
  },
  'system-resources-cleanup': () => ({ kind: 'system-resources-cleanup' }),
  'local-model-unload': r => {
    if (!fits(unloadSchema, r)) return undefined;
    return { kind: 'local-model-unload', provider: 'ollama', model: r.model as string, ...(r.baseUrl !== undefined ? { baseUrl: r.baseUrl as string } : {}) };
  },
} satisfies InputReaders<SystemResourcesRequest['kind']>;
