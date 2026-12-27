// Group video frames into one or two contact sheets for the engine.
// Change only the outgoing list, preserving turn.attachments. Decode and encode JPEGs in a separate worker.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { BOARD_CLIP_SHEET_CELLS } from '../shared/board-video';
import type { Attachment } from '../shared/contracts';
import { stamp } from './clip-notice';
import { keptPath, recordPath } from './path-compare';

const CELLS_PER_SHEET = BOARD_CLIP_SHEET_CELLS;
const IDLE_MS = 30_000;
const JOB_TIMEOUT_MS = 60_000;
const SHEET_FOLDER = '.clip-sheets';

type SceneAttachment = Attachment & { scene: NonNullable<Attachment['scene']> };
interface SheetJob { resolve: (bytes: Uint8Array) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; /** Worker assigned to this job. */ owner: Worker }

let worker: Worker | null = null;
let idleTimer: NodeJS.Timeout | null = null;
let seq = 0;
const pending = new Map<number, SheetJob>();

function clearIdle(): void {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
}

/** Release the exited worker and reject only its jobs, preserving jobs assigned to its replacement. */
function dropWorker(gone: Worker, reason: string): void {
  if (worker === gone) worker = null;
  for (const [id, job] of [...pending]) {
    if (job.owner !== gone) continue;
    pending.delete(id);
    clearTimeout(job.timer);
    job.reject(new Error(reason));
  }
}

function armIdle(): void {
  clearIdle();
  if (pending.size || !worker) return;
  const idle = worker;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (pending.size || worker !== idle) return;
    worker = null;
    void idle.terminate().catch(() => undefined);
  }, IDLE_MS);
  idleTimer.unref();
}

function ensureWorker(): Worker {
  if (worker) return worker;
  const created = new Worker(join(__dirname, '..', 'documents', 'clip-sheet-worker.cjs'), { resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 64 } });
  worker = created;
  created.on('message', (message: { id: number; ok: boolean; bytes?: Uint8Array; error?: string }) => {
    const job = pending.get(message.id);
    if (!job) return;
    pending.delete(message.id);
    clearTimeout(job.timer);
    if (message.ok && message.bytes) job.resolve(message.bytes);
    else job.reject(new Error(message.error ?? /* i18n-keep: log only, fall back to individual frames on failure */ '장면 버전 작업자 오류'));
    armIdle();
  });
  created.on('error', error => dropWorker(created, /* i18n-keep: log only, fall back to individual frames on failure */ `장면 버전 작업자 오류 · ${error.message}`));
  created.on('exit', code => dropWorker(created, /* i18n-keep: log only, fall back to individual frames on failure */ `장면 버전 작업자가 끝났어(종료 코드 ${code})`));
  return created;
}

function renderInWorker(cells: Array<{ path: string; number: number; label: string }>): Promise<Uint8Array> {
  clearIdle();
  return new Promise<Uint8Array>((resolve, reject) => {
    const id = ++seq;
    let target: Worker;
    try { target = ensureWorker(); } catch (error) { reject(error as Error); return; }
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(/* i18n-keep: log only, fall back to individual frames on failure */ '장면 버전 만들기가 시간 안에 끝나지 않았어.'));
      armIdle();
    }, JOB_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer, owner: target });
    target.postMessage({ id, cells });
  });
}

async function exists(path: string): Promise<number> {
  try { const info = await stat(path); return info.isFile() && info.size > 0 ? info.size : 0; } catch { return 0; }
}

/** Convert one video's chronological frames to sheet attachments, reusing existing sheets. */
async function sheetsOf(frames: SceneAttachment[]): Promise<Attachment[]> {
  const key = createHash('sha1').update(frames.map(frame => frame.path).join('\n')).digest('hex').slice(0, 16);
  const folder = join(dirname(dirname(frames[0]!.path)), SHEET_FOLDER);
  const first = frames.find(frame => frame.scene.cardId) ?? frames[0]!;
  const sheets: Attachment[] = [];
  for (let from = 0; from < frames.length; from += CELLS_PER_SHEET) {
    const part = frames.slice(from, from + CELLS_PER_SHEET);
    const n = from / CELLS_PER_SHEET + 1;
    const path = join(folder, `${key}-${n}.jpg`);
    let size = await exists(path);
    if (!size) {
      const bytes = await renderInWorker(part.map((frame, index) => ({ path: frame.path, number: from + index + 1, label: stamp(frame.scene.ms) })));
      await mkdir(folder, { recursive: true });
      const temp = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, bytes);
        await rename(temp, path);
      } catch (error) {
        await rm(temp, { force: true }).catch(() => undefined);
        throw error;
      }
      size = bytes.byteLength;
    }
    sheets.push({
      id: `clip-sheet-${key}-${n}`,
      name: `clip-sheet-${n}.jpg`,
      path,
      mode: 'copy',
      size,
      createdAt: new Date().toISOString(),
      ...(part.some(frame => frame.origin === 'ai') ? { origin: 'ai' as const } : {}),
      sheet: {
        clipId: frames[0]!.scene.clipId,
        durationMs: frames[0]!.scene.durationMs,
        ...(first.scene.video ? { video: first.scene.video } : {}),
        ...(first.scene.cardId ? { cardId: first.scene.cardId } : {}),
        cells: part.map((frame, index) => ({ number: from + index + 1, ms: frame.scene.ms, kind: frame.scene.kind, name: frame.name, path: frame.path })),
      },
    });
  }
  return sheets;
}

/**
 * Replace outgoing scene attachments grouped by clipId with contact sheets at each group's first position.
 * Preserve other attachments and their order. Log failures once and send individual frames for that video without blocking delivery.
 * Every engine call takes its list from here, so attachment copies and their source videos also get the path that is on disk.
 * Return the original input when there is nothing to change.
 */
export async function sheetAttachments(input: Attachment[] | undefined, home: string | undefined): Promise<Attachment[] | undefined> {
  const located = input?.map(file => {
    const path = recordPath(file, home), video = file.scene?.video && keptPath(file.scene.video, home, 'boards', 3);
    return path === file.path && video === file.scene?.video ? file : { ...file, path, ...(video ? { scene: { ...file.scene!, video } } : {}) };
  });
  const attachments = located?.some((file, index) => file !== input![index]) ? located : input;
  if (!attachments?.some(file => file.scene)) return attachments;
  const groups = new Map<string, SceneAttachment[]>();
  for (const file of attachments) {
    if (!file.scene) continue;
    const group = groups.get(file.scene.clipId);
    if (group) group.push(file as SceneAttachment); else groups.set(file.scene.clipId, [file as SceneAttachment]);
  }
  const replaced = new Map<string, Attachment[]>();
  for (const [clipId, group] of groups) {
    try {
      replaced.set(clipId, await sheetsOf([...group].sort((a, b) => a.scene.ms - b.scene.ms)));
    } catch (error) {
      console.warn(/* i18n-keep: log only, fall back to individual frames on failure */ `영상 장면 버전을 만들지 못해 장면 낱장으로 보내 · ${clipId} · ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const result: Attachment[] = [];
  const placed = new Set<string>();
  for (const file of attachments) {
    const clipId = file.scene?.clipId;
    const sheets = clipId === undefined ? undefined : replaced.get(clipId);
    if (!sheets) { result.push(file); continue; }
    if (placed.has(clipId!)) continue;
    placed.add(clipId!);
    result.push(...sheets);
  }
  armIdle();
  return result;
}
