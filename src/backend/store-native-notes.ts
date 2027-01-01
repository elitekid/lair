import { randomUUID } from 'node:crypto';
import { storeNative, sqliteError, type SessionDb, type StoreResult } from './store-native';
import { wire, WireError } from '../shared/i18n/wire';
import { AI_RESULT_BYTES } from './requests/ai-result';
import type { DomainRequest } from './requests/types';
import { providerRedactionForms } from './provider-accounts';
import {
  BOARD_MAX_BOARDS, BOARD_MAX_CARDS, BOARD_TEXT_MAX_CHARS, NOTE_MAX_CHARS,
  type Board, type BoardCard, type BoardSummary, type Note, type NoteSummary,
} from '../shared/contracts';

export interface BoardRequestFacts {
  now: number;
  uuid: string;
  root: string;
  sep: string;
  defaultName: string;
  nameLimit: number;
  maxBoards: number;
  maxCards: number;
  maxText: number;
  coord: number;
  size: number;
  grace: number;
  bytes: number;
}

export function noteTitle(body: string): string {
  return storeNative<Native>().snNoteTitle(body, providerRedactionForms());
}

export function shownNoteTitle(stored: string, body: string): string {
  return storeNative<Native>().snShownNoteTitle(stored, body, providerRedactionForms());
}

interface Native {
  nrNoteRequest(db: SessionDb, request: string, uuid: string, now: number, limit: number, bytes: number, forms: string[]): StoreResult;
  nrBoardRequest(db: SessionDb, request: string, facts: BoardRequestFacts): StoreResult;
  snNoteTitle(body: string, forms: string[]): string;
  snShownNoteTitle(stored: string, body: string, forms: string[]): string;
  snListNotes(db: SessionDb, args: string): StoreResult;
  snReadNote(db: SessionDb, args: string): StoreResult;
  snNoteTitleById(db: SessionDb, args: string): StoreResult;
  snBoardList(db: SessionDb, args: string): StoreResult;
  snBoardGet(db: SessionDb, args: string): StoreResult;
  snBoardNames(db: SessionDb, args: string): StoreResult;
  snBoardIdsOfCards(db: SessionDb, args: string): StoreResult;
  snBoardRead(db: SessionDb, args: string): StoreResult;
  snBoardCreate(db: SessionDb, args: string): StoreResult;
  snBoardCreateWithCards(db: SessionDb, args: string): StoreResult;
  snBoardRename(db: SessionDb, args: string): StoreResult;
  snBoardDelete(db: SessionDb, args: string): StoreResult;
  snBoardInsertCard(db: SessionDb, args: string): StoreResult;
  snBoardSetThumb(db: SessionDb, args: string): StoreResult;
  snBoardCardsByIds(db: SessionDb, args: string): StoreResult;
  snBoardDueCards(db: SessionDb, args: string): StoreResult;
  snBoardPurgeCard(db: SessionDb, args: string): StoreResult;
  snBoardEarliestDeleted(db: SessionDb, args: string): StoreResult;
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
      case 9: throw new WireError(wire('wireWork.note.saveInvalid'));
      case 10: throw new WireError(wire('wireWork.aiResult.offsetInvalid'), 'offset 은 0 이상의 정수여야 합니다.');
      case 11: throw new WireError(wire('wireWork.note.missing'));
      case 12: {
        const revision = Number(r.message);
        throw new WireError(wire('wireWork.note.aiConflictRevision', { revision }), `메모가 다른 곳에서 바뀌었습니다. 지금 버전 ${revision} 입니다. notes.note-read 로 다시 읽고 그 버전으로 저장하세요.`);
      }
      case 13: throw new WireError(wire('wireWork.note.deleteInvalid'));
      case 14: throw new WireError(wire('wireWork.note.readInvalid'));
      case 15: throw new WireError(wire('wireWork.note.aiConflict'));
      case 20: throw new WireError(wire('wireRecords.boards.checkBoard'));
      case 21: throw new WireError(wire('wireRecords.boards.checkCard'));
      case 22: throw new WireError(wire('wireRecords.boards.nameCheck'));
      case 23: throw new WireError(wire('wireRecords.boards.nameEmpty'));
      case 24: throw new WireError(wire('wireRecords.boards.moveCardsCheck'));
      case 25: throw new WireError(wire('wireRecords.boards.geometryCheck'));
      case 26: throw new WireError(wire('wireRecords.boards.textTooLong', { max: BOARD_TEXT_MAX_CHARS.toLocaleString('en-US') }));
      case 27: throw new WireError(wire('wireRecords.boards.boardNotFound'));
      case 28: throw new WireError(wire('wireRecords.boards.cardNotFound'));
      default: throw new Error(r.message);
    }
  }
  return JSON.parse(r.message) as T;
}

// JSON null is a valid new note ID and a default offset. Keep non-finite numbers distinct.
function requestJson(request: DomainRequest): string {
  return JSON.stringify(request, (_, value) => typeof value === 'number' && !Number.isFinite(value) ? false : value);
}

export function noteRequest(db: SessionDb, request: DomainRequest): unknown {
  return decode(storeNative<Native>().nrNoteRequest(
    db, requestJson(request), request.kind === 'note-save' && request.id === null ? randomUUID() : '',
    Date.now(), NOTE_MAX_CHARS, AI_RESULT_BYTES, providerRedactionForms(),
  ));
}

export function boardRequest(db: SessionDb, request: DomainRequest, facts: BoardRequestFacts): unknown {
  return decode(storeNative<Native>().nrBoardRequest(db, requestJson(request), facts));
}

export function listNotes(db: SessionDb): NoteSummary[] {
  return decode(storeNative<Native>().snListNotes(db, '{}'));
}

export function readNote(db: SessionDb, id: string): Note | null {
  if (typeof id !== 'string') return null;
  return decode(storeNative<Native>().snReadNote(db, JSON.stringify({ id })));
}

export function noteTitleById(db: SessionDb, id: string): string | undefined {
  if (typeof id !== 'string') return;
  return decode<string | null>(storeNative<Native>().snNoteTitleById(db, JSON.stringify({ id }))) ?? undefined;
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

export function boardSetThumb(db: SessionDb, cardId: string, version: number, now: number): { card: BoardCard; changed: boolean } | null {
  return decode(storeNative<Native>().snBoardSetThumb(db, JSON.stringify({ cardId, version, now })));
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

export function paneRows<T>(db: SessionDb): T {
  return decode(storeNative<Native>().snPaneRows(db, '{}'));
}

export function paneWrite(db: SessionDb, change: unknown): void {
  decode(storeNative<Native>().snPaneWrite(db, JSON.stringify(change)));
}
