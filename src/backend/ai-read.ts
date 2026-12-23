import type { Turn } from '../shared/contracts';
import type { AiReadMark } from '../shared/core-types';
import { redactProviderKeysDeep } from './provider-accounts';

/**
 * Redact local secrets from AI read requests here, including reads from other computers.
 * Subsequent pages call again. Include only fields needed for the supplied part, activityId and activityOffset.
 */
export function aiReadTurns(turns: Turn[], mark: AiReadMark): unknown {
  const narrowed = turns.map(turn => {
    const { id, status } = turn;
    if (mark.part === 'answer') return { id, status, reply: turn.reply };
    if (mark.part === 'prompt') return { id, status, prompt: turn.prompt, steers: turn.steers };
    if (typeof mark.activityId === 'string') return { id, status, activity: (turn.activity ?? []).filter(line => line.id === mark.activityId) };
    // Send all activities because the receiver paginates by total line count.
    if (mark.activityOffset !== undefined) return { id, status, activity: turn.activity ?? [] };
    return turn;
  });
  return redactProviderKeysDeep(narrowed);
}
