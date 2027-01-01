// Request lookup used by remoteFindRequests in service.ts.
import type { Session } from '../shared/contracts';
import { WireError, wire } from '../shared/i18n/wire';
import { identifier } from './requests/common';
import { queueOf } from './live-copies';

/**
 * Look up receipt IDs in app records. Sends and retries appear as turn, merged queue, steering or queue IDs.
 * Compactions, summaries and restarts use compaction record IDs. Return matches and reject non-arrays or more than 100 entries.
 */
export function findRequestIds(items: unknown, sessions: ReadonlyMap<string, Session>): string[] {
  if (!Array.isArray(items) || items.length > 100) throw new WireError(wire('wireRequests.comments.badRequest'), '잘못된 요청이야.');
  return items.flatMap(item => {
    const { sessionId, requestId } = (item ?? {}) as { sessionId?: unknown; requestId?: unknown };
    if (typeof sessionId !== 'string' || typeof requestId !== 'string' || !identifier.test(requestId)) return [];
    const session = sessions.get(sessionId);
    if (!session || session.temporary) return [];
    const found = session.turns.some(turn => turn.id === requestId || turn.merged?.some(entry => entry.id === requestId) || turn.steers?.some(steer => steer.id === requestId))
      || queueOf(session)?.some(entry => entry.id === requestId) || session.compactions?.some(entry => entry.id === requestId);
    return found ? [requestId] : [];
  });
}
