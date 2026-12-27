// Manage prior work scan lifetime and budgets.
// Keep scans in an in-memory Map only. Rows, folder inspection and history reads are native (engine-import).
// Depend only on WorkScanDeps and keep UI wording elsewhere.
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { EngineImportEngine } from '../../shared/engine-import';
import type {
  WorkScanEngineStatus, WorkScanGuideEngine, WorkScanMainRow, WorkScanMainView, WorkScanRow, WorkScanState, WorkScanView,
} from '../../shared/requests/migrate';
import { isBroadRoot } from '../broad-scope';
import { sensitiveFolderCheck } from '../sensitive-paths';
import { findClaudeBinary } from '../claude-engine';
import { findCodex } from '../codex-engine';
import { locateAcp } from '../engine-locate';
import {
  importSources, type ImportSource, type ImportSourceDeps, boundThreadIndex, mapLimit,
  createScanBoard, createSuggested, inspectFolder, type ScanBatch, type ScanFacts, type ScanRow, type Suggested,
} from '../engine-import';
import { findGrokBinary } from '../grok-engine';
import type { EngineImportDeps } from '../requests/engine-import';
import { findAgyBinary } from '../agy-home';
import { isPublicEngine } from '../../logic/engines';
import { scanGuides } from './work-scan-guides';
import { WORK_SCAN_ENGINES, type WorkScanBudget, type WorkScanSink, inspecting } from './work-scan-engines';

/** Inputs for source listing, conversation listing and temporary folder checks. */
export type WorkScanDeps = ImportSourceDeps & Pick<EngineImportDeps, 'sessionList' | 'isTemporary'>;

/** Define file and time limits here only. Pause exhausted scans until resumed. */
export const WORK_SCAN_BUDGET = { stats: 200_000, ms: 60_000 } as const;

/** Cancel and remove scans idle for this long. */
const IDLE_MS = 120_000;
/** Concurrent scan limit. */
const SCANS_MAX = 2;
/** Concurrent source scans. */
const SOURCES_PARALLEL = 4;
/** Folder inspections of one scan waiting for or holding a slot. */
const INSPECT_PARALLEL = 4;

const ENGINE_ORDER = (Object.keys(WORK_SCAN_ENGINES) as EngineImportEngine[]).filter(isPublicEngine);
/** Use ACP's locateAcp for OpenCode and Qwen. Throw if missing. */
async function findAcpBinary(engine: 'opencode' | 'qwen'): Promise<string> {
  const choice = await locateAcp(engine);
  if (!choice.binary) throw new Error(choice.detail);
  return choice.binary;
}
const INSTALL_PROBES: Record<EngineImportEngine, () => Promise<unknown>> = {
  agy: findAgyBinary, claude: findClaudeBinary, codex: findCodex, grok: findGrokBinary, opencode: () => findAcpBinary('opencode'), qwen: () => findAcpBinary('qwen'),
};

/** Check for a local engine executable. Scan status installed and migration use the same test. */
export async function engineInstalled(engine: EngineImportEngine): Promise<boolean> {
  try { await INSTALL_PROBES[engine](); return true; } catch { return false; }
}

const isAbort =(error: unknown): boolean => (error as Error | undefined)?.name === 'AbortError';

/** When file or time limits are reached, spend waits for renew (resume) or release (cancel or finish). */
class ScanBudget implements WorkScanBudget {
  private left: number = WORK_SCAN_BUDGET.stats;
  private timeUp = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private gate: { promise: Promise<void>; open(): void } | undefined;

  constructor(private readonly signal: AbortSignal, private readonly onPause: () => void, private readonly onResume: () => void) {}

  /** Start an unreferenced timer and mark the scan paused at timeout. */
  arm(): void {
    this.disarm();
    this.timeUp = false;
    this.timer = setTimeout(() => { this.timer = undefined; this.timeUp = true; this.onPause(); }, WORK_SCAN_BUDGET.ms);
    this.timer.unref();
  }

  disarm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  async spend(count: number): Promise<void> {
    this.signal.throwIfAborted();
    this.left -= count;
    if (this.left >= 0 && !this.timeUp) return;
    if (!this.gate) {
      let open!: () => void;
      this.gate = { promise: new Promise<void>(resolveGate => { open = resolveGate; }), open };
      this.onPause();
    }
    await this.gate.promise;
    // Cancellation while waiting ends with AbortError.
    this.signal.throwIfAborted();
  }

  /** Resume with a fresh budget and release waiters. */
  renew(): void {
    this.left = WORK_SCAN_BUDGET.stats;
    this.arm();
    this.openGate();
    this.onResume();
  }

  /** Cancel or finish by clearing the timer and waking waiters. */
  release(): void {
    this.disarm();
    this.openGate();
  }

  private openGate(): void {
    const gate = this.gate;
    this.gate = undefined;
    gate?.open();
  }
}

/** Temporary folders include os.tmpdir and its realpath, /tmp variants and app data. */
async function temporaryRoots(dataDir: string): Promise<string[]> {
  const roots = [tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders', dataDir];
  const real = await realpath(tmpdir()).catch(() => undefined);
  if (real) roots.push(real);
  return roots.map(root => resolve(root));
}

const emptyMoveTotals = { moveCount: 0, moveFolders: 0, moveApprox: false };

function toRow(row: ScanRow): WorkScanRow {
  return {
    id: row.id, folder: row.folder, name: row.name,
    ...(row.lastMs !== undefined ? { lastAt: new Date(row.lastMs).toISOString() } : {}),
    engines: row.engines,
    moveCount: row.moveCount,
    lairCount: row.lairCount,
    ...(row.branch ? { branch: row.branch } : {}),
    ...(row.repo ? { repo: row.repo } : {}),
    ...(row.other ? { other: row.other } : {}),
    ...(row.broad ? { broad: true as const } : {}),
  };
}

/** A page offset as a whole number the board can clamp. */
const whole = (offset: number): number => Number.isFinite(offset) ? Math.min(Math.max(0, Math.floor(offset)), Number.MAX_SAFE_INTEGER) : 0;

/** One scan. */
class WorkScan {
  readonly id = randomUUID();
  state: WorkScanState = 'running';
  private touched = Date.now();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly controller = new AbortController();
  private readonly budget: ScanBudget;
  private readonly board = createScanBoard();
  private folders = 0;
  private conversations = 0;
  // Assume installed until probeInstalled finishes to avoid flashing an installation prompt. Then use the actual result.
  private readonly engines: WorkScanEngineStatus[] = ENGINE_ORDER.map((engine): WorkScanEngineStatus => ({ engine, state: 'scanning', installed: true }));
  /** Guidance-only engines (Kiro and Antigravity), determined once at scan start and shown on completion. */
  private guides: WorkScanGuideEngine[] = [];
  /** Folders to suggest as projects from Antigravity cache keys, determined once at scan start. */
  private suggest: string[] = [];
  /** Board lines waiting for inspection. */
  private readonly queue: number[] = [];
  private head = 0;
  private active = 0;
  private idleWaiters: Array<() => void> = [];
  private readonly roots: Promise<string[]>;

  constructor(
    private readonly deps: WorkScanDeps,
    private readonly bound: ReadonlySet<string>,
    private readonly onExpire: (scan: WorkScan) => void,
    /** Held by the manager so suggestions outlive the scan. */
    private readonly suggested: Suggested,
  ) {
    this.budget = new ScanBudget(
      this.controller.signal,
      () => { if (this.state === 'running') this.state = 'paused'; },
      () => { if (this.state === 'paused') this.state = 'running'; },
    );
    this.roots = temporaryRoots(deps.dataDir);
  }

  begin(): void {
    this.touch();
    this.armIdle(IDLE_MS);
    this.budget.arm();
    void this.run();
  }

  /** Update only last access time. The timer checks it and reschedules when fired. */
  touch(): void { this.touched = Date.now(); }

  private armIdle(ms: number): void {
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      const left = this.touched + IDLE_MS - Date.now();
      if (left > 0) this.armIdle(left);
      else this.onExpire(this);
    }, ms);
    this.idleTimer.unref();
  }

  continueScan(): void {
    if (this.state === 'paused') this.budget.renew();
  }

  /** Cancel without changing finished scans. Clear the timer and wake waiters. */
  cancel(): void {
    if (this.state === 'running' || this.state === 'paused') this.state = 'cancelled';
    this.controller.abort();
    this.budget.release();
    this.queue.length = 0;
    this.head = 0;
    this.notifyIdle();
  }

  /** Cancel and clear the idle timer when removing from the Map. */
  dispose(): void {
    this.cancel();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  /** Status only, with no rows and nextOffset zero. */
  status(): WorkScanView {
    return this.view([], 0, false);
  }

  /** Slice up to 200 change log entries from offset. rows.length always equals nextOffset - offset. */
  page(offset: number): WorkScanView {
    const page = this.board.page(whole(offset));
    return this.view(page.rows.map(toRow), page.end, page.more);
  }

  /** Find a row by ID for folder revalidation during execution. Return undefined if absent. */
  lineOf(rowId: string): WorkScanRow | undefined {
    const row = /^[1-9]\d{0,14}$/.test(rowId) ? this.board.lineOf(Number(rowId)) : null;
    return row ? toRow(row) : undefined;
  }

  /** Return up to 40 inspected rows outside other history, newest first from offset. rows.length always equals nextOffset - offset. */
  mainPage(offset: number): WorkScanMainView {
    const page = this.board.mainPage(whole(offset));
    const rows = page.rows.map(toRow).map((row): WorkScanMainRow => ({
      id: row.id, folder: row.folder, name: row.name, ...(row.lastAt ? { lastAt: row.lastAt } : {}),
      engines: row.engines, moveCount: row.moveCount, lairCount: row.lairCount, ...(row.branch ? { branch: row.branch } : {}),
    }));
    return { id: this.id, state: this.state, rows, nextOffset: page.end, more: page.more, total: page.total, folded: page.folded, conversations: this.conversations, ...this.board.moveTotals(), guideEngines: [...this.guides] };
  }

  private view(rows: WorkScanRow[], nextOffset: number, more: boolean): WorkScanView {
    return {
      id: this.id, state: this.state, rows, nextOffset, more, folders: this.folders, conversations: this.conversations, ...this.board.moveTotals(),
      engineStates: this.engines.map(entry => ({ ...entry })), wslNote: process.platform === 'win32', guideEngines: [...this.guides],
      ...(this.suggest.length ? { suggestFolders: [...this.suggest] } : {}),
    };
  }

  /** Take the totals of an added batch and inspect its new folders. The board remembers suggestions itself. */
  private add(batch: ScanBatch): boolean {
    this.folders = batch.folders;
    this.conversations = batch.conversations ?? this.conversations;
    for (const line of batch.fresh) this.queue.push(line);
    this.pump();
    return batch.conversations !== undefined;
  }

  private pump(): void {
    while (this.active < INSPECT_PARALLEL && this.head < this.queue.length) {
      const line = this.queue[this.head++];
      this.active++;
      void this.inspect(line).finally(() => { this.active--; this.pump(); this.notifyIdle(); });
    }
    if (this.head >= this.queue.length) { this.queue.length = 0; this.head = 0; }
  }

  private async inspect(line: number): Promise<void> {
    const folder = this.board.folderOf(line);
    let facts: ScanFacts = {};
    try {
      await this.budget.spend(1);
      const roots = await this.roots;
      facts = await inspecting(() => { this.controller.signal.throwIfAborted(); return inspectFolder(folder, roots); });
    } catch { /* Leave facts unset on cancellation or inspection failure. */ }
    if (this.controller.signal.aborted) return;
    const broad = isAbsolute(folder) && isBroadRoot(folder);
    this.board.inspected(line, facts.other, facts.branch, facts.repo, broad, this.suggested);
  }

  private settled(): Promise<void> {
    if (this.active === 0 && this.head >= this.queue.length) return Promise.resolve();
    return new Promise<void>(resolveIdle => { this.idleWaiters.push(resolveIdle); });
  }

  private notifyIdle(): void {
    if (this.active > 0 || this.head < this.queue.length) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const waiter of waiters) waiter();
  }

  private async probeInstalled(engine: EngineImportEngine): Promise<void> {
    const installed = await engineInstalled(engine);
    const status = this.engines.find(entry => entry.engine === engine);
    if (status) { status.installed = installed; status.probed = true; }
  }

  private async run(): Promise<void> {
    const signal = this.controller.signal;
    try {
      const sources = importSources(this.deps).filter((source): source is ImportSource & { engine: keyof typeof WORK_SCAN_ENGINES } => Object.hasOwn(WORK_SCAN_ENGINES, source.engine) && isPublicEngine(source.engine));
      const remaining = new Map<EngineImportEngine, number>();
      for (const source of sources) remaining.set(source.engine, (remaining.get(source.engine) ?? 0) + 1);
      const statusOf = (engine: EngineImportEngine): WorkScanEngineStatus | undefined => this.engines.find(entry => entry.engine === engine);
      const installs = Promise.all(ENGINE_ORDER.map(engine => this.probeInstalled(engine)));
      // Resolve the sensitive locations (dozens of synchronous realpath calls) before any source starts, then give the
      // loop one turn. Left to the first inspected folder, they land in the same turn as the first results and stall it.
      sensitiveFolderCheck({ reuse: true });
      await nextTurn();
      signal.throwIfAborted();
      const sink: WorkScanSink = {
        add: (engine, adds) => { if (!signal.aborted) this.add(this.board.addAll(engine, adds, this.suggested)); },
        threads: (scanner, rows) => !signal.aborted && this.add(scanner.threads(rows, this.board, this.suggested)),
      };
      const scanning = mapLimit(sources, SOURCES_PARALLEL, async source => {
        const status = statusOf(source.engine);
        try {
          await WORK_SCAN_ENGINES[source.engine]({ source, signal, budget: this.budget, sink, bound: this.bound, env: this.deps.env, dataDir: this.deps.dataDir });
        } catch (error) {
          if (isAbort(error) || signal.aborted) throw error;
          if (status) status.state = 'failed';
        }
        const rest = (remaining.get(source.engine) ?? 1) - 1;
        remaining.set(source.engine, rest);
        if (rest === 0 && status && status.state === 'scanning') status.state = 'done';
      });
      // Run guidance checks once alongside engine scans. Omit failures and discard results on cancellation.
      const guiding = scanGuides(this.deps.env, homedir(), signal).then(found => {
        if (signal.aborted) return;
        this.guides = found.engines.filter(isPublicEngine);
        this.suggest = found.folders;
        // Add suggestions already filtered for broad roots by work-scan-guides.ts.
        for (const folder of found.folders) this.suggested.remember(folder);
      }, () => undefined);
      await Promise.all([installs, scanning, guiding]);
      await this.settled();
      this.finish();
    } catch (error) {
      if (isAbort(error) || signal.aborted) return;
      for (const status of this.engines) if (status.state === 'scanning') status.state = 'failed';
      this.finish();
    }
  }

  private finish(): void {
    if (this.state === 'running' || this.state === 'paused') this.state = 'done';
    this.budget.release();
  }
}

function goneView(id: string, offset: number): WorkScanView {
  return { id, state: 'gone', rows: [], nextOffset: offset, more: false, folders: 0, conversations: 0, ...emptyMoveTotals, engineStates: [], wslNote: false, guideEngines: [] };
}

/** Manage prior work scans in an in-memory Map without persistence. */
export function createWorkScans(deps: WorkScanDeps) {
  const scans = new Map<string, WorkScan>();
  // Keep suggestions for the process lifetime across cancellation and expiry. Load the native module only when used.
  let suggested: Suggested | undefined;

  const remove = (scan: WorkScan): void => {
    scan.dispose();
    scans.delete(scan.id);
  };

  return {
    /** Start a scan. If two already exist, cancel and remove the oldest. */
    start(): WorkScanView {
      for (let oldest = scans.values().next().value; oldest && scans.size >= SCANS_MAX; oldest = scans.values().next().value) remove(oldest);
      const scan = new WorkScan(deps, boundThreadIndex(deps.sessionList(), deps.isTemporary), remove, suggested ??= createSuggested());
      scans.set(scan.id, scan);
      scan.begin();
      return scan.status();
    },
    /** Rows added or changed after offset. */
    read(id: string, offset: number): WorkScanView {
      const scan = scans.get(id);
      if (!scan) return goneView(id, offset);
      scan.touch();
      return scan.page(offset);
    },
    /** Return main rows newest first in pages of 40 with only a count for collapsed rows. */
    main(id: string, offset: number): WorkScanMainView {
      const scan = scans.get(id);
      if (!scan) return { id, state: 'gone', rows: [], nextOffset: offset, more: false, total: 0, folded: 0, conversations: 0, ...emptyMoveTotals, guideEngines: [] };
      scan.touch();
      return scan.mainPage(offset);
    },
    /** Find a row by ID, returning undefined for missing scans or rows. */
    lineOf(id: string, rowId: string): WorkScanRow | undefined {
      const scan = scans.get(id);
      if (!scan) return undefined;
      scan.touch();
      return scan.lineOf(rowId);
    },
    /** Resolve row IDs to folder paths for approval labels. Skip missing rows without refreshing scan activity. */
    folders(id: string, rowIds: string[]): string[] {
      const scan = scans.get(id);
      return scan ? rowIds.flatMap(rowId => scan.lineOf(rowId)?.folder ?? []) : [];
    },
    /** Check backend-discovered suggestions for first-run registration. Entries survive scan completion and removal for the process lifetime. */
    suggestable(folder: string): boolean {
      return suggested?.has(folder) ?? false;
    },
    /** Resume a scan paused at its budget limit. */
    continueScan(id: string): WorkScanView {
      const scan = scans.get(id);
      if (!scan) return goneView(id, 0);
      scan.touch();
      scan.continueScan();
      return scan.status();
    },
    cancel(id: string): WorkScanView {
      const scan = scans.get(id);
      if (!scan) return goneView(id, 0);
      scan.touch();
      scan.cancel();
      return scan.status();
    },
    /** Cancel all scans and clear timers. */
    dispose(): void {
      for (const scan of [...scans.values()]) remove(scan);
    },
  };
}

export type WorkScans = ReturnType<typeof createWorkScans>;
