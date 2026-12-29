// Input conversion for git_settings.pruv. Resolve executables with the same Node discovery
// paths as the rest of the backend. Only Pruv launches children or reads settings files.
import { accessSync, constants, statSync } from 'node:fs';
import { lstat, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { checkpoints } from './checkpoint-native.js';
import { enginePathKey, withEngineFolders } from './engine-path.js';
import { findGit, gitEnvironment } from './git-changes.js';
import { findGh, ghEnvironment } from './github.js';
import { toolCall, withStop, type Stop, type ToolCall } from './github-native.js';

interface Count { host: string; projects: number }
export interface SettingsCache { authKind: string; authText: string; version: string; remotes: Count[] }
export interface SettingsReply extends SettingsCache {
  error: string; text: string; invalidate: string; missing: boolean;
  io: { os: number; errorName: string; syscall: string; path: string; dest: string };
}
interface Read extends SettingsCache { folder: string; folders: string[]; dataDir: string; locale: string; part: string; cached: boolean }
interface Edit { local: boolean; clear: boolean; hasName: boolean; hasEmail: boolean; name: string; email: string }
interface SettingsNative {
  gsRemoteHost(raw: string): string;
  gsAuthor(flag: Stop, git: ToolCall, folder: string): Promise<SettingsReply>;
  gsSetAuthor(flag: Stop, git: ToolCall, folder: string, edit: Edit): Promise<SettingsReply>;
  gsRead(flag: Stop, git: ToolCall, gh: ToolCall, ssh: ToolCall, read: Read): Promise<SettingsReply>;
  gsCheck(flag: Stop, git: ToolCall, folders: string[], host: string): Promise<SettingsReply>;
  gsAccount(flag: Stop, gh: ToolCall, op: string, host: string, user: string): Promise<SettingsReply>;
  gsLink(flag: Stop, git: ToolCall, gh: ToolCall, host: string, undo: boolean, dir: string): Promise<SettingsReply>;
  gsSshKey(flag: Stop, ssh: ToolCall): Promise<SettingsReply>;
  gsInstall(flag: Stop, tool: string, platform: string, installer: ToolCall): Promise<SettingsReply>;
}

export const settingsNative = (): SettingsNative => checkpoints() as unknown as SettingsNative;

export function settingsCall(run: (api: SettingsNative, flag: Stop) => Promise<SettingsReply>): Promise<SettingsReply> {
  return withStop(undefined, flag => run(settingsNative(), flag));
}

export async function gitTool(): Promise<ToolCall> {
  const path = await findGit().catch(() => null);
  return toolCall(path ?? '', homedir(), gitEnvironment(true));
}

export async function ghTool(): Promise<ToolCall> {
  return toolCall(await findGh() ?? '', homedir(), ghEnvironment());
}

export const absentTool = (): ToolCall => toolCall('', homedir(), {});

const windows = process.platform === 'win32';
function candidates(name: string, extra: string[]): string[] {
  const env = withEngineFolders(process.env);
  const folders = (env[enginePathKey(env)] ?? '').split(delimiter).filter(Boolean);
  return [...folders, ...extra].map(folder => join(folder, windows ? name + '.exe' : name));
}

async function program(name: string, extra: string[]): Promise<string> {
  for (const file of candidates(name, extra)) {
    try { if ((await stat(file)).isFile()) return file; }
    catch {
      // Windows app execution aliases can fail stat while still being present.
      if (windows && await lstat(file).catch(() => null)) return file;
    }
  }
  return '';
}

export async function sshTool(listPublic: boolean): Promise<ToolCall> {
  const extra = windows ? [join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'OpenSSH')] : ['/usr/bin', '/opt/homebrew/bin', '/usr/local/bin'];
  const env = withEngineFolders(process.env);
  if (listPublic) return toolCall(await program('ssh-add', extra), homedir(), env);
  for (const file of candidates('ssh-add', extra)) {
    try {
      if (!statSync(file).isFile()) continue;
      if (!windows) accessSync(file, constants.X_OK);
      return toolCall(file, homedir(), env);
    } catch { /* Try the next candidate. */ }
  }
  return absentTool();
}

export async function installerTool(tool: 'git' | 'gh'): Promise<ToolCall> {
  if (process.platform === 'darwin') {
    if (tool === 'git') return toolCall('/usr/bin/xcode-select', '', process.env);
    return toolCall(await program('brew', ['/opt/homebrew/bin', '/usr/local/bin']), '', {});
  }
  if (windows) {
    const apps = process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps')] : [];
    return toolCall(await program('winget', apps), '', {});
  }
  return absentTool();
}
