import type { BoardCard, BoardChange, BoardMoveResult } from '../shared/contracts';

export const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** Build a notification from a successful request (using backend field names) and its result. For card additions and text saves, revision 0 means unknown and the recipient reloads only the card. */
export function boardChanges(request: Record<string, unknown>, result: unknown): BoardChange[] {
  const { boardId, cardIds: requested, fromBoardId, toBoardId } = request;
  switch (request.kind) {
    case 'board-create': case 'board-rename': case 'board-duplicate': case 'board-delete':
      return [{ boardId: null, revision: 0 }];
    case 'board-add-text': case 'board-add-image': case 'board-save-text': case 'board-set-thumb': {
      const card = result as BoardCard | null;
      return card && isId(card.boardId) && isId(card.id) ? [{ boardId: card.boardId, revision: 0, cardIds: [card.id] }] : [];
    }
    case 'board-move': {
      const moved = result as (BoardMoveResult & { truncated?: true }) | null;
      const cardIds = [...(moved?.applied ?? []).map(item => item.id), ...(moved?.conflicts ?? []).map(card => card.id)];
      // If forAi truncates the list, omit card IDs to request a reload of the whole board.
      if (moved?.truncated) return isId(boardId) ? [{ boardId, revision: moved.revision }] : [];
      return isId(boardId) && moved && cardIds.length ? [{ boardId, revision: moved.revision, cardIds }] : [];
    }
    case 'board-delete-cards': {
      const revision = (result as { revision?: unknown } | null)?.revision;
      const cardIds = Array.isArray(requested) ? requested.filter(isId) : [];
      return isId(boardId) ? [{ boardId, revision: typeof revision === 'number' ? revision : 0, cardIds }] : [];
    }
    case 'board-restore-cards': {
      // The UI receives an array of restored cards. forAi returns { restoredCount, cards, truncated? } with the first cards.
      const restored = Array.isArray(result) ? null : result as { restoredCount?: unknown; cards?: unknown; truncated?: unknown } | null;
      const list = Array.isArray(result) ? result : Array.isArray(restored?.cards) ? restored.cards : [];
      const cardIds = (list as BoardCard[]).map(card => card?.id).filter(isId);
      if (restored?.truncated === true) return isId(boardId) ? [{ boardId, revision: 0 }] : [];
      return isId(boardId) && cardIds.length ? [{ boardId, revision: 0, cardIds }] : [];
    }
    case 'board-transfer': {
      const revision = (result as { revision?: unknown } | null)?.revision;
      const cardIds = Array.isArray(requested) ? requested.filter(isId) : [];
      // The backend returns only the destination revision. Use 0 for the unknown source revision.
      return [...(isId(fromBoardId) ? [{ boardId: fromBoardId, revision: 0, cardIds }] : []),
        ...(isId(toBoardId) ? [{ boardId: toBoardId, revision: typeof revision === 'number' ? revision : 0, cardIds }] : [])];
    }
    default: return [];
  }
}
