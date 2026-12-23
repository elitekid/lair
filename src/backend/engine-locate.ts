// Locate engine executables.
// Search order: explicit environment path, path saved in the UI, official install location,
// executable then actual npm file per PATH directory, fallbacks (Windows AppData and WinGet, both macOS Homebrew directories), then macOS login shell PATH.
// An unusable explicit or saved path stops discovery. Read the login shell PATH only as a last resort and retain it with the result if successful.
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { type AcpEngineId, type EngineId } from '../shared/contracts';
import { isAcpEngine } from '../logic/engines';
import { wire, WireError, type WireText } from '../shared/i18n/wire';
import {
  clearEngineChoices, forgetEngineChoice, interpreterMissing, pushLocateLine, pushLocateResult, rememberEngineChoice, rememberInterpreterPrefix,
  type EngineChoice, type EngineChoiceSource, type LocateResult,
} from './engine-choice';
import { processes } from './process-native';
import { getEnginePath } from './engine-paths';
import {
  appDataNpmBin, claudeNativeFile, codexNativePaths, enginePathKey, hostPathStyle, npmPackageSearch, PathCursor, systemBinFolders, wingetLinksDir,
} from './engine-path';

const MARK_BEGIN = '__LAIR_PATH_BEGIN__';
const MARK_END = '__LAIR_PATH_END__';
const SHELL_LIMIT = 64 * 1024;
const SHELL_TIMEOUT = 5_000;

export interface ShellPath {
  raw: string;
  folders: string[];
}

/** Shell PATH read failure. line is the diagnostic line and part holds the key and arguments for the searched location. */
type ShellFailure = { error: string; line: WireText; part: WireText };
type ShellCache = ShellPath | ShellFailure;
let shellCache: ShellCache | undefined;
let shellPending: Promise<ShellCache> | undefined;
let shellEpoch = 0;

function dropShellCache(): void {
  shellEpoch += 1;
  shellCache = undefined;
  shellPending = undefined;
}

/** Clear both the selected result and interpreter PATH supplement when installation starts. */
export function resetEngineSearch(): void {
  clearEngineChoices();
  dropShellCache();
}

/** Clear the selection and interpreter PATH only for the engine being rechecked. */
export function invalidateEngineSearch(engines: readonly EngineId[]): void {
  for (let i = 0; i < engines.length; i++) forgetEngineChoice(engines[i]);
  dropShellCache();
}

const hostStyle = hostPathStyle();
// The existing join normalizes UNC paths, mixed separators and dot-prefixed entries.
const SIMPLE_FOLDER = hostStyle.win32 ? /^[A-Za-z]:(?:\\[^\\/:.][^\\/:]*)+$/ : /^(?:\/[^/.][^/]*)+$/;
const claudeRoots = npmPackageSearch(hostStyle, '@anthropic-ai', 'claude-code');
const codexRoots = npmPackageSearch(hostStyle, '@openai', 'codex');
const grokRoots = npmPackageSearch(hostStyle, '@xai-official', 'grok');
const acpRoots = {
  opencode: npmPackageSearch(hostStyle, '', 'opencode-ai'),
  qwen: npmPackageSearch(hostStyle, '@qwen-code', 'qwen-code'),
  gemini: npmPackageSearch(hostStyle, '@google', 'gemini-cli'),
  copilot: npmPackageSearch(hostStyle, '@github', 'copilot'),
};

function isFile(path: string): boolean {
  try { return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false; } catch { return false; }
}

export type Classified = { result: LocateResult; real?: string; script?: boolean };

/**
 * Resolve parent junctions and links before checking file type, extension and executability.
 * Only Windows command shims (.cmd, .bat, .ps1 and scripts) count as shims. Executable Unix #! launchers are candidates.
 */
export function classifyCandidate(candidate: string, win32: boolean): Classified {
  return processes().classifyExecutable(candidate, win32);
}

function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try { process.kill(-pid, signal); } catch { /* No such group. */ }
}

/** Cache the zsh or bash login shell PATH once per app run. Use only output between markers. */
export function readLoginShell(): Promise<ShellCache> {
  if (shellCache) return Promise.resolve(shellCache);
  if (shellPending) return shellPending;
  const epoch = shellEpoch;
  const pending = readLoginShellOnce(epoch).finally(() => {
    if (shellPending === pending) shellPending = undefined;
  });
  shellPending = pending;
  return pending;
}

function readLoginShellOnce(epoch: number): Promise<ShellCache> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    shellCache = { error: '로그인 셸 PATH는 맥·리눅스에서만 읽는다', line: wire('wireSetup.locate.shellLine.platform'), part: wire('wireSetup.locate.shellPart.platform') };
    return Promise.resolve(shellCache);
  }
  const shell = process.env.SHELL?.trim() || (process.platform === 'linux' ? '/bin/bash' : '/bin/zsh');
  const name = basename(shell);
  if (name !== 'zsh' && name !== 'bash') {
    shellCache = { error: `지원하지 않는 셸(${name})`, line: wire('wireSetup.locate.shellLine.unsupported', { name }), part: wire('wireSetup.locate.shellPart.unsupported', { name }) };
    return Promise.resolve(shellCache);
  }
  return new Promise(resolvePromise => {
    let settled = false;
    const finish = (value: ShellCache) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (epoch === shellEpoch) shellCache = value;
      resolvePromise(value);
    };
    const child = spawn(shell, ['-ilc', `printf "\n${MARK_BEGIN}%s${MARK_END}\n" "$PATH"`], {
      cwd: tmpdir(),
      detached: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let output = '';
    // Decode UTF-8 characters spanning chunks completely before using UTF-16 ranges in PATH.
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      const remaining = SHELL_LIMIT - output.length;
      if (remaining > 0) output += chunk.length > remaining ? chunk.slice(0, remaining) : chunk;
    });
    const timer = setTimeout(() => {
      signalGroup(child.pid, 'SIGTERM');
      setTimeout(() => signalGroup(child.pid, 'SIGKILL'), 500).unref();
      finish({ error: '셸 PATH 조회 시간 초과', line: wire('wireSetup.locate.shellLine.timeout'), part: wire('wireSetup.locate.shellPart.timeout') });
    }, SHELL_TIMEOUT);
    const failed = (): ShellFailure => ({ error: '셸 PATH 조회 실패', line: wire('wireSetup.locate.shellLine.failed'), part: wire('wireSetup.locate.shellPart.failed') });
    child.on('error', () => finish(failed()));
    child.on('close', () => {
      if (settled) return;
      const begin = output.indexOf(MARK_BEGIN);
      const end = begin >= 0 ? output.indexOf(MARK_END, begin + MARK_BEGIN.length) : -1;
      if (begin < 0 || end < 0) {
        finish(failed());
        return;
      }
      const raw = output.slice(begin + MARK_BEGIN.length, end);
      const folders: string[] = [];
      let cursor: PathCursor;
      try {
        cursor = new PathCursor(raw);
      } catch {
        finish(failed());
        return;
      }
      for (let entry = cursor.next(); entry !== undefined; entry = cursor.next()) {
        const folder = entry.trim();
        if (folder) folders.push(folder);
      }
      finish({ raw, folders });
    });
  });
}

/** Supplement PATH from the shell when the executable is found but node is missing. Store separately from discovery results and allow later supplements. */
export async function supplementInterpreterPath(engine: EngineId): Promise<boolean> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return false;
  const shell = await readLoginShell();
  if ('error' in shell || shell.folders.length === 0) return false;
  rememberInterpreterPrefix(engine, shell.folders);
  return true;
}

export async function retryInterpreter<T>(engine: EngineId, error: unknown, again: () => Promise<T>): Promise<T | undefined> {
  if (!interpreterMissing(error)) return undefined;
  if (!await supplementInterpreterPath(engine)) return undefined;
  return again();
}

/** Grace period for missing executables just before launch. The interval and total budget are not empirically optimized. */
export const LOCATE_RETRY_INTERVAL_MS = 500;
export const LOCATE_RUN_BUDGET_MS = 5_000;

/** Result of one launch lookup. If retry is false, throw the error immediately without searching again. */
export type LocateAttempt<T> = { ok: true; value: T } | { ok: false; retry: boolean; error: Error };

const onceOnAbort = { once: true } as const;

/** Stop waiting only. Leave shared work running and handle late rejections. */
function raceStop<T>(work: Promise<T>, signal: AbortSignal | undefined, stopped: () => Error,
  deadline: number, last: Error | undefined): Promise<T> {
  if (!signal && !last) return work;
  if (signal?.aborted) {
    void work.catch(() => {});
    return Promise.reject(stopped());
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let timer: NodeJS.Timeout | undefined;
    function release() {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    function fail(error: unknown) {
      release();
      rejectPromise(error);
    }
    function onAbort() { fail(stopped()); }
    signal?.addEventListener('abort', onAbort, onceOnAbort);
    if (last) timer = setTimeout(fail, Math.max(0, deadline - Date.now()), last);
    work.then(value => {
      release();
      resolvePromise(value);
    }, fail);
  });
}

function pauseBeforeRetry(ms: number, signal: AbortSignal | undefined, stopped: () => Error): Promise<void> {
  if (signal?.aborted) return Promise.reject(stopped());
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(stopped());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);
    signal?.addEventListener('abort', onAbort, onceOnAbort);
  });
}

/**
 * Launch entry points only. Retry automatic discovery misses every 500 ms and rethrow the last error unchanged once budgetMs elapses from the first attempt's start.
 * Leave caches intact (no resetEngineSearch or invalidateEngineSearch). Use stopped to match the calling engine's stop error format.
 */
export async function locateForRun<T>(
  attempt: () => LocateAttempt<T> | Promise<LocateAttempt<T>>,
  signal: AbortSignal | undefined,
  budgetMs: number,
  stopped: () => Error,
): Promise<T> {
  const deadline = Date.now() + budgetMs;
  let last: Error | undefined;
  for (;;) {
    if (signal?.aborted) throw stopped();
    let work: Promise<LocateAttempt<T>>;
    try { work = Promise.resolve(attempt()); }
    catch (error) { work = Promise.reject(error); }
    // Always wait for the first attempt, including the initial login shell read. If a retry exceeds the deadline, use the previous failure.
    const result = await raceStop(work, signal, stopped, deadline, last);
    if (result.ok) {
      if (signal?.aborted) throw stopped();
      return result.value;
    }
    if (!result.retry) throw result.error;
    last = result.error;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw last;
    await pauseBeforeRetry(Math.min(LOCATE_RETRY_INTERVAL_MS, remaining), signal, stopped);
  }
}

/** Convert discovery to a launch attempt result. Never retry unusable explicit or saved paths. */
export function choiceAttempt(choice: EngineChoice): LocateAttempt<string> {
  if (choice.binary) return { ok: true, value: choice.binary };
  return { ok: false, retry: !choice.explicitUnusable, error: choice.detailI18n ? new WireError(choice.detailI18n, choice.detail) : new Error(choice.detail) };
}

type Launcher = string | { candidate: string; bin: string };

interface NpmSpec {
  roots: ReturnType<typeof npmPackageSearch>;
  natives(packageRoot: string, manifest: string): Iterable<Launcher>;
  /** Record the package root in the Codex environment if found. */
  codex?: boolean;
}

const LOCAL_BIN = ['.local/bin'] as const;
const CLAUDE_FOLDERS = [...LOCAL_BIN, '.claude/local'] as const;
const GROK_FOLDERS = ['.grok/bin'] as const;

interface LocateSpec {
  engine: EngineId;
  envName: string;
  fileName: string;
  label: string;
  homeFolders?: readonly string[];
  windowsFolder?(): string | undefined;
  npm?: NpmSpec;
  grokNpm?: boolean;
  /** For engines like Cursor whose official Windows installer provides only a .cmd shim, return candidate paths for the actual launcher invoked by the shim. */
  cursor?: boolean;
}

function environmentPath(env: NodeJS.ProcessEnv): string {
  return env[enginePathKey(env)] ?? '';
}

function folderKey(folder: string, win32: boolean): string {
  const full = resolve(folder);
  return win32 ? full.toLowerCase() : full;
}

function classifyExplicit(candidate: string, acp: boolean): Classified {
  return processes().classifyExecutable(candidate, hostStyle.win32, acp ? 1 : 0);
}

export interface ChosenBinary {
  /** Resolved executable, absent if unusable. */
  binary?: string;
  /** Package root when a Windows shim resolves to an npm package. */
  npmRoot?: string;
  /** Reason for rejecting a candidate, using classifyCandidate codes. */
  result: LocateResult;
}

interface ProbeFolder {
  path: string;
  folder: string;
  key?: string;
  extra?: boolean;
}

interface FolderSearch {
  result?: LocateResult;
  binary?: string;
  candidate?: string;
  npmRoot?: string;
  wrapper: number;
  extra?: boolean;
}

const MANIFEST = sep + 'package.json';

function firstManifest(roots: Iterable<string>): string | undefined {
  for (const root of roots) {
    const manifest = root + MANIFEST;
    if (isFile(manifest)) return manifest;
  }
}

const GROK_CODES: readonly LocateResult[] = ['missing', 'not-exe', 'broken-link', 'shim', 'no-exec', 'found'];

function grokBatch(folders: Iterable<ProbeFolder>) {
  const names: string[] = [];
  const paths: string[] = [];
  let primary = 0;
  for (const row of folders) {
    names.push(row.folder);
    paths.push(row.path);
    if (!row.extra) primary++;
  }
  return { names, paths, primary };
}

// Retain only absolute paths. Recheck files, links and packages every time.
let grokPaths: {
  raw: string;
  home: string;
  batch: ReturnType<typeof grokBatch>;
  seen: Set<string>;
  extra: number;
  count: number;
} | undefined;
let grokOutput: Float64Array | undefined;
let commandPaths: { raw: string; name: string; batch: ReturnType<typeof grokBatch> } | undefined;

function searchGrokFolders({ names, paths, primary }: ReturnType<typeof grokBatch>, lines: string[], wrapper: number): FolderSearch {
  if (!paths.length) return { wrapper: 0 };
  // Wrapper state, one-based selection index, 40 diagnostic lines and one omission notice.
  const out = grokOutput ?? new Float64Array(43);
  grokOutput = undefined;
  let last = -1;
  let roots: string[] | undefined;
  const binary = processes().searchGrok(paths, hostStyle.win32, wrapper, (index, slot, name) => {
    if (slot < 0) return join(names[index], name);
    if (!roots || last !== index) {
      roots = Array.from(grokRoots(names[index]));
      last = index;
    }
    return join(roots[slot], name);
  }, out);
  for (let i = 2; i < out.length && out[i]; i++) pushLocateResult(lines, paths[i - 2], GROK_CODES[out[i] - 1]);
  grokOutput = out;
  const index = out[1] - 1;
  if (!binary) return { wrapper: out[0], result: GROK_CODES[out[2] - 1] };
  return { binary, candidate: paths[index], wrapper: out[0], extra: index >= primary };
}

function searchFolders(
  spec: LocateSpec, folders: Iterable<ProbeFolder>, lines: string[],
  explicit = false, stored?: string, wrapper = 0,
): FolderSearch {
  const win32 = hostStyle.win32;
  // Do not follow explicit command names (3) through npm shims.
  if (spec.grokNpm && !stored) return searchGrokFolders(grokBatch(folders), lines, explicit ? 3 : wrapper);
  const acp = isAcpEngine(spec.engine);
  if (!stored && (explicit || (!spec.npm && !spec.cursor))) {
    return searchGrokFolders(grokBatch(folders), lines, win32 && acp && explicit ? 5 : 4);
  }
  const api = processes();
  // Platform, ACP, path type, saved status, extension presence and previous wrapper state.
  const flags = Uint8Array.of(Number(win32), Number(acp), explicit ? 2 : 1,
    Number(stored !== undefined), Number(!!stored && !!extname(stored)), wrapper);
  const iterator = folders[Symbol.iterator]();
  const first = iterator.next();
  if (first.done) return { wrapper: 0 };
  let row: ProbeFolder = first.value;
  let candidate = row.path;
  let result: LocateResult | undefined;
  let npmRoot: string | undefined;
  let launchers: Iterator<Launcher> | undefined;
  let rootShim = false;
  const paths = [candidate];
  const hit = api.searchExecutables(paths, flags, (action, trace) => {
    if (trace) {
      result ??= trace;
      pushLocateResult(lines, candidate, trace);
    }
    paths.length = 0;
    if (action === 1) {
      if (rootShim && npmRoot) pushLocateResult(lines, npmRoot, 'shim');
      npmRoot = undefined;
      launchers = undefined;
      const next = iterator.next();
      if (!next.done) {
        row = next.value;
        candidate = row.path;
        paths.push(candidate);
      }
      return paths;
    }
    if (action !== 4) {
      rootShim = action === 3;
      if (spec.cursor) {
        const launcher = cursorPath(row.folder);
        if (launcher) {
          candidate = launcher;
          paths.push(candidate);
        }
        return paths;
      }
      if (!spec.npm) return paths;
      const manifest = firstManifest(spec.npm.roots(row.folder, row.key));
      if (!manifest) return paths;
      npmRoot = manifest.slice(0, -MANIFEST.length);
      launchers = spec.npm.natives(npmRoot, manifest)[Symbol.iterator]();
    }
    const entry = launchers?.next();
    if (entry && !entry.done) {
      const value = entry.value;
      candidate = typeof value === 'string' ? value : value.candidate;
      paths.push(candidate);
      if (typeof value !== 'string') paths.push(value.bin);
    }
    return paths;
  });
  if (!hit.pick) return { result: result ?? hit.result, wrapper };
  if (hit.trace) pushLocateResult(lines, candidate, hit.result);
  return { binary: hit.real, candidate, npmRoot, wrapper };
}

/**
 * Resolve a selected path to an executable for both saved selections and validation before saving.
 * Resolve links here but save the original selection. For Windows shims (.cmd, .bat, .ps1 or extensionless npm shims),
 * find the actual file in the adjacent npm package using the same natives rules as automatic discovery.
 */
function resolveChosen(spec: LocateSpec, candidate: string, lines?: string[]): ChosenBinary {
  if (hostStyle.win32 && (spec.npm || spec.cursor)) {
    const picked = searchFolders(spec, [{ folder: dirname(candidate), path: candidate }], lines ?? [], false, candidate);
    if (picked.binary) return picked.npmRoot ? { binary: picked.binary, npmRoot: picked.npmRoot, result: 'found' }
      : { binary: picked.binary, result: 'found' };
    return { result: picked.result! };
  }
  const found = classifyExplicit(candidate, isAcpEngine(spec.engine));
  if (lines) pushLocateResult(lines, candidate, found.result);
  if (found.result === 'found' && found.real) return { binary: found.real, result: 'found' };
  return { result: found.result };
}

/** Resolve this engine's selected path using current discovery rules without changing global state. */
export function resolveChosenBinary(engine: EngineId, chosen: string): ChosenBinary {
  return resolveChosen(specFor(engine), chosen);
}

function searchedLine(official: number, pathCount: number, extra: number, shellNote = '', shellPart?: WireText): { text: string; parts: WireText[] } {
  const head = `공식 설치 위치 ${official}곳, PATH ${pathCount}곳`;
  let text = `찾아본 곳: ${head}`;
  const wires = [wire('wireSetup.locate.searched.head', { official }), wire('wireSetup.locate.searched.path', { count: pathCount })];
  if (extra) {
    text += `, 보충 ${extra}곳`;
    wires.push(wire('wireSetup.locate.searched.extra', { count: extra }));
  }
  if (shellNote) {
    text += `, ${shellNote}`;
    if (shellPart) wires.push(shellPart);
  }
  return { text, parts: wires };
}

type GrokWrapper = 'package' | 'shim';

function miss(spec: LocateSpec, searched: string, searchedI18n: WireText[], lines: string[], grok?: GrokWrapper): EngineChoice {
  if (grok === 'package') {
    return {
      detail: `npm으로 깐 grok이 아직 실행 파일을 풀지 않았어. ${searched}`,
      detailI18n: wire('wireSetup.locate.grokUnresolved'),
      explicitUnusable: false, hideInstall: false, searched, searchedI18n, lines,
    };
  }
  if (grok === 'shim') {
    return {
      detail: `grok 명령 셈만 찾았고 설치 상태는 확인하지 못했어. ${searched}`,
      detailI18n: wire('wireSetup.locate.grokShimOnly'),
      explicitUnusable: false, hideInstall: true, searched, searchedI18n, lines,
    };
  }
  return {
    detail: `실행 가능한 ${spec.label}${spec.engine === 'grok' ? '을' : '를'} 찾지 못했어. ${searched}`,
    detailI18n: wire('wireSetup.locate.miss', { label: spec.label }),
    explicitUnusable: false,
    hideInstall: false,
    searched,
    searchedI18n,
    lines,
  };
}

async function locate(spec: LocateSpec, env: NodeJS.ProcessEnv = process.env): Promise<EngineChoice> {
  return locateCandidate(spec, env);
}

function explicitFile(spec: LocateSpec, explicit: string, lines: string[]) {
  const candidate = !hostStyle.win32 && SIMPLE_FOLDER.test(explicit) ? explicit : resolve(explicit);
  const found = classifyExplicit(candidate, isAcpEngine(spec.engine));
  pushLocateResult(lines, candidate, found.result);
  return { candidate, binary: found.result === 'found' ? found.real : undefined };
}

function locateCandidate(spec: LocateSpec, env: NodeJS.ProcessEnv): EngineChoice | Promise<EngineChoice> {
  const explicit = env[spec.envName]?.trim();
  if (explicit) {
    const file = isAbsolute(explicit) || /[/\\]/.test(explicit);
    const lines: string[] = [];
    function* entries(raw: string) {
      const cursor = new PathCursor(raw);
      const name = explicit!;
      const suffix = name !== '.' && name !== '..' && !name.includes(':') ? sep + name : undefined;
      for (let folder = cursor.next(); folder !== undefined; folder = cursor.next()) {
        yield { folder, path: suffix && SIMPLE_FOLDER.test(folder) ? folder + suffix : join(folder, name) };
      }
    }
    let picked: Pick<FolderSearch, 'candidate' | 'binary'>;
    if (file) picked = explicitFile(spec, explicit, lines);
    else if (spec.grokNpm) {
      const raw = environmentPath(env);
      let batch = commandPaths?.raw === raw && commandPaths.name === explicit ? commandPaths.batch : undefined;
      if (!batch) {
        batch = grokBatch(entries(raw));
        if (raw.length + explicit.length <= SHELL_LIMIT) commandPaths = { raw, name: explicit, batch };
      }
      picked = searchGrokFolders(batch, lines, 3);
    } else picked = searchFolders(spec, entries(environmentPath(env)), lines, true);
    if (picked.binary) {
      return finish(spec, picked.binary, '찾아본 곳: 지정한 경로', [wire('wireSetup.locate.searched.env')], lines, 'env', picked.candidate);
    }
    const choice: EngineChoice = {
      detail: '지정한 실행 파일 경로를 쓸 수 없어.',
      detailI18n: wire('wireEngine.locate.envUnusable'),
      explicitUnusable: true,
      hideInstall: true,
      searched: '찾아본 곳: 지정한 경로',
      searchedI18n: [wire('wireSetup.locate.searched.env')],
      lines,
      source: 'env',
      chosenPath: explicit,
    };
    rememberEngineChoice(spec.engine, choice);
    return choice;
  }

  // Immediately after environment overrides, apply the same rules to the path saved in the UI. Stop if unusable
  // to avoid silently switching executables. Explain how to revert in the message.
  const stored = getEnginePath(spec.engine);
  if (stored) {
    const lines: string[] = [];
    const picked = resolveChosen(spec, stored, lines);
    if (picked.binary) {
      return finish(spec, picked.binary, '찾아본 곳: 저장한 경로', [wire('wireSetup.locate.searched.setting')],
        lines, 'setting', stored, picked.npmRoot);
    }
    const choice: EngineChoice = {
      detail: `저장한 실행 파일 경로를 쓸 수 없어(${stored}). 설정 › 엔진과 계정에서 자동으로 되돌리기를 누르면 자동으로 찾아.`,
      detailI18n: wire('wireEngine.locate.settingUnusable', { path: stored }),
      explicitUnusable: true,
      hideInstall: true,
      searched: '찾아본 곳: 저장한 경로',
      searchedI18n: [wire('wireSetup.locate.searched.setting')],
      lines,
      source: 'setting',
      chosenPath: stored,
    };
    rememberEngineChoice(spec.engine, choice);
    return choice;
  }

  return locateAutomatic(spec, env);
}

function locateAutomatic(spec: LocateSpec, env: NodeJS.ProcessEnv): EngineChoice | Promise<EngineChoice> {
  const win32 = hostStyle.win32;
  let seen = new Set<string>();
  let automaticSeen: ReadonlySet<string> | undefined;
  const lines: string[] = [];
  const windowsFolder = win32 && spec.windowsFolder?.();
  const officialCount = (spec.homeFolders?.length ?? 0) + Number(!!windowsFolder);
  const raw = environmentPath(env);
  let extraCount = 0;
  let absolute = true;
  function* unique(folders: Iterable<string>): Generator<ProbeFolder> {
    for (const folder of folders) {
      const full = !win32 && isAbsolute(folder);
      if (!full) absolute = false;
      const key = full && SIMPLE_FOLDER.test(folder) ? folder : folderKey(folder, win32);
      if (seen.has(key) || automaticSeen?.has(key)) continue;
      seen.add(key);
      const path = full ? key + (key === '/' ? spec.fileName : '/' + spec.fileName) : join(folder, spec.fileName);
      yield { folder, key, path, extra: extraCount > 0 };
    }
  }
  const home = spec.homeFolders ? homedir() : '';
  function* automatic() {
    if (spec.homeFolders) {
      for (const suffix of spec.homeFolders) yield join(home, suffix);
    }
    if (windowsFolder) yield windowsFolder;
    const cursor = new PathCursor(raw);
    for (let folder = cursor.next(); folder !== undefined; folder = cursor.next()) yield folder;
    const extras: string[] = [];
    if (win32) {
      const appData = env.APPDATA?.trim();
      const local = env.LOCALAPPDATA?.trim();
      if (appData && isAbsolute(appData)) extras.push(appDataNpmBin(hostStyle, appData));
      if (local && isAbsolute(local)) extras.push(wingetLinksDir(hostStyle, local));
    } else {
      for (const folder of systemBinFolders()) {
        if (!seen.has(folder)) extras.push(folder);
      }
    }
    extraCount = extras.length;
    yield* extras;
  }
  let picked: FolderSearch;
  let pathCount: number;
  if (spec.grokNpm && !win32) {
    let entry = grokPaths;
    if (!entry || entry.raw !== raw || entry.home !== home) {
      const batch = grokBatch(unique(automatic()));
      entry = { raw, home, batch, seen, extra: extraCount, count: PathCursor.count(raw) };
      grokPaths = absolute && raw.length <= SHELL_LIMIT ? entry : undefined;
    }
    picked = searchGrokFolders(entry.batch, lines, 0);
    pathCount = entry.count;
    extraCount = picked.binary && !picked.extra ? 0 : entry.extra;
    if (!picked.binary) {
      automaticSeen = entry.seen;
      if (seen === automaticSeen) seen = new Set();
    }
  } else {
    picked = searchFolders(spec, unique(automatic()), lines);
    if ((spec.grokNpm || (!spec.npm && !spec.cursor)) && picked.binary && !picked.extra) extraCount = 0;
    pathCount = PathCursor.count(raw);
  }
  const complete = (shell?: ShellCache): EngineChoice => {
    let shellFolders: string[] | undefined;
    let shellNote = '';
    let shellPart: WireText | undefined;
    if (shell && 'error' in shell) {
      shellNote = shell.error;
      shellPart = shell.part;
      pushLocateLine(lines, `로그인 셸 PATH — ${shell.error}`, shell.line);
    } else if (shell) {
      shellFolders = shell.folders;
      shellNote = `로그인 셸 PATH ${shell.folders.length}곳`;
      shellPart = wire('wireSetup.locate.searched.shellPath', { count: shell.folders.length });
      // Keep the earlier automatic discovery result if the shell yields no new candidates.
      const before = seen.size;
      const extra = searchFolders(spec, unique(shell.folders), lines, false, undefined, picked.wrapper);
      if (seen.size !== before) picked = extra;
    }
    const searched = searchedLine(officialCount, pathCount, extraCount, shellNote, shellPart);
    if (picked.binary) return finishAutomatic(spec, picked.binary, lines, picked.npmRoot, searched, shellFolders);
    const choice = miss(spec, searched.text, searched.parts, lines, picked.wrapper === 2 ? 'package' : picked.wrapper === 1 ? 'shim' : undefined);
    rememberEngineChoice(spec.engine, choice);
    return choice;
  };
  if (!picked.binary && shellCache) return complete(shellCache);
  if (!picked.binary && (process.platform === 'darwin' || process.platform === 'linux')) return readLoginShell().then(complete);
  return complete();
}

function finishAutomatic(
  spec: LocateSpec, binary: string, lines: string[], npmRoot: string | undefined,
  searched: ReturnType<typeof searchedLine>, shellFolders?: string[],
): EngineChoice {
  return finish(spec, binary, searched.text, searched.parts, lines, npmRoot ? 'npm' : 'other', undefined, npmRoot, shellFolders);
}

function finish(
  spec: LocateSpec, binary: string, searched: string, searchedI18n: WireText[], lines: string[],
  source: Exclude<EngineChoiceSource, 'standalone'>, chosenPath?: string, npmRoot?: string, shellFolders?: string[],
): EngineChoice {
  const choice: EngineChoice = {
    binary,
    detail: '',
    explicitUnusable: false,
    hideInstall: false,
    searched,
    searchedI18n,
    lines,
    source,
  };
  if (chosenPath) choice.chosenPath = chosenPath;
  choice.shellFolders = shellFolders;
  if (npmRoot && spec.npm?.codex) {
    choice.codexEnv = { CODEX_MANAGED_BY_NPM: '1', CODEX_MANAGED_PACKAGE_ROOT: npmRoot };
  }
  rememberEngineChoice(spec.engine, choice);
  return choice;
}

// Share only executable names and search rules. Check home, environment variables and files at call time.
const claudeSpec: LocateSpec = {
  engine: 'claude',
  envName: 'LAIR_NEXT_CLAUDE_BIN',
  fileName: hostStyle.win32 ? 'claude.exe' : 'claude',
  label: 'Claude Code',
  homeFolders: CLAUDE_FOLDERS,
  npm: {
    roots: claudeRoots,
    natives: root => [claudeNativeFile(hostStyle, root)],
  },
};

const grokSpec: LocateSpec = {
  engine: 'grok',
  envName: 'LAIR_NEXT_GROK_BIN',
  fileName: hostStyle.win32 ? 'grok.exe' : 'grok',
  label: 'grok',
  homeFolders: GROK_FOLDERS,
  grokNpm: true,
};

const agySpec: LocateSpec = {
  engine: 'agy',
  envName: 'LAIR_NEXT_AGY_BIN',
  fileName: hostStyle.win32 ? 'agy.exe' : 'agy',
  label: 'agy',
  homeFolders: hostStyle.win32 ? undefined : LOCAL_BIN,
  windowsFolder: () => join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'agy', 'bin'),
};

const codexArch = process.arch === 'arm64' ? 'arm64' : 'x64';
const codexSpec: LocateSpec = {
  engine: 'codex',
  envName: 'LAIR_NEXT_CODEX_BIN',
  fileName: 'codex',
  label: 'Codex',
  homeFolders: LOCAL_BIN,
  npm: {
    roots: codexRoots,
    natives: root => codexNativePaths(hostStyle, root, codexArch, process.platform),
    codex: true,
  },
};

export function locateClaude(env?: NodeJS.ProcessEnv): Promise<EngineChoice> {
  return locate(claudeSpec, env);
}

export function locateGrok(env?: NodeJS.ProcessEnv): Promise<EngineChoice> {
  return locate(grokSpec, env);
}

export function locateAgy(env?: NodeJS.ProcessEnv): Promise<EngineChoice> {
  return locate(agySpec, env);
}

export function locateCodex(env?: NodeJS.ProcessEnv): Promise<EngineChoice> {
  return locate(codexSpec, env);
}

const acpSpecs: Partial<Record<AcpEngineId, LocateSpec>> = {};

function specFor(engine: EngineId): LocateSpec {
  if (engine === 'claude') return claudeSpec;
  if (engine === 'codex') return codexSpec;
  if (engine === 'grok') return grokSpec;
  if (engine === 'agy') return agySpec;
  return acpSpecs[engine] ??= acpSpec(engine);
}

/** Also consider actual npm launchers for ACP engines (run via node on Windows). */
export function locateAcp(engine: AcpEngineId, env?: NodeJS.ProcessEnv): Promise<EngineChoice> {
  return locate(specFor(engine), env);
}

function cursorLauncher(folder: string): string | undefined {
  if (!isFile(join(folder, 'node.exe'))) return;
  const launcher = join(folder, 'index.js');
  return isFile(launcher) ? launcher : undefined;
}

function cursorPath(folder: string): string | undefined {
  if (!isFile(join(folder, 'cursor-agent.cmd'))) return;
  const current = cursorLauncher(folder);
  if (current) return current;
  const versions = join(folder, 'versions');
  let names: string[];
  try {
    names = readdirSync(versions, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
  } catch { return; }
  for (const slot of processes().cursorVersions(names)) {
    const path = cursorLauncher(join(versions, names[slot]));
    if (path) return path;
  }
}

function acpSpec(engine: AcpEngineId): LocateSpec {
  const command = engine === 'kiro' ? 'kiro-cli' : engine === 'cursor' ? 'cursor-agent' : engine;
  const spec: LocateSpec = {
    engine,
    envName: `LAIR_NEXT_${engine.toUpperCase()}_BIN`,
    fileName: process.platform === 'win32' ? `${command}.exe` : command,
    label: command,
    homeFolders: engine === 'kiro' || engine === 'cursor' ? LOCAL_BIN : undefined,
  };
  if (engine === 'cursor' && process.platform === 'win32') {
    spec.windowsFolder = () => {
      const local = process.env.LOCALAPPDATA;
      return local && isAbsolute(local) ? join(local, 'cursor-agent') : undefined;
    };
    // The official cursor-agent.cmd/.ps1 shims launch the local index.js or the newest version's index.js under versions.
    spec.cursor = true;
  }
  if (engine !== 'kiro' && engine !== 'cursor') {
    spec.npm = {
      roots: acpRoots[engine],
      natives(root, manifest) {
        try {
          const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as { bin?: string | Record<string, string> };
          const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.[command];
          return typeof bin === 'string' ? [{ candidate: join(root, bin), bin }] : [];
        } catch { return []; }
      },
    };
  }
  return spec;
}
