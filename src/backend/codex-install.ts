// The official Windows Codex installation nests two junctions created without elevation.
// Processes protected by Redirection Guard cannot traverse them. Read only their targets
// and run the resolved executable. Both the engine and the main process (terminal) use this lookup.
import { homedir } from 'node:os';
import { wire, WireError, type WireText } from '../shared/i18n/wire';
import { pushLocateLine, pushLocateResult, rememberEngineChoice, type EngineChoice } from './engine-choice';
import { enginePathKey } from './engine-path';
import { getEnginePath } from './engine-paths';
import type { FiFound } from './process-native-finds';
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

/** Resolve each component without traversing junctions. */
export function realPathWithoutTraversal(input: string): string | null {
  return processes().codexRealPath(input, process.cwd()) || null;
}

export function standaloneBinFolder(env: NodeJS.ProcessEnv = process.env): string | null {
  return processes().codexBinFolder(env.CODEX_INSTALL_DIR ?? '', env.LOCALAPPDATA ?? '') || null;
}

export function standaloneTerminalBin(env: NodeJS.ProcessEnv = process.env): string | null {
  return processes().codexTerminalBin(env.CODEX_INSTALL_DIR ?? '', env.LOCALAPPDATA ?? '', process.cwd()) || null;
}

function failureText({ code, chosen, visible }: FiFound): { text: string; i18n: WireText } {
  if (code === 1) return { text: '지정한 실행 파일 경로를 쓸 수 없어.', i18n: wire('wireEngine.locate.envUnusable') };
  if (code === 2) {
    return { text: `저장한 실행 파일 경로를 쓸 수 없어(${chosen}). 설정 › 엔진과 계정에서 자동으로 되돌리기를 누르면 자동으로 찾아.`, i18n: wire('wireEngine.locate.settingUnusable', { path: chosen }) };
  }
  if (code === 3) {
    return { text: `Codex 공식 설치본의 폴더 연결이 실행 파일을 가리키지 않아(${visible}). 끊겼거나 업데이트 중일 수 있어. 시작 안내의 공식 설치 명령을 다시 실행해 줘.`, i18n: wire('wireSetup.codex.linkBroken', { path: visible }) };
  }
  if (code === 4) {
    return { text: 'Codex 앱만 설치돼 있어. Lair는 Codex 명령줄 도구(CLI)를 쓰니 시작 안내의 공식 설치 명령으로 따로 설치해 줘.', i18n: wire('wireSetup.codex.appOnly') };
  }
  if (code === 5) return { text: 'codex 명령 래퍼(.cmd)만 찾았어. npm 설치본이 아니면 실행 파일 위치를 알 수 없어. LAIR_NEXT_CODEX_BIN에 실제 codex.exe 경로를 지정해 줘.', i18n: wire('wireSetup.codex.wrapperOnly') };
  return { text: '실행 가능한 codex.exe를 찾지 못했어. 시작 안내의 공식 설치 명령으로 Codex를 설치해 줘.', i18n: wire('wireSetup.codex.notFound') };
}

/** Build text and parts from official, PATH and supplemental location counts. Omit the last part if absent. */
function searchedOf(official: number, pathCount: number, extra?: number): { text: string; parts: WireText[] } {
  const parts = [wire('wireSetup.locate.searched.head', { official }), wire('wireSetup.locate.searched.path', { count: pathCount })];
  if (extra === undefined) return { text: `찾아본 곳: 공식 설치 위치 ${official}곳, PATH ${pathCount}곳`, parts };
  parts.push(wire('wireSetup.locate.searched.extra', { count: extra }));
  return { text: `찾아본 곳: 공식 설치 위치 ${official}곳, PATH ${pathCount}곳, 보충 ${extra}곳`, parts };
}

function searchText(result: FiFound): { text: string; parts: WireText[] } {
  switch (result.stage) {
    case 'env': return { text: '찾아본 곳: 지정한 경로', parts: [wire('wireSetup.locate.searched.env')] };
    case 'setting': return { text: '찾아본 곳: 저장한 경로', parts: [wire('wireSetup.locate.searched.setting')] };
    case 'official': return { text: '찾아본 곳: 공식 설치 위치', parts: [wire('wireSetup.locate.searched.official')] };
    case 'path': return searchedOf(result.official, result.pathCount);
    case 'extra': return searchedOf(result.official, result.pathCount, result.extra);
  }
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
  const result: FiFound = processes().codexFind({
    explicit: env.LAIR_NEXT_CODEX_BIN ?? '',
    stored: getEnginePath('codex') ?? '',
    codexHome: env.CODEX_HOME ?? '',
    install: env.CODEX_INSTALL_DIR ?? '',
    local: env.LOCALAPPDATA ?? '',
    appData: env.APPDATA ?? '',
    path: env[enginePathKey(env)] ?? '',
    home: homedir(),
    arch: process.arch,
    cwd: process.cwd(),
  });
  const lines: string[] = [];
  for (const { path, verdict } of result.lines) {
    if (verdict === 'package') pushLocateLine(lines, '공식 설치본 패키지 — 없음', wire('wireSetup.locate.line.packageMissing'));
    else pushLocateResult(lines, path, verdict);
  }
  const { binary, source, chosen, npm, code } = result;
  const { text: searched, parts: searchedI18n } = searchText(result);
  const explicitUnusable = code === 1 || code === 2;
  const choice: EngineChoice = {
    detail: '', explicitUnusable, hideInstall: explicitUnusable, searched, searchedI18n, lines,
    ...(source && { source }), ...(chosen && { chosenPath: chosen }),
  };
  if (code === 0 && source) {
    const launch: Record<string, string> = npm ? { CODEX_MANAGED_BY_NPM: '1', CODEX_MANAGED_PACKAGE_ROOT: npm } : {};
    if (source === 'setting' && npm) choice.codexEnv = launch;
    rememberEngineChoice('codex', { ...choice, binary });
    return { binary, source, env: launch };
  }
  const { text, i18n } = failureText(result);
  const detail = explicitUnusable ? text : `${text} ${searched}`;
  rememberEngineChoice('codex', { ...choice, detail, detailI18n: i18n });
  return { error: new WireError(i18n, detail), explicitUnusable };
}
