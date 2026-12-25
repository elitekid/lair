// Locate engine executables.
// Search order: explicit environment path, path saved in the UI, official install location,
// executable then actual npm file per PATH directory, fallbacks (Windows AppData and WinGet, both macOS Homebrew directories), then macOS login shell PATH.
// An unusable explicit or saved path stops discovery. Read the login shell PATH only as a last resort and retain it with the result if successful.
import { spawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute } from 'node:path';
import { LOCATE_RESULTS, locateReply, type LoFound } from './process-native-locates';
import { type AcpEngineId, type EngineId } from '../shared/contracts';
import { wire, WireError, type WireText } from '../shared/i18n/wire';
import {
  clearEngineChoices, forgetEngineChoice, interpreterMissing, pushLocateLine, pushLocateResult, rememberEngineChoice, rememberInterpreterPrefix,
  type EngineChoice, type EngineChoiceSource, type LocateResult,
} from './engine-choice';
import { processes } from './process-native';
import { getEnginePath } from './engine-paths';
import { enginePathKey, HOMEBREW_BIN, LOCAL_BIN } from './engine-path';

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
      let folders: string[];
      try { folders = processes().locateShellFolders(raw); }
      catch { finish(failed()); return; }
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

interface LocateSpec {
  engine: EngineId;
  envName: string;
  label: string;
}

export interface ChosenBinary {
  /** Resolved executable, absent if unusable. */
  binary?: string;
  /** Package root when a Windows shim resolves to an npm package. */
  npmRoot?: string;
  /** Reason for rejecting a candidate, using LocateResult codes. */
  result: LocateResult;
}

/** shell: 0 stops before the login shell PATH, 1 searches only it, 2 searches everything at once. */
function find(engine: EngineId, stored: string, env?: NodeJS.ProcessEnv, explicit = '', shell: 0 | 1 | 2 = 0, folders: readonly string[] = [], wrapper = 0): LoFound {
  // A fixed path needs neither PATH nor the install folders.
  const fixed = !env || isAbsolute(explicit.trim() || stored);
  let query = `${env ? 0 : 1}${shell}${wrapper}\0${engine}\0${explicit}\0${stored}\0${fixed ? '' : homedir()}\0${HOMEBREW_BIN}\0${LOCAL_BIN}\0${process.platform}\0${process.arch}`;
  if (process.platform === 'win32') query += `\0${env?.LOCALAPPDATA ?? ''}\0${env?.APPDATA ?? ''}\0${process.env.LOCALAPPDATA ?? ''}`;
  else if (folders.length) query += `\0\0\0\0${folders.join('\0')}`;
  return locateReply(processes().engineFind(query, fixed ? '' : env[enginePathKey(env)] ?? ''));
}

function diagnostics(lines: string[], found: LoFound): void {
  for (let i = 0; i < found.lines.length; i++) pushLocateResult(lines, found.lines[i].slice(1), LOCATE_RESULTS[+found.lines[i][0]]);
}

export function resolveChosenBinary(engine: EngineId, chosen: string): ChosenBinary {
  const { result, binary, npmRoot } = find(engine, chosen);
  if (!binary) return { result };
  return npmRoot ? { binary, npmRoot, result } : { binary, result };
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
  // A shell PATH already read is searched in the same call.
  const known = shellCache && 'folders' in shellCache ? shellCache.folders : undefined;
  let picked = find(spec.engine, getEnginePath(spec.engine) ?? '', env, env[spec.envName], known ? 2 : 0, known);
  const lines: string[] = [];
  diagnostics(lines, picked);
  if (picked.source === 'env') {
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
      chosenPath: picked.candidate,
    };
    rememberEngineChoice(spec.engine, choice);
    return choice;
  }

  if (picked.source === 'setting') {
    const stored = picked.candidate;
    if (picked.binary) {
      return finish(spec, picked.binary, '찾아본 곳: 저장한 경로', [wire('wireSetup.locate.searched.setting')],
        lines, 'setting', stored, picked.npmRoot || undefined);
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

  const { official, pathCount, extra } = picked;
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
      if (!picked.shell) {
        picked = find(spec.engine, '', env, '', 1, shellFolders, picked.wrapper);
        diagnostics(lines, picked);
      }
    }
    const searched = searchedLine(official, pathCount, extra, shellNote, shellPart);
    if (picked.binary) return finishAutomatic(spec, picked.binary, lines, picked.npmRoot || undefined, searched, shellFolders);
    const choice = miss(spec, searched.text, searched.parts, lines, picked.wrapper === 2 ? 'package' : picked.wrapper === 1 ? 'shim' : undefined);
    rememberEngineChoice(spec.engine, choice);
    return choice;
  };
  if (picked.shell || (!picked.binary && shellCache)) return complete(shellCache);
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
  if (npmRoot && spec.engine === 'codex') {
    choice.codexEnv = { CODEX_MANAGED_BY_NPM: '1', CODEX_MANAGED_PACKAGE_ROOT: npmRoot };
  }
  rememberEngineChoice(spec.engine, choice);
  return choice;
}

const claudeSpec: LocateSpec = { engine: 'claude', envName: 'LAIR_NEXT_CLAUDE_BIN', label: 'Claude Code' };
const grokSpec: LocateSpec = { engine: 'grok', envName: 'LAIR_NEXT_GROK_BIN', label: 'grok' };
const agySpec: LocateSpec = { engine: 'agy', envName: 'LAIR_NEXT_AGY_BIN', label: 'agy' };
const codexSpec: LocateSpec = { engine: 'codex', envName: 'LAIR_NEXT_CODEX_BIN', label: 'Codex' };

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

export function locateAcp(engine: AcpEngineId, env?: NodeJS.ProcessEnv): Promise<EngineChoice> {
  const spec = acpSpecs[engine] ??= {
    engine,
    envName: `LAIR_NEXT_${engine.toUpperCase()}_BIN`,
    label: engine === 'kiro' ? 'kiro-cli' : engine === 'cursor' ? 'cursor-agent' : engine,
  };
  return locate(spec, env);
}
