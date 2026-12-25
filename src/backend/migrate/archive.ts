import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { ARCHIVE_IMPORT_LIMIT } from '../../shared/requests/migrate-archive';
import type {
  ArchiveCounts, ArchiveConversationsView, ArchiveErrorCode, ArchiveJob, ArchiveJobKind, ArchiveLastJob, ArchiveReadView, ArchiveSourcesView, ArchiveStartResult, ArchiveState,
} from '../../shared/requests/migrate-archive';
import { backupNative, type ArchiveStep } from '../store-native-backup';
import { openArchiveRead, queryConversations, queryRead, querySources, sourceOrigin } from './archive-db';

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

/** ArStep.kind in archive_job.pruv. */
const STEP = { space: 0, progress: 1, done: 2, error: 3 } as const;

/** Free bytes of the data folder, or -1 when they cannot be determined. */
async function freeBytes(dataDir: string): Promise<number> {
  try {
    const s = await statfs(dataDir);
    return Math.min(Number(s.bavail) * Number(s.bsize), Number.MAX_SAFE_INTEGER);
  } catch { return -1; }
}

/** Run one job step by step. The native code (native/checkpoints/archive_job.pruv) does the work. */
async function runArchiveJob(job: ArchiveTask, signal: AbortSignal, send: (message: ArchiveEvent) => void): Promise<void> {
  try {
    const native = backupNative();
    const flag = new native.PruvCancel();
    let free = -1;
    let step: () => Promise<ArchiveStep>;
    if (job.op === 'import') {
      const state = native.arImportNew(job.dataDir, job.sourceId, job.paths, job.resume);
      step = () => native.arImportStep(state, flag, free);
    } else {
      const state = native.arDeleteNew(job.dataDir, job.sourceId);
      step = () => native.arDeleteStep(state, flag);
    }
    const cancel = () => flag.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    // A stopped job keeps stepping: the next step sees the flag, ends the job and closes its files.
    for (;;) {
      const r = await step();
      if (r.kind === STEP.space) free = await freeBytes(job.dataDir);
      else if (r.kind === STEP.progress) send({ type: 'progress', phase: job.op === 'import' ? 'read' : 'delete', bytesRead: r.read, bytesTotal: r.total, conversations: r.count });
      else if (r.kind === STEP.done) return send({ type: 'done', ...(r.counts ? { counts: JSON.parse(r.counts) as ArchiveCounts } : {}) });
      else return send({ type: 'error', code: r.error as ArchiveErrorCode });
    }
  } catch {
    send({ type: 'error', code: 'read-failed' });
  }
}
