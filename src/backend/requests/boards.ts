// Capture boards use boards.ts for validation and files. App-wide boards skip changed().
// As with notes, only the main process knows the sending connection. It builds BoardChange from results and forwards it to other windows and web clients.
// Handlers receive only required dependencies.
import { randomUUID } from 'node:crypto';
import { access, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AttachmentScene, Snapshot, Board, BoardAttachResult, BoardCard, BoardMoveResult, BoardSummary } from '../../shared/contracts';
import { CLIP_FRAMES_MAX, type ClipFrameShot } from '../../shared/clip-frames';
import type { UiLanguage } from '../../shared/i18n/core';
import { ATTACHMENTS_PER_REQUEST } from '../../shared/session-run';
import { aiCallScope } from '../app-actions';
import { UUID, type BoardService } from '../boards';
import { clipFramesExchange, type ClipFramesExchange } from '../clip-frames-exchange';
import { AI_RESULT_BYTES, alignOffset, bytesOf, clipChars, fillLists, fitSlice, largestFit, offsetOf, pageOf, type AiPage } from './ai-result';
import { wire, WireError } from '../../shared/i18n/wire';
import type { DomainHandlers } from './types';

/** AI card preview length in characters. Continue with board-read {boardId, cardId, offset}. */
const AI_CARD_TEXT_CHARS = 300;
/** Cards per AI board-read storage query. Reread overflow on the next page. */
const AI_CARD_PROBE = 12;

/** Clip frame count defaults to 4 and is clamped to 1–8. */
const CLIP_FRAMES_DEFAULT = 4;
/** Retention period for extracted frame directories. Purge older ones on each call. */
const CLIP_FRAMES_KEEP_MS = 24 * 60 * 60 * 1000;

/** Remove directories older than 24 hours under clip-frames without following links. Retry failures next time. */
async function sweepClipFrames(root: string, now: number): Promise<void> {
  const names = await readdir(root).catch(() => [] as string[]);
  for (const name of names) {
    const info = await lstat(join(root, name)).catch(() => null);
    if (info && info.isDirectory() && now - info.mtimeMs > CLIP_FRAMES_KEEP_MS) await rm(join(root, name), { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Only optional language value 'en' selects English. Otherwise default to Korean. */
function languageOf(value: unknown): UiLanguage { return value === 'en' ? 'en' : 'ko'; }

type CardForAi =BoardCard | (BoardCard & { textTotal: number });

/** Limit long cards to 300 characters and include the full length in textTotal. */
function cardForAi(card: BoardCard): CardForAi {
  return card.text.length > AI_CARD_TEXT_CHARS ? { ...card, text: clipChars(card.text, AI_CARD_TEXT_CHARS), textTotal: card.text.length } : card;
}

/** Return the original when it fits and a shortened page only on overflow. */
function leanIfOver<T>(result: T, lean: () => T): T {
  return bytesOf(result) <= AI_RESULT_BYTES ? result : lean();
}

export interface BoardRequestDeps {
  boards: Pick<BoardService, 'list' | 'listExisting' | 'read' | 'readPage' | 'readCardText' | 'readCard' | 'create' | 'rename' | 'duplicate' | 'delete' | 'addText' | 'addImage' | 'addClip' | 'setThumb' | 'move' | 'saveText' | 'deleteCards' | 'restoreCards' | 'transferCards' | 'attachPlan' | 'imageFile' | 'cardFolder' | 'frameName' | 'clipSource' | 'clipFramesRoot'>;
  /** Clip extraction round trip, defaulting to the runtime's clipFramesExchange. */
  clipFrames?: Pick<ClipFramesExchange, 'bound' | 'call'>;
  closing(): boolean;
  session(sessionId: string): { readonly pendingAttachments?: readonly { readonly id: string }[] } | undefined;
  /** Import pending attachments. attachmentIds lists committed IDs in paths order. */
  importFiles(sessionId: unknown, paths: unknown, uploadId?: unknown, names?: readonly string[], scenes?: readonly (AttachmentScene | undefined)[]): Promise<{ snapshot: Snapshot; attachmentIds: string[] }>;
}

export function createBoardRequests(deps: BoardRequestDeps) {
  function requireBoardWrite(): void {
    if (deps.closing()) throw new WireError(wire('wireRecords.boards.closing'), '앱 종료를 준비하고 있습니다. 보드를 바꾸지 못했습니다.');
  }

  /** AI video card frames. file names a file within the card directory. */
  const framesOf = (card: BoardCard & { clip: NonNullable<BoardCard['clip']> }) =>
    card.clip.frames.map((frame, index) => ({ ms: frame.ms, kind: frame.kind, file: deps.boards.frameName(card, index) }));

  /** Page frames from the frame index offset within budget. Include at least one if any remain. */
  function clipPageForAi(card: BoardCard & { clip: NonNullable<BoardCard['clip']> }, offset: number): Record<string, unknown> {
    const frames = framesOf(card);
    const head = { cardId: card.id, kind: card.kind, rev: card.rev, updatedAt: card.updatedAt, durationMs: card.clip.durationMs,
      folder: deps.boards.cardFolder(card), framesTotal: frames.length, offset };
    const rest = frames.slice(offset);
    const make = (size: number) => {
      const next = offset + size;
      return { ...head, frames: rest.slice(0, size), ...(next < frames.length ? { nextOffset: next } : {}) };
    };
    return make(rest.length ? largestFit(rest.length, size => bytesOf(make(size)) <= AI_RESULT_BYTES) : 0);
  }

  return {
    listBoards(language?: UiLanguage): BoardSummary[] { return deps.boards.list(language); },

    readBoard(boardId: unknown): Board | null { return deps.boards.read(boardId); },

    // AI app actions require forAi. The functions above preserve UI result shapes.

    /** Page boards without creating a missing board. Return empty items instead. */
    listBoardsForAi(offset: unknown): AiPage<BoardSummary> {
      return pageOf(deps.boards.listExisting(), offsetOf(offset), (item, chars) => ({ ...item, name: clipChars(item.name, chars) }));
    },

    /** Without cardId, return the board header and cards from the card index. With cardId, resume at a character or video frame index. */
    readBoardForAi(boardId: unknown, cardId: unknown, offset: unknown): Record<string, unknown> {
      const from = offsetOf(offset);
      if (cardId !== undefined && cardId !== null) {
        const card = deps.boards.readCardText(boardId, cardId);
        if (!card) throw new WireError(wire('wireRecords.boards.cardNotFound'), '카드를 찾을 수 없습니다. 다른 곳에서 지웠을 수 있습니다.');
        if (card.kind === 'video') {
          const video = deps.boards.readCard(card.id);
          if (video?.clip) return clipPageForAi({ ...video, clip: video.clip }, from);
        }
        // Use JS UTF-16 indices as for notes. Back up one unit inside a surrogate pair and report the actual offset.
        const total = card.text.length;
        const start = alignOffset(card.text, from);
        const head = { cardId: card.id, kind: card.kind, rev: card.rev, updatedAt: card.updatedAt, textTotal: total };
        const build = (text: string, end: number) => ({ ...head, offset: start, end, ...(end < total ? { nextOffset: end } : {}), text });
        const { body, end } = fitSlice(card.text, start, build);
        return build(body, end);
      }
      const page = deps.boards.readPage(boardId, from, AI_CARD_PROBE, AI_CARD_TEXT_CHARS);
      if (!page) throw new WireError(wire('wireRecords.boards.boardNotFound'), '보드를 찾을 수 없습니다.');
      const { board } = page;
      // Preview 300 UTF-16 units. Include exact textTotal only for complete storage reads (textComplete), otherwise just textTruncated.
      const cards = page.cards.map(card => {
        const clipped = card.kind === 'text' && (!card.textComplete || card.text.length > AI_CARD_TEXT_CHARS);
        return { id: card.id, kind: card.kind, x: card.x, y: card.y, w: card.w, h: card.h, z: card.z, rev: card.rev, source: card.source,
          updatedAt: card.updatedAt, ...(card.kind === 'image' ? { file: deps.boards.imageFile(card) } : {}),
          ...(card.kind === 'video' && card.clip ? { durationMs: card.clip.durationMs, folder: deps.boards.cardFolder(card), framesTotal: card.clip.frames.length, frames: framesOf({ ...card, clip: card.clip }) } : {}), ...(card.kind === 'text' ? { text: clipChars(card.text, AI_CARD_TEXT_CHARS), ...(card.textComplete ? { textTotal: card.text.length } : {}), ...(clipped ? { textTruncated: true } : {}) } : {}) };
      });
      const make = (items: Array<(typeof cards)[number] & { framesTruncated?: boolean }>) => {
        const next = from + items.length;
        return { id: board.id, name: board.name, revision: board.revision, cardCount: board.cardCount, offset: from, cards: items, ...(next < board.cardCount ? { nextOffset: next } : {}) };
      };
      if (!cards.length) return make([]);
      const count = largestFit(cards.length, size => bytesOf(make(cards.slice(0, size))) <= AI_RESULT_BYTES);
      const first = cards[0];
      if (count === 1 && bytesOf(make([first])) > AI_RESULT_BYTES && first.text !== undefined) {
        const chars = largestFit(first.text.length, size => bytesOf(make([{ ...first, text: clipChars(first.text ?? '', size) }])) <= AI_RESULT_BYTES, 0);
        return make([{ ...first, text: clipChars(first.text, chars) }]);
      }
      // Long paths and many frames can exceed budget. Include fitting frames and framesTotal. Resume by cardId when framesTruncated.
      if (count === 1 && first.frames && bytesOf(make([first])) > AI_RESULT_BYTES) {
        const frames = first.frames;
        const lean = (size: number) => ({ ...first, frames: frames.slice(0, size), framesTruncated: true });
        return make([lean(largestFit(frames.length, size => bytesOf(make([lean(size)])) <= AI_RESULT_BYTES, 0))]);
      }
      return make(cards.slice(0, count));
    },

    /**
     * Extract full-size frames at midpoints of count equal intervals (default 4, range 1–8) within fromMs–toMs clamped to video duration.
     * Save under <app data>/clip-frames/<uuid>/frame-<ms>.jpg outside board backups. Purge directories over 24 hours old per call. Require a local desktop.
     */
    async boardClipFrames(cardId: unknown, fromMs: unknown, toMs: unknown, count: unknown): Promise<{ cardId: string; frames: ClipFrameShot[] }> {
      const exchange = deps.clipFrames ?? clipFramesExchange;
      const source = deps.boards.clipSource(cardId);
      if (source === 'missing') throw new WireError(wire('wireRecords.boards.cardNotFound'), '카드를 찾을 수 없습니다. 다른 곳에서 지웠을 수 있습니다.');
      if (source === 'not-video') throw new WireError(wire('wireRecords.boards.clipFramesNotVideo'), '영상 카드가 아닙니다. 영상 카드의 번호를 확인하십시오.');
      const rangeError = () => new WireError(wire('wireRecords.boards.clipFramesRange'), '구간을 확인하십시오. 시작 시각은 끝 시각보다 앞이어야 하고 영상 길이 안에 있어야 합니다.');
      if (typeof fromMs !== 'number' || typeof toMs !== 'number' || !Number.isFinite(fromMs) || !Number.isFinite(toMs)) throw rangeError();
      const from = Math.min(Math.max(fromMs, 0), source.durationMs);
      const to = Math.min(Math.max(toMs, 0), source.durationMs);
      if (!(from < to)) throw rangeError();
      if (!exchange.bound()) throw new WireError(wire('wireRecords.boards.clipFramesDesktopOnly'), '이 컴퓨터 Lair 앱에서만 뽑을 수 있습니다.');
      if (deps.closing()) throw new WireError(wire('wireRecords.boards.clipFramesClosing'), '앱 종료를 준비하고 있습니다. 영상에서 사진을 뽑지 못했습니다.');
      const wanted = typeof count === 'number' && Number.isFinite(count) ? Math.floor(count) : CLIP_FRAMES_DEFAULT;
      const frames = Math.min(CLIP_FRAMES_MAX, Math.max(1, wanted));
      const step = (to - from) / frames;
      const times = [...new Set(Array.from({ length: frames }, (_, index) => Math.round(from + step * (index + 0.5))))];
      const root = deps.boards.clipFramesRoot();
      await sweepClipFrames(root, Date.now());
      const outDir = join(root, randomUUID());
      await mkdir(outDir, { recursive: true, mode: 0o700 });
      try { return { cardId: source.cardId, frames: await exchange.call(source.url, times, outDir) }; }
      catch (error) {
        await rm(outDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    },

    createBoard(name: unknown, language?: UiLanguage): BoardSummary { requireBoardWrite(); return deps.boards.create(name, language); },

    renameBoard(boardId: unknown, name: unknown): void { requireBoardWrite(); deps.boards.rename(boardId, name); },

    async duplicateBoard(boardId: unknown, language?: UiLanguage): Promise<void> { requireBoardWrite(); await deps.boards.duplicate(boardId, language); },

    deleteBoard(boardId: unknown): void { requireBoardWrite(); deps.boards.delete(boardId); },

    addBoardText(boardId: unknown, input: unknown): BoardCard { requireBoardWrite(); return deps.boards.addText(boardId, input); },

    async addBoardImage(boardId: unknown, input: unknown): Promise<BoardCard> { requireBoardWrite(); return deps.boards.addImage(boardId, input); },

    async addBoardClip(boardId: unknown, file: unknown): Promise<BoardCard> { requireBoardWrite(); return deps.boards.addClip(boardId, file); },

    async setBoardThumb(cardId: unknown, version: unknown, thumb: unknown): Promise<BoardCard> { requireBoardWrite(); return deps.boards.setThumb(cardId, version, thumb); },

    moveBoardCards(boardId: unknown, cards: unknown): BoardMoveResult { requireBoardWrite(); return deps.boards.move(boardId, cards); },

    saveBoardText(cardId: unknown, text: unknown): BoardCard { requireBoardWrite(); return deps.boards.saveText(cardId, text); },

    deleteBoardCards(boardId: unknown, cardIds: unknown): { revision: number } { requireBoardWrite(); return deps.boards.deleteCards(boardId, cardIds); },

    restoreBoardCards(boardId: unknown, cardIds: unknown): BoardCard[] { requireBoardWrite(); return deps.boards.restoreCards(boardId, cardIds); },

    transferBoardCards(fromBoardId: unknown, toBoardId: unknown, cardIds: unknown): { revision: number } {
      requireBoardWrite();
      return deps.boards.transferCards(fromBoardId, toBoardId, cardIds);
    },

    /**
     * Copy original images via importFiles without re-encoding. Apply standard attachment size and hash rules.
     * Preserve cardIds order. Per-card calls let importFiles recheck the 16 pending attachment limit.
     */
    async boardAttach(sessionId: unknown, cardIds: unknown): Promise<BoardAttachResult> {
      requireBoardWrite();
      if (typeof sessionId !== 'string' || !UUID.test(sessionId)) throw new WireError(wire('wireRecords.boards.attachSessionInvalid'), '카드를 넣을 대화를 확인하세요.');
      const session = deps.session(sessionId);
      if (!session) throw new WireError(wire('wireRequests.service.attachSessionMissing'), '첨부할 대화를 찾을 수 없습니다.');
      const room = Math.max(0, ATTACHMENTS_PER_REQUEST - (session.pendingAttachments?.length ?? 0));
      const plan = await deps.boards.attachPlan(cardIds, room);
      const known = new Set((deps.session(sessionId)?.pendingAttachments ?? []).map(item => item.id));
      // Map item IDs to newly created attachment IDs, omitting failed imports.
      const imported = new Map<number, string>();
      const skipped = [...plan.skipped];
      let snapshot: Snapshot | null = null;
      // Original names all follow <version>-original.png. Distinguish chips by position after existing pending attachments.
      // Name video frames board-<position>-<seconds>s.jpg, e.g. board-3-12.4s.jpg.
      const nameOf = (index: number) => {
        const frame = plan.items[index].frame;
        return frame ? `board-${known.size + index + 1}-${(frame.ms / 1000).toFixed(1)}s.jpg` : `board-${known.size + index + 1}.png`;
      };
      // Allocate a fresh group ID per video card per import and reuse it on individual retries. Image cards have no frame fields.
      const clipIds = new Map(plan.clips.map(clip => [clip.cardId, randomUUID()]));
      // Look up each video once and include card ID and absolute source path in frame metadata for further AI board-clip-frames calls.
      const videos = new Map(plan.clips.map(clip => { const source = deps.boards.clipSource(clip.cardId); return [clip.cardId, typeof source === 'object' ? source.file : undefined] as const; }));
      const sceneOf = (index: number): AttachmentScene | undefined => {
        const item = plan.items[index];
        const clip = plan.clips.find(entry => entry.cardId === item.cardId);
        const clipId = clipIds.get(item.cardId);
        const video = videos.get(item.cardId);
        return item.frame && clip && clipId ? { clipId, ms: item.frame.ms, kind: item.frame.kind, durationMs: clip.durationMs, cardId: item.cardId, ...(video ? { video } : {}) } : undefined;
      };
      // Include only successful imports in attached and clips, excluding files lost during individual retries.
      // Batch imports for one conversation save and snapshot. Retry per card only to identify files that disappeared.
      let batch = plan.items.length > 0;
      if (batch) {
        try {
          const result = await deps.importFiles(sessionId, plan.items.map(item => item.path), undefined, plan.items.map((_, index) => nameOf(index)), plan.items.map((_, index) => sceneOf(index)));
          snapshot = result.snapshot;
          result.attachmentIds.forEach((id, index) => imported.set(index, id));
        }
        catch (error) {
          const present = await Promise.all(plan.items.map(item => access(item.path).then(() => true, () => false)));
          if (present.every(Boolean)) throw error;
          batch = false;
        }
      }
      for (const [index, item] of (batch ? [] : plan.items).entries()) {
        try {
          const result = await deps.importFiles(sessionId, [item.path], undefined, [nameOf(index)], [sceneOf(index)]);
          snapshot = result.snapshot;
          imported.set(index, result.attachmentIds[0]);
        }
        catch (error) {
          // Skip only files lost after validation. Propagate locks, storage errors and other failures.
          if (await access(item.path).then(() => true, () => false)) throw error;
          skipped.push({ cardId: item.cardId, reason: 'missing' });
        }
      }
      const attached = plan.items.flatMap((item, index) => { const attachmentId = imported.get(index); return attachmentId ? [{ cardId: item.cardId, attachmentId }] : []; });
      const added = attached.map(item => item.attachmentId);
      const clips = plan.clips.map(clip => ({ cardId: clip.cardId, durationMs: clip.durationMs, total: clip.total,
        frames: plan.items.flatMap((item, index) => item.frame && item.cardId === clip.cardId && imported.has(index) ? [{ name: nameOf(index), ms: item.frame.ms, kind: item.frame.kind }] : []) }));
      return { snapshot, added, attached, skipped, ...(clips.length ? { clips } : {}) };
    },
  };
}

export type BoardRequests = ReturnType<typeof createBoardRequests>;

export type BoardKind = 'boards-list' | 'board-read' | 'board-create' | 'board-rename' | 'board-duplicate' | 'board-delete' | 'board-add-text'
  | 'board-add-image' | 'board-add-clip' | 'board-set-thumb' | 'board-move' | 'board-save-text' | 'board-delete-cards' | 'board-restore-cards' | 'board-transfer' | 'board-attach' | 'board-clip-frames';

/** Keep only decision and retry fields in card summaries. Omit text and file details. */
const placementOf = (card: BoardCard) => ({ id: card.id, rev: card.rev, x: card.x, y: card.y, w: card.w, h: card.h, z: card.z });

/**
 * AI move results include full appliedCount and conflictCount. Fill the 3,000-byte list budget with conflicts first.
 * truncated marks omitted results. The change already completed and needs no retry.
 */
function moveResultForAi(moved: BoardMoveResult): Record<string, unknown> {
  const conflicts = moved.conflicts.map(placementOf);
  const head = { revision: moved.revision, appliedCount: moved.applied.length, conflictCount: moved.conflicts.length };
  const { kept, cut } = fillLists({ ...head, applied: [], conflicts: [], truncated: true }, [conflicts, moved.applied]);
  return { ...head, applied: kept[1], conflicts: kept[0], ...(cut ? { truncated: true } : {}) };
}

/** AI restoration reports full restoredCount and as many card summaries as fit. */
function restoreResultForAi(cards: BoardCard[]): Record<string, unknown> {
  const rows = cards.map(card => ({ kind: card.kind, ...placementOf(card) }));
  const head = { restoredCount: cards.length };
  const { kept, cut } = fillLists({ ...head, cards: [], truncated: true }, [rows]);
  return { ...head, cards: kept[0], ...(cut ? { truncated: true } : {}) };
}

/**
 * AI attachment results omit Snapshot. Include conversation ID, full addedCount and skippedCount, and list prefixes within budget.
 * importFiles already issues the conversation update via changed.
 */
function attachResultForAi(sessionId: unknown, result: BoardAttachResult): Record<string, unknown> {
  const head = { sessionId, addedCount: result.added.length, skippedCount: result.skipped.length };
  // Fill attached first. The 16-item cap leaves room for the full mapping and added. Only skipped and clips can overflow.
  const { kept, cut } = fillLists({ ...head, attached: [], added: [], skipped: [], clips: [], truncated: true }, [result.attached, result.added, result.skipped, result.clips ?? []]);
  return { ...head, attached: kept[0], added: kept[1], skipped: kept[2], ...(result.clips ? { clips: kept[3] } : {}), ...(cut ? { truncated: true } : {}) };
}

/**
 * Preserve runtime.ts dispatch order and results. Rename and duplicate return undefined, deletion returns null after the call.
 * Page or summarize results only for AI requests with forAi set to true. Preserve UI results.
 */
export function boardHandlers(boards: BoardRequests): DomainHandlers<BoardKind> {
  return {
    'boards-list': request => request.forAi === true ? boards.listBoardsForAi(request.offset) : boards.listBoards(languageOf(request.language)),
    'board-read': request => request.forAi === true ? boards.readBoardForAi(request.boardId, request.cardId, request.offset) : boards.readBoard(request.boardId),
    'board-create': request => boards.createBoard(request.name, languageOf(request.language)),
    'board-rename': request => boards.renameBoard(request.boardId, request.name),
    'board-duplicate': request => boards.duplicateBoard(request.boardId, languageOf(request.language)),
    'board-delete': request => { boards.deleteBoard(request.boardId); return null; },
    'board-add-text': request => {
      const card = boards.addBoardText(request.boardId, request.input);
      return request.forAi === true ? leanIfOver(card as CardForAi, () => cardForAi(card)) : card;
    },
    'board-add-image': request => boards.addBoardImage(request.boardId, request.input),
    'board-add-clip': request => boards.addBoardClip(request.boardId, request.file),
    'board-set-thumb': request => boards.setBoardThumb(request.cardId, request.version, request.thumb),
    'board-move': request => {
      const moved = boards.moveBoardCards(request.boardId, request.cards);
      return request.forAi === true ? moveResultForAi(moved) : moved;
    },
    'board-save-text': request => {
      const card = boards.saveBoardText(request.cardId, request.text);
      return request.forAi === true ? leanIfOver(card as CardForAi, () => cardForAi(card)) : card;
    },
    'board-delete-cards': request => boards.deleteBoardCards(request.boardId, request.cardIds),
    'board-restore-cards': request => {
      const cards = boards.restoreBoardCards(request.boardId, request.cardIds);
      return request.forAi === true ? restoreResultForAi(cards) : cards;
    },
    'board-transfer': request => boards.transferBoardCards(request.fromBoardId, request.toBoardId, request.cardIds),
    'board-attach': async request => {
      const result = request.forAi === true ? await aiCallScope.run(true, () => boards.boardAttach(request.sessionId, request.cardIds)) : await boards.boardAttach(request.sessionId, request.cardIds);
      return request.forAi === true ? attachResultForAi(request.sessionId, result) : result;
    },
    'board-clip-frames': request => boards.boardClipFrames(request.cardId, request.fromMs, request.toMs, request.count),
  };
}
