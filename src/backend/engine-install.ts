// Download and run the official installer in separate steps with user privileges.
// Avoid pipes. Capture descendants in a process group on macOS or via a supervisor in a dedicated Windows job object.
// runEngineUpdate takes one execution plan through the same steps.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { processes } from './process-native';
import type { OutputSnap } from './process-native-installs';
import { ENGINE_LABELS, type EngineId, type EngineInstallPhase } from '../shared/contracts';
import { logLine } from './app-log';
import { systemPowerShellPath, windowsSystemRoot } from './windows-system';
import { wire, WireError, type WireText } from '../shared/i18n/wire';
import { ENGINE_COMMANDS } from '../shared/engine-command-data';

const LIMIT_MS = 10 * 60 * 1000;
const STRIP = ['CODEX_INSTALL_DIR', 'CODEX_HOME', 'GROK_BIN_DIR', 'GROK_HOME'];

const SOURCES: Record<'claude' | 'codex' | 'grok' | 'kiro' | 'agy' | 'cursor', { sh: string; ps1: string; shell: string }> = {
  cursor: { sh: 'https://cursor.com/install', ps1: 'https://cursor.com/install?win32=true', shell: '/bin/bash' },
  claude: { sh: 'https://claude.ai/install.sh', ps1: 'https://claude.ai/install.ps1', shell: '/bin/bash' },
  grok: { sh: 'https://x.ai/cli/install.sh', ps1: 'https://x.ai/cli/install.ps1', shell: '/bin/bash' },
  agy: { sh: 'https://antigravity.google/cli/install.sh', ps1: 'https://antigravity.google/cli/install.ps1', shell: '/bin/bash' },
  kiro: { sh: 'https://cli.kiro.dev/install', ps1: 'https://cli.kiro.dev/install.ps1', shell: '/bin/bash' },
  codex: { sh: 'https://chatgpt.com/codex/install.sh', ps1: 'https://chatgpt.com/codex/install.ps1', shell: '/bin/sh' },
};

/** Truncation notice appended to output. Send wireSetup.install.outputOmitted via tailNoteI18n for localization. */
export const OUTPUT_OMITTED_NOTE = '\n…(일부 출력 생략)';
/** If job creation fails, terminate only the parent tree. Children cannot be tracked once the parent exits. Send wireSetup.install.jobFallback via tailI18n. */
export const JOB_OBJECT_FALLBACK = '작업 개체를 만들지 못했어. 부모 나무 끝내기(taskkill /T /F)로 대신한다. 부모가 먼저 끝나면 남은 자식은 추적하지 못한다.';

/** Keep cleanup pending while the group survives SIGKILL. After this limit, notify and keep watching with the lock held. */
const CLEANUP_CAP_MS = 30_000;
/** Maximum wait for stdout/stderr end or close in macOS runGrouped finish. */
const STREAM_END_WAIT_MS = 100;
/** Overall installer cleanup deadline on shutdown, ahead of the 25-second desktop close limit. */
export const SHUTDOWN_CLEANUP_MS = 8_000;

interface InstallProc { engine: EngineId; jobId: string; pid: number; pgid: number }
const liveProcs: InstallProc[] = [];
/** Keep groups surviving the shutdown deadline locked here while processes remain. */
const leftoverGroups: InstallProc[] = [];
const abandonedJobs = new Set<string>();
const groupCleanup = new Map<number, Promise<void>>();
let shutdownAttempt: { at: number } | undefined;

/** Scope shutdown cleanup to this attempt, with a separate deadline per attempt. */
export function runInstallShutdown<T>(run: () => Promise<T>): Promise<T> {
  const attempt = { at: Date.now() };
  shutdownAttempt = attempt;
  return run().finally(() => {
    if (shutdownAttempt === attempt) shutdownAttempt = undefined;
  });
}

function shutdownExpired(): boolean {
  return shutdownAttempt !== undefined && Date.now() - shutdownAttempt.at >= SHUTDOWN_CLEANUP_MS;
}

function watchChild(engine: EngineId, jobId: string, child: ChildProcess): InstallProc | undefined {
  const pid = child.pid;
  if (!pid) return;
  const row: InstallProc = { engine, jobId, pid, pgid: pid };
  liveProcs.push(row);
  return row;
}

function dropWatch(row: InstallProc | undefined): void {
  if (!row) return;
  const index = liveProcs.indexOf(row);
  if (index >= 0) liveProcs.splice(index, 1);
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

function groupMembers(pgid: number): number[] {
  if (process.platform === 'win32') return pidAlive(pgid) ? [pgid] : [];
  try {
    const out = execFileSync('/bin/ps', ['-ax', '-o', 'pid=,pgid='], { encoding: 'utf8', timeout: 1_000, maxBuffer: 4 * 1024 * 1024 });
    const ids: number[] = [];
    for (const line of out.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (match && Number(match[2]) === pgid) ids.push(Number(match[1]));
    }
    return ids.length ? ids : (groupAlive(pgid) ? [pgid] : []);
  } catch {
    return groupAlive(pgid) ? [pgid] : [];
  }
}

function procAlive(row: InstallProc): boolean {
  return process.platform === 'win32' ? pidAlive(row.pid) : groupAlive(row.pgid);
}

/** Remove vanished leftover entries and log one line without starting another timer. */
function pruneLeftover(engine?: EngineId): void {
  for (let index = leftoverGroups.length - 1; index >= 0; index -= 1) {
    const row = leftoverGroups[index];
    if (engine !== undefined && row.engine !== engine) continue;
    if (procAlive(row)) continue;
    installLog(row.engine, `leftover job ${row.jobId} pgid ${row.pgid} cleared`);
    leftoverGroups.splice(index, 1);
  }
}

/** True if this engine still has a live leftover installer group. */
export function engineHasLeftoverInstall(engine: EngineId): boolean {
  pruneLeftover(engine);
  return leftoverGroups.some(row => row.engine === engine);
}

/** Never record surviving processes as successfully cleaned up. Retain only PID, PGID and job ID in leftovers. */
function abandonProc(pid: number): void {
  const row = liveProcs.find(item => item.pid === pid || item.pgid === pid);
  if (!row) {
    const line = `engine-install unknown leftover pid ${pid} (tracking row missing)`;
    logLine('backend', line);
    return;
  }
  dropWatch(row);
  if (!procAlive(row)) return;
  const members = process.platform === 'win32' ? [row.pid] : groupMembers(row.pgid);
  installLog(row.engine, `leftover job ${row.jobId} pgid ${row.pgid} pid ${members.join(' ')}`);
  abandonedJobs.add(row.jobId);
  leftoverGroups.push(row);
}

export interface InstallResult {
  ok: boolean;
  kind: 'ok' | 'download' | 'execute' | 'timeout' | 'cancel';
  detail: string;
  /** Localization key and arguments for detail. The UI uses wireLocal. */
  detailI18n?: WireText;
  tail: string;
  jobFallback?: string;
  /** Raw output suffix for failure classification, combining stream tails. Keep it out of the UI. */
  raw?: string;
  /** Command for manual execution after errors such as permission failures. Keep separate from detail. */
  command?: string;
}

/** Single update plan shared by macOS, Linux, the Windows supervisor and the Windows fallback. */
export interface UpdatePlan {
  engine: EngineId;
  file: string;
  args: string[];
  /** Environment additions such as CODEX_NON_INTERACTIVE and GROK_CHANNEL. */
  env: Record<string, string>;
  /** Rerun the official Codex or Grok installer via the existing install flow, ignoring file and args. */
  installer: boolean;
  /** Copyable command for manual execution on failure. */
  command?: string;
}

export interface InstallHandle {
  cancel(): void;
  done: Promise<InstallResult>;
}

const NPM_INSTALL: Partial<Record<EngineId, string>> = { opencode: 'opencode-ai', qwen: '@qwen-code/qwen-code', gemini: '@google/gemini-cli', copilot: '@github/copilot' };
function installerSource(engine: EngineId): typeof SOURCES[keyof typeof SOURCES] {
  if (!(engine in SOURCES)) throw new WireError(wire('wireEngine.install.useNpm'), '이 엔진은 npm 설치 명령을 사용하세요.');
  return SOURCES[engine as keyof typeof SOURCES];
}
export function manualInstallCommand(engine: EngineId): string {
  if (!NPM_INSTALL[engine]) installerSource(engine);
  const install = ENGINE_COMMANDS[engine].install;
  return process.platform === 'win32' ? install.windows : install.unix;
}

function installLog(engine: EngineId, text: string): void {
  const line = `engine-install ${engine} ${text}`;
  logLine('backend', line);
}

class InstallOutput {
  private readonly api = processes();
  private readonly state = this.api.installStart();
  private current = '';

  pushBytes(stream: number, chunk: Buffer): void {
    this.current = this.api.installFeed(this.state, stream, chunk) ?? this.current;
  }

  poll(base: string, status: string, mode: 0 | 1 | 2) {
    const result = this.api.installPoll(this.state, base, status, mode);
    this.current = result.tail ?? this.current;
    return result;
  }

  tail(): string {
    return this.current;
  }

  finish(): OutputSnap {
    return this.api.installFinish(this.state, OUTPUT_OMITTED_NOTE, '', 0);
  }
}

function sanitizeDisplayText(text: string): string {
  const api = processes();
  return api.installFinish(api.installStart(), '', text, 1).tail;
}

function notFoundLine(tail: string): string {
  const api = processes();
  return api.installFinish(api.installStart(), '', tail, 2).line;
}

function policySuffix(command?: string): string {
  return command ? ` 회사 컴퓨터면 관리자가 허용한 설치 방법을 써 줘. 직접 설치: ${command}` : '';
}

function detailOf(engine: EngineId, kind: InstallResult['kind'], snap: OutputSnap, fallbackLine?: string): { detail: string; detailI18n?: WireText } {
  const command = snap.policy ? manualInstallCommand(engine) : undefined;
  const suffix = policySuffix(command);
  if (kind === 'ok') return { detail: suffix };
  if (kind === 'cancel') {
    const detail = `설치를 취소했어.${suffix}`;
    return { detail, detailI18n: command ? wire('wireEngine.install.fail.cancelPolicy', { command }) : wire('wireEngine.install.fail.cancel') };
  }
  if (kind === 'execute') {
    const lines = snap.lines ? `\n${snap.lines}` : '';
    const detail = `실행 실패.${lines}${suffix}`;
    return { detail, detailI18n: command ? wire('wireEngine.install.fail.executePolicy', { lines, command }) : wire('wireEngine.install.fail.execute', { lines }) };
  }
  const extra = snap.line || fallbackLine || '';
  const line = extra ? ` ${extra}` : '';
  const detail = `${kind === 'timeout' ? '설치가 10분을 넘겼어.' : '받기 실패.'}${line}${suffix}`;
  if (kind === 'timeout') return { detail, detailI18n: command ? wire('wireEngine.install.fail.timeoutPolicy', { line, command }) : wire('wireEngine.install.fail.timeout', { line }) };
  if (!snap.line && fallbackLine) return { detail, detailI18n: command ? wire('wireEngine.install.fail.downloadCurlPolicy', { command }) : wire('wireEngine.install.fail.downloadCurl') };
  return { detail, detailI18n: command ? wire('wireEngine.install.fail.downloadPolicy', { line, command }) : wire('wireEngine.install.fail.download', { line }) };
}

function installerEnv(engine: EngineId, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (STRIP.some(name => name.toUpperCase() === key.toUpperCase())) delete env[key];
  }
  if (engine === 'codex' && process.platform !== 'win32') env.CODEX_NON_INTERACTIVE = '1';
  // Overlay plan variables on the installer environment (CODEX_NON_INTERACTIVE and GROK_CHANNEL for official reruns).
  Object.assign(env, extra);
  return env;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolvePromise => { setTimeout(resolvePromise, ms).unref(); });
}

function streamSettled(stream: ChildProcess['stdout']): Promise<void> {
  if (!stream) return Promise.resolve();
  if (stream.readableEnded || stream.destroyed) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      stream.removeListener('end', done);
      stream.removeListener('close', done);
      stream.removeListener('error', done);
      resolve();
    };
    stream.once('end', done);
    stream.once('close', done);
    stream.once('error', done);
  });
}

function groupAlive(pid: number): boolean {
  try { process.kill(-pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(-pid, signal); } catch { /* Group gone. */ }
}

/** Share one cleanup promise per group between the timer and close wait. */
function cleanupGroup(pid: number, onStuck: () => void): Promise<void> {
  const existing = groupCleanup.get(pid);
  if (existing) return existing;
  const promise = killGroup(pid, onStuck).finally(() => { groupCleanup.delete(pid); });
  groupCleanup.set(pid, promise);
  return promise;
}

/**
 * Wait for the group to disappear. Ordinary cancellation keeps watching with the lock held even after SIGKILL.
 * On shutdown, return within SHUTDOWN_CLEANUP_MS after recording any survivors.
 */
async function killGroup(pid: number, onStuck: () => void): Promise<void> {
  if (!groupAlive(pid)) return;
  const giveUp = async (): Promise<boolean> => {
    signalGroup(pid, 'SIGKILL');
    await delay(200);
    if (!groupAlive(pid)) return true;
    abandonProc(pid);
    return false;
  };
  if (shutdownExpired()) { await giveUp(); return; }
  signalGroup(pid, 'SIGTERM');
  const termEnd = Date.now() + 5_000;
  while (Date.now() < termEnd) {
    if (!groupAlive(pid)) return;
    if (shutdownExpired()) { await giveUp(); return; }
    await delay(200);
  }
  if (!groupAlive(pid)) return;
  signalGroup(pid, 'SIGKILL');
  if (shutdownExpired()) { await giveUp(); return; }
  const start = Date.now();
  let noted = false;
  while (groupAlive(pid)) {
    if (shutdownExpired()) {
      await delay(200);
      if (!groupAlive(pid)) return;
      abandonProc(pid);
      return;
    }
    if (!noted && Date.now() - start >= CLEANUP_CAP_MS) {
      noted = true;
      onStuck();
    }
    await delay(noted ? 1_000 : 200);
  }
}

function taskkillExe(): string {
  const root = windowsSystemRoot();
  return win32.join(root, 'System32', 'taskkill.exe');
}

/** Private temp directory for this installation. Remove only this directory when done. */
function jobDir(jobId: string): string {
  if (!/^[A-Za-z0-9-]{8,80}$/.test(jobId)) throw new WireError(wire('wireEngine.install.badJobId'), '설치 작업 번호가 올바르지 않아.');
  const dir = join(tmpdir(), 'lair-next-engine-install', jobId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

interface ChildEnd { code: number | null; why: 'ok' | 'timeout' | 'cancel' | 'error'; snap: OutputSnap }

/** Download or execute in a new macOS process group. Return what is needed to hold the lock until the group empties even after parent exit. */
function runGrouped(command: string, args: string[], env: NodeJS.ProcessEnv, onTail: (tail: string) => void,
  deadline: number, cancelled: () => boolean,   hold: { current?: ChildProcess }, onStuck: () => void,
  engine: EngineId, jobId: string): Promise<ChildEnd> {
  const child = spawn(command, args, {
    cwd: tmpdir(), env, detached: true, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  hold.current = child;
  const tracked = watchChild(engine, jobId, child);
  const output = new InstallOutput();
  const emit = () => { onTail(output.tail()); };
  const onStdout = (chunk: Buffer) => { output.pushBytes(0, chunk); emit(); };
  const onStderr = (chunk: Buffer) => { output.pushBytes(1, chunk); emit(); };
  child.stdout?.on('data', onStdout);
  child.stderr?.on('data', onStderr);
  return new Promise(resolvePromise => {
    let settled = false;
    let finalizing = false;
    let stopping = false;
    const detachOutput = () => {
      child.stdout?.removeListener('data', onStdout);
      child.stderr?.removeListener('data', onStderr);
    };
    const finish = async (value: Omit<ChildEnd, 'snap'>) => {
      if (settled || finalizing) return;
      finalizing = true;
      await Promise.race([
        Promise.all([streamSettled(child.stdout), streamSettled(child.stderr)]),
        delay(STREAM_END_WAIT_MS),
      ]);
      detachOutput();
      if (settled) return;
      settled = true;
      clearInterval(timer);
      dropWatch(tracked);
      resolvePromise({ ...value, snap: output.finish() });
    };
    const timer = setInterval(() => {
      if (stopping || !child.pid) return;
      if (cancelled() || Date.now() >= deadline) {
        stopping = true;
        const why = cancelled() ? 'cancel' : 'timeout';
        void cleanupGroup(child.pid, onStuck).then(() => finish({ code: null, why }));
      }
    }, 200);
    child.once('error', () => { void finish({ code: null, why: 'error' }); });
    child.once('close', code => {
      if (stopping) return;
      if (cancelled() || Date.now() >= deadline) return;
      const pid = child.pid;
      if (!pid) { void finish({ code, why: 'ok' }); return; }
      void (async () => {
        while (Date.now() < deadline && !cancelled() && !shutdownExpired()) {
          if (!groupAlive(pid)) { void finish({ code, why: 'ok' }); return; }
          await delay(200);
        }
        await cleanupGroup(pid, onStuck);
        void finish({ code, why: cancelled() ? 'cancel' : 'timeout' });
      })();
    });
  });
}

async function runMac(engine: EngineId, jobId: string, dir: string, onPhase: (phase: EngineInstallPhase, tail: string) => void, deadline: number, cancelled: () => boolean, onStuck: () => void, extraEnv: Record<string, string> = {}): Promise<InstallResult> {
  const file = join(dir, 'install.sh');
  const source = installerSource(engine);
  const hold: { current?: ChildProcess } = {};
  let tail = '';
  const note = (text: string) => { tail = text; onPhase('receiving', tail); };
  try {
    onPhase('receiving', '');
    const received = await runGrouped('/usr/bin/curl', ['-fsSL', '--proto', '=https', source.sh, '-o', file], installerEnv(engine, extraEnv), note, deadline, cancelled, hold, onStuck, engine, jobId);
    tail = received.snap.tail;
    if (received.why === 'cancel' || received.why === 'timeout') return { ok: false, kind: received.why, ...detailOf(engine, received.why, received.snap), tail };
    let size = 0;
    try { size = statSync(file).size; } catch { size = 0; }
    if (received.code !== 0 || size < 1 || received.why === 'error') {
      return { ok: false, kind: 'download', ...detailOf(engine, 'download', received.snap, 'curl이 파일을 받지 못했어.'), tail };
    }
    onPhase('installing', tail);
    const ran = await runGrouped(source.shell, [file], installerEnv(engine, extraEnv), text => { tail = text; onPhase('installing', text); }, deadline, cancelled, hold, onStuck, engine, jobId);
    tail = ran.snap.tail || tail;
    if (ran.why === 'cancel' || ran.why === 'timeout') return { ok: false, kind: ran.why, ...detailOf(engine, ran.why, ran.snap), tail };
    if (ran.code !== 0 || ran.why === 'error') return { ok: false, kind: 'execute', ...detailOf(engine, 'execute', ran.snap), tail, raw: ran.snap.raw };
    return { ok: true, kind: 'ok', detail: '', tail };
  } finally {
    try { rmSync(file, { force: true }); } catch { /* Already gone. */ }
  }
}

/** The supervisor creates and joins a job object before spawning the download or execution child. Save the parent exit code, wait until alone, then exit with that code. */
function watcherScript(plan = false): string {
  const head = [
    "$ErrorActionPreference = 'Continue'",
    "$status = $env:LAIR_INSTALL_STATUS",
    "function Write-Stage([string]$name) { Set-Content -LiteralPath $status -Value $name -Encoding ascii }",
    "$csharp = @'",
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class LairJob {',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  public static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);',
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    '  public static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr info, uint length);',
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    '  public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);',
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    '  public static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, IntPtr info, uint length, out uint returned);',
    '  [DllImport("kernel32.dll")]',
    '  public static extern IntPtr GetCurrentProcess();',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  public struct BasicLimit {',
    '    public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;',
    '    public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;',
    '    public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;',
    '  }',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  public struct IoCounters {',
    '    public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount;',
    '    public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount;',
    '  }',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  public struct ExtendedLimit {',
    '    public BasicLimit BasicLimitInformation; public IoCounters IoInfo;',
    '    public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;',
    '  }',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  public struct Accounting {',
    '    public long TotalUserTime; public long TotalKernelTime; public long ThisPeriodTotalUserTime; public long ThisPeriodTotalKernelTime;',
    '    public uint TotalPageFaultCount; public uint TotalProcesses; public uint ActiveProcesses; public uint TotalTerminatedProcesses;',
    '  }',
    '  public static IntPtr Open() {',
    '    IntPtr job = CreateJobObject(IntPtr.Zero, null);',
    '    if (job == IntPtr.Zero) return IntPtr.Zero;',
    '    ExtendedLimit info = new ExtendedLimit();',
    '    info.BasicLimitInformation.LimitFlags = 0x2000;',
    '    int size = Marshal.SizeOf(info);',
    '    IntPtr ptr = Marshal.AllocHGlobal(size);',
    '    try {',
    '      Marshal.StructureToPtr(info, ptr, false);',
    '      if (!SetInformationJobObject(job, 9, ptr, (uint)size)) return IntPtr.Zero;',
    '    } finally { Marshal.FreeHGlobal(ptr); }',
    '    if (!AssignProcessToJobObject(job, GetCurrentProcess())) return IntPtr.Zero;',
    '    return job;',
    '  }',
    '  public static int ActiveCount(IntPtr job) {',
    '    int size = Marshal.SizeOf(typeof(Accounting));',
    '    IntPtr ptr = Marshal.AllocHGlobal(size);',
    '    try {',
    '      uint returned;',
    '      if (!QueryInformationJobObject(job, 1, ptr, (uint)size, out returned)) return -1;',
    '      Accounting row = (Accounting)Marshal.PtrToStructure(ptr, typeof(Accounting));',
    '      return (int)row.ActiveProcesses;',
    '    } finally { Marshal.FreeHGlobal(ptr); }',
    '  }',
    '}',
    "'@",
    '$job = [IntPtr]::Zero',
    'try {',
    '  Add-Type -TypeDefinition $csharp -ErrorAction Stop',
    '  $job = [LairJob]::Open()',
    '  if ($job -eq [IntPtr]::Zero) { throw "job" }',
    '} catch {',
    "  Write-Stage 'no-job'",
    '  exit 81',
    '}',
    'function Get-Active { return [LairJob]::ActiveCount($job) }',
    'function Wait-OnlySelf {',
    '  $deadline = [int64]$env:LAIR_INSTALL_DEADLINE',
    '  while ($true) {',
    '    if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $deadline) { exit 99 }',
    '    $active = Get-Active',
    '    if ($active -eq 1) { return }',
    '    Start-Sleep -Milliseconds 300',
    '  }',
    '}',
    'function Invoke-Child([string]$command, [string]$stage) {',
    "  $ps = Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'",
    "  $out = $env:LAIR_INSTALL_FILE + '.' + $stage + '.out.txt'",
    "  $err = $env:LAIR_INSTALL_FILE + '.' + $stage + '.err.txt'",
    "  $proc = Start-Process -FilePath $ps -ArgumentList @('-NoProfile','-NonInteractive','-Command',$command) -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err",
    '  if ($null -eq $proc -or $null -eq $proc.ExitCode) { return 1 }',
    '  return [int]$proc.ExitCode',
    '}',
  ];
  // Skip download for updates. Run only the plan via Start-Process during execution and propagate its exit code. Node quotes arguments and passes them through the environment.
  const planTail = [
    'function Invoke-Plan {',
    "  $out = $env:LAIR_INSTALL_FILE + '.execute.out.txt'",
    "  $err = $env:LAIR_INSTALL_FILE + '.execute.err.txt'",
    "  if ([string]::IsNullOrWhiteSpace($env:LAIR_PLAN_FILE)) { return 2 }",
    "  if ([string]::IsNullOrWhiteSpace($env:LAIR_PLAN_ARGS)) {",
    "    $proc = Start-Process -FilePath $env:LAIR_PLAN_FILE -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err",
    '  } else {',
    "    $proc = Start-Process -FilePath $env:LAIR_PLAN_FILE -ArgumentList $env:LAIR_PLAN_ARGS -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err",
    '  }',
    '  if ($null -eq $proc -or $null -eq $proc.ExitCode) { return 1 }',
    '  return [int]$proc.ExitCode',
    '}',
    "Write-Stage 'execute'",
    '$code = Invoke-Plan',
    'Wait-OnlySelf',
    'if ($null -eq $code) { exit 1 }',
    'exit $code',
  ];
  const installTail = [
    "$download = @'",
    "$ErrorActionPreference='Stop'; $url=$env:LAIR_INSTALL_URL; $file=$env:LAIR_INSTALL_FILE; if ([string]::IsNullOrWhiteSpace($url) -or [string]::IsNullOrWhiteSpace($file)) { exit 2 }; $body=Invoke-RestMethod -Uri $url; if ($null -eq $body) { exit 1 }; [System.IO.File]::WriteAllText($file, [string]$body); if (-not (Test-Path -LiteralPath $file) -or (Get-Item -LiteralPath $file).Length -lt 1) { exit 1 }",
    "'@",
    "$execute = @'",
    "$file=$env:LAIR_INSTALL_FILE; if ($env:LAIR_INSTALL_CODEX -eq '1') { $env:CODEX_NON_INTERACTIVE='1' }; $body=[System.IO.File]::ReadAllText($file); Invoke-Expression $body; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }",
    "'@",
    "Write-Stage 'download'",
    "$code = Invoke-Child $download 'download'",
    'Wait-OnlySelf',
    'if ($code -ne 0) { exit $code }',
    "Write-Stage 'execute'",
    "$code = Invoke-Child $execute 'execute'",
    'Wait-OnlySelf',
    'if ($null -eq $code) { exit 1 }',
    'exit $code',
  ];
  return [...head, ...(plan ? planTail : installTail)].join('\r\n');
}

/** Quote one Windows argument per MSVCRT rules, doubling backslashes before quotes and at the end. */
function quoteWinArg(arg: string): string {
  if (arg !== '' && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let slashes = 0;
  for (const ch of arg) {
    if (ch === '\\') { slashes += 1; continue; }
    if (ch === '"') { out += '\\'.repeat(slashes * 2 + 1) + '"'; slashes = 0; continue; }
    out += '\\'.repeat(slashes) + ch;
    slashes = 0;
  }
  return `${out}${'\\'.repeat(slashes * 2)}"`;
}

async function runWindows(engine: EngineId, jobId: string, dir: string, onPhase: (phase: EngineInstallPhase, tail: string) => void, deadline: number, cancelled: () => boolean,
  extraEnv: Record<string, string> = {}, plan?: UpdatePlan): Promise<InstallResult> {
  const file = win32.join(dir, 'install.ps1');
  const status = win32.join(dir, 'status.txt');
  // Overlay plan variables on the app environment. Official reruns use the existing installer environment with location variables removed.
  const env = plan ? mergePlanEnv(plan.env) : installerEnv(engine, extraEnv);
  env.LAIR_INSTALL_URL = plan ? '' : installerSource(engine).ps1;
  env.LAIR_INSTALL_FILE = file;
  env.LAIR_INSTALL_STATUS = status;
  env.LAIR_INSTALL_CODEX = engine === 'codex' ? '1' : '0';
  env.LAIR_INSTALL_DEADLINE = String(deadline);
  if (plan) {
    env.LAIR_PLAN_FILE = plan.file;
    env.LAIR_PLAN_ARGS = plan.args.map(quoteWinArg).join(' ');
  }
  onPhase(plan ? 'installing' : 'receiving', '');
  const watched = await runWatcher(env, onPhase, deadline, cancelled, engine, jobId, plan !== undefined);
  const { stage, download } = new InstallOutput().poll('', status, 0);
  if (stage === 3 || watched.code === 81) {
    installLog(engine, 'job-object unavailable');
    const fallback = await runWindowsFallback(engine, jobId, env, onPhase, deadline, cancelled, plan);
    return { ...fallback, jobFallback: JOB_OBJECT_FALLBACK, detail: fallback.ok ? fallback.detail : `${fallback.detail} ${JOB_OBJECT_FALLBACK}`, ...(fallback.ok ? {} : { detailI18n: undefined }) };
  }
  if (stage === 0 && watched.snap.blocked) {
    installLog(engine, 'policy');
    const line = watched.snap.line;
    const command = !plan && watched.snap.policy ? manualInstallCommand(engine) : undefined;
    const detail = `실행 정책이 감시 단계를 막았어.${line ? ` ${line}` : ''}${policySuffix(command)}`;
    const detailI18n = command ? wire('wireEngine.install.fail.watchBlockedPolicy', { line: line ? ` ${line}` : '', command }) : wire('wireEngine.install.fail.watchBlocked', { line: line ? ` ${line}` : '' });
    return { ok: false, kind: 'execute', detail, detailI18n, tail: watched.snap.tail };
  }
  return mapWindows(engine, watched, download, plan !== undefined);
}

interface WinEnd { code: number | null; why: 'ok' | 'timeout' | 'cancel' | 'error'; snap: OutputSnap }

function encodeCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** Pass supervisor code via -EncodedCommand instead of -File. Diagnose execution policy from output independently of script files. */
function runWatcher(env: NodeJS.ProcessEnv, onPhase: (phase: EngineInstallPhase, tail: string) => void,
  deadline: number, cancelled: () => boolean, engine: EngineId, jobId: string, plan = false): Promise<WinEnd> {
  const file = env.LAIR_INSTALL_FILE ?? '';
  const child = spawn(systemPowerShellPath(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodeCommand(watcherScript(plan))], {
    cwd: tmpdir(), env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return finishWindowsChild(child, (tail, stage) => onPhase(stage, tail), deadline, cancelled, false, engine, jobId, {
    status: env.LAIR_INSTALL_STATUS ?? '',
    file,
  });
}

/** Download and run directly without a job object. Cancel with taskkill /T /F. Skip waiting for grandchildren after parent exit. */
async function runWindowsFallback(engine: EngineId, jobId: string, env: NodeJS.ProcessEnv, onPhase: (phase: EngineInstallPhase, tail: string) => void,
  deadline: number, cancelled: () => boolean, plan?: UpdatePlan): Promise<InstallResult> {
  const ps = systemPowerShellPath();
  if (plan) {
    // Run only the plan without downloading the official installer again.
    onPhase('installing', JOB_OBJECT_FALLBACK);
    const ran = await finishWindowsChild(spawn(plan.file, plan.args, {
      cwd: tmpdir(), env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    }), tail => onPhase('installing', tail), deadline, cancelled, true, plan.engine, jobId);
    return planResult(ran);
  }
  const download = "$ErrorActionPreference='Stop'; $url=$env:LAIR_INSTALL_URL; $file=$env:LAIR_INSTALL_FILE; if ([string]::IsNullOrWhiteSpace($url) -or [string]::IsNullOrWhiteSpace($file)) { exit 2 }; $body=Invoke-RestMethod -Uri $url; if ($null -eq $body) { exit 1 }; [System.IO.File]::WriteAllText($file, [string]$body); if (-not (Test-Path -LiteralPath $file) -or (Get-Item -LiteralPath $file).Length -lt 1) { exit 1 }";
  onPhase('receiving', JOB_OBJECT_FALLBACK);
  const received = await finishWindowsChild(spawn(ps, ['-NoProfile', '-NonInteractive', '-Command', download], {
    cwd: tmpdir(), env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  }), tail => onPhase('receiving', tail), deadline, cancelled, true, engine, jobId);
  if (received.why === 'cancel' || received.why === 'timeout') return { ok: false, kind: received.why, ...detailOf(engine, received.why, received.snap), tail: received.snap.tail };
  if (received.code !== 0 || received.why === 'error') return { ok: false, kind: 'download', ...detailOf(engine, 'download', received.snap), tail: received.snap.tail };
  const execute = "$file=$env:LAIR_INSTALL_FILE; if ($env:LAIR_INSTALL_CODEX -eq '1') { $env:CODEX_NON_INTERACTIVE='1' }; $body=[System.IO.File]::ReadAllText($file); Invoke-Expression $body; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }";
  onPhase('installing', received.snap.tail);
  const ran = await finishWindowsChild(spawn(ps, ['-NoProfile', '-NonInteractive', '-Command', execute], {
    cwd: tmpdir(), env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  }), tail => onPhase('installing', tail), deadline, cancelled, true, engine, jobId);
  if (ran.why === 'cancel' || ran.why === 'timeout') return { ok: false, kind: ran.why, ...detailOf(engine, ran.why, ran.snap), tail: ran.snap.tail };
  if (ran.code !== 0 || ran.why === 'error') return { ok: false, kind: 'execute', ...detailOf(engine, 'execute', ran.snap), tail: ran.snap.tail, raw: ran.snap.raw };
  return { ok: true, kind: 'ok', detail: '', tail: ran.snap.tail };
}

interface WinWatch { status: string; file: string }

async function drainStageFilesFinish(base: string, output: InstallOutput): Promise<void> {
  while (output.poll(base, '', 2).more) await delay(0);
}

function finishWindowsChild(child: ChildProcess, onTail: (tail: string, phase: EngineInstallPhase) => void, deadline: number, cancelled: () => boolean, treeKill: boolean, engine: EngineId, jobId: string, watch?: WinWatch): Promise<WinEnd> {
  const tracked = watchChild(engine, jobId, child);
  const output = new InstallOutput();
  let sentTail = '';
  let sentPhase: EngineInstallPhase | '' = '';
  const emit = (pull = false) => {
    const installing = watch && output.poll(watch.file, watch.status, pull ? 1 : 0).installing;
    const phase = installing ? 'installing' : 'receiving';
    const tail = output.tail();
    if (tail === sentTail && phase === sentPhase) return;
    sentTail = tail;
    sentPhase = phase;
    onTail(tail, phase);
  };
  const add = (stream: number) => (chunk: Buffer) => { output.pushBytes(stream, chunk); emit(); };
  child.stdout?.on('data', add(0));
  child.stderr?.on('data', add(1));
  return new Promise(resolvePromise => {
    let settled = false;
    let stopping = false;
    const finish = async (value: Omit<WinEnd, 'snap'>) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      if (watch) await drainStageFilesFinish(watch.file, output);
      const snap = output.finish();
      dropWatch(tracked);
      resolvePromise({ ...value, snap });
    };
    const stop = () => {
      if (stopping) return;
      stopping = true;
      const pid = child.pid;
      if (!pid) return;
      if (treeKill) spawn(taskkillExe(), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      else { try { child.kill(); } catch { /* Already exited. */ } }
    };
    let abandoning = false;
    const timer = setInterval(() => {
      if (watch) emit(true);
      if (shutdownExpired()) {
        if (abandoning) return;
        abandoning = true;
        if (!stopping) {
          stopping = true;
          const pid = child.pid;
          if (pid && process.platform === 'win32') spawn(taskkillExe(), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          else if (pid) { try { child.kill(); } catch { /* Already exited. */ } }
        }
        void (async () => {
          await delay(300);
          if (child.pid) abandonProc(child.pid);
          void finish({ code: null, why: 'cancel' });
        })();
        return;
      }
      if (cancelled()) { stop(); }
      else if (Date.now() >= deadline) { stop(); }
    }, 200);
    child.once('error', () => { void finish({ code: null, why: 'error' }); });
    child.once('close', code => {
      if (watch) emit(true);
      const why = cancelled() ? 'cancel' : Date.now() >= deadline || code === 99 ? 'timeout' : 'ok';
      void finish({ code, why });
    });
  });
}

function mapWindows(engine: EngineId, ended: WinEnd, download: boolean, plan = false): InstallResult {
  if (plan) return planResult(ended);
  if (ended.why === 'cancel' || ended.why === 'timeout') return { ok: false, kind: ended.why, ...detailOf(engine, ended.why, ended.snap), tail: ended.snap.tail };
  if (ended.code === 0 && ended.why === 'ok') return { ok: true, kind: 'ok', detail: '', tail: ended.snap.tail };
  const kind = download ? 'download' : 'execute';
  return { ok: false, kind, ...detailOf(engine, kind, ended.snap), tail: ended.snap.tail, raw: ended.snap.raw };
}

/** Convert plan completion to a result without installer-specific download errors or manual install commands. */
function planResult(ended: ChildEnd | WinEnd): InstallResult {
  const tail = ended.snap.tail;
  if (ended.why === 'cancel') return { ok: false, kind: 'cancel', detail: '업데이트를 취소했어.', detailI18n: wire('wireEngine.update.cancelled'), tail };
  if (ended.why === 'timeout') return { ok: false, kind: 'timeout', detail: '업데이트가 10분을 넘겼어.', detailI18n: wire('wireEngine.update.timeout'), tail };
  if (ended.code === 0 && ended.why === 'ok') return { ok: true, kind: 'ok', detail: '', tail };
  const lines = ended.snap.lines;
  return { ok: false, kind: 'execute', detail: lines ? `실행 실패.\n${lines}` : '실행 실패.', detailI18n: wire('wireEngine.update.failed', { lines: lines ? `\n${lines}` : '' }), tail, raw: ended.snap.raw };
}

/** Classify update failures from output without assuming a permission issue. Return manual commands separately from messages. */
export function classifyUpdateFailure(result: InstallResult, command?: string): { detail: string; detailI18n?: WireText; command?: string } {
  const same = { detail: result.detail, ...(result.detailI18n ? { detailI18n: result.detailI18n } : {}) };
  if (result.ok || result.kind === 'cancel' || result.kind === 'timeout') return same;
  const failure = processes().installFailure(result.raw ?? '', result.tail, result.detail);
  if (failure === 1) return { detail: '이 엔진이 다른 곳(터미널·데스크톱 앱)에서 실행 중이라 파일을 바꾸지 못했어. 그 프로그램을 끈 뒤 다시 눌러 줘.', detailI18n: wire('wireEngine.update.busy') };
  if (failure === 2) return { detail: '설치 폴더에 쓸 권한이 없거나 다른 프로그램이 파일을 잡고 있어. 아래 명령을 직접 실행해 줘.', detailI18n: wire('wireEngine.update.permission'), ...(command ? { command } : {}) };
  return same;
}

/** Overlay plan variables on the parent environment. Remove earlier case-insensitive matches on Windows to avoid duplicate Path and PATH keys. */
function mergePlanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(extra)) {
    if (process.platform === 'win32') {
      for (const existing of Object.keys(env)) if (existing !== key && existing.toUpperCase() === key.toUpperCase()) delete env[existing];
    }
    env[key] = value;
  }
  return env;
}


/**
 * Start installation. The returned promise resolves after the owned child exits.
 * The caller returns the job ID immediately and the backend retains the promise.
 * Keep temporary files only in this job's directory and delete it on completion.
 */
export function runEngineInstall(engine: EngineId, jobId: string, onPhase: (phase: EngineInstallPhase, tail: string) => void, onStuck: () => void, extraEnv: Record<string, string> = {}): InstallHandle {
  if (NPM_INSTALL[engine]) {
    const win = process.platform === 'win32';
    const env = { ...process.env, ...extraEnv };
    const { file, cli, folder: nodeFolder } = processes().installNpm(win, env.PATH ?? env.Path ?? '');
    const prefix = cli ? [cli] : [];
    if (!file || !nodeFolder) return { cancel: () => {}, done: Promise.resolve({ ok: false, kind: 'execute', detail: 'npm을 찾지 못했습니다. 터미널에서 설치 명령을 실행하세요.', detailI18n: wire('wireEngine.install.npmNotFound'), tail: '', command: manualInstallCommand(engine) }) };
    const pathKey = win ? Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'Path' : 'PATH';
    const plan: UpdatePlan = { engine, file, args: [...prefix, 'install', '-g', `--allow-scripts=${NPM_INSTALL[engine]}`, NPM_INSTALL[engine]!], env: { ...extraEnv, [pathKey]: `${nodeFolder}${win ? ';' : ':'}${env[pathKey] ?? ''}` }, installer: false, command: manualInstallCommand(engine) };
    return startJob(engine, jobId, '', (dir, deadline, cancelled) => win ? runWindows(engine, jobId, dir, onPhase, deadline, cancelled, {}, plan) : runPlanMac(plan, jobId, onPhase, deadline, cancelled, onStuck));
  }
  return startJob(engine, jobId, '', (dir, deadline, cancelled) => process.platform === 'win32'
    ? runWindows(engine, jobId, dir, onPhase, deadline, cancelled, extraEnv)
    : runMac(engine, jobId, dir, onPhase, deadline, cancelled, onStuck, extraEnv));
}

/**
 * Start an engine update from a single plan.
 * Rerun official Codex and Grok installers with the plan environment via the install flow. Otherwise run the file and arguments without a shell
 * (process group on macOS/Linux, supervised Start-Process on Windows). Reuse installer output tails, cancellation, ten-minute timeout and leftover handling.
 * Classify failures in the result with classifyUpdateFailure.
 */
export function runEngineUpdate(plan: UpdatePlan, jobId: string, onPhase: (phase: EngineInstallPhase, tail: string) => void, onStuck: () => void): InstallHandle {
  const engine = plan.engine;
  const handle = plan.installer
    ? startJob(engine, jobId, 'update ', (dir, deadline, cancelled) => process.platform === 'win32'
      ? runWindows(engine, jobId, dir, onPhase, deadline, cancelled, plan.env)
      : runMac(engine, jobId, dir, onPhase, deadline, cancelled, onStuck, plan.env))
    : startJob(engine, jobId, 'update ', (dir, deadline, cancelled) => process.platform === 'win32'
      ? runWindows(engine, jobId, dir, onPhase, deadline, cancelled, {}, plan)
      : runPlanMac(plan, jobId, onPhase, deadline, cancelled, onStuck));
  const wording = (result: InstallResult): { detail: string; detailI18n?: WireText; command?: string } => result.kind === 'cancel' ? { detail: '업데이트를 취소했어.', detailI18n: wire('wireEngine.update.cancelled') }
    : result.kind === 'timeout' ? { detail: '업데이트가 10분을 넘겼어.', detailI18n: wire('wireEngine.update.timeout') } : classifyUpdateFailure(result, plan.command);
  return { cancel: handle.cancel, done: handle.done.then(result => result.ok ? result : { ...result, ...wording(result) }) };
}

/** Run the plan in a new macOS/Linux process group without a shell. */
async function runPlanMac(plan: UpdatePlan, jobId: string, onPhase: (phase: EngineInstallPhase, tail: string) => void, deadline: number, cancelled: () => boolean, onStuck: () => void): Promise<InstallResult> {
  onPhase('installing', '');
  const hold: { current?: ChildProcess } = {};
  const ran = await runGrouped(plan.file, plan.args, mergePlanEnv(plan.env), text => onPhase('installing', text), deadline, cancelled, hold, onStuck, plan.engine, jobId);
  return planResult(ran);
}

/** Job with its own directory, ten-minute timeout, logging and cancellation handle. The promise resolves after the owned child exits. */
function startJob(engine: EngineId, jobId: string, tag: string, run: (dir: string, deadline: number, cancelled: () => boolean) => Promise<InstallResult>): InstallHandle {
  let cancelled = false;
  let dir = '';
  try {
    const deadline = Date.now() + LIMIT_MS;
    dir = jobDir(jobId);
    installLog(engine, `${tag}start`);
    const done = run(dir, deadline, () => cancelled)
      .then(result => {
        if (abandonedJobs.delete(jobId)) return result;
        installLog(engine, `${tag}${result.ok ? 'done' : `fail ${result.kind}`}`);
        return result;
      })
      .catch(error => {
        abandonedJobs.delete(jobId);
        const text = sanitizeDisplayText(error instanceof Error ? error.message : String(error));
        installLog(engine, `${tag}fail execute`);
        return { ok: false, kind: 'execute' as const, detail: `실행 실패. ${text}`, detailI18n: wire('wireEngine.install.fail.execute', { lines: ` ${text}` }), tail: '' };
      })
      .finally(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* Already gone. */ } });
    return { cancel: () => { cancelled = true; installLog(engine, `${tag}cancel`); }, done };
  } catch (error) {
    if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* Already gone. */ } }
    const text = sanitizeDisplayText(error instanceof Error ? error.message : String(error));
    if (error instanceof WireError) throw error;
    const sentence = `${tag ? '업데이트' : '설치'} 작업을 시작하지 못했어. ${text}`;
    throw new WireError(wire(tag ? 'wireEngine.update.startFailed' : 'wireEngine.install.startFailed', { text }), sentence);
  }
}

/** Key and arguments for notFoundDetail. The service stores them alongside detail. */
export function notFoundWire(engine: EngineId, tail: string): WireText {
  const line = notFoundLine(tail);
  return wire('wireEngine.install.notFound', { name: ENGINE_LABELS[engine], line: line ? ` ${line}` : '' });
}

export function notFoundDetail(engine: EngineId, tail: string): string {
  const line = notFoundLine(tail);
  return `${ENGINE_LABELS[engine]} 설치기는 끝났지만 실행 파일을 찾지 못했어.${line ? ` ${line}` : ''}`;
}
