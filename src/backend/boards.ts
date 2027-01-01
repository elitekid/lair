// SQLite and placement stay on the JS thread. Board media jobs run between store calls.
import { randomUUID } from 'node:crypto';
import { join, sep } from 'node:path';
import {
  BOARD_CLIP_BUNDLE_MAX_BYTES, BOARD_CLIP_FRAME_MAX_BYTES, BOARD_CLIP_FRAMES, BOARD_CLIP_HEADER_MAX_BYTES,
  BOARD_CLIP_MAX_MS, BOARD_CLIP_VIDEO_MAX_BYTES, BOARD_FILE_VARIANTS, type BoardClipFrameKind, type BoardFileVariant,
} from '../shared/board-video';
import { SCENE_KINDS } from '../shared/schedule-lists';
import { boardMedia, type MediaStatus, type MediaStop } from './board-media-native';
import { writeIoError } from './checkpoint-native';
import {
  BOARD_IMAGE_MAX_BYTES, BOARD_IMAGE_MAX_PIXELS, BOARD_IMAGE_MAX_SIDE, BOARD_MAX_BOARDS, BOARD_MAX_CARDS, BOARD_TEXT_MAX_CHARS, BOARD_THUMB_MAX_BYTES,
  type BoardAttachResult, type BoardCard, type BoardCardSource, type BoardImageInput,
} from '../shared/contracts';
import type { UiLanguage } from '../shared/i18n/core';
import { t as boardText } from '../shared/i18n/board';
import { wire, WireError } from '../shared/i18n/wire';
import { freeBoardSpot } from '../logic/board-spot';
import type { DomainRequest } from './requests/types';
import { AI_RESULT_BYTES } from './requests/ai-result';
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
const INCOMING_STALE_MS = 60 * 60 * 1000;
const COORD_LIMIT = 1_000_000;
const SIZE_LIMIT = 100_000;
/** Place cards without coordinates within the default panel width of 520 minus 24 for margins. Only the UI knows the actual width. */
const FREE_SPOT_LIMIT = 496;

const IMAGE_LIMITS = { bytes: BOARD_IMAGE_MAX_BYTES, side: BOARD_IMAGE_MAX_SIDE, pixels: BOARD_IMAGE_MAX_PIXELS };
const ATTACH_LIMITS = { bytes: ATTACH_MAX_BYTES, side: ATTACH_MAX_SIDE, pixels: ATTACH_MAX_PIXELS };
const CLIP_LIMITS = {
  bundle: BOARD_CLIP_BUNDLE_MAX_BYTES, header: BOARD_CLIP_HEADER_MAX_BYTES, side: BOARD_IMAGE_MAX_SIDE,
  duration: BOARD_CLIP_MAX_MS, slack: 2000, poster: BOARD_THUMB_MAX_BYTES, video: BOARD_CLIP_VIDEO_MAX_BYTES,
  frame: BOARD_CLIP_FRAME_MAX_BYTES, count: BOARD_CLIP_FRAMES, chunk: 1024 * 1024,
  kinds: SCENE_KINDS, sources: ['screen', 'window', 'display'],
} as const;

function clipFileName(version: number, variant: BoardFileVariant): string { return `${version}-${BOARD_FILE_VARIANTS[variant].suffix}`; }

function mediaNames(version?: number) {
  const name = (variant: BoardFileVariant) => version === undefined ? BOARD_FILE_VARIANTS[variant].suffix : clipFileName(version, variant);
  return {
    original: name('original'), thumb: name('thumb'), webm: name('clip-webm'), mp4: name('clip-mp4'),
    frames: Array.from({ length: BOARD_CLIP_FRAMES }, (_, index) => name(`frame-${index}` as BoardFileVariant)),
  };
}
const SUFFIXES = mediaNames();
/** Duplicate jobs still copying. Process exit waits for native jobs, so shutdown cancels them. */
const copying = new Set<MediaStop>();
export function stopBoardCopies(): void { for (const stop of copying) stop.cancel(); }
const EMPTY = Buffer.alloc(0);
const view = (bytes: Uint8Array) => bytes.byteLength ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : EMPTY;
const temporary = () => `.${randomUUID()}.tmp`;

function mediaCard(card?: BoardCard) {
  return {
    id: card?.id ?? '', kind: card?.kind ?? '', version: String(card?.version ?? 0), hasThumb: card?.hasThumb ?? false,
    width: card?.pxW ?? 0, height: card?.pxH ?? 0, hasClip: !!card?.clip, mime: card?.clip?.mime ?? '',
    duration: card?.clip?.durationMs ?? 0, frames: card?.clip?.frames ?? [],
  };
}

function checked({ code, why, dest }: MediaStatus): void {
  switch (code) {
    case 0: return;
    case -1: throw new WireError(wire('wireRecords.boards.folderInvalid'), '보드 그림 폴더를 확인하세요. 링크나 올바르지 않은 폴더는 쓸 수 없습니다.');
    case -2: throw new WireError(wire('wireRecords.boards.pngCheckSize'), '보드에 넣을 PNG 그림을 확인하세요. 40 MiB 이하만 넣을 수 있습니다.');
    case -3: throw new WireError(wire('wireRecords.boards.pngCheck'), '보드에 넣을 PNG 그림을 확인하세요.');
    case -4: throw new WireError(wire('wireRecords.boards.imageTooLarge'), '그림이 너무 큽니다. 긴 변 16384px, 4천만 픽셀 이하만 넣을 수 있습니다.');
    case -5: throw new WireError(wire('wireRecords.boards.clipCheck'), '보드에 넣을 영상 파일을 확인하세요.');
    case -6: throw new WireError(wire('wireRecords.boards.clipTooLarge'), '영상이 너무 크거나 깁니다. 10분, 140 MiB 이하만 넣을 수 있습니다.');
    case -8: throw new Error('cancelled');
  }
  const error = writeIoError(code, why.call, why.at);
  // Node names no path in errors from an open file.
  if (why.call === 'read' || why.call === 'write' || why.call === 'close') {
    error.message = error.message.slice(0, -(why.at.length + 3));
    delete error.path;
  }
  if (dest && (why.call === 'copyfile' || why.call === 'rename')) {
    Object.assign(error, { dest });
    error.message += ` -> '${dest}'`;
  }
  throw error;
}

function checkThumb(thumb: unknown): asserts thumb is Uint8Array {
  if (!(thumb instanceof Uint8Array) || !boardMedia().bmThumbValid(view(thumb).subarray(0, 12), thumb.byteLength, BOARD_THUMB_MAX_BYTES)) {
    throw new WireError(wire('wireRecords.boards.thumbCheck'), '썸네일 그림을 확인하세요.');
  }
}

function boardIdOf(value: unknown, label = '보드'): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw new WireError(label === '카드' ? wire('wireRecords.boards.checkCard') : wire('wireRecords.boards.checkBoard'), `${label}를 확인하세요.`);
  return value;
}

function finite(value: unknown, limit: number): value is number { return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit; }

function geometryOf(value: { x?: unknown; y?: unknown; w?: unknown; h?: unknown }): { x: number; y: number; w: number; h: number } {
  const { x, y, w, h } = value;
  if (!finite(x, COORD_LIMIT) || !finite(y, COORD_LIMIT) || !finite(w, SIZE_LIMIT) || !finite(h, SIZE_LIMIT) || w < 1 || h < 1) throw new WireError(wire('wireRecords.boards.geometryCheck'), '카드 위치와 크기를 확인하세요.');
  return { x, y, w, h };
}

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
  private incomingStop: MediaStop | undefined;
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
    if (card.kind !== 'video' || !card.clip) return 'not-video';
    const variant = card.clip.mime === 'video/webm' ? 'clip-webm' : 'clip-mp4';
    return { cardId: card.id, file: join(this.root, card.id, clipFileName(card.version, variant)), url: `lair-board://c/${card.id}/${card.version}/${variant}`, durationMs: card.clip.durationMs };
  }

  // ---- Boards ----

  request(request: DomainRequest): unknown {
    const language = request.language === 'en' ? 'en' : 'ko';
    const needsId = request.kind === 'board-create' || request.kind === 'board-add-text' || request.kind === 'boards-list';
    // Both localized templates end in the board number. Native chooses the first unused number.
    const defaultName = boardText.in(language, 'board.name.default', { n: 1 }).slice(0, -1);
    return this.store.boardRequest(request, {
      now: Date.now(), uuid: needsId ? randomUUID() : '', root: this.root, sep, defaultName,
      nameLimit: NAME_MAX, maxBoards: BOARD_MAX_BOARDS, maxCards: BOARD_MAX_CARDS,
      maxText: BOARD_TEXT_MAX_CHARS, coord: COORD_LIMIT, size: SIZE_LIMIT,
      grace: GRACE_MS, bytes: AI_RESULT_BYTES,
    });
  }

  /** Copy images asynchronously under new card IDs. Skip missing originals and clean up newly created directories on failure. */
  async duplicate(boardId: unknown, language: UiLanguage = 'ko'): Promise<void> {
    const source = this.store.boardRead(boardIdOf(boardId));
    if (!source) throw new WireError(wire('wireRecords.boards.boardNotFound'), '보드를 찾을 수 없습니다.');
    if (this.store.boardList().length >= BOARD_MAX_BOARDS) throw new WireError(wire('wireRecords.store.boardLimit', { max: String(BOARD_MAX_BOARDS) }), `보드는 ${BOARD_MAX_BOARDS}개까지 만들 수 있습니다.`);
    const newBoardId = randomUUID();
    const ids = source.cards.map(() => randomUUID());
    const api = boardMedia();
    const stop = new api.PruvCancel();
    copying.add(stop);
    const result = await api.bmDuplicate(stop, this.root, source.cards.map(mediaCard), ids, SUFFIXES).finally(() => copying.delete(stop));
    checked(result.status);
    try {
      const cards = result.copied.map(({ index, hasThumb }) => ({ ...source.cards[index], id: ids[index], boardId: newBoardId, hasThumb }));
      this.store.boardCreateWithCards(newBoardId, [...boardText.in(language, 'board.name.copy', { name: source.name })].slice(0, NAME_MAX).join(''), cards, Date.now());
    } catch (error) {
      await boardMedia().bmCleanup(result.created, '');
      throw error;
    }
  }

  /** Delete the board row and mark its cards deleted. Cleanup removes files after 10 minutes. */
  delete(boardId: unknown): void {
    if (!this.store.boardDelete(boardIdOf(boardId), Date.now())) throw new WireError(wire('wireRecords.boards.boardNotFound'), '보드를 찾을 수 없습니다.');
    this.schedule(GRACE_MS + 1000);
  }

  // ---- Cards ----

  private checkCapacity(id: string): void {
    const board = this.store.boardGet(id);
    if (!board) throw new WireError(wire('wireRecords.boards.boardNotFound'), '보드를 찾을 수 없습니다.');
    // Check limits before writing large files and again inside the database transaction.
    if (board.cardCount >= BOARD_MAX_CARDS) throw new WireError(wire('wireRecords.store.cardLimit', { max: String(BOARD_MAX_CARDS) }), `카드는 보드 하나에 ${BOARD_MAX_CARDS}장까지 둘 수 있습니다.`);
  }

  async addImage(boardId: unknown, input: unknown): Promise<BoardCard> {
    const file = (input as { originalFile?: unknown } | null)?.originalFile;
    if (file !== undefined && (typeof file !== 'string' || !boardMedia().bmIncomingName(file, false))) {
      throw new WireError(wire('wireRecords.boards.pngCheck'), '보드에 넣을 PNG 그림을 확인하세요.');
    }
    let incoming = file === undefined ? '' : join(this.root, INCOMING, file);
    let rollback = '';
    try {
      const id = boardIdOf(boardId);
      const value = input as Partial<BoardImageInput> | null;
      if (!value || typeof value !== 'object') throw new WireError(wire('wireRecords.boards.pngCheckSize'), '보드에 넣을 PNG 그림을 확인하세요. 40 MiB 이하만 넣을 수 있습니다.');
      let data: Buffer = EMPTY;
      let size;
      if (incoming) {
        if (value.original !== undefined) throw new WireError(wire('wireRecords.boards.pngCheck'), '보드에 넣을 PNG 그림을 확인하세요.');
        size = await boardMedia().bmIncomingPng(this.root, incoming, {
          hasWidth: value.pxW !== undefined, width: typeof value.pxW === 'number' ? value.pxW : -1,
          hasHeight: value.pxH !== undefined, height: typeof value.pxH === 'number' ? value.pxH : -1,
        }, IMAGE_LIMITS);
        if (size.status.code) incoming = '';
      } else {
        if (!(value.original instanceof Uint8Array)) throw new WireError(wire('wireRecords.boards.pngCheckSize'), '보드에 넣을 PNG 그림을 확인하세요. 40 MiB 이하만 넣을 수 있습니다.');
        data = view(value.original);
        size = boardMedia().bmPng(data.subarray(0, 33), data.byteLength, IMAGE_LIMITS);
      }
      checked(size.status);
      const thumb = value.thumb ?? null;
      if (thumb !== null) checkThumb(thumb);
      if (!IMAGE_SOURCES.includes(value.source as BoardCardSource)) throw new WireError(wire('wireRecords.boards.sourceCheck'), '캡처 출처를 확인하세요.');
      this.checkCapacity(id);
      const w = value.w === undefined ? Math.min(size.width, 320) : value.w;
      const h = value.h === undefined ? Math.max(1, Math.round(w * size.height / size.width)) : value.h;
      const place = geometryOf({ x: value.x ?? 0, y: value.y ?? 0, w, h });
      const cardId = randomUUID();
      const version = 1;
      const dir = join(this.root, cardId);
      const written = await boardMedia().bmWriteImage({
        root: this.root, dir, incoming, original: clipFileName(version, 'original'), thumb: clipFileName(version, 'thumb'),
        temp: incoming ? '' : temporary(), preview: thumb ? temporary() : '',
      }, data, thumb ? view(thumb) : EMPTY);
      // The worker cleans up failed file jobs. Only host failures need a rollback here.
      if (written.code) incoming = '';
      checked(written);
      rollback = dir;
      // Choose a position after file I/O just before saving so concurrent inserts cannot choose the same spot.
      const spot = value.x == null || value.y == null ? freeBoardSpot(this.store.boardRead(id)?.cards ?? [], w, h, FREE_SPOT_LIMIT) : null;
      const card: BoardCard = { id: cardId, boardId: id, kind: 'image', ...place, ...(spot ? { x: value.x ?? spot.x, y: value.y ?? spot.y } : {}), z: 0, text: '', version, pxW: size.width, pxH: size.height,
        bytes: size.bytes, hasThumb: thumb !== null, source: value.source as BoardCardSource, rev: 1, createdAt: 0, updatedAt: 0 };
      const inserted = this.store.boardInsertCard(card, Date.now());
      if (!inserted) throw new WireError(wire('wireRecords.boards.boardNotFound'), '보드를 찾을 수 없습니다.');
      return inserted.card;
    } catch (error) {
      if (rollback || incoming) await boardMedia().bmCleanup(rollback ? [rollback] : [], incoming);
      throw error;
    }
  }

  async addClip(boardId: unknown, file: unknown): Promise<BoardCard> {
    if (typeof file !== 'string' || !boardMedia().bmIncomingName(file, true)) throw new WireError(wire('wireRecords.boards.clipCheck'), '보드에 넣을 영상 파일을 확인하세요.');
    let incoming = join(this.root, INCOMING, file);
    let rollback = '';
    try {
      const id = boardIdOf(boardId);
      const folders = await boardMedia().bmClipFolders(this.root, incoming);
      if (folders.code) incoming = '';
      checked(folders);
      this.checkCapacity(id);
      const cardId = randomUUID();
      const version = 1;
      const dir = join(this.root, cardId);
      const clip = await boardMedia().bmUnpackClip(this.root, incoming, dir, mediaNames(version), CLIP_LIMITS);
      if (clip.status.code) incoming = '';
      checked(clip.status);
      rollback = dir;
      const w = Math.min(clip.width, 320);
      const h = Math.max(1, Math.round(w * clip.height / clip.width));
      const spot = freeBoardSpot(this.store.boardRead(id)?.cards ?? [], w, h, FREE_SPOT_LIMIT);
      const place = geometryOf({ x: spot.x, y: spot.y, w, h });
      const card: BoardCard = { id: cardId, boardId: id, kind: 'video', ...place, z: 0, text: '', version, pxW: clip.width, pxH: clip.height,
        bytes: clip.videoBytes, hasThumb: true, source: clip.source, rev: 1, createdAt: 0, updatedAt: 0, clip: clip.info };
      const inserted = this.store.boardInsertCard(card, Date.now());
      if (!inserted) throw new WireError(wire('wireRecords.boards.boardNotFound'), '보드를 찾을 수 없습니다.');
      rollback = '';
      return inserted.card;
    } finally {
      if (incoming) await boardMedia().bmCleanup(rollback ? [rollback] : [], incoming);
    }
  }

  /**
   * Store a UI-generated thumbnail only for an existing image card with a matching version and no thumbnail.
   * Otherwise return the current card unchanged. Leave rev unchanged.
   */
  async setThumb(cardId: unknown, version: unknown, thumb: unknown): Promise<BoardCard> {
    const id = boardIdOf(cardId, '카드');
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) throw new WireError(wire('wireRecords.boards.checkCard'), '카드를 확인하세요.');
    checkThumb(thumb);
    const [card] = this.store.boardCardsByIds([id]);
    if (!card) throw new WireError(wire('wireRecords.boards.cardNotFound'), '카드를 찾을 수 없습니다. 다른 곳에서 지웠을 수 있습니다.');
    if (card.kind !== 'image' || card.version !== version || card.hasThumb) return card;
    const result = await boardMedia().bmSetThumb(this.root, join(this.root, id), temporary(), clipFileName(version, 'thumb'), view(thumb));
    if (result.code === -7) return card;
    checked(result);
    const saved = this.store.boardSetThumb(id, version, Date.now());
    if (!saved) throw new WireError(wire('wireRecords.boards.cardNotFound'), '카드를 찾을 수 없습니다. 다른 곳에서 지웠을 수 있습니다.');
    return saved.card;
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
    const plan = await boardMedia().bmAttach(this.root, order.map(id => mediaCard(found.get(id))), SUFFIXES, ATTACH_LIMITS, room);
    checked(plan.status);
    const items = plan.items.map(({ cardId, path, index }) => {
      if (index < 0) return { cardId, path };
      const { ms, kind } = found.get(cardId)!.clip!.frames[index];
      return { cardId, path, frame: { ms, kind } };
    });
    const skipped = plan.skipped.map(({ index, reason }) => ({ cardId: order[index], reason }));
    return { items, skipped, clips: plan.clips };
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
    try {
      const api = boardMedia();
      this.incomingStop = new api.PruvCancel();
      await api.bmSweepIncoming(this.incomingStop, join(this.root, INCOMING), INCOMING_STALE_MS).catch(() => undefined);
      this.incomingStop = undefined;
      for (;;) {
        const before = Date.now() - GRACE_MS;
        const due = this.store.boardDueCards(before);
        if (!due.length) break;
        for (const id of due) {
          if (this.closed) return;
          checked(await api.bmPurge(join(this.root, id)));
          this.store.boardPurgeCard(id, before);
        }
      }
      const next = this.store.boardEarliestDeleted();
      if (next !== null && !this.closed) this.schedule(Math.max(1000, next + GRACE_MS - Date.now()) + 1000);
    } catch { /* Retry at next startup or board deletion. */ }
    finally { this.sweeping = false; }
  }

  /** Cancel scheduled cleanup on shutdown. */
  dispose(): void {
    this.closed = true;
    this.incomingStop?.cancel();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
