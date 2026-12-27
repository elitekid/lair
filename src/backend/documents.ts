import { randomUUID } from 'node:crypto';
import { readdir, rm, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { unpackChunks, type ChunkBatch } from '../documents/chunker';
import { kindOf } from '../documents/kinds';
import {
  CACHE_LIMIT_BYTES, DOC_INTERRUPT, DOC_LIMITS,
  type DocChunk, type DocChunkInfo, type DocJob, type DocKind, type DocLimits, type DocOwner, type DocRef, type DocSearchResult, type DocStatus, type DocxPreview, type SheetWindow, type TextAround,
} from '../documents/types';
import { VERSION_PATTERN } from '../documents/versions';
import { isWireText, wire, WireError, type WireText } from '../shared/i18n/wire';

// Document reader client.
// The backend (utilityProcess or the backend-worker thread in server mode) accesses the worker_threads document worker (dist/documents/worker.cjs) through this class.
// Only exchange messages here. Leave file access, hashing and extraction to the worker. Serialize extraction jobs,
// but dispatch archive reads, searches and previews immediately even during extraction. The worker stores large results on disk and returns only DocRef keys.
//
// Method summary
// kindOf(name) classifies by extension (pdf, docx, xlsx, csv, text, image, unknown or unsupported).
// read({path, name, owner?, force?, tempDir?}) starts a DocJob{id, done}. done resolves to the final state even on failure.
// status(id) returns progress or final DocStatus, or undefined.
// wait(jobs, {timeoutMs?, signal?}) waits for reads until timeout or cancellation and returns {statuses, pending, reason}.
// chunks(ref, from?, to?, signal?) / chunk(ref, n, signal?) / heads(ref) fetch all or a range, one chunk or headers only. Abort stops waiting and rejects.
// shrinkImage(path, signal?) returns orientation-corrected JPEG bytes with longest side at most 2000 pixels, or undefined if unnecessary.
// search({refs, query, budgetChars, minScore?, maxHits?, signal?}) returns DocSearchResult in BM25 score order up to the character budget.
// pin(ref, holder) / unpin(ref, holder) protect versions in use against deletion and release them.
// docxPreview(ref) / sheetWindow({...}) / textAround({...}) compute previews.
// cancelOwner(sessionId, {block?}) cancels session reads and confirms termination before returning. Interrupt native extraction and restart the worker for other reads.
// unblockOwner(sessionId) releases a session blocked with block.
// purge(ref | {tempDir}) / purgeAll() delete stored results.
// close() shuts down the worker.

export interface DocumentsOptions {
  /** Persistent storage under app data, excluded from backups, with a subdirectory per extraction version. */
  cacheDir: string;
  /** Called on queued, progress and final state changes. Limit progress to four calls per second per read. */
  onStatus?: (status: DocStatus) => void;
  log?: (line: string) => void;
  /** Worker entry point, defaulting to ../documents/worker.cjs relative to this file. */
  workerPath?: string;
  /** Worker heap limit in MiB, default 1536. */
  heapMb?: number;
  cacheLimitBytes?: number;
  limits?: Partial<DocLimits>;
}

export interface ReadInput {
  path: string;
  name: string;
  owner?: DocOwner;
  force?: boolean;
  /** Caller-provided temporary storage required for owner.temporary. Never used for persistent storage. */
  tempDir?: string;
}

export interface WaitResult { statuses: DocStatus[]; pending: string[]; reason: 'done' | 'timeout' | 'aborted' }

interface Job {
  id: string;
  input: ReadInput;
  owner: DocOwner;
  root: string;
  temp: boolean;
  tmpName: string;
  status: DocStatus;
  resolve: (status: DocStatus) => void;
  done: Promise<DocStatus>;
  settled: boolean;
  cancelling?: boolean;
  lastNotify: number;
  timer?: NodeJS.Timeout;
}

class WorkerRestarted extends Error {}
const abortError = (): Error => Object.assign(new Error('중지했어'), { name: 'AbortError' });

/** Check that stored results include the chunk table, chunk bodies and index needed for search. */
export const ARCHIVE_FILES = ['chunks.json', 'chunks.bin', 'index.json'];
const PROGRESS_INTERVAL_MS = 250;
const KEEP_FINISHED = 1000;

export class DocumentsClient {
  private readonly options: DocumentsOptions;
  private readonly limits: DocLimits;
  private worker: Worker | null = null;
  private interrupt?: Uint8Array;
  private seq = 0;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  private queue: Job[] = [];
  private running: Job | null = null;
  private jobs = new Map<string, Job>();
  private pins = new Map<string, Set<string>>();
  private blocked = new Set<string>();
  private closed = false;
  /** Map temporarily owned file paths to storage directories for clearing sheet preview caches by directory. */
  private tempPaths = new Map<string, string>();
  /** Map ended temporary sessions to storage directories. Notify restarted workers of ended sessions again. */
  private endedRoots = new Map<string, Set<string>>();

  constructor(options: DocumentsOptions) {
    this.options = options;
    this.limits = { ...DOC_LIMITS, ...options.limits };
  }

  kindOf(name: string): DocKind { return kindOf(name); }

  // Reads

  read(input: ReadInput): DocJob {
    const owner = input.owner ?? {};
    const id = `doc-${randomUUID()}`;
    const kind = kindOf(input.name);
    const temp = owner.temporary === true;
    const root = temp ? input.tempDir ?? '' : this.options.cacheDir;
    const status: DocStatus = { id, name: input.name, kind, state: 'queued', missing: [], notes: [], startedAt: Date.now() };
    let resolve!: (value: DocStatus) => void;
    const done = new Promise<DocStatus>(res => { resolve = res; });
    const job: Job = { id, input, owner, root, temp, tmpName: `.tmp-${id}`, status, resolve, done, settled: false, lastNotify: 0 };
    this.jobs.set(id, job);
    if (temp && root) this.tempPaths.set(input.path, root);
    this.trim();
    const refuse = (reason: string, reasonI18n: WireText, cancelled = false): DocJob => { this.settle(job, { ...status, state: 'failed', reason, reasonI18n, ...(cancelled ? { cancelled: true } : {}) }); return { id, done }; };
    if (this.closed) return refuse('문서 읽기를 닫았어', wire('wireDocs.reason.closed'));
    if (owner.sessionId && this.blocked.has(owner.sessionId)) return refuse('이 대화가 끝나서 읽지 않았어', wire('wireDocs.reason.ownerEnded'), true);
    if (kind === 'unsupported') { this.settle(job, { ...status, state: 'unsupported', reason: '이 형식은 아직 읽지 않아', reasonI18n: wire('wireDocs.reason.unsupported') }); return { id, done }; }
    if (temp && !root) return refuse('임시 대화 자료를 둘 임시 보관 폴더가 없어', wire('wireDocs.reason.noTempDir'));
    this.notify(job, true);
    this.queue.push(job);
    this.pump();
    return { id, done };
  }

  status(id: string): DocStatus | undefined { return this.jobs.get(id)?.status; }

  /** Wait for multiple reads. On timeout or abort, return current statuses and pending IDs while reads continue. */
  async wait(jobs: Array<DocJob | string>, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<WaitResult> {
    const ids = jobs.map(job => (typeof job === 'string' ? job : job.id));
    const all = Promise.all(ids.map(id => this.jobs.get(id)?.done)).then(() => 'done' as const);
    const races: Array<Promise<'done' | 'timeout' | 'aborted'>> = [all];
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    if (options.timeoutMs !== undefined) races.push(new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), Math.max(0, options.timeoutMs!)); }));
    if (options.signal) {
      const signal = options.signal;
      races.push(new Promise(resolve => {
        if (signal.aborted) { resolve('aborted'); return; }
        onAbort = () => resolve('aborted');
        signal.addEventListener('abort', onAbort, { once: true });
      }));
    }
    const reason = await Promise.race(races);
    if (timer) clearTimeout(timer);
    if (onAbort) options.signal!.removeEventListener('abort', onAbort);
    const statuses = ids.map(id => this.jobs.get(id)?.status).filter((status): status is DocStatus => !!status);
    return { statuses, pending: statuses.filter(status => status.state === 'queued' || status.state === 'reading').map(status => status.id), reason };
  }

  // Stored results

  heads(ref: DocRef): Promise<DocChunkInfo[]> { return this.call('heads', { dir: this.dirOf(ref) }); }

  /** Resize large JPEGs to at most 2000 pixels on the longest side and apply EXIF orientation. Return undefined if unnecessary or unreadable. */
  async shrinkImage(path: string, signal?: AbortSignal): Promise<Buffer | undefined> {
    const result = await this.call<Uint8Array | null>('shrink', { path }, 1, signal);
    return result ? Buffer.from(result) : undefined;
  }

  /** All chunks or the inclusive range from through to. */
  async chunks(ref: DocRef, from?: number, to?: number, signal?: AbortSignal): Promise<DocChunk[]> {
    return unpackChunks(await this.call<ChunkBatch | DocChunk[]>('chunks', { dir: this.touched(ref), from, to }, 3, signal));
  }

  async chunk(ref: DocRef, n: number, signal?: AbortSignal): Promise<DocChunk | null> {
    return (await this.chunks(ref, n, n, signal))[0] ?? null;
  }

  /** On abort, stop waiting and reject. Discard the worker computation. */
  search(input: { refs: DocRef[]; query: string; budgetChars: number; minScore?: number; maxHits?: number; signal?: AbortSignal }): Promise<DocSearchResult> {
    return this.call('search', {
      targets: input.refs.map(ref => ({ ref, dir: this.touched(ref) })),
      query: input.query, budgetChars: input.budgetChars, minScore: input.minScore, maxHits: input.maxHits,
    }, 3, input.signal);
  }

  // Pinning

  pin(ref: DocRef, holder: string): void {
    if (ref.root) return; // Temporary storage has its own deletion order.
    const holders = this.pins.get(ref.version) ?? new Set<string>();
    holders.add(holder);
    this.pins.set(ref.version, holders);
    // A running extraction got the pins as they were when it started, and it cleans up when it ends.
    this.worker?.postMessage({ id: ++this.seq, op: 'pin', args: { version: ref.version } });
  }

  unpin(ref: DocRef, holder: string): void {
    const holders = this.pins.get(ref.version);
    if (!holders) return;
    holders.delete(holder);
    if (!holders.size) this.pins.delete(ref.version);
  }

  // Preview calculations

  docxPreview(ref: DocRef): Promise<DocxPreview> { return this.call('docx', { dir: this.dirOf(ref) }); }

  /** Read the sheet window directly from the source. Return { ok: false, reason: 'changed' } if expectSource differs from the source version. */
  sheetWindow(input: { path: string; name: string; sheet?: string; row?: number; col?: number; rows?: number; cols?: number; expectSource?: string }): Promise<SheetWindow> {
    // Track temporary directories for temporarily owned files so deletion also clears the worker cache.
    const root = this.tempPaths.get(input.path);
    return this.call('sheet', root ? { ...input, root } : input);
  }

  /** Worker cache sizes (full sheets, chunk tables and indexes) for checking that deleted temporary data is gone. */
  cacheInfo(): Promise<{ tables: number; indexes: number; parsed: number }> { return this.call('cacheInfo', {}); }

  /** Large text around a target line, up to 200 lines on each side and 256 KiB, with total line count. */
  textAround(input: { path: string; line: number; before?: number; after?: number; maxBytes?: number; expectSource?: string }): Promise<TextAround> {
    return this.call('text', input);
  }

  // Cancellation, deletion and shutdown

  /** Cancel all reads owned by the session. Signal native extraction to stop and terminate the worker for external codecs and similar cases. Confirm termination before returning the count. */
  async cancelOwner(sessionId: string, options: { block?: boolean } = {}): Promise<number> {
    if (options.block) this.blocked.add(sessionId);
    let count = 0;
    for (const job of [...this.queue]) {
      if (job.owner.sessionId !== sessionId) continue;
      this.queue = this.queue.filter(item => item !== job);
      this.settle(job, { ...job.status, state: 'failed', reason: '취소했어', reasonI18n: wire('wireDocs.reason.cancelled'), cancelled: true });
      count += 1;
    }
    // Clear worker caches for this session's temporary directories even when the worker stays alive. Restarting clears them anyway.
    const roots = new Set<string>();
    for (const job of this.jobs.values()) if (job.temp && job.root && job.owner.sessionId === sessionId) roots.add(job.root);
    if (options.block && roots.size) {
      const ended = this.endedRoots.get(sessionId) ?? new Set<string>();
      for (const root of roots) ended.add(root);
      this.endedRoots.set(sessionId, ended);
    }
    // Stop active reads before requesting cache cleanup on the same worker.
    // Cancellation still covers thread exit and the completion response after the worker resets the signal to idle.
    const running = this.running;
    if (running && running.owner.sessionId === sessionId) {
      const { extracting, ocr, cancel, reading } = DOC_INTERRUPT;
      const flag = running.cancelling ? undefined : this.interrupt;
      const previous = flag && Atomics.compareExchange(flag, 0, extracting, cancel);
      const stopOcr = flag && previous === ocr && Atomics.compareExchange(flag, 0, ocr, DOC_INTERRUPT.stopOcr) === ocr;
      const stopRead = flag && previous === reading && Atomics.compareExchange(flag, 0, reading, DOC_INTERRUPT.stopRead) === reading;
      if (running.cancelling || previous === extracting || stopOcr || stopRead) {
        running.cancelling = true;
        if (stopRead) this.worker?.postMessage({ op: 'cancelRead', args: running.id });
        // Confirm cancellation before storage. While OCR initializes, cancel only the request. After handing off the image, wait for recognition to stop.
        if (stopOcr) this.worker?.postMessage({ op: 'cancelOcr' });
        await Promise.all([running.done, ...Array.from(roots, root => this.dropCaches(root, options.block === true))]);
        return count + 1;
      }
      this.running = null;
      this.settle(running, { ...running.status, state: 'failed', reason: '취소했어', reasonI18n: wire('wireDocs.reason.cancelled'), cancelled: true });
      count += 1;
      await this.restartWorker();
      await rm(join(running.root, running.tmpName), { recursive: true, force: true }).catch(() => undefined);
    }
    for (const root of roots) await this.dropCaches(root, options.block === true);
    this.pump();
    return count;
  }

  /** Clear worker caches (chunk tables, indexes and full sheets) for root and forget file paths tagged with that directory. */
  private async dropCaches(root: string, final = false): Promise<void> {
    for (const [path, owner] of [...this.tempPaths]) if (owner === root) this.tempPaths.delete(path);
    if (!this.worker) return;
    await this.call('drop', { root, ...(final ? { final: true } : {}) }).catch(() => undefined);
  }

  unblockOwner(sessionId: string): void {
    this.blocked.delete(sessionId);
    const ended = this.endedRoots.get(sessionId);
    this.endedRoots.delete(sessionId);
    if (ended && this.worker) for (const root of ended) this.worker.postMessage({ id: ++this.seq, op: 'reopen', args: { root } });
  }

  /** Delete one extraction version. */
  async purge(target: DocRef | { tempDir: string }): Promise<void> {
    if ('tempDir' in target) {
      await this.dropCaches(target.tempDir);
      for (const name of await readdir(target.tempDir).catch(() => [] as string[])) {
        if (VERSION_PATTERN.test(name) || /^\.(tmp|old)-/.test(name)) await rm(join(target.tempDir, name), { recursive: true, force: true });
      }
      return;
    }
    await rm(this.dirOf(target), { recursive: true, force: true });
  }

  /** Delete all persistent storage, including pinned versions. Call only with no active reads. */
  async purgeAll(): Promise<void> { await this.purge({ tempDir: this.options.cacheDir }); }

  async close(): Promise<void> {
    this.closed = true;
    for (const job of [...this.queue]) this.settle(job, { ...job.status, state: 'failed', reason: '문서 읽기를 닫았어', reasonI18n: wire('wireDocs.reason.closed'), cancelled: true });
    this.queue = [];
    const running = this.running;
    this.running = null;
    if (running) this.settle(running, { ...running.status, state: 'failed', reason: '문서 읽기를 닫았어', reasonI18n: wire('wireDocs.reason.closed'), cancelled: true });
    const worker = this.worker;
    if (!worker) return;
    this.detach(worker);
    await worker.terminate().catch(() => undefined);
  }

  // Internals

  private dirOf(ref: DocRef): string {
    if (!VERSION_PATTERN.test(ref.version)) throw new WireError(wire('wireWork.documents.versionInvalid'), '추출 버전 열쇠 모양이 틀렸어');
    return join(ref.root ?? this.options.cacheDir, ref.version);
  }

  /** Refresh access time for oldest-first eviction. Leave temporary storage to its own deletion order. */
  private touched(ref: DocRef): string {
    const dir = this.dirOf(ref);
    if (!ref.root) { const now = Date.now() / 1000; void utimes(dir, now, now).catch(() => undefined); }
    return dir;
  }

  private notify(job: Job, force = false): void {
    const now = Date.now();
    if (!force && job.status.progress && now - job.lastNotify < PROGRESS_INTERVAL_MS) return;
    job.lastNotify = now;
    try { this.options.onStatus?.(job.status); } catch (error) { this.options.log?.(`문서 상태 알림이 실패했어 · ${(error as Error).message}`); }
  }

  private settle(job: Job, status: DocStatus): void {
    if (job.settled) return;
    job.settled = true;
    if (job.timer) { clearTimeout(job.timer); job.timer = undefined; }
    job.status = { ...status, progress: undefined, finishedAt: status.finishedAt ?? Date.now() };
    this.notify(job, true);
    job.resolve(job.status);
  }

  private trim(): void {
    if (this.jobs.size <= KEEP_FINISHED) return;
    for (const [id, job] of this.jobs) {
      if (this.jobs.size <= KEEP_FINISHED) break;
      if (job.settled) this.jobs.delete(id);
    }
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const path = this.options.workerPath ?? join(__dirname, '..', 'documents', 'worker.cjs');
    const interrupt = new Uint8Array(new SharedArrayBuffer(1));
    const worker = new Worker(path, { workerData: { interrupt }, resourceLimits: { maxOldGenerationSizeMb: this.options.heapMb ?? 1536, maxYoungGenerationSizeMb: 64 } });
    this.worker = worker;
    this.interrupt = interrupt;
    // Tell restarted workers about ended temporary directories. No caller awaits the replies, so discard them.
    for (const ended of this.endedRoots.values()) for (const root of ended) worker.postMessage({ id: ++this.seq, op: 'drop', args: { root, final: true } });
    worker.on('message', (message: { id: number; ok?: boolean; value?: unknown; error?: string; errorI18n?: unknown; type?: string; status?: DocStatus }) => {
      if (message.type === 'progress') { this.onProgress(message.id, message.status!); return; }
      const call = this.pending.get(message.id);
      if (!call) return;
      this.pending.delete(message.id);
      if (message.ok) call.resolve(message.value);
      else if (isWireText(message.errorI18n)) call.reject(new WireError(message.errorI18n, message.error ?? '작업자 오류'));
      else call.reject(message.error === undefined ? new WireError(wire('wireWork.documents.preview.workerError'), '작업자 오류') : new Error(message.error));
    });
    worker.on('error', error => this.options.log?.(`문서 작업자 오류 · ${error.message}`));
    worker.on('exit', code => {
      if (this.worker !== worker) return; // detach already handled workers we terminated.
      this.detach(worker);
      this.options.log?.(`문서 작업자가 뜻밖에 끝났어(종료 코드 ${code})`);
      const running = this.running;
      if (running) {
        this.running = null;
        this.settle(running, { ...running.status, state: 'failed', reason: '문서 작업자가 멈췄어(메모리 한도나 오류). 다시 읽기를 눌러 줘', reasonI18n: wire('wireDocs.reason.workerStopped') });
        void rm(join(running.root, running.tmpName), { recursive: true, force: true }).catch(() => undefined);
      }
      this.pump();
    });
    return worker;
  }

  /** Disconnect the worker. Reject pending short requests so they can be resent to a new worker. */
  private detach(worker: Worker): void {
    if (this.worker === worker) {
      if (this.interrupt) Atomics.store(this.interrupt, 0, DOC_INTERRUPT.cancel);
      this.interrupt = undefined;
      this.worker = null;
    }
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const call of waiting) {
      call.reject(
        Object.assign(new WorkerRestarted('작업자를 다시 띄워'), {
          i18n: wire('wireDocs.reason.workerStopped'),
        }),
      );
    }
  }

  private async restartWorker(): Promise<void> {
    const worker = this.worker;
    if (!worker) return;
    this.detach(worker);
    await worker.terminate().catch(() => undefined);
  }

  private async call<T>(op: string, args: unknown, tries = 3, signal?: AbortSignal): Promise<T> {
    if (this.closed) throw new WireError(wire('wireWork.documents.closed'), '문서 읽기를 닫았어');
    if (signal?.aborted) throw abortError();
    try {
      const worker = this.ensureWorker();
      return await new Promise<T>((resolve, reject) => {
        const id = ++this.seq;
        let onAbort: (() => void) | undefined;
        const clean = () => { if (onAbort) signal!.removeEventListener('abort', onAbort); };
        this.pending.set(id, { resolve: value => { clean(); resolve(value); }, reject: error => { clean(); reject(error); } });
        if (signal) {
          // Stop waiting on abort. Discard the worker computation and ignore late replies without a recipient.
          onAbort = () => { this.pending.delete(id); clean(); reject(abortError()); };
          signal.addEventListener('abort', onAbort, { once: true });
        }
        worker.postMessage({ id, op, args });
      });
    } catch (error) {
      if (error instanceof WorkerRestarted && tries > 1) return this.call(op, args, tries - 1, signal);
      throw error;
    }
  }

  private onProgress(_id: number, status: DocStatus): void {
    const job = this.running;
    if (!job || job.settled || status.id !== job.id) return;
    const first = !job.status.progress;
    job.status = { ...job.status, ...status, state: 'reading' };
    this.notify(job, first);
  }

  private pump(): void {
    if (this.running || this.closed) return;
    const job = this.queue.shift();
    if (!job) return;
    this.running = job;
    job.status = { ...job.status, state: 'reading' };
    this.notify(job, true);
    let worker: Worker;
    try { worker = this.ensureWorker(); } catch (error) {
      this.running = null;
      const detail = (error as Error).message;
      this.settle(job, { ...job.status, state: 'failed', reason: `문서 작업자를 띄우지 못했어: ${detail}`, reasonI18n: wire('wireDocs.reason.workerStartFailed', { detail }) });
      this.pump();
      return;
    }
    // The worker's 15-minute timeout should fire first. This final safeguard covers stalled workers.
    job.timer = setTimeout(() => {
      if (this.running !== job) return;
      this.running = null;
      this.settle(job, { ...job.status, state: 'failed', reason: '작업 시간(15분)을 넘어 멈췄어', reasonI18n: wire('wireDocs.reason.watchdogTimeout') });
      void this.restartWorker().then(() => rm(join(job.root, job.tmpName), { recursive: true, force: true })).catch(() => undefined).finally(() => this.pump());
    }, this.limits.jobMs + 60_000);
    job.timer.unref();
    const id = ++this.seq;
    const pinned = [...this.pins.keys()];
    new Promise<DocStatus>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({
        id, op: 'extract',
        args: { id: job.id, path: job.input.path, name: job.input.name, force: job.input.force === true, root: job.root, temp: job.temp, tmpName: job.tmpName, pinned, cacheLimit: this.options.cacheLimitBytes ?? CACHE_LIMIT_BYTES, limits: this.options.limits },
      });
    }).then(
      status => { if (this.running === job) { this.running = null; this.settle(job, { ...status, id: job.id, name: job.input.name }); this.pump(); } },
      error => {
        if (this.running !== job) return;
        // Restart this read from scratch if cancellation in another session restarts the worker.
        if (error instanceof WorkerRestarted) {
          this.running = null;
          if (job.timer) { clearTimeout(job.timer); job.timer = undefined; }
          job.status = { ...job.status, state: 'queued', progress: undefined };
          this.queue.unshift(job);
          this.pump();
          return;
        }
        this.running = null;
        const detail = (error as Error).message;
        this.settle(job, { ...job.status, state: 'failed', reason: `읽는 중 오류가 났어: ${detail}`, reasonI18n: wire('wireDocs.reason.extractError', { detail }) });
        this.pump();
      },
    );
  }
}
