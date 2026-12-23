// Report PC activity signals for the remote backend to decide whether to send phone notifications.
import { powerMonitor, type BrowserWindow } from 'electron';

export function createPcPresence(deps: { window(): BrowserWindow | null; sendAway(): void }) {
  let screenLocked = false;
  let screenLockWatched = false;

  function windowInFront(): boolean {
    const current = deps.window();
    return Boolean(current && !current.isDestroyed() && current.isVisible() && !current.isMinimized() && current.isFocused());
  }

  /** Subscribe once after app readiness and relay lock events to the remote backend for the process lifetime. */
  function watchScreenLock(): void {
    if (screenLockWatched) return;
    screenLockWatched = true;
    powerMonitor.on('lock-screen', () => { screenLocked = true; deps.sendAway(); });
    powerMonitor.on('unlock-screen', () => { screenLocked = false; });
  }

  /** Echo the caller's request generation seq and combine lock event history with current OS state. */
  function pcPresence(seq: unknown): { seq: unknown; windowInFront: boolean; locked: boolean; idleSeconds: number; observedAt: number } {
    let locked = screenLocked;
    try { if (powerMonitor.getSystemIdleState(60) === 'locked') locked = true; } catch { /* Fall back to lock events. */ }
    return { seq, windowInFront: windowInFront(), locked, idleSeconds: powerMonitor.getSystemIdleTime(), observedAt: Date.now() };
  }

  return { windowInFront, watchScreenLock, pcPresence };
}
