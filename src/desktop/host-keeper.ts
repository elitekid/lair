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
import { homedir } from 'node:os';
import { processes } from '../backend/process-native';
import { lifeError, type LifeFault } from '../backend/process-native-life';
import type { HostEnvironment } from '../remote/shared';
import { t } from '../shared/i18n/desktop-remote';
import { appExecutable } from './app-executable';
import { registrationChars } from './update/helper-policy';

/** Mark launchd launches so launchd can handle restarts via exit code 75. */
export const LAUNCH_AGENT_ENV = 'LAIR_LAUNCH_AGENT';
export const LAUNCH_AGENT_RESTART_CODE = 75;

/** Read output regardless of exit code. Commands like fdesetup isactive also encode state in the exit code (1 when off). */
function run(file: string, args: string[]): Promise<string> {
  return new Promise(resolve => execFile(file, args, { timeout: 5000, maxBuffer: 256 * 1024, windowsHide: true }, (_error, stdout) => resolve(String(stdout ?? ''))));
}


function keeperError(fault: LifeFault): Error {
  if (fault.call === 'rm' && fault.os === 21) {
    return Object.assign(new Error(`Path is a directory: rm returned EISDIR (is a directory) ${fault.path}`),
      { name: 'SystemError', code: 'ERR_FS_EISDIR', errno: 21, syscall: 'rm', path: fault.path });
  }
  return lifeError(fault);
}

/** SMAppService status of a LaunchAgent plist. 2 (requiresApproval) is off in System Settings, which leaves the plist and launchctl as they were. */
const LEGACY_STATUS = "ObjC.import('ServiceManagement'); function run(argv) { return String($.SMAppService.statusForLegacyURL($.NSURL.fileURLWithPath(argv[0]))); }";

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
    const repair = process.platform === 'linux' && app.isPackaged;
    const paths = processes().keeperPaths(homedir(), process.env.XDG_CONFIG_HOME ?? '', options.defaultDataDirectory,
      options.dataDirectory, repair, repair ? appExecutable() : '', registrationChars, process.pid);
    this.label = paths.label;
    this.plistPath = paths.plist;
    this.autostartPath = paths.desktop;
    if (paths.repaired) this.options.log('사람 없는 호스트 · 옛 실행 파일을 가리키던 자동 시작 파일을 지금 실행 파일로 고침');
    if (paths.fault.call === 'rm') throw keeperError(paths.fault);
    if (paths.fault.call) this.options.log(`사람 없는 호스트 · 옛 자동 시작 파일을 고치지 못함: ${String(keeperError(paths.fault))}`);
    void this.refresh();
    if (process.platform === 'darwin') { app.on('browser-window-focus', this.onFocus); void this.readLoginSwitch(); }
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
    if (process.platform === 'darwin') return processes().keeperEnabled(true, this.plistPath) && !this.switchedOff;
    if (process.platform === 'win32') {
      try {
        const settings = app.getLoginItemSettings({ path: process.execPath, args: this.launchArguments() });
        return settings.openAtLogin && settings.executableWillLaunchAtLogin;
      } catch { return false; }
    }
    if (process.platform === 'linux') return processes().keeperEnabled(false, this.autostartPath);
    return false;
  }

  /** Read the macOS System Settings switch again. Without the API (before macOS 13) or on a failed read the plist alone decides. */
  async readLoginSwitch(): Promise<void> {
    if (process.platform !== 'darwin' || !processes().keeperEnabled(true, this.plistPath)) return;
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
    return processes().keeperArguments(process.argv, app.isPackaged, this.options.defaultDataDirectory, this.options.dataDirectory);
  }

  /** On macOS only write or remove the plist for the next login. Loading it now would start a second instance. */
  async setOpenAtLogin(enabled: boolean): Promise<void> {
    if (process.platform === 'win32') {
      app.setLoginItemSettings({ openAtLogin: enabled, path: process.execPath, args: this.launchArguments() });
      return;
    }
    const mac = process.platform === 'darwin';
    if (!mac && process.platform !== 'linux') throw new Error(t('desktopRemote.keeper.noAutostart'));
    const { units, fault } = processes().keeperSet(mac, enabled, mac ? this.plistPath : this.autostartPath,
      this.label, mac || !enabled ? process.execPath : appExecutable(), app.isPackaged,
      enabled && !app.isPackaged ? app.getAppPath() : '', enabled ? this.launchArguments() : [],
      registrationChars, LAUNCH_AGENT_ENV, process.pid);
    if (fault.call) throw keeperError(fault);
    this.options.log(enabled ? `사람 없는 호스트 · 로그인할 때 켜기(${mac ? this.label : 'XDG 자동 시작'}): ${units}바이트`
      : `사람 없는 호스트 · 로그인할 때 켜기 끔(${mac ? this.label : 'XDG 자동 시작'})`);
    if (!mac || !enabled) return;
    await this.readLoginSwitch();
    if (this.switchedOff) throw new Error(t('desktopRemote.keeper.switchedOff'));
  }

  stop(): void {
    app.removeListener('browser-window-focus', this.onFocus);
    if (this.blocker) { powerSaveBlocker.stop(this.blocker.id); this.blocker = null; }
  }
}
