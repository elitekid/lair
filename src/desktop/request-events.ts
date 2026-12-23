import type { BoardChange, NoteChange } from '../shared/contracts';
import type { TransferChanges } from '../shared/requests/transfer';
import type { Origin } from '../host/request-gate';

type ChangeChannel = 'lair:boards-changed' | 'lair:notes-changed';

/**
 * Emit separate UI events only for requests through lair:request that require them.
 * - For board cards from web or connected window uploads, notify only local windows. The gateway handles remote notifications.
 * - For data imports and undo, notify local windows and remote connections on the receiving side. The requesting window also needs to refresh its list.
 */
export function publishRequestEvents(deps: {
  toLocal(channel: ChangeChannel, args: unknown[]): void;
  toRemote(channel: ChangeChannel, change: BoardChange | NoteChange): void;
}, origin: Origin, kind: unknown, result: unknown): void {
  if (origin.kind === 'remote' && (kind === 'board-add-image' || kind === 'board-add-clip')) {
    const card = result as { id?: unknown; boardId?: unknown } | null;
    if (typeof card?.id === 'string' && typeof card.boardId === 'string') deps.toLocal('lair:boards-changed', [{ boardId: card.boardId, revision: 0, cardIds: [card.id] }]);
    return;
  }
  if (kind !== 'transfer-apply' && kind !== 'transfer-undo') return;
  const changes = (result as { changes?: TransferChanges } | null)?.changes;
  for (const note of changes?.notes ?? []) {
    const change: NoteChange = { kind: 'saved', note };
    deps.toLocal('lair:notes-changed', [change]);
    deps.toRemote('lair:notes-changed', change);
  }
  for (const change of changes?.boards ?? []) {
    deps.toLocal('lair:boards-changed', [change]);
    deps.toRemote('lair:boards-changed', change);
  }
}
