/**
 * Run a fixed script once with administrator privileges.
 * Use PowerShell runas on Windows (1223 on cancellation) and pkexec on Linux. Unused on macOS.
 */
import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type ElevateCode = 'done' | 'cancelled' | 'unavailable' | 'failed';
export interface ElevateResult {
  ok: boolean; code: ElevateCode; exitCode: number | null;
  /** UTF-8 text from $d.outFile on Windows success only. Use for nonsecret results. */
  output?: string;
}

export interface ElevateRequest {
  /**
   * Fixed PowerShell script for Windows. Pass values only through data and read them as $d.<name>.
   * Base64 JSON keeps data separate from code. Exceptions return 1. On success, UTF-8 text from $d.outFile becomes output.
   */
  windows?: { script: string; data?: Record<string, string> };
  /** Fixed Linux script run as /bin/sh -c <script> lair-elevate <args...>. Pass values only as arguments ($1 etc.). */
  linux?: { script: string; args?: string[] };
  timeoutMs?: number;
}

export type ElevateRunner = (request: ElevateRequest) => Promise<ElevateResult>;

/** Win32 ERROR_CANCELLED from the UAC prompt. */
const CANCELED = 1223;
const FAILED = 1;
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
/** Allow 60 minutes for Add-WindowsCapability since waiting for update downloads took 26 minutes in testing. */
export const CAPABILITY_INSTALL_TIMEOUT_MS = 60 * 60 * 1000;
const PKEXEC = '/usr/bin/pkexec';

/** Outer unelevated PowerShell forwards exit codes and maps cancellation to 1223. Environment variables supply the file and arguments. */
const OUTER_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  'try {',
  '  $info = New-Object System.Diagnostics.ProcessStartInfo',
  '  $info.FileName = $env:LAIR_ELEV_EXE',
  '  $info.Arguments = $env:LAIR_ELEV_ARGS',
  '  $info.Verb = "runas"',
  '  $info.UseShellExecute = $true',
  '  $info.WindowStyle = "Hidden"',
  '  $p = [System.Diagnostics.Process]::Start($info)',
  '  $p.WaitForExit()',
  '  exit $p.ExitCode',
  '} catch {',
  '  $e = $_.Exception',
  `  if ($e.NativeErrorCode -eq ${CANCELED} -or ($e.InnerException -and $e.InnerException.NativeErrorCode -eq ${CANCELED})) { exit ${CANCELED} }`,
  `  exit ${FAILED}`,
  '}',
].join('\n');

interface Ran { code: number | string | null; missing: boolean }

function run(file: string, args: string[], env: NodeJS.ProcessEnv, timeout: number): Promise<Ran> {
  return new Promise(resolve => {
    execFile(file, args, { windowsHide: true, timeout, env, encoding: 'utf8' }, error => {
      if (!error) return resolve({ code: 0, missing: false });
      const code = (error as { code?: unknown }).code;
      resolve({ code: typeof code === 'number' || typeof code === 'string' ? code : FAILED, missing: code === 'ENOENT' });
    });
  });
}

async function runWindows(request: NonNullable<ElevateRequest['windows']>, timeout: number): Promise<ElevateResult> {
  const root = process.env.SystemRoot ?? 'C:\\Windows';
  const powershell = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let folder: string | null = null;
  try {
    folder = await mkdtemp(join(tmpdir(), 'lair-elevate-'));
    const resultFile = join(folder, 'result.txt');
    const outFile = join(folder, 'out.txt');
    const data = Buffer.from(JSON.stringify({ ...(request.data ?? {}), resultFile, outFile }), 'utf8').toString('base64');
    const inner = [
      `$LairData = '${data}'`,
      '$ErrorActionPreference = "Stop"',
      '$code = 0',
      'try {',
      '  $d = ConvertFrom-Json ([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($LairData)))',
      '  & {',
      request.script,
      '  }',
      '} catch { $code = 1 }',
      'try { [System.IO.File]::WriteAllText($d.resultFile, [string]$code) } catch { }',
      'exit $code',
    ].join('\n');
    const encoded = Buffer.from(inner, 'utf16le').toString('base64');
    const env = { ...process.env, LAIR_ELEV_EXE: powershell, LAIR_ELEV_ARGS: `-NoProfile -NonInteractive -EncodedCommand ${encoded}` };
    const ran = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', OUTER_SCRIPT], env, timeout);
    if (ran.missing) return { ok: false, code: 'unavailable', exitCode: null };
    const outer = typeof ran.code === 'number' ? ran.code : FAILED;
    if (outer === CANCELED) return { ok: false, code: 'cancelled', exitCode: CANCELED };
    if (outer === 0) {
      let output: string | undefined;
      try { output = (await readFile(outFile, 'utf8')).replace(/^﻿/, ''); } catch { /* This script produces no text. */ }
      return { ok: true, code: 'done', exitCode: 0, ...(output !== undefined ? { output } : {}) };
    }
    let inside: number | null = null;
    try {
      const parsed = Number((await readFile(resultFile, 'utf8')).trim());
      inside = Number.isInteger(parsed) ? parsed : null;
    } catch { /* Use only the outer exit code when the result file is absent. */ }
    return { ok: false, code: 'failed', exitCode: inside ?? outer };
  } catch {
    return { ok: false, code: 'failed', exitCode: null };
  } finally {
    if (folder) await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function runLinux(request: NonNullable<ElevateRequest['linux']>, timeout: number): Promise<ElevateResult> {
  try {
    await access(PKEXEC, constants.X_OK);
  } catch {
    return { ok: false, code: 'unavailable', exitCode: null };
  }
  const args = request.args ?? [];
  if (args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) return { ok: false, code: 'failed', exitCode: null };
  const ran = await run(PKEXEC, ['/bin/sh', '-c', request.script, 'lair-elevate', ...args], process.env, timeout);
  if (ran.missing) return { ok: false, code: 'unavailable', exitCode: null };
  const code = typeof ran.code === 'number' ? ran.code : FAILED;
  if (code === 0) return { ok: true, code: 'done', exitCode: 0 };
  // pkexec returns 126 for a dismissed prompt and 127 for failed authorization.
  if (code === 126 || code === 127) return { ok: false, code: 'cancelled', exitCode: code };
  return { ok: false, code: 'failed', exitCode: code };
}

/** Run a fixed script once as administrator. Return 'unavailable' on macOS or when no platform script exists. */
export const runElevated: ElevateRunner = async request => {
  const timeout = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (process.platform === 'win32' && request.windows) return runWindows(request.windows, timeout);
  if (process.platform === 'linux' && request.linux) return runLinux(request.linux, timeout);
  return { ok: false, code: 'unavailable', exitCode: null };
};
