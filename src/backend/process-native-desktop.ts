// Window, device settings, secret file and shell discovery calls of the desktop main process
// (desktop_windows/preferences/speech/secrets/shell/editors/autostart/x11.pruv).
import type { CommandId } from '../shared/commands';
import type { ExternalEditor } from '../shared/contracts';
import type { TerminalShell } from '../shared/terminal-protocol';
import type { LifeFault } from './process-native-life';

interface Rect { x: number; y: number; width: number; height: number }
interface GuestFileResult { json: string; unreadable: boolean; fault: LifeFault }
interface SealedChange { key: string; sealed: string; clear: boolean; failed: boolean }

export interface DesktopNative {
  windowRead(path: string, maximum: number, recent: number): { unreadable: boolean; json: string };
  windowWrite(path: string, pid: number, windows: string, previous: string): LifeFault;
  windowFitBounds(bounds: Rect, areas: readonly Rect[]): Rect;
  windowPlacements(bounds: Rect[], areas: Rect[], registered: number[]): { index: number; bounds: Rect }[];
  deviceRead(path: string, kind: string, languages: readonly string[], steps: readonly number[], mac: boolean, forced: boolean):
    { json: string; problem: string; fault: LifeFault };
  deviceWrite(path: string, kind: string, json: string, pid: number): LifeFault;
  deviceTheme(path: string, reason: string, preference: string, style: string, strength: string,
    styles: readonly string[], strengths: readonly string[], blocked: boolean, now: number): { json: string; unreadable: boolean; problem: string };
  guestPrefsRead(path: string, runners: readonly string[]): Pick<GuestFileResult, 'json' | 'unreadable'>;
  guestPrefsWrite(path: string, cached: string, host: string, prefs: string): GuestFileResult;
  guestRestoreWait(directory: string, host: string, action: string, payload: string): GuestFileResult;
  keybindingsRead(path: string, commands: string[], leaders: readonly string[], maximum: number): {
    json: string; unreadable: boolean; migrated: boolean; keys: { command: CommandId; key: string }[]; leaders: string[];
  };
  keybindingsMigrate(path: string, pid: number, data: string): boolean;
  keybindingsSave(path: string, pid: number, data: string): Promise<boolean>;
  liveVoiceFile(path: string, providers: string[], patch: string, pid: number): { json: string; unreadable: boolean; fault: LifeFault };
  speechFile(path: string, action: string, target: string, change: string, removed: string[], maximum: number, limit: number, blocked: boolean):
    { json: string; unreadable: boolean; problem: string; fault: LifeFault };
  sealedRead(path: string): { json: string; damaged: boolean; fault: LifeFault };
  sealedUpdate(path: string, pid: number, snapshot: string, changes: SealedChange[], prune: boolean, keep: string[]):
    { stored: number; cleared: number; failed: string[]; fault: LifeFault };
  desktopShells(platform: string, login: string, shell: string, system: string, programs: string, comspec: string, prompt: string):
    { shells: (TerminalShell & { file: string; args: string[]; name: string })[]; defaultId: string };
  desktopCommand(win: boolean, shell: string, text: string, path: string, ext: string): { word: string; skip: number };
  desktopTerminalEnv(win: boolean, names: string[], path: string, common: string[], install: string,
    local: string, cwd: string, all: string, ctype: string, lang: string, locale: string):
    { keys: string[]; term: string; color: string; program: string; lang: string; pathKey: string; path: string };
  desktopEditors(query: {
    platform: string; home: string; local: string; hasPrograms: boolean; programs: string; path: string;
    selected: string; target: string; line: string;
  }): { editors: ExternalEditor[]; file: string; args: string[] };
  keeperPaths(home: string, xdg: string, standard: boolean, directory: string, repair: boolean, exe: string, table: string, pid: number):
    { label: string; plist: string; desktop: string; repaired: boolean; fault: LifeFault };
  keeperArguments(argv: string[], packaged: boolean, standard: boolean, directory: string): string[];
  keeperEnabled(mac: boolean, path: string): boolean;
  keeperSet(mac: boolean, enabled: boolean, path: string, label: string, exe: string, packaged: boolean, app: string,
    args: string[], table: string, marker: string, pid: number): { units: number; fault: LifeFault };
  x11Setup(text: string, authority: string, home: string, host: string): Promise<{ display: string; hello: Buffer }>;
}

export const DESKTOP_NATIVE = [
  'windowRead', 'windowWrite', 'windowFitBounds', 'windowPlacements', 'deviceRead', 'deviceWrite', 'deviceTheme',
  'guestPrefsRead', 'guestPrefsWrite', 'guestRestoreWait', 'keybindingsRead', 'keybindingsMigrate', 'keybindingsSave',
  'liveVoiceFile', 'speechFile', 'sealedRead', 'sealedUpdate', 'desktopShells', 'desktopCommand', 'desktopTerminalEnv',
  'desktopEditors', 'keeperPaths', 'keeperArguments', 'keeperEnabled', 'keeperSet', 'x11Setup',
] as const satisfies readonly (keyof DesktopNative)[];
