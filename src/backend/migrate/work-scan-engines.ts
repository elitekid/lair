// Engine scanners for prior work in agy, claude, codex, grok, opencode and qwen.
// The native scan reads history on worker threads in bounded slices. work-scan.ts handles rows, budgets and lifetime.
import { availableParallelism } from 'node:os';
import type { EngineImportEngine } from '../../shared/engine-import';
import {
  makeCodexRunDeps, scanCodexPages, createScanner, scanRows, EngineImportError, IMPORT_LIMITS,
  mapLimit, str, type ImportSource, type ScanAdds, type ScanSlice, type ScanThread, type ScanWalk, type Scanner,
} from '../engine-import';

/** Where per-folder counts go. A folder may appear repeatedly. */
export interface WorkScanSink {
  add(engine: EngineImportEngine, adds: ScanAdds): void;
  /** Count app server rows. Returns whether anything was added. */
  threads(scanner: Scanner, rows: ScanThread[]): boolean;
}

/** File budget. Pause at the limit until scanning resumes. Cancellation ends with AbortError. */
export interface WorkScanBudget { spend(count: number): Promise<void> }

/** Shared scanner arguments. */
export interface ScanContext {
  source: ImportSource;
  signal: AbortSignal;
  budget: WorkScanBudget;
  sink: WorkScanSink;
  /** Binding index keyed by engine:thread. */
  bound: ReadonlySet<string>;
  env: NodeJS.ProcessEnv;
  dataDir: string;
}

export type ScanFn = (context: ScanContext) => Promise<void>;

/** Overall Codex app server scan timeout. */
const CODEX_SCAN_MS = 120_000;
/** Error codes triggering file fallback when the app server is unavailable. */
const CODEX_FALLBACK_CODES: ReadonlySet<string> = new Set(['engine-missing', 'codex-unsupported', 'read-failed']);

const isAbort = (error: unknown): boolean => (error as Error | undefined)?.name === 'AbortError';

const send = (context: ScanContext, adds: ScanAdds): void => context.sink.add(context.source.engine, adds);

/** Stop every walk of the scanner when the scan is cancelled. */
async function withScanner(context: ScanContext, work: (scanner: Scanner) => Promise<void>): Promise<void> {
  const scanner = createScanner(context.source.engine, context.source.home, context.bound);
  const abort = () => scanner.cancel();
  context.signal.addEventListener('abort', abort, { once: true });
  try { await work(scanner); } finally { context.signal.removeEventListener('abort', abort); }
}

/** Walk steps and database counts of all scans running at once, and folder inspections with them where there are more
 * than two processors. They run on the engine-import module's own threads, which are at least this many, so they do not
 * hold up the app's file work on libuv's pool. With one or two processors, several jobs at once delayed the app's own
 * requests, so walks and counts run one at a time there and inspections have four slots of their own. Windows runs two:
 * opening a file waits longer there, and one at a time was slower than the earlier scan. A volume that
 * does not answer holds a job for as long as the system waits, so a walk or count that has run for STALLED_MS no longer
 * takes the one place, and inspections must keep going while up to three are held, as many as libuv's four allow. */
const FEW_PROCESSORS = availableParallelism() <= 2;
const STALLED_MS = 250;

/** `slots` jobs run at once. Those running for STALLED_MS do not count, up to `most` running in all. */
function lane(slots: number, most = slots): <T>(job: () => Promise<T>) => Promise<T> {
  let running = 0;
  let stalled = 0;
  const waiting: Array<() => void> = [];
  const wake = () => { waiting.shift()?.(); };
  return async <T>(job: () => Promise<T>): Promise<T> => {
    while (running - stalled >= slots || running >= most) await new Promise<void>(resolve => { waiting.push(resolve); });
    running++;
    let slow = false;
    const timer = most > slots ? setTimeout(() => { slow = true; stalled++; wake(); }, STALLED_MS) : undefined;
    try { return await job(); } finally {
      clearTimeout(timer);
      running--;
      if (slow) stalled--;
      wake();
    }
  };
}

export const pooled = FEW_PROCESSORS ? lane(process.platform === 'win32' ? 2 : 1, 4) : lane(4);
export const inspecting = FEW_PROCESSORS ? lane(4) : pooled;
/** There a step of a large project folder already reads its files on several threads, and two at once delayed the
 * app's own requests, so folder steps also queue one behind another. STALLED_MS counts here as it does above. */
const spreading = FEW_PROCESSORS && process.platform === 'win32' ? lane(1, 4) : undefined;

/** A job can wait for its place past a cancellation; it then ends without calling into the module. */
const step = (walk: ScanWalk, signal: AbortSignal): Promise<ScanSlice> => pooled(() => { signal.throwIfAborted(); return walk.step(); });

/** Run a walk to its end, charging each slice to the budget before using it. */
async function drain(walk: ScanWalk, context: ScanContext, turn?: typeof spreading): Promise<string[]> {
  for (;;) {
    context.signal.throwIfAborted();
    const slice = await (turn ? turn(() => step(walk, context.signal)) : step(walk, context.signal));
    context.signal.throwIfAborted();
    if (slice.spent) await context.budget.spend(slice.spent);
    send(context, slice.adds);
    if (slice.done) return slice.names;
  }
}

/** Claude, Qwen and Grok keep one folder of history per project folder. */
function scanProjectFiles(context: ScanContext): Promise<void> {
  return withScanner(context, async scanner => {
    const folders = await drain(scanner.walk('folders', ''), context);
    await mapLimit(folders, IMPORT_LIMITS.parallel, async name => { await drain(scanner.walk('folder', name), context, spreading); });
  });
}

/** Scan thread/list to completion. Send each page to sink and notify onAdded so fallback cannot double-count partial results. */
async function scanCodexServer(context: ScanContext, scanner: Scanner, onAdded: () => void): Promise<void> {
  const { source, signal } = context;
  const codex = await makeCodexRunDeps(source, context.dataDir);
  await scanCodexPages({ codex, signal, timeoutMs: CODEX_SCAN_MS }, data => {
    // Skip budget.spend here. The CODEX_SCAN_MS timer continues during budget waits, so waiting for user input
    // could cause timeout before resumption. Only CODEX_SCAN_MS limits app server scanning. Timeout marks this engine failed.
    const rows = data.map((thread): ScanThread => ({
      id: thread.id, cwd: thread.cwd, ephemeral: thread.ephemeral, time: thread.updatedAt ? Date.parse(thread.updatedAt) : 0,
      originator: thread.originator, source: str(thread.source), other: thread.source !== undefined && typeof thread.source !== 'string',
    }));
    if (context.sink.threads(scanner, rows)) onAdded();
  });
}

/** Scan Codex via thread/list. Fall back to rollout files, newest day first, only if the server is unavailable before any additions. */
function scanCodex(context: ScanContext): Promise<void> {
  return withScanner(context, async scanner => {
    let added = false;
    try {
      await scanCodexServer(context, scanner, () => { added = true; });
    } catch (error) {
      if (isAbort(error) || added || !(error instanceof EngineImportError) || !CODEX_FALLBACK_CODES.has(error.code)) throw error;
      // Days run newest first; the rollouts of one day are read side by side.
      const parts = IMPORT_LIMITS.parallel;
      for (const day of await drain(scanner.walk('days', ''), context)) {
        await Promise.all(Array.from({ length: parts }, (_, part) => drain(scanner.walk('day', day, part, parts), context)));
      }
    }
  });
}

/** Count the agy or OpenCode database by folder and charge the rows read. */
function scanDatabase(context: ScanContext): Promise<void> {
  return withScanner(context, async scanner => {
    const { count, adds } = await pooled(() => { context.signal.throwIfAborted(); return scanRows(context.source, scanner, context.env, context.signal); });
    context.signal.throwIfAborted();
    if (count === 0) return;
    await context.budget.spend(count);
    send(context, adds);
  });
}

/** Scanner functions by engine. */
export const WORK_SCAN_ENGINES: Record<EngineImportEngine, ScanFn> = {
  agy: scanDatabase,
  claude: scanProjectFiles,
  codex: scanCodex,
  grok: scanProjectFiles,
  opencode: scanDatabase,
  qwen: scanProjectFiles,
};
