// Windows-only Job Object holder for model workers.
// Immediately after worker launch pass its PID to a PowerShell 5.1 helper that creates a KILL_ON_JOB_CLOSE job and assigns the worker. Later descendants inherit the job.
// The helper holds the handle and waits on stdin. On a stop line or EOF it terminates the job and reports whether zero processes remain.
// If the helper outside the job dies, handle closure makes Windows terminate remaining processes. Adapted from HOLD_CSHARP and HOLD_SCRIPT in command-supervisor.ts without changing that file.
// Only descendants created after assignment inherit the job. Grandchildren spawned during helper startup and compilation (typically 1–3 seconds) fall outside it.
//   Existing taskkill /T finds those grandchildren only while the worker lives. If the worker exits first they escape cleanup.
// An empty job alone cannot establish successful cleanup (reaped true). The helper performs two more checks.
//   1) Immediately after assignment trace descendants by parent PID and creation order. Assign existing descendants to the job and count failures as unbound.
//   2) After stopping and observing an empty job, query the original PID's descendants again. Never terminate query matches because PID reuse could target unrelated processes.
//   Return false if zero was never observed or descendants remain. Otherwise return null (unverified) even for clean results. Never return true.
//   An intermediate process that exits before assignment breaks the parent chain and hides orphaned grandchildren. Only launching inside the job could guarantee full coverage.
//   Windows cleanup therefore remains unverified at best. Workers active during app shutdown retain unknown outcomes.
// A helper joining the job before launching the worker and passing through standard streams, PID and start time would close this gap and let judgeReapLine return true.
// On helper creation or assignment failure log and fall back to process-tree taskkill without blocking work.
import { spawn, type ChildProcess } from 'node:child_process';
import { logLine } from './app-log';
import { systemPowerShellPath, systemTaskkillPath } from './windows-system';

type Log = (message: string) => void;

export type WindowsJobStop = {
  /** Did a holder for this PID handle the stop? On false the caller falls back to taskkill. */
  handled: boolean;
  /** true requires an empty job, no original descendants and none unbound. false means no observed zero or remaining descendants. null means incomplete verification due to query failure, unbound descendants or possible PID reuse. */
  reaped: boolean | null;
};

const READY_WAIT_MS = 20_000;
const STOP_WAIT_MS = 12_000;

const CSHARP = [
  'using System; using System.Runtime.InteropServices;',
  'public static class LairWinJob {',
  '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr a, string n);',
  '  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr j, int c, IntPtr i, uint l);',
  '  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);',
  '  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr j, int c, IntPtr i, uint l, out uint r);',
  '  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr j, uint c);',
  '  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint a, bool i, int id);',
  '  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);',
  '  static IntPtr job = IntPtr.Zero;',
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
  '    job = h; return true;',
  '  }',
  // Zero on success, otherwise the last Win32 error code.
  '  public static int Attach(int id) {',
  '    IntPtr h = OpenProcess(0x0001 | 0x0100, false, id);',
  '    if (h == IntPtr.Zero) return Marshal.GetLastWin32Error();',
  '    try { return AssignProcessToJobObject(job, h) ? 0 : Marshal.GetLastWin32Error(); } finally { CloseHandle(h); }',
  '  }',
  '  public static void Terminate() { TerminateJobObject(job, 1); }',
  // Live process count in the job or -1 on query failure.
  '  public static int Count() {',
  '    int size = 8 + IntPtr.Size;',
  '    IntPtr p = Marshal.AllocHGlobal(size);',
  '    try {',
  '      for (int i = 0; i < size; i++) Marshal.WriteByte(p, i, 0);',
  '      uint r;',
  '      bool ok = QueryInformationJobObject(job, 3, p, (uint)size, out r);',
  '      if (!ok && Marshal.GetLastWin32Error() != 234) return -1;',
  '      return Marshal.ReadInt32(p, 0);',
  '    } finally { Marshal.FreeHGlobal(p); }',
  '  }',
  '}',
].join('\n');

// Stdout reports "ready" on assignment, "error <reason>" or "reaped <true|false> tree=<clean|left|unknown> unbound=<count>" after stopping. Stop on the first stdin line or EOF.
//   reaped indicates observed zero, tree reports the descendant recheck (unknown on query failure or suspected PID reuse) and unbound counts assignment failures (-1 on query failure).
const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  'function Say($t) { [Console]::Out.WriteLine($t); [Console]::Out.Flush() }',
  // Trace worker descendants by parent PID and creation order. Return $null if the worker PID was reused or the query fails.
  'function Get-Descendants([int]$root, $rootStart) {',
  '  try {',
  '    $all = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate)',
  '    $self = $all | Where-Object { $_.ProcessId -eq $root } | Select-Object -First 1',
  '    if ($self -and $self.CreationDate -ne $rootStart) { return $null }',
  '    $found = New-Object System.Collections.ArrayList',
  '    $queue = New-Object System.Collections.Queue',
  '    $queue.Enqueue(@($root, $rootStart))',
  '    while ($queue.Count -gt 0) {',
  '      $cur = $queue.Dequeue()',
  '      foreach ($p in $all) {',
  '        if ($p.ParentProcessId -eq $cur[0] -and $p.ProcessId -ne $PID -and $p.ProcessId -ne $root -and $p.CreationDate -ge $cur[1] -and -not ($found -contains $p.ProcessId)) {',
  '          [void]$found.Add([int]$p.ProcessId); $queue.Enqueue(@($p.ProcessId, $p.CreationDate))',
  '        }',
  '      }',
  '    }',
  '    return ,@($found)',
  '  } catch { return $null }',
  '}',
  '$unbound = -1; $rootStart = $null',
  'try {',
  '  $target = [int]$env:LAIR_JOB_PID',
  '  $csText = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:LAIR_JOB_CS))',
  "  foreach ($n in 'LAIR_JOB_PID','LAIR_JOB_CS') { Remove-Item ('env:' + $n) -ErrorAction SilentlyContinue }",
  '  Add-Type -TypeDefinition $csText',
  '  try { $rootStart = (Get-CimInstance Win32_Process -Filter ("ProcessId=" + $target) -Property CreationDate).CreationDate } catch { $rootStart = $null }',
  "  if (-not [LairWinJob]::Create()) { throw 'job object' }",
  '  $rc = [LairWinJob]::Attach($target)',
  '  if ($rc -ne 0) { throw ("assign " + $rc) }',
  // Assign preexisting descendants to the job. Count failed assignments such as prior exit or denial as unbound.
  '  if ($rootStart) {',
  '    $early = Get-Descendants $target $rootStart',
  '    if ($null -ne $early) {',
  '      $unbound = 0',
  '      foreach ($d in $early) { if ([LairWinJob]::Attach([int]$d) -ne 0 -and (Get-Process -Id $d -ErrorAction SilentlyContinue)) { $unbound++ } }',
  '    }',
  '  }',
  "  Say 'ready'",
  '} catch {',
  "  Say ('error ' + $_.ToString().Replace(\"`r\", ' ').Replace(\"`n\", ' '))",
  '  exit 1',
  '}',
  '$null = [Console]::In.ReadLine()',
  '[LairWinJob]::Terminate()',
  '$clean = $false; $deadline = (Get-Date).AddSeconds(8)',
  'while ((Get-Date) -lt $deadline) {',
  '  $n = [LairWinJob]::Count()',
  '  if ($n -eq 0) { $clean = $true; break }',
  '  if ($n -lt 0) { break }',
  '  [LairWinJob]::Terminate()',
  '  Start-Sleep -Milliseconds 100',
  '}',
  "$tree = 'unknown'",
  'if ($clean -and $rootStart) {',
  '  $left = Get-Descendants $target $rootStart',
  "  if ($null -ne $left) { $tree = $(if (@($left | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue }).Count -eq 0) { 'clean' } else { 'left' }) }",
  '}',
  "Say ('reaped ' + $clean.ToString().ToLower() + ' tree=' + $tree + ' unbound=' + $unbound)",
  'exit 0',
].join('\n');

/**
 * Interpret the helper's reaped line. Return false for missing or malformed output.
 * Even tree=clean and unbound=0 yield null because worker startup inside the job is not guaranteed.
 * Intermediate processes exiting before assignment can hide orphaned grandchildren by breaking parent links. This function currently never returns true.
 */
export function judgeReapLine(line: string | undefined): boolean | null {
  if (!line) return false;
  const match = /^reaped (true|false) tree=(clean|left|unknown) unbound=(-?\d+)$/.exec(line.trim());
  if (!match) return false;
  if (match[1] !== 'true' || match[2] === 'left') return false;
  return null;
}

type Holder = {
  helper: ChildProcess;
  /** True after worker assignment. False on helper failure, exit or timeout. */
  ready: Promise<boolean>;
  /** Final reaped line from the helper or undefined if it exited without reporting. */
  done: Promise<string | undefined>;
  stopping?: Promise<WindowsJobStop>;
};

const holders = new Map<number, Holder>();

const defaultLog: Log = message => logLine('backend', message);

/** Does this worker PID have a holder? False after stop handling removes it. */
export function hasWindowsJob(pid: number): boolean {
  return holders.has(pid);
}

/**
 * On Windows attach the holder immediately after worker launch and return without waiting or blocking work.
 * Clean up the holder on worker termination to kill remaining descendants. On setup failure log and use existing behavior.
 * Call the returned function after worker exit to detect helper death after assignment but before stop, when job closure would have terminated the worker.
 */
export function attachWindowsJob(child: ChildProcess, log: Log = defaultLog): (() => boolean) | undefined {
  if (process.platform !== 'win32') return undefined;
  const pid = child.pid;
  if (!pid || holders.has(pid)) return undefined;
  let helper: ChildProcess;
  try {
    helper = spawn(systemPowerShellPath(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')], {
      env: { ...process.env, LAIR_JOB_PID: String(pid), LAIR_JOB_CS: Buffer.from(CSHARP, 'utf8').toString('base64') },
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    });
  } catch (error) { log(`작업 개체 보관자를 띄우지 못해 기존 방식(taskkill)으로 돌려(PID ${pid}): ${(error as Error).message}`); return undefined; }
  let resolveReady!: (ok: boolean) => void;
  let resolveDone!: (reapLine: string | undefined) => void;
  const ready = new Promise<boolean>(resolve => { resolveReady = resolve; });
  const done = new Promise<string | undefined>(resolve => { resolveDone = resolve; });
  const holder: Holder = { helper, ready, done };
  holders.set(pid, holder);
  const readyTimer = setTimeout(() => {
    log(`작업 개체 보관자가 ${READY_WAIT_MS / 1000}초 안에 준비되지 않아 기존 방식(taskkill)으로 돌려(PID ${pid})`);
    resolveReady(false);
    try { helper.kill(); } catch { /* Already exited */ }
  }, READY_WAIT_MS);
  readyTimer.unref();
  let buffer = '';
  let reapLine: string | undefined;
  // After reported assignment failure the worker remains outside the job and survives helper death.
  let attachFailed = false;
  let lostBeforeExit = false;
  helper.stdout!.setEncoding('utf8');
  helper.stdout!.on('data', (chunk: string) => {
    buffer += chunk;
    let at: number;
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (line === 'ready') { clearTimeout(readyTimer); resolveReady(true); log(`작업 개체에 작업자를 넣었어(PID ${pid})`); }
      else if (line.startsWith('error')) { attachFailed = true; clearTimeout(readyTimer); log(`작업 개체에 작업자를 넣지 못해 기존 방식(taskkill)으로 돌려(PID ${pid}): ${line.slice(5).trim().slice(0, 300).replace(/[\uD800-\uDBFF]$/, '')}`); resolveReady(false); }
      else if (line.startsWith('reaped')) reapLine = line;
    }
  });
  helper.stdout!.on('error', () => { /* Clean up on close */ });
  helper.stdin!.on('error', () => { /* Helper exited first */ });
  helper.on('error', error => { attachFailed = true; log(`작업 개체 보관자 오류(PID ${pid}): ${error.message}`); resolveReady(false); });
  helper.on('close', code => {
    clearTimeout(readyTimer);
    resolveReady(false);
    if (holders.get(pid) === holder) holders.delete(pid);
    if (!holder.stopping) log(`작업 개체 보관자가 멈춤 요청 없이 끝났어(PID ${pid}, 종료 코드 ${String(code)}). 작업 개체가 닫혀 OS 가 남은 프로세스를 끝낸다`);
    resolveDone(reapLine);
  });
  // Clean up the holder and terminate remaining job descendants on worker exit. Use exit because descendants holding stdout or stderr can prevent close.
  child.once('exit', () => {
    // A missing helper before stop indicates job closure terminated the worker. Check process liveness directly regardless of close order.
    if (!attachFailed && !holder.stopping) lostBeforeExit = !processAlive(helper);
    void stopWindowsJob(pid, log).then(stop => { if (stop.handled) log(`작업자 종료로 작업 개체를 정리했어(PID ${pid}, ${stop.reaped === true ? '남은 프로세스 0 확인' : stop.reaped === null ? '빠진 자손 없음을 확인하지 못함' : '남은 프로세스 확인 못 함'})`); });
  });
  // Include assignment failures processed after shell exit. The caller waits for helper close so all output has been read.
  return () => lostBeforeExit && !attachFailed;
}

function processAlive(proc: ChildProcess): boolean {
  if (proc.exitCode !== null || proc.signalCode !== null || !proc.pid) return false;
  // Signal zero checks only whether the process is still alive on Windows too.
  try { process.kill(proc.pid, 0); return true; } catch { return false; }
}

/** The job fallback also terminates shell descendants and waits for taskkill to exit. */
export function killWindowsTree(pid: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const killer = spawn(systemTaskkillPath(), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.once('error', reject);
    killer.once('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`taskkill failed: ${String(code)}`));
    });
  });
}

/** Wait at most ms for helper close. Return true if closed. */
async function closedWithin(holder: Holder, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const closed = await Promise.race([holder.done.then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); timer.unref(); })]);
  if (timer) clearTimeout(timer);
  return closed;
}

/**
 * Terminate this PID's job and check for zero remaining processes. Repeated calls for the same PID share one execution and result.
 * Even for an unready holder wait for exit before returning handled false so the caller can use taskkill.
 */
export function stopWindowsJob(pid: number, log: Log = defaultLog): Promise<WindowsJobStop> {
  const holder = holders.get(pid);
  if (!holder) return Promise.resolve({ handled: false, reaped: false });
  holder.stopping ??= (async (): Promise<WindowsJobStop> => {
    if (!(await holder.ready)) {
      try { holder.helper.kill(); } catch { /* Already exited */ }
      await closedWithin(holder, STOP_WAIT_MS);
      return { handled: false, reaped: false };
    }
    try { holder.helper.stdin!.write('stop\n'); holder.helper.stdin!.end(); } catch { /* An already closed stream is equivalent to EOF */ }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answered = await Promise.race([holder.done.then(line => ({ line })), new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), STOP_WAIT_MS); timer.unref(); })]);
    if (timer) clearTimeout(timer);
    if (answered === 'timeout') {
      // Terminate an unresponsive helper to close the job handle and let Windows kill remaining processes. Return reaped false without confirmation.
      log(`작업 개체 보관자가 ${STOP_WAIT_MS / 1000}초 안에 정리 확인을 알리지 않아 도우미를 끝내(PID ${pid})`);
      if (holder.helper.pid) {
        try { await killWindowsTree(holder.helper.pid); } catch { try { holder.helper.kill(); } catch { /* Already exited */ } }
      }
      // If the helper still fails to close, return unhandled without waiting indefinitely so the caller can taskkill the shell tree.
      if (!(await closedWithin(holder, STOP_WAIT_MS))) {
        log(/* i18n-keep: internal log message hidden from users */ `작업 개체 보관자가 끝나지 않아 기존 방식(taskkill)으로 돌려(PID ${pid})`);
        return { handled: false, reaped: false };
      }
      return { handled: true, reaped: false };
    }
    const reaped = judgeReapLine(answered.line);
    if (reaped !== true) log(`작업 개체 정리 판정(PID ${pid}): ${answered.line ?? '도우미가 확인을 알리지 않음'}`);
    return { handled: true, reaped };
  })();
  return holder.stopping;
}
