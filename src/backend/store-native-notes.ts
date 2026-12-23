import { randomUUID } from 'node:crypto';
import { storeNative, sqliteError, type SessionDb, type StoreResult } from './store-native';
import { wire, WireError } from '../shared/i18n/wire';
import { providerRedactionForms } from './provider-accounts';
import { BOARD_MAX_BOARDS, BOARD_MAX_CARDS, NOTE_MAX_CHARS, type Board, type BoardCard, type BoardCardKind, type BoardMoveResult, type BoardPlacement, type BoardSummary,
  type Note, type NoteSearchHit, type NoteSummary } from '../shared/contracts';
interface NoteRow { id: string; title: string; body: string; created_at: number; updated_at: number; revision: number }
export function noteTitle(body: string): string {
  return storeNative<Native>().snNoteTitle(body, providerRedactionForms());
}

export function shownNoteTitle(stored: string, body: string): string {
  return storeNative<Native>().snShownNoteTitle(stored, body, providerRedactionForms());
}

interface Native {
  snNoteTitle(body: string, forms: string[]): string;
  snShownNoteTitle(stored: string, body: string, forms: string[]): string;
  snListNotes(db: SessionDb, args: string): StoreResult;
  snReadNoteRow(db: SessionDb, args: string): StoreResult;
  snReadNote(db: SessionDb, args: string): StoreResult;
  snNoteTitleById(db: SessionDb, args: string): StoreResult;
  snSaveNote(db: SessionDb, args: string, maxChars: number, forms: string[]): StoreResult;
  snDeleteNote(db: SessionDb, args: string): StoreResult;
  snBoardList(db: SessionDb, args: string): StoreResult;
  snBoardGet(db: SessionDb, args: string): StoreResult;
  snBoardNames(db: SessionDb, args: string): StoreResult;
  snBoardIdsOfCards(db: SessionDb, args: string): StoreResult;
  snBoardRead(db: SessionDb, args: string): StoreResult;
  snBoardPage(db: SessionDb, args: string): StoreResult;
  snBoardCardText(db: SessionDb, args: string): StoreResult;
  snBoardCreate(db: SessionDb, args: string): StoreResult;
  snBoardCreateWithCards(db: SessionDb, args: string): StoreResult;
  snBoardRename(db: SessionDb, args: string): StoreResult;
  snBoardDelete(db: SessionDb, args: string): StoreResult;
  snBoardInsertCard(db: SessionDb, args: string): StoreResult;
  snBoardMoveCards(db: SessionDb, args: string): StoreResult;
  snBoardSaveText(db: SessionDb, args: string): StoreResult;
  snBoardSetThumb(db: SessionDb, args: string): StoreResult;
  snBoardDeleteCards(db: SessionDb, args: string): StoreResult;
  snBoardRestoreCards(db: SessionDb, args: string): StoreResult;
  snBoardTransferCards(db: SessionDb, args: string): StoreResult;
  snBoardCardsByIds(db: SessionDb, args: string): StoreResult;
  snBoardDueCards(db: SessionDb, args: string): StoreResult;
  snBoardPurgeCard(db: SessionDb, args: string): StoreResult;
  snBoardEarliestDeleted(db: SessionDb, args: string): StoreResult;
  snSearchNotes(db: SessionDb, query: string, offset: number, limit: number, mask: boolean, forms: string[]): StoreResult;
  snPaneRows(db: SessionDb, args: string): StoreResult;
  snPaneWrite(db: SessionDb, args: string): StoreResult;
}

function decode<T>(r: StoreResult): T {
  if (r.code === 2) throw sqliteError(r);
  if (r.code !== 0) {
    switch (r.value) {
      case 1: throw new WireError(wire('wireWork.note.newRevisionZero'), '새 메모의 저장 버전은 0이어야 해.');
      case 2: throw new WireError(wire('wireWork.note.missing'), 'LAIR_NOTE_MISSING:메모를 찾을 수 없어. 다른 곳에서 지웠을 수 있어.');
      case 3: throw new Error('LAIR_NOTE_CONFLICT:' + r.message);
      case 4: throw new WireError(wire('wireWork.note.revisionOverflow'), '메모 버전의 저장 범위를 넘었어. 기존 메모를 보존했어.');
      case 5: throw new WireError(wire('wireRecords.store.boardLimit', { max: String(BOARD_MAX_BOARDS) }), `보드는 ${BOARD_MAX_BOARDS}개까지 만들 수 있습니다.`);
      case 6: throw new WireError(wire('wireRecords.store.cardLimit', { max: String(BOARD_MAX_CARDS) }), `카드는 보드 하나에 ${BOARD_MAX_CARDS}장까지 둘 수 있습니다.`);
      case 7: throw new WireError(wire('wireRecords.store.textCardOnly'), '글 카드만 글을 고칠 수 있습니다.');
      case 8: throw new WireError(wire('wireWork.note.tooLong', { max: NOTE_MAX_CHARS.toLocaleString('en-US') }), `메모는 ${NOTE_MAX_CHARS.toLocaleString('en-US')}자 이하여야 해.`);
      case 9: throw new WireError(wire('wireWork.note.saveInvalid'), '저장할 메모와 저장 버전을 확인해 줘.');
      default: throw new Error(r.message);
    }
  }
  return JSON.parse(r.message) as T;
}

export function listNotes(db: SessionDb): NoteSummary[] {
  return decode(storeNative<Native>().snListNotes(db, '{}'));
}

export function readNoteRow(db: SessionDb, id: string): NoteRow | undefined {
  return decode<NoteRow | null>(storeNative<Native>().snReadNoteRow(db, JSON.stringify({ id }))) ?? undefined;
}

export function readNote(db: SessionDb, id: string): Note | null {
  if (typeof id !== 'string') return null;
  return decode(storeNative<Native>().snReadNote(db, JSON.stringify({ id })));
}

export function noteTitleById(db: SessionDb, id: string): string | undefined {
  if (typeof id !== 'string') return;
  return decode<string | null>(storeNative<Native>().snNoteTitleById(db, JSON.stringify({ id }))) ?? undefined;
}

export function saveNote(db: SessionDb, id: string | null, body: string, expectedRevision: number): Note {
  return decode(storeNative<Native>().snSaveNote(db, JSON.stringify({ fresh: id === null, id: id ?? randomUUID(), body, expectedRevision, now: Date.now() }), NOTE_MAX_CHARS, providerRedactionForms()));
}

export function deleteNote(db: SessionDb, id: string): void {
  if (typeof id !== 'string') return;
  return decode(storeNative<Native>().snDeleteNote(db, JSON.stringify({ id })));
}

export function boardList(db: SessionDb): BoardSummary[] {
  return decode(storeNative<Native>().snBoardList(db, '{}'));
}

export function boardGet(db: SessionDb, id: string): BoardSummary | null {
  return decode(storeNative<Native>().snBoardGet(db, JSON.stringify({ id })));
}

export function boardNames(db: SessionDb, ids: string[]): Map<string, string> {
  return new Map(decode<Array<[string, string]>>(storeNative<Native>().snBoardNames(db, JSON.stringify({ ids }))));
}

export function boardIdsOfCards(db: SessionDb, ids: string[]): string[] {
  return decode(storeNative<Native>().snBoardIdsOfCards(db, JSON.stringify({ ids })));
}

export function boardRead(db: SessionDb, id: string): Board | null {
  return decode(storeNative<Native>().snBoardRead(db, JSON.stringify({ id })));
}

export function boardPage(db: SessionDb, id: string, offset: number, limit: number, textChars: number): { board: BoardSummary; cards: Array<BoardCard & { textComplete: boolean }> } | null {
  return decode(storeNative<Native>().snBoardPage(db, JSON.stringify({ id, offset, limit, textChars })));
}

export function boardCardText(db: SessionDb, boardId: string, cardId: string): { id: string; kind: BoardCardKind; rev: number; updatedAt: number; text: string } | null {
  return decode(storeNative<Native>().snBoardCardText(db, JSON.stringify({ boardId, cardId })));
}

export function boardCreate(db: SessionDb, id: string, name: string, now: number): BoardSummary {
  return decode(storeNative<Native>().snBoardCreate(db, JSON.stringify({ id, name, now, maxBoards: BOARD_MAX_BOARDS })));
}

export function boardCreateWithCards(db: SessionDb, id: string, name: string, cards: BoardCard[], now: number): BoardSummary {
  return decode(storeNative<Native>().snBoardCreateWithCards(db, JSON.stringify({ id, name, cards, now, maxBoards: BOARD_MAX_BOARDS, maxCards: BOARD_MAX_CARDS })));
}

export function boardRename(db: SessionDb, id: string, name: string, now: number): number | null {
  return decode(storeNative<Native>().snBoardRename(db, JSON.stringify({ id, name, now })));
}

export function boardDelete(db: SessionDb, id: string, now: number): boolean {
  return decode(storeNative<Native>().snBoardDelete(db, JSON.stringify({ id, now })));
}

export function boardInsertCard(db: SessionDb, card: BoardCard, now: number): { card: BoardCard; revision: number } | null {
  return decode(storeNative<Native>().snBoardInsertCard(db, JSON.stringify({ card, id: card.boardId, now, maxCards: BOARD_MAX_CARDS })));
}

export function boardMoveCards(db: SessionDb, boardId: string, placements: BoardPlacement[], now: number): BoardMoveResult | null {
  return decode(storeNative<Native>().snBoardMoveCards(db, JSON.stringify({ id: boardId, placements, now })));
}

export function boardSaveText(db: SessionDb, cardId: string, text: string, now: number): { card: BoardCard; revision: number; changed: boolean } | null {
  return decode(storeNative<Native>().snBoardSaveText(db, JSON.stringify({ cardId, text, now })));
}

export function boardSetThumb(db: SessionDb, cardId: string, version: number, now: number): { card: BoardCard; changed: boolean } | null {
  return decode(storeNative<Native>().snBoardSetThumb(db, JSON.stringify({ cardId, version, now })));
}

export function boardDeleteCards(db: SessionDb, boardId: string, ids: string[], now: number): number | null {
  return decode(storeNative<Native>().snBoardDeleteCards(db, JSON.stringify({ id: boardId, ids, now })));
}

export function boardRestoreCards(db: SessionDb, boardId: string, ids: string[], now: number, since: number): { cards: BoardCard[]; revision: number } | null {
  return decode(storeNative<Native>().snBoardRestoreCards(db, JSON.stringify({ id: boardId, ids, now, since, maxCards: BOARD_MAX_CARDS })));
}

export function boardTransferCards(db: SessionDb, fromId: string, toId: string, ids: string[], now: number): { revision: number; fromRevision: number; moved: string[] } | null {
  return decode(storeNative<Native>().snBoardTransferCards(db, JSON.stringify({ fromId, id: toId, ids, now, maxCards: BOARD_MAX_CARDS })));
}

export function boardCardsByIds(db: SessionDb, ids: string[]): BoardCard[] {
  return decode(storeNative<Native>().snBoardCardsByIds(db, JSON.stringify({ ids })));
}

export function boardDueCards(db: SessionDb, before: number): string[] {
  return decode(storeNative<Native>().snBoardDueCards(db, JSON.stringify({ before })));
}

export function boardPurgeCard(db: SessionDb, id: string, before: number): void {
  return decode(storeNative<Native>().snBoardPurgeCard(db, JSON.stringify({ id, before })));
}

export function boardEarliestDeleted(db: SessionDb): number | null {
  return decode(storeNative<Native>().snBoardEarliestDeleted(db, '{}'));
}

export function searchNotes(db: SessionDb, query: string, offset = 0, limit = 50, redact?: (text: string) => string): NoteSearchHit[] {
  return decode(storeNative<Native>().snSearchNotes(db, typeof query === 'string' ? query : '', offset, limit, Boolean(redact), providerRedactionForms()));
}

export function paneRows<T>(db: SessionDb): T {
  return decode(storeNative<Native>().snPaneRows(db, '{}'));
}

export function paneWrite(db: SessionDb, change: unknown): void {
  decode(storeNative<Native>().snPaneWrite(db, JSON.stringify(change)));
}
