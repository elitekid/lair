// Engine scanners for prior work in agy, claude, codex, grok, opencode and qwen.
// Read history asynchronously and send folder counts to sink. work-scan.ts handles merging, budgets and lifetime.
import { lstat, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { EngineImportEngine } from '../../shared/engine-import';
import {
  makeCodexRunDeps, scanCodexPages, readSmallJson, readOpencodeRows, readAgyRows, EngineImportError, IMPORT_LIMITS,
  isoOf, mapLimit, readRollout, plainDir, plainFileIn, readEdge, record, str, validThread,
  type ImportSource, type OpencodeRow,
} from '../engine-import';

/** Per-folder counts sent to sink. A folder may appear repeatedly. */
export interface WorkScanAdd {
  folder: string;
  engine: EngineImportEngine;
  count: number;
  moveCount: number;
  approx: boolean;
  /** Count already bound to Lair conversations. */
  lair: number;
  /** Count classified as opened by a person. */
  human: number;
  lastMs?: number;
}

export interface WorkScanSink { add(entry: WorkScanAdd): void }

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

/** Recent sample headers to read per folder. */
const SAMPLE_NEWEST = 8;
/** Overall Codex app server scan timeout. */
const CODEX_SCAN_MS = 120_000;
/** Error codes triggering file fallback when the app server is unavailable. */
const CODEX_FALLBACK_CODES: ReadonlySet<string> = new Set(['engine-missing', 'codex-unsupported', 'read-failed']);

const isAbort = (error: unknown): boolean => (error as Error | undefined)?.name === 'AbortError';

interface Sample { cwd?: string; human: boolean; linked: boolean; mtimeMs: number }
interface Stamped { name: string; mtimeMs: number }

/** Insert into a short list retaining only the max most recent entries by mtime. */
function keepNewest<T extends { mtimeMs: number }>(list: T[], item: T, max: number): void {
  list.push(item);
  list.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (list.length > max) list.length = max;
}

/** Split total proportionally by weights. Round shares and assign the remainder last to preserve total. */
function shareOut(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((acc, weight) => acc + weight, 0);
  const out: number[] = [];
  let given = 0;
  weights.forEach((weight, index) => {
    const part = index === weights.length - 1 ? total - given : Math.min(total - given, Math.round(total * weight / sum));
    out.push(part);
    given += part;
  });
  return out;
}

/**
 * Keep each known cwd and binding together. Only distribute entries with unknown cwd by sample weight.
 * Without any cwd send everything to fallbackFolder. The scan groups nonabsolute paths under unknown.
 */
function addSampled(
  context: ScanContext, fallbackFolder: string, total: number, lairTotal: number, samples: readonly Sample[], approx: boolean,
): void {
  const groups = new Map<string, { samples: number; linked: number; human: number; lastMs: number }>();
  let unknownLinked = lairTotal;
  let unknownFree = total - lairTotal;
  for (const sample of samples) {
    if (sample.cwd === undefined) continue;
    const group = groups.get(sample.cwd) ?? { samples: 0, linked: 0, human: 0, lastMs: 0 };
    group.samples++;
    if (sample.linked) { group.linked++; unknownLinked--; }
    else unknownFree--;
    if (sample.human) group.human++;
    group.lastMs = Math.max(group.lastMs, sample.mtimeMs);
    groups.set(sample.cwd, group);
  }
  const engine = context.source.engine;
  if (groups.size === 0) {
    const newest = samples.reduce((acc, sample) => Math.max(acc, sample.mtimeMs), 0);
    context.sink.add({ folder: fallbackFolder, engine, count: total, moveCount: total - lairTotal, approx, lair: lairTotal, human: samples.filter(sample => sample.human).length, ...(newest > 0 ? { lastMs: newest } : {}) });
    return;
  }
  const entries = [...groups];
  const weights = entries.map(([, group]) => group.samples);
  const free = shareOut(unknownFree, weights);
  const linked = shareOut(unknownLinked, weights);
  entries.forEach(([folder, group], index) => {
    const lair = group.linked + linked[index];
    const moveCount = group.samples - group.linked + free[index];
    context.sink.add({ folder, engine, count: moveCount + lair, moveCount, approx, lair, human: group.human, lastMs: group.lastMs });
  });
}

/** List direct non-symlink folders under root by descending mtime. Charge one lstat per folder. */
async function newestFolders(root: string, context: ScanContext): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const dirs = entries.filter(entry => entry.isDirectory());
  const stamped = await mapLimit(dirs, IMPORT_LIMITS.parallel, async (entry): Promise<Stamped> => {
    context.signal.throwIfAborted();
    await context.budget.spend(1);
    const info = await lstat(join(root, entry.name)).catch(() => undefined);
    return { name: entry.name, mtimeMs: info?.mtimeMs ?? 0 };
  });
  stamped.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return stamped.map(entry => entry.name);
}

/** Encoded names can collide. Split folders using cwd from recent Claude and Qwen sample headers. */
async function scanProjectFiles(context: ScanContext, engine: 'claude' | 'qwen'): Promise<void> {
  const subPath = engine === 'qwen' ? ['chats'] : [];
  const { source, signal, budget, bound } = context;
  const root = join(source.home, 'projects');
  if (!await plainDir(root)) return;
  const homeReal = await realpath(source.home).catch(() => undefined);
  if (!homeReal) return;
  await mapLimit(await newestFolders(root, context), IMPORT_LIMITS.parallel, async name => {
    signal.throwIfAborted();
    const dir = join(root, name, ...subPath);
    const files = (await readdir(dir).catch(() => [] as string[])).filter(file => file.endsWith('.jsonl') && validThread(file.slice(0, -6)));
    if (files.length === 0) return;
    let total = 0;
    let lair = 0;
    const newest: Array<{ path: string; mtimeMs: number; linked: boolean }> = [];
    await mapLimit(files, IMPORT_LIMITS.parallel, async file => {
      signal.throwIfAborted();
      await budget.spend(1);
      const path = join(dir, file);
      const info = await lstat(path).catch(() => undefined);
      if (!info?.isFile()) return;
      total++;
      const linked = bound.has(`${source.engine}:${file.slice(0, -6)}`);
      if (linked) lair++;
      keepNewest(newest, { path, mtimeMs: info.mtimeMs, linked }, SAMPLE_NEWEST);
    });
    if (total === 0) return;
    const samples: Sample[] = [];
    for (const item of newest) {
      signal.throwIfAborted();
      try {
        const info = await plainFileIn(homeReal, item.path);
        if (!info) continue;
        const head = await readEdge(engine, item.path, info.identity);
        const human = engine === 'claude' ? !head.entrypoint?.startsWith('sdk') : head.title !== undefined;
        samples.push({ ...(head.cwd !== undefined ? { cwd: head.cwd } : {}), human, linked: item.linked, mtimeMs: item.mtimeMs });
      } catch { /* Skip unreadable files. */ }
    }
    addSampled(context, name, total, lair, samples, true);
  });
}

interface CodexTally { count: number; moveCount: number; lair: number; human: number; lastMs: number }

function tally(map: Map<string, CodexTally>, folder: string, linked: boolean, originator: string | undefined, source: unknown, lastMs: number | undefined): void {
  const entry = map.get(folder) ?? { count: 0, moveCount: 0, lair: 0, human: 0, lastMs: 0 };
  // Match the Codex listing's origin flag even after the Lair session is gone.
  const fromLair = originator?.startsWith('lair');
  entry.count++;
  if (linked) entry.lair++;
  else if (!fromLair) entry.moveCount++;
  if (!fromLair && source !== 'exec' && (source === undefined || typeof source === 'string')) entry.human++;
  entry.lastMs = Math.max(entry.lastMs, lastMs ?? 0);
  map.set(folder, entry);
}

function flush(context: ScanContext, map: Map<string, CodexTally>): void {
  for (const [folder, entry] of map) {
    context.sink.add({ folder, engine: 'codex', count: entry.count, moveCount: entry.moveCount, approx: false, lair: entry.lair, human: entry.human, ...(entry.lastMs > 0 ? { lastMs: entry.lastMs } : {}) });
  }
}

/** Scan thread/list to completion. Send each page to sink and notify onAdded so fallback cannot double-count partial results. */
async function scanCodexServer(context: ScanContext, onAdded: () => void): Promise<void> {
  const { source, signal, bound } = context;
  const codex = await makeCodexRunDeps(source, context.dataDir);
  await scanCodexPages({ codex, signal, timeoutMs: CODEX_SCAN_MS }, data => {
    // Skip budget.spend here. The CODEX_SCAN_MS timer continues during budget waits, so waiting for user input
    // could cause timeout before resumption. Only CODEX_SCAN_MS limits app server scanning. Timeout marks this engine failed.
    const folders = new Map<string, CodexTally>();
    for (const raw of data) {
      const thread = record(raw);
      const id = str(thread?.id);
      const cwd = str(thread?.cwd);
      if (!thread || thread.ephemeral === true || !id || !validThread(id) || !cwd) continue;
      const updated = isoOf(thread.updatedAt);
      tally(folders, cwd, bound.has(`codex:${id}`), str(thread.originator), thread.source, updated ? Date.parse(updated) : undefined);
    }
    if (folders.size > 0) { flush(context, folders); onAdded(); }
  });
}

/** Extract a string field near the start of the first rollout line, matching findCodexSession in engine-terminal.ts. */
function headField(head: string, key: string): string | undefined {
  const match = new RegExp(`"${key}":("(?:[^"\\\\]|\\\\.)*")`).exec(head);
  try { return match ? JSON.parse(match[1]) as string : undefined; } catch { return undefined; }
}

/** Without the app server, visit home/sessions/YYYY/MM/DD/*.jsonl newest date first and read first lines only. */
async function scanCodexFiles(context: ScanContext): Promise<void> {
  const { source, signal, budget, bound } = context;
  const names = async (dir: string, pattern: RegExp): Promise<string[]> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    return entries.filter(entry => entry.isDirectory() && pattern.test(entry.name)).map(entry => entry.name).sort().reverse();
  };
  const root = join(source.home, 'sessions');
  if (!await plainDir(root)) return;
  for (const year of await names(root, /^\d{4}$/)) {
    for (const month of await names(join(root, year), /^\d{2}$/)) {
      for (const day of await names(join(root, year, month), /^\d{2}$/)) {
        signal.throwIfAborted();
        const dir = join(root, year, month, day);
        const files = (await readdir(dir).catch(() => [] as string[])).filter(file => file.endsWith('.jsonl'));
        const folders = new Map<string, CodexTally>();
        await mapLimit(files, IMPORT_LIMITS.parallel, async file => {
          signal.throwIfAborted();
          await budget.spend(1);
          try {
            const path = join(dir, file);
            const { sample: head, mtimeMs } = await readRollout(path, signal);
            if (!head || mtimeMs === undefined) return;
            const id = headField(head, 'id');
            const cwd = headField(head, 'cwd');
            if (!/"type":"session_meta"/.test(head) || !id || !validThread(id) || !cwd) return;
            // headField extracts strings only. Pass object sources ("source":{) as objects to match app server automation detection. Missing sources imply human activity.
            const sourceValue = /"source":\s*\{/.test(head) ? {} : headField(head, 'source');
            tally(folders, cwd, bound.has(`codex:${id}`), headField(head, 'originator'), sourceValue, mtimeMs);
          } catch (error) { if (isAbort(error)) throw error; /* Skip unreadable files. */ }
        });
        flush(context, folders);
      }
    }
  }
}

/** Scan Codex via thread/list. Fall back to files only if the server is unavailable before any additions. */
async function scanCodex(context: ScanContext): Promise<void> {
  let added = false;
  try {
    await scanCodexServer(context, () => { added = true; });
  } catch (error) {
    if (isAbort(error) || added || !(error instanceof EngineImportError) || !CODEX_FALLBACK_CODES.has(error.code)) throw error;
    await scanCodexFiles(context);
  }
}

/** Grok uses <home>/sessions/<encodeURIComponent(folder)>/<id>/summary.json. Folder names encode cwd. Split by sampled summary info.cwd. */
async function scanGrok(context: ScanContext): Promise<void> {
  const { source, signal, budget, bound } = context;
  const root = join(source.home, 'sessions');
  if (!await plainDir(root)) return;
  const homeReal = await realpath(source.home).catch(() => undefined);
  if (!homeReal) return;
  await mapLimit(await newestFolders(root, context), IMPORT_LIMITS.parallel, async name => {
    signal.throwIfAborted();
    let decoded = name;
    try { decoded = decodeURIComponent(name); } catch { /* Keep undecodable names unchanged for unknown classification. */ }
    const dir = join(root, name);
    const threads = (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory() && validThread(entry.name));
    let total = 0;
    let lair = 0;
    const newest: Array<{ path: string; mtimeMs: number; linked: boolean }> = [];
    await mapLimit(threads, IMPORT_LIMITS.parallel, async entry => {
      signal.throwIfAborted();
      await budget.spend(1);
      const path = join(dir, entry.name, 'summary.json');
      const info = await lstat(path).catch(() => undefined);
      if (!info?.isFile()) return;
      total++;
      const linked = bound.has(`grok:${entry.name}`);
      if (linked) lair++;
      keepNewest(newest, { path, mtimeMs: info.mtimeMs, linked }, SAMPLE_NEWEST);
    });
    if (total === 0) return;
    const samples: Sample[] = [];
    for (const item of newest) {
      signal.throwIfAborted();
      const summary = await readSmallJson(homeReal, item.path);
      if (summary) samples.push({ cwd: str(record(summary.info)?.cwd) ?? decoded, human: true, linked: item.linked, mtimeMs: item.mtimeMs });
    }
    addSampled(context, decoded, total, lair, samples, total > samples.length);
  });
}

/** Read OpenCode opencode.db once in read-only mode. Count nonempty root rows as human (human = count) and charge rows read to the budget. */
/** Group conversation rows from one engine database into folder counts. */
async function scanRows(context: ScanContext, engine: 'agy' | 'opencode', read: Promise<OpencodeRow[]>): Promise<void> {
  const { signal, budget, bound } = context;
  const rows = await read;
  signal.throwIfAborted();
  if (rows.length === 0) return;
  await budget.spend(rows.length);
  const folders = new Map<string, { count: number; lair: number; lastMs: number }>();
  for (const row of rows) {
    const entry = folders.get(row.directory) ?? { count: 0, lair: 0, lastMs: 0 };
    entry.count++;
    if (bound.has(`${engine}:${row.id}`)) entry.lair++;
    entry.lastMs = Math.max(entry.lastMs, row.updatedMs);
    folders.set(row.directory, entry);
  }
  for (const [folder, entry] of folders) {
    context.sink.add({ folder, engine, count: entry.count, moveCount: entry.count - entry.lair, approx: false, lair: entry.lair, human: entry.count, ...(entry.lastMs > 0 ? { lastMs: entry.lastMs } : {}) });
  }
}

/** Scanner functions by engine. */
export const WORK_SCAN_ENGINES: Record<EngineImportEngine, ScanFn> = {
  agy: context => scanRows(context, 'agy', readAgyRows(context.source.home, context.signal)),
  claude: context => scanProjectFiles(context, 'claude'),
  codex: scanCodex,
  grok: scanGrok,
  opencode: context => scanRows(context, 'opencode', readOpencodeRows(context.source.home, context.env, context.signal)),
  qwen: context => scanProjectFiles(context, 'qwen'),
};
