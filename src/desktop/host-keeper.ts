/**
 * Manage unattended hosts in the main process.
 * - Unless disabled, use prevent-app-suspension while remote access is on and prevent-display-sleep during remote viewing.
 * - On macOS a user LaunchAgent starts the executable directly. Login items can silently fail without signing and notarization.
 *   Launching the app directly keeps permissions with the app instead of Node. launchd restarts it after a nonzero exit.
 *   Quitting Lair exits with 0 to prevent restart. Windows uses an app login item.
 * - Display FileVault and automatic login status without changing OS security settings.
 */
import { app, powerSaveBlocker } from 'electron';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import type { HostEnvironment } from '../remote/shared';
import { t } from '../shared/i18n/desktop-remote';
import { appExecutable } from './app-executable';
// Share desktop entry Exec argument construction in update/registrations.ts with the Linux updater.
import { desktopExecArgument } from './update/registrations';

/** Mark launchd launches so launchd can handle restarts via exit code 75. */
export const LAUNCH_AGENT_ENV = 'LAIR_LAUNCH_AGENT';
export const LAUNCH_AGENT_RESTART_CODE = 75;

/** Read output regardless of exit code. Commands like fdesetup isactive also encode state in the exit code (1 when off). */
function run(file: string, args: string[]): Promise<string> {
  return new Promise(resolve => execFile(file, args, { timeout: 5000, maxBuffer: 256 * 1024, windowsHide: true }, (_error, stdout) => resolve(String(stdout ?? ''))));
}

/** True only for missing paths. Assume the path exists on permission or I/O errors. */
function missingFile(path: string): boolean {
  try { statSync(path); return false; } catch (error) { const code = (error as NodeJS.ErrnoException).code; return code === 'ENOENT' || code === 'ENOTDIR'; }
}

/** SMAppService status of a LaunchAgent plist. 2 (requiresApproval) is off in System Settings, which leaves the plist and launchctl as they were. */
const LEGACY_STATUS = "ObjC.import('ServiceManagement'); function run(argv) { return String($.SMAppService.statusForLegacyURL($.NSURL.fileURLWithPath(argv[0]))); }";

const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export class HostKeeper {
  private blocker: { id: number; kind: 'system' | 'display' } | null = null;
  private readonly label: string;
  private readonly plistPath: string;
  private readonly autostartPath: string;
  private cached: { fileVault: HostEnvironment['fileVault']; autoLogin: HostEnvironment['autoLogin']; at: number } = { fileVault: 'unknown', autoLogin: 'unknown', at: 0 };
  /** macOS only. Kept from the last read because reading it starts a process and the status is built often. */
  private switchedOff = false;
  /** The user may come back from changing it in System Settings. */
  private readonly onFocus = (): void => { void this.readLoginSwitch(); };

  constructor(private readonly options: { dataDirectory: string; defaultDataDirectory: boolean; log(line: string): void; changed(): void }) {
    // Use one name for the default data directory and a distinct name per test directory.
    this.label = options.defaultDataDirectory ? 'com.lair.next.host'
      : `com.lair.next.host.${createHash('sha256').update(options.dataDirectory).digest('hex').slice(0, 8)}`;
    this.plistPath = join(homedir(), 'Library', 'LaunchAgents', `${this.label}.plist`);
    // Use a fixed XDG autostart filename for default data and the same 8-character hash otherwise. Require absolute XDG_CONFIG_HOME.
    const configHome = process.env.XDG_CONFIG_HOME && isAbsolute(process.env.XDG_CONFIG_HOME) ? process.env.XDG_CONFIG_HOME : join(homedir(), '.config');
    this.autostartPath = join(configHome, 'autostart', `${options.defaultDataDirectory ? 'dev.lair.next.host' : `dev.lair.next.host.${createHash('sha256').update(options.dataDirectory).digest('hex').slice(0, 8)}`}.desktop`);
    this.repairAutostart();
    void this.refresh();
    if (process.platform === 'darwin') { app.on('browser-window-focus', this.onFocus); void this.readLoginSwitch(); }
  }

  /**
   * Replace only the first Exec field in an enabled XDG autostart file if the executable disappeared after a move, e.g. .tar.gz to .deb.
   * The app counts the file as the login item unless a disable flag is set, so stale paths silently prevent startup. Preserve other lines, disable flags and arguments.
   */
  private repairAutostart(): void {
    if (process.platform !== 'linux' || !app.isPackaged) return;
    let text: string;
    // Skip symlinks because rename would break links managed by dotfile tools.
    try { if (lstatSync(this.autostartPath).isSymbolicLink()) return; text = readFileSync(this.autostartPath, 'utf8'); } catch { return; }
    const line = /^Exec=("(?:\\\\.|[^"])*")/m.exec(text);
    if (!line) return;
    const token = line[1];
    const first = token.slice(1, -1).replace(/\\\\(.)/g, '$1');
    // Require an exact round trip through our quoting format to avoid changing misdecoded characters.
    const executable = appExecutable();
    if (first === executable || desktopExecArgument(first) !== token || !isAbsolute(first) || !missingFile(first)) return;
    const next = text.slice(0, line.index) + 'Exec=' + desktopExecArgument(executable) + text.slice(line.index + line[0].length);
    const temp = `${this.autostartPath}.${process.pid}.tmp`;
    try {
      writeFileSync(temp, next, { mode: 0o644 });
      renameSync(temp, this.autostartPath);
      this.options.log('사람 없는 호스트 · 옛 실행 파일을 가리키던 자동 시작 파일을 지금 실행 파일로 고침');
    } catch (error) {
      rmSync(temp, { force: true });
      this.options.log(`사람 없는 호스트 · 옛 자동 시작 파일을 고치지 못함: ${String(error)}`);
    }
  }

  /** Adjust sleep blockers when remote access or screen sharing changes. */
  update(state: { doorOn: boolean; viewing: boolean; preventSleep: boolean }): void {
    const want = !state.preventSleep || !state.doorOn ? null : state.viewing ? 'display' : 'system';
    if (want === (this.blocker?.kind ?? null)) return;
    if (this.blocker) { powerSaveBlocker.stop(this.blocker.id); this.blocker = null; }
    if (want) {
      const id = powerSaveBlocker.start(want === 'display' ? 'prevent-display-sleep' : 'prevent-app-suspension');
      this.blocker = { id, kind: want };
      this.options.log(`사람 없는 호스트 · 잠자기 막기 ${want === 'display' ? '(화면까지)' : '(시스템)'}`);
    } else this.options.log('사람 없는 호스트 · 잠자기 막기 끔');
  }

  /** Login item's launchd label used by the updater to build the kickstart target. */
  get agentLabel(): string { return this.label; }
  private launchedByAgent(): boolean { return process.platform === 'darwin' && process.env[LAUNCH_AGENT_ENV] === '1'; }

  /** The OS keeps the entry when the user turns it off in its settings, so read that switch too. */
  private openAtLogin(): boolean {
    if (process.platform === 'darwin') return existsSync(this.plistPath) && !this.switchedOff;
    if (process.platform === 'win32') {
      try {
        const settings = app.getLoginItemSettings({ path: process.execPath, args: this.launchArguments() });
        return settings.openAtLogin && settings.executableWillLaunchAtLogin;
      } catch { return false; }
    }
    if (process.platform === 'linux') {
      try { return !/^[ \t]*(Hidden[ \t]*=[ \t]*true|X-GNOME-Autostart-enabled[ \t]*=[ \t]*false)[ \t\r]*$/m.test(readFileSync(this.autostartPath, 'utf8')); } catch { return false; }
    }
    return false;
  }

  /** Read the macOS System Settings switch again. Without the API (before macOS 13) or on a failed read the plist alone decides. */
  async readLoginSwitch(): Promise<void> {
    if (process.platform !== 'darwin' || !existsSync(this.plistPath)) return;
    const off = (await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', LEGACY_STATUS, this.plistPath])).trim() === '2';
    if (off === this.switchedOff) return;
    this.switchedOff = off;
    this.options.changed();
  }

  environment(preventSleep: boolean): HostEnvironment {
    return {
      openAtLogin: this.openAtLogin(),
      loginMethod: process.platform === 'darwin' ? 'launch-agent' : process.platform === 'win32' ? 'login-item' : process.platform === 'linux' ? 'xdg-autostart' : 'none',
      launchedByAgent: this.launchedByAgent(),
      preventSleep,
      blocking: this.blocker?.kind ?? 'none',
      fileVault: this.cached.fileVault,
      autoLogin: this.cached.autoLogin,
    };
  }

  private reading: Promise<void> | null = null;

  /** Read FileVault and automatic login status, cache for 1 minute and share pending reads. */
  refresh(): Promise<void> {
    if (this.reading) return this.reading;
    if (Date.now() - this.cached.at < 60_000) return Promise.resolve();
    this.reading = this.read().finally(() => { this.reading = null; this.options.changed(); });
    return this.reading;
  }

  private async read(): Promise<void> {
    this.cached.at = Date.now();
    if (process.platform === 'darwin') {
      const vault = (await run('/usr/bin/fdesetup', ['isactive'])).trim();
      const auto = (await run('/usr/bin/defaults', ['read', '/Library/Preferences/com.apple.loginwindow', 'autoLoginUser'])).trim();
      this.cached = { fileVault: vault === 'true' ? 'on' : vault === 'false' ? 'off' : 'unknown', autoLogin: auto ? 'on' : 'off', at: this.cached.at };
    } else if (process.platform === 'win32') {
      const text = await run('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon', '/v', 'AutoAdminLogon']);
      const on = /AutoAdminLogon\s+REG_SZ\s+1/i.test(text);
      this.cached = { fileVault: 'off', autoLogin: text ? (on ? 'on' : 'off') : 'unknown', at: this.cached.at };
    }
  }

  /**
   * Always pass the resolved nondefault data directory on relaunch. Login items do not inherit LAIR_NEXT_DATA_DIR.
   * Preserve any workspace supplied for a test run.
   */
  private launchArguments(): string[] {
    const root = process.argv.slice(app.isPackaged ? 1 : 2).filter(value => /^--work-root=/.test(value));
    return [...(this.options.defaultDataDirectory ? [] : [`--data-dir=${this.options.dataDirectory}`]), ...root];
  }

  /** On macOS only write or remove the plist for the next login. Loading it now would start a second instance. */
  async setOpenAtLogin(enabled: boolean): Promise<void> {
    if (process.platform === 'win32') {
      app.setLoginItemSettings({ openAtLogin: enabled, path: process.execPath, args: this.launchArguments() });
      return;
    }
    if (process.platform === 'linux') { this.setAutostartFile(enabled); return; }
    if (process.platform !== 'darwin') throw new Error(t('desktopRemote.keeper.noAutostart'));
    if (!enabled) { rmSync(this.plistPath, { force: true }); this.options.log(`사람 없는 호스트 · 로그인할 때 켜기 끔(${this.label})`); return; }
    const program = [process.execPath, ...(app.isPackaged ? [] : [app.getAppPath()]), ...this.launchArguments()];
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(this.label)}</string>
  <key>ProgramArguments</key>
  <array>${program.map(item => `\n    <string>${xml(item)}</string>`).join('')}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>ProcessType</key><string>Interactive</string>
  <key>EnvironmentVariables</key><dict><key>${LAUNCH_AGENT_ENV}</key><string>1</string></dict>
</dict>
</plist>
`;
    mkdirSync(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true });
    const temp = `${this.plistPath}.${process.pid}.tmp`;
    writeFileSync(temp, plist, { mode: 0o644 });
    renameSync(temp, this.plistPath);
    this.options.log(`사람 없는 호스트 · 로그인할 때 켜기(${this.label}): ${readFileSync(this.plistPath, 'utf8').length}바이트`);
    // Writing the plist does not flip a switch the user turned off, and only they can.
    await this.readLoginSwitch();
    if (this.switchedOff) throw new Error(t('desktopRemote.keeper.switchedOff'));
  }

  /** Write or remove the Linux XDG autostart file for the next login. */
  private setAutostartFile(enabled: boolean): void {
    if (!enabled) { rmSync(this.autostartPath, { force: true }); this.options.log('사람 없는 호스트 · 로그인할 때 켜기 끔(XDG 자동 시작)'); return; }
    const program = [appExecutable(), ...(app.isPackaged ? [] : [app.getAppPath()]), ...this.launchArguments()];
    const entry = `[Desktop Entry]
Type=Application
Name=Lair
Comment=Lair
Exec=${program.map(desktopExecArgument).join(' ')}
Terminal=false
X-GNOME-Autostart-enabled=true
`;
    mkdirSync(dirname(this.autostartPath), { recursive: true });
    const temp = `${this.autostartPath}.${process.pid}.tmp`;
    writeFileSync(temp, entry, { mode: 0o644 });
    renameSync(temp, this.autostartPath);
    this.options.log(`사람 없는 호스트 · 로그인할 때 켜기(XDG 자동 시작): ${entry.length}바이트`);
  }

  stop(): void {
    app.removeListener('browser-window-focus', this.onFocus);
    if (this.blocker) { powerSaveBlocker.stop(this.blocker.id); this.blocker = null; }
  }
}
