// Identify installations from paths and environment variables only. Never run engine commands or updates here.
// The app updates only confirmed official, npm, Homebrew or Claude WinGet installations. Treat ambiguous cases as unknown and offer guidance only.
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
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

const NPM_PACKAGES: Record<EngineId, { scope: string; name: string }> = {
  claude: { scope: '@anthropic-ai', name: 'claude-code' },
  codex: { scope: '@openai', name: 'codex' },
  grok: { scope: '@xai-official', name: 'grok' },
  opencode: { scope: '', name: 'opencode-ai' },
  agy: { scope: '', name: '' },
  qwen: { scope: '@qwen-code', name: 'qwen-code' },
  kiro: { scope: '', name: '' },
  gemini: { scope: '@google', name: 'gemini-cli' },
  copilot: { scope: '@github', name: 'copilot' },
  cursor: { scope: '', name: '' },
};

const ENGINE_NAMES: Record<EngineId, string> = { claude: 'Claude Code', codex: 'Codex', grok: 'Grok', opencode: 'OpenCode', kiro: 'Kiro', agy: 'Antigravity', qwen: 'Qwen Code', gemini: 'Gemini CLI', copilot: 'GitHub Copilot', cursor: 'Cursor' };

function fileExists(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

/** Path for comparison. Normalize backslashes and ignore case on Windows. */
function norm(path: string, win: boolean): string {
  const text = win ? path.replace(/\\/g, '/').toLowerCase() : path;
  return text.length > 1 ? text.replace(/\/+$/, '') : text;
}

function inside(path: string, folder: string, win: boolean): boolean {
  return norm(path, win).startsWith(`${norm(folder, win)}/`);
}

function contains(path: string, piece: string, win: boolean): boolean {
  return `${norm(path, win)}/`.toLowerCase().includes(piece.toLowerCase().replace(/^\/?/, '/').replace(/\/?$/, '/'));
}

function same(a: string, b: string, win: boolean): boolean {
  return norm(a, win) === norm(b, win);
}

/** True only if the environment variable is absent or matches the default. */
function unsetOr(value: string | undefined, fallback: string, win: boolean): boolean {
  const text = value?.trim();
  return !text || same(text, fallback, win);
}

function guide(kind: EngineSourceKind, label: string, labelI18n: WireText, real: string, text: string, textI18n: WireText, command?: string, latest: EngineLatestTarget = { kind }): EngineSourceResult {
  return { view: { kind, label, labelI18n, path: real, update: { by: 'guide', text, textI18n, ...(command ? { command } : {}) } }, latest };
}

/** Copyable official install command for explicit or unknown sources, targeting the engine host. */
function officialCommand(engine: EngineId, win: boolean): string {
  return win ? ENGINE_COMMANDS[engine].install.windows : ENGINE_COMMANDS[engine].install.unix;
}

/** Find the outermost node_modules/<scope>/<name> package root and the directory containing its node_modules in the real path. */
function npmRoot(real: string, engine: EngineId, win: boolean): { root: string; modules: string } | undefined {
  const { scope, name } = NPM_PACKAGES[engine];
  const text = win ? real.replace(/\\/g, '/') : real;
  const lower = win ? text.toLowerCase() : text;
  if (!name) return undefined;
  const needle = `/node_modules/${scope ? `${scope}/` : ''}${name}`;
  let from = 0;
  for (;;) {
    const at = lower.indexOf(needle, from);
    if (at < 0) return undefined;
    const end = at + needle.length;
    if (end === lower.length || lower[end] === '/') {
      return { root: real.slice(0, end), modules: real.slice(0, at + '/node_modules'.length) };
    }
    from = at + 1;
  }
}

function brewCask(real: string, engine: EngineId, win: boolean): { prefix: string; cask: string } | undefined {
  const names = engine === 'claude' ? ['claude-code', 'claude-code@latest'] : engine === 'codex' ? ['codex'] : engine === 'agy' ? ['antigravity-cli'] : [];
  const text = norm(real, win);
  for (const cask of names) {
    const marker = `/caskroom/${cask}/`;
    const at = text.toLowerCase().indexOf(marker);
    if (at > 0) return { prefix: real.slice(0, at), cask };
  }
  return undefined;
}

/** Quote paths for display and copying with single quotes on macOS/Linux and double quotes on Windows. Leave shell-free execution args unquoted. */
function quoteForCommand(text: string, win: boolean): string {
  if ((win ? /^[A-Za-z0-9_@%+=:,./\\-]+$/ : /^[A-Za-z0-9_@%+=:,./-]+$/).test(text)) return text;
  return win ? `"${text.replace(/"/g, '\\"')}"` : `'${text.replace(/'/g, "'\\''")}'`;
}

/** Prepend a directory to PATH, preserving the variable's original spelling on Windows (e.g. Path). */
function pathWith(folder: string, env: NodeJS.ProcessEnv, win: boolean): Record<string, string> {
  const key = win ? Object.keys(env).find(name => name.toUpperCase() === 'PATH') ?? 'Path' : 'PATH';
  const current = env[key];
  const joined = current ? `${folder}${win ? ';' : ':'}${current}` : folder;
  return { [key]: joined };
}

const GROK_HOME_FILE = /^grok-\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]*)?(?:\.exe)?$/;

function readTextFile(path: string): string | undefined {
  try { return readFileSync(path, 'utf8'); } catch { return undefined; }
}

/** True for a grok-<semver> file directly under $HOME/.grok/bin with both GROK_HOME and GROK_BIN_DIR empty. */
function isGrokHomeBinary(real: string, home: string, env: NodeJS.ProcessEnv, win: boolean): boolean {
  if (env.GROK_HOME?.trim() || env.GROK_BIN_DIR?.trim()) return false;
  const pathApi = win ? win32 : posix;
  return same(pathApi.dirname(real), pathApi.join(home, '.grok', 'bin'), win) && GROK_HOME_FILE.test(pathApi.basename(real));
}

/**
 * Accept legacy grok-<version>-<platform> downloads (e.g. grok-1.0.46-macos-aarch64) and versionless grok-<os>-<arch> names since 1.0.50 (e.g. grok-macos-aarch64).
 * The new name encodes neither version nor channel. Never infer the channel from it alone.
 */
export const OFFICIAL_DOWNLOAD_FILE = /^grok-(?:\d+\.\d+\.\d+[-+][0-9A-Za-z._+-]+?|(?:macos|linux|windows)-(?:aarch64|arm64|x86_64|x64|amd64))(?:\.exe)?$/;

/**
 * Read only the first installer and channel lines in config.toml's [cli] section. Accept quoted or unquoted keys and section names.
 * Set ambiguous: true for unreadable channel declarations, including unparseable values, cli.channel, cli = { or [cli. forms.
 */
export function parseGrokCli(text: string): { installer?: string; channel?: string; ambiguous?: boolean } {
  const record: { installer?: string; channel?: string; ambiguous?: boolean } = {};
  let section = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (header) {
      const name = header[1].trim();
      section = /^(?:"cli"|'cli'|cli)$/.test(name) ? 'cli' : name;
      if (/^(?:"cli"|'cli'|cli)\s*\./.test(name)) record.ambiguous = true;
      continue;
    }
    if (section !== 'cli') {
      if (/^(?:"cli"|'cli'|cli)\s*\.\s*(?:"channel"|'channel'|channel)(?![\w-])/.test(line) || /^(?:"cli"|'cli'|cli)\s*=\s*\{/.test(line)) record.ambiguous = true;
      continue;
    }
    const key = /^(?:"(installer|channel)"|'(installer|channel)'|(installer|channel))\s*=\s*(.*)$/.exec(line);
    if (!key) continue;
    const name = (key[1] ?? key[2] ?? key[3]) as 'installer' | 'channel';
    const value = /^(?:"([^"]*)"|'([^']*)'|([^#\s][^#]*?))\s*(?:#.*)?$/.exec(key[4]);
    if (!value) { if (name === 'channel') record.ambiguous = true; continue; }
    if (record[name] === undefined) record[name] = value[1] ?? value[2] ?? value[3];
  }
  return record;
}

/** [cli] installer and channel from <home>/.grok/config.toml, or undefined if unreadable. */
function grokCliRecord(home: string, win: boolean, readText: (path: string) => string | undefined): { installer?: string; channel?: string } | undefined {
  const text = readText((win ? win32 : posix).join(home, '.grok', 'config.toml'));
  return text === undefined ? undefined : parseGrokCli(text);
}

function regularSize(path: string): number | undefined {
  try { const info = lstatSync(path); return info.isFile() ? info.size : undefined; } catch { return undefined; }
}

function listFolder(path: string): string[] | undefined {
  try { return readdirSync(path); } catch { return undefined; }
}

/**
 * The official Windows installer (grok-install.ps1) copies .grok\downloads\<official name> to a regular file at .grok\bin\grok.exe.
 * Location alone is insufficient. Require a same-size official download and installer = "internal" under [cli] in config.toml.
 */
export function grokOfficialCopy(real: string, home: string, env: NodeJS.ProcessEnv, win: boolean,
  deps: { readText?: (path: string) => string | undefined; statSize?: (path: string) => number | undefined; listDir?: (path: string) => string[] | undefined } = {}): boolean {
  if (!win || env.GROK_HOME?.trim() || env.GROK_BIN_DIR?.trim()) return false;
  if (!same(real, win32.join(home, '.grok', 'bin', 'grok.exe'), true)) return false;
  const statSize = deps.statSize ?? regularSize;
  const size = statSize(real);
  if (size === undefined) return false;
  const downloads = win32.join(home, '.grok', 'downloads');
  const names = (deps.listDir ?? listFolder)(downloads);
  if (!names?.some(name => OFFICIAL_DOWNLOAD_FILE.test(name) && statSize(win32.join(downloads, name)) === size)) return false;
  return grokCliRecord(home, true, deps.readText ?? readTextFile)?.installer === 'internal';
}

/** Search the app PATH and supplemental directories (login shell PATH and standard Homebrew locations) for grok resolving to an npm package. */
function findGrokNpmPackage(env: NodeJS.ProcessEnv, win: boolean, extraFolders: string[], realpath: (path: string) => string): { root: string; modules: string } | undefined {
  const pathText = (win ? env.PATH ?? env.Path : env.PATH) ?? '';
  const folders = [...pathText.split(win ? ';' : ':'), ...extraFolders, ...(win ? [] : ['/opt/homebrew/bin', '/usr/local/bin'])].filter(Boolean);
  const pathApi = win ? win32 : posix;
  for (const folder of folders) {
    try {
      const found = npmRoot(realpath(pathApi.join(folder, win ? 'grok.exe' : 'grok')), 'grok', win);
      if (found) return found;
    } catch { /* Missing or unreadable directory. */ }
  }
  return undefined;
}

/**
 * Compare installation type and root to identify the same installation before and after updates.
 * Official and Homebrew updates normally change versioned file paths, so use the installation root.
 */
export function engineSourceIdentity(engine: EngineId, source: { kind: EngineSourceKind; path: string },
  options: { platform?: NodeJS.Platform; home?: string; env?: NodeJS.ProcessEnv; extraFolders?: string[]; realpath?: (path: string) => string } = {}): string {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? realHome();
  const env = options.env ?? process.env;
  const win = platform === 'win32';
  const pathApi = win ? win32 : posix;
  const { kind, path } = source;
  const id = (root: string) => `${kind}|${norm(root, win)}`;
  if (kind === 'official') {
    if (engine === 'claude') return id(pathApi.join(home, '.local', 'share', 'claude', 'versions'));
    if (engine === 'grok') return id(pathApi.join(home, '.grok', 'downloads'));
    if (engine === 'agy') return id(path);
    const releases = pathApi.join(home, '.codex', 'packages', 'standalone', 'releases');
    if (inside(path, releases, win)) return id(releases);
    const local = env.LOCALAPPDATA?.trim() || (win ? pathApi.join(home, 'AppData', 'Local') : '');
    return win && local ? id(pathApi.join(local, 'Programs', 'OpenAI', 'Codex', 'bin')) : id(path);
  }
  if (kind === 'npm') {
    const found = npmRoot(path, engine, win)
      ?? (engine === 'grok' && isGrokHomeBinary(path, home, env, win)
        ? findGrokNpmPackage(env, win, options.extraFolders ?? [], options.realpath ?? realpathSync) : undefined);
    return id(found ? found.root : path);
  }
  if (kind === 'brew') {
    const brew = brewCask(path, engine, win);
    return id(brew ? pathApi.join(brew.prefix, 'Caskroom', brew.cask) : path);
  }
  if (kind === 'winget') {
    const text = norm(path, true);
    const packages = text.indexOf('/winget/packages/');
    if (packages >= 0) {
      const start = packages + '/winget/packages/'.length;
      const end = text.indexOf('/', start);
      return id(end < 0 ? text : text.slice(0, end));
    }
    return id(path);
  }
  return id(path);
}

/** Resolve home symlinks too for comparison with the resolved executable path (e.g. /tmp to /private/tmp). Keep the original on failure. */
export function realHome(): string {
  const home = homedir();
  try { return realpathSync(home); } catch { return home; }
}

/** Determine installation type and update method by checking file existence only. */
export function classifyEngineSource(input: EngineSourceInput): EngineSourceResult {
  const { engine, real, explicit, platform, home, env } = input;
  const win = platform === 'win32';
  const pathApi = win ? win32 : posix;
  const exists = input.exists ?? fileExists;
  const name = ENGINE_NAMES[engine];
  const copy = officialCommand(engine, win);
  const localAppData = env.LOCALAPPDATA?.trim() || (win ? pathApi.join(home, 'AppData', 'Local') : '');

  if (explicit) {
    return guide('explicit', '직접 지정한 경로', wire('wireEngine.source.explicit.label'), real, '지정한 경로라 여기서 올리지 않아. 그 경로를 깐 방법으로 올려 줘.', wire('wireEngine.source.explicit.guide'));
  }

  if (engine === 'claude') {
    const versions = pathApi.join(home, '.local', 'share', 'claude', 'versions');
    const launcher = pathApi.join(home, '.local', 'bin', 'claude.exe');
    if (inside(real, versions, win) || (win && same(real, launcher, true))) {
      return { view: { kind: 'official', label: '공식 설치본', labelI18n: wire('wireEngine.source.official.label'), path: real, update: { by: 'app', command: 'claude update', selfUpdates: true } },
        material: { type: 'self-update', binary: real }, latest: { kind: 'official' } };
    }
  }

  // Bundled with the desktop app.
  const desktop = engine === 'claude'
    ? contains(real, '/Claude.app/', win) || contains(real, '/Claude/claude-code/', win) || contains(real, '/AnthropicClaude/', win)
    : engine === 'codex'
      ? contains(real, '/Codex.app/', win) || (win && localAppData !== '' && inside(real, pathApi.join(localAppData, 'OpenAI', 'Codex', 'bin'), true))
      : false;
  if (desktop) {
    return guide('desktop-app', '데스크톱 앱에 든 것', wire('wireEngine.source.desktopApp.label'), real,
      `${name} 데스크톱 앱에 들어 있는 명령이야. 데스크톱 앱이 함께 올려. Lair 가 쓸 명령줄은 공식 설치로 따로 깔 수 있어.`, wire('wireEngine.source.desktopApp.guide', { name }), copy);
  }

  // Official only if the default installer or update command targets the file in use.
  if (engine === 'codex') {
    const codexHome = pathApi.join(home, '.codex');
    const releases = pathApi.join(codexHome, 'packages', 'standalone', 'releases');
    const installDir = win ? pathApi.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin') : pathApi.join(home, '.local', 'bin');
    const placed = inside(real, releases, win) || (win && localAppData !== '' && inside(real, installDir, true));
    if (placed && unsetOr(env.CODEX_HOME, codexHome, win) && unsetOr(env.CODEX_INSTALL_DIR, installDir, win)) {
      return { view: { kind: 'official', label: '공식 설치본', labelI18n: wire('wireEngine.source.official.label'), path: real, update: { by: 'app', command: copy } },
        material: { type: 'installer', engine: 'codex', env: { CODEX_NON_INTERACTIVE: '1' } }, latest: { kind: 'official' } };
    }
  } else if (engine === 'grok') {
    const downloads = pathApi.join(home, '.grok', 'downloads');
    // Under downloads (e.g. macOS symlink layout) or copied to bin\grok.exe on Windows.
    if ((inside(real, downloads, win) && !env.GROK_HOME?.trim() && !env.GROK_BIN_DIR?.trim()) || grokOfficialCopy(real, home, env, win, input)) {
      // Skip updates when the channel is unknown to avoid switching channels.
      if (!input.channel) {
        return guide('official', '공식 설치본', wire('wireEngine.source.official.label'), real, '설치된 버전은 확인했지만 업데이트 채널(stable·alpha)을 확인하지 못해 여기서는 올리지 않아. 직접 올리려면 아래 명령을 써 줘.', wire('wireEngine.source.official.channelUnknown'), 'grok update', { kind: 'official' });
      }
      return { view: { kind: 'official', label: '공식 설치본', labelI18n: wire('wireEngine.source.official.label'), path: real, update: { by: 'app', command: win ? `$env:GROK_CHANNEL='${input.channel}'; ${copy}` : copy.replace('| bash', `| GROK_CHANNEL=${input.channel} bash`) } },
        material: { type: 'installer', engine: 'grok', env: { GROK_CHANNEL: input.channel } }, latest: { kind: 'official' } };
    }
  } else if (engine === 'agy' && ENGINE_COMMANDS.agy.update) {
    // Only the official installer's default location (~/.local/bin/agy on macOS/Linux, %LOCALAPPDATA%\agy\bin\agy.exe on Windows).
    const agyFile = win ? (localAppData ? pathApi.join(localAppData, 'agy', 'bin', 'agy.exe') : '') : pathApi.join(home, '.local', 'bin', 'agy');
    if (agyFile && same(real, agyFile, win)) {
      return { view: { kind: 'official', label: '공식 설치본', labelI18n: wire('wireEngine.source.official.label'), path: real, update: { by: 'app', command: ENGINE_COMMANDS.agy.update } },
        material: { type: 'self-update', binary: real }, latest: { kind: 'official' } };
    }
  }

  if (engine === 'kiro' && same(real, pathApi.join(home, '.local', 'bin', win ? 'kiro-cli.exe' : 'kiro-cli'), win)) {
    return { view: { kind: 'official', label: '공식 설치본', labelI18n: wire('wireEngine.source.official.label'), path: real, update: { by: 'app', command: copy } },
      material: { type: 'installer', engine: 'kiro', env: {} }, latest: { kind: 'official' } };
  }

  // Homebrew only for Caskroom paths.
  const brew = !win ? brewCask(real, engine, win) : undefined;
  if (brew) {
    const brewFile = pathApi.join(brew.prefix, 'bin', 'brew');
    const args = engine === 'codex' ? ['upgrade', '--cask', brew.cask] : ['upgrade', brew.cask];
    const command = `brew ${args.join(' ')}`;
    const latest: EngineLatestTarget = { kind: 'brew', cask: brew.cask };
    if (!exists(brewFile)) return guide('brew', 'Homebrew 설치본', wire('wireEngine.source.brew.label'), real, 'Homebrew 를 찾지 못해 여기서 올리지 않아. 아래 명령을 직접 실행해 줘.', wire('wireEngine.source.brew.notFound'), command, latest);
    return { view: { kind: 'brew', label: 'Homebrew 설치본', labelI18n: wire('wireEngine.source.brew.label'), path: real, update: { by: 'app', command } },
      material: { type: 'brew', brew: brewFile, cask: brew.cask, exec: { file: brewFile, args } }, latest };
  }

  // WinGet
  if (win && contains(real, '/Microsoft/WinGet/', true)) {
    if (engine === 'claude') {
      const args = ['upgrade', '--id', 'Anthropic.ClaudeCode', '-e', '--accept-source-agreements', '--accept-package-agreements', '--disable-interactivity'];
      return { view: { kind: 'winget', label: 'WinGet 설치본', labelI18n: wire('wireEngine.source.winget.label'), path: real, update: { by: 'app', command: `winget ${args.join(' ')}` } },
        material: { type: 'winget', exec: { file: 'winget', args } }, latest: { kind: 'winget' } };
    }
    return guide('winget', 'WinGet 설치본', wire('wireEngine.source.winget.label'), real, `${name} 의 WinGet 패키지 이름을 확인하지 못해 여기서 올리지 않아. 설치한 방법으로 올려 줘.`, wire('wireEngine.source.winget.unknownPackage', { name }), undefined, { kind: 'winget' });
  }

  // npm
  let found = npmRoot(real, engine, win);
  let homeLabel = false;
  // The npm build places itself in ~/.grok/bin/grok-<version> on install or first run. Look for its npm package only if config.toml identifies npm as installer.
  if (!found && engine === 'grok' && isGrokHomeBinary(real, home, env, win) && grokCliRecord(home, win, input.readText ?? readTextFile)?.installer === 'npm') {
    const label = 'npm 설치본(Grok 이 홈 폴더에 둔 실행 파일)';
    const labelI18n = wire('wireEngine.source.npm.homeLabel');
    found = findGrokNpmPackage(env, win, input.extraFolders ?? [], input.realpath ?? realpathSync);
    if (!found) {
      return guide('npm', label, labelI18n, real, 'npm 으로 깐 Grok 이 홈 폴더에 둔 실행 파일이야. npm 설치 위치를 찾지 못해 여기서 올리지 않아.',
        wire('wireEngine.source.npm.homeNotFound'), 'npm install -g --allow-scripts=@xai-official/grok @xai-official/grok@latest', { kind: 'npm', packageName: '@xai-official/grok' });
    }
    homeLabel = true;
  }
  if (found) {
    const label = homeLabel ? 'npm 설치본(Grok 이 홈 폴더에 둔 실행 파일)' : 'npm 설치본';
    const labelI18n = wire(homeLabel ? 'wireEngine.source.npm.homeLabel' : 'wireEngine.source.npm.label');
    const pkg = NPM_PACKAGES[engine];
    const packageName = `${pkg.scope ? `${pkg.scope}/` : ''}${pkg.name}`;
    const latest: EngineLatestTarget = { kind: 'npm', packageName };
    const parent = pathApi.dirname(found.modules);
    // node_modules sits directly under the prefix on Windows and under <prefix>/lib on macOS/Linux.
    const prefixPath = win ? parent : pathApi.basename(parent) === 'lib' ? pathApi.dirname(parent) : undefined;
    const spec = `${packageName}@latest`;
    if (!prefixPath) return guide('npm', label, labelI18n, real, '전역 폴더 배치를 알 수 없어 여기서 올리지 않아. 설치한 방법으로 올려 줘.', wire('wireEngine.source.npm.layoutUnknown'), `npm install -g --allow-scripts=${packageName} ${spec}`, latest);
    // Since npm 12 blocks install scripts by default even globally, allow only this package. OpenCode, Claude and Grok install binaries via postinstall. Older npm ignores this option.
    const command = `npm install -g --prefix ${quoteForCommand(prefixPath, win)} --allow-scripts=${packageName} ${spec}`;
    const tail = ['install', '-g', '--prefix', prefixPath, `--allow-scripts=${packageName}`, spec];
    let exec: EngineExec | undefined;
    let nodeFolder: string | undefined;
    if (win) {
      const folders = (env.PATH ?? env.Path ?? '').split(';').filter(Boolean);
      for (const folder of folders) {
        const node = win32.join(folder, 'node.exe');
        const cli = win32.join(folder, 'node_modules', 'npm', 'bin', 'npm-cli.js');
        if (exists(node) && exists(cli)) { exec = { file: node, args: [cli, ...tail] }; nodeFolder = folder; break; }
      }
    } else {
      // npm uses #!/usr/bin/env node and fails when PATH lacks node (e.g. Finder launches). Run the npm CLI directly with the prefix's node.
      const binFolder = posix.join(prefixPath, 'bin');
      const node = posix.join(binFolder, 'node');
      const cli = posix.join(prefixPath, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
      const npm = posix.join(binFolder, 'npm');
      if (exists(node) && exists(cli)) exec = { file: node, args: [cli, ...tail] };
      else if (exists(npm)) exec = { file: npm, args: tail };
      nodeFolder = binFolder;
    }
    if (!exec || !nodeFolder) return guide('npm', label, labelI18n, real, 'npm 을 찾지 못해 여기서 올리지 않아. 아래 명령을 직접 실행해 줘.', wire('wireEngine.source.npm.notFound'), command, latest);
    return { view: { kind: 'npm', label, labelI18n, path: real, update: { by: 'app', command } },
      material: { type: 'npm', prefix: prefixPath, packageName, exec, env: pathWith(nodeFolder, env, win) }, latest };
  }

  if (engine === 'agy' && ENGINE_COMMANDS.agy.update) {
    return guide('unknown', '알 수 없는 설치본', wire('wireEngine.source.unknown.label'), real, '기본 위치 밖에 설치돼 있어 앱이 업데이트하지 않습니다. 터미널에서 아래 명령으로 업데이트하세요.', wire('wireSetup.source.agyGuide'), ENGINE_COMMANDS.agy.update);
  }

  return guide('unknown', '알 수 없는 설치본', wire('wireEngine.source.unknown.label'), real, `어떻게 설치했는지 알 수 없어 여기서 올리지 않아. 설치한 방법으로 올리거나 공식 설치 명령을 실행해 줘. 실행 파일: ${real}`, wire('wireEngine.source.unknown.guide', { path: real }), copy);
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
  const result = classifyEngineSource({ engine, real, explicit, platform: process.platform, home: realHome(), env: process.env, ...(channel ? { channel } : {}), ...(extraFolders ? { extraFolders } : {}) });
  return { ...result, identity: engineSourceIdentity(engine, result.view, extraFolders ? { extraFolders } : {}) };
}
