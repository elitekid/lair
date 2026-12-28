// Store explicit engine executable paths.
// Load engine-paths.json from the backend data directory into memory at startup for synchronous lookups such as findWindowsCodex.
// This file lives outside SQLite and history backups. Ignore machine-specific settings if the platform or home differs.
import { homedir } from 'node:os';
import { getSystemErrorMap } from 'node:util';
import { ENGINE_IDS, type EngineId } from '../shared/contracts';
import { processes } from './process-native';

interface StoredFile {
  version: 1;
  platform: NodeJS.Platform;
  home: string;
  paths: Partial<Record<EngineId, string>>;
}

let directory: string | undefined;
let paths: Partial<Record<EngineId, string>> = {};
/** The saved file exists but was not read in full, so writing would drop what it holds. */
let blocked = false;
/** Serialize writes across engines to prevent concurrent writes to the shared temporary and destination files. */
let writeTail: Promise<void> = Promise.resolve();
const locks = new Map<EngineId, Promise<unknown>>();

export function usableEnginePath(value: unknown): value is string {
  return typeof value === 'string' && !processes().engineProbe('path', '', value, '', false, '').reason;
}

/** Load once at startup. Use automatic discovery if missing, unreadable or from a different platform or home. An unreadable file is not replaced. */
export function initEnginePaths(dataDirectory: string): void {
  directory = dataDirectory;
  const read = processes().enginePathsRead(dataDirectory, process.platform, homedir(), ENGINE_IDS);
  blocked = read.blocked;
  const { entries } = read;
  paths = {};
  for (let i = 0; i < entries.length; i += 2) paths[entries[i] as EngineId] = entries[i + 1];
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
  /** No cause means the saved file was not read, so it was left as is. */
  constructor(readonly cause?: string) { super(`엔진 경로 설정 파일을 쓰지 못했어. ${cause ?? 'engine-paths.json'}`); this.name = 'EnginePathWriteError'; }
}

function writeCause(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const head = error instanceof Error ? /^([A-Z0-9_]+: [^,]+)/.exec(error.message)?.[1] : undefined;
  return head ?? (typeof code === 'string' ? code : 'unknown error');
}

async function persist(): Promise<void> {
  if (!directory) throw new EnginePathWriteError('data folder is not set');
  if (blocked) throw new EnginePathWriteError();
  const body: StoredFile = { version: 1, platform: process.platform, home: homedir(), paths };
  try {
    const result = await processes().enginePathsWrite(directory, `${JSON.stringify(body, null, 2)}\n`);
    if (result.code) {
      const errors = getSystemErrorMap();
      const error = result.name ? [...errors.values()].find(([name]) => name === result.name) : errors.get(-result.os);
      const [name, message] = error ?? [result.name || 'EIO', 'unknown error'];
      throw new Error(`${name}: ${message}`);
    }
  } catch (error) {
    throw new EnginePathWriteError(writeCause(error));
  }
}

/**
 * Save a path string or clear it with null. On write failure restore the previous in-memory value and throw EnginePathWriteError.
 * Call inside withEnginePathLock to keep validation and saving atomic.
 */
export async function setEnginePath(engine: EngineId, path: string | null): Promise<void> {
  if (path !== null && !usableEnginePath(path)) throw new Error('엔진 실행 파일 경로 형식이 올바르지 않습니다.');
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
