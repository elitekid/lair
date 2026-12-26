// The backend owns a kill-on-close job until cleanup finishes.
// A missing parent at attachment can hide orphans, so an empty job never proves success.
import { spawn, type ChildProcess } from 'node:child_process';
import { logLine } from './app-log';
import { processes } from './process-native';
import type { WinJob } from './process-native-jobs';
import { systemTaskkillPath } from './windows-system';

type Log = (message: string) => void;

export type WindowsJobStop = {
  /** On false the caller falls back to taskkill. */
  handled: boolean;
  /** False without an observed zero or with surviving descendants, otherwise unverified. */
  reaped: boolean | null;
};

type Holder = {
  job: WinJob;
  stopping?: Promise<WindowsJobStop>;
};

const holders = new Map<number, Holder>();
const defaultLog: Log = message => logLine('backend', message);

export function hasWindowsJob(pid: number): boolean {
  return holders.has(pid);
}

export function attachWindowsJob(child: ChildProcess, log: Log = defaultLog): void {
  if (process.platform !== 'win32') return;
  const pid = child.pid;
  if (!pid || holders.has(pid)) return;
  let job: WinJob;
  try {
    const api = processes();
    job = api.joAttach(pid);
    const error = api.joError(job);
    if (error) throw new Error(`Win32 ${error}`);
  } catch (error) {
    log(`작업 개체에 작업자를 넣지 못해 기존 방식(taskkill)으로 돌려(PID ${pid}): ${(error as Error).message}`);
    return;
  }
  const holder: Holder = { job };
  holders.set(pid, holder);
  // Descendants can hold the pipes open after exit and delay close.
  child.once('exit', () => {
    if (holders.get(pid) !== holder) return;
    void stopWindowsJob(pid, log).then(stop => {
      if (stop.handled) log(`작업자 종료로 작업 개체를 정리했어(PID ${pid}, ${stop.reaped === null ? '빠진 자손 없음을 확인하지 못함' : '남은 프로세스 확인 못 함'})`);
    });
  });
  log(`작업 개체에 작업자를 넣었어(PID ${pid})`);
}

/**
 * Put a chat engine and what it starts in a job the OS ends when this app dies, however it dies.
 * An engine that ends by itself releases the job, so the commands it leaves keep running while the app does.
 * The app's own job (libuv) still ends them when the app exits. No breakaway is allowed: Git Bash would take it.
 */
export function holdWindowsJob(child: ChildProcess, log: Log = defaultLog): void {
  const pid = child.pid;
  if (process.platform !== 'win32' || !pid) return;
  try {
    const api = processes();
    const job = api.joAttach(pid);
    const error = api.joError(job);
    if (error) throw new Error(`Win32 ${error}`);
    child.once('exit', () => {
      const failed = api.joRelease(job);
      if (failed) log(/* i18n-keep: Backend log. */ `끝난 엔진의 작업 개체를 풀지 못했어(PID ${pid}): Win32 ${failed}`);
    });
  } catch (error) {
    log(/* i18n-keep: Backend log. */ `엔진을 작업 개체에 넣지 못해 앱이 강제 종료되면 띄운 명령이 남을 수 있어(PID ${pid}): ${(error as Error).message}`);
  }
}

/** The job fallback also terminates shell descendants and waits for taskkill to exit. */
export function killWindowsTree(pid: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const killer = spawn(systemTaskkillPath(), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.once('error', reject);
    killer.once('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`taskkill failed: ${String(code)}`));
    });
  });
}

export function stopWindowsJob(pid: number, log: Log = defaultLog): Promise<WindowsJobStop> {
  const holder = holders.get(pid);
  if (!holder) return Promise.resolve({ handled: false, reaped: false });
  holder.stopping ??= (async (): Promise<WindowsJobStop> => {
    try {
      const api = processes();
      api.joKill(holder.job);
      const { zero, tree, unbound } = await api.joStop(holder.job);
      const status = tree < 0 ? 'unknown' : tree > 0 ? 'left' : 'clean';
      log(`작업 개체 정리 판정(PID ${pid}): reaped ${zero} tree=${status} unbound=${unbound}`);
      return { handled: true, reaped: !zero || tree > 0 ? false : null };
    } catch (error) {
      log(`작업 개체 정리 판정(PID ${pid}): ${(error as Error).message}`);
      return { handled: false, reaped: false };
    }
  })().finally(() => {
    if (holders.get(pid) === holder) holders.delete(pid);
  });
  return holder.stopping;
}
