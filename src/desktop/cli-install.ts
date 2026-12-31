// Main process support for command line and link settings.
// Install or remove lair and inspect or change the lair:// handler asynchronously on user action only. No watchers or timers.
// Development runs (unpackaged, --data-dir or LAIR_NEXT_DATA_DIR) leave user PATH, home and OS handlers unchanged. Return codes only.
// Decisions and file work live in native/processes/desktop_door.pruv. This file calls Electron and external tools.
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { app } from 'electron';
import { processes } from '../backend/process-native';
import type { CliPlace, DoorCliNative } from '../backend/process-native-door';
import { systemPowerShellPath } from '../backend/windows-system';
import { CLI_DATA_DIR_ENV, CLI_LINK_REGISTER_ARGS } from '../shared/cli-door';
import type { CliDoorStatus, CliInstallStatus, LinkHandlerStatus } from '../shared/cli-bridge';
import { appExecutable, appImagePath } from './app-executable';
import { DESKTOP_FILE } from './capture-overlay';
import type { IpcRegister } from './ipc-register';
import { launch } from './single-instance';
import { execToken } from './update/registrations';

const COMMAND = 'lair';
const SCHEME = 'lair';
const MIME = 'x-scheme-handler/lair';
/** Share Windows registration arguments with single-instance.ts registerLinkHandlerIfMissing so isDefaultProtocolClient matches. */
const WINDOWS_LINK_ARGS = [...CLI_LINK_REGISTER_ARGS];
const PACKAGE_LINK = `/usr/bin/${COMMAND}`;
const PACKAGE_DESKTOP = `/usr/share/applications/${DESKTOP_FILE}`;
const TOOL_TIMEOUT_MS = 15_000;

const native = (): DoorCliNative => processes() as unknown as DoorCliNative;

/** .desktop lookup reads $XDG_DATA_HOME and $XDG_DATA_DIRS. */
const dataHome = (): string => process.env.XDG_DATA_HOME ?? '';
const dataDirs = (): string => process.env.XDG_DATA_DIRS ?? '';

/** Facts that mark an unpackaged or test data run, which must not change the installed PATH, links and handlers. */
const runFacts = (): [packaged: boolean, dataArgument: boolean, dataEnv: string] => [app.isPackaged, launch.dataArgument !== undefined, process.env[CLI_DATA_DIR_ENV] ?? ''];

/** Whether the link handler may be changed, and why not. */
const handlerGate = (): { allowed: boolean; reason: string } => native().cliGate(process.platform, ...runFacts());

/** Bundled launcher (Contents/Resources/bin/lair on macOS, bin under resources on Windows and Linux). */
const shellDir = (): string => join(process.resourcesPath, 'bin');
const shellFile = (): string => join(shellDir(), process.platform === 'win32' ? `${COMMAND}.cmd` : COMMAND);
const localLink = (): string => join(homedir(), '.local', 'bin', COMMAND);

function run(file: string, args: string[], env?: NodeJS.ProcessEnv, timeout = TOOL_TIMEOUT_MS): Promise<string> {
  return new Promise((done, fail) => {
    execFile(file, args, { env: env ?? process.env, timeout, windowsHide: true, maxBuffer: 256 * 1024 }, (error, stdout) => {
      if (error) fail(error); else done(String(stdout));
    });
  });
}

/** Serialize overlapping clicks to avoid interleaved PATH updates and link creation. */
let queue: Promise<unknown> = Promise.resolve();
function exclusive<T>(job: () => Promise<T>): Promise<T> {
  const next = queue.then(job, job);
  queue = next.catch(() => undefined);
  return next;
}

// ---- macOS and Linux: ~/.local/bin/lair symlink ----

/** Convert a native status. */
function placeStatus(place: CliPlace): CliInstallStatus {
  return {
    state: place.state as CliInstallStatus['state'], path: place.path,
    ...(place.listed >= 0 ? { onPath: place.listed === 1 } : {}), ...(place.reason ? { reason: place.reason as CliInstallStatus['reason'] } : {}),
  };
}

async function unixLink(action: 'status' | 'install' | 'uninstall'): Promise<CliInstallStatus> {
  return placeStatus(await native().cliUnix(action, localLink(), shellFile(), PACKAGE_LINK, process.platform, process.env.PATH ?? '', process.cwd()));
}

// ---- Windows: add or remove resources\bin in the user PATH ----

const POWERSHELL = (): string => systemPowerShellPath();
/**
 * Pass paths and actions through environment variables without script interpolation. Avoid setx's 1024-character truncation.
 * Read raw unexpanded Path and its type from HKCU\Environment. Edit only our entry, preserving all others, empty entries, order and type.
 * Broadcast WM_SETTINGCHANGE only after a write, matching un.RemoveCliPath in scripts/windows-installer.nsi.
 */
const PATH_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$bin = $env:LAIR_CLI_BIN',
  '$mode = $env:LAIR_CLI_MODE',
  "function Norm($s) { return $s.Trim().Trim('\"').TrimEnd('\\').ToLowerInvariant() }",
  "$write = ($mode -eq 'add' -or $mode -eq 'remove')",
  '$has = $false',
  '$changed = $false',
  '$key = $null',
  'try {',
  "  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $write)",
  "  if ($null -eq $key -and $mode -eq 'add') { $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment') }",
  '  if ($null -ne $key) {',
  "    $raw = ''",
  '    $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString',
  "    $exists = (@($key.GetValueNames()) -contains 'Path')",
  '    if ($exists) {',
  "      $raw = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
  "      $kind = $key.GetValueKind('Path')",
  '    }',
  '    $usable = ($kind -eq [Microsoft.Win32.RegistryValueKind]::String -or $kind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString)',
  '    if (-not $usable) {',
  "      if ($write) { throw 'Path value kind is not String or ExpandString' }",
  "      $raw = ''",
  '    }',
  "    $items = @()",
  "    if ($raw -ne '') { $items = @($raw.Split(';')) }",
  '    $expand = ($kind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString)',
  '    $binNorm = Norm $bin',
  '    $keep = @()',
  '    foreach ($item in $items) {',
  '      $match = $false',
  "      if ($item -ne '') {",
  '        if ((Norm $item) -eq $binNorm) { $match = $true }',
  '        elseif ($expand -and (Norm ([Environment]::ExpandEnvironmentVariables($item))) -eq $binNorm) { $match = $true }',
  '      }',
  '      if ($match) { $has = $true } else { $keep += $item }',
  '    }',
  "    if ($mode -eq 'add' -and -not $has) {",
  "      if ($raw -eq '') { $new = $bin } else { $new = $raw + ';' + $bin }",
  "      $key.SetValue('Path', $new, $kind)",
  '      $has = $true',
  '      $changed = $true',
  "    } elseif ($mode -eq 'remove' -and $has) {",
  "      $new = ($keep -join ';')",
  "      if ($new -eq '') { $key.DeleteValue('Path') } else { $key.SetValue('Path', $new, $kind) }",
  '      $has = $false',
  '      $changed = $true',
  '    }',
  '  }',
  '} finally {',
  '  if ($null -ne $key) { $key.Close() }',
  '}',
  'if ($changed) {',
  '  try {',
  "    $sig = '[DllImport(\"user32.dll\", CharSet = CharSet.Unicode, SetLastError = true)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'",
  "    Add-Type -MemberDefinition $sig -Name 'NativeBroadcast' -Namespace 'LairCli'",
  '    $result = [UIntPtr]::Zero',
  "    [void][LairCli.NativeBroadcast]::SendMessageTimeout([IntPtr]0xFFFF, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result)",
  '  } catch { }',
  '}',
  "if ($has) { Write-Output 'present' } else { Write-Output 'absent' }",
].join('\n');

/**
 * Run PowerShell via -EncodedCommand and return stdout. Pass values exclusively through env without interpolation.
 * lair-command-door.ts also uses this for permission checks before opening.
 */
export function runPowerShell(script: string, env: Record<string, string>, timeoutMs?: number): Promise<string> {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return run(POWERSHELL(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { ...process.env, ...env }, timeoutMs);
}

/** Query or change the user PATH. The script output says whether it includes our bin directory afterwards. */
function windowsPath(mode: 'read' | 'add' | 'remove'): Promise<string> {
  return runPowerShell(PATH_SCRIPT, { LAIR_CLI_BIN: shellDir(), LAIR_CLI_MODE: mode });
}

async function windowsStatus(change: '' | 'changed' | 'failed' = ''): Promise<CliInstallStatus> {
  let output = '';
  let ok = true;
  try { output = await windowsPath('read'); } catch { ok = false; }
  return placeStatus(native().cliWindows(shellDir(), ok, output, change));
}

async function windowsChange(mode: 'add' | 'remove'): Promise<CliInstallStatus> {
  let change: 'changed' | 'failed' = 'changed';
  try {
    if (mode === 'add' && !await native().cliFileExists(shellFile())) change = 'failed';
    else await windowsPath(mode);
  } catch { change = 'failed'; }
  return windowsStatus(change);
}

// ---- lair command: first three of five handlers ----

function cliAction(action: 'status' | 'install' | 'uninstall'): Promise<CliInstallStatus> {
  return exclusive(async () => {
    const route = native().cliRoute(process.platform, Boolean(appImagePath()), ...runFacts());
    if (route === 'unsupported') return { state: 'unsupported' };
    if (route === 'dev') return { state: 'dev', reason: 'dev-run' };
    if (route === 'unix') return unixLink(action);
    return action === 'status' ? windowsStatus() : windowsChange(action === 'install' ? 'add' : 'remove');
  });
}

export function cliInstallStatus(): Promise<CliInstallStatus> {
  return cliAction('status');
}

export function cliInstall(): Promise<CliInstallStatus> {
  return cliAction('install');
}

export function cliUninstall(): Promise<CliInstallStatus> {
  return cliAction('uninstall');
}

// ---- lair:// link handler ----

/** Query the Linux default .desktop name via xdg-mime, returning empty if unset. Electron isDefaultProtocolClient invokes tools synchronously on Linux. */
async function linuxHandlerDesktop(): Promise<string> {
  try { return (await run('xdg-mime', ['query', 'default', MIME])).trim(); } catch { return ''; }
}

async function linkHandlerStatus(): Promise<LinkHandlerStatus> {
  const gate = handlerGate();
  const canSet = gate.allowed;
  const reason = gate.reason ? { reason: gate.reason as 'dev-run' | 'unsupported' } : {};
  if (process.platform === 'linux') {
    const desktop = await linuxHandlerDesktop();
    // Default only when our .desktop file runs this executable, not a same-name file from another installation.
    const probe = await native().cliHandlerProbe(desktop, DESKTOP_FILE, dataHome(), dataDirs(), homedir(), appExecutable());
    return { isDefault: probe.mine, ...(desktop ? { handlerName: probe.name } : {}), canSet, ...reason };
  }
  if (process.platform === 'win32' || process.platform === 'darwin') {
    let isDefault = false;
    let handlerName: string | undefined;
    try {
      isDefault = process.platform === 'win32' ? app.isDefaultProtocolClient(SCHEME, process.execPath, WINDOWS_LINK_ARGS) : app.isDefaultProtocolClient(SCHEME);
      handlerName = app.getApplicationNameForProtocol(`${SCHEME}://`) || undefined;
    } catch { /* Treat query failures as nondefault. */ }
    return { isDefault, ...(handlerName ? { handlerName } : {}), canSet, ...reason };
  }
  return { isDefault: false, canSet: false, reason: 'unsupported' };
}

/**
 * After migration to a system package, remove a user handler .desktop pointing to a missing old executable.
 * It shadows the same name in /usr/share and breaks lair:// and app menus. Preserve entries for other existing installations.
 */
async function linuxDropStaleHandler(): Promise<void> {
  if (process.platform !== 'linux' || !handlerGate().allowed) return;
  const exec = await native().cliDropPlan(PACKAGE_DESKTOP, DESKTOP_FILE, dataHome(), dataDirs(), homedir(), appExecutable());
  if (!exec) return;
  // Handle only unescaped tokens in our writer's format. Unresolved escapes could cause stat and deletion against the wrong path.
  const token = execToken(exec);
  if (token === null) return;
  const dir = await native().cliDropHandler(exec, token, DESKTOP_FILE, dataHome(), homedir());
  // Refresh the cache asynchronously to avoid delaying queued handler changes.
  if (dir) void run('update-desktop-database', [dir]).catch(() => undefined);
}

async function linuxSetHandler(): Promise<boolean> {
  if (await native().cliPackageInstalled(PACKAGE_DESKTOP, appExecutable())) {
    // Use Electron registration only when the app desktop name matches the package .desktop because xdg-settings uses CHROME_DESKTOP.
    if (process.env.CHROME_DESKTOP === DESKTOP_FILE && app.setAsDefaultProtocolClient(SCHEME)) return true;
    await run('xdg-mime', ['default', DESKTOP_FILE, MIME]);
    return true;
  }
  const exec = execToken(appExecutable());
  if (exec === null) return false;
  const dir = await native().cliWriteHandler(dataHome(), homedir(), DESKTOP_FILE, exec, [...CLI_LINK_REGISTER_ARGS], MIME, process.pid);
  if (!dir) return false;
  // Skip unavailable cache refresh tools. xdg-mime works independently and default handler assignment is separate.
  await run('update-desktop-database', [dir]).catch(() => undefined);
  await run('xdg-mime', ['default', DESKTOP_FILE, MIME]);
  return true;
}

async function linkHandlerSet(): Promise<LinkHandlerStatus> {
  if (!handlerGate().allowed) return linkHandlerStatus();
  let attempted = false;
  try {
    if (process.platform === 'win32') attempted = app.setAsDefaultProtocolClient(SCHEME, process.execPath, WINDOWS_LINK_ARGS);
    else if (process.platform === 'darwin') attempted = app.setAsDefaultProtocolClient(SCHEME);
    else attempted = await linuxSetHandler();
  } catch { attempted = false; }
  const after = await linkHandlerStatus();
  return !after.isDefault || !attempted ? { ...after, reason: 'failed' } : after;
}

/** Set this app as the default lair:// handler. Window IPC and app.link-handler-set (always confirmed) share the function and queue. */
export function setLinkHandler(): Promise<LinkHandlerStatus> {
  return exclusive(linkHandlerSet);
}

/** Share install status, install, uninstall and handler status with remote:host-admin. Exclude handler changes because the OS picker opens locally. */
export interface CliAdminOps {
  cliStatus(): Promise<CliInstallStatus>;
  install(): Promise<CliInstallStatus>;
  uninstall(): Promise<CliInstallStatus>;
  status(): Promise<{ cli: CliInstallStatus; linkHandler: LinkHandlerStatus }>;
}

export function cliAdminOps(doorStatus: () => CliDoorStatus): CliAdminOps {
  const withDoor = async (job: Promise<CliInstallStatus>): Promise<CliInstallStatus> => ({ ...await job, door: doorStatus() });
  const cliStatus = (): Promise<CliInstallStatus> => withDoor(cliInstallStatus());
  return {
    cliStatus,
    install: () => withDoor(cliInstall()),
    uninstall: () => withDoor(cliUninstall()),
    status: async () => ({ cli: await cliStatus(), linkHandler: await linkHandlerStatus() }),
  };
}

/**
 * Register five argument-free IPC handlers. src/shared/ipc-channels.ts accepts only window calls.
 * Read command endpoint status via doorStatus from lair-command-door.ts and include it as door in the install status reply.
 */
export function registerCliInstall(ipc: Pick<IpcRegister, 'handle'>, doorStatus: () => CliDoorStatus): void {
  const ops = cliAdminOps(doorStatus);
  // Run once at startup in the handler change queue to avoid overlap.
  void exclusive(linuxDropStaleHandler).catch(() => undefined);
  ipc.handle('lair:cli-install-status', () => ops.cliStatus());
  ipc.handle('lair:cli-install', () => ops.install());
  ipc.handle('lair:cli-uninstall', () => ops.uninstall());
  ipc.handle('lair:link-handler-status', () => linkHandlerStatus());
  ipc.handle('lair:link-handler-set', () => exclusive(linkHandlerSet));
}
