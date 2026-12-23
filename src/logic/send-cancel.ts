// Pure functions shared by the UI and backend to identify sent messages eligible for cancellation.
import type { Session } from '../shared/contracts';
import { copiedTurn } from './records';

/** Cancel the last turn's main message (no steerId) or the last human follow-up in that turn. */
export interface SendCancelTarget { turnId: string; steerId?: string }

/**
 * Return the cancellable message in this chat, or undefined if none qualifies.
 * Exclude copied or imported turns, delegation deliveries, merged queue items, recovery turns,
 * messages from another AI (sentFrom.via==='ai'), participant chats, turns covered by compaction or restart records, and unknown outcomes.
 */
export function sendCancelTarget(session: Session): SendCancelTarget | undefined {
  const turn = session.turns.at(-1);
  if (!turn) return undefined;
  if (copiedTurn(turn) || turn.delivery || turn.merged || turn.recovery) return undefined;
  if (turn.status === 'unknown') return undefined;
  if (turn.sentFrom?.via === 'ai') return undefined;
  if (session.compactions?.some(item => item.afterTurnId === turn.id || item.coversTurnId === turn.id)) return undefined;
  const steer = [...(turn.steers ?? [])].reverse().find(item => !item.delivery);
  if (!steer) return { turnId: turn.id };
  if (steer.sentFrom?.via === 'ai') return undefined;
  return { turnId: turn.id, steerId: steer.id };
}

/** Compare the requested target with the currently eligible target. */
export function sameSendCancelTarget(a: SendCancelTarget | undefined, b: { turnId: string; steerId?: string } | undefined): boolean {
  return Boolean(a && b && a.turnId === b.turnId && (a.steerId ?? '') === (b.steerId ?? ''));
}
