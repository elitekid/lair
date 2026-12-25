// End an engine that outlived a killed app before its chat runs again, so two engines never work in one conversation.
// A detached engine (agy, ACP) keeps running when the app dies, and one on pipes may still finish its turn. Nobody can read either answer any more.
// Record each engine process a chat starts in one small file and delete the file on exit. Files found at startup belong to the previous run.
// Never blocks a request: a process that cannot be identified or ended is logged and left alone.
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { logLine } from './app-log';
import { captureStartId, sameProcess } from './process-tree';
import { endProcessTree } from './stalled-commands';
import { withRunOwner } from './system-resources/owners';

const FILE_NAME = /^(.+)\.(\d+)\.txt$/;

export interface EngineLeftovers {
  /** End what the previous app run left in this chat, then run with the chat as owner of the engines it starts. */
  run<T>(sessionId: string, work: () => Promise<T>): Promise<T>;
}

export function createEngineLeftovers(dataDirectory: string): EngineLeftovers {
  const folder = join(dataDirectory, 'engine-live');
  const left = new Map<string, Array<{ pid: number; file: string }>>();
  let names: string[] = [];
  try { names = readdirSync(folder); } catch { /* Nothing recorded yet. */ }
  for (const name of names) {
    const match = FILE_NAME.exec(name);
    if (match) left.set(match[1], [...(left.get(match[1]) ?? []), { pid: Number(match[2]), file: join(folder, name) }]);
  }

  const record = async (child: ChildProcess, sessionId: string): Promise<void> => {
    const pid = child.pid!;
    const file = join(folder, `${sessionId}.${pid}.txt`);
    let ended = false;
    child.once('exit', () => { ended = true; rmSync(file, { force: true }); });
    const startId = await captureStartId(pid);
    if (ended || !startId) return;
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(file, startId, { mode: 0o600 });
  };

  const clear = async (sessionId: string): Promise<void> => {
    const found = left.get(sessionId);
    if (!found) return;
    left.delete(sessionId);
    for (const { pid, file } of found) {
      try {
        const startId = readFileSync(file, 'utf8');
        if (await sameProcess(pid, startId) === 'same') {
          const ended = await endProcessTree(pid);
          logLine('backend', /* i18n-keep: Backend log. */ `앱이 꺼진 뒤에도 돌던 앞 엔진을 끝냈어: pid ${pid}, 종료 확인 ${ended}`);
        }
        rmSync(file, { force: true });
      } catch (error) { logLine('backend', /* i18n-keep: Backend log. */ `앞 엔진이 남았는지 확인하지 못했어: pid ${pid} ${error instanceof Error ? error.message : String(error)}`); }
    }
  };

  return {
    async run(sessionId, work) {
      await clear(sessionId);
      return withRunOwner(sessionId, work, child => {
        void record(child, sessionId).catch(error => logLine('backend', /* i18n-keep: Backend log. */ `엔진 실행 기록을 남기지 못했어. ${error instanceof Error ? error.message : String(error)}`));
      });
    },
  };
}
