// Handle optional boardId for screen.board through the same path as clicking a board tab.
import type { ScreenCommandResult } from '../shared/app-action-wire.js';
import { boardIdNow, boardPanelOpen, openBoardById } from './board-panel.js';
import { done, fail, st } from './screen-ai-result.js';

export async function openBoardForAi(boardId: string): Promise<ScreenCommandResult> {
  const result = await openBoardById(boardId);
  if (result === 'missing') return fail('failed', st('appActions.screen.boardMissing'));
  if (result === 'unavailable') return fail('failed', st('appActions.screen.boardUnavailable'));
  return done({ boardId });
}

/**
 * Read panel visibility and displayed board ID directly from the panel module for panels-state and board toggle results.
 * Use this state immediately after toggling because the header button's active flag updates on the next render.
 */
export function boardPanelState(): { open: boolean; boardId: string | null } {
  return { open: boardPanelOpen(), boardId: boardIdNow() };
}
