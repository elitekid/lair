// Read X11 window manager state for restart decisions and full-screen restoration.
import type { BrowserWindow } from 'electron';
import { execFile } from 'node:child_process';

/** Read _NET_WM_PID and _NET_WM_STATE with xprop within 1.5 seconds. Trust only this process's windows. Never throw. Missing properties mean windowed mode and unparseable output indicates read failure. */
export function readX11WindowState(target: BrowserWindow): Promise<{ state: 'read'; fullscreen: boolean; atoms: string } | { state: 'unavailable' } | { state: 'mismatch' } | { state: 'failed'; error: string }> {
  let id: string;
  try {
    const handle = target.getNativeWindowHandle();
    const value = handle.length >= 8 ? handle.readBigUInt64LE(0) : handle.length >= 4 ? BigInt(handle.readUInt32LE(0)) : 0n;
    if (value === 0n || value > 0xffffffffn) return Promise.resolve({ state: 'unavailable' });
    id = `0x${value.toString(16)}`;
  } catch { return Promise.resolve({ state: 'unavailable' }); }
  return new Promise(resolve => {
    execFile('xprop', ['-id', id, '_NET_WM_PID', '_NET_WM_STATE'], { timeout: 1500, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 }, (error, stdout) => {
      if (error) { resolve({ state: 'failed', error: error.message }); return; }
      const pid = /_NET_WM_PID\(CARDINAL\) = (\d+)/.exec(stdout)?.[1];
      if (pid !== String(process.pid)) { resolve({ state: 'mismatch' }); return; }
      const stateLine = /_NET_WM_STATE\(ATOM\) = ([^\n]*)/.exec(stdout);
      if (!stateLine && !/_NET_WM_STATE:\s+not found\./.test(stdout)) { resolve({ state: 'failed', error: 'unparsed _NET_WM_STATE' }); return; }
      const atoms = stateLine?.[1]?.trim() ?? '';
      resolve({ state: 'read', fullscreen: atoms.split(/,\s*/).includes('_NET_WM_STATE_FULLSCREEN'), atoms });
    });
  });
}
