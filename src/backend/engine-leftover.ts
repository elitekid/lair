// End an engine that outlived a killed app before its chat runs again, so two engines never work in one conversation.
// A detached engine (agy, ACP) keeps running when the app dies, and one on pipes may still finish its turn. Nobody can read either answer any more.
// Record each engine process a chat starts in one small file and delete the file on exit. Files found at startup belong to the previous run.
// Never blocks a request: a process that cannot be identified or ended is logged and left alone.
import type { EngineRootProcess } from './engine-process';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { logLine } from './app-log';
import { processes } from './process-native';
import { captureStartId, sameProcess, terminateProcessTree } from './process-tree';
import { holdWindowsJob } from './win-job';
import { withRunOwner } from './system-resources/owners';
import { finishRun, trackVerified } from './worker-run';

/** Session ID, PID and, for an engine leading its own process group, a mark. The content is the start time from stampOf. */
const FILE_NAME = /^(.+)\.(\d+)(\.group)?\.txt$/;
const WINDOWS_WAIT_MS = 5_000;
/** Every time zone offset is a multiple of this. */
const ZONE_STEP_MS = 15 * 60_000;

export interface EngineLeftovers {
  /** End what the previous app run left in this chat, then run with the chat as owner of the engines it starts. */
  run<T>(sessionId: string, work: () => Promise<T>): Promise<T>;
  /** End what the previous app run left in a chat that will not run again. */
  clear(sessionId: string): Promise<void>;
}

interface Leftover { pid: number; group: boolean; file: string }

const reasonOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** macOS start IDs are local time text, which changes with the time zone. Node may also keep reading them in the zone the app started in; this app's own start time shows by how much. */
async function stampOf(startId: string): Promise<string> {
  if (process.platform !== 'darwin') return startId;
  // Not captureStartId: it keeps the first text it read for this app.
  const own = await processes().startMarker(process.pid, 2_000);
  const shift = own ? Math.round((Date.parse(own) - (Date.now() - process.uptime() * 1_000)) / ZONE_STEP_MS) * ZONE_STEP_MS : 0;
  return String(Date.parse(startId) - shift);
}

/** End the engine with the commands it started. Return whether anything was still running and whether it is confirmed gone. */
async function endLeftover({ pid, group, file }: Leftover): Promise<{ found: boolean; gone: boolean }> {
  // PIDs start over with the computer.
  if (statSync(file).mtimeMs < Date.now() - uptime() * 1_000) return { found: false, gone: true };
  const recorded = readFileSync(file, 'utf8');
  const startId = await captureStartId(pid);
  const state = startId ? await stampOf(startId) === recorded ? 'same' : 'other' : await sameProcess(pid, null);
  // The engine is gone, but commands in its own process group may still run.
  if (state === 'gone' && group) return { found: false, gone: (await terminateProcessTree(pid, { startId })).reaped === true };
  if (state !== 'same' || !startId) return { found: false, gone: state === 'gone' };
  if (process.platform !== 'win32') {
    const key = `leftover:${pid}`;
    const stillSame = async (): Promise<boolean> => { const now = await captureStartId(pid); return now !== null && await stampOf(now) === recorded; };
    if (!await trackVerified(key, pid, stillSame)) return { found: true, gone: await sameProcess(pid, null) === 'gone' };
    return { found: true, gone: await finishRun(key) === 0 };
  }
  await terminateProcessTree(pid, { startId });
  for (const until = Date.now() + WINDOWS_WAIT_MS; Date.now() < until;) {
    if (await sameProcess(pid, startId) !== 'same') return { found: true, gone: true };
    await new Promise(done => setTimeout(done, 100));
  }
  return { found: true, gone: false };
}

export function createEngineLeftovers(dataDirectory: () => string, exists: (sessionId: string) => boolean): EngineLeftovers {
  const folder = (): string => join(dataDirectory(), 'engine-live');
  let left: Map<string, Leftover[]> | undefined;
  /** Read once, before this app run starts its first engine. */
  const leftovers = (): Map<string, Leftover[]> => {
    if (left) return left;
    left = new Map();
    let names: string[] = [];
    try { names = readdirSync(folder()); } catch { /* Nothing recorded yet. */ }
    for (const name of names) {
      const match = FILE_NAME.exec(name);
      if (match) left.set(match[1], [...(left.get(match[1]) ?? []), { pid: Number(match[2]), group: match[3] !== undefined, file: join(folder(), name) }]);
    }
    return left;
  };

  const record = async (child: EngineRootProcess, groupLeader: boolean, sessionId: string): Promise<void> => {
    const pid = child.pid!;
    const file = join(folder(), `${sessionId}.${pid}${groupLeader ? '.group' : ''}.txt`);
    let ended = false;
    child.once('exit', () => {
      ended = true;
      // A file that stays is harmless: the next app run finds no such process.
      try { rmSync(file, { force: true }); } catch (error) { logLine('backend', /* i18n-keep: Backend log. */ `끝난 엔진의 기록을 지우지 못했어. ${reasonOf(error)}`); }
    });
    const startId = await captureStartId(pid);
    const stamp = startId && await stampOf(startId);
    if (ended || !stamp) return;
    mkdirSync(folder(), { recursive: true, mode: 0o700 });
    writeFileSync(file, stamp, { mode: 0o600 });
  };

  const clear = async (sessionId: string): Promise<void> => {
    const found = leftovers().get(sessionId);
    if (!found) return;
    leftovers().delete(sessionId);
    await Promise.all(found.map(async item => {
      try {
        const result = await endLeftover(item);
        if (result.found || !result.gone) logLine('backend', /* i18n-keep: Backend log. */ `앱이 꺼진 뒤 남은 앞 엔진을 정리했어: pid ${item.pid}, 종료 확인 ${result.gone}`);
        rmSync(item.file, { force: true });
      } catch (error) { logLine('backend', /* i18n-keep: Backend log. */ `앞 엔진이 남았는지 확인하지 못했어: pid ${item.pid} ${reasonOf(error)}`); }
    }));
  };

  return {
    clear,
    async run(sessionId, work) {
      // A temporary chat is gone after a restart, so nothing else ends what it left.
      for (const id of leftovers().keys()) if (!exists(id)) void clear(id);
      await clear(sessionId);
      return withRunOwner(sessionId, work, (child, groupLeader) => {
        // Windows cannot find what a dead engine left, so tie that to this app's life from the start.
        holdWindowsJob(child);
        void record(child, groupLeader, sessionId).catch(error => logLine('backend', /* i18n-keep: Backend log. */ `엔진 실행 기록을 남기지 못했어. ${reasonOf(error)}`));
      });
    },
  };
}
