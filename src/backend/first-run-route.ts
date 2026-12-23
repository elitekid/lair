import type { FirstRunRecord } from './store';

/** Selected route. For legacy records without one, infer this computer if the step exceeds 1 or trust or a first request is recorded. */
export function firstRunRoute(record: FirstRunRecord): 'local' | 'remote' | null {
  // Honor any recorded route, including null. Infer from step, trust and first request only for legacy records missing the field.
  if (record.route !== undefined) return record.route;
  return record.step > 1 || record.trustedRoot !== undefined || record.firstRequest !== undefined ? 'local' : null;
}

/** Whether onboarding is unfinished or deferred. False for existing users who completed it. */
export function firstRunOpen(record: FirstRunRecord): boolean {
  return !record.finishedAt || record.later === true;
}
