// AI screen command validation shared by the desktop preload and web workspace bridge.
import { SCREEN_COMMAND_ARGS_MAX_BYTES, type ScreenCommandArgs, type ScreenCommandCall } from '../shared/app-action-wire';

/** Accept plain argument objects containing only strings, finite numbers and booleans within the JSON size limit. Otherwise return undefined. */
function asScreenArgs(value: unknown): ScreenCommandArgs | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  for (const item of Object.values(value)) {
    if (typeof item !== 'string' && typeof item !== 'boolean' && !(typeof item === 'number' && Number.isFinite(item))) return undefined;
  }
  return new TextEncoder().encode(JSON.stringify(value)).length <= SCREEN_COMMAND_ARGS_MAX_BYTES ? value as ScreenCommandArgs : undefined;
}

/** Return finite nonnegative numbers or undefined. Omit invalid timing fields so the receiver uses its default timeout. */
const asTime = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);

/**
 * Rebuild a valid screen command call or return null. Malformed args invalidate the entire call.
 * Validate remainingMs and deadlineAt once here. Omit each invalid field while accepting the rest of the call.
 */
export function parseScreenCommandCall(value: unknown): ScreenCommandCall | null {
  const call = value as Partial<ScreenCommandCall> | null;
  if (!call || typeof call.callId !== 'string' || !call.callId || typeof call.command !== 'string' || (call.sessionId !== undefined && typeof call.sessionId !== 'string')) return null;
  const args = call.args === undefined ? undefined : asScreenArgs(call.args);
  if (call.args !== undefined && !args) return null;
  const remainingMs = asTime(call.remainingMs);
  const deadlineAt = asTime(call.deadlineAt);
  return {
    callId: call.callId, command: call.command, ...(call.sessionId !== undefined ? { sessionId: call.sessionId } : {}), ...(args ? { args } : {}),
    ...(remainingMs !== undefined ? { remainingMs } : {}), ...(deadlineAt !== undefined ? { deadlineAt } : {}),
    ...(call.windowHidden === true ? { windowHidden: true as const } : {}),
  };
}
