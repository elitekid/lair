// The capture board service owns committed board and card state. The board* methods in store.ts handle tables.
// Validate, write, duplicate and clean up images here. Use fs/promises for all file I/O.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BoardClipFrameKind } from '../shared/board-video';
import { clipFileName, unpackClip } from './board-media';
import {
  BOARD_IMAGE_MAX_BYTES, BOARD_IMAGE_MAX_PIXELS, BOARD_IMAGE_MAX_SIDE, BOARD_MAX_BOARDS, BOARD_MAX_CARDS, BOARD_TEXT_MAX_CHARS, BOARD_THUMB_MAX_BYTES,
  type Board, type BoardAttachResult, type BoardCard, type BoardCardSource, type BoardImageInput, type BoardMoveResult, type BoardPlacement, type BoardSummary, type BoardTextInput,
} from '../shared/contracts';
import type { UiLanguage } from '../shared/i18n/core';
import { t as boardText } from '../shared/i18n/board';
import { wire, WireError } from '../shared/i18n/wire';
import { freeBoardSpot } from '../logic/board-spot';
import type { SessionStore } from './store';

export const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const NAME_MAX = 60;
const IMAGE_SOURCES: readonly BoardCardSource[] = ['browser', 'screen', 'window', 'display', 'paste', 'file'];
import { BOARD_UNDO_KEEP_MS as GRACE_MS } from './board-retention';
/** Delay the first cleanup to keep startup costs low. */
const BOOT_SWEEP_MS = 30 * 1000;
/** Original image limits for chat insertion match MAX_PNG, MAX_DIMENSION and MAX_PIXELS in src/desktop/file-input.ts. */
const ATTACH_MAX_BYTES = 20 * 1024 * 1024;
const ATTACH_MAX_SIDE = 16384;
const ATTACH_MAX_PIXELS = 16 * 1024 * 1024;
/** Directory under boards and filenames for large originals from the main process. Startup cleanup removes files older than one hour. */
const INCOMING = '.incoming';
const INCOMING_NAME = /^[0-9a-f-]{36}\.(png|clip)$/;
const INCOMING_STALE_MS = 60 * 60 * 1000;
const COORD_LIMIT = 1_000_000;
const SIZE_LIMIT = 100_000;
/** Place cards without coordinates within the default panel width of 520 minus 24 for margins. Only the UI knows the actual width. */
const FREE_SPOT_LIMIT = 496;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Read the PNG signature and first IHDR dimensions from the first 24 bytes without decoding. */
function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 33) return null;
  for (let index = 0; index < PNG_SIGNATURE.length; index++) if (bytes[index] !== PNG_SIGNATURE[index]) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return null;
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** WebP starts with 'RIFF', a four-byte size and 'WEBP'. */
function isWebp(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  const tag = (from: number) => String.fromCharCode(bytes[from], bytes[from + 1], bytes[from + 2], bytes[from + 3]);
  return tag(0) === 'RIFF' && tag(8) === 'WEBP';
}

function boardIdOf(value: unknown, label = '보드'): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw new WireError(label === '카드' ? wire('wireRecords.boards.checkCard') : wire('wireRecords.boards.checkBoard'), `${label}를 확인하세요.`);
  return value;
}

function cardIdsOf(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > BOARD_MAX_CARDS || !value.every(id => typeof id === 'string' && UUID.test(id))) throw new WireError(wire('wireRecords.boards.checkCard'), '카드를 확인하세요.');
  return [...new Set(value as string[])];
}

function nameOf(value: unknown): string {
  if (typeof value !== 'string') throw new WireError(wire('wireRecords.boards.nameCheck'), '보드 이름을 확인하세요.');
  // eslint-disable-next-line no-control-regex
  const name = [...value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()].slice(0, NAME_MAX).join('').trim();
  if (!name) throw new WireError(wire('wireRecords.boards.nameEmpty'), '보드 이름을 입력하세요.');
  return name;
}

function finite(value: unknown, limit: number): value is number { return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit; }

function geometryOf(value: { x?: unknown; y?: unknown; w?: unknown; h?: unknown }): { x: number; y: number; w: number; h: number } {
  const { x, y, w, h } = value;
  if (!finite(x, COORD_LIMIT) || !finite(y, COORD_LIMIT) || !finite(w, SIZE_LIMIT) || !finite(h, SIZE_LIMIT) || w < 1 || h < 1) throw new WireError(wire('wireRecords.boards.geometryCheck'), '카드 위치와 크기를 확인하세요.');
  return { x, y, w, h };
}

function isEnoent(error: unknown): boolean { return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'; }

/** Only video stills have frame metadata (timestamp in ms and kind). The caller names them by slot number. */
export interface BoardAttachItem { cardId: string; path: string; frame?: { ms: number; kind: BoardClipFrameKind } }
/** Video insertion plan with total frame count and duration. The caller collects actual inserted frames from items. */
export interface BoardAttachClipPlan { cardId: string; durationMs: number; total: number }

/** Original video with absolute path (file), lair-board URL for the hidden window (url) and duration. */
export interface BoardClipSource { cardId: string; file: string; url: string; durationMs: number }

export class BoardService {
  /** <app data>/boards stores <card ID>/<version>-original.png and <version>-thumb.webp per card. */
  private readonly root: string;
  /** <app data> is the base for temporary files such as clip-frames that must stay out of board backups. */
  private readonly dataRoot: string;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private timerAt = 0;
  private sweeping = false;
  private closed = false;

  constructor(private readonly store: SessionStore, directory: string) {
    this.root = join(directory, 'boards');
    this.dataRoot = directory;
  }

  /** Build only the <app data>/clip-frames path outside boards to exclude extracted frames from backups. */
  clipFramesRoot(): string { return join(this.dataRoot, 'clip-frames'); }
  /**
   * Return the original video path, URL and duration. Report 'missing' for absent cards and 'not-video' for other kinds or missing metadata.
   * src/desktop/board.ts serves lair-board://c/<card>/<version>/<variant>. Building the URL requires no file I/O.
   */
  clipSource(cardId: unknown): BoardClipSource | 'missing' | 'not-video' {
    const id = boardIdOf(cardId, /* i18n-keep: same error label as other boardIdOf calls here */ '카드');
    const [card] = this.store.boardCardsByIds([id]);
    if (!card) return 'missing';
    const names = card.kind === 'video' ? this.clipFileNames(card) : null;
    if (!card.clip || !names) return 'not-video';
    const variant = card.clip.mime === 'video/webm' ? 'clip-webm' : 'clip-mp4';
    return { cardId: card.id, file: join(this.root, card.id, names.video), url: `lair-board://c/${card.id}/${card.version}/${variant}`, durationMs: card.clip.durationMs };
  }

  private originalPath(cardId: string, version: number): string { return join(this.root, cardId, `${version}-original.png`); }
  /** Build the absolute original image path for the AI file reader without file I/O. */
  imageFile(card: Pick<BoardCard, 'id' | 'version'>): string { return this.originalPath(card.id, card.version); }
  /** Build the absolute card directory path without file I/O. Video stills reside here. */
  cardFolder(card: Pick<BoardCard, 'id'>): string { return join(this.root, card.id); }
  /** Build a video still's filename inside the card directory without file I/O. */
  frameName(card: Pick<BoardCard, 'version'>, index: number): string { return this.framePathName(card.version, index); }
  private thumbPath(cardId: string, version: number): string { return join(this.root, cardId, `${version}-thumb.webp`); }
  /** List video, poster and frame filenames in order. Return null without video metadata. */
  private clipFileNames(card: BoardCard): { video: string; thumb: string; frames: string[] } | null {
    if (!card.clip) return null;
    return { video: clipFileName(card.version, card.clip.mime === 'video/webm' ? 'clip-webm' : 'clip-mp4'), thumb: clipFileName(card.version, 'thumb'),
      frames: card.clip.frames.map((_, index) => this.framePathName(card.version, index)) };
  }
  /** Frame names follow <version>-frame-<n>.jpg, matching the frame-0 through frame-7 variant suffixes. */
  private framePathName(version: number, index: number): string { return clipFileName(version, `frame-${index}` as 'frame-0'); }

  /**
   * Return false for a missing card directory and throw for links or non-directories. Check the boards root every time too
   * in case it became a link at runtime. This takes two lstat calls.
   */
  private async cardFolderExists(cardId: string): Promise<boolean> {
    const invalid = () => new WireError(wire('wireRecords.boards.folderInvalid'), '보드 그림 폴더를 확인하세요. 링크나 올바르지 않은 폴더는 쓸 수 없습니다.');
    try {
      const root = await lstat(this.root);
      if (!root.isDirectory() || root.isSymbolicLink()) throw invalid();
      const folder = await lstat(join(this.root, cardId));
      if (!folder.isDirectory() || folder.isSymbolicLink()) throw invalid();
      return true;
    } catch (error) {
      if (isEnoent(error)) return false;
      throw error;
    }
  }

  // ---- Boards ----

  /** List boards, creating a localized Board 1 if empty. Only creation uses language, which defaults to Korean. */
  list(language: UiLanguage = 'ko'): BoardSummary[] {
    const boards = this.store.boardList();
    if (boards.length) return boards;
    return [this.store.boardCreate(randomUUID(), boardText.in(language, 'board.name.default', { n: 1 }), Date.now())];
  }

  /** AI app actions can list boards without creating a default board when empty. */
  listExisting(): BoardSummary[] {
    return this.store.boardList();
  }

  read(boardId: unknown): Board | null {
    return this.store.boardRead(boardIdOf(boardId));
  }

  /** Read a board header and page of cards for AI actions, limiting text to textChars. Return null for a missing board. */
  readPage(boardId: unknown, offset: number, limit: number, textChars: number): ReturnType<SessionStore['boardPage']> {
    return this.store.boardPage(boardIdOf(boardId), offset, limit, textChars);
  }

  /** Read a card's full text for AI actions. Return null if the card is absent from this board. */
  readCardText(boardId: unknown, cardId: unknown): ReturnType<SessionStore['boardCardText']> {
    return this.store.boardCardText(boardIdOf(boardId), boardIdOf(cardId, '카드'));
  }

  /** Fetch one undeleted card for continued AI video frame reads. The caller checks board membership with readCardText first. */
  readCard(cardId: string): BoardCard | undefined {
    return this.store.boardCardsByIds([cardId])[0];
  }

  create(name: unknown, language: UiLanguage = 'ko'): BoardSummary {
    let title: string;
    if (name === undefined || name === null || name === '') {
      const used = new Set(this.store.boardList().map(board => board.name));
      let number = used.size + 1;
      while (used.has(boardText.in(language, 'board.name.default', { n: number }))) number += 1;
      title = boardText.in(language, 'board.name.default', { n: number });
    } else title = nameOf(name);
    return this.store.boardCreate(randomUUID(), title, Date.now());
  }

  rename(boardId: unknown, name: unknown): void {
    const id = boardIdOf(boardId);
    if (this.store.boardRename(id, nameOf(name), Date.now()) === null) throw new WireError(wire('wireRecords.boards.boardNotFound'), '보드를 찾을 수 없습니다.');
  }

  /** Copy images asynchronously under new card IDs. Skip missing originals and clean up newly created directories on failure. */
  async duplicate(boardId: unknown, language: UiLanguage = 'ko'): Promise<void> {
    const source = this.store.boardRead(boardIdOf(boardId));
    if (!source) throw new WireError(wire('wireRecords.boards.boardNotFound'), '보드를 찾을 수 없습니다.');
    if (this.store.boardList().length >= BOARD_MAX_BOARDS) throw new WireError(wire('wireRecords.store.boardLimit', { max: String(BOARD_MAX_BOARDS) }), `보드는 ${BOARD_MAX_BOARDS}개까지 만들 수 있습니다.`);
    const created: string[] = [];
    const cards: BoardCard[] = [];
    const newBoardId = randomUUID();
    try {
      for (const card of source.cards) {
        const id = randomUUID();
        let hasThumb = false;
        if (card.kind === 'image') {
          // Skip missing source card directories and never copy through links.
          if (!await this.cardFolderExists(card.id)) continue;
          const directory = join(this.root, id);
          await mkdir(directory, { recursive: true, mode: 0o700 });
          created.push(directory);
          await this.cardFolderExists(id);
          try { await copyFile(this.originalPath(card.id, card.version), this.originalPath(id, card.version)); }
          catch (error) {
            if (!isEnoent(error)) throw error;
            await rm(directory, { recursive: true, force: true });
            continue;
          }
          if (card.hasThumb) {
            try { await copyFile(this.thumbPath(card.id, card.version), this.thumbPath(id, card.version)); hasThumb = true; }
            catch (error) { if (!isEnoent(error)) throw error; }
          }
        } else if (card.kind === 'video') {
          // Copy video, poster and stills. Skip cards with missing video or invalid metadata but tolerate missing posters and frames.
          const names = this.clipFileNames(card);
          if (!names || !await this.cardFolderExists(card.id)) continue;
          const directory = join(this.root, id);
          await mkdir(directory, { recursive: true, mode: 0o700 });
          created.push(directory);
          await this.cardFolderExists(id);
          try { await copyFile(join(this.root, card.id, names.video), join(directory, names.video)); }
          catch (error) {
            if (!isEnoent(error)) throw error;
            await rm(directory, { recursive: true, force: true });
            continue;
          }
          for (const name of [names.thumb, ...names.frames]) {
            try { await copyFile(join(this.root, card.id, name), join(directory, name)); if (name === names.thumb) hasThumb = true; }
            catch (error) { if (!isEnoent(error)) throw error; }
          }
        }
        cards.push({ ...card, id, boardId: newBoardId, hasThumb });
      }
      this.store.boardCreateWithCards(newBoardId, [...boardText.in(language, 'board.name.copy', { name: source.name })].slice(0, NAME_MAX).join(''), cards, Date.now());
    } catch (error) {
      for (const directory of created) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Delete the board row and mark its cards deleted. Cleanup removes files after 10 minutes. */
  delete(boardId: unknown): void {
    if (!this.store.boardDelete(boardIdOf(boardId), Date.now())) throw new WireError(wire('wireRecords.boards.boardNotFound'), '보드를 찾을 수 없습니다.');
    this.schedule(GRACE_MS + 1000);
  }

  // ---- Cards ----

  addText(boardId: unknown, input: unknown): BoardCard {
    const id = boardIdOf(boardId);
    const value = input as Partial<BoardTextInput> | null;
    if (!value || typeof value !== 'object' || typeof value.text !== 'string' || value.text.length > BOARD_TEXT_MAX_CHARS) {
      throw new WireError(wire('wireRecords.boards.textTooLong', { max: BOARD_TEXT_MAX_CHARS.toLocaleString('en-US') }), `글은 ${BOARD_TEXT_MAX_CHARS.toLocaleString('en-US')}자 이하여야 합니다.`);
    }
    const place = geometryOf(value);
    const card: BoardCard = { id: randomUUID(), boardId: id, kind: 'text', ...place, z: 0, text: value.text, version: 0, pxW: 0, pxH: 0, bytes: 0,
      hasThumb: false, source: 'text', rev: 1, createdAt: 0, updatedAt: 0 };
    const inserted = this.store.boardInsertCard(card, Date.now());
    if (!inserted) throw new WireError(wire('wireRecords.boards.boardNotFound'), '보드를 찾을 수 없습니다.');
    return inserted.card;
  }

  /** Write original and thumbnail to temporary names and rename before insertion. Remove written files on any failure. */
  async addImage(boardId: unknown, input: unknown): Promise<BoardCard> {
    const file = (input as { originalFile?: unknown } | null)?.originalFile;
    if (file === undefined) return this.addImageChecked(boardId, input, null);
    // Reject invalid filenames before constructing paths for large originals supplied by the main process.
    if (typeof file !== 'string' || !INCOMING_NAME.test(file) || !file.endsWith('.png')) throw new WireError(wire('wireRecords.boards.pngCheck'), '보드에 넣을 PNG 그림을 확인하세요.');
    const path = join(this.root, INCOMING, file);
    try { return await this.addImageChecked(boardId, input, path); }
    catch (error) {
      await rm(path, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Validate the .incoming file and read its first 33 bytes. Reject links, non-regular files and oversized inputs. */
  private async inspectIncoming(path: string): Promise<{ head: Uint8Array; bytes: number }> {
    const invalid = () => new WireError(wire('wireRecords.boards.pngCheckSize'), '보드에 넣을 PNG 그림을 확인하세요. 40 MiB 이하만 넣을 수 있습니다.');
    try {
      for (const folder of [this.root, join(this.root, INCOMING)]) {
        const info = await lstat(folder);
        if (!info.isDirectory() || info.isSymbolicLink()) throw invalid();
      }
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || !info.size || info.size > BOARD_IMAGE_MAX_BYTES) throw invalid();
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const head = new Uint8Array(33);
        const { bytesRead } = await handle.read(head, 0, 33, 0);
        return { head: head.subarray(0, bytesRead), bytes: info.size };
      } finally { await handle.close().catch(() => undefined); }
    } catch (error) {
      if (isEnoent(error)) throw invalid();
      throw error;
    }
  }

  /** Dimension limits shared by byte and file inputs. */
  private checkImageSize(size: { width: number; height: number }): void {
    if (size.width < 1 || size.height < 1 || size.width > BOARD_IMAGE_MAX_SIDE || size.height > BOARD_IMAGE_MAX_SIDE
      || size.width * size.height > BOARD_IMAGE_MAX_PIXELS) {
      throw new WireError(wire('wireRecords.boards.imageTooLarge'), '그림이 너무 큽니다. 긴 변 16384px, 4천만 픽셀 이하만 넣을 수 있습니다.');
    }
  }

  /** Use input.original bytes when incoming is null, otherwise use the file at that path. */
  private async addImageChecked(boardId: unknown, input: unknown, incoming: string | null): Promise<BoardCard> {
    const id = boardIdOf(boardId);
    const value = input as Partial<BoardImageInput> | null;
    if (!value || typeof value !== 'object') throw new WireError(wire('wireRecords.boards.pngCheckSize'), '보드에 넣을 PNG 그림을 확인하세요. 40 MiB 이하만 넣을 수 있습니다.');
    let size: { width: number; height: number } | null;
    let originalBytes: number;
    if (incoming) {
      if (value.original !== undefined) throw new WireError(wire('wireRecords.boards.pngCheck'), '보드에 넣을 PNG 그림을 확인하세요.');
      const found = await this.inspectIncoming(incoming);
      originalBytes = found.bytes;
      size = pngSize(found.head);
      const claimed = value as { pxW?: unknown; pxH?: unknown };
      if (size && ((claimed.pxW !== undefined && claimed.pxW !== size.width) || (claimed.pxH !== undefined && claimed.pxH !== size.height))) size = null;
    } else {
      if (!(value.original instanceof Uint8Array) || !value.original.byteLength || value.original.byteLength > BOARD_IMAGE_MAX_BYTES) {
        throw new WireError(wire('wireRecords.boards.pngCheckSize'), '보드에 넣을 PNG 그림을 확인하세요. 40 MiB 이하만 넣을 수 있습니다.');
      }
      originalBytes = value.original.byteLength;
      size = pngSize(value.original);
    }
    if (!size) throw new WireError(wire('wireRecords.boards.pngCheck'), '보드에 넣을 PNG 그림을 확인하세요.');
    this.checkImageSize(size);
    const thumb = value.thumb ?? null;
    if (thumb !== null && (!(thumb instanceof Uint8Array) || !thumb.byteLength || thumb.byteLength > BOARD_THUMB_MAX_BYTES || !isWebp(thumb))) {
      throw new WireError(wire('wireRecords.boards.thumbCheck'), '썸네일 그림을 확인하세요.');
    }
    if (!IMAGE_SOURCES.includes(value.source as BoardCardSource)) throw new WireError(wire('wireRecords.boards.sourceCheck'), '캡처 출처를 확인하세요.');
    const board = this.store.boardGet(id);
    if (!board) throw new WireError(wire('wireRecords.boards.boardNotFound'), '보드를 찾을 수 없습니다.');
    // Check limits before writing large files and again inside the database transaction.
    if (board.cardCount >= BOARD_MAX_CARDS) throw new WireError(wire('wireRecords.store.cardLimit', { max: String(BOARD_MAX_CARDS) }), `카드는 보드 하나에 ${BOARD_MAX_CARDS}장까지 둘 수 있습니다.`);
    const w = value.w === undefined ? Math.min(size.width, 320) : value.w;
    const h = value.h === undefined ? Math.max(1, Math.round(w * size.height / size.width)) : value.h;
    const place = geometryOf({ x: value.x ?? 0, y: value.y ?? 0, w, h });
    const cardId = randomUUID();
    const version = 1;
    const directory = join(this.root, cardId);
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await this.cardFolderExists(cardId);
      // Rename file inputs on the same filesystem to avoid rewriting them.
      if (incoming) await rename(incoming, join(directory, `${version}-original.png`));
      else await this.writeFinal(directory, `${version}-original.png`, value.original as Uint8Array);
      if (thumb) await this.writeFinal(directory, `${version}-thumb.webp`, thumb);
      // Choose a position after file I/O just before saving so concurrent inserts cannot choose the same spot.
      const spot = value.x == null || value.y == null ? freeBoardSpot(this.store.boardRead(id)?.cards ?? [], w, h, FREE_SPOT_LIMIT) : null;
      const card: BoardCard = { id: cardId, boardId: id, kind: 'image', ...place, ...(spot ? { x: value.x ?? spot.x, y: value.y ?? spot.y } : {}), z: 0, text: '', version, pxW: size.width, pxH: size.height,
        bytes: originalBytes, hasThumb: thumb !== null, source: value.source as BoardCardSource, rev: 1, createdAt: 0, updatedAt: 0 };
      const inserted = this.store.boardInsertCard(card, Date.now());
      if (!inserted) throw new WireError(wire('wireRecords.boards.boardNotFound'), '보드를 찾을 수 없습니다.');
      return inserted.card;
    } catch (error) {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Validate boards/.incoming/<uuid>.clip from the main process with board-media, extract into the card directory and insert a video card.
   * Always remove the .clip file. On failure also remove the new directory to avoid partial cards.
   */
  async addClip(boardId: unknown, file: unknown): Promise<BoardCard> {
    if (typeof file !== 'string' || !INCOMING_NAME.test(file) || !file.endsWith('.clip')) throw new WireError(wire('wireRecords.boards.clipCheck'), '보드에 넣을 영상 파일을 확인하세요.');
    const path = join(this.root, INCOMING, file);
    try { return await this.addClipChecked(boardId, path); }
    finally { await rm(path, { force: true }).catch(() => undefined); }
  }

  private async addClipChecked(boardId: unknown, path: string): Promise<BoardCard> {
    const id = boardIdOf(boardId);
    const invalid = () => new WireError(wire('wireRecords.boards.clipCheck'), '보드에 넣을 영상 파일을 확인하세요.');
    // Require real directories for both boards and .incoming. Reject links.
    for (const folder of [this.root, join(this.root, INCOMING)]) {
      const info = await lstat(folder).catch(error => { if (isEnoent(error)) throw invalid(); throw error; });
      if (!info.isDirectory() || info.isSymbolicLink()) throw invalid();
    }
    const board = this.store.boardGet(id);
    if (!board) throw new WireError(wire('wireRecords.boards.boardNotFound'), '보드를 찾을 수 없습니다.');
    // Check limits before extraction and again in the database transaction.
    if (board.cardCount >= BOARD_MAX_CARDS) throw new WireError(wire('wireRecords.store.cardLimit', { max: String(BOARD_MAX_CARDS) }), `카드는 보드 하나에 ${BOARD_MAX_CARDS}장까지 둘 수 있습니다.`);
    const cardId = randomUUID();
    const version = 1;
    const directory = join(this.root, cardId);
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await this.cardFolderExists(cardId);
      const clip = await unpackClip(path, directory, version);
      const w = Math.min(clip.pxW, 320);
      const h = Math.max(1, Math.round(w * clip.pxH / clip.pxW));
      const spot = freeBoardSpot(this.store.boardRead(id)?.cards ?? [], w, h, FREE_SPOT_LIMIT);
      const place = geometryOf({ x: spot.x, y: spot.y, w, h });
      const card: BoardCard = { id: cardId, boardId: id, kind: 'video', ...place, z: 0, text: '', version, pxW: clip.pxW, pxH: clip.pxH,
        bytes: clip.videoBytes, hasThumb: true, source: clip.source, rev: 1, createdAt: 0, updatedAt: 0, clip: clip.info };
      const inserted = this.store.boardInsertCard(card, Date.now());
      if (!inserted) throw new WireError(wire('wireRecords.boards.boardNotFound'), '보드를 찾을 수 없습니다.');
      return inserted.card;
    } catch (error) {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async writeFinal(directory: string, name: string, bytes: Uint8Array): Promise<void> {
    const temporary = join(directory, `.${randomUUID()}.tmp`);
    await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx' });
    await rename(temporary, join(directory, name));
  }

  /**
   * Store a UI-generated thumbnail only for an existing image card with a matching version and no thumbnail.
   * Otherwise return the current card unchanged. Leave rev unchanged.
   */
  async setThumb(cardId: unknown, version: unknown, thumb: unknown): Promise<BoardCard> {
    const id = boardIdOf(cardId, '카드');
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) throw new WireError(wire('wireRecords.boards.checkCard'), '카드를 확인하세요.');
    if (!(thumb instanceof Uint8Array) || !thumb.byteLength || thumb.byteLength > BOARD_THUMB_MAX_BYTES || !isWebp(thumb)) throw new WireError(wire('wireRecords.boards.thumbCheck'), '썸네일 그림을 확인하세요.');
    const [card] = this.store.boardCardsByIds([id]);
    if (!card) throw new WireError(wire('wireRecords.boards.cardNotFound'), '카드를 찾을 수 없습니다. 다른 곳에서 지웠을 수 있습니다.');
    if (card.kind !== 'image' || card.version !== version || card.hasThumb) return card;
    // A missing directory leaves nowhere to write for this card. Throw on links.
    if (!await this.cardFolderExists(id)) return card;
    await this.writeFinal(join(this.root, id), `${version}-thumb.webp`, thumb);
    const saved = this.store.boardSetThumb(id, version, Date.now());
    if (!saved) throw new WireError(wire('wireRecords.boards.cardNotFound'), '카드를 찾을 수 없습니다. 다른 곳에서 지웠을 수 있습니다.');
    return saved.card;
  }

  move(boardId: unknown, cards: unknown): BoardMoveResult {
    const id = boardIdOf(boardId);
    if (!Array.isArray(cards) || cards.length > BOARD_MAX_CARDS) throw new WireError(wire('wireRecords.boards.moveCardsCheck'), '옮길 카드를 확인하세요.');
    // For duplicate cards, the last entry wins.
    const byId = new Map<string, BoardPlacement>();
    for (const item of cards as Array<Partial<BoardPlacement> | null>) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !UUID.test(item.id)) throw new WireError(wire('wireRecords.boards.moveCardsCheck'), '옮길 카드를 확인하세요.');
      const place = geometryOf(item);
      if (typeof item.z !== 'number' || !Number.isSafeInteger(item.z) || Math.abs(item.z) > 1_000_000_000
        || typeof item.rev !== 'number' || !Number.isSafeInteger(item.rev) || item.rev < 0) throw new WireError(wire('wireRecords.boards.moveCardsCheck'), '옮길 카드를 확인하세요.');
      byId.set(item.id, { id: item.id, ...place, z: item.z, rev: item.rev });
    }
    const result = this.store.boardMoveCards(id, [...byId.values()], Date.now());
    if (!result) throw new WireError(wire('wireRecords.boards.boardNotFound'), '보드를 찾을 수 없습니다.');
    return result;
  }

  /** Last save wins. Find the card by ID even after a move to another board. */
  saveText(cardId: unknown, text: unknown): BoardCard {
    const id = boardIdOf(cardId, '카드');
    if (typeof text !== 'string' || text.length > BOARD_TEXT_MAX_CHARS) throw new WireError(wire('wireRecords.boards.textTooLong', { max: BOARD_TEXT_MAX_CHARS.toLocaleString('en-US') }), `글은 ${BOARD_TEXT_MAX_CHARS.toLocaleString('en-US')}자 이하여야 합니다.`);
    const saved = this.store.boardSaveText(id, text, Date.now());
    if (!saved) throw new WireError(wire('wireRecords.boards.cardNotFound'), '카드를 찾을 수 없습니다. 다른 곳에서 지웠을 수 있습니다.');
    return saved.card;
  }

  deleteCards(boardId: unknown, cardIds: unknown): { revision: number } {
    const revision = this.store.boardDeleteCards(boardIdOf(boardId), cardIdsOf(cardIds), Date.now());
    if (revision === null) throw new WireError(wire('wireRecords.boards.boardNotFound'), '보드를 찾을 수 없습니다.');
    return { revision };
  }

  restoreCards(boardId: unknown, cardIds: unknown): BoardCard[] {
    const now = Date.now();
    const restored = this.store.boardRestoreCards(boardIdOf(boardId), cardIdsOf(cardIds), now, now - GRACE_MS);
    if (!restored) throw new WireError(wire('wireRecords.boards.boardNotFound'), '보드를 찾을 수 없습니다.');
    return restored.cards;
  }

  transferCards(fromBoardId: unknown, toBoardId: unknown, cardIds: unknown): { revision: number } {
    const result = this.store.boardTransferCards(boardIdOf(fromBoardId), boardIdOf(toBoardId), cardIdsOf(cardIds), Date.now());
    if (!result) throw new WireError(wire('wireRecords.boards.boardNotFound'), '보드를 찾을 수 없습니다.');
    return { revision: result.revision };
  }

  // ---- Chat insertion ----

  /**
   * Select images in cardIds order. The caller copies them through the existing importFiles attachment flow.
   * room counts available staged attachment slots. Skip text cards handled by insertDraft in the UI.
   */
  async attachPlan(cardIds: unknown, room: number): Promise<{ items: BoardAttachItem[]; skipped: BoardAttachResult['skipped']; clips: BoardAttachClipPlan[] }> {
    if (!Array.isArray(cardIds) || cardIds.length > BOARD_MAX_CARDS || !cardIds.every(id => typeof id === 'string')) throw new WireError(wire('wireRecords.boards.checkCard'), '카드를 확인하세요.');
    const order = [...new Set(cardIds as string[])];
    const found = new Map(this.store.boardCardsByIds(order.filter(id => UUID.test(id))).map(card => [card.id, card]));
    const items: BoardAttachItem[] = [];
    const skipped: BoardAttachResult['skipped'] = [];
    const clips: BoardAttachClipPlan[] = [];
    for (const cardId of order) {
      const card = found.get(cardId);
      if (!card) { skipped.push({ cardId, reason: 'missing' }); continue; }
      if (card.kind === 'video') {
        // Expand videos into stills, filling slots in card order. Use existing limit handling when no slots remain.
        if (!card.clip) { skipped.push({ cardId, reason: 'missing' }); continue; }
        if (items.length >= room) { skipped.push({ cardId, reason: 'limit' }); continue; }
        const folder = await this.cardFolderExists(card.id).catch(() => false);
        const present: number[] = [];
        if (folder) {
          for (let index = 0; index < card.clip.frames.length; index++) {
            const info = await lstat(join(this.root, card.id, this.framePathName(card.version, index))).catch(error => { if (isEnoent(error)) return null; throw error; });
            if (info && info.isFile() && info.size <= ATTACH_MAX_BYTES) present.push(index);
          }
        }
        if (!present.length) { skipped.push({ cardId, reason: 'missing' }); continue; }
        const frames = card.clip.frames;
        // Pick the top score, start, end, then descending scores with earlier frames winning ties. Insert chronologically.
        const byScore = [...present].sort((a, b) => frames[b].score - frames[a].score || a - b);
        const first = (kind: BoardClipFrameKind) => present.find(index => frames[index].kind === kind);
        const ranked = [...new Set([byScore[0], first('start'), first('end'), ...byScore].filter((index): index is number => index !== undefined))];
        const chosen = ranked.slice(0, room - items.length).sort((a, b) => frames[a].ms - frames[b].ms || a - b);
        clips.push({ cardId, durationMs: card.clip.durationMs, total: frames.length });
        for (const index of chosen) items.push({ cardId, path: join(this.root, card.id, this.framePathName(card.version, index)), frame: { ms: frames[index].ms, kind: frames[index].kind } });
        continue;
      }
      if (card.kind !== 'image') continue;
      // Treat linked card directories as missing images.
      const folder = await this.cardFolderExists(card.id).catch(() => false);
      if (!folder) { skipped.push({ cardId, reason: 'missing' }); continue; }
      const path = this.originalPath(card.id, card.version);
      const info = await lstat(path).catch(error => { if (isEnoent(error)) return null; throw error; });
      if (!info || !info.isFile()) { skipped.push({ cardId, reason: 'missing' }); continue; }
      if (info.size > ATTACH_MAX_BYTES || card.pxW > ATTACH_MAX_SIDE || card.pxH > ATTACH_MAX_SIDE || card.pxW * card.pxH > ATTACH_MAX_PIXELS) {
        skipped.push({ cardId, reason: 'too-large' });
        continue;
      }
      if (items.length >= room) { skipped.push({ cardId, reason: 'limit' }); continue; }
      items.push({ cardId, path });
    }
    return { items, skipped, clips };
  }

  // ---- Cleanup ----

  /** Defer a single startup cleanup to limit startup cost. No periodic timer. */
  scheduleBootSweep(): void { this.schedule(BOOT_SWEEP_MS); }

  /** Keep any earlier schedule or reset the one-shot timer to this time. */
  private schedule(delay: number): void {
    if (this.closed) return;
    const at = Date.now() + delay;
    if (this.timer && this.timerAt <= at) return;
    if (this.timer) clearTimeout(this.timer);
    this.timerAt = at;
    this.timer = setTimeout(() => { this.timer = undefined; void this.sweep(); }, delay);
    this.timer.unref();
  }

  /** Remove directories and rows one by one 10 minutes after deleted_at. Schedule another pass when remaining deletions mature. */
  private async sweep(): Promise<void> {
    if (this.sweeping || this.closed) return;
    this.sweeping = true;
    await this.sweepIncoming();
    try {
      for (;;) {
        const before = Date.now() - GRACE_MS;
        const due = this.store.boardDueCards(before);
        if (!due.length) break;
        for (const id of due) {
          if (this.closed) return;
          await rm(join(this.root, id), { recursive: true, force: true });
          this.store.boardPurgeCard(id, before);
        }
      }
      const next = this.store.boardEarliestDeleted();
      if (next !== null && !this.closed) this.schedule(Math.max(1000, next + GRACE_MS - Date.now()) + 1000);
    } catch { /* Retry at next startup or board deletion. */ }
    finally { this.sweeping = false; }
  }

  /** Remove .incoming files older than one hour. Skip linked directories and retry failures on the next cleanup. */
  private async sweepIncoming(): Promise<void> {
    try {
      const folder = join(this.root, INCOMING);
      const info = await lstat(folder);
      if (!info.isDirectory() || info.isSymbolicLink()) return;
      const before = Date.now() - INCOMING_STALE_MS;
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        if (this.closed) return;
        if (!entry.isFile()) continue;
        const path = join(folder, entry.name);
        const file = await lstat(path).catch(() => null);
        if (file && file.isFile() && file.mtimeMs < before) await rm(path, { force: true });
      }
    } catch { /* Nothing to do if absent. */ }
  }

  /** Cancel scheduled cleanup on shutdown. */
  dispose(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
