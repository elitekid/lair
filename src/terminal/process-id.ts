// Process start markers and OS boot IDs shared by the terminal runtime and host lock.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { processes } from '../backend/process-native';

/** Sentinel for unavailable start markers or boot IDs. Empty strings are invalid identifiers. */
export const UNKNOWN_ID = '미확보';

// Cache only successful lookups for our own PID, which cannot be reused while this process lives.
let ownStartId: string | undefined;

export function readProcessStartId(pid: number): string | null {
  if (pid === process.pid && ownStartId) return ownStartId;
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`);
      const span = processes().startTickSpan(stat);
      return acceptStartId(pid, span < 0 ? null : stat.toString('latin1', Math.floor(span / 67108864), span % 67108864));
    } catch {
      return null;
    }
  }
  if (process.platform === 'darwin') {
    try {
      return acceptStartId(pid, processes().startMarkerSync(pid));
    } catch {
      return null;
    }
  }
  return String(pid);
}

type LinuxStartIdResult = Promise<string | null> | string | null;

/** Query afresh for each identity check. Older versions ignore the third argument and return a promise. */
export function requestLinuxStartId(pid: number, limitMs: number): LinuxStartIdResult {
  try {
    const startMarker: (pid: number, limitMs: number, inline: true) => LinuxStartIdResult = processes().startMarker;
    const value = startMarker(pid, limitMs, true);
    if (value === null || typeof value === 'string') return acceptStartId(pid, value);
    return value.then(marker => acceptStartId(pid, marker), () => null);
  } catch {
    return null;
  }
}

/** Cache only successful lookups for this process. */
export function acceptStartId(pid: number, value: string | null): string | null {
  if (!value) return null;
  if (pid === process.pid) ownStartId = value;
  return value;
}

/**
 * Fetch the start marker asynchronously for time-limited tasks such as cleanup reporting. Return null if unavailable within limitMs.
 */
export function readProcessStartIdWithin(pid: number, limitMs: number, recorded?: string): Promise<string | null> {
  if (process.platform === 'darwin') return readMacStartIdWithin(pid, limitMs, recorded);
  if (process.platform === 'linux') return Promise.resolve(requestLinuxStartId(pid, limitMs));
  return Promise.resolve(Number.isFinite(limitMs) && limitMs >= 1 ? readProcessStartId(pid) : null);
}

async function readMacStartIdWithin(pid: number, limitMs: number, recorded?: string): Promise<string | null> {
  try {
    const api = processes();
    const cached = pid === process.pid ? ownStartId : undefined;
    if (!recorded) return acceptStartId(pid, cached ?? await api.startMarker(pid, limitMs));
    const verified = await api.verifiedStart(pid, limitMs, recorded, ['-p', String(pid), '-o', 'lstart='], cached);
    acceptStartId(pid, verified[0]);
    return verified[1];
  } catch {
    return null;
  }
}

/** OS boot ID (Linux boot_id or macOS boot time in seconds), or UNKNOWN_ID if unavailable. */
export function readBootId(): string {
  if (process.platform === 'linux') {
    try {
      const id = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      if (id) return id;
    } catch { /* Fall through to UNKNOWN_ID. */ }
    return UNKNOWN_ID;
  }
  if (process.platform === 'darwin') {
    try {
      const out = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8', timeout: 2_000 });
      return processes().bootSeconds(out) ?? UNKNOWN_ID;
    } catch { /* Fall through to UNKNOWN_ID. */ }
    return UNKNOWN_ID;
  }
  return UNKNOWN_ID;
}
