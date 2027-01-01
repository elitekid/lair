import type { PendingRecovery, Session } from '../shared/contracts';
import { WireError, wire } from '../shared/i18n/wire';
import { logLine } from './app-log';
import { recoveryOf } from './live-copies';
import { copySession } from './turn-detail';

/** If folder occupancy or an engine update prevents immediate resumption, postpone two minutes without switching to a folder wait. */
export class RecoveryBusyError extends WireError {}
/** Resumption postponement interval and startup delay for overdue schedules. See recovery-turn.ts for auto-resume intervals, maximum limit waits and failover caps. */
export const RECOVERY_BUSY_MS = 2 * 60_000;
export const RECOVERY_REBOOT_MS = 60_000;
export const recoveryBusyChat = (): WireError => new WireError(wire('wireWork.recovery.chatBusy'), '지금은 이 대화가 다른 일을 하고 있어. 끝난 뒤 다시 눌러 줘.');

/** Postpone resumption by delay. Save the revised time to avoid stale card times. Set the timer even if saving fails. */
export function postponeRecovery(deps: { save(session: Session, pending: PendingRecovery): void; changed(): void; arm(delay: number): void }, session: Session, pendingId: string, delay: number): undefined {
  const dueAt = new Date(Date.now() + delay).toISOString();
  const next = copySession(session);
  const pending = recoveryOf(next);
  if (pending?.id === pendingId) {
    try { deps.save(next, { ...pending, dueAt }); deps.changed(); }
    catch (error) { logLine('backend', `미룬 이어 가기 시각을 저장하지 못했어. ${error instanceof Error ? error.message : String(error)}`); }
  }
  deps.arm(delay);
  return undefined;
}
