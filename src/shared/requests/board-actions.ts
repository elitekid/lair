// Separate boards.<kind> types importing contracts from ./boards.ts to avoid cycles with ipc-channels and keep the channel table in remote fingerprints.
import type { BoardPlacement, BoardTextInput } from '../contracts';
import type { BOARD_CHANNELS } from './boards';

/**
 * AI boards.<kind> arguments use the backend request kind, derived by stripping 'lair:' from the channel.
 * scripts/build-app-actions.mjs turns doc comments into model descriptions. Main adds forAi outside model input.
 */
export type BoardAppAction =
  /** List boards in position order. offset is the item position. Continue with nextOffset. */
  | { kind: 'boards-list'; offset?: number; forAi?: true }
  /** Read the board header and a page of cards without changing the composer (first 300 text characters). Use the file reader on an image's absolute file path or a video's folder joined with each frame's file. If framesTruncated, continue with cardId. */
  | { kind: 'board-read'; boardId: string;
      /** Read only this card from offset (UTF-16 position for text or frame index for video). Pass nextOffset back as offset when present. */
      cardId?: string;
      /** Card position without cardId, otherwise text or frame position. Use nextOffset unchanged to continue. */
      offset?: number; forAi?: true }
  /** Create a board. Omit name for a numbered default such as Board N. */
  | { kind: 'board-create'; name?: string }
  /** Rename a board. */
  | { kind: 'board-rename'; boardId: string; name: string }
  /** Duplicate a board with its cards. */
  | { kind: 'board-duplicate'; boardId: string }
  /** Delete a board. This cannot be undone; cards and their files are removed after 10 minutes. */
  | { kind: 'board-delete'; boardId: string }
  /** Add a text card to a board. input includes text, position and size (x, y, w, h). */
  | { kind: 'board-add-text'; boardId: string; input: BoardTextInput; forAi?: true }
  /** Change position, size and stacking order for multiple cards. Leave cards with mismatched rev untouched and return them in conflicts. Lists may be truncated but appliedCount and conflictCount are totals. */
  | { kind: 'board-move'; boardId: string;
      /** Supply id, x, y, w, h, z and rev for each card. A rev differing from the value read via board-read indicates a conflict. */
      cards: BoardPlacement[]; forAi?: true }
  /** Replace the full text of a text card. The last save wins. */
  | { kind: 'board-save-text'; cardId: string; text: string; forAi?: true }
  /** Delete cards. Restore within 10 minutes with board-restore-cards. */
  | { kind: 'board-delete-cards'; boardId: string; cardIds: string[] }
  /** Restore cards deleted within the last 10 minutes. */
  | { kind: 'board-restore-cards'; boardId: string; cardIds: string[]; forAi?: true }
  /** Move cards to another board. */
  | { kind: 'board-transfer'; fromBoardId: string; toBoardId: string; cardIds: string[] }
  /** Queue image cards as pending attachments only when the user asks to attach them, since they accompany the next message. To view images, read file from board-read. Return totals addedCount and skippedCount and initial entries in added and skipped. */
  | { kind: 'board-attach'; sessionId: string; cardIds: string[]; forAi?: true }
  /** Sample frames evenly from a video card segment and return full-size JPEG paths and timestamps. Use the file reader on each path for detail since the engine does not receive the original video automatically. Local Lair app only. Images expire after 24 hours. */
  | { kind: 'board-clip-frames'; cardId: string;
      /** Segment start in milliseconds from the start of the video, at least 0. */
      fromMs: number;
      /** Segment end in milliseconds from the start of the video, greater than fromMs. */
      toMs: number;
      /** Number of frames (1–8, default 4). Divide the segment into that many equal parts and sample each midpoint. */
      count?: number };

// tsc requires the channel table and union to match exactly.
type BoardChannelOfAction = `lair:${BoardAppAction['kind']}`;
export type BoardActionMissing = Exclude<keyof typeof BOARD_CHANNELS, BoardChannelOfAction>;
export type BoardActionExtra = Exclude<BoardChannelOfAction, keyof typeof BOARD_CHANNELS>;
export type BoardActionChecked = [BoardActionMissing, BoardActionExtra] extends [never, never] ? true : { missing: BoardActionMissing; extra: BoardActionExtra };
type BoardActionMustBeTrue<T extends true> = T;
export type BoardActionAssert = BoardActionMustBeTrue<BoardActionChecked>;
