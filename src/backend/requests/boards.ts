// Capture boards use native requests for records and boards.ts for media. App-wide boards skip changed().
// As with notes, only the main process knows the sending connection. It builds BoardChange from results and forwards it to other windows and web clients.
// Handlers receive only required dependencies.
import { randomUUID } from 'node:crypto';
import { access, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AttachmentScene, Snapshot, BoardAttachResult, BoardCard } from '../../shared/contracts';
import { CLIP_FRAMES_MAX, type ClipFrameShot } from '../../shared/clip-frames';
import type { UiLanguage } from '../../shared/i18n/core';
import { ATTACHMENTS_PER_REQUEST } from '../../shared/session-run';
import { aiCallScope } from '../app-actions';
import { UUID, type BoardService } from '../boards';
import { clipFramesExchange, type ClipFramesExchange } from '../clip-frames-exchange';
import { fillLists } from './ai-result';
import { wire, WireError } from '../../shared/i18n/wire';
import type { DomainHandlers, DomainRequest } from './types';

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

export interface BoardRequestDeps {
  boards: Pick<BoardService, 'request' | 'duplicate' | 'delete' | 'addImage' | 'addClip' | 'setThumb' | 'attachPlan' | 'clipSource' | 'clipFramesRoot'>;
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

  return {
    read(request: DomainRequest): unknown {
      return deps.boards.request(request);
    },

    write(request: DomainRequest): unknown {
      requireBoardWrite();
      return deps.boards.request(request);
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

    async duplicateBoard(boardId: unknown, language?: UiLanguage): Promise<void> { requireBoardWrite(); await deps.boards.duplicate(boardId, language); },

    deleteBoard(boardId: unknown): void { requireBoardWrite(); deps.boards.delete(boardId); },

    async addBoardImage(boardId: unknown, input: unknown): Promise<BoardCard> { requireBoardWrite(); return deps.boards.addImage(boardId, input); },

    async addBoardClip(boardId: unknown, file: unknown): Promise<BoardCard> { requireBoardWrite(); return deps.boards.addClip(boardId, file); },

    async setBoardThumb(cardId: unknown, version: unknown, thumb: unknown): Promise<BoardCard> { requireBoardWrite(); return deps.boards.setThumb(cardId, version, thumb); },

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
    'boards-list': boards.read,
    'board-read': boards.read,
    'board-create': boards.write,
    'board-rename': request => { boards.write(request); },
    'board-duplicate': request => boards.duplicateBoard(request.boardId, languageOf(request.language)),
    'board-delete': request => { boards.deleteBoard(request.boardId); return null; },
    'board-add-text': boards.write,
    'board-add-image': request => boards.addBoardImage(request.boardId, request.input),
    'board-add-clip': request => boards.addBoardClip(request.boardId, request.file),
    'board-set-thumb': request => boards.setBoardThumb(request.cardId, request.version, request.thumb),
    'board-move': boards.write,
    'board-save-text': boards.write,
    'board-delete-cards': boards.write,
    'board-restore-cards': boards.write,
    'board-transfer': boards.write,
    'board-attach': async request => {
      const result = request.forAi === true ? await aiCallScope.run(true, () => boards.boardAttach(request.sessionId, request.cardIds)) : await boards.boardAttach(request.sessionId, request.cardIds);
      return request.forAi === true ? attachResultForAi(request.sessionId, result) : result;
    },
    'board-clip-frames': request => boards.boardClipFrames(request.cardId, request.fromMs, request.toMs, request.count),
  };
}
