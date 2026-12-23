import type { SessionDb } from './store-native';
import { calls } from './store-native-settings-calls';
import { BOARD_MAX_BOARDS, BOARD_MAX_CARDS, type BoardCard, type Note } from '../shared/contracts';

/** Back up and restore entire rows for notes, boards and cards. */
export type RowKind = 'note' | 'board' | 'card';
/** Conversation copies use session for one conversation (local_id is its ID) and turn for one turn (local_id '<session>/<turn>', source_id '<original session>/<original turn>'). */
/** Use pane-set only for undo rows with the new set ID as local_id. Skip receipt records because every set is created anew. */
export type LocalKind = RowKind | 'session' | 'turn' | 'pane-set';
export interface Origin {
 local_kind: LocalKind; local_id: string; source_computer: string; source_id: string;
 source_updated_at: number; sent_at: number; received_at: number;
}
export interface UndoRow { undo_id: string; local_kind: LocalKind; local_id: string; record: string; created_at: number }
export function createTransferTables(db: SessionDb) {
  return {
    receiveNote(note: Note, origin: Origin, undoId: string, overwrite: boolean): void {
      calls.transferReceiveNote(db, { note, origin, undoId, kind: 'note', id: note.id, now: origin.received_at }, overwrite);
    },
    receiveBoard(name: string, origin: Origin, undoId: string, overwrite: boolean): void {
      calls.transferReceiveBoard(db, { name, origin, undoId, kind: 'board', id: origin.local_id, now: origin.received_at, maxBoards: BOARD_MAX_BOARDS }, overwrite);
    },
    receiveCard(card: BoardCard, origin: Origin, overwrite: boolean): void {
      calls.transferReceiveCard(db, { card, origin, id: card.boardId, now: origin.received_at, maxCards: BOARD_MAX_CARDS }, overwrite);
    },
    receiveSession(origins: Origin[], undoId: string, now: number, undo: Array<{ kind: 'turn' | 'session'; id: string; record: string }>): void {
      calls.transferReceiveSession(db, { origins, undoId, now, undo });
    },
    origin(kind: LocalKind, id: string): Origin | undefined {
      return calls.transferOrigin<Origin | null>(db, { kind, id }) ?? undefined;
    },
    putOrigin(value: Origin): void {
      calls.transferPutOrigin<void>(db, value);
    },
    origins(kind: LocalKind, computer: string, sourceId: string): Origin[] {
      return calls.transferOrigins<Origin[]>(db, { kind, computer, sourceId });
    },
    receivedTurns(computer: string, sourceSessionId: string, localSessionId: string): Set<string> {
      return new Set(calls.transferReceivedTurns<string[]>(db, { computer, sourceSessionId, localSessionId }));
    },
    deleteSessionOrigins(localSessionId: string): void {
      calls.transferDeleteSessionOrigins<void>(db, { localSessionId });
    },
    deleteOrigin(kind: LocalKind, id: string): void {
      calls.transferDeleteOrigin<void>(db, { kind, id });
    },
    putUndo(undoId: string, kind: 'session' | 'turn' | 'pane-set', id: string, record: string, now: number): void {
      calls.transferPutUndo<void>(db, { undoId, kind, id, record, now });
    },
    backup(undoId: string, kind: RowKind, id: string, now: number): void {
      calls.transferBackup<void>(db, { undoId, kind, id, now });
    },
    undoRows(undoId: string): UndoRow[] {
      return calls.transferUndoRows<UndoRow[]>(db, { undoId });
    },
    backupFile(undoId: string, index: number, record: string, now: number): void {
      calls.transferBackupFile<void>(db, { undoId, index: String(index), record, now });
    },
    undoFileRows(undoId: string): Array<{ local_id: string; record: string }> {
      return calls.transferUndoFileRows<Array<{ local_id: string; record: string }>>(db, { undoId });
    },
    deleteFileUndo(undoId: string, index: number | string): void {
      calls.transferDeleteFileUndo<void>(db, { undoId, index: String(index) });
    },
    expiredUndo(before: number): string[] {
      return calls.transferExpiredUndo<string[]>(db, { before });
    },
    deleteUndo(undoId: string): void {
      calls.transferDeleteUndo<void>(db, { undoId });
    },
    deleteUndoItem(undoId: string, kind: LocalKind, id: string): void {
      calls.transferDeleteUndoItem<void>(db, { undoId, kind, id });
    },
    restore(item: UndoRow, now: number): void {
      calls.transferRestore<void>(db, { undoId: item.undo_id, kind: item.local_kind, id: item.local_id, record: item.record, now });
    },
    writeNote(note: Note): void {
      calls.transferWriteNote<void>(db, note);
    },
    replaceCard(card: BoardCard): void {
      calls.transferReplaceCard<void>(db, card);
    },
  };
}

export type TransferTables = ReturnType<typeof createTransferTables>;
