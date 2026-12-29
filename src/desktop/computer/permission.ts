// macOS permissions for computer use. The helper runs as a child of Lair, so macOS asks for and lists Lair itself.
import { execFile } from 'node:child_process';
import type { ComputerPermission } from '../../shared/computer-use';

const POLL_MS = 1_500;

/** Permissions still missing. A new process reads them because the running app may keep an old answer. */
export function missingPermissions(file: string): Promise<ComputerPermission[]> {
  return new Promise((resolve, reject) => {
    execFile(file, { timeout: 5_000 }, (error, stdout) => {
      if (error) { reject(error); return; }
      try {
        const granted = JSON.parse(stdout) as Record<ComputerPermission, boolean>;
        resolve((['screen', 'input'] as const).filter(name => !granted[name]));
      } catch (reason) { reject(reason as Error); }
    });
  });
}

/** Wait until every permission is on. Return what is still missing when the time or the signal ends the wait. */
export async function waitForPermissions(file: string, waitMs: number, signal: AbortSignal, onMissing: (missing: ComputerPermission[]) => void): Promise<ComputerPermission[]> {
  const until = Date.now() + waitMs;
  for (;;) {
    const missing = await missingPermissions(file);
    if (!missing.length || signal.aborted || Date.now() >= until) return missing;
    onMissing(missing);
    await new Promise<void>(resolve => {
      const finish = (): void => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
      const timer = setTimeout(finish, POLL_MS);
      signal.addEventListener('abort', finish, { once: true });
    });
  }
}
