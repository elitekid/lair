import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, realpathSync } from 'node:fs';
import { lstat, mkdir, readdir, realpath, statfs, unlink } from 'node:fs/promises';
import { basename, extname, isAbsolute, join } from 'node:path';
import { ARCHIVE_IMPORT_LIMIT } from '../../shared/requests/migrate-archive';
import type {
  ArchiveCounts, ArchiveConversationsView, ArchiveErrorCode, ArchiveJob, ArchiveJobKind, ArchiveLastJob, ArchiveReadView, ArchiveSourcesView, ArchiveStartResult, ArchiveState,
} from '../../shared/requests/migrate-archive';
import { backupNative, cancellable, checked, decoded } from '../store-native-backup';
import { archivePaths, emptyCounts, openArchiveRead, queryConversations, queryRead, querySources, sourceOrigin } from './archive-db';
import { indexNormalizedText } from './archive-text';
import { MARKDOWN_MAX_BYTES, readMarkdownFile, type MarkdownInput } from './markdown-file';
import { openZip, ZIP_ENTRY_LIMIT, ZipError, type ZipEntry } from './zip-stream';

export interface ArchiveDeps {
  dataDir: string;
  /** Whether the real path is sensitive (e.g. a credentials directory). */
  sensitive?: (realPath: string) => boolean;
}

export interface Archive {
  sources(offset?: number): ArchiveSourcesView;
  conversations(offset?: number, sourceId?: string): ArchiveConversationsView;
  read(conversationId: number, offset?: number, from?: number): ArchiveReadView;
  importFiles(paths: string[]): ArchiveStartResult;
  resume(sourceId: string): ArchiveStartResult;
  remove(sourceId: string): ArchiveStartResult;
  stop(): { stopped: boolean };
  dispose(): void;
}

interface Slot { controller: AbortController; job: ArchiveJob; ended: Promise<void> }

export function createArchive(deps: ArchiveDeps): Archive {
  let slot: Slot | null = null;
  let lastJob: ArchiveLastJob | undefined;
  /** A job cancelled by stop() is still running. Block new jobs until it finishes. */
  let stopping = false;

  const handle = () => openArchiveRead(deps.dataDir);
  const query = <T>(run: (db: string) => T): { state: ArchiveState; value?: T } => {
    const h = handle();
    if (!h.db) return { state: h.state };
    try { return { state: 'ready', value: run(h.db) }; } catch { return { state: 'broken' }; }
  };
  const status = (): Pick<ArchiveSourcesView, 'job' | 'lastJob'> => ({ ...(slot ? { job: { ...slot.job } } : {}), ...(lastJob ? { lastJob: { ...lastJob } } : {}) });

  const release = (s: Slot): Promise<void> => {
    if (slot === s) slot = null;
    s.controller.abort();
    return s.ended;
  };
  const finish = (s: Slot, result: { ok: boolean; errorCode?: ArchiveErrorCode; counts?: ArchiveLastJob['counts']; stopped?: boolean }): Promise<void> | undefined => {
    if (slot !== s) return undefined;
    lastJob = {
      kind: s.job.kind, ...(s.job.sourceId ? { sourceId: s.job.sourceId } : {}), ok: result.ok,
      ...(result.stopped ? { stopped: true } : {}), ...(result.errorCode ? { errorCode: result.errorCode } : {}), ...(result.counts ? { counts: result.counts } : {}), endedAt: Date.now(),
    };
    return release(s);
  };

  const launch = (kind: ArchiveJobKind, sourceId: string, job: ArchiveTask): ArchiveStartResult => {
    const s: Slot = {
      controller: new AbortController(), ended: Promise.resolve(),
      job: { kind, sourceId, startedAt: Date.now(), phase: kind === 'delete' ? 'delete' : 'check', bytesRead: 0, bytesTotal: 0, conversations: 0 },
    };
    slot = s;
    s.ended = runArchiveJob(job, s.controller.signal, m => {
      if (slot !== s) return;
      if (m.type === 'progress') { s.job = { ...s.job, phase: m.phase, bytesRead: m.bytesRead, bytesTotal: m.bytesTotal, conversations: m.conversations }; return; }
      if (m.type === 'done') finish(s, { ok: true, ...(m.counts ? { counts: m.counts } : {}) });
      else finish(s, { ok: false, errorCode: m.code });
    });
    return { started: true, kind };
  };

  return {
    sources(offset = 0) {
      const r = query(db => querySources(db, offset));
      return { state: r.state, ...status(), ...(r.value ?? { sources: [], total: 0, offset, nextOffset: offset, more: false }) };
    },
    conversations(offset = 0, sourceId) {
      const r = query(db => queryConversations(db, offset, sourceId));
      return { state: r.state, ...(r.value ?? { conversations: [], total: 0, offset, nextOffset: offset, more: false }) };
    },
    read(conversationId, offset = 0, from = 0) {
      const r = query(db => queryRead(db, conversationId, offset, from));
      return { state: r.state, ...(r.value ?? { messages: [], offset, nextOffset: offset, nextFrom: from, more: false }) };
    },
    importFiles(paths) {
      if (slot || stopping) return { refused: 'busy' };
      if (paths.length > ARCHIVE_IMPORT_LIMIT) return { refused: 'too-many-files' };
      if (paths.length === 0) return { refused: 'not-file' };
      for (const path of paths) {
        if (typeof path !== 'string' || !isAbsolute(path)) return { refused: 'not-file' };
        let real: string;
        try { real = realpathSync(path); } catch { return { refused: 'not-file' }; }
        if (deps.sensitive?.(real)) return { refused: 'sensitive' };
      }
      if (handle().state === 'newer') return { refused: 'newer' };
      const sourceId = randomUUID();
      return launch('import', sourceId, { op: 'import', dataDir: deps.dataDir, sourceId, paths, resume: false });
    },
    resume(sourceId) {
      if (slot || stopping) return { refused: 'busy' };
      const h = handle();
      if (h.state === 'newer') return { refused: 'newer' };
      let found: ReturnType<typeof sourceOrigin>;
      try { found = h.db ? sourceOrigin(h.db, sourceId) : undefined; } catch { return { refused: 'read-failed' }; }
      if (!found || found.state !== 'importing') return { refused: 'read-failed' };
      if (found.origin.length === 0) return { refused: 'origin-missing' };
      for (const path of found.origin) {
        let real: string;
        try { real = realpathSync(path); } catch { continue; } // The job reports missing paths as origin-missing.
        if (deps.sensitive?.(real)) return { refused: 'sensitive' };
      }
      return launch('resume', sourceId, { op: 'import', dataDir: deps.dataDir, sourceId, paths: found.origin, resume: true });
    },
    remove(sourceId) {
      if (slot || stopping) return { refused: 'busy' };
      if (handle().state === 'newer') return { refused: 'newer' };
      return launch('delete', sourceId, { op: 'delete', dataDir: deps.dataDir, sourceId });
    },
    stop() {
      if (!slot) return { stopped: false };
      // Leave interrupted rows in importing so they can be resumed or deleted.
      // The job disappears from the UI immediately. Wait for the active call to finish before accepting new work.
      const ended = finish(slot, { ok: false, stopped: true });
      if (ended) { stopping = true; void ended.then(() => { stopping = false; }); }
      return { stopped: true };
    },
    dispose() {
      if (slot) void release(slot);
    },
  };
}

type ArchiveTask =
  | { op: 'import'; dataDir: string; sourceId: string; paths: string[]; resume: boolean }
  | { op: 'delete'; dataDir: string; sourceId: string };

type ArchiveEvent =
  | { type: 'progress'; phase: 'check' | 'read' | 'delete'; bytesRead: number; bytesTotal: number; conversations: number }
  | { type: 'done'; counts?: ArchiveCounts }
  | { type: 'error'; code: ArchiveErrorCode };

class JobError extends Error {
  constructor(readonly code: ArchiveErrorCode, message?: string) { super(message ?? code); }
}

const MARKDOWN_EXT = new Set(['.md', '.markdown', '.txt']);
const CHATGPT_CLAUDE_JSON = /^conversations(-\d+)?\.json$/i;

type Send = (message: ArchiveEvent) => void;
type PlannedFile = { kind: 'file'; path: string; realPath: string; size: number; mtimeMs: number };
type PlannedZip = { kind: 'zip'; path: string; realPath: string; zipName: string; zipMtimeMs: number; entries: ZipEntry[] };

function toCode(error: unknown): ArchiveErrorCode {
  if ((error as { storeCode?: number })?.storeCode === 1) return 'newer';
  if (error instanceof JobError || error instanceof ZipError) return error.code;
  const e = error as { code?: string; errcode?: number; message?: string } | null;
  // SQLITE_FULL (13) and ENOSPC indicate a full disk.
  if (e?.code === 'ENOSPC' || e?.errcode === 13 || /database or disk is full/i.test(e?.message ?? '')) return 'disk-full';
  return 'read-failed';
}

/** Check path types, ZIP contents and formats before starting. Return accepted inputs. */
async function planInputs(paths: string[], resume: boolean, signal: AbortSignal): Promise<{ items: (PlannedFile | PlannedZip)[]; skipped: number; bytesTotal: number; fileSize: number }> {
  const items: (PlannedFile | PlannedZip)[] = [];
  let skipped = 0;
  let bytesTotal = 0;
  let fileSize = 0;
  let planned = 0;
  for (const path of paths) {
    signal.throwIfAborted();
    let info;
    try { info = await lstat(path); } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') throw new JobError(resume ? 'origin-missing' : 'not-file');
      throw new JobError('read-failed');
    }
    if (!info.isFile()) throw new JobError('not-file');
    fileSize += info.size;
    const ext = extname(path).toLowerCase();
    if (MARKDOWN_EXT.has(ext)) {
      if (++planned > ZIP_ENTRY_LIMIT) throw new JobError('too-many-files');
      items.push({ kind: 'file', path, realPath: await realpath(path), size: info.size, mtimeMs: info.mtimeMs });
      bytesTotal += info.size;
    } else if (ext === '.zip') {
      const realZip = await realpath(path);
      const zip = await openZip(realZip);
      try {
        if (zip.entries.some(e => CHATGPT_CLAUDE_JSON.test(e.name.split(/[\\/]/).pop() ?? ''))) throw new JobError('format-later');
        const entries: ZipEntry[] = [];
        for (const entry of zip.entries) {
          if (entry.isDir) continue;
          const all = entry.name.split(/[\\/]/);
          const parts = all.filter(p => p !== '.'); // A './' prefix does not indicate a hidden file.
          if (parts.includes('__MACOSX') || parts.some(p => p.startsWith('.')) || !MARKDOWN_EXT.has(extname(entry.name).toLowerCase())) { skipped++; continue; }
          if (++planned > ZIP_ENTRY_LIMIT) throw new JobError('too-many-files');
          // Use the normalized path as the external ID key. Preserve hex keys for names decoded with loss.
          entries.push(entry.key === entry.name && parts.length !== all.length ? { ...entry, key: parts.join('/') } : entry);
          bytesTotal += entry.size;
        }
        if (entries.length > 0) items.push({ kind: 'zip', path, realPath: realZip, zipName: basename(path), zipMtimeMs: info.mtimeMs, entries });
      } finally { await zip.close(); }
    } else {
      // Mark extracted ChatGPT and Claude exports selected directly as unsupported, just like ZIP entries.
      throw new JobError(CHATGPT_CLAUDE_JSON.test(basename(path)) ? 'format-later' : 'format-unknown');
    }
  }
  if (items.length === 0) throw new JobError('format-unknown');
  return { items, skipped, bytesTotal, fileSize };
}

async function checkDisk(dataDir: string, need: number): Promise<void> {
  let free: number;
  try {
    const s = await statfs(dataDir);
    free = Number(s.bavail) * Number(s.bsize);
  } catch { return; } // Proceed if free space cannot be determined.
  if (!backupNative().sbArchiveSpace(free, need)) throw new JobError('disk-full');
}

function sha256File(path: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(path, { signal }).on('data', c => hash.update(c)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
  });
}


async function runImport(job: Extract<ArchiveTask, { op: 'import' }>, signal: AbortSignal, send: Send): Promise<ArchiveCounts> {
  send({ type: 'progress', phase: 'check', bytesRead: 0, bytesTotal: 0, conversations: 0 });
  const plan = await planInputs(job.paths, job.resume, signal);
  await checkDisk(job.dataDir, plan.bytesTotal);
  const sha = job.paths.length === 1 ? await sha256File(await realpath(job.paths[0]!), signal) : null;
  signal.throwIfAborted();
  const { db, files } = archivePaths(job.dataDir);
  await mkdir(files, { recursive: true, mode: 0o700 });
  const native = backupNative();
  const id = job.sourceId;
  const run = emptyCounts();
  signal.throwIfAborted();
  checked(await cancellable([signal], flag => native.sbStartAsync(flag, db, JSON.stringify({
    id, resume: job.resume, paths: job.paths, name: basename(job.paths[0]!), size: plan.fileSize, sha, now: Date.now(), counts: run,
  }))));
  try {
    run.skipped = plan.skipped;
    let bytesRead = 0;
    let conversations = 0;
    let txBytes = 0;
    let txStart = 0;
    const batch: string[] = [];
    const progress = (): void => send({ type: 'progress', phase: 'read', bytesRead, bytesTotal: plan.bytesTotal, conversations });
    const flush = async (): Promise<void> => {
      signal.throwIfAborted();
      if (!batch.length) return;
      run.older += checked(await cancellable([signal], flag => native.sbImportAsync(flag, db, '[' + batch.join(',') + ']'))).value;
      batch.length = 0;
      txBytes = 0;
      progress();
    };
    progress();
    const handle = async (input: MarkdownInput): Promise<void> => {
      signal.throwIfAborted();
      const result = await readMarkdownFile(input);
      signal.throwIfAborted();
      if ('unreadable' in result) { run.unreadable++; return; }
      run.replacedChars += result.replacedChars;
      if (!batch.length) txStart = Date.now();
      const messages = result.draft.messages.map(m => ({ ...m, indexed: indexNormalizedText(m.text) }));
      batch.push(JSON.stringify({ ...result.draft, sourceId: id, messages }));
      conversations++;
      txBytes += Buffer.byteLength(result.draft.messages[0]?.text ?? '');
      if (native.sbFlushDue(batch.length, txBytes, Date.now() - txStart)) await flush();
    };

    for (const item of plan.items) {
      if (item.kind === 'file') {
        await handle({ name: basename(item.path), externalId: item.realPath, mtimeMs: item.mtimeMs, size: item.size, open: () => createReadStream(item.realPath, { signal }) });
        bytesRead += item.size;
        continue;
      }
      const zip = await openZip(item.realPath);
      try {
        for (const entry of item.entries) {
          await handle({
            name: entry.name, externalId: `${item.zipName}/${entry.key}`, mtimeMs: entry.mtimeMs > 0 ? entry.mtimeMs : item.zipMtimeMs, size: entry.size,
            open: () => zip.stream(entry, MARKDOWN_MAX_BYTES),
          });
          bytesRead += entry.size;
        }
      } finally { await zip.close(); }
    }

    await flush();
    signal.throwIfAborted();
    return decoded(await cancellable([signal], flag => native.sbFinishAsync(flag, db, JSON.stringify({ id, counts: run, now: Date.now() }))));
  } catch (error) {
    if (!signal.aborted) {
      try { checked(await native.sbFailedAsync(db, JSON.stringify({ id, error: toCode(error) }))); } catch { /* Preserve the original error. */ }
    }
    throw error;
  }
}

async function sweepFiles(db: string, filesDir: string, signal: AbortSignal): Promise<void> {
  let dirs: string[];
  try { dirs = await readdir(filesDir); } catch { return; }
  for (const dir of dirs) {
    signal.throwIfAborted();
    if (!/^[0-9a-f]{2}$/.test(dir)) continue;
    let names: string[];
    try { names = await readdir(join(filesDir, dir)); } catch { continue; }
    const files = names.filter(name => /^[0-9a-f]{64}$/.test(name) && name.startsWith(dir));
    if (!files.length) continue;
    const unused = decoded<string[]>(await cancellable([signal], flag => backupNative().sbUnusedAsync(flag, db, JSON.stringify(files))));
    for (const name of unused) {
      signal.throwIfAborted();
      await unlink(join(filesDir, dir, name)).catch(() => undefined);
    }
  }
}

async function runDelete(job: Extract<ArchiveTask, { op: 'delete' }>, signal: AbortSignal, send: Send): Promise<void> {
  const { db, files } = archivePaths(job.dataDir);
  if (!existsSync(db)) return;
  const native = backupNative();
  const total = decoded<number>(await cancellable([signal], flag => native.sbDeleteCountAsync(flag, db, job.sourceId)));
  let deleted = 0;
  for (;;) {
    signal.throwIfAborted();
    send({ type: 'progress', phase: 'delete', bytesRead: deleted, bytesTotal: total, conversations: deleted });
    const n = decoded<number>(await cancellable([signal], flag => native.sbDeleteAsync(flag, db, job.sourceId)));
    if (!n) break;
    deleted += n;
  }
  await sweepFiles(db, files, signal);
}

async function runArchiveJob(job: ArchiveTask, signal: AbortSignal, send: Send): Promise<void> {
  try {
    if (job.op === 'import') send({ type: 'done', counts: await runImport(job, signal, send) });
    else { await runDelete(job, signal, send); send({ type: 'done' }); }
  } catch (error) {
    send({ type: 'error', code: toCode(error) });
  }
}
