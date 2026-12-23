// The official Windows Codex installation nests two junctions created without elevation.
// Processes protected by Redirection Guard cannot traverse them. Read only their targets
// and run the resolved executable. Both the engine and the main process (terminal) use this lookup.
import { existsSync, lstatSync, readFileSync, readlinkSync, statSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, extname, isAbsolute, join, parse, resolve } from 'node:path';
import { wire, WireError, type WireText } from '../shared/i18n/wire';
import { pushLocateLine, pushLocateResult, rememberEngineChoice, type EngineChoice } from './engine-choice';
import { appDataNpmBin, codexNativeCandidates, enginePathKey, wingetLinksDir } from './engine-path';
import { getEnginePath } from './engine-paths';
import { processes } from './process-native';

/** env denotes an environment override and setting denotes a path saved in the UI. */
export type CodexSource = 'env' | 'setting' | 'standalone' | 'npm' | 'other';

export interface CodexInstall {
  binary: string;
  source: CodexSource;
  /** Extra launch variables. For npm, include the manager and package location as the official helper does. */
  env: Record<string, string>;
  /** Directory to prepend to the child PATH if found via the login shell's PATH. */
  shellFolders?: string[];
}

/** Installation name for the engine description in settings. */
export const CODEX_SOURCE_LABELS: Partial<Record<CodexSource, WireText>> = {
  standalone: wire('wireEngine.source.official.label'), npm: wire('wireEngine.source.npm.label'),
  env: wire('wireEngine.source.explicit.label'), setting: wire('wireEngine.source.explicit.label'),
};

const LINK_HOPS = 32;

/**
 * Walk the path one component at a time, replacing junctions and symlinks by reading only their targets.
 * This avoids traversing links even in protected processes. Return null for missing or unreadable paths.
 */
export function realPathWithoutTraversal(input: string, observedLeaf?: Stats): string | null {
  let pending = resolve(input);
  for (let hop = 0; hop <= LINK_HOPS; hop++) {
    const { root } = parse(pending);
    // POSIX paths normalized to single separators need no join for each prefix.
    const normalized = process.platform !== 'win32' && !pending.includes('\\');
    const parts = pending.slice(root.length).split(/[\\/]+/).filter(Boolean);
    let current = root;
    let next: string | null = null;
    for (let index = 0; index < parts.length; index++) {
      const end = current.length + (index ? 1 : 0) + parts[index].length;
      const candidate = normalized ? pending.slice(0, end) : join(current, parts[index]);
      // Reuse only the POSIX leaf read during this same check. Recheck each component
      // if resolving a parent link changed the spelling or the path crosses a Windows junction.
      let info = normalized && hop === 0 && index === parts.length - 1 && candidate === input ? observedLeaf : undefined;
      if (!info) {
        try { info = lstatSync(candidate, { throwIfNoEntry: false }); } catch { return null; }
      }
      if (!info) return null;
      if (info.isSymbolicLink()) {
        let target: string;
        try { target = readlinkSync(candidate); } catch { return null; }
        target = target.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
        next = join(isAbsolute(target) ? target : resolve(current, target), ...parts.slice(index + 1));
        break;
      }
      current = candidate;
    }
    if (next === null) return current;
    pending = next;
  }
  return null;
}

function isFile(path: string): boolean {
  try { return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false; } catch { return false; }
}

function isLink(path: string): boolean {
  try { return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false; } catch { return false; }
}

/** Resolved path to the actual codex.exe, or null if missing. */
function realExecutable(path: string): string | null {
  if (extname(path).toLowerCase() !== '.exe') return null;
  const real = realPathWithoutTraversal(path);
  return real && isFile(real) ? real : null;
}

/** Visible bin directory on PATH for the official installation. CODEX_INSTALL_DIR can override it. */
export function standaloneBinFolder(env: NodeJS.ProcessEnv = process.env): string | null {
  const custom = env.CODEX_INSTALL_DIR?.trim();
  const absolute = !!custom && isAbsolute(custom);
  const local = absolute ? undefined : env.LOCALAPPDATA?.trim();
  const localAbsolute = !!local && isAbsolute(local);
  const source = processes().codexBinSource(absolute, localAbsolute);
  if (source === 1) return custom!;
  return source === 2 ? join(local!, 'Programs', 'OpenAI', 'Codex', 'bin') : null;
}

/** Official package location under CODEX_HOME, falling back to .codex in the user's home directory. */
function packageRoot(env: NodeJS.ProcessEnv): string {
  const home = env.CODEX_HOME?.trim();
  return join(home && isAbsolute(home) ? home : join(homedir(), '.codex'), 'packages', 'standalone');
}

/** Use codex.exe from the version current points to, falling back to auto-update-version if unreadable. */
function standaloneRelease(env: NodeJS.ProcessEnv): string | null {
  const root = packageRoot(env);
  const current = realPathWithoutTraversal(join(root, 'current'));
  if (current) {
    const real = realExecutable(join(current, 'bin', 'codex.exe'));
    if (real) return real;
  }
  // Avoid a missing-file exception on every lookup when the official installation is absent.
  const version = join(root, 'auto-update-version');
  if (!existsSync(version)) return null;
  let name: string;
  try { name = readFileSync(version, 'utf8').trim(); } catch { return null; }
  if (!/^[\w.-]+$/.test(name)) return null;
  return realExecutable(join(root, 'releases', name, 'bin', 'codex.exe'));
}

function classify(real: string, env: NodeJS.ProcessEnv): CodexSource {
  const root = packageRoot(env);
  const releases = [root, realPathWithoutTraversal(root)].filter((value): value is string => Boolean(value))
    .map(folder => join(folder, 'releases').toLowerCase() + '\\');
  return releases.some(prefix => real.toLowerCase().startsWith(prefix)) ? 'standalone' : 'other';
}

/**
 * For global npm installs with codex.cmd and node_modules\@openai\codex in the directory, follow the official helper's
 * search order (bin/codex.js) for codex.exe in the platform package. Return 'shim' for .cmd alone or null if even .cmd is absent.
 */
function npmCodex(folder: string, lines: string[]): CodexInstall | 'shim' | null {
  const shim = join(folder, 'codex.cmd');
  if (!isFile(shim)) return null;
  const root = realPathWithoutTraversal(join(folder, 'node_modules', '@openai', 'codex'));
  if (!root || !isFile(join(root, 'package.json'))) {
    pushLocateResult(lines, shim, 'shim');
    return 'shim';
  }
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  for (const candidate of codexNativeCandidates({ win32: true }, root, arch)) {
    const real = realExecutable(candidate);
    pushLocateResult(lines, candidate, real ? 'found' : 'missing');
    if (real) return { binary: real, source: 'npm', env: { CODEX_MANAGED_BY_NPM: '1', CODEX_MANAGED_PACKAGE_ROOT: root } };
  }
  pushLocateResult(lines, shim, 'shim');
  return 'shim';
}

/** Failure message with its key and arguments. The UI lists searched locations separately. */
function missingMessage(env: NodeJS.ProcessEnv, visible: string | null, wrapperOnly: boolean): { text: string; i18n: WireText } {
  if (visible && isLink(visible)) {
    return { text: `Codex 공식 설치본의 폴더 연결이 실행 파일을 가리키지 않아(${visible}). 끊겼거나 업데이트 중일 수 있어. 시작 안내의 공식 설치 명령을 다시 실행해 줘.`, i18n: wire('wireSetup.codex.linkBroken', { path: visible }) };
  }
  const local = env.LOCALAPPDATA?.trim();
  if (local && isAbsolute(local) && existsSync(join(local, 'OpenAI', 'Codex', 'bin'))) {
    return { text: 'Codex 앱만 설치돼 있어. Lair는 Codex 명령줄 도구(CLI)를 쓰니 시작 안내의 공식 설치 명령으로 따로 설치해 줘.', i18n: wire('wireSetup.codex.appOnly') };
  }
  if (wrapperOnly) return { text: 'codex 명령 래퍼(.cmd)만 찾았어. npm 설치본이 아니면 실행 파일 위치를 알 수 없어. LAIR_NEXT_CODEX_BIN에 실제 codex.exe 경로를 지정해 줘.', i18n: wire('wireSetup.codex.wrapperOnly') };
  return { text: '실행 가능한 codex.exe를 찾지 못했어. 시작 안내의 공식 설치 명령으로 Codex를 설치해 줘.', i18n: wire('wireSetup.codex.notFound') };
}

/** Build text and parts from official, PATH and supplemental location counts. Omit the last part if absent. */
function searchedOf(official: number, pathCount: number, extra?: number): { text: string; parts: WireText[] } {
  const parts = [wire('wireSetup.locate.searched.head', { official }), wire('wireSetup.locate.searched.path', { count: pathCount })];
  if (extra === undefined) return { text: `찾아본 곳: 공식 설치 위치 ${official}곳, PATH ${pathCount}곳`, parts };
  parts.push(wire('wireSetup.locate.searched.extra', { count: extra }));
  return { text: `찾아본 곳: 공식 설치 위치 ${official}곳, PATH ${pathCount}곳, 보충 ${extra}곳`, parts };
}

function noteCodex(choice: EngineChoice): void {
  rememberEngineChoice('codex', choice);
}

function explainExe(path: string, lines: string[]): string | null {
  // A parent junction may block lstat on the original path. Resolve the real path first.
  const resolved = realPathWithoutTraversal(path);
  if (resolved && isFile(resolved) && extname(resolved).toLowerCase() === '.exe') {
    pushLocateResult(lines, path, 'found');
    return resolved;
  }
  let info;
  try { info = lstatSync(path, { throwIfNoEntry: false }); } catch { /* Inaccessible. */ }
  if (!info) { pushLocateResult(lines, path, 'missing'); return null; }
  if (info.isSymbolicLink()) { pushLocateResult(lines, path, 'broken-link'); return null; }
  if (extname(path).toLowerCase() !== '.exe') { pushLocateResult(lines, path, /\.(cmd|bat|ps1)$/i.test(path) ? 'shim' : 'not-exe'); return null; }
  pushLocateResult(lines, path, 'missing');
  return null;
}

/** Windows Codex lookup failure. Do not retry if explicitUnusable indicates a failed explicit or saved path. */
export interface WindowsCodexMiss {
  error: Error;
  explicitUnusable: boolean;
}

/** Find Windows Codex via the explicit path, official locations, PATH, then supplemental npm and WinGet locations. */
export function findWindowsCodex(env: NodeJS.ProcessEnv = process.env): CodexInstall {
  const found = locateWindowsCodex(env);
  if ('error' in found) throw found.error;
  return found;
}

/** Like findWindowsCodex, but return structured failures instead of throwing for deferred launch lookup. */
export function locateWindowsCodex(env: NodeJS.ProcessEnv = process.env): CodexInstall | WindowsCodexMiss {
  const folders = (env[enginePathKey(env)] ?? '').split(delimiter).filter(Boolean);
  const lines: string[] = [];
  const override = env.LAIR_NEXT_CODEX_BIN?.trim();
  if (override) {
    if (/\.(cmd|bat)$/i.test(override)) pushLocateResult(lines, override, 'shim');
    const candidates = /\.(cmd|bat)$/i.test(override) ? [] : (isAbsolute(override) || /[/\\]/.test(override) ? [resolve(override)] : folders.map(folder => join(folder, override)));
    for (const candidate of candidates) {
      const real = explainExe(candidate, lines);
      if (real) {
        const found = { binary: real, source: 'env' as const, env: {} };
        noteCodex({ binary: real, detail: '', explicitUnusable: false, hideInstall: false, searched: '찾아본 곳: 지정한 경로', searchedI18n: [wire('wireSetup.locate.searched.env')], lines, source: 'env', chosenPath: candidate });
        return found;
      }
    }
    const detail = '지정한 실행 파일 경로를 쓸 수 없어.';
    noteCodex({ detail, detailI18n: wire('wireEngine.locate.envUnusable'), explicitUnusable: true, hideInstall: true, searched: '찾아본 곳: 지정한 경로', searchedI18n: [wire('wireSetup.locate.searched.env')], lines, source: 'env', chosenPath: override });
    return { error: new WireError(wire('wireEngine.locate.envUnusable'), detail), explicitUnusable: true };
  }
  // Check the saved UI path right after the environment override. For .cmd, .bat, .ps1 or extensionless npm shims, find the real codex.exe in the adjacent npm package.
  // Do not fall back to automatic discovery if the path is unusable.
  const stored = getEnginePath('codex');
  if (stored) {
    let real = explainExe(stored, lines);
    let npm: CodexInstall | null = null;
    if (!real && (/\.(cmd|bat|ps1)$/i.test(stored) || !extname(stored))) {
      const candidate = npmCodex(dirname(stored), lines);
      if (candidate !== 'shim') npm = candidate;
      real = npm?.binary ?? null;
    }
    if (real) {
      noteCodex({ binary: real, detail: '', explicitUnusable: false, hideInstall: false, searched: '찾아본 곳: 저장한 경로', searchedI18n: [wire('wireSetup.locate.searched.setting')], lines, source: 'setting', chosenPath: stored,
        ...(npm ? { codexEnv: npm.env } : {}) });
      return { binary: real, source: 'setting', env: npm?.env ?? {} };
    }
    const detail = `저장한 실행 파일 경로를 쓸 수 없어(${stored}). 설정 › 엔진과 계정에서 자동으로 되돌리기를 누르면 자동으로 찾아.`;
    noteCodex({ detail, detailI18n: wire('wireEngine.locate.settingUnusable', { path: stored }), explicitUnusable: true, hideInstall: true, searched: '찾아본 곳: 저장한 경로', searchedI18n: [wire('wireSetup.locate.searched.setting')], lines, source: 'setting', chosenPath: stored });
    return { error: new WireError(wire('wireEngine.locate.settingUnusable', { path: stored }), detail), explicitUnusable: true };
  }
  const visible = standaloneBinFolder(env);
  let official = 0;
  const seen = new Set<string>();
  let skipped: Set<string> | undefined;
  let wrapperOnly = false;
  const consider = (folder: string, isOfficial = false): CodexInstall | undefined => {
    const key = resolve(folder).toLowerCase();
    if (seen.has(key)) {
      // Preserve spelling in diagnostics because even Windows directories can be case-sensitive.
      (skipped ??= new Set<string>()).add(folder);
      return undefined;
    }
    seen.add(key);
    const real = explainExe(join(folder, 'codex.exe'), lines);
    if (real) return { binary: real, source: classify(real, env), env: {} };
    const npm = npmCodex(folder, lines);
    if (npm !== 'shim') return npm ?? undefined;
    if (!isOfficial) wrapperOnly = true;
    return undefined;
  };
  if (visible) {
    official += 1;
    const found = consider(visible, true);
    if (found) {
      noteCodex({ binary: found.binary, detail: '', explicitUnusable: false, hideInstall: false, searched: '찾아본 곳: 공식 설치 위치', searchedI18n: [wire('wireSetup.locate.searched.official')], lines, source: found.source });
      return found;
    }
  }
  const release = standaloneRelease(env);
  official += 1;
  if (release) {
    pushLocateResult(lines, release, 'found');
    noteCodex({ binary: release, detail: '', explicitUnusable: false, hideInstall: false, searched: '찾아본 곳: 공식 설치 위치', searchedI18n: [wire('wireSetup.locate.searched.official')], lines, source: 'standalone' });
    return { binary: release, source: 'standalone', env: {} };
  }
  pushLocateLine(lines, '공식 설치본 패키지 — 없음', wire('wireSetup.locate.line.packageMissing'));
  for (const folder of folders) {
    const found = consider(folder);
    if (found) {
      const { text: searched, parts: searchedI18n } = searchedOf(official, folders.length);
      noteCodex({ binary: found.binary, detail: '', explicitUnusable: false, hideInstall: false, searched, searchedI18n, lines, source: found.source });
      return found;
    }
  }
  const extras: string[] = [];
  const appData = env.APPDATA?.trim();
  const local = env.LOCALAPPDATA?.trim();
  if (appData && isAbsolute(appData)) extras.push(appDataNpmBin({ win32: true }, appData));
  if (local && isAbsolute(local)) extras.push(wingetLinksDir({ win32: true }, local));
  for (const folder of extras) {
    const found = consider(folder);
    if (found) {
      const { text: searched, parts: searchedI18n } = searchedOf(official, folders.length, extras.length);
      noteCodex({ binary: found.binary, detail: '', explicitUnusable: false, hideInstall: false, searched, searchedI18n, lines, source: found.source });
      return found;
    }
  }
  // Check .cmd once per skipped spelling. npmCodex already checked the rest.
  if (!wrapperOnly) {
    const hasWrapper = (folder: string) =>
      (skipped?.delete(folder) && isFile(join(folder, 'codex.cmd'))) || isFile(join(folder, 'codex.bat'));
    wrapperOnly = extras.some(hasWrapper) || folders.some(hasWrapper);
  }
  const { text: searched, parts: searchedI18n } = searchedOf(official, folders.length, extras.length);
  const missing = missingMessage(env, visible, wrapperOnly);
  const detail = `${missing.text} ${searched}`;
  noteCodex({ detail, detailI18n: missing.i18n, explicitUnusable: false, hideInstall: false, searched, searchedI18n, lines });
  return { error: new WireError(missing.i18n, detail), explicitUnusable: false };
}

/**
 * Prepend the actual installed version's bin to the app shell terminal PATH only when the visible bin is a directory link.
 * Exclude npm installs because they need the helper to identify the correct manager.
 */
export function standaloneTerminalBin(env: NodeJS.ProcessEnv = process.env): string | null {
  const visible = standaloneBinFolder(env);
  if (!visible || !isLink(visible)) return null;
  const real = realPathWithoutTraversal(visible);
  return real && isFile(join(real, 'codex.exe')) ? real : null;
}
