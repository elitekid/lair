// Store explicit engine executable paths.
// Load engine-paths.json from the backend data directory into memory at startup for synchronous lookups such as findWindowsCodex.
// This file lives outside SQLite and history backups. Ignore machine-specific settings if the platform or home differs.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { ENGINE_IDS, type EngineId } from '../shared/contracts';
import { ENGINE_PATH_MAX } from './input-limits';

const FILE_NAME = 'engine-paths.json';

interface StoredFile {
  version: 1;
  platform: NodeJS.Platform;
  home: string;
  paths: Partial<Record<EngineId, string>>;
}

let directory: string | undefined;
let paths: Partial<Record<EngineId, string>> = {};
/** Serialize writes across engines to prevent concurrent writes to the shared temporary and destination files. */
let writeTail: Promise<void> = Promise.resolve();
const locks = new Map<EngineId, Promise<unknown>>();

export function usableEnginePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= ENGINE_PATH_MAX && isAbsolute(value);
}

/** Load once at startup. Use automatic discovery if missing, corrupt or from a different platform or home. */
export function initEnginePaths(dataDirectory: string): void {
  directory = dataDirectory;
  paths = {};
  try {
    const parsed = JSON.parse(readFileSync(join(dataDirectory, FILE_NAME), 'utf8')) as Partial<StoredFile> | null;
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return;
    if (parsed.platform !== process.platform || parsed.home !== homedir()) return;
    const record = parsed.paths;
    if (!record || typeof record !== 'object' || Array.isArray(record)) return;
    for (const id of ENGINE_IDS) {
      const value = (record as Record<string, unknown>)[id];
      if (usableEnginePath(value)) paths[id] = value;
    }
  } catch { /* Fall back to discovery if missing or corrupt. */ }
}

/** Saved override as selected, without resolving links. Undefined if absent. */
export function getEnginePath(engine: EngineId): string | undefined {
  return paths[engine];
}

/**
 * Settings write failed. Show only a short cause (error code and brief English description). Omit raw filesystem errors containing paths or temporary filenames.
 * The caller rejects with 'write-failed' and keeps the previous setting.
 */
export class EnginePathWriteError extends Error {
  constructor(readonly cause: string) { super(`엔진 경로 설정 파일을 쓰지 못했어. ${cause}`); this.name = 'EnginePathWriteError'; }
}

function writeCause(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const head = error instanceof Error ? /^([A-Z0-9_]+: [^,]+)/.exec(error.message)?.[1] : undefined;
  return head ?? (typeof code === 'string' ? code : 'unknown error');
}

async function persist(): Promise<void> {
  if (!directory) throw new EnginePathWriteError('data folder is not set');
  const target = join(directory, FILE_NAME);
  const body: StoredFile = { version: 1, platform: process.platform, home: homedir(), paths };
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    if (process.platform !== 'win32') await chmod(temp, 0o600).catch(() => undefined);
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw new EnginePathWriteError(writeCause(error));
  }
}

/**
 * Save a path string or clear it with null. On write failure restore the previous in-memory value and throw EnginePathWriteError.
 * Call inside withEnginePathLock to keep validation and saving atomic.
 */
export async function setEnginePath(engine: EngineId, path: string | null): Promise<void> {
  if (path !== null && !usableEnginePath(path)) throw new Error('엔진 실행 파일 경로 모양이 올바르지 않아.');
  const before = paths[engine];
  if (path === null) delete paths[engine]; else paths[engine] = path;
  const turn = writeTail.then(persist);
  writeTail = turn.catch(() => undefined);
  try { await turn; }
  catch (error) {
    if (before === undefined) delete paths[engine]; else paths[engine] = before;
    throw error;
  }
}

/** Serialize validation and saving per engine. Different engines proceed independently. */
export function withEnginePathLock<T>(engine: EngineId, run: () => Promise<T>): Promise<T> {
  const previous = locks.get(engine) ?? Promise.resolve();
  const mine = previous.then(run, run);
  const tail = mine.catch(() => undefined);
  locks.set(engine, tail);
  void tail.then(() => { if (locks.get(engine) === tail) locks.delete(engine); });
  return mine;
}
