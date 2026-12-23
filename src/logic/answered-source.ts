import type { Approval } from '../shared/approval';

/** Older versions stored this in answeredBy for replies from the local Lair window. New records use answeredFrom. */
export const LEGACY_LOCAL_ANSWER = /* i18n-keep: Legacy answeredBy value in approval records. The UI displays remote.answered.hostWindow. */ '호스트 창';

export type AnsweredSource = { from: 'local' } | { from: 'device'; deviceId?: string; name: string } | { from: 'legacy'; name: string; deviceId?: string; hostText: boolean };

/**
 * Identify where an approval or question was answered. Return null if unanswered.
 * Return legacy for records without answeredFrom so desktop can check the name alone and mobile can check the device ID first.
 * Without a device ID, a device named LEGACY_LOCAL_ANSWER is indistinguishable from the host window (hostText is true).
 */
export function answeredSource(a: Pick<Approval, 'answeredFrom' | 'answeredBy' | 'answeredDevice'>): AnsweredSource | null {
  if (a.answeredFrom === 'local') return { from: 'local' };
  if (a.answeredFrom === 'device') return { from: 'device', ...(a.answeredDevice ? { deviceId: a.answeredDevice } : {}), name: a.answeredBy ?? '' };
  if (!a.answeredBy && !a.answeredDevice) return null;
  return { from: 'legacy', name: a.answeredBy ?? '', ...(a.answeredDevice ? { deviceId: a.answeredDevice } : {}), hostText: a.answeredBy === LEGACY_LOCAL_ANSWER };
}
