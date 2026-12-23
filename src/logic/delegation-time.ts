import { COMMAND_LONG_SECONDS, DELEGATION_LONG_SECONDS, DELEGATION_WARN_RATIO } from '../shared/contracts';

/**
 * Long-running threshold in seconds. Use 7 minutes for apps and the greater of 30 minutes or half the timeout for commands.
 * A fixed 30-minute alert looked like a duplicate for commands intentionally left running.
 */
export function delegationLongSeconds(item: { mode: string; timeoutMinutes?: number }): number {
  if (item.mode !== 'command') return DELEGATION_LONG_SECONDS;
  return Math.max(COMMAND_LONG_SECONDS, Math.round((item.timeoutMinutes ?? 60) * 30));
}
/**
 * Worker warning time (epoch ms) for research, generation, writing and verification, 80% from createdAt to deadlineAt including setup.
 * For older records without deadlineAt, add the timeout in minutes to createdAt. Return NaN for unreadable timestamps.
 */
export function delegationWarnAt(item: { createdAt: string; deadlineAt?: string; timeoutMinutes?: number }): number {
  const start = Date.parse(item.createdAt);
  const end = item.deadlineAt ? Date.parse(item.deadlineAt) : start + (item.timeoutMinutes ?? 15) * 60_000;
  return start + Math.round((end - start) * DELEGATION_WARN_RATIO);
}
