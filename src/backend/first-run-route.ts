import type { FirstRunRequest } from '../shared/first-run';
import type { FirstRunRecord } from './store';

/** Effective date of the terms at https://lair.one/terms.html that the first-run agreement refers to. */
export const TERMS_VERSION = '2026-12-27';

/** Record the actions that change nothing but the onboarding record. The caller checks readiness before finish. */
export function markFirstRun(next: FirstRunRecord, request: Exclude<FirstRunRequest, { action: 'go' | 'trust' }>): void {
  // Change only the chosen path, preserving step, trust, and first request. Store null explicitly for back navigation
  // to distinguish missing legacy fields. Otherwise records reaching step two imply local setup and prevent returning to path selection.
  if (request.action === 'route') next.route = request.route;
  // Only the person at the screen agrees. app-action-descriptions.ts closes this action to AI.
  else if (request.action === 'terms') next.terms = { version: TERMS_VERSION, at: new Date().toISOString() };
  else {
    // An explicit user skip in the confirmation dialog completes setup regardless of readiness.
    next.finishedAt = new Date().toISOString();
    next.finishedWith = request.action === 'finish' ? 'completed' : 'skipped';
    if (request.action === 'skip' && request.later) next.later = true;
  }
}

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
