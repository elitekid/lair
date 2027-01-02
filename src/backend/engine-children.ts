// Child counts and installation locks for engine executables.
// Allow post-install verification only in its own async context. Count engine terminals until the corresponding run ID is confirmed closed.
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, type ChildProcess, type ChildProcessByStdio, type SpawnOptions, type SpawnOptionsWithStdioTuple, type StdioNull, type StdioPipe } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { ENGINE_LABELS, type AcpEngineId, type EngineId } from '../shared/contracts';
import { isAcpEngine } from '../logic/engines';
import { engineHasLeftoverInstall } from './engine-install';
import { processes } from './process-native';
import { wire, WireError } from '../shared/i18n/wire';
import { engineText, type InstructionLanguage } from '../shared/engine-text';
import { SERVICE_ENGINE_TEXT } from '../shared/engine-text-service';
import { EngineProcess, type EngineHandle } from './engine-process';
import { recordEngineRoot } from './system-resources/owners';

const counts: Record<EngineId, number> = { codex: 0, claude: 0, grok: 0, opencode: 0, kiro: 0, qwen: 0, agy: 0, gemini: 0, copilot: 0, cursor: 0 };
const generation: Record<EngineId, number> = { codex: 0, claude: 0, grok: 0, opencode: 0, kiro: 0, qwen: 0, agy: 0, gemini: 0, copilot: 0, cursor: 0 };
// Check per-engine lock values only. On release retain keys and clear only job IDs and reservation flags.
const installJob: Partial<Record<EngineId, string>> = {};
/** Update job ID if an update owns the installation lock. */
const updateJob: Partial<Record<EngineId, string>> = {};
/** Prevent duplicate updates from reservation through waiting, execution and final checks. Queue new runs only during actual execution with updateJob, never during reservation waits. */
const updateReserved: Partial<Record<EngineId, true>> = {};
const childListeners = new Set<(engine: EngineId) => void>();
const installCheckContext = new AsyncLocalStorage<EngineId>();
/** Count live engine terminal runs per ID until that specific run is confirmed closed. */
const terminalHolds = new Map<string, { engine: EngineId; runs: Set<number> }>();

export function terminalLive(sessionId: string): boolean {
  return terminalHolds.has(sessionId);
}

let terminalRun = 0;

/** Installation or update rejection for the model in the conversation's instruction language. Default to ko for message comparison in service.ts. */
export function installingMessage(engine: EngineId, language: InstructionLanguage = 'ko'): string {
  const entry = updateReserved[engine] || updateJob[engine] ? SERVICE_ENGINE_TEXT.engineUpdating : SERVICE_ENGINE_TEXT.engineInstalling;
  return engineText(entry, language)(ENGINE_LABELS[engine]);
}

/** Use installingMessage unchanged and the lowercase engine-installing code for UI handling. */
export function installingError(engine: EngineId): WireError {
  const updating = Boolean(updateReserved[engine] || updateJob[engine]);
  const text = wire(updating ? 'wireEngine.busy.updating' : 'wireEngine.busy.installing', { name: ENGINE_LABELS[engine] });
  return new WireError(text, installingMessage(engine), 'engine-installing');
}

export function engineChildCount(engine: EngineId): number {
  return counts[engine];
}

/** Split child counts into request processes and open engine terminals. */
export function engineChildCounts(engine: EngineId): { requests: number; terminals: number } {
  let terminals = 0;
  for (const held of terminalHolds.values()) if (held.engine === engine) terminals += held.runs.size;
  return { requests: Math.max(0, counts[engine] - terminals), terminals };
}

/** Subscribe to per-engine child count changes. Return an unsubscribe function and ignore listener exceptions. */
export function onEngineChildrenChange(listener: (engine: EngineId) => void): () => void {
  childListeners.add(listener);
  return () => { childListeners.delete(listener); };
}

function notifyChildren(engine: EngineId): void {
  for (const listener of [...childListeners]) {
    try { listener(engine); } catch { /* Listener failures must not interrupt counting. */ }
  }
}

/** An installation or update holds the lock. */
export function engineLocked(engine: EngineId): boolean {
  return Boolean(installJob[engine]) || Boolean(updateReserved[engine]);
}

/** Only installation holds the lock. Even active updates queue submissions instead of rejecting them. */
export function engineInstallOnlyJob(engine: EngineId): string | undefined {
  return updateJob[engine] ? undefined : installJob[engine];
}

export function engineUpdateReserved(engine: EngineId): boolean {
  return Boolean(updateReserved[engine]);
}

/** True from update lock acquisition through completion, excluding reservation waits. */
export function engineUpdateRunning(engine: EngineId): boolean {
  return Boolean(updateJob[engine]);
}

/** Reserve an update without awaiting. Return false if already reserved or running. */
export function reserveEngineUpdate(engine: EngineId): boolean {
  if (updateReserved[engine]) return false;
  updateReserved[engine] = true;
  return true;
}

export function releaseEngineUpdate(engine: EngineId): void {
  updateReserved[engine] = undefined;
}

/**
 * Check for zero children and acquire the run lock without awaiting. Return false without locking if children, another installation or leftover processes exist.
 * On success advance the generation and mark the lock as owned by the update.
 */
export function beginEngineUpdateIfIdle(engine: EngineId, jobId: string): boolean {
  if (counts[engine] > 0 || installJob[engine] || engineHasLeftoverInstall(engine)) return false;
  beginEngineInstall(engine, jobId);
  updateJob[engine] = jobId;
  return true;
}

export function engineGeneration(engine: EngineId): number {
  return generation[engine];
}

export function engineInstallJob(engine: EngineId): string | undefined {
  return installJob[engine];
}

/** Start installation and advance the generation to discard late results from earlier status checks. */
export function beginEngineInstall(engine: EngineId, jobId: string): void {
  installJob[engine] = jobId;
  generation[engine] += 1;
}

// Across consecutive engine refreshes, reuse only the native verdict for the immediately preceding ownership relation.
let lastRelease: { owner: number; updateOwner: number; mask: number } | undefined;

export function endEngineInstall(engine: EngineId, jobId: string): void {
  // Within this call, installation is 1 and a separate update is 2. Share only matching IDs without hashing strings.
  const install = installJob[engine];
  const update = updateJob[engine];
  const api = processes();
  const updateOwner = update === undefined ? 0 : update === install ? 1 : 2;
  const owner = jobId === install ? 1 : jobId === update ? 2 : -1;
  if (!lastRelease || lastRelease.owner !== owner || lastRelease.updateOwner !== updateOwner) {
    lastRelease = { owner, updateOwner, mask: api.updateRelease(owner, updateOwner) };
  }
  const release = lastRelease.mask;
  if (release & 1) installJob[engine] = undefined;
  if (release & 2) updateJob[engine] = undefined;
}

/** Only the final installation status check may launch this engine executable. Reject other checks for the same engine. */
export function allowInstallCheck<T>(engine: EngineId, run: () => Promise<T>): Promise<T> {
  return installCheckContext.run(engine, run);
}

export function assertEngineFree(engine: EngineId): void {
  if (installCheckContext.getStore() === engine) return;
  if (installJob[engine] || engineHasLeftoverInstall(engine)) throw installingError(engine);
}

/** Reject new terminals and engine runs during active updates. Allow them during reservation waits. Open terminals count as children and delay updates. */
export function assertEngineOpenable(engine: EngineId): void {
  assertEngineFree(engine);
  if (updateJob[engine] && installCheckContext.getStore() !== engine) throw installingError(engine);
}

/**
 * Count engine terminals as children. Increment the ID on each launch and count only that ID.
 * Reject opening during installation. Keep counting until that run is confirmed closed.
 */
export function holdEngineTerminal(sessionId: string, engine: EngineId): { run: number } {
  const run = ++terminalRun;
  assertEngineOpenable(engine);
  const existing = terminalHolds.get(sessionId);
  if (existing && existing.engine !== engine) releaseEngineTerminal(sessionId);
  const slot = terminalHolds.get(sessionId) ?? { engine, runs: new Set<number>() };
  slot.engine = engine;
  slot.runs.add(run);
  terminalHolds.set(sessionId, slot);
  counts[engine] += 1;
  notifyChildren(engine);
  return { run };
}

/**
 * Decrement terminal counts only for the specified run if supplied, ignoring late exits after reopening.
 * Without run, remove all remaining runs for the conversation.
 */
export function releaseEngineTerminal(sessionId: string, run?: number): void {
  const held = terminalHolds.get(sessionId);
  if (!held) return;
  if (run === undefined) {
    counts[held.engine] -= held.runs.size;
    terminalHolds.delete(sessionId);
    notifyChildren(held.engine);
    return;
  }
  if (!held.runs.delete(run)) return;
  counts[held.engine] -= 1;
  if (held.runs.size === 0) terminalHolds.delete(sessionId);
  notifyChildren(held.engine);
}

export function trackEngineProcess(engine: EngineId, child: Pick<EngineHandle, 'once' | 'off'>): void {
  counts[engine] += 1;
  notifyChildren(engine);
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    child.off('close', finish);
    child.off('error', finish);
    counts[engine] -= 1;
    notifyChildren(engine);
  };
  child.once('close', finish);
  child.once('error', finish);
}

/** Central launch point for engine executables. Reject during installation and decrement only after exit. Narrow stdio tuples as spawn does. */
export function spawnEngine(
  engine: EngineId, command: string, args: readonly string[],
  options: SpawnOptionsWithStdioTuple<StdioPipe, StdioPipe, StdioPipe>,
): ChildProcessByStdio<Writable, Readable, Readable>;
export function spawnEngine(
  engine: EngineId, command: string, args: readonly string[],
  options: SpawnOptionsWithStdioTuple<StdioPipe, StdioPipe, StdioNull>,
): ChildProcessByStdio<Writable, Readable, null>;
export function spawnEngine(
  engine: EngineId, command: string, args: readonly string[],
  options: SpawnOptionsWithStdioTuple<StdioNull, StdioPipe, StdioPipe>,
): ChildProcessByStdio<null, Readable, Readable>;
export function spawnEngine(engine: EngineId, command: string, args: readonly string[], options: SpawnOptions): ChildProcess;
export function spawnEngine(engine: EngineId, command: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  return launchEngine(engine, command, args, options, (file, argv) => spawn(file, argv, options));
}

export function spawnEngineProcess(
  engine: AcpEngineId | 'grok' | 'agy', command: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv },
): EngineProcess {
  return launchEngine(engine, command, args, { ...options, detached: true }, (file, argv) =>
    new EngineProcess(file, argv, options.cwd, options.env, engine !== 'agy', isAcpEngine(engine) ? 3_000 : 1_500));
}

function launchEngine<T extends Pick<EngineHandle, 'pid' | 'once' | 'off'>>(
  engine: EngineId, command: string, args: readonly string[], options: Pick<SpawnOptions, 'env' | 'detached'>,
  start: (file: string, argv: string[]) => T,
): T {
  assertEngineFree(engine);
  let file = command; let actualArgs = [...args];
  if (process.platform === 'win32' && isAcpEngine(engine) && /\.[cm]?js$/i.test(command)) {
    const env = options.env ?? process.env;
    const folders = [[dirname(command)], (env.PATH ?? env.Path ?? '').split(';'), [dirname(dirname(dirname(dirname(command))))]].flat();
    const node = folders.map(folder => join(folder, 'node.exe')).find(existsSync);
    if (!node) throw new WireError(wire('wireEngine.launcher.nodeMissing'), '엔진 런처를 실행할 Node.js를 찾지 못했습니다.');
    file = node; actualArgs = [command, ...args];
  }
  const child = start(file, actualArgs);
  trackEngineProcess(engine, child);
  recordEngineRoot(child, engine, options.detached === true);
  return child;
}

const START_FAILURE_CODES = new Set(['EACCES', 'ENOENT', 'ETXTBSY', 'EBUSY', 'EPERM', 'ENOEXEC']);

/**
 * Map launch failures during executable replacement (permissions, missing or busy) to readable errors using only error.code.
 * Return undefined for WireError or unlisted errors to preserve the original.
 */
export function engineStartFailure(engine: EngineId, error: unknown): WireError | undefined {
  if (error instanceof WireError) return undefined;
  const code = (error as { code?: unknown } | null | undefined)?.code;
  if (typeof code !== 'string' || !START_FAILURE_CODES.has(code)) return undefined;
  const name = ENGINE_LABELS[engine];
  const reason = error instanceof Error ? error.message : String((error as { message?: unknown }).message ?? code);
  return new WireError(
    wire('wireEngine.launcher.startFailed', { name, reason }),
    `${name} 실행 파일을 시작하지 못했습니다. 엔진이 업데이트 중이면 잠시 뒤 다시 보내 주세요. (${reason})`,
    'engine-start-failed',
  );
}

/**
 * Spawn and confirm startup. A PID proves startup, so return immediately without delaying the normal path.
 * Without a PID, await one asynchronous 'error' and retry exactly once after two seconds for the listed startup failures.
 * Retry is safe because startup failed before any AI work ran.
 * If signaled before or during the wait, throw stopped() so the run is recorded as interrupted instead of a startup failure.
 */
export async function startEngine<T extends ChildProcess>(engine: EngineId, spawnOnce: () => T, signal?: AbortSignal, stopped?: () => Error): Promise<T> {
  const attempt = async (): Promise<{ child: T } | { error: unknown }> => {
    let child: T;
    try { child = spawnOnce(); } catch (error) { return { error }; }
    if (child.pid !== undefined) return { child };
    const error = await new Promise<unknown>(resolve => child.once('error', resolve));
    return { error };
  };
  const first = await attempt();
  if ('child' in first) return first.child;
  if (!engineStartFailure(engine, first.error)) throw first.error;
  if (signal?.aborted) throw stopped ? stopped() : (engineStartFailure(engine, first.error) ?? first.error);
  const aborted = await new Promise<boolean>(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve(true); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(false); }, 2000);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  if (aborted) throw stopped ? stopped() : (engineStartFailure(engine, first.error) ?? first.error);
  const second = await attempt();
  if ('child' in second) return second.child;
  throw engineStartFailure(engine, second.error) ?? second.error;
}
