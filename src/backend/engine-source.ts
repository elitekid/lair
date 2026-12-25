// Identify installations from paths and environment variables only. Never run engine commands or updates here.
// The app updates only confirmed official, npm, Homebrew or Claude WinGet installations. Treat ambiguous cases as unknown and offer guidance only.
import { processes } from './process-native';
import { sourceReply, type SourceReply } from './process-native-sources';
import { homedir } from 'node:os';
import type { EngineId, EngineSourceKind, EngineSourceView } from '../shared/contracts';
import { engineChoice } from './engine-choice';
import { findCodex } from './codex-engine';
import { readLoginShell } from './engine-locate';
import { wire, type WireText } from '../shared/i18n/wire';
import { ENGINE_COMMANDS } from '../shared/engine-command-data';

/** One app command passed as file and args without a shell. */
export interface EngineExec { file: string; args: string[] }

/** Inputs for the execution plan at detection time. Detect again before execution. */
export type EngineUpdateMaterial =
  | { type: 'self-update'; binary: string }
  | { type: 'installer'; engine: 'codex' | 'grok' | 'kiro'; env: Record<string, string> }
  /** env prepends the node directory to PATH so install scripts can invoke node even when the app PATH lacks it. */
  | { type: 'npm'; prefix: string; packageName: string; exec: EngineExec; env: Record<string, string> }
  | { type: 'brew'; brew: string; cask: string; exec: EngineExec; env?: Record<string, string> }
  | { type: 'winget'; exec: EngineExec; env?: Record<string, string> };

/** Inputs for engine-latest to choose the query endpoint. */
export interface EngineLatestTarget {
  kind: EngineSourceKind;
  /** npm package name. */
  packageName?: string;
  /** Homebrew cask name. */
  cask?: string;
}

export interface EngineSourceResult {
  view: EngineSourceView;
  /** Present only when the app can update this installation (view.update.by === 'app'). */
  material?: EngineUpdateMaterial;
  latest: EngineLatestTarget;
  /** Installation identity (engineSourceIdentity). resolveEngineSource uses the same supplemental directories as detection. */
  identity?: string;
}

export interface EngineSourceInput {
  engine: EngineId;
  /** Real executable path with symlinks already resolved. */
  real: string;
  /** Whether LAIR_NEXT_*_BIN supplied the path. */
  explicit: boolean;
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  /** [stable] or [alpha] from Grok version output. Absent if unknown. */
  channel?: 'stable' | 'alpha';
  exists?: (path: string) => boolean;
  /** Extra directories searched after PATH (including login shell PATH). Used to trace Grok's home directory executable to its npm package. */
  extraFolders?: string[];
  /** Test hooks for resolving paths and reading text files. */
  realpath?: (path: string) => string;
  readText?: (path: string) => string | undefined;
  /** Test hooks for regular file size (undefined for missing or nonregular files) and directory listings. */
  statSize?: (path: string) => number | undefined;
  listDir?: (path: string) => string[] | undefined;
}

const ENGINE_NAMES: Record<EngineId, string> = { claude: 'Claude Code', codex: 'Codex', grok: 'Grok', opencode: 'OpenCode', kiro: 'Kiro', agy: 'Antigravity', qwen: 'Qwen Code', gemini: 'Gemini CLI', copilot: 'GitHub Copilot', cursor: 'Cursor' };

const hooks = ['exists', 'readText', 'statSize', 'listDir', 'realpath'] as const;

function readSource(input: EngineSourceInput, kind: EngineSourceKind | 'copy' | '' = ''): SourceReply {
  const { engine, real, home, platform, env, explicit } = input;
  const win = platform === 'win32';
  const pathKey = win ? Object.keys(env).find(name => name.toUpperCase() === 'PATH') ?? 'Path' : 'PATH';
  const commands = ENGINE_COMMANDS[engine];
  const ask = [engine, real, home, win ? '1' : '', explicit ? '1' : '', input.channel, kind,
    win ? commands.install.windows : commands.install.unix, commands.update,
    env.LOCALAPPDATA, env.CODEX_HOME, env.CODEX_INSTALL_DIR, env.GROK_HOME, env.GROK_BIN_DIR,
    env.PATH ?? (win ? env.Path : undefined), pathKey, env[pathKey], hooks.filter(key => input[key]).join(',')].join('\0');
  const requests: string[] = [], answers: string[] = [];
  let listing: string[] = [];
  for (;;) {
    const reply = sourceReply(processes().engineSource(ask, input.extraFolders ?? [], requests, answers, listing));
    const { request, path } = reply;
    if (!request) return reply;
    const key = request + path;
    if (!input[request] || requests.includes(key)) throw new Error('Invalid source callback');
    requests.push(key);
    if (request === 'listDir') {
      listing = input.listDir!(path) ?? [];
      answers.push('listed');
    } else if (request === 'realpath') {
      try { answers.push(input.realpath!(path)); } catch { answers.push(''); }
    } else {
      answers.push(String(input[request]!(path) ?? ''));
    }
  }
}

export const OFFICIAL_DOWNLOAD_FILE = {
  test(name: string): boolean { return processes().grokDownload(name); },
};

export function parseGrokCli(text: string): { installer?: string; channel?: string; ambiguous?: boolean } {
  const cli = processes().grokConfig(text);
  return { ...(cli.hasInstaller ? { installer: cli.installer } : {}), ...(cli.hasChannel ? { channel: cli.channel } : {}),
    ...(cli.ambiguous ? { ambiguous: true } : {}) };
}

export function grokOfficialCopy(real: string, home: string, env: NodeJS.ProcessEnv, win: boolean,
  deps: { readText?: (path: string) => string | undefined; statSize?: (path: string) => number | undefined; listDir?: (path: string) => string[] | undefined } = {}): boolean {
  return readSource({ engine: 'grok', real, home, env, platform: win ? 'win32' : 'linux', explicit: false, ...deps }, 'copy').kind === 'official';
}

export function realHome(): string {
  return processes().realFolder(homedir());
}

export function engineSourceIdentity(engine: EngineId, source: { kind: EngineSourceKind; path: string },
  options: { platform?: NodeJS.Platform; home?: string; env?: NodeJS.ProcessEnv; extraFolders?: string[]; realpath?: (path: string) => string } = {}): string {
  return readSource({ engine, real: source.path, explicit: false, platform: options.platform ?? process.platform,
    home: options.home ?? realHome(), env: options.env ?? process.env, extraFolders: options.extraFolders,
    realpath: options.realpath }, source.kind).identity;
}

function labelFor(reply: SourceReply): [string, WireText] {
  switch (reply.kind) {
    case 'explicit': return ['직접 지정한 경로', wire('wireEngine.source.explicit.label')];
    case 'official': return ['공식 설치본', wire('wireEngine.source.official.label')];
    case 'desktop-app': return ['데스크톱 앱에 든 것', wire('wireEngine.source.desktopApp.label')];
    case 'brew': return ['Homebrew 설치본', wire('wireEngine.source.brew.label')];
    case 'winget': return ['WinGet 설치본', wire('wireEngine.source.winget.label')];
    case 'npm': return reply.homeLabel ? ['npm 설치본(Grok 이 홈 폴더에 둔 실행 파일)', wire('wireEngine.source.npm.homeLabel')]
      : ['npm 설치본', wire('wireEngine.source.npm.label')];
    case 'unknown': return ['알 수 없는 설치본', wire('wireEngine.source.unknown.label')];
  }
}

function guidance(code: string, name: string, real: string): [string, WireText] {
  switch (code) {
    case 'explicit': return ['지정한 경로라 여기서 올리지 않아. 그 경로를 깐 방법으로 올려 줘.', wire('wireEngine.source.explicit.guide')];
    case 'desktop': return [`${name} 데스크톱 앱에 들어 있는 명령이야. 데스크톱 앱이 함께 올려. Lair 가 쓸 명령줄은 공식 설치로 따로 깔 수 있어.`, wire('wireEngine.source.desktopApp.guide', { name })];
    case 'channelUnknown': return ['설치된 버전은 확인했지만 업데이트 채널(stable·alpha)을 확인하지 못해 여기서는 올리지 않아. 직접 올리려면 아래 명령을 써 줘.', wire('wireEngine.source.official.channelUnknown')];
    case 'brewMissing': return ['Homebrew 를 찾지 못해 여기서 올리지 않아. 아래 명령을 직접 실행해 줘.', wire('wireEngine.source.brew.notFound')];
    case 'unknownPackage': return [`${name} 의 WinGet 패키지 이름을 확인하지 못해 여기서 올리지 않아. 설치한 방법으로 올려 줘.`, wire('wireEngine.source.winget.unknownPackage', { name })];
    case 'homeNotFound': return ['npm 으로 깐 Grok 이 홈 폴더에 둔 실행 파일이야. npm 설치 위치를 찾지 못해 여기서 올리지 않아.', wire('wireEngine.source.npm.homeNotFound')];
    case 'layoutUnknown': return ['전역 폴더 배치를 알 수 없어 여기서 올리지 않아. 설치한 방법으로 올려 줘.', wire('wireEngine.source.npm.layoutUnknown')];
    case 'npmMissing': return ['npm 을 찾지 못해 여기서 올리지 않아. 아래 명령을 직접 실행해 줘.', wire('wireEngine.source.npm.notFound')];
    case 'agy': return ['기본 위치 밖에 설치돼 있어 앱이 업데이트하지 않습니다. 터미널에서 아래 명령으로 업데이트하세요.', wire('wireSetup.source.agyGuide')];
    default: return [`어떻게 설치했는지 알 수 없어 여기서 올리지 않아. 설치한 방법으로 올리거나 공식 설치 명령을 실행해 줘. 실행 파일: ${real}`, wire('wireEngine.source.unknown.guide', { path: real })];
  }
}

function updateMaterial(engine: EngineId, reply: SourceReply): EngineUpdateMaterial {
  const { material: type, file, args, prefix, packageName, cask, envKey, envValue } = reply;
  const exec = { file, args };
  const env = envKey ? { [envKey]: envValue } : {};
  switch (type) {
    case 'self-update': return { type, binary: file };
    case 'installer': return { type, engine: engine as 'codex' | 'grok' | 'kiro', env };
    case 'brew': return { type, brew: file, cask, exec };
    case 'npm': return { type, prefix, packageName, exec, env };
    case 'winget': return { type, exec };
    default: throw new Error('Invalid update material');
  }
}

function present(input: EngineSourceInput, reply: SourceReply): EngineSourceResult {
  const { kind, command, cask, packageName, selfUpdates } = reply;
  const [label, labelI18n] = labelFor(reply);
  const view = { kind, label, labelI18n, path: input.real };
  const latest = { kind, ...(cask ? { cask } : {}), ...(packageName ? { packageName } : {}) };
  if (reply.guide) {
    const [text, textI18n] = guidance(reply.guide, ENGINE_NAMES[input.engine], input.real);
    return { view: { ...view, update: { by: 'guide', text, textI18n, ...(command ? { command } : {}) } }, latest };
  }
  return { view: { ...view, update: { by: 'app', command, ...(selfUpdates ? { selfUpdates: true } : {}) } },
    material: updateMaterial(input.engine, reply), latest };
}

export function classifyEngineSource(input: EngineSourceInput): EngineSourceResult {
  return present(input, readSource(input));
}

/** Classify the real path from engine discovery. Return nothing if missing. */
export async function resolveEngineSource(engine: EngineId, channel?: 'stable' | 'alpha'): Promise<EngineSourceResult | undefined> {
  let real: string | undefined;
  let explicit = false;
  const choice = engineChoice(engine);
  if (choice?.binary) {
    real = choice.binary;
    // Reserve explicit classification for environment overrides. Classify UI-saved paths by real path (official, npm or brew) to retain the update button.
    explicit = choice.source === 'env';
  } else if (engine === 'codex' && process.platform === 'win32') {
    // Windows Codex discovery does not retain the selection.
    try {
      const codex = await findCodex();
      real = codex.binary;
      explicit = codex.source === 'env';
    } catch { return undefined; }
  }
  if (!real) return undefined;
  // Use discovery's cached macOS login shell PATH, if readable, to trace Grok's home directory executable to the npm package.
  let extraFolders: string[] | undefined;
  if (engine === 'grok' && process.platform === 'darwin') {
    const shell = await readLoginShell().catch(() => undefined);
    if (shell && 'folders' in shell) extraFolders = shell.folders;
  }
  const input = { engine, real, explicit, platform: process.platform, home: realHome(), env: process.env, channel, extraFolders };
  const reply = readSource(input);
  return { ...present(input, reply), identity: reply.identity };
}
