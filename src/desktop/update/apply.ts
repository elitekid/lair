// Begin update application by copying persistent files outside the database and launching the helper.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { requireAssets } from '../assets-native';
import { linuxHelperScript } from './helper-linux';
import { macHelperScript } from './helper-mac';
import { windowsHelperScript } from './helper-win';
import type { UpdateJob } from './types';
import { handOverLock, helperScriptName, readJob, writeJob } from './workdir';
import { collectInheritable } from '../linux-relaunch';
import { appImagePath } from '../app-executable';
import { systemPowerShellPath } from '../../backend/windows-system';
import { t } from '../../shared/i18n/desktop-system';

function helperKind(job: UpdateJob): number {
  return requireAssets().helperKind(job.platform);
}

/**
 * Back up persistent files outside the database in the data directory before updates can change their format.
 * versionKey is a dotted JSON path for comparing backup and current versions. Null means copy unversioned files but leave them untouched during rollback.
 */
export const DATA_COPY_TARGETS: readonly { path: string; versionKey: string | null }[] = [
  // Registered devices in src/remote/registry.ts (version 2).
  { path: 'remote/registry.json', versionKey: 'version' },
  // Access password records in src/remote/access-password.ts (version 1). See src/desktop/remote-host.ts for the filename.
  { path: 'remote/access-password.json', versionKey: 'version' },
  // Unversioned remote settings (enabled, host ID, channel and web origin) in src/desktop/remote-host.ts.
  { path: 'remote/settings.json', versionKey: null },
  // Computers and keys used by this client in src/desktop/remote-guest.ts (version 1).
  { path: 'remote-client.json', versionKey: 'version' },
  // Phone notification endpoints in src/remote/phone-push.ts have only per-device revisions.
  { path: 'remote/push.json', versionKey: null },
];

interface DataCopyItem { path: string; versionKey: string | null; version: number | null }

function versionAt(value: unknown, key: string | null): number | null {
  if (!key) return null;
  let at: unknown = value;
  for (const part of key.split('.')) {
    if (at === null || typeof at !== 'object') return null;
    at = (at as Record<string, unknown>)[part];
  }
  return typeof at === 'number' ? at : null;
}

/** Copy existing persistent files outside the database to workDir/data-copies/<jobId>/files/ and write manifest.json. */
export async function copyDataFiles(job: UpdateJob, workDir: string): Promise<void> {
  const base = join(workDir, 'data-copies', job.jobId);
  await mkdir(join(base, 'files'), { recursive: true, mode: 0o700 });
  const items: DataCopyItem[] = [];
  const api = requireAssets();
  for (const target of DATA_COPY_TARGETS) {
    const source = join(job.dataDir, target.path);
    const info = await stat(source).catch(() => null);
    const regular = !!info?.isFile();
    const action = api.copyAction(regular, !!target.versionKey);
    if (!action) continue;
    const destination = join(base, 'files', target.path);
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    await copyFile(source, destination);
    let version: number | null = null;
    if (action === 2) {
      try { version = versionAt(JSON.parse(await readFile(source, 'utf8')), target.versionKey); } catch { version = null; }
    }
    items.push({ path: target.path, versionKey: target.versionKey, version });
  }
  await writeFile(join(base, 'manifest.json'), JSON.stringify({ items }, null, 2), { mode: 0o600 });
}

/**
 * Write and launch the helper detached on macOS and Linux or via a short-lived attached PowerShell launcher on Windows. Record helper-started first and throw before launch on write failure.
 * Pass the job ID so the helper stops if its initial job.json read names a different job.
 * Transfer lock ownership to the helper PID and record job.helperPid before main process exit. The helper waits briefly for that value.
 */
export function startHelper(job: UpdateJob, workDir: string, log: (line: string) => void): void {
  const kind = helperKind(job);
  mkdirSync(join(workDir, 'logs'), { recursive: true, mode: 0o700 });
  const next: UpdateJob = { ...job, stage: 'helper-started', stamps: { ...job.stamps, 'helper-started': new Date().toISOString() } };
  writeJob(workDir, next);
  const script = scriptPath(job, workDir, kind);
  try {
    writeFileSync(script, kind === 1 ? `﻿${windowsHelperScript()}` : kind === 2 ? linuxHelperScript() : macHelperScript(), { mode: 0o700 });
    // Always use strict mode for the freshly written script. This affects only Windows and Linux.
    launchScript(job, workDir, script, log, kind, true);
  } catch (error) {
    // No helper will resume this job on error. Remove the script so startup cleanup can discard staging.
    try { unlinkSync(script); } catch { /* Ignore missing files and cleanup failures. */ }
    throw error;
  }
}

/** Job-specific helper path (helper-<job ID>.zsh, .ps1 or .cjs). */
export function helperScriptPath(job: UpdateJob, workDir: string): string {
  return scriptPath(job, workDir, helperKind(job));
}

function scriptPath(job: UpdateJob, workDir: string, kind: number): string {
  return join(workDir, helperScriptName(job.jobId, kind === 1 ? 'ps1' : kind === 2 ? 'cjs' : 'zsh'));
}

/**
 * Relaunch the interrupted job's script without changing stage. startHelper would overwrite recovery state with helper-started.
 * Return false if the job's original script is absent from the work directory because the current script may be incompatible with old records.
 */
export function resumeHelper(job: UpdateJob, workDir: string, log: (line: string) => void): boolean {
  const kind = helperKind(job);
  const script = scriptPath(job, workDir, kind);
  if (!existsSync(script)) return false;
  mkdirSync(join(workDir, 'logs'), { recursive: true, mode: 0o700 });
  // Tolerate record failures for legacy scripts lacking the management marker.
  let strict = false;
  if (kind !== 0) {
    try { strict = readFileSync(script, 'utf8').includes('LAIR_UPDATE_HELPER_MANAGED'); } catch { strict = false; }
  }
  launchScript(job, workDir, script, log, kind, strict);
  return true;
}

/**
 * Windows PowerShell 5.1 exits without running a script when detached without a console. An attached launcher starts the helper, prints its PID and exits.
 * The grandchild survives parent exit outside libuv's job object.
 * Pass paths via environment variables to avoid quoting spaces and Korean characters. Windows paths exclude double quotes and joined paths have no trailing backslash.
 * Launch with CreateProcessW bInheritHandles=FALSE. libuv enables inheritance for the launcher, which receives handles from the old app
 * including Chromium's --remote-debugging-port listener. .NET Process.Start would pass these on to the helper,
 * keeping the port occupied when the new app starts. Inherit the launcher environment with lpEnvironment NULL.
 */
const WINDOWS_LAUNCHER = [
  "$ErrorActionPreference = 'Stop'",
  '$script = $env:LAIR_HELPER_SCRIPT; $work = $env:LAIR_HELPER_WORKDIR; $job = $env:LAIR_HELPER_JOBID',
  'Remove-Item Env:LAIR_HELPER_SCRIPT, Env:LAIR_HELPER_WORKDIR, Env:LAIR_HELPER_JOBID -ErrorAction SilentlyContinue',
  "$exe = Join-Path $PSHOME 'powershell.exe'",
  `$line = New-Object System.Text.StringBuilder ('"' + $exe + '" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $script + '" -WorkDir "' + $work + '" -JobId "' + $job + '"')`,
  "$builder = [AppDomain]::CurrentDomain.DefineDynamicAssembly((New-Object System.Reflection.AssemblyName 'LairLaunch'), 'Run').DefineDynamicModule('LairLaunch').DefineType('LairLaunch.Native', 'Public, Class')",
  '$import = [System.Runtime.InteropServices.DllImportAttribute]',
  "$attribute = New-Object System.Reflection.Emit.CustomAttributeBuilder($import.GetConstructor([Type[]]@([string])), [object[]]@('kernel32.dll'), [System.Reflection.FieldInfo[]]@($import.GetField('SetLastError'), $import.GetField('CharSet')), [object[]]@($true, [System.Runtime.InteropServices.CharSet]::Unicode))",
  "$builder.DefineMethod('CreateProcessW', 'Public, Static, PinvokeImpl', [bool], [Type[]]@([string], [System.Text.StringBuilder], [IntPtr], [IntPtr], [bool], [uint32], [IntPtr], [string], [IntPtr], [IntPtr])).SetCustomAttribute($attribute)",
  "$builder.DefineMethod('CloseHandle', 'Public, Static, PinvokeImpl', [bool], [Type[]]@([IntPtr])).SetCustomAttribute($attribute)",
  '$native = $builder.CreateType()',
  // STARTUPINFOW occupies 104 bytes on 64-bit and 68 on 32-bit. In PROCESS_INFORMATION, dwProcessId follows two handles.
  '$ptr = [IntPtr]::Size; $siSize = if ($ptr -eq 8) { 104 } else { 68 }',
  '$si = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($siSize); $pi = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($ptr * 2 + 8)',
  'try {',
  '  for ($k = 0; $k -lt $siSize; $k += 4) { [System.Runtime.InteropServices.Marshal]::WriteInt32($si, $k, 0) }',
  '  [System.Runtime.InteropServices.Marshal]::WriteInt32($si, 0, $siSize)',
  // 0x08000000 = CREATE_NO_WINDOW
  '  if (-not $native::CreateProcessW($exe, $line, [IntPtr]::Zero, [IntPtr]::Zero, $false, [uint32]0x08000000, [IntPtr]::Zero, $work, $si, $pi)) { throw (New-Object System.ComponentModel.Win32Exception([System.Runtime.InteropServices.Marshal]::GetLastWin32Error())) }',
  '  $id = [System.Runtime.InteropServices.Marshal]::ReadInt32($pi, $ptr * 2)',
  '  [void]$native::CloseHandle([System.Runtime.InteropServices.Marshal]::ReadIntPtr($pi, 0)); [void]$native::CloseHandle([System.Runtime.InteropServices.Marshal]::ReadIntPtr($pi, $ptr))',
  '  [Console]::Out.Write([string]$id)',
  '} finally { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($si); [System.Runtime.InteropServices.Marshal]::FreeHGlobal($pi) }',
].join('\n');

/**
 * Shared by startHelper and resumeHelper to launch the script and transfer lock ownership and helperPid.
 * Detach zsh on macOS. On Windows a short-lived attached PowerShell launcher starts the actual helper.
 * On Linux detach the current executable with ELECTRON_RUN_AS_NODE=1 via child_process to keep NoNewPrivs at 0 for the new app's chrome-sandbox.
 */
function launchScript(job: UpdateJob, workDir: string, script: string, log: (line: string) => void, kind: number, strict: boolean): void {
  const api = requireAssets();
  const output = openSync(join(workDir, 'logs', `helper-${job.jobId}.log`), 'a', 0o600);
  let pid: number | undefined;
  try {
    if (kind === 1) {
      const pidPath = join(workDir, 'logs', `launch-${job.jobId}.pid`);
      // Redirect stdout to a file because inherited pipe handles could keep spawnSync blocked until the helper exits.
      const pidFd = openSync(pidPath, 'w', 0o600);
      try {
        // spawnSync typically blocks the main process for about a second only during imminent update exit or rare recovery.
        const result = spawnSync(systemPowerShellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(WINDOWS_LAUNCHER, 'utf16le').toString('base64')], {
          stdio: ['ignore', pidFd, output],
          windowsHide: true,
          cwd: workDir,
          timeout: 20_000,
          env: { ...process.env, LAIR_HELPER_SCRIPT: script, LAIR_HELPER_WORKDIR: workDir, LAIR_HELPER_JOBID: job.jobId, LAIR_UPDATE_HELPER_MANAGED: '1' },
        });
        log(`도우미 실행기가 끝났어 · status ${result.status} · signal ${result.signal} · ${result.error?.message ?? '오류 없음'}`);
      } finally {
        closeSync(pidFd);
      }
      try {
        const text = readFileSync(pidPath, 'utf8').trim();
        const value = Number(text);
        if (api.launchPid(text, value)) pid = value;
      } catch { /* No PID if unreadable. */ }
      try { unlinkSync(pidPath); } catch { /* Ignore cleanup failure. */ }
    } else if (kind === 2) {
      // Pass descriptors for sockets and pipes without O_CLOEXEC so the helper closes them under linux-relaunch.ts rules before starting the new app.
      const inherit = collectInheritable();
      log(inherit.error
        ? `도우미에 넘길 FD 목록을 읽지 못함 · ${inherit.error}`
        : `도우미에 넘길 FD 조사 · 정리 후보 ${inherit.list.length} · 그 밖의 O_CLOEXEC 없음 ${inherit.other} · 읽기 실패 ${inherit.failed} · ${inherit.ms}ms`);
      // Give the helper its own mount and retain the old one for Chrome's extension hosts.
      const image = appImagePath();
      const child = spawn(image ?? process.execPath, [script, workDir, job.jobId], {
        detached: true,
        stdio: ['ignore', output, output],
        cwd: workDir,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', LAIR_UPDATE_HELPER_MANAGED: '1', LAIR_UPDATE_HELPER_FDS: JSON.stringify(inherit.list),
          ...(image ? { LAIR_UPDATE_HELPER_APPDIR: process.env.APPDIR } : {}) },
      });
      child.on('error', error => log(`도우미를 띄우지 못했어 · ${error.message}`));
      pid = child.pid;
      if (pid !== undefined) child.unref();
    } else {
      const child = spawn('/bin/zsh', [script, workDir, job.jobId], { detached: true, stdio: ['ignore', output, output] });
      child.on('error', error => log(`도우미를 띄우지 못했어 · ${error.message}`));
      pid = child.pid;
      if (pid !== undefined) child.unref();
    }
    if (pid === undefined) throw new Error(t('desktopSystem.update.helperNotCreated'));
    const helperPid = pid;
    // Transfer lock ownership and add the PID only for the same job ID because the helper starts on seeing this record.
    // Avoid throwing after macOS or legacy launch because restarting the old app could overlap the helper.
    // Strict Windows and Linux helpers require confirmed handoff. Throw if unconfirmed because the waiting helper exits after 40 seconds.
    let recorded = false;
    let failure = '';
    try {
      handOverLock(workDir, helperPid);
      const current = readJob(workDir);
      const action = api.handoffRecord(!!current, current?.jobId === job.jobId);
      if (!current || action === 0) failure = 'job.json missing';
      else if (action === 1) failure = `jobId ${current.jobId}`;
      else {
        writeJob(workDir, { ...current, helperPid });
        recorded = true;
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (failure) log(`도우미 pid 를 기록하지 못했어 · ${failure}`);
    if (api.stopHelper(kind, strict, recorded)) {
      // The waiting helper has written nothing. Stop it to release the marker for startup cleanup. Its PID was issued seconds ago, minimizing reuse risk.
      try { process.kill(helperPid); } catch { /* The helper may have exited. */ }
      log(`도우미 pid 기록이 확정되지 않아 도우미(pid ${helperPid})를 끝내`);
      throw new Error(t('desktopSystem.update.helperNotCreated'));
    }
    log(`도우미를 띄웠어 · ${script} · pid ${helperPid}`);
  } finally {
    closeSync(output);
  }
}
