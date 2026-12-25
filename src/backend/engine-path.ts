// Engine environment paths. Apps launched from Finder get a minimal PATH such as /usr/bin without the shell PATH,
// so npm-installed engines may miss node in their own directory. Append common engine search directories unless already present.
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { processes } from './process-native';
import { shellGuardFolder } from './shell-delegation-guard';

export const HOMEBREW_BIN = '/opt/homebrew/bin';
export const LOCAL_BIN = '/usr/local/bin';

export function systemBinFolders(): string[] {
  return process.platform === 'darwin' ? [HOMEBREW_BIN, LOCAL_BIN] : process.platform === 'linux' ? [LOCAL_BIN] : [];
}

// Reuse only path strings. Refresh immediately when home changes and always check installation during discovery.
let common: { home: string; folders: readonly string[] } | undefined;

function installationFolders() {
  const home = homedir();
  if (common?.home !== home) {
    const folders = [join(home, '.local', 'bin'), ...systemBinFolders()];
    common = { home, folders };
  }
  return common.folders;
}

/** Common installation directories used for engine discovery. */
export function commonBinFolders(): string[] {
  return installationFolders().slice();
}

/** Terminal pane PATH. Login commands use bare engine names and can fail if the shell omits directories like ~/.local/bin where the app found the engine.
 * Append only to preserve user PATH precedence. */
export function terminalSearchPath(current: string | undefined): string {
  const folders = (current ?? '').split(delimiter).filter(Boolean);
  return [...folders, ...installationFolders().filter(folder => !folders.includes(folder))].join(delimiter);
}

const EMPTY_FOLDERS: readonly string[] = [];
const PATH_KEY = /^path$/i;

export function isEnginePathKey(name: string): boolean {
  return name === 'PATH' || (name.length === 4 && PATH_KEY.test(name));
}

/** Preserve the first key's casing when the environment contains multiple variants. */
export function enginePathKey(env: NodeJS.ProcessEnv): string {
  for (const name in env) if (isEnginePathKey(name) && Object.hasOwn(env, name)) return name;
  return 'PATH';
}

export function sameStringOrder(current: readonly string[], previous: readonly string[]): boolean {
  if (current.length !== previous.length) return false;
  for (let i = 0; i < current.length; i++) {
    if (current[i] !== previous[i]) return false;
  }
  return true;
}

function folderSnapshot(folders: readonly string[]): readonly string[] {
  return folders.length ? folders.slice() : EMPTY_FOLDERS;
}

// The install directory array changes only with home. Copy both lists that callers can mutate.
let lastMerge: {
  raw: string;
  guard: string | undefined;
  installed: readonly string[];
  extra: readonly string[];
  prepend: readonly string[];
  value: string | undefined;
} | undefined;

// Keep extra paths separate so another engine cannot evict the default PATH cache.
let defaultMerge: typeof lastMerge;

/** Deduplicate only candidates to append. Preserve duplicates and order in the prefix and original PATH. */
export function engineFolderPath(raw: string, extra: readonly string[] = EMPTY_FOLDERS, prepend: readonly string[] = EMPTY_FOLDERS): string | undefined {
  const installed = installationFolders();
  const guard = shellGuardFolder();
  if (!extra.length && !prepend.length) {
    const cached = defaultMerge;
    if (cached && cached.raw === raw && cached.guard === guard && cached.installed === installed) return cached.value;
    return mergeFolders(raw, guard, installed, EMPTY_FOLDERS, EMPTY_FOLDERS);
  }
  const last = lastMerge;
  if (last && last.raw === raw && last.guard === guard && last.installed === installed
    && (extra === last.extra || sameStringOrder(extra, last.extra))
    && (prepend === last.prepend || sameStringOrder(prepend, last.prepend))) {
    return last.value;
  }
  return mergeFolders(raw, guard, installed, extra, prepend);
}

function mergeFolders(
  raw: string, guard: string | undefined, installed: readonly string[], extra: readonly string[], prepend: readonly string[],
): string | undefined {
  const tail = folderSnapshot(extra);
  const front = folderSnapshot(prepend);
  const append = tail === EMPTY_FOLDERS ? installed : tail.concat(installed);
  const value = processes().mergeEnginePath(raw, delimiter, guard ?? '', front, append) ?? undefined;
  const merged = { raw, guard, installed, extra: tail, prepend: front, value };
  if (!tail.length && !front.length) defaultMerge = merged;
  else lastMerge = merged;
  return value;
}

/**
 * Copy env with an adjusted PATH. Put prepend (login shell PATH) first and extra and common installation directories last.
 * Leave the app process PATH unchanged.
 * When ready, the shell delegation guidance script directory goes before everything else (shell-delegation-guard.ts).
 * Engine children, command mode (claudeEnvironment), git and file tools share this, but only deleg-do, grok-do and agy-do are shadowed.
 * User terminal panes do not use this function or receive the scripts. PATH cannot block absolute path invocations.
 */
export function withEngineFolders(env: NodeJS.ProcessEnv, extra: readonly string[] = EMPTY_FOLDERS, prepend: readonly string[] = EMPTY_FOLDERS): NodeJS.ProcessEnv {
  const key = enginePathKey(env);
  const value = engineFolderPath(env[key] ?? '', extra, prepend);
  if (value === undefined) return env;
  return key === 'PATH' ? { ...env, PATH: value } : { ...env, [key]: value };
}
