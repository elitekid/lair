import type { EngineLimits } from '../shared/contracts';

export function resetCreditOffered(limits: EngineLimits | undefined): boolean {
  const available = limits?.resetCredits?.available;
  return typeof available === 'number' && Number.isInteger(available) && available > 0;
}
