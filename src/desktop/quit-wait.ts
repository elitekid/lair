import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Files under dataDirectory/quit-requests relay the running app's confirmation result to the --lair-quit caller. */
export type QuitOutcome = 'received' | 'cancelled' | 'busy';

const QUIT_ID = /^[0-9a-f-]{36}$/i;
const POLL_MS = 500;
const TIMEOUT_MS = 300_000;
const STALE_MS = 600_000;
const RECORD_GRACE_MS = 10_000;
const DELIVERY_MS = 15_000;

export const isQuitId = (value: unknown): value is string => typeof value === 'string' && QUIT_ID.test(value);
const resultPath = (dataDirectory: string, quitId: string): string => join(dataDirectory, 'quit-requests', `${quitId}.json`);

/** The running app writes cancelled or busy to a temporary file and renames it. Log failures once. */
export function writeQuitOutcome(dataDirectory: string, quitId: string, outcome: QuitOutcome): boolean {
  if (!isQuitId(quitId)) return false;
  cleanStaleQuitRequests(dataDirectory);
  const target = resultPath(dataDirectory, quitId);
  const temp = `${target}.${process.pid}.tmp`;
  try {
    mkdirSync(join(dataDirectory, 'quit-requests'), { recursive: true });
    writeFileSync(temp, JSON.stringify({ outcome, at: new Date().toISOString() }), { mode: 0o600 });
    renameSync(temp, target);
    return true;
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch { /* Temporary file already gone. */ }
    console.error(`Lair 종료 요청: 결과 파일을 못 썼어(${error instanceof Error ? error.message : String(error)})`);
    return false;
  }
}

/** Read only the pid in instance.json without checking liveness. Return null for missing or invalid records. */
function readRecordedPid(dataDirectory: string): number | null {
  const record = readRecord(dataDirectory);
  return typeof record === 'number' ? record : null;
}

/** Record state is missing, unreadable on read or parse failure, or a pid. */
function readRecord(dataDirectory: string): 'missing' | 'unreadable' | number {
  try {
    const saved = JSON.parse(readFileSync(join(dataDirectory, 'instance.json'), 'utf8')) as { pid?: unknown } | null;
    const pid = saved?.pid;
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : 'unreadable';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
  }
}

/** Return the instance.json pid or null if the record or process is gone. */
export function readInstancePid(dataDirectory: string): number | null {
  const pid = readRecordedPid(dataDirectory);
  return pid === null || processGone(pid) ? null : pid;
}

/** Remove abandoned .json and .tmp files in quit-requests modified over 10 minutes ago. Ignore errors. */
export function cleanStaleQuitRequests(dataDirectory: string): void {
  try {
    const folder = join(dataDirectory, 'quit-requests');
    const limit = Date.now() - STALE_MS;
    for (const name of readdirSync(folder)) {
      if (!name.endsWith('.json') && !name.endsWith('.tmp')) continue;
      try {
        const file = join(folder, name);
        if (statSync(file).mtimeMs < limit) rmSync(file, { force: true });
      } catch { /* Already removed by the other side. */ }
    }
  } catch { /* Nothing to do without the directory. */ }
}

function processGone(pid: number): boolean {
  try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

function readOutcome(path: string): string | null {
  try { return (JSON.parse(readFileSync(path, 'utf8')) as { outcome?: unknown }).outcome as string; } catch { return null; }
}

/** The takeover side checks readiness acceptance and cancellation in the same quit result file. */
export function takeoverOutcome(dataDirectory: string, id: string): string | null {
  return isQuitId(id) ? readOutcome(resultPath(dataDirectory, id)) : null;
}

/**
 * Wait for actual app exit and return a status code so scripts can verify shutdown.
 * 0 means exited or no record, 2 means user continued, 4 means still running after 300 seconds, 5 means no acknowledgment within 15 seconds.
 * Keep waiting on busy. Any outcome in the result file confirms delivery.
 */
export function waitForQuit(host: { exit(code: number): void; dock?: { hide(): void } }, dataDirectory: string, quitId: string): void {
  if (process.platform === 'darwin') host.dock?.hide();
  const path = resultPath(dataDirectory, quitId);
  const remove = (): void => { try { rmSync(path, { force: true }); } catch { /* Preserve exit status on cleanup failure. */ } };
  const pid = readInstancePid(dataDirectory);
  if (pid === null) {
    remove();
    console.error('Lair 종료 요청: 기다릴 실행 기록이 없어 바로 끝낸다');
    host.exit(0);
    return;
  }
  const startedAt = Date.now();
  const deadline = startedAt + TIMEOUT_MS;
  let graceStart: number | null = null;
  let delivered = false;
  // Reread just before grace expiry. Return true only if still missing or a different pid.
  const recordStillChanged = (): boolean => {
    const record = readRecord(dataDirectory);
    return record === 'missing' || (typeof record === 'number' && record !== pid);
  };
  const timer = setInterval(() => {
    // Start grace on missing or changed pid and reset when the original returns. Treat read failures as inconclusive.
    const record = readRecord(dataDirectory);
    if (record === pid) graceStart = null;
    else if (record !== 'unreadable' && graceStart === null) graceStart = Date.now();
    const outcome = readOutcome(path);
    if (outcome === 'received' || outcome === 'busy' || outcome === 'cancelled') delivered = true;
    if (outcome === 'cancelled') {
      clearInterval(timer);
      remove();
      console.error('Lair 종료 요청: 사용자가 계속 작업을 골라 종료하지 않았어');
      host.exit(2);
    } else if (processGone(pid)) {
      clearInterval(timer);
      remove();
      host.exit(0);
    } else if (graceStart !== null && Date.now() - graceStart >= RECORD_GRACE_MS && !recordStillChanged()) {
      graceStart = null;
    } else if (graceStart !== null && Date.now() - graceStart >= RECORD_GRACE_MS) {
      clearInterval(timer);
      remove();
      console.error(`Lair 종료 요청: 실행 기록이 바뀐 뒤에도 pid ${pid} 가 남아 있어 다른 프로그램일 수 있어, 여기서 끝낸다`);
      host.exit(0);
    } else if (!delivered && Date.now() - startedAt >= DELIVERY_MS) {
      clearInterval(timer);
      remove();
      console.error('Lair 종료 요청: 15초 안에 실행 중인 앱의 수신 응답이 없어 기다림을 멈췄어. 다른 로그인 세션(SSH 등)에서 보냈다면 앱을 띄운 사용자 세션에서 다시 실행하고, 실행 중인 앱이 옛 버전이면 그 앱에서 직접 끝내');
      host.exit(5);
    } else if (Date.now() >= deadline) {
      clearInterval(timer);
      remove();
      console.error('Lair 종료 요청: 300초 안에 끝나지 않았어');
      host.exit(4);
    }
  }, POLL_MS);
}
