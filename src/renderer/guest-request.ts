// Classify host requests centrally using the same function as the host gate in src/host/request-gate.ts
// for read-only devices. The web bridge and desktop transport share this decision.
import { channelGroup } from '../host/request-gate';

/** Channels bypassing guest permission checks because they run on the guest or the host decides directly. */
export function guestLocalChannel(channel: string): boolean {
  return channel.startsWith('door:device.') || channel === 'remote:pick';
}

/**
 * Does this request require full access? Match the host, which permits only the 'view' group for read-only devices.
 * Require full access for unknown channels missing from the host table unless fallbackMutate is false for legacy read behavior.
 */
export function requestNeedsFull(channel: string, args: unknown[], fallbackMutate = true): boolean {
  if (guestLocalChannel(channel)) return false;
  const group = channelGroup(channel, args);
  return group === undefined ? fallbackMutate : group !== 'view';
}

/** Is this a mutation requiring transport retries and a request ID? Use the host group if known or null to defer to the caller. */
export function requestIsMutation(channel: string, args: unknown[]): boolean | null {
  const group = channelGroup(channel, args);
  return group === undefined ? null : group === 'change' || group === 'read-mark';
}
