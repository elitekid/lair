// The backend starts this command supervisor via detached fork. It launches the shell in a new process group.
// If backend IPC disconnects (including app crashes), send the group SIGTERM, wait five seconds, then send SIGKILL and exit. Reap children left after shell exit the same way.
// Merge output here, write the first 64 MB to disk and retain the tail for the final report. Like codex-account-watcher.ts, this standalone bundle includes only Node built-ins and windows-system.ts (which uses only node:path, bundled via bundle: true).
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { WireText } from '../shared/i18n/wire';
import { systemTaskkillPath } from './windows-system';

const KILL_AFTER_MS = 5_000;
const REAP_WAIT_MS = 3_000;
const STREAM_END_WAIT_MS = 2_000;
const HOLD_STOP_WAIT_MS = 12_000;
const windows = process.platform === 'win32';

interface RunMessage {
  type: 'run';
  shell: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  outputFile: string;
  fileLimit: number;
  tailChars: number;
  /** If present, write a result file alongside the output on completion. Keep this out of the shell environment. */
  delegationId?: string;
  attempt?: number;
}

let child: ChildProcess | undefined;
let finished = false;
/** Promise for the current shutdown sequence. Never run it twice. */
let ladder: Promise<boolean> | undefined;
let stopReason: 'stop' | 'disconnect' | undefined;
/** Windows result path for the helper (child) holding the job object. */
let holdStatusFile: string | undefined;

/**
 * The Windows helper (PowerShell 5.1) creates a KILL_ON_JOB_CLOSE job, joins it and launches the shell inside it, including all descendants.
 * On shell exit or stdin closure (supervisor stop or death), terminate remaining job processes one by one until only the helper remains, then write the result.
 * Even if the helper dies, closing the job handle makes the OS terminate remaining processes. Shell stdout and stderr pass unchanged through the helper to supervisor pipes.
 */
const HOLD_CSHARP = [
  'using System; using System.Runtime.InteropServices;',
  'public static class LairHoldJob {',
  '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr a, string n);',
  '  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr j, int c, IntPtr i, uint l);',
  '  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);',
  '  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr j, int c, IntPtr i, uint l, out uint r);',
  '  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();',
  '  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint a, bool i, int id);',
  '  [DllImport("kernel32.dll", SetLastError = true)] static extern bool IsProcessInJob(IntPtr p, IntPtr j, out bool r);',
  '  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr p, uint c);',
  '  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);',
  '  static IntPtr job = IntPtr.Zero;',
  '  public static int Assigned = 0;',
  '  public static bool Create() {',
  '    IntPtr h = CreateJobObjectW(IntPtr.Zero, null);',
  '    if (h == IntPtr.Zero) return false;',
  '    int size = IntPtr.Size == 8 ? 144 : 112;',
  '    IntPtr p = Marshal.AllocHGlobal(size);',
  '    try {',
  '      for (int i = 0; i < size; i++) Marshal.WriteByte(p, i, 0);',
  '      Marshal.WriteInt32(p, 16, 0x2000);',
  '      if (!SetInformationJobObject(h, 9, p, (uint)size)) return false;',
  '    } finally { Marshal.FreeHGlobal(p); }',
  '    if (!AssignProcessToJobObject(h, GetCurrentProcess())) return false;',
  '    job = h; return true;',
  '  }',
  // PIDs may already have been reused. Terminate only if the opened handle still belongs to this job.
  '  public static void KillMember(int id) {',
  '    IntPtr h = OpenProcess(0x0001 | 0x1000, false, id);',
  '    if (h == IntPtr.Zero) return;',
  '    try { bool inJob; if (IsProcessInJob(h, job, out inJob) && inJob) TerminateProcess(h, 1); } finally { CloseHandle(h); }',
  '  }',
  '  public static int[] Pids() {',
  '    int cap = 1024; int size = 8 + IntPtr.Size * cap;',
  '    IntPtr p = Marshal.AllocHGlobal(size);',
  '    try {',
  '      for (int i = 0; i < size; i++) Marshal.WriteByte(p, i, 0);',
  '      uint r;',
  '      bool ok = QueryInformationJobObject(job, 3, p, (uint)size, out r);',
  '      if (!ok && Marshal.GetLastWin32Error() != 234) return null;',
  '      Assigned = Marshal.ReadInt32(p, 0);',
  '      int n = Marshal.ReadInt32(p, 4);',
  '      int[] ids = new int[n];',
  '      for (int i = 0; i < n; i++) ids[i] = (int)Marshal.ReadIntPtr(p, 8 + IntPtr.Size * i).ToInt64();',
  '      return ids;',
  '    } finally { Marshal.FreeHGlobal(p); }',
  '  }',
  '}',
].join('\n');

const HOLD_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  '$statusPath = $env:LAIR_HOLD_STATUS',
  'function Report($o) { try { [System.IO.File]::WriteAllText($statusPath, ($o | ConvertTo-Json -Compress)) } catch { } }',
  'function Quote($a) { if ($a -eq "") { return \'""\' }; if ($a -notmatch \'[\\s"]\') { return $a }; $s = [regex]::Replace($a, \'(\\\\*)"\', \'$1$1\\"\'); $s = [regex]::Replace($s, \'(\\\\+)$\', \'$1$1\'); return \'"\' + $s + \'"\' }',
  'try {',
  '  $shell = $env:LAIR_HOLD_SHELL; $cwd = $env:LAIR_HOLD_CWD',
  '  $argText = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:LAIR_HOLD_ARGS))',
  '  $csText = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:LAIR_HOLD_CS))',
  "  foreach ($n in 'LAIR_HOLD_SHELL','LAIR_HOLD_CWD','LAIR_HOLD_ARGS','LAIR_HOLD_CS','LAIR_HOLD_STATUS') { Remove-Item ('env:' + $n) -ErrorAction SilentlyContinue }",
  '  Add-Type -TypeDefinition $csText',
  "  if (-not [LairHoldJob]::Create()) { throw 'job object' }",
  '  $argList = ConvertFrom-Json $argText',
  '  $psi = New-Object System.Diagnostics.ProcessStartInfo',
  '  $psi.FileName = $shell; $psi.WorkingDirectory = $cwd; $psi.UseShellExecute = $false; $psi.RedirectStandardInput = $true; $psi.CreateNoWindow = $true',
  "  $psi.Arguments = ((@($argList) | ForEach-Object { Quote $_ }) -join ' ')",
  '  $p = [System.Diagnostics.Process]::Start($psi)',
  '  $p.StandardInput.Close()',
  '  $buf = New-Object byte[] 1',
  '  $watch = [Console]::OpenStandardInput().ReadAsync($buf, 0, 1)',
  '  while (-not $p.WaitForExit(100)) { if ($watch.IsCompleted) { break } }',
  '  $code = $null; if ($p.HasExited) { $code = $p.ExitCode }',
  '  $self = [System.Diagnostics.Process]::GetCurrentProcess().Id',
  '  $clean = $false; $deadline = (Get-Date).AddSeconds(8)',
  '  while ((Get-Date) -lt $deadline) {',
  '    $ids = [LairHoldJob]::Pids()',
  '    if ($null -eq $ids) { break }',
  '    $others = @($ids | Where-Object { $_ -ne $self })',
  '    if ([LairHoldJob]::Assigned -le 1 -and $others.Count -eq 0) { $clean = $true; break }',
  '    foreach ($id in $others) { try { [LairHoldJob]::KillMember($id) } catch { } }',
  '    Start-Sleep -Milliseconds 100',
  '  }',
  '  Report @{ code = $code; clean = $clean }',
  '  exit 0',
  '} catch {',
  '  Report @{ error = $_.ToString() }',
  '  exit 1',
  '}',
].join('\n');

/** Limit external text such as OS errors in translation arguments. Truncate only metadata and preserve the original. */
const META_DETAIL_CHARS = 1000;
const metaDetail = (value: string): string => value.slice(0, META_DETAIL_CHARS).replace(/[\uD800-\uDBFF]$/, '');
/** Throw this sentinel on a zero-byte partial write. Compare by identity, never by message. */
const NO_BYTES_WRITTEN = new Error('쓰인 바이트가 없어');

function delay(ms: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, ms)); }

/** Check for live processes in the shell group. Windows checks the job separately. */
function groupAlive(pid: number): boolean {
  if (windows) return false;
  try { process.kill(-pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Stop the group (Windows job) with SIGTERM, a five-second wait and SIGKILL. Return whether it is empty. */
function killLadder(pid: number): Promise<boolean> {
  ladder ??= (async () => {
    if (windows) {
      // Closing stdin tells the helper to terminate remaining job processes, write results and exit. If it hangs, terminate it to close the job handle so the OS finishes cleanup.
      try { child?.stdin?.end(); } catch { /* Already closed. */ }
      const until = Date.now() + HOLD_STOP_WAIT_MS;
      while (Date.now() < until && child && child.exitCode === null && child.signalCode === null) await delay(100);
      if (child && child.exitCode === null && child.signalCode === null) {
        spawnSync(systemTaskkillPath(), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        return false;
      }
      return readHold()?.clean === true;
    }
    if (!groupAlive(pid)) return true;
    try { process.kill(-pid, 'SIGTERM'); } catch { /* Already gone. */ }
    const until = Date.now() + KILL_AFTER_MS;
    while (Date.now() < until && groupAlive(pid)) await delay(100);
    if (groupAlive(pid)) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* Already gone. */ }
      const reapUntil = Date.now() + REAP_WAIT_MS;
      while (Date.now() < reapUntil && groupAlive(pid)) await delay(50);
    }
    return !groupAlive(pid);
  })();
  return ladder;
}

/** Windows helper result (shell exit code, confirmation of zero survivors, error), or undefined if absent. */
function readHold(): { code?: number | null; clean?: boolean; error?: string } | undefined {
  if (!holdStatusFile) return undefined;
  try { return JSON.parse(readFileSync(holdStatusFile, 'utf8').replace(/^\uFEFF/, '')); } catch { return undefined; }
}

/**
 * Match the process start marker from captureStartId in process-tree.ts for comparison after restart. Repeat the method here because this bundle excludes that module.
 * Use ps lstart on macOS, start ticks from /proc/<pid>/stat on Linux and UTC ticks from PowerShell StartTime on Windows. Return null if unavailable.
 * On Windows, use powershell from the run message (absolute system PowerShell path from chooseShell in command-run.ts). Never search PATH.
 */
function readStartId(pid: number, powershell: string): Promise<string | null> {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const end = stat.lastIndexOf(')');
      return Promise.resolve(end < 0 ? null : stat.slice(end + 2).split(' ')[19] ?? null);
    } catch { return Promise.resolve(null); }
  }
  return new Promise(resolve => {
    try {
      const done = (error: Error | null, stdout: string) => { const value = String(stdout).trim(); resolve(error || !value || (windows && !/^\d+$/.test(value)) ? null : value); };
      if (windows) execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${Math.trunc(pid)} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`],
        { encoding: 'utf8', timeout: 5_000, windowsHide: true }, done);
      // Run only ps in the C locale for comparison with the native ctime_r marker after restart.
      else execFile('ps', ['-p', String(pid), '-o', 'lstart='], {
        encoding: 'utf8', timeout: 2_000, killSignal: 'SIGKILL', env: { ...process.env, LC_ALL: 'C' },
      }, done);
    } catch { resolve(null); }
  });
}

/**
 * On completion, write <output>.result.json beside the output via a temporary file (0o600) and rename. Skip if there is no delegation ID.
 * On failure, remove the temporary file and return the reason for the backend's resultFileError.
 */
function writeResultFile(message: RunMessage, result: { code: number | null; signal: string | null; reaped: boolean; truncated: boolean; tail: string; tailCut: boolean; fileError: string | undefined; fileErrorI18n?: WireText }): string | undefined {
  if (message.delegationId === undefined) return undefined;
  const target = `${message.outputFile}.result.json`;
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    const body = { delegationId: message.delegationId, attempt: message.attempt ?? null, code: result.code, signal: result.signal, reaped: result.reaped, clean: result.reaped,
      truncated: result.truncated, tail: result.tail, tailCut: result.tailCut, fileError: result.fileError ?? null, ...(result.fileError !== undefined && result.fileErrorI18n ? { fileErrorI18n: result.fileErrorI18n } : {}),
      finishedAt: new Date().toISOString(), stopReason: stopReason ?? null };
    writeFileSync(temporary, JSON.stringify(body), { mode: 0o600 });
    renameSync(temporary, target);
    return undefined;
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* Temporary file. */ }
    return `결과 파일을 쓰지 못했어: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function send(message: Record<string, unknown>): Promise<void> {
  return new Promise(resolve => {
    if (!process.connected || !process.send) { resolve(); return; }
    try { process.send(message, () => resolve()); } catch { resolve(); }
  });
}

function run(message: RunMessage): void {
  if (child) return;
  let fd: number | undefined;
  let fileError: string | undefined;
  let fileErrorI18n: WireText | undefined;
  try { fd = openSync(message.outputFile, 'w', 0o600); }
  catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    fileError = `출력 파일을 만들지 못했어: ${detail}`;
    fileErrorI18n = { key: 'wireWork.command.outputCreateFailed', args: { detail: metaDetail(detail) } };
  }
  let written = 0;
  let truncated = false;
  let tail = '';
  /** The tail may start mid-line. The backend uses this to discard an incomplete first line when trimming after redaction. */
  let tailBefore: string | undefined; // Character immediately before a truncated tail. A newline means the tail starts on a full line.
  let total = 0;
  const decoders = [new StringDecoder('utf8'), new StringDecoder('utf8')];

  const take = (chunk: Buffer, index: number) => {
    total += chunk.length;
    // Stop writing at the file limit and flag truncation. Keep draining the pipes.
    if (fd !== undefined && !fileError && !truncated) {
      const room = message.fileLimit - written;
      const part = chunk.length <= room ? chunk : chunk.subarray(0, Math.max(0, room));
      try {
        // Resume partial writes with the remaining bytes and count only bytes actually written.
        let offset = 0;
        while (offset < part.length) { const n = writeSync(fd, part, offset, part.length - offset); if (n <= 0) throw NO_BYTES_WRITTEN; offset += n; written += n; }
        if (chunk.length > room) truncated = true;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        fileError = `출력 파일에 쓰지 못했어: ${detail}`;
        // Supply complete translations only for the supervisor's zero-byte error. Pass original OS errors to both language arguments.
        const args = error === NO_BYTES_WRITTEN ? { detail: '쓰인 바이트가 없습니다.', detailEn: 'No bytes were written.' } : { detail: metaDetail(detail), detailEn: metaDetail(detail) };
        fileErrorI18n = { key: 'wireWork.command.outputWriteFailed', args };
      }
    }
    tail += decoders[index].write(chunk);
    if (tail.length > message.tailChars * 2) { tailBefore = tail[tail.length - message.tailChars - 1]; tail = tail.slice(-message.tailChars).replace(/^[\uDC00-\uDFFF]/, ''); }
  };

  let spawnError: string | undefined;
  try {
    if (windows) {
      // The job helper launches the shell, cleans up after it and handles supervisor death.
      holdStatusFile = join(tmpdir(), `lair-cmd-${process.pid}-${Date.now()}.json`);
      const env = { ...message.env, LAIR_HOLD_SHELL: message.shell, LAIR_HOLD_CWD: message.cwd, LAIR_HOLD_STATUS: holdStatusFile,
        LAIR_HOLD_ARGS: Buffer.from(JSON.stringify(message.args), 'utf8').toString('base64'), LAIR_HOLD_CS: Buffer.from(HOLD_CSHARP, 'utf8').toString('base64') };
      child = spawn(message.shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(HOLD_SCRIPT, 'utf16le').toString('base64')],
        { cwd: message.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false });
    } else {
      child = spawn(message.shell, message.args, { cwd: message.cwd, env: message.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true, windowsHide: true, shell: false });
    }
  } catch (error) { spawnError = error instanceof Error ? error.message : String(error); }
  if (!child || spawnError) {
    // Attach translation metadata only to fixed supervisor messages. Leave raw OS errors (spawnError) alone.
    void report({ spawnError: spawnError ?? '셸을 띄우지 못했어.', ...(spawnError ? {} : { spawnErrorI18n: { key: 'wireWork.command.shellStartFailed' } satisfies WireText }) });
    return;
  }
  const shell = child;
  shell.stdout?.on('data', (chunk: Buffer) => take(chunk, 0));
  shell.stderr?.on('data', (chunk: Buffer) => take(chunk, 1));
  shell.once('error', error => { if (!shell.pid) void report({ spawnError: error.message }); });
  // Report shell PID, start marker and supervisor PID. Keep the promise so report follows this notification even if the briefly timed lookup takes a while.
  const startedNotice: Promise<void> = shell.pid
    ? readStartId(shell.pid, message.shell).then(startedAt => send({ type: 'started', pid: shell.pid, startedAt, supervisorPid: process.pid }))
    : Promise.resolve();

  let streamsClosed = false;
  shell.once('close', () => { streamsClosed = true; });
  shell.once('exit', (code, signal) => {
    void (async () => {
      const pid = shell.pid!;
      // On macOS and Linux, reap remaining group members the same way after shell success or failure. Descendants that formed new groups may escape.
      // On Windows, the helper already terminated and checked for remaining job processes. Treat missing or erroneous results as unconfirmed. Never taskkill a dead shell PID.
      const hold = windows ? readHold() : undefined;
      const reaped = windows ? hold?.clean === true : await killLadder(pid);
      if (windows && holdStatusFile) { try { rmSync(holdStatusFile, { force: true }); } catch { /* Temporary file. */ } }
      // The shell may have run. Preserve spawnError wording but set unconfirmed so the backend does not infer a pre-launch failure.
      if (windows && hold?.error !== undefined) {
        await report({ spawnError: `작업 개체 도우미 오류: ${hold.error}`, spawnErrorI18n: { key: 'wireWork.command.holdHelperError', args: { detail: metaDetail(String(hold.error)) } } satisfies WireText, unconfirmed: true });
        return;
      }
      const until = Date.now() + STREAM_END_WAIT_MS;
      while (!streamsClosed && Date.now() < until) await delay(50);
      for (const decoder of decoders) tail += decoder.end();
      if (fd !== undefined) { try { closeSync(fd); } catch { /* Already closed. */ } }
      const finalCode = windows ? (typeof hold?.code === 'number' ? hold.code : null) : code;
      if (tail.length > message.tailChars) tailBefore = tail[tail.length - message.tailChars - 1];
      const finalTail = tail.slice(-message.tailChars).replace(/^[\uDC00-\uDFFF]/, '');
      const cut = tailBefore !== undefined && tailBefore !== '\n';
      const resultFileError = writeResultFile(message, { code: finalCode, signal, reaped, truncated, tail: finalTail, tailCut: cut, fileError, fileErrorI18n });
      await startedNotice;
      await report({ code: finalCode, signal, tail: finalTail, tailCut: cut, truncated, fileError, ...(fileError !== undefined && fileErrorI18n ? { fileErrorI18n } : {}), bytes: total, reaped,
        ...(resultFileError === undefined ? {} : { resultFileError }), ...(fd === undefined ? {} : { fileBytes: written }) });
    })();
  });
}

async function report(result: Record<string, unknown>): Promise<void> {
  if (finished) return;
  finished = true;
  await send({ type: 'exit', stopped: stopReason, ...result });
  process.exit(0);
}

/** On backend disconnect or stop, reap the group and report. Exit immediately if the shell is absent or finished. */
function stop(reason: 'stop' | 'disconnect'): void {
  stopReason ??= reason;
  const pid = child?.pid;
  if (!pid || child!.exitCode !== null || child!.signalCode !== null) {
    // After shell exit, the exit handler already runs shutdown. Before launch, exit immediately.
    if (!child) process.exit(0);
    return;
  }
  void killLadder(pid).then(() => {
    // The shell exit event reports the result. Wait once more before exiting in case no report arrives.
    setTimeout(() => process.exit(0), STREAM_END_WAIT_MS + 1000).unref();
  });
}

process.on('message', (message: { type?: string }) => {
  if (message?.type === 'run') run(message as RunMessage);
  else if (message?.type === 'stop') stop('stop');
});
// Backend pipe disconnected, possibly after an app crash. Reap the remaining shell group and exit.
process.on('disconnect', () => stop('disconnect'));
process.on('SIGTERM', () => stop('stop'));
process.on('SIGHUP', () => stop('stop'));
process.on('SIGINT', () => stop('stop'));
void send({ type: 'ready' });
