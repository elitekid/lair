// Invoke Windows system tools such as PowerShell by absolute paths under SystemRoot to avoid PATH lookup.
import { spawn } from 'node:child_process';
import { win32 } from 'node:path';

/** Also check SYSTEMROOT because copied env objects have case-sensitive keys. */
export function windowsSystemRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.SystemRoot || env.SYSTEMROOT || env.WINDIR || 'C:\\Windows';
}

/** Absolute path to system taskkill.exe. */
export function systemTaskkillPath(env: NodeJS.ProcessEnv = process.env): string {
  return win32.join(windowsSystemRoot(env), 'System32', 'taskkill.exe');
}

/** Absolute path to system Windows PowerShell 5.1. */
export function systemPowerShellPath(env: NodeJS.ProcessEnv = process.env): string {
  return win32.join(windowsSystemRoot(env), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

const LAUNCH_LIMIT_MS = 20_000;
const LAUNCH_TIMEOUT = 'launcher timeout';

const LAUNCH_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  '$f=$env:LAIR_LAUNCH_FILE',
  'Remove-Item Env:LAIR_LAUNCH_FILE',
  'Start-Process -FilePath $f',
].join('\n');

function runLauncher(file: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let timer: NodeJS.Timeout | null = null;
    let settled = false;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) reject(error); else resolve();
    };
    try {
      const child = spawn(systemPowerShellPath(),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand',
          Buffer.from(LAUNCH_SCRIPT, 'utf16le').toString('base64')],
        {
          stdio: 'ignore',
          windowsHide: true,
          shell: false,
          env: { ...process.env, LAIR_LAUNCH_FILE: file },
        });
      timer = setTimeout(() => {
        try { child.kill(); } catch { /* Already exited. */ }
        settle(new Error(LAUNCH_TIMEOUT));
      }, LAUNCH_LIMIT_MS);
      child.once('error', error => settle(error));
      child.once('close', code => settle(code === 0 ? undefined : new Error(`launcher exit ${code}`)));
    } catch (error) {
      settle(error instanceof Error ? error : new Error('launcher failed'));
    }
  });
}

/**
 * Launch long-lived Windows programs without inheriting Lair handles. spawn calls CreateProcess with handle inheritance enabled,
 * letting the child inherit Lair's listening socket and keep the port open after Lair exits. PowerShell Start-Process (ShellExecuteEx)
 * avoids passing handles. If the launcher fails (e.g. PowerShell blocked by policy), fall back to spawn once.
 * On timeout return failure without retrying because the target may already have launched and could start twice.
 * Reserve for long-lived programs launched once without arguments, such as the tray. Avoid this path for editors and browsers
 * launched on each click because PowerShell starts slowly.
 */
export function launchWindowsUnattached(file: string): Promise<void> {
  return runLauncher(file).catch((error: unknown) => {
    if (error instanceof Error && error.message === LAUNCH_TIMEOUT) throw error;
    return spawnAttached(file);
  });
}

function spawnAttached(file: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(file, [], { detached: true, stdio: 'ignore', shell: false });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}
