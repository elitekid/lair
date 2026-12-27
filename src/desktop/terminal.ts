// Main process support for terminal panes. Discover installed shells for selection and validate the folder and shell
// when a renderer or remote device opens a terminal. Launch through the "Lair Terminal" helper process.
// Viewers exchange I/O directly with the helper over MessageChannelMain. Terminals survive window reloads and closure.
// Enforce the four-engine CLI limit and suspend idle sessions. The helper tracks visibility and the backend tracks input waits.
import { app, MessageChannelMain, shell, utilityProcess, type MessagePortMain, type UtilityProcess } from 'electron';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, delimiter, join, normalize, sep } from 'node:path';
import { logLine } from '../backend/app-log';
import { terminalSearchPath } from '../backend/engine-path';
import { standaloneBinFolder, standaloneTerminalBin } from '../backend/codex-install';
import { systemPowerShellPath, windowsSystemRoot } from '../backend/windows-system';
import type { CleanupResult } from '../terminal/cleanup';
import { wire, WireError } from '../shared/i18n/wire';
import { hiddenPtyCommand, hiddenPtyEvent, parseHiddenPtyRequest } from '../logic/hidden-pty-wire';
import { TERMINAL_ID, type EngineLaunch, type HiddenPtyEventMessage, type TerminalHostCommand, type TerminalHostEvent, type TerminalInfo, type TerminalShell, type TerminalStatus } from '../shared/terminal-protocol';
import { t } from '../shared/i18n/desktop-system';
import type { IpcEventChannel } from '../shared/ipc-channels';
import type { IpcRegister } from './ipc-register';
import type { Send } from './targets/send';
import type { PageContext, WindowRegistry } from './targets/window-registry';

/** Limit concurrent engine CLIs and suspend them after 10 minutes hidden and waiting for input. */
const MAX_ENGINE_TERMINALS = 4;
const IDLE_MS = 10 * 60_000;
const CHECK_MS = 30_000;
/** Allow 8 seconds for helper shutdown (5 for cleanup results, 2 for exit and 1 after forced termination). No separate overall app shutdown limit applies. */
const STOP_RESULT_MS = 5_000;
const STOP_EXIT_MS = 2_000;
const STOP_FORCED_MS = 1_000;
const SESSION_ID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;

interface ShellEntry extends TerminalShell { file: string; args: string[]; name: string }

/**
 * Exclude inherited session markers when launched inside Claude Code or Lair because they can disable history recording in terminal claude.
 * Also exclude app-specific engine account directories. Login shells reread user settings from profiles.
 */
// Preserve CLAUDE_CONFIG_DIR and CODEX_HOME. host/inherited-env.ts already removes values leaked by other agents at startup.
// Explicit user values must match the app's default homes so terminal logins update app state. launch.set/unset controls engine terminal account paths separately.
// Keep excluding GROK_HOME because startup preserves it and the app uses a dedicated Grok account home.
const DROPPED = new Set(['CLAUDECODE', 'CLAUDE_PID', 'GROK_HOME']);
const DROPPED_PREFIXES = ['CLAUDE_CODE_', 'LAIR_', 'ELECTRON_'];

function executable(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

/** Resolve commands in PowerShell PATH order, preferring .ps1 over PATHEXT extensions within each directory. */
function powershellTarget(name: string): string {
  const extensions = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  for (const folder of (process.env.PATH || '').split(';').map(item => item.replace(/^"|"$/g, ''))) {
    if (!folder) continue;
    for (const extension of ['.ps1', ...extensions]) {
      const file = join(folder, `${name}${extension}`);
      if (executable(file)) return file;
    }
  }
  return '';
}

const policyBlocks = new Map<string, Promise<boolean>>();
/** Check each PowerShell once per app run for policies blocking unsigned scripts. Assume blocked if the check fails. */
function scriptsBlocked(entry: ShellEntry): Promise<boolean> {
  let known = policyBlocks.get(entry.id);
  if (!known) {
    known = new Promise(resolve => {
      execFile(entry.file, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'Get-ExecutionPolicy'], { env: terminalEnv(), timeout: 15_000, windowsHide: true },
        (error, stdout) => resolve(Boolean(error) || /^(Restricted|AllSigned)$/i.test(String(stdout).trim())));
    });
    policyBlocks.set(entry.id, known);
  }
  return known;
}

/** On macOS and Linux, list /etc/shells with the login shell as default. On Windows, default to PowerShell and offer Command Prompt, Git Bash and WSL. */
function detectShells(): { shells: ShellEntry[]; defaultId: string } {
  const shells: ShellEntry[] = [];
  const add = (id: string, label: string, file: string, args: string[]) => {
    if (!shells.some(item => item.id === id) && executable(file)) shells.push({ id, label, file, args, name: basename(file).replace(/\.exe$/i, '').toLowerCase() });
  };
  if (process.platform === 'win32') {
    const system = windowsSystemRoot();
    const programs = process.env.ProgramFiles || 'C:\\Program Files';
    add('pwsh', 'PowerShell 7', join(programs, 'PowerShell', '7', 'pwsh.exe'), ['-NoLogo']);
    add('powershell', 'Windows PowerShell', systemPowerShellPath(), ['-NoLogo']);
    add('cmd', t('desktopSystem.terminal.cmdPrompt'), process.env.ComSpec || join(system, 'System32', 'cmd.exe'), []);
    add('git-bash', 'Git Bash', join(programs, 'Git', 'bin', 'bash.exe'), ['--login', '-i']);
    add('wsl', 'WSL', join(system, 'System32', 'wsl.exe'), []);
    return { shells, defaultId: shells[0]?.id ?? '' };
  }
  let login = '';
  try { login = userInfo().shell || ''; } catch { /* Fall back to the environment if account lookup fails. */ }
  login ||= process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
  add(basename(login), basename(login), login, ['-l']);
  let listed: string[] = [];
  try { listed = readFileSync('/etc/shells', 'utf8').split('\n').map(line => line.trim()).filter(line => line.startsWith('/')); } catch { /* Use only the login shell if unavailable. */ }
  for (const file of listed) add(basename(file), basename(file), file, ['-l']);
  return { shells, defaultId: shells[0]?.id ?? '' };
}

/** Strip inherited session markers and set terminal type and character encoding. */
function terminalEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || DROPPED.has(key) || DROPPED_PREFIXES.some(prefix => key.startsWith(prefix))) continue;
    env[key] = value;
  }
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.TERM_PROGRAM = 'Lair';
  env.TERM_PROGRAM_VERSION = app.getVersion();
  // Finder launches may lack locale settings, causing shells to process Korean one byte at a time. Set UTF-8 using the system language.
  if (process.platform !== 'win32' && !/UTF-?8/i.test(env.LC_ALL || env.LC_CTYPE || env.LANG || '')) {
    const locale = app.getSystemLocale().replace('-', '_');
    env.LANG = /^[a-z]{2}_[A-Z]{2}$/.test(locale) ? `${locale}.UTF-8` : 'en_US.UTF-8';
  }
  // If the official Codex bin directory is a symlink, substitute the installed version's real bin in place so typed codex commands bypass the link.
  // Preserve PATH precedence for earlier installations. Append the directory if absent.
  if (process.platform === 'win32') {
    const visible = standaloneBinFolder(env);
    const bin = standaloneTerminalBin(env);
    if (visible && bin) {
      const key = Object.keys(env).find(name => name.toUpperCase() === 'PATH') ?? 'Path';
      const same = (a: string, b: string) => normalize(a).replace(/[\\/]+$/, '').toLowerCase() === normalize(b).replace(/[\\/]+$/, '').toLowerCase();
      const folders = (env[key] ?? '').split(delimiter).filter(Boolean);
      const index = folders.findIndex(folder => same(folder, visible));
      if (index >= 0) folders[index] = bin; else folders.push(bin);
      env[key] = folders.filter((folder, at) => folders.findIndex(other => same(other, folder)) === at).join(delimiter);
    }
  } else {
    env.PATH = terminalSearchPath(env.PATH);
  }
  return env;
}

/** Engine session hook state and name for close confirmation and suspension. Undefined means unknown (Claude and Grok lack hooks on Windows). */
export interface EngineState { state: string | undefined; label: string }

/** Return the existing engine terminal ID when open so multiple devices can share one CLI. */
export interface TerminalCreated { id: string; pid: number; shell: TerminalShell; resumed?: boolean }

export function registerTerminal(options: {
  handle: IpcRegister['handle'];
  on: IpcRegister['on'];
  /** Notify all pages targeting 'local' when the entire helper exits. */
  toLocal(channel: IpcEventChannel, args: unknown[]): unknown;
  /** Send only to the requesting page if its ID is still current. */
  toOwner: Send['toOwner'];
  /** Pin the sending page once per connection IPC request. */
  fromSender: WindowRegistry['fromSender'];
  /** Live pinned page entry for port transfer or null. */
  entry: WindowRegistry['entry'];
  /** Allow terminals in the workspace, a trusted registered project or a folder chosen through the picker. */
  allowFolder(path: string): Promise<boolean>;
  reportError(kind: string, message: string): void;
  /** Backend CLI launch specification and exit notification for engine terminal sessions. */
  engineGuard(sessionId: string): Promise<void>;
  /** Ask the backend for extra shell environment variables (LAIR_PORT) inside a worktree. Return none on failure. */
  shellEnv?(cwd: string): Promise<Record<string, string>>;
  engineLaunch(sessionId: string): Promise<EngineLaunch>;
  /** Mark closed in the UI and discard hooks without decrementing the child count. */
  engineClosed(sessionId: string): void;
  /** On confirmed process exit, decrement the child count only for this run ID. */
  engineExited(sessionId: string, run: number): void;
  /** Hook states for engine terminal sessions. */
  engineStates(): Promise<Map<string, EngineState>>;
  /** Forward Codex OSC 9 signals and Enter presses in engine terminals to the backend. */
  engineSignal(sessionId: string, signal: 'input' | 'done' | 'asking'): void;
  /** Notify remote devices of terminal list changes. */
  changed(): void;
  /** First local URL detected in terminal output, a preview browser candidate. */
  detected?(event: { terminalId: string; folder: string; url: string; /** Launching page or null if unknown, such as a phone launch. */ launcher: PageContext | null }): void;
  /** Pass the helper channel to the gateway. Return false if the gateway is absent. */
  remotePort(port: MessagePortMain): boolean;
}) {
  let detected: ReturnType<typeof detectShells> | null = null;
  const shells = () => {
    detected ??= detectShells();
    // Refresh shell labels on each call to reflect UI language changes.
    for (const entry of detected.shells) if (entry.id === 'cmd') entry.label = t('desktopSystem.terminal.cmdPrompt');
    return detected;
  };
  let child: UtilityProcess | null = null;
  let ready: Promise<UtilityProcess> | null = null;
  let running = false;
  const creating = new Map<string, { resolve(pid: number): void; reject(error: Error): void; timer: NodeJS.Timeout; engine?: { sessionId: string; run: number } }>();
  /** Engine terminals may start even if created did not arrive within 15 seconds. Release run IDs only after confirmed exit. */
  const createUnknown = new Map<string, { sessionId: string; run: number }>();
  const asking = new Map<string, { resolve(value: TerminalStatus[]): void; timer: NodeJS.Timeout }>();
  const listing = new Map<string, { resolve(value: TerminalInfo[]): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  /** Map headless backend PTY IDs to event recipients. Remove on completion, failure or helper exit. */
  const hidden = new Map<string, (event: HiddenPtyEventMessage) => void>();
  /** Hidden PTYs awaiting helper readiness before creation. If stopped while waiting, report completion without creating them. */
  const hiddenPending = new Set<string>();
  /** Shells asked for but not yet in the helper. A reloaded window waits for them, or it lists and attaches too early. */
  const opening = new Map<Promise<unknown>, unknown>();
  /** Open terminal and shell IDs. Remove on shell exit or close request. */
  const live = new Map<string, number>();
  /** Map terminal IDs to launching pages for routing detected development server URLs to their browsers. Remove on exit. */
  const launchers = new Map<string, PageContext>();
  /** Map each engine session to its terminal ID and engine name. Allow one CLI per session. */
  const engines = new Map<string, { id: string; engine: string; label: string }>();
  /** Retain the terminal ID to run ID mapping after UI closure until actual exit. */
  const engineRuns = new Map<string, { sessionId: string; run: number }>();
  /** Start of the hidden input wait per engine terminal ID for idle suspension. */
  const idleSince = new Map<string, number>();
  const sessionOf = (id: string) => [...engines].find(([, item]) => item.id === id)?.[0];
  /** Mark only the UI closed. Decrement the child count on actual exit. */
  const displayEngineClosed = (id: string) => {
    idleSince.delete(id);
    const sessionId = sessionOf(id);
    if (!sessionId) return;
    engines.delete(sessionId);
    options.engineClosed(sessionId);
  };
  let killedAll: ((result: CleanupResult | undefined) => void) | null = null;
  /** During shutdown, skip normal helper exit reporting because stop() logs it directly. */
  let stopping = false;

  /** Log and report unconfirmed cleanup results without blocking app shutdown. */
  function noteCleanup(where: string, result: CleanupResult | undefined) {
    if (!result || result.confirmed) return;
    const text =
      /* i18n-keep: Cleanup result for lair.log and diagnostic app errors only. */ `${where}에서 확인하지 못한 프로세스가 있을 수 있어 · ${result.reasons.join('; ') ||
        /* i18n-keep: Fallback for a missing log reason. */ '이유 없음'}`;
    logLine('terminal', text);
    options.reportError('터미널', text);
  }

  function send(command: TerminalHostCommand, transfer?: MessagePortMain[]) {
    child?.postMessage(command, transfer);
  }

  /** Reconnect the gateway and helper when either starts again. */
  function connectRemote() {
    if (!child || !running) return;
    const { port1, port2 } = new MessageChannelMain();
    if (!options.remotePort(port2)) { port1.close(); port2.close(); return; }
    send({ type: 'remote-port' }, [port1]);
  }

  function start(): Promise<UtilityProcess> {
    if (ready) return ready;
    ready = new Promise((resolve, reject) => {
      const forked = utilityProcess.fork(join(__dirname, '../terminal/index.cjs'), [], {
        serviceName: 'Lair Terminal',
        stdio: 'pipe',
        env: { ...process.env, LAIR_NEXT_PACKAGED: app.isPackaged ? '1' : '0' },
      });
      child = forked;
      forked.stdout?.on('data', data => logLine('terminal', String(data).trim()));
      forked.stderr?.on('data', data => logLine('terminal', String(data).trim()));
      forked.on('message', (event: TerminalHostEvent) => {
        const hiddenEvent = hiddenPtyEvent(event);
        if (hiddenEvent) {
          const reply = hidden.get(hiddenEvent.id);
          if (hiddenEvent.event !== 'data') hidden.delete(hiddenEvent.id);
          reply?.(hiddenEvent);
          return;
        }
        if (event.type === 'ready') { running = true; resolve(forked); connectRemote(); }
        else if (event.type === 'created' || event.type === 'create-failed') {
          const waiting = creating.get(event.id);
          if (waiting) {
            creating.delete(event.id);
            clearTimeout(waiting.timer);
            if (event.type === 'created') { live.set(event.id, event.pid); waiting.resolve(event.pid); }
            else waiting.reject(new Error(event.error));
            return;
          }
          const unknown = createUnknown.get(event.id);
          if (!unknown) return;
          if (event.type === 'create-failed') {
            createUnknown.delete(event.id);
            options.engineExited(unknown.sessionId, unknown.run);
            return;
          }
          live.set(event.id, event.pid);
          send({ type: 'kill', id: event.id });
        } else if (event.type === 'exit') {
          live.delete(event.id);
          launchers.delete(event.id);
          const unknown = createUnknown.get(event.id);
          if (unknown) {
            createUnknown.delete(event.id);
            options.engineExited(unknown.sessionId, unknown.run);
          }
          const meta = engineRuns.get(event.id);
          engineRuns.delete(event.id);
          idleSince.delete(event.id);
          const sessionId = meta?.sessionId ?? unknown?.sessionId;
          if (sessionId && engines.get(sessionId)?.id === event.id) {
            engines.delete(sessionId);
            options.engineClosed(sessionId);
          }
          const run = event.run ?? meta?.run ?? unknown?.run;
          if (!unknown && sessionId && run !== undefined) options.engineExited(sessionId, run);
          logLine('terminal', `셸이 끝났어 · 코드 ${event.code}${event.signal ? ` · 신호 ${event.signal}` : ''}${event.reason === 'rested' ? ' · 쉬게 함' : ''}`);
          options.changed();
        } else if (event.type === 'status') {
          const waiting = asking.get(event.requestId);
          if (!waiting) return;
          asking.delete(event.requestId);
          clearTimeout(waiting.timer);
          waiting.resolve(event.terminals);
        } else if (event.type === 'list') {
          const waiting = listing.get(event.requestId);
          if (!waiting) return;
          listing.delete(event.requestId);
          clearTimeout(waiting.timer);
          waiting.resolve(event.terminals);
        } else if (event.type === 'engine-signal') {
          const sessionId = sessionOf(event.id);
          if (sessionId) options.engineSignal(sessionId, event.signal);
        } else if (event.type === 'detected') options.detected?.({ terminalId: event.id, folder: event.cwd, url: event.url, launcher: launchers.get(event.id) ?? null });
        else if (event.type === 'changed') options.changed();
        else if (event.type === 'killed-all') { const done = killedAll; killedAll = null; done?.(event.result); }
        else if (event.type === 'kill-result') noteCleanup(
          /* i18n-keep: Location label used only in noteCleanup logs. */ '터미널 닫기', event.result);
        else if (event.type === 'log') logLine('terminal', event.text);
      });
      forked.on('exit', code => {
        if (child === forked) { child = null; ready = null; running = false; }
        const failed = new Error(t('desktopSystem.terminal.processEnded'));
        for (const [id, waiting] of creating) { clearTimeout(waiting.timer); waiting.reject(failed); creating.delete(id); }
        for (const [id, unknown] of createUnknown) { createUnknown.delete(id); options.engineExited(unknown.sessionId, unknown.run); }
        for (const [id, waiting] of asking) { clearTimeout(waiting.timer); waiting.resolve([]); asking.delete(id); }
        // Fail pending list queries on exit so interruption cannot be mistaken for an empty terminal list.
        for (const [id, waiting] of listing) { clearTimeout(waiting.timer); waiting.reject(failed); listing.delete(id); }
        for (const [id, reply] of [...hidden]) { hidden.delete(id); reply({ kind: 'hidden-pty-event', id, event: 'exit', code: -1, signal: 0 }); }
        // Log exits except idle shutdown (code 0 with no terminals). The renderer discards the channel and marks remaining terminals ended.
        if (!stopping && (code !== 0 || live.size)) options.reportError('터미널', `터미널 프로세스가 끝났어(종료 코드 ${code}, 열린 터미널 ${live.size}개).`);
        live.clear();
        launchers.clear();
        idleSince.clear();
        for (const [id, meta] of [...engineRuns]) {
          engineRuns.delete(id);
          options.engineExited(meta.sessionId, meta.run);
        }
        for (const sessionId of [...engines.keys()]) { engines.delete(sessionId); options.engineClosed(sessionId); }
        options.toLocal('lair:terminal-reset', []);
        options.changed();
      });
      setTimeout(() => reject(new Error(t('desktopSystem.terminal.processNotReady'))), 15_000).unref();
    });
    ready.catch(() => { ready = null; running = false; child?.kill(); child = null; });
    return ready;
  }

  /** Create a renderer-to-helper channel. The renderer waits for it before creating or attaching to a terminal. */
  options.on('lair:terminal-connect', event => {
    // Pin the requesting page now. Skip port transfer if it changes or closes while the terminal process starts.
    const ctx = options.fromSender(event);
    if (!ctx) return;
    // Wait first: a helper that exits during the wait is started again instead of handing the page a dead port.
    void Promise.allSettled(opening.keys()).then(() => start()).then(() => {
      const { port1, port2 } = new MessageChannelMain();
      // Recheck immediately before transfer. On mismatch close both ends without passing a port to the helper so no page stream remains.
      const page = options.entry(ctx);
      if (!page) { port1.close(); port2.close(); return; }
      send({ type: 'port' }, [port1]);
      page.contents.postMessage('lair:terminal-port', null, [port2]);
    }, error => {
      logLine('terminal', `터미널 프로세스를 띄우지 못했어 · ${error instanceof Error ? error.message : String(error)}`);
      options.toOwner(ctx, 'lair:terminal-reset');
    });
  });

  function shellList() {
    const { shells: list, defaultId } = shells();
    return { shells: list.map(({ id, label }) => ({ id, label })), defaultId };
  }

  /**
   * Open a terminal if folderOk permits it. Host windows use allowFolder. Remote devices may also use folders picked for terminal use.
   * Phones omit dimensions, so default to 80×24.
   */
  function create(id: unknown, request: unknown, folderOk: (path: string) => Promise<boolean> = options.allowFolder, beforeSend?: () => void): Promise<TerminalCreated> {
    const made = openTerminal(id, request, folderOk, beforeSend);
    // Engine CLIs are left out: making room for one reads the list.
    if ((request as { sessionId?: unknown } | null)?.sessionId === undefined) {
      opening.set(made, id);
      const done = () => { opening.delete(made); };
      void made.then(done, done);
      // Another window can learn the ID from the shared layout and attach before the shell exists. Have the helper hold it.
      if (typeof id === 'string' && TERMINAL_ID.test(id)) {
        send({ type: 'opening', id });
        void made.catch(() => send({ type: 'open-failed', id }));
      }
    }
    return made;
  }

  async function openTerminal(id: unknown, request: unknown, folderOk: (path: string) => Promise<boolean>, beforeSend?: () => void): Promise<TerminalCreated> {
    const value = request as { shellId?: unknown; cwd?: unknown; cols?: unknown; rows?: unknown; sessionId?: unknown } | null;
    if (typeof id !== 'string' || !TERMINAL_ID.test(id)) throw new Error(t('desktopSystem.terminal.badId'));
    const cols = value?.cols === undefined ? 80 : Number(value.cols), rows = value?.rows === undefined ? 24 : Number(value.rows);
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 1 || cols > 1000 || rows > 500) throw new Error(t('desktopSystem.terminal.badSize'));
    if (value?.sessionId !== undefined) return createEngine(id, value.sessionId, cols, rows, folderOk, beforeSend);
    const { shells: list, defaultId } = shells();
    const entry = list.find(item => item.id === value?.shellId) ?? list.find(item => item.id === defaultId);
    if (!entry) throw new Error(t('desktopSystem.terminal.noShell'));
    if (typeof value?.cwd !== 'string' || !value.cwd) throw new Error(t('desktopSystem.terminal.noFolder'));
    let cwd: string;
    try { cwd = realpathSync(value.cwd); } catch { throw Object.assign(new Error(t('desktopSystem.terminal.folderMissing')), { code: 'terminal-folder-missing' }); }
    if (!statSync(cwd).isDirectory()) throw new Error(t('desktopSystem.terminal.folderOnly'));
    if (!await folderOk(cwd)) throw new Error(t('desktopSystem.terminal.folderNotAllowed'));
    await start();
    // The first shell starts the helper, so announce it again now that there is one.
    send({ type: 'opening', id });
    const worktreeEnv = await options.shellEnv?.(cwd).catch(() => ({} as Record<string, string>)) ?? {};
    beforeSend?.();
    const pid = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => { creating.delete(id); reject(new Error(t('desktopSystem.terminal.shellNotStarted'))); }, 15_000);
      creating.set(id, { resolve, reject, timer });
      send({ type: 'create', id, file: entry.file, args: entry.args, cwd, env: { ...terminalEnv(), ...worktreeEnv }, cols, rows, shellName: entry.name,
        kind: 'shell', shellId: entry.id, label: entry.label });
    });
    logLine('terminal', `터미널 열기 · ${entry.label} · 열린 터미널 ${live.size}개`);
    return { id, pid, shell: { id: entry.id, label: entry.label } };
  }

  /**
   * Adapt renderer-entered commands such as script launches to the shell. Windows PowerShell prefers npm.ps1 over npm.cmd in the same folder.
   * Only when script execution is blocked (the Windows default), replace the first word with the adjacent .cmd. Preserve permitted scripts
   * to avoid a batch termination prompt on Ctrl+C. Also leave installations without a matching .cmd unchanged, including Volta.
   */
  async function command(shellId: unknown, text: unknown): Promise<string> {
    if (typeof shellId !== 'string' || typeof text !== 'string' || text.length > 2000) throw new Error(t('desktopSystem.terminal.badCommand'));
    if (process.platform !== 'win32' || (shellId !== 'powershell' && shellId !== 'pwsh')) return text;
    const name = /^[A-Za-z][\w-]*(?=\s|$)/.exec(text)?.[0];
    const target = name ? powershellTarget(name) : '';
    if (!name || !/\.ps1$/i.test(target) || !executable(target.replace(/\.ps1$/i, '.cmd'))) return text;
    const entry = shells().shells.find(item => item.id === shellId);
    return entry && await scriptsBlocked(entry) ? `${name}.cmd${text.slice(name.length)}` : text;
  }

  /**
   * Reserve a slot. At four live engine CLIs, suspend the longest-idle CLI among those invisible to all viewers and awaiting input.
   * Reject the request if none qualify.
   */
  /** Count sessions opening engine terminals toward the slot limit. */
  const engineOpening = new Set<string>();

  /** Serialize slot allocation so two callers cannot suspend the same terminal and both launch beyond the limit. */
  let roomQueue: Promise<unknown> = Promise.resolve();
  function makeRoom(sessionId: string, guard?: () => void): Promise<void> {
    const step = roomQueue.then(() => makeRoomNow(sessionId, guard));
    roomQueue = step.catch(() => undefined);
    return step;
  }

  async function makeRoomNow(sessionId: string, guard?: () => void) {
    const count = () => {
      const others = [...engines].filter(([other, item]) => other !== sessionId && live.has(item.id));
      // Count pending launches for other sessions so simultaneous opens from two devices respect the limit.
      const opening = [...engineOpening].filter(other => other !== sessionId && !others.some(([live]) => live === other)).length;
      return { others, full: others.length + opening >= MAX_ENGINE_TERMINALS };
    };
    if (!count().full) return;
    const [infos, states] = await Promise.all([list(), options.engineStates().catch(() => null)]);
    guard?.();
    // Recount because terminals may have exited or been suspended while waiting.
    const { others, full } = count();
    if (!full) return;
    const now = Date.now();
    // Hidden CLIs for deleted sessions still occupy slots without a view, so allow suspension.
    const victim = !states ? undefined : others.filter(([other, item]) => !infos.find(info => info.id === item.id)?.visible && (states.has(other) ? states.get(other)?.state === 'waiting' : true))
      .sort(([, a], [, b]) => (idleSince.get(a.id) ?? now) - (idleSince.get(b.id) ?? now))[0];
    // Preserve this exact text because older renderers use it to identify suspended sessions.
    if (!victim) throw new WireError(wire('wireRemote.terminal.engineFull'), '엔진 터미널은 4개까지 함께 켜 둘 수 있어. 쉬게 할 숨은 터미널이 없어. 다른 엔진 터미널을 닫은 뒤 다시 열어 줘.', 'engine-terminal-full');
    guard?.();
    rest(victim[1].id);
  }

  /** Suspend an engine CLI. Notify UI closure first and decrement the child count after process exit. */
  function rest(id: string) {
    displayEngineClosed(id);
    live.delete(id);
    send({ type: 'kill', id, reason: 'rested' });
    logLine('terminal', '엔진 터미널 쉬게 하기');
  }

  /**
   * Launch the backend-selected CLI. On macOS and Linux, wrap it in the login shell if it is zsh, bash or sh
   * to inherit the configured PATH before switching to the CLI. Apply backend additions and removals to the terminal environment.
   * Return the existing terminal ID if this session's CLI is running so another device can attach.
   */
  /** Share the pending launch promise to avoid reserving two engine terminals for one session. */
  const engineStart = new Map<string, Promise<TerminalCreated>>();

  async function createEngine(id: string, sessionId: unknown, cols: number, rows: number, folderOk: (path: string) => Promise<boolean>, beforeSend?: () => void): Promise<TerminalCreated> {
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) throw new Error(t('desktopSystem.terminal.badEngineSession'));
    const current = engines.get(sessionId);
    if (current && live.has(current.id)) return { id: current.id, pid: live.get(current.id)!, shell: { id: current.engine, label: current.label } };
    const pending = engineStart.get(sessionId);
    if (pending) return pending;
    engineOpening.add(sessionId);
    const run = openEngine(id, sessionId, cols, rows, folderOk, beforeSend).finally(() => {
      engineOpening.delete(sessionId);
      if (engineStart.get(sessionId) === run) engineStart.delete(sessionId);
    });
    engineStart.set(sessionId, run);
    return run;
  }

  async function openEngine(id: string, sessionId: string, cols: number, rows: number, folderOk: (path: string) => Promise<boolean>, beforeSend?: () => void): Promise<TerminalCreated> {
    // Reject during installation before suspending another terminal.
    await options.engineGuard(sessionId);
    beforeSend?.();
    await makeRoom(sessionId, beforeSend);
    const launch = await options.engineLaunch(sessionId);
    try {
      if (!await folderOk(launch.cwd)) throw new Error(t('desktopSystem.terminal.folderNotAllowed'));
      const env = terminalEnv();
      for (const key of launch.unset) delete env[key];
      Object.assign(env, launch.set);
      const login = process.platform === 'win32' ? undefined : shells().shells.find(item => item.id === shells().defaultId);
      const wrap = login && /^(zsh|bash|sh)$/.test(login.name);
      const file = wrap ? login.file : launch.file;
      // Reapply unset/set with env immediately before execution if login profiles re-export account home or authentication variables. Keep the login shell PATH.
      const envKey = /^[A-Za-z_][A-Za-z0-9_]*$/;
      const reapply = wrap ? [
        ...launch.unset.filter(key => envKey.test(key)).flatMap(key => ['-u', key]),
        ...Object.entries(launch.set).filter(([key]) => key !== 'PATH' && envKey.test(key)).map(([key, value]) => `${key}=${value}`),
      ] : [];
      const args = wrap ? ['-l', '-c', 'exec env "$@"', 'lair', ...reapply, launch.file, ...launch.args] : launch.args;
      await start();
      // Attach if another device opened the same session during launch.
      const raced = engines.get(sessionId);
      if (raced && (live.has(raced.id) || creating.has(raced.id) || createUnknown.has(raced.id))) throw new Error(t('desktopSystem.terminal.engineOpening'));
      engines.set(sessionId, { id, engine: launch.engine, label: launch.label });
      engineRuns.set(id, { sessionId, run: launch.run });
      beforeSend?.();
      const pid = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => {
          creating.delete(id);
          createUnknown.set(id, { sessionId, run: launch.run });
          reject(new Error(t('desktopSystem.terminal.engineNotStarted')));
        }, 15_000);
        creating.set(id, { resolve, reject, timer, engine: { sessionId, run: launch.run } });
        send({ type: 'create', id, file, args, cwd: launch.cwd, env, cols, rows, shellName: launch.engine,
          kind: 'engine', shellId: launch.engine, label: launch.label, engine: launch.engine, sessionId, run: launch.run });
      });
      logLine('terminal', `엔진 터미널 열기 · ${launch.label}${launch.resumed ? ' · 이어 열기' : ''} · 엔진 터미널 ${engines.size}개`);
      return { id, pid, shell: { id: launch.engine, label: launch.label }, resumed: launch.resumed };
    } catch (error) {
      const current = engines.get(sessionId);
      if (current?.id === id) engines.delete(sessionId);
      engineRuns.delete(id);
      // Without a process, release only this run ID. Preserve the session indicator if another terminal owns it.
      if (!current || current.id === id) options.engineClosed(sessionId);
      // After a 15-second timeout the outcome is unknown. Release the run ID only after stopping any late creation.
      if (!createUnknown.has(id)) options.engineExited(sessionId, launch.run);
      throw error;
    }
  }

  /** Mark engine terminals closed before stopping so the backend ignores late CLI hooks. Decrement the child count on confirmed exit. */
  function kill(id: unknown) {
    if (typeof id !== 'string' || !TERMINAL_ID.test(id)) return;
    displayEngineClosed(id);
    live.delete(id);
    send({ type: 'kill', id });
    // The helper drops a kill for a shell it has not created yet, so send it again once the shell exists.
    for (const [made, asked] of opening) if (asked === id) void made.then(() => kill(id), () => {});
  }

  async function status(): Promise<TerminalStatus[]> {
    if (!child || !running) return [];
    const requestId = randomUUID();
    return new Promise<TerminalStatus[]>(resolve => {
      const timer = setTimeout(() => { asking.delete(requestId); resolve([]); }, 3_000);
      asking.set(requestId, { resolve, timer });
      send({ type: 'status', requestId });
    });
  }

  /** For quit or restart confirmation, inspect deeply including the Windows process tree. Wait beyond the backend's 4-second limit and mark live shells unknown (null) without a reply. */
  async function deepStatus(): Promise<TerminalStatus[]> {
    if (!child || !running) return [];
    const requestId = randomUUID();
    return new Promise<TerminalStatus[]>(resolve => {
      const timer = setTimeout(() => {
        asking.delete(requestId);
        const engineIds = new Set([...engines.values()].map(item => item.id));
        resolve([...live.keys()].filter(id => !engineIds.has(id)).map(id => ({ id, program: '', busy: null })));
      }, 6_000);
      asking.set(requestId, { resolve, timer });
      send({ type: 'status', requestId, deep: true });
    });
  }

  async function list(): Promise<TerminalInfo[]> {
    if (!child || !running) return [];
    const requestId = randomUUID();
    // Fail on timeout so AI list commands distinguish an unknown result from an empty terminal list.
    return new Promise<TerminalInfo[]>((resolve, reject) => {
      const timer = setTimeout(() => { listing.delete(requestId); reject(new Error('terminal list timed out')); }, 3_000);
      listing.set(requestId, { resolve, reject, timer });
      send({ type: 'list', requestId });
    });
  }

  /** The list for windows and remote devices. Engine bookkeeping reads list() directly and never waits for a shell. */
  const listOpened = () => Promise.allSettled(opening.keys()).then(list);

  /** Suspend engine CLIs after 10 minutes hidden from all viewers and waiting for input. */
  async function restIdle() {
    const current = [...engines].filter(([, item]) => live.has(item.id));
    if (!current.length) return;
    const [infos, states] = await Promise.all([list(), options.engineStates().catch(() => null)]);
    if (!states) return;
    const now = Date.now();
    for (const [sessionId, item] of current) {
      const info = infos.find(entry => entry.id === item.id);
      // Also suspend hidden CLIs for deleted sessions after 10 minutes. Leave listed sessions with unknown state alone.
      if (!info || info.state !== 'running' || info.visible || (states.has(sessionId) ? states.get(sessionId)?.state !== 'waiting' : false)) { idleSince.delete(item.id); continue; }
      const since = idleSince.get(item.id) ?? now;
      idleSince.set(item.id, since);
      if (now - since >= IDLE_MS && engines.get(sessionId)?.id === item.id) rest(item.id);
    }
  }
  setInterval(() => { void restIdle().catch(() => undefined); }, CHECK_MS).unref();

  /**
   * Handle one backend {kind:'hidden-pty', op} message. start launches the helper if necessary. Return events via reply.
   * Exclude hidden PTYs from lists, status and output ports. Ignore malformed messages.
   */
  function hiddenPty(message: unknown, reply: (event: HiddenPtyEventMessage) => void) {
    const request = parseHiddenPtyRequest(message);
    if (!request) return;
    const failed = (error: string) => { hidden.delete(request.id); reply({ kind: 'hidden-pty-event', id: request.id, event: 'failed', error }); };
    if (request.op === 'kill' && hiddenPending.delete(request.id)) {
      const owner = hidden.get(request.id);
      hidden.delete(request.id);
      owner?.({ kind: 'hidden-pty-event', id: request.id, event: 'exit', code: -1, signal: 0 });
      return;
    }
    if (request.op !== 'start') { if (hidden.has(request.id)) send(hiddenPtyCommand(request)); return; }
    if (stopping) { failed(t('desktopSystem.terminal.processEnded')); return; }
    if (hidden.has(request.id)) { failed(/* i18n-keep: Creation failure reason used only in backend logs. */ '같은 번호의 숨긴 PTY 가 이미 있어.'); return; }
    hidden.set(request.id, reply);
    hiddenPending.add(request.id);
    void start().then(() => { if (hiddenPending.delete(request.id) && hidden.has(request.id)) send(hiddenPtyCommand(request)); },
      error => { if (hiddenPending.delete(request.id)) failed(error instanceof Error ? error.message : String(error)); });
  }

  options.handle('lair:terminal-shells', () => shellList());
  options.handle('lair:terminal-create', async (event, id: unknown, request: unknown) => {
    // Send detected development server URLs to the launching page's browser even when another computer's window is in front.
    const page = options.fromSender(event);
    if (page && typeof id === 'string') launchers.set(id, page);
    try {
      const created = await create(id, request);
      // Reattaching to an existing engine CLI yields no exit event for the request ID.
      if (typeof id === 'string' && created.id !== id) launchers.delete(id);
      return created;
    } catch (error) { if (typeof id === 'string') launchers.delete(id); throw error; }
  });
  options.handle('lair:terminal-command', (_event, shellId: unknown, text: unknown) => command(shellId, text));
  options.handle('lair:terminal-kill', (_event, id: unknown) => { kill(id); });
  options.handle('lair:terminal-status', () => status());
  options.handle('lair:terminal-list', () => listOpened());

  // Open only web URLs from terminal output in the default browser.
  options.handle('lair:open-link', async (_event, url: unknown) => {
    if (typeof url !== 'string' || url.length > 4096 || !/^(?:https?:\/\/|mailto:)[^\s]+$/i.test(url)) throw new Error(t('desktopSystem.terminal.webOnly'));
    await shell.openExternal(url);
  });

  return {
    shells: shellList, create, command, kill, status, list: listOpened, connectRemote, hiddenPty,
    /**
     * Decide whether to prompt before exit using shell child processes or engine hook state. Skip prompts for resumable input waits.
     * Treat unknown states as potentially active, including Windows Claude or Grok without hooks and Windows shells with unreadable process state.
     */
    async busy(): Promise<TerminalStatus[]> {
      const items = await deepStatus();
      const sessions = new Map([...engines].map(([sessionId, item]) => [item.id, sessionId]));
      const states = items.some(item => sessions.has(item.id)) ? await options.engineStates().catch(() => new Map<string, EngineState>()) : new Map<string, EngineState>();
      const result: TerminalStatus[] = [];
      for (const item of items) {
        const sessionId = sessions.get(item.id);
        if (!sessionId) { if (item.busy !== false) result.push(item); continue; }
        const found = states.get(sessionId);
        if (found && (found.state === 'working' || found.state === 'asking' || found.state === undefined)) result.push({ ...item, busy: true, program: found.label });
      }
      return result;
    },
    /**
     * On app shutdown, request cleanup and wait up to 5 seconds for results. Request helper shutdown and wait up to 2 seconds for exit,
     * then force termination and verify for up to 1 second. Log missing responses, uncertain results, forced stops and unconfirmed exits without blocking shutdown.
     */
    async stop() {
      const current = child;
      if (!current) return;
      stopping = true;
      const notes: string[] = [];
      let exited = false;
      const exitSeen = new Promise<true>(resolve => current.once('exit', () => { exited = true; resolve(true); }));
      const within = (promise: Promise<unknown>, ms: number) => new Promise<void>(resolve => { const timer = setTimeout(resolve, ms); void promise.then(() => { clearTimeout(timer); resolve(); }); });
      const answer = await new Promise<{ result?: CleanupResult; none?: true }>(resolve => {
        const timer = setTimeout(() => { killedAll = null; resolve({ none: true }); }, STOP_RESULT_MS);
        killedAll = result => { clearTimeout(timer); resolve({ result }); };
        void exitSeen.then(() => { clearTimeout(timer); killedAll = null; resolve({ none: true }); });
        send({ type: 'kill-all' });
      });
      if (answer.none) notes.push(
        /* i18n-keep: Shutdown note for lair.log and diagnostic app errors. */ `정리 결과 응답이 ${STOP_RESULT_MS / 1000}초 안에 오지 않았어`);
      else if (!answer.result) notes.push(
        /* i18n-keep: Shutdown log note. */ '정리 결과가 오지 않았어');
      else if (!answer.result.confirmed) notes.push(
        /* i18n-keep: Shutdown log note. */ `확인하지 못한 프로세스가 있을 수 있어(${answer.result.reasons.join('; ') ||
        /* i18n-keep: Fallback for a missing log reason. */ '이유 없음'})`);
      live.clear();
      if (!exited) {
        current.kill();
        await within(exitSeen, STOP_EXIT_MS);
      }
      if (!exited) {
        notes.push(
          /* i18n-keep: Shutdown log note. */ '보조 프로세스가 종료 요청에 끝나지 않아 강제로 끝냈어');
        try { if (current.pid !== undefined) process.kill(current.pid, 'SIGKILL'); } catch { /* Already exited or unable to signal. */ }
        await within(exitSeen, STOP_FORCED_MS);
        if (!exited) notes.push(
          /* i18n-keep: Shutdown log note. */ '강제 종료 뒤에도 보조 프로세스의 종료를 확인하지 못했어');
      }
      if (notes.length) {
        const text =
          /* i18n-keep: Shutdown entry for lair.log and diagnostic app errors only. */ `터미널 종료를 다 확인하지 못했어 · ${notes.join(' · ')}`;
        logLine('terminal', text);
        options.reportError('터미널', text);
      }
    },
  };
}

/** Check whether the resolved path equals or lies inside the resolved base directory. */
export function insideFolder(path: string, root: string): boolean {
  let base: string;
  try { base = realpathSync(root); } catch { return false; }
  return path === base || path.startsWith(base.endsWith(sep) ? base : base + sep);
}
