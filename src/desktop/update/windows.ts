// Windows OS signature and executable path checks. The swap helper shares these PowerShell definitions.
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { logLine } from '../../backend/app-log';
import { realFs } from './real-fs';
import { t } from '../../shared/i18n/desktop';
import { ownStartMs } from './owner';
import { requireAssets } from '../assets-native';
import { windowsBridgeTest } from './bridge-host';
import { systemPowerShellPath } from '../../backend/windows-system';

export const WINDOWS_TRUST_PS = String.raw`
function Get-TrustedPublisher([string]$File) {
  $signature = Get-AuthenticodeSignature -LiteralPath $File -ErrorAction Stop
  if ($signature.Status -ne 'Valid' -or $null -eq $signature.SignerCertificate -or $null -eq $signature.TimeStamperCertificate) {
    throw 'AUTHENTICODE_INVALID_OR_UNTIMESTAMPED'
  }
  $thumbprint = $signature.SignerCertificate.Thumbprint
  if ($thumbprint -notmatch '^[0-9A-Fa-f]{40}$') { throw 'AUTHENTICODE_PUBLISHER_MISSING' }
  return $thumbprint.ToUpperInvariant()
}
`;

// Read the real path from an open handle because GetFullPath and Resolve-Path alone cannot resolve junctions.
// RealDir resolves directory junctions and symlinks like realpath, including redirected profiles. Use FILE_FLAG_BACKUP_SEMANTICS because FileStream cannot open directories.
export const WINDOWS_REAL_PATH_PS = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class LairUpdatePath {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetFinalPathNameByHandle(SafeFileHandle file, StringBuilder path, uint length, uint flags);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint mode, uint flags, IntPtr template);
  static string Final(SafeFileHandle handle) {
    var result = new StringBuilder(32768);
    uint length = GetFinalPathNameByHandle(handle, result, (uint)result.Capacity, 0);
    if (length == 0 || length >= result.Capacity) throw new IOException("FINAL_PATH_UNAVAILABLE");
    string value = result.ToString();
    if (value.StartsWith(@"\\?\UNC\")) return @"\\" + value.Substring(8);
    return value.StartsWith(@"\\?\") ? value.Substring(4) : value;
  }
  public static string Real(string path) {
    using (var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)) { return Final(file.SafeFileHandle); }
  }
  public static string RealDir(string path) {
    using (var dir = CreateFile(path, 0x80, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
      if (dir.IsInvalid) throw new IOException("FINAL_PATH_UNAVAILABLE");
      return Final(dir);
    }
  }
}
'@
`;

function run(script: string, env: Record<string, string> = {}, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(systemPowerShellPath(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { env: { ...process.env, ...env }, windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', ...(signal ? { signal } : {}) },
      (error, stdout) => error ? reject(error) : resolve(stdout.trim()));
  });
}

let iconRefreshRunning = false;

/**
 * Windows caches shortcut icons by Lair.exe path and can retain old artwork after updates.
 * Record the last applied absolute path of the content-hashed icon in resources\app\shell in markerDir for each installation.
 * On path changes, refresh shortcut icons using the installer's scripts/windows-shell-icon.ps1.
 * Run on startup after update confirmation so ZIP installs and apps closed immediately after updating catch up on next launch.
 * Leave failures unmarked for retry on next launch without affecting the update result.
 */
export async function refreshWindowsIcons(executable: string, markerDir: string): Promise<void> {
  if (iconRefreshRunning) return;
  iconRefreshRunning = true;
  const api = requireAssets();
  try {
    const shellDir = join(dirname(executable), 'resources', 'app', 'shell');
    const names = await realFs.promises.readdir(shellDir).catch(() => [] as string[]);
    const index = api.winIcon(names.map(n => /[\r\n\u2028\u2029]/.test(n) ? '' : n.toLowerCase()));
    const icon = names[index];
    if (!icon) return;
    const marker = join(markerDir, 'shell-icon-applied.txt');
    const applied = await realFs.promises.readFile(marker, 'utf8').catch(() => '');
    const iconPath = join(shellDir, icon);
    if (api.sameIdentity(applied.trim(), iconPath)) return;
    await new Promise<void>((resolve, reject) => {
      execFile(systemPowerShellPath(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(shellDir, 'shell-icon.ps1')],
        { windowsHide: true, timeout: 60_000, encoding: 'utf8' }, error => error ? reject(error) : resolve());
    });
    await realFs.promises.writeFile(marker, iconPath);
  } catch (error) {
    logLine('main', `Windows 바로가기 아이콘을 바꾸지 못했어: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    iconRefreshRunning = false;
  }
}

/** Obtain the certificate thumbprint of a valid timestamped signature. Matching names alone are insufficient. */
export async function windowsPublisher(file: string, signal?: AbortSignal): Promise<string> {
  const publisher = await run(`$ErrorActionPreference = 'Stop'; ${WINDOWS_TRUST_PS}\nGet-TrustedPublisher $env:LAIR_UPDATE_EXE`, { LAIR_UPDATE_EXE: file }, signal);
  if (!requireAssets().winPublisher(publisher)) throw new Error('AUTHENTICODE_PUBLISHER_MISSING');
  return publisher;
}

/**
 * Replace the root Uninstall.exe if it differs from the new version in the app subdirectory.
 * Retry on next launch because updates still finish as updated if the helper's Install-NewUninstaller fails.
 * Silently skip ZIP installs outside app and missing files. On failure remove temporary files and log once without throwing.
 */
export async function refreshUninstaller(execPath: string): Promise<void> {
  const app = dirname(execPath);
  const folder = basename(app).toLowerCase();
  const api = requireAssets();
  if (!api.replaceInstaller(folder, false)) return;
  const root = dirname(app);
  const source = join(app, 'resources', 'installer', 'Uninstall.exe');
  const target = join(root, 'Uninstall.exe');
  const temp = join(root, `Uninstall.exe.${process.pid}.tmp`);
  try {
    let fresh: Buffer;
    let current: Buffer;
    try {
      fresh = await realFs.promises.readFile(source);
      current = await realFs.promises.readFile(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const same = fresh.equals(current);
    if (!api.replaceInstaller(folder, same)) return;
    await realFs.promises.writeFile(temp, fresh);
    await realFs.promises.rename(temp, target);
    logLine('main', `제거 프로그램을 새 버전 것으로 다시 넣었어: ${target}`);
  } catch (error) {
    await realFs.promises.rm(temp, { force: true }).catch(() => undefined);
    logLine('main', `제거 프로그램을 다시 넣지 못했어(옛 것 유지): ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Identify this process tree by real executable path and creation time to exclude reused PIDs.
 * Treat same-name processes with unreadable paths as unknown. For installations inside this user's profile, the default location,
 * skip other sessions because other users cannot access that directory. Standard permissions hide other users' process paths,
 * so separate installations could otherwise block updates indefinitely. Continue blocking for potentially shared installations.
 */
export async function otherWindowsLairRunning(installPath: string): Promise<string | null> {
  const api = requireAssets();
  try {
    const output = await run(String.raw`$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$rows = @(Get-CimInstance Win32_Process | ForEach-Object {
  [pscustomobject]@{ pid = [int]$_.ProcessId; parent = [int]$_.ParentProcessId; path = $_.ExecutablePath; name = $_.Name; session = $_.SessionId; cmd = $_.CommandLine;
    start = if ($_.CreationDate) { [DateTimeOffset]::new($_.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds() } else { 0 } }
})
ConvertTo-Json -InputObject $rows -Compress`);
    const rows = JSON.parse(output) as Array<{ pid: number; parent: number; path: string | null; name: string; session: number | null; start: number; cmd: string | null }>;
    const index = api.winIndex(rows.map(row => row.pid), process.pid);
    for (const row of rows) row.session ??= -1;
    const own = rows[index];
    const start = ownStartMs();
    if (!own?.path || start === null) return t('desktop.update.psFailed');
    const actual = realpathSync(own.path).toLowerCase();
    const expected = realpathSync(process.execPath).toLowerCase();
    if (!api.winOwner(own.start, start, actual, expected)) return t('desktop.update.psFailed');
    const prefix = realpathSync(installPath).toLowerCase() + sep;
    const profileOnly = api.winInside(prefix, realpathSync(homedir()).toLowerCase() + sep);
    const flags = api.winRows(rows, index, profileOnly);
    if (!flags) return t('desktop.update.psFailed');
    const isBridge = windowsBridgeTest(installPath);
    const executable = basename(process.execPath).toLowerCase();
    const targets = api.winTargets(flags, rows.map(row => row.name?.toLowerCase() ?? ''), rows.map(row => Number(!!row.path)), executable);
    for (const target of targets) {
      const row = rows[Math.abs(target) - 1];
      let path: string | undefined;
      if (row.path) {
        try { path = realpathSync(row.path).toLowerCase(); } catch { /* The process may exit during lookup. */ }
      }
      const code = api.winCandidate(target, path !== undefined, path ?? '', prefix);
      if (!code || isBridge(row.cmd)) continue;
      return code === 1 ? t('desktop.update.otherRunning') : t('desktop.update.psFailed');
    }
    return null;
  } catch { return t('desktop.update.psFailed'); }
}
