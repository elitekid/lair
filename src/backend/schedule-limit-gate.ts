type LimitSpendState = 'spends' | 'undecided' | 'clear';

/** Recheck interval and attempt cap for undecided limits during Codex readiness checks. If checks stall through the cap, proceed without blocking. */
export const UNDECIDED_POLL_MS = 1000;
export const UNDECIDED_MAX_POLLS = 30;
/** Check scheduled recovery less often because it also saves, keeping the total wait around 30 seconds. */
export const RECOVERY_UNDECIDED_MS = 5000;
const RECOVERY_UNDECIDED_MAX = 6;

/**
 * For scheduled AI sends to another conversation, await pending checks before deciding. One-shot timers need no cleanup and stop on app exit.
 * Suppress sends on spends because they consume credits. If still checking at the cap, return clear and send.
 */
export async function settleScheduleSend(state: () => LimitSpendState, closing: () => boolean): Promise<'spends' | 'clear'> {
  for (let polls = 0; ; polls++) {
    const now = state();
    if (now !== 'undecided') return now;
    if (closing() || polls >= UNDECIDED_MAX_POLLS) return 'clear';
    await new Promise<void>(resolve => { setTimeout(resolve, UNDECIDED_POLL_MS); });
  }
}

const recoveryPolls = new Map<string, number>();

/** Postpone scheduled recovery again while checks are pending. Return false and reset the counter when checks finish or exceed the cap. */
export function recoveryShouldWait(pendingId: string, state: LimitSpendState): boolean {
  const polls = (recoveryPolls.get(pendingId) ?? 0) + 1;
  if (state !== 'undecided' || polls > RECOVERY_UNDECIDED_MAX) { recoveryPolls.delete(pendingId); return false; }
  recoveryPolls.set(pendingId, polls);
  return true;
}
