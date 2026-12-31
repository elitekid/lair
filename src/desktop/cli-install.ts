// Main process support for command line and link settings.
// Install or remove lair and inspect or change the lair:// handler asynchronously on user action only. No watchers or timers.
// Development runs (unpackaged, --data-dir or LAIR_NEXT_DATA_DIR) leave user PATH, home and OS handlers unchanged. Return codes only.
import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, readFile, readlink, realpath, rename, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { app } from 'electron';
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
/** For .desktop lookup and user registration use absolute $XDG_DATA_HOME or fall back to ~/.local/share. */
function userDataHome(): string {
  const given = process.env.XDG_DATA_HOME;
  return given && isAbsolute(given) ? given : join(homedir(), '.local', 'share');
}

/** Detect unpackaged or test data runs to protect the installed PATH, links and handlers. */
function devRun(): boolean {
  return !app.isPackaged || launch.dataArgument !== undefined || Boolean(process.env[CLI_DATA_DIR_ENV]);
}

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

/** Check whether the link points directly to this launcher. Resolve relative links from their directory and compare real paths. */
async function pointsAtShell(link: string): Promise<boolean> {
  const target = resolve(dirname(link), await readlink(link));
  const shell = shellFile();
  if (target === shell) return true;
  const [a, b] = await Promise.all([realpath(target).catch(() => null), realpath(shell).catch(() => null)]);
  return a !== null && a === b;
}

type LinkKind = 'ours' | 'missing' | 'other';
async function linkKind(link: string): Promise<LinkKind> {
  let info;
  try { info = await lstat(link); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
  if (!info.isSymbolicLink()) return 'other';
  return (await pointsAtShell(link).catch(() => false)) ? 'ours' : 'other';
}

function localBinOnPath(): boolean {
  const wanted = dirname(localLink());
  return (process.env.PATH ?? '').split(delimiter).some(entry => entry !== '' && resolve(entry) === wanted);
}

async function unixStatus(): Promise<CliInstallStatus> {
  const link = localLink();
  const kind = await linkKind(link).catch(() => 'other' as const);
  if (kind === 'ours') return { state: 'installed', path: link, onPath: localBinOnPath() };
  if (process.platform === 'linux' && (await linkKind(PACKAGE_LINK).catch(() => 'other' as const)) === 'ours') return { state: 'package', path: PACKAGE_LINK, onPath: true };
  if (kind === 'other') return { state: 'other', path: link, reason: 'other-owner' };
  return { state: 'missing', path: link, onPath: localBinOnPath() };
}

async function unixInstall(): Promise<CliInstallStatus> {
  const link = localLink();
  const before = await unixStatus();
  if (before.state !== 'missing') return before;
  try {
    await stat(shellFile());
    await mkdir(dirname(link), { recursive: true });
    await symlink(shellFile(), link);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return { ...(await unixStatus()), reason: 'failed' };
  }
  return unixStatus();
}

async function unixUninstall(): Promise<CliInstallStatus> {
  const link = localLink();
  const before = await unixStatus();
  // Remove only links to our launcher. Leave other programs' files untouched.
  if (before.state !== 'installed') return before;
  try { await unlink(link); } catch { return { ...(await unixStatus()), reason: 'failed' }; }
  return unixStatus();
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

/** Check whether user PATH includes our bin directory after any requested addition or removal. */
async function windowsPath(mode: 'read' | 'add' | 'remove'): Promise<boolean> {
  const out = await runPowerShell(PATH_SCRIPT, { LAIR_CLI_BIN: shellDir(), LAIR_CLI_MODE: mode });
  return out.trim().endsWith('present');
}

async function windowsStatus(): Promise<CliInstallStatus> {
  try {
    const present = await windowsPath('read');
    return { state: present ? 'installed' : 'missing', path: shellDir(), onPath: present };
  } catch {
    return { state: 'missing', path: shellDir(), reason: 'failed' };
  }
}

async function windowsChange(mode: 'add' | 'remove'): Promise<CliInstallStatus> {
  try {
    if (mode === 'add') await stat(shellFile());
    await windowsPath(mode);
  } catch {
    return { ...(await windowsStatus()), reason: 'failed' };
  }
  const after = await windowsStatus();
  return after.reason ? after : { ...after, reason: 'new-terminal' };
}

// ---- lair command: first three of five handlers ----

const supported = (): boolean => process.platform === 'darwin' || process.platform === 'linux' || process.platform === 'win32';

export function cliInstallStatus(): Promise<CliInstallStatus> {
  return exclusive(async () => {
    if (!supported() || appImagePath()) return { state: 'unsupported' };
    if (devRun()) return { state: 'dev', reason: 'dev-run' };
    return process.platform === 'win32' ? windowsStatus() : unixStatus();
  });
}

export function cliInstall(): Promise<CliInstallStatus> {
  return exclusive(async () => {
    if (!supported() || appImagePath()) return { state: 'unsupported' };
    if (devRun()) return { state: 'dev', reason: 'dev-run' };
    return process.platform === 'win32' ? windowsChange('add') : unixInstall();
  });
}

export function cliUninstall(): Promise<CliInstallStatus> {
  return exclusive(async () => {
    if (!supported() || appImagePath()) return { state: 'unsupported' };
    if (devRun()) return { state: 'dev', reason: 'dev-run' };
    return process.platform === 'win32' ? windowsChange('remove') : unixUninstall();
  });
}

// ---- lair:// link handler ----

/** Query the Linux default .desktop name via xdg-mime, returning empty if unset. Electron isDefaultProtocolClient invokes tools synchronously on Linux. */
async function linuxHandlerDesktop(): Promise<string> {
  try { return (await run('xdg-mime', ['query', 'default', MIME])).trim(); } catch { return ''; }
}

/** Require a safe single filename so xdg-mime output cannot redirect reads elsewhere. */
const DESKTOP_NAME = /^[^/\\\0\s]+\.desktop$/;

/** First .desktop Exec token, through the closing quote if quoted or up to the first space. */
function execFirstToken(value: string): string {
  const text = value.trim();
  if (text.startsWith('"')) { const end = text.indexOf('"', 1); return end > 0 ? text.slice(1, end) : ''; }
  return text.split(/\s/, 1)[0] ?? '';
}

/**
 * Search applications under $XDG_DATA_HOME (default ~/.local/share), then each $XDG_DATA_DIRS entry (default /usr/local/share and /usr/share).
 * Return the first [Desktop Entry] Exec token from the first matching .desktop file, or null if absent.
 */
async function desktopExecFirst(name: string): Promise<string | null> {
  if (!DESKTOP_NAME.test(name)) return null;
  const dataDirs = (process.env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':').filter(dir => dir !== '' && isAbsolute(dir));
  for (const base of [userDataHome(), ...dataDirs]) {
    let text: string;
    try { text = await readFile(join(base, 'applications', name), 'utf8'); } catch { continue; }
    let inEntry = false;
    for (const row of text.split(/\r?\n/)) {
      if (row.startsWith('[')) { inEntry = row.trim() === '[Desktop Entry]'; continue; }
      if (inEntry && row.startsWith('Exec=')) return execFirstToken(row.slice('Exec='.length)) || null;
    }
    return null;
  }
  return null;
}

/** Compare real paths to verify our .desktop points to this executable. Exclude same-name files from other installations. */
async function desktopPointsAtMe(name: string): Promise<boolean> {
  const exec = await desktopExecFirst(name);
  if (exec === null) return false;
  const [a, b] = await Promise.all([realpath(exec).catch(() => null), realpath(appExecutable()).catch(() => null)]);
  return a !== null && a === b;
}

async function linkHandlerStatus(): Promise<LinkHandlerStatus> {
  const canSet = supported() && !devRun();
  const reason = canSet ? {} : { reason: supported() ? 'dev-run' as const : 'unsupported' as const };
  if (process.platform === 'linux') {
    const desktop = await linuxHandlerDesktop();
    return { isDefault: desktop === DESKTOP_FILE && await desktopPointsAtMe(desktop),...(desktop ? { handlerName: desktop.replace(/\.desktop$/, '') } : {}), canSet, ...reason };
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

/** Check whether the system .desktop belongs to this deb or rpm installation. */
async function packageInstalled(): Promise<boolean> {
  try { return (await readFile(PACKAGE_DESKTOP, 'utf8')).includes(appExecutable()); } catch { return false; }
}

/** Match the package desktop_entry name and icon in scripts/package-linux-preview.py. Use the absolute executable path for Exec. */
function desktopEntry(exec: string): string {
  return ['[Desktop Entry]', 'Type=Application', 'Name=Lair', `Exec=${exec} ${CLI_LINK_REGISTER_ARGS.join(' ')} %u`, 'Icon=lair', 'Terminal=false',
    'Categories=Development;Utility;', `MimeType=${MIME};`, ''].join('\n');
}

/**
 * After migration to a system package, remove a user handler .desktop pointing to a missing old executable.
 * It shadows the same name in /usr/share and breaks lair:// and app menus. Preserve entries for other existing installations.
 */
async function linuxDropStaleHandler(): Promise<void> {
  if (process.platform !== 'linux' || devRun() || !await packageInstalled()) return;
  const dir = join(userDataHome(), 'applications');
  const exec = await desktopExecFirst(DESKTOP_FILE);
  if (exec === null || exec === appExecutable() || !isAbsolute(exec)) return;
  // Handle only unescaped tokens in our writer's format. Unresolved escapes could cause stat and deletion against the wrong path.
  const token = execToken(exec);
  if (token === null) return;
  // Remove only on missing paths. Permission and I/O failures may hide another installation.
  if (await stat(exec).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) return;
  // desktopExecFirst searches user directories first. Remove only when the user file exists.
  const file = join(dir, DESKTOP_FILE);
  if (!await readFile(file, 'utf8').then(text => text.includes(`Exec=${token}`), () => false)) return;
  await unlink(file);
  // Refresh the cache asynchronously to avoid delaying queued handler changes.
  void run('update-desktop-database', [dir]).catch(() => undefined);
}

async function linuxSetHandler(): Promise<boolean> {
  if (await packageInstalled()) {
    // Use Electron registration only when the app desktop name matches the package .desktop because xdg-settings uses CHROME_DESKTOP.
    if (process.env.CHROME_DESKTOP === DESKTOP_FILE && app.setAsDefaultProtocolClient(SCHEME)) return true;
    await run('xdg-mime', ['default', DESKTOP_FILE, MIME]);
    return true;
  }
  const exec = execToken(appExecutable());
  if (exec === null) return false;
  const dir = join(userDataHome(), 'applications');
  await mkdir(dir, { recursive: true });
  const file = join(dir, DESKTOP_FILE);
  const temporary = `${file}.tmp-${process.pid}`;
  await writeFile(temporary, desktopEntry(exec), { mode: 0o644 });
  await chmod(temporary, 0o644);
  await rename(temporary, file).catch(async error => { await unlink(temporary).catch(() => undefined); throw error; });
  // Skip unavailable cache refresh tools. xdg-mime works independently and default handler assignment is separate.
  await run('update-desktop-database', [dir]).catch(() => undefined);
  await run('xdg-mime', ['default', DESKTOP_FILE, MIME]);
  return true;
}

async function linkHandlerSet(): Promise<LinkHandlerStatus> {
  if (!supported() || devRun()) return linkHandlerStatus();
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
