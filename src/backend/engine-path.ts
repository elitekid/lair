// Engine environment paths. Apps launched from Finder get a minimal PATH such as /usr/bin without the shell PATH,
// so npm-installed engines may miss node in their own directory. Append common engine search directories unless already present.
// Path builders accept Windows rules explicitly. Even on macOS they use
// path.win32 for Windows paths to avoid relying on host separators.
import { homedir } from 'node:os';
import { delimiter, join, posix, win32 } from 'node:path';
import { processes } from './process-native';
import { shellGuardFolder } from './shell-delegation-guard';

export function systemBinFolders(): string[] {
  return process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : process.platform === 'linux' ? ['/usr/local/bin'] : [];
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

// Share only native ranges from the last raw PATH. Each cursor tracks its own position.
let lastPathEntries: { path: string; entries: Float64Array } | undefined;

/** Slice only nonempty entries actually visited during discovery. */
export class PathCursor {
  private readonly path: string;
  private readonly entries: Float64Array;
  private index = 1;

  // If the official location matched, read only the diagnostic count for the same PATH.
  static count(path: string): number {
    return lastPathEntries?.path === path ? (lastPathEntries.entries.length - 1) / lastPathEntries.entries[0] : new PathCursor(path).total();
  }

  constructor(path: string) {
    if (lastPathEntries?.path !== path) {
      lastPathEntries = { path, entries: processes().pathEntries(path, delimiter) };
    }
    this.path = path;
    this.entries = lastPathEntries.entries;
  }

  next(): string | undefined {
    const i = this.index;
    if (i >= this.entries.length) return undefined;
    this.index += this.entries[0];
    if (this.entries[0] === 1) {
      const span = this.entries[i];
      return this.path.slice(Math.floor(span / 67108864), span % 67108864);
    }
    return this.path.slice(this.entries[i], this.entries[i + 1]);
  }

  total(): number {
    this.index = this.entries.length;
    return (this.index - 1) / this.entries[0];
  }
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

/** Caller-selected path rules. win32 uses backslashes and drive letters. */
export interface PathStyle { win32: boolean }

export function pathOf(style: PathStyle): typeof posix {
  return style.win32 ? win32 : posix;
}

/** Current process path rules, used only for actual filesystem checks. */
export function hostPathStyle(): PathStyle {
  return { win32: process.platform === 'win32' };
}

/** Candidate @scope/name root from npm's global bin. Windows places node_modules in bin, Unix under lib alongside bin. */
export function npmPackageRoots(style: PathStyle, binFolder: string, scope: string, name: string): string[] {
  return Array.from(npmPackageSearch(style, scope, name)(binFolder));
}

/** Preassemble only fixed package names. Check directories and files in search order on every call. */
export function npmPackageSearch(style: PathStyle, scope: string, name: string) {
  const path = pathOf(style);
  const scoped = path.join('node_modules', scope, name);
  const library = path.join('lib', scoped);
  return function* (binFolder: string, resolvedFolder?: string): Generator<string> {
    // Reuse the original spelling through the parent only for already normalized absolute POSIX paths.
    const normalized = !style.win32 && resolvedFolder === binFolder;
    yield normalized ? (binFolder === '/' ? '/' : binFolder + '/') + scoped : path.join(binFolder, scoped);
    const parent = normalized ? binFolder.slice(0, binFolder.lastIndexOf('/') + 1) : path.dirname(binFolder);
    yield normalized ? parent + library : path.join(parent, library);
    yield normalized ? parent + scoped : path.join(parent, scoped);
  };
}

/** Native file copied during @anthropic-ai/claude-code installation (macOS Homebrew layout: bin/claude.exe). */
export function claudeNativeFile(style: PathStyle, packageRoot: string): string {
  return pathOf(style).join(packageRoot, 'bin', 'claude.exe');
}

/** Windows global npm bin (%APPDATA%\npm). */
export function appDataNpmBin(style: PathStyle, appData: string): string {
  return pathOf(style).join(appData, 'npm');
}

/** WinGet links directory (%LOCALAPPDATA%\Microsoft\WinGet\Links). */
export function wingetLinksDir(style: PathStyle, localAppData: string): string {
  return pathOf(style).join(localAppData, 'Microsoft', 'WinGet', 'Links');
}

/**
 * Candidate executables inside the @openai/codex npm package.
 * Preserve Windows discovery order (codex-install.ts). macOS and Linux use the same layout with different package and target triple names.
 */
export function codexNativeCandidates(style: PathStyle, packageRoot: string, arch: 'arm64' | 'x64', platform: NodeJS.Platform = 'darwin'): string[] {
  return Array.from(codexNativePaths(style, packageRoot, arch, platform));
}

export function* codexNativePaths(style: PathStyle, packageRoot: string, arch: 'arm64' | 'x64', platform: NodeJS.Platform): Generator<string> {
  const path = pathOf(style);
  const arm = arch === 'arm64';
  const linux = !style.win32 && platform === 'linux';
  const platformPackage = style.win32
    ? (arm ? 'codex-win32-arm64' : 'codex-win32-x64')
    : linux ? (arm ? 'codex-linux-arm64' : 'codex-linux-x64') : (arm ? 'codex-darwin-arm64' : 'codex-darwin-x64');
  // On Linux try the musl triple before gnu. The caller checks file existence.
  const triples = style.win32
    ? [arm ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc']
    : linux ? (arm ? ['aarch64-unknown-linux-musl', 'aarch64-unknown-linux-gnu'] : ['x86_64-unknown-linux-musl', 'x86_64-unknown-linux-gnu'])
      : [arm ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin'];
  const file = style.win32 ? 'codex.exe' : 'codex';
  const sibling = path.dirname(packageRoot);
  for (const triple of triples) {
    const tail = path.join('vendor', triple, 'bin', file);
    yield path.join(packageRoot, 'node_modules', '@openai', platformPackage, tail);
    yield path.join(sibling, platformPackage, tail);
    yield path.join(packageRoot, tail);
  }
}

/** Sample built solely with Windows path rules, without filesystem access. */
export function windowsPathAssemblySample(home: string, appData: string, localAppData: string): Record<string, string> {
  const style: PathStyle = { win32: true };
  const path = pathOf(style);
  const npmBin = appDataNpmBin(style, appData);
  const claudePackage = npmPackageRoots(style, npmBin, '@anthropic-ai', 'claude-code')[0];
  const codexPackage = path.join(npmBin, 'node_modules', '@openai', 'codex');
  return {
    claudeOfficial: path.join(home, '.local', 'bin', 'claude.exe'),
    claudeNative: claudeNativeFile(style, claudePackage),
    npmBin,
    winget: wingetLinksDir(style, localAppData),
    codexNative: codexNativeCandidates(style, codexPackage, 'x64')[0],
    grokOfficial: path.join(home, '.grok', 'bin', 'grok.exe'),
  };
}
