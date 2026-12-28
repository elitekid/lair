// Validate browser_upload files and prepare temporary copies.
// Accept only regular workspace files or matching chat attachments. Copy only bytes read from open files and pass only copy paths to the desktop.
// A single attachment lookup function supplies chat records without requiring the service.
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { join } from 'node:path';
import type { Attachment } from '../shared/contracts';
import { engineText, type EngineLanguage } from '../shared/engine-text';
import { SERVICE_ENGINE_TEXT } from '../shared/engine-text-service';
import { agentTools, type UploadCandidate, type UploadProgress } from './agent-tools-native';
import { platformCode } from './checkpoint-native';
import { samePath } from './path-compare';

export const BROWSER_UPLOAD_FOLDER = 'browser-upload';
/** Total upload size limit. */
export const BROWSER_UPLOAD_LIMIT = 10 * 1024 * 1024;

/** Each approval target signature uses the size and lowercase hexadecimal SHA-256 computed from copied bytes. */
export interface UploadMeta { size: number; sha256: string }
export type UploadPrepared = { files: string[]; meta: UploadMeta[] } | { error: string };
/**
 * Find matching attachment paths in this chat. real holds the path resolved by FileAccess.resolve or null on failure.
 * The caller in src/backend/browser-attachments.ts sets search scope and resolution rules.
 */
export type UploadAttachmentFinder = (paths: string[]) => Promise<Array<{ record: Attachment; real: string | null }>>;
/** Optional attachment lookup and rejection language. Default to workspace files only and Korean messages. */
export interface UploadOptions { attachments?: UploadAttachmentFinder; language?: EngineLanguage }

// Errors 13 and 14 stay in lookup order. Native stops at the first real path match
// or rejection, so a later invalid record cannot override an earlier match.
async function uploadCandidates(find: UploadAttachmentFinder | undefined, file: string, real: string): Promise<UploadCandidate[]> {
  if (!find) return [];
  const found = await find([file, real]).catch(() => []);
  const candidates: UploadCandidate[] = [];
  for (const { record, real: resolved } of found) {
    let code = 0;
    if (record.mode === 'copy' && !record.sha256) code = 13;
    if (record.mode === 'reference' && !samePath(record.path, real)) code = 14;
    candidates.push({ code, mode: record.mode, size: record.size, hash: record.sha256 ?? '', resolved: resolved ?? '' });
    if (code) break;
  }
  return candidates;
}

function uploadError(code: number, given: string, language: EngineLanguage): string {
  switch (code) {
    case 2: return '요청이 끝나 파일을 올리지 않았어.';
    case 3: return '작업 폴더를 확인하지 못해 파일을 올리지 않았어.';
    case 4: return `${given}: 파일을 찾을 수 없어.`;
    case 5: return `${given}: 이 대화 작업 폴더 밖의 파일은 올릴 수 없어.`;
    case 6: return `${given}: 링크는 올릴 수 없어. 실제 파일을 줘.`;
    case 7: return `${given}: 경로 중간에 링크가 있어 올릴 수 없어. 실제 파일을 줘.`;
    case 8: return `${given}: 파일을 열 수 없어.`;
    case 9: return `${given}: 일반 파일이 아니라서 올릴 수 없어.`;
    case 10: return `${given}: 다른 이름으로도 연결된 파일(하드링크)은 올릴 수 없어.`;
    case 11: return '올릴 파일이 합계 10MB 를 넘어.';
    case 12: return `${given}: 파일을 복사하지 못했어.`;
    case 13: return engineText(SERVICE_ENGINE_TEXT.uploadAttachmentNoHash, language)(given);
    case 14: return engineText(SERVICE_ENGINE_TEXT.uploadAttachmentPath, language)(given);
    case 15: return engineText(SERVICE_ENGINE_TEXT.uploadAttachmentUnresolved, language)(given);
    case 16: return engineText(SERVICE_ENGINE_TEXT.uploadAttachmentChanged, language)(given);
    default: return '파일을 복사하지 못했어.';
  }
}

async function removeUploadFolder(dest: string): Promise<void> {
  await agentTools().browserRemove(dest, false, true).catch(() => undefined);
}

/**
 * Validate uploads and create copies in destDir. Remove the created directory on failure or signal cancellation.
 * The caller manages successful copies and deletes them for ended requests. After dispatch, src/desktop/browser/upload-copies.ts cleans up with the receiving tab.
 */
export async function prepareUploads(workFolder: string, paths: string[], destDir: string, signal?: AbortSignal, options: UploadOptions = {}): Promise<UploadPrepared> {
  const api = agentTools();
  const stop = new api.PruvCancel();
  const onAbort = () => stop.cancel();
  if (signal?.aborted) stop.cancel(); else signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const ask = {
      work: workFolder, paths, dest: destDir, platform: platformCode(process.platform),
      linux: process.platform === 'linux', nofollow: !!fsConstants.O_NOFOLLOW, limit: BROWSER_UPLOAD_LIMIT,
    };
    let progress: UploadProgress = {
      code: 0, index: 0, work: '', file: '', real: '', files: [], meta: [], total: 0, taken: [],
    };
    let candidates: UploadCandidate[] = [];
    for (;;) {
      progress = await api.uploadCopy(stop, ask, progress, candidates);
      if (progress.code !== 1) break;
      candidates = await uploadCandidates(options.attachments, progress.file, progress.real);
    }
    if (progress.code) return { error: uploadError(progress.code, paths[progress.index], options.language ?? 'ko') };
    // Abort may arrive between the worker's final check and Promise delivery.
    if (signal?.aborted) {
      await removeUploadFolder(destDir);
      return { error: uploadError(2, '', 'ko') };
    }
    const files = progress.files.map((file, i) => {
      const { high } = progress.taken[i];
      if (!high) return file;
      const at = file.lastIndexOf('\ufffd');
      return file.slice(0, at) + String.fromCharCode(high) + file.slice(at + 1);
    });
    return { files, meta: progress.meta.map(({ size, hash }) => ({ size, sha256: hash })) };
  } catch {
    await removeUploadFolder(destDir);
    return { error: '파일을 복사하지 못했어.' };
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Remove copies after approval denial prevents desktop resubmission. files contains paths returned by prepareCallUploads. */
export async function discardUploads(files: string[]): Promise<void> {
  await agentTools().uploadDiscard(files).catch(() => undefined);
}

export type BrowserPrepareJob = { abort: AbortController; done: Promise<UploadPrepared> };

/**
 * Prepare one browser_upload using files under execution.projectPath (including worktrees or isolated copies) or matching chat attachment records.
 * Validate and replace them with temporary copies under app data. Send only copy paths to the desktop.
 * If the request ended or stopped during preparation, delete copies and return refused. The caller chooses the message.
 */
export async function prepareCallUploads(input: {
  dataDir: string;
  turnId: string;
  workFolder: string;
  files: string[];
  signal: AbortSignal;
  jobs: Map<string, Set<BrowserPrepareJob>>;
  /** After preparation, 'live' continues, 'gone' means the request ended and 'stopped' indicates a stop. */
  state(): 'live' | 'gone' | 'stopped';
} & UploadOptions): Promise<UploadPrepared | { refused: 'ended' | 'stopped' }> {
  const { turnId, signal, jobs: all } = input;
  const destDir = join(input.dataDir, BROWSER_UPLOAD_FOLDER, turnId, randomUUID());
  const abort = new AbortController();
  const onAbort = () => abort.abort();
  if (signal.aborted) abort.abort(); else signal.addEventListener('abort', onAbort, { once: true });
  const job = { abort, done: prepareUploads(input.workFolder, input.files, destDir, abort.signal, { attachments: input.attachments, language: input.language }) };
  const jobs = all.get(turnId) ?? new Set();
  jobs.add(job);
  all.set(turnId, jobs);
  let result: UploadPrepared;
  try { result = await job.done; }
  finally {
    signal.removeEventListener('abort', onAbort);
    jobs.delete(job);
    if (!jobs.size && all.get(turnId) === jobs) all.delete(turnId);
  }
  const state = input.state();
  if (state !== 'live') {
    if ('files' in result) await removeUploadFolder(destDir);
    return { refused: state === 'stopped' ? 'stopped' : 'ended' };
  }
  return result;
}
