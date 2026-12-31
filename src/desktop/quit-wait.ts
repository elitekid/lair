// Files under dataDirectory/quit-requests relay the running app's confirmation result to the --lair-quit caller.
// The file work and the polling decisions are in native/processes/desktop_life.pruv.
import { processes } from '../backend/process-native';
import { lifeError, type LifeNative } from '../backend/process-native-life';

const life = (): LifeNative => processes() as unknown as LifeNative;

export type QuitOutcome = 'received' | 'cancelled' | 'busy';

const POLL_MS = 500;

export const isQuitId = (value: unknown): value is string => typeof value === 'string' && life().lifeIsQuitId(value);

/** The running app writes cancelled or busy to a temporary file and renames it. Log failures once. */
export function writeQuitOutcome(dataDirectory: string, quitId: string, outcome: QuitOutcome): boolean {
  const written = life().lifeWriteQuitOutcome(dataDirectory, quitId, outcome, process.pid, Date.now(), new Date().toISOString());
  if (written.call) console.error(`Lair 종료 요청: 결과 파일을 못 썼어(${lifeError(written).message})`);
  return written.done;
}

/** Return the instance.json pid or null if the record or process is gone. */
export function readInstancePid(dataDirectory: string): number | null {
  const pid = life().lifeReadInstancePid(dataDirectory);
  return pid > 0 ? pid : null;
}

/** Remove abandoned .json and .tmp files in quit-requests modified over 10 minutes ago. Ignore errors. */
export function cleanStaleQuitRequests(dataDirectory: string): void {
  try {
    life().lifeCleanQuitRequests(dataDirectory, Date.now());
  } catch { /* Nothing to do without the directory. */ }
}

/** The takeover side checks readiness acceptance and cancellation in the same quit result file. */
export function takeoverOutcome(dataDirectory: string, id: string): string | null {
  return life().lifeTakeoverOutcome(dataDirectory, id);
}

/**
 * Wait for actual app exit and return a status code so scripts can verify shutdown.
 * 0 means exited or no record, 2 means user continued, 4 means still running after 300 seconds, 5 means no acknowledgment within 15 seconds.
 * Keep waiting on busy. Any outcome in the result file confirms delivery.
 */
export function waitForQuit(host: { exit(code: number): void; dock?: { hide(): void } }, dataDirectory: string, quitId: string): void {
  if (process.platform === 'darwin') host.dock?.hide();
  const pid = life().lifeQuitStart(dataDirectory, quitId);
  if (!(pid > 0)) {
    console.error('Lair 종료 요청: 기다릴 실행 기록이 없어 바로 끝낸다');
    host.exit(0);
    return;
  }
  const startedAt = Date.now();
  let graceStart = -1;
  let delivered = false;
  const timer = setInterval(() => {
    const tick = life().lifeQuitTick(dataDirectory, quitId, pid, startedAt, graceStart, delivered, Date.now());
    graceStart = tick.graceStart;
    delivered = tick.delivered;
    if (tick.action === 'wait') return;
    clearInterval(timer);
    if (tick.action === 'cancelled') {
      console.error('Lair 종료 요청: 사용자가 계속 작업을 골라 종료하지 않았어');
      host.exit(2);
    } else if (tick.action === 'gone') {
      host.exit(0);
    } else if (tick.action === 'changed') {
      console.error(`Lair 종료 요청: 실행 기록이 바뀐 뒤에도 pid ${pid} 가 남아 있어 다른 프로그램일 수 있어, 여기서 끝낸다`);
      host.exit(0);
    } else if (tick.action === 'undelivered') {
      console.error('Lair 종료 요청: 15초 안에 실행 중인 앱의 수신 응답이 없어 기다림을 멈췄어. 다른 로그인 세션(SSH 등)에서 보냈다면 앱을 띄운 사용자 세션에서 다시 실행하고, 실행 중인 앱이 옛 버전이면 그 앱에서 직접 끝내');
      host.exit(5);
    } else {
      console.error('Lair 종료 요청: 300초 안에 끝나지 않았어');
      host.exit(4);
    }
  }, POLL_MS);
}
