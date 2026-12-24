// Record how each startup went: stage times, pauses, result file cleanup and sizes. Diagnostics read it; nothing is sent anywhere.
// Marks only note a time in memory. The small file is written asynchronously, after the backend is ready.
import { mkdir, readFile, rename, statfs, writeFile } from 'node:fs/promises';
import { freemem, totalmem } from 'node:os';
import { join } from 'node:path';
import { STARTUP_WATCH_MS, type StallPlace, type StartupMark, type StartupRecord, type StartupStage } from '../shared/startup-record';
import { logDirectory, logLine } from './app-log';
import { watchStalls } from './stall-watch';

const WRITE_DELAY_MS = 10_000;
/** Pauses kept for a startup after an update and for an ordinary one. */
const STALLS_AFTER_UPDATE = 60;
const STALLS_ORDINARY = 3;
const KEEP_AFTER_UPDATE = 3;
const KEEP_ORDINARY = 7;
const REQUEST_KIND = /^[a-z][a-z-]{0,59}$/;

let file = '';
let folder = '';
let current: StartupRecord | undefined;
let updating = false;
let history: StartupRecord[] = [];
let loaded: Promise<void> = Promise.resolve();
let count: (() => { chats: number; requests: number }) | undefined;
let watching = false;
let sampling = true;
let timer: NodeJS.Timeout | undefined;
let writing: Promise<void> = Promise.resolve();

let work: { kind: string; since: number } | undefined;
let longest: { kind: string; ms: number } | undefined;

function endWork(): void {
  if (!work) return;
  const ms = performance.now() - work.since;
  if (!longest || ms > longest.ms) longest = { kind: work.kind, ms };
  work = undefined;
}

function stalled(place: StallPlace, at: number, ms: number, kind?: string): void {
  if (!current) return;
  const { stalls } = current;
  stalls.count++;
  stalls.ms += ms;
  stalls.list.push({ place, at: at - current.at, ms, ...(kind ? { work: kind } : {}) });
  if (stalls.list.length > STALLS_AFTER_UPDATE) stalls.list.splice(stalls.list.reduce((low, item, i, all) => item.ms < all[low].ms ? i : low, 0), 1);
  scheduleWrite();
}

function scheduleWrite(): void {
  if (timer) return;
  timer = setTimeout(() => { timer = undefined; writing = writing.then(write).catch(error => logLine('backend', `startup record not saved: ${(error as NodeJS.ErrnoException).code ?? 'error'}`)); }, WRITE_DELAY_MS);
  timer.unref();
}

async function sample(record: StartupRecord): Promise<void> {
  Object.assign(record, count?.());
  record.memory = { ...record.memory, backend: process.memoryUsage.rss(), free: freemem(), total: totalmem() };
  const disk = await statfs(folder).catch(() => undefined);
  if (disk) record.diskFree = disk.bavail * disk.bsize;
}

async function write(): Promise<void> {
  if (!current) return;
  await loaded;
  if (sampling) {
    sampling = watching;
    await sample(current);
  }
  const all = [shown(current), ...history];
  const kept = [...all.filter(item => item.afterUpdate).slice(0, KEEP_AFTER_UPDATE), ...all.filter(item => !item.afterUpdate).slice(0, KEEP_ORDINARY)];
  await mkdir(logDirectory(folder), { recursive: true, mode: 0o700 });
  await writeFile(`${file}.tmp`, JSON.stringify(kept.sort((a, b) => b.at - a.at)), { mode: 0o600 });
  await rename(`${file}.tmp`, file);
}

/** The record as saved and reported. An ordinary startup keeps only its longest pauses. */
function shown(record: StartupRecord): StartupRecord {
  const previous = history[0]?.version;
  const afterUpdate = updating || Boolean(record.format) || (previous !== undefined && previous !== record.version);
  const list = afterUpdate ? record.stalls.list : [...record.stalls.list].sort((a, b) => b.ms - a.ms).slice(0, STALLS_ORDINARY);
  return { ...record, afterUpdate, ...(afterUpdate && previous !== undefined ? { previous } : {}), stalls: { ...record.stalls, list: [...list].sort((a, b) => a.at - b.at) } };
}

export const startupRecord = {
  /** `clock` is "process start:app code start" in epoch milliseconds. Without it (the backend restarted alone) only earlier records are read. */
  begin(directory: string, clock: string | undefined, version: string, afterUpdate: boolean): void {
    folder = directory;
    file = join(logDirectory(directory), 'startup.json');
    updating = afterUpdate;
    loaded = readFile(file, 'utf8').then(text => {
      const saved: unknown = JSON.parse(text);
      if (Array.isArray(saved)) history = saved.filter((item): item is StartupRecord => typeof item?.at === 'number' && typeof item.version === 'string' && Array.isArray(item.stalls?.list) && Boolean(item.stages));
    }).catch(() => undefined); // Missing or damaged: start over.
    const [at, code] = (clock ?? '').split(':').map(Number);
    if (at > 0 && code >= at) current = { at, version, afterUpdate, appCode: code - at, backend: Date.now() - at, stages: {}, stalls: { count: 0, ms: 0, list: [] } };
  },
  /** A stage begins, which ends the one before it. */
  stage(name: StartupStage): void {
    if (!current) return;
    current.stages[name] = Date.now() - current.at;
    if (name !== 'ready') return;
    watching = true;
    watchStalls(STARTUP_WATCH_MS, (at, ms) => {
      endWork();
      stalled('backend', at, ms, longest && longest.ms >= ms / 2 ? longest.kind : undefined);
    }, () => { watching = false; scheduleWrite(); }, () => { longest = undefined; });
    scheduleWrite();
  },
  format(from: number, to: number): void {
    if (current && from > 0 && from < to) current.format = { from, to };
  },
  /** A request starts running. Its own code runs at least until the event loop turns. */
  working(kind: unknown): void {
    if (!watching || typeof kind !== 'string' || !REQUEST_KIND.test(kind)) return;
    endWork();
    work = { kind, since: performance.now() };
    setImmediate(endWork);
  },
  cleanupStarted(files: number): void {
    if (!current || current.cleanup) return;
    current.cleanup = { start: Date.now() - current.at, files };
    scheduleWrite();
  },
  cleanupEnded(matched: number): void {
    if (!current?.cleanup || current.cleanup.end !== undefined) return;
    Object.assign(current.cleanup, { end: Date.now() - current.at, matched });
    scheduleWrite();
  },
  /** How to count conversations and requests without reading them. */
  countWith(counter: () => { chats: number; requests: number }): void { count = counter; },
  /** Newest first. The first one is this run unless the backend restarted alone. */
  list(): StartupRecord[] { return current ? [shown({ ...current, ...count?.() }), ...history] : history; },
};

/** Take a startup mark from the desktop. Other messages are ignored. */
export function acceptStartupMark(message: unknown): void {
  if ((message as { kind?: unknown } | null)?.kind !== 'startup-mark') return;
  const mark = (message as { mark: StartupMark }).mark;
  if (!current) return;
  if (mark.name === 'stall') stalled(mark.place, mark.at, mark.ms);
  else if (mark.name === 'memory') current.memory = { backend: 0, free: 0, total: 0, ...current.memory, app: mark.bytes };
  else current[mark.name === 'first-paint' ? 'firstPaint' : 'inputReady'] = mark.at - current.at;
  if (watching) scheduleWrite();
}
