// The changes view lists Git changes under the open folder, reads both sides of a file diff and handles
// staging, unstaging and reverting files or hunks. Use installed Git without bundling it. Disable optional locks for reads.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { ChangeEntry, ChangeGroup, ChangesAction, ChangesList, GitFailureCode, HistoryAction, ChangesResult, ChangeView, GitBadge, GitRemoteStatus } from '../shared/contracts.js';
import { isBroadRoot } from './broad-scope.js';
import { withEngineFolders } from './engine-path.js';
import { wire, WireError, type WireKey, type WireText } from '../shared/i18n/wire.js';
import { badgeUnpushed, gitConfig, readBranchRefs, resolvePushTarget, syncSummary, upstreamOf } from './git-history.js';
import { GitRefCache } from './git-ref-cache.js';
import { abortError, snapshotValidNative } from './checkpoint-native.js';

/** Reads for the changes panel and Git badges. Use only while synchronously checking and closing shared path components. */
export function isChangesPanelRead(kind: string): boolean {
  return kind === 'list' || kind === 'list-marks' || kind === 'check-ignored'
    || kind === 'read' || kind === 'locate' || kind === 'read-remote' || kind === 'read-badge';
}

const TEXT_LIMIT = 2 * 1024 * 1024;
/** Shared notice for operations outside repositories. */
const NOT_REPO = 'Git 저장소가 아닌 폴더야.';
const LIST_LIMIT = 500;
/** Higher tree listing limit than the changes view because line counts are skipped. */
const MARKS_LIMIT = 5000;
/** Bound both size and count when counting lines in new untracked files to keep listings cheap. */
const COUNT_LIMIT = 256 * 1024;
const COUNT_FILES = 200;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
/** Inherited Git variables that could redirect to another repository. */
const GIT_ENV_DROP = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_CEILING_DIRECTORIES'];
/** Let Git for Windows open and create paths beyond 260 characters. Apply only to app invocations without changing user settings. Other Git builds ignore this option. */
export const GIT_LONG_PATHS: readonly string[] = ['-c', 'core.longpaths=true'];

/** Map the first git diff --name-status character to a change type. Use --no-renames to get deletions and additions. */
export const NAME_STATUS_KIND: Readonly<Record<string, 'added' | 'deleted' | 'modified'>> = { A: 'added', D: 'deleted', M: 'modified', T: 'modified' };

/** Write working files as in the instruction editor, checking versions and using same-directory temp files while preserving permissions, BOM and CRLF. */
export interface ChangeFileWriter { writeText(path: string, version: string, text: string): Promise<{ conflict: boolean; version?: string }> }

interface GitResult { code: number; stdout: Buffer; stderr: string; overflow: boolean; timedOut?: boolean }
interface RepoInfo { top: string; head: boolean; headOid?: string; branch?: string; folderRel: string }
interface IndexEntry { mode: string; sha: string; stage: number }
interface WorkFile { exists: boolean; link?: boolean; other?: boolean; size?: number; bytes?: Buffer }

let located: { path: string | null; at: number } | null = null;

function executable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (process.platform !== 'win32') accessSync(file, constants.X_OK);
    return true;
  } catch { return false; }
}

function developerTools(): Promise<boolean> {
  return new Promise(done => execFile('/usr/bin/xcode-select', ['-p'], { timeout: 5000 },
    (error, stdout) => done(!error && existsSync(String(stdout).trim()))));
}

/** Clear discovery cache so the Git settings page can recheck after installation without restarting the app. */
export function clearGitLocated(): void { located = null; }

/** Find installed Git. Use macOS /usr/bin/git only with developer tools present to avoid an install prompt. Retry after 30 seconds if missing. */
export async function findGit(): Promise<string | null> {
  if (located && (located.path || Date.now() - located.at < 30_000)) return located.path;
  const env = withEngineFolders(process.env);
  const key = Object.keys(env).find(name => name.toUpperCase() === 'PATH') ?? 'PATH';
  const folders = (env[key] ?? '').split(delimiter).filter(Boolean);
  if (process.platform === 'win32') {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs')]) {
      if (base) folders.push(join(base, 'Git', 'cmd'));
    }
  }
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  let found: string | null = null;
  for (const folder of folders) {
    const file = join(folder, name);
    if (!executable(file)) continue;
    if (process.platform === 'darwin' && file === '/usr/bin/git' && !await developerTools()) continue;
    found = file;
    break;
  }
  located = { path: found, at: Date.now() };
  return found;
}

/** literal treats filename characters like * and ? literally. Disable it for check-ignore, which rejects this setting. */
export function gitEnvironment(literal: boolean): NodeJS.ProcessEnv {
  const env = { ...withEngineFolders(process.env) };
  for (const key of GIT_ENV_DROP) delete env[key];
  return { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: literal ? '1' : '0', LC_ALL: 'C', LANGUAGE: 'C' };
}

// Defined in checkpoint-native. Importing from path-compare here would create a cycle because it uses that module.
export { abortError };

/**
 * timeoutMs defaults to 30 seconds. Set tail to keep the last specified number of error characters for commit hooks and pushes. env adds variables.
 * An already aborted signal fails with abortError before spawning Git. Mid-run abort uses timeout cleanup (terminate child and clean up pipes) then fails with abortError.
 * Preserve timedOut semantics. Always detach the abort listener on completion.
 */
function runGit(git: string, cwd: string, args: string[],
  options: { input?: Buffer; output?: Buffer; limit?: number; literal?: boolean; timeoutMs?: number; tail?: number; env?: Record<string, string>; signal?: AbortSignal } = {}): Promise<GitResult> {
  const signal = options.signal;
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(git, [...GIT_LONG_PATHS, '-c', 'core.quotepath=false', '-c', 'color.ui=false', '--no-pager', ...args],
      { cwd, env: { ...gitEnvironment(options.literal ?? true), ...options.env }, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    // Fill caller-provided storage as soon as known-size checkpoint content arrives.
    const output = options.output;
    const limit = output?.length ?? options.limit ?? 8 * 1024 * 1024;
    let size = 0;
    let stderr = '';
    let overflow = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let grace: NodeJS.Timeout | undefined;
    // Keep the actual Git exit code from 'exit' even if the wait expires before 'close'.
    let exitCode: number | null = null;
    const onAbort = (): void => {
      if (settled) return;
      aborted = true;
      child.kill();
      release(true);
    };
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (grace) clearTimeout(grace);
      signal?.removeEventListener('abort', onAbort);
      if (aborted && signal) { rejectPromise(abortError(signal)); return; }
      resolvePromise({ code: code ?? -1, stdout: output ? output.subarray(0, size) : Buffer.concat(chunks), stderr, overflow, ...(timedOut ? { timedOut } : {}) });
    };
    // Hook descendants may hold output pipes open. Close the pipes, wait briefly and return a timeout without waiting indefinitely for 'close'.
    const release = (destroyNow: boolean): void => {
      if (destroyNow) { child.stdout.destroy(); child.stderr.destroy(); }
      if (!grace) grace = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish(timedOut ? null : exitCode); }, 2_000);
    };
    const timer = setTimeout(() => { timedOut = true; child.kill(); release(true); }, options.timeoutMs ?? 30_000);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled || overflow) return;
      if (size + chunk.length > limit) { overflow = true; child.kill(); return; }
      if (output) chunk.copy(output, size);
      else chunks.push(chunk);
      size += chunk.length;
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (options.tail) stderr = (stderr + chunk.toString('utf8')).slice(-options.tail).replace(/^[\uDC00-\uDFFF]/, '');
      else if (stderr.length < 4000) stderr += chunk.toString('utf8');
    });
    child.stdin.on('error', () => undefined);
    child.on('error', error => { if (settled) return; settled = true; clearTimeout(timer); if (grace) clearTimeout(grace); signal?.removeEventListener('abort', onAbort); rejectPromise(error); });
    child.on('exit', code => { exitCode = code; if (!settled) release(false); });
    child.on('close', code => finish(code));
    child.stdin.end(options.input);
  });
}

/**
 * Worktree management uses runGit above for discovery, environment cleanup, argument arrays and timeouts.
 * Throw if Git is missing. Return decoded UTF-8 text.
 */
export async function gitRun(cwd: string, args: string[], timeoutMs = 30_000, signal?: AbortSignal): Promise<{ code: number; out: string; err: string; timedOut: boolean }> {
  signal?.throwIfAborted();
  const git = await findGit();
  if (!git) throw new WireError(wire('wireWork.git.missing'), 'Git 을 찾을 수 없어. Git 을 설치한 뒤 다시 해 줘.');
  const result = await runGit(git, cwd, args, { timeoutMs, signal });
  return { code: result.code, out: result.stdout.toString('utf8'), err: result.stderr, timedOut: result.timedOut === true };
}

/**
 * The hidden checkpoint repository uses the same discovery, environment cleanup, argument arrays and timeouts as gitRun.
 * Accept extra environment variables (e.g. GIT_INDEX_FILE) and stdin. Return raw bytes. overflow indicates truncation at limit.
 */
export async function gitRunBytes(cwd: string, args: string[],
  options: { timeoutMs?: number; env?: Record<string, string>; input?: Buffer; output?: Buffer; limit?: number; literal?: boolean; signal?: AbortSignal } = {})
  : Promise<{ code: number; stdout: Buffer; err: string; timedOut: boolean; overflow: boolean }> {
  options.signal?.throwIfAborted();
  const git = await findGit();
  if (!git) throw new WireError(wire('wireWork.git.missing'), 'Git 을 찾을 수 없어. Git 을 설치한 뒤 다시 해 줘.');
  const result = await runGit(git, cwd, args, { timeoutMs: options.timeoutMs, env: options.env, input: options.input, output: options.output, limit: options.limit, literal: options.literal, signal: options.signal });
  return { code: result.code, stdout: result.stdout, err: result.stderr, timedOut: result.timedOut === true, overflow: result.overflow };
}

/** Batch rule checks only for concurrent paths in the same repository. Fall back to individual checks if inconclusive. */
export async function ignoredPathsByTop(top: string, paths: ReadonlySet<string>): Promise<Set<string> | null> {
  if (paths.size < 2) return null;
  try {
    const input = Buffer.from([...paths].join('\0') + '\0');
    const rule = await gitRunBytes(top, ['check-ignore', '--no-index', '-z', '--stdin'], { input, timeoutMs: 8000, literal: false });
    if (rule.timedOut || rule.overflow) return null;
    if (rule.code === 1 && !rule.stdout.length) return new Set();
    if (rule.code !== 0 || !rule.stdout.length || rule.stdout.at(-1) !== 0) return null;
    const matches = new Set(rule.stdout.toString('utf8').slice(0, -1).split('\0'));
    for (const path of matches) if (!paths.has(path)) return null;
    return matches;
  } catch { return null; }
}

/** True only when root ignore rules cover the path and no files below it are tracked. Force-added files (git add -f) keep worktree copies and checkpoints rooted at the repository and yield false. Return 'error' for failures, timeouts and exceptions to avoid caching transient failures as decisions. Disable literal for check-ignore. Use --no-index only to test rules because even one tracked file under an ignored folder normally yields exit 1 (not ignored). Check tracking separately via ls-files --cached. */
export async function ignoredByTopResult(top: string, rel: string, matches?: ReadonlySet<string> | null): Promise<boolean | 'error'> {
  try {
    if (matches) {
      if (!matches.has(rel)) return false;
    } else {
      const rule = await gitRunBytes(top, ['check-ignore', '-q', '--no-index', '--', rel], { timeoutMs: 8000, literal: false });
      if (rule.timedOut) return 'error';
      if (rule.code === 1) return false;
      if (rule.code !== 0) return 'error';
    }
    const tracked = await gitRunBytes(top, ['ls-files', '--cached', '-z', '--', rel], { timeoutMs: 8000, limit: 4096 });
    if (tracked.timedOut || tracked.code !== 0) return 'error';
    if (tracked.overflow) return false;
    return tracked.stdout.length === 0;
  } catch { return 'error'; }
}

/** Boolean view of ignoredByTopResult. Preserve false for failures, timeouts and exceptions. */
export async function ignoredByTop(top: string, rel: string): Promise<boolean> {
  return (await ignoredByTopResult(top, rel)) === true;
}

/** Explain commit failure and append the Git output tail verbatim. */
function commitFailure(result: GitResult): { reason: string; reasonI18n: WireText; output: string } {
  const output = result.stderr.trim();
  if (result.timedOut) return { reason: '커밋이 2분 안에 끝나지 않아 멈췄어. 커밋 훅이 오래 걸리거나 입력을 기다리는지 터미널에서 확인해 줘.', reasonI18n: wire('wireWork.git.commit.timeout'), output };
  if (/Please tell me who you are|Author identity unknown|empty ident/i.test(output)) {
    return { reason: 'Git 사용자 이름·이메일이 없어 커밋하지 못했어. 터미널에서 git config --global user.name과 user.email을 정해 줘.', reasonI18n: wire('wireWork.git.commit.noIdentity'), output };
  }
  if (/gpg failed|failed to sign|error: cannot run gpg/i.test(output)) return { reason: '커밋 서명(GPG)을 하지 못해 커밋하지 못했어. 터미널에서 서명 설정을 확인해 줘.', reasonI18n: wire('wireWork.git.commit.gpg'), output };
  if (/unmerged files|Committing is not possible/i.test(output)) return { reason: '충돌이 풀리지 않은 파일이 있어 커밋하지 못했어.', reasonI18n: wire('wireWork.git.commit.unmerged'), output };
  if (/index\.lock/.test(output)) return { reason: '다른 Git 작업이 도는 중이야(index.lock). 끝난 뒤 다시 해 줘.', reasonI18n: wire('wireWork.git.indexLock'), output };
  return { reason: '커밋하지 못했어. 커밋 훅이 막았거나 Git이 거절했어. 아래 출력을 봐 줘.', reasonI18n: wire('wireWork.git.commit.failed'), output };
}

/** Return a push failure reason and a terminal retry command. */
export function pushFailure(result: GitResult, command: string): { reason: string; reasonI18n: WireText; output: string; terminalCommand?: string } {
  const output = result.stderr.trim();
  if (result.timedOut) return { reason: '푸시가 90초 안에 끝나지 않아 멈췄어. 네트워크나 인증을 터미널에서 확인해 줘.', reasonI18n: wire('wireWork.git.push.timeout'), output, terminalCommand: command };
  if (/\[rejected\]|non-fast-forward|fetch first|Updates were rejected/i.test(output)) {
    return { reason: '원격에 이 컴퓨터에 없는 커밋이 있어 푸시하지 않았어. 먼저 받아 와(git pull) 합친 뒤 다시 푸시해 줘.', reasonI18n: wire('wireWork.git.push.rejected'), output, terminalCommand: 'git pull' };
  }
  if (/Permission denied|Authentication failed|could not read (Username|Password)|terminal prompts disabled|Host key verification failed|publickey|403|401/i.test(output)) {
    return { reason: '인증이 필요해 푸시하지 못했어. 터미널에서 푸시하면 암호·로그인·호스트 확인을 받을 수 있어.', reasonI18n: wire('wireWork.git.push.auth'), output, terminalCommand: command };
  }
  if (/Could not resolve host|unable to access|Connection refused|Connection timed out|Network is unreachable|Could not read from remote repository/i.test(output)) {
    return { reason: '원격 저장소에 연결하지 못했어. 주소와 네트워크를 확인해 줘.', reasonI18n: wire('wireWork.git.push.network'), output, terminalCommand: command };
  }
  return { reason: '푸시하지 못했어. 아래 출력을 봐 줘.', reasonI18n: wire('wireWork.git.push.failed'), output, terminalCommand: command };
}

/** Keep app fetch results in memory per common Git directory until restart. */
const lastFetches = new Map<string, { at: number; ok: boolean; code?: GitFailureCode }>();

/** Strip URL user info (scheme://user[:secret]@host to scheme://host), including in Git output. Preserve scp syntax (git@host:path). */
export function stripUserInfo(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/]*@/gi, '$1');
}

/** Classify remote failures. The UI chooses text by code. */
function remoteFailureCode(result: GitResult): GitFailureCode {
  const output = result.stderr;
  if (result.timedOut) return 'timeout';
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(output)) return 'host-key';
  if (/Permission denied|Authentication failed|could not read (Username|Password)|terminal prompts disabled|publickey|\b40[13]\b/i.test(output)) return 'auth';
  if (/\[rejected\]|non-fast-forward|fetch first|Updates were rejected/i.test(output)) return 'rejected-non-ff';
  if (/Could not resolve host|unable to access|Connection (refused|timed out|reset)|Network is unreachable|Could not read from remote repository|does not appear to be a git repository|unable to connect/i.test(output)) return 'network';
  return 'other';
}

/** Failure category and last 2,000 characters of Git output with user info removed. */
function gitFailure(code: GitFailureCode, stderr = ''): ChangesResult {
  return { gitFailure: { code, output: stripUserInfo(stderr.trim()).slice(-2000).replace(/^[\uDC00-\uDFFF]/, '') } };
}

/** Callers supply per-operation failure keys explicitly. Use detail ({detail}) with an external Git first line, otherwise code ({code}). */
const PROBLEM = {
  repo: { detail: 'wireWork.git.problem.repo', code: 'wireWork.git.problem.repoCode' },
  list: { detail: 'wireWork.git.problem.list', code: 'wireWork.git.problem.listCode' },
  staged: { detail: 'wireWork.git.problem.staged', code: 'wireWork.git.problem.stagedCode' },
  badge: { detail: 'wireWork.git.problem.badge', code: 'wireWork.git.problem.badgeCode' },
  status: { detail: 'wireWork.git.problem.status', code: 'wireWork.git.problem.statusCode' },
  incoming: { detail: 'wireWork.git.problem.incoming', code: 'wireWork.git.problem.incomingCode' },
  ancestor: { detail: 'wireWork.git.problem.ancestor', code: 'wireWork.git.problem.ancestorCode' },
  ignore: { detail: 'wireWork.git.problem.ignore', code: 'wireWork.git.problem.ignoreCode' },
  index: { detail: 'wireWork.git.problem.index', code: 'wireWork.git.problem.indexCode' },
  head: { detail: 'wireWork.git.problem.head', code: 'wireWork.git.problem.headCode' },
  content: { detail: 'wireWork.git.problem.content', code: 'wireWork.git.problem.contentCode' },
  hash: { detail: 'wireWork.git.problem.hash', code: 'wireWork.git.problem.hashCode' },
  restage: { detail: 'wireWork.git.problem.restage', code: 'wireWork.git.problem.restageCode' },
  stageAll: { detail: 'wireWork.git.problem.stageAll', code: 'wireWork.git.problem.stageAllCode' },
  unstageAll: { detail: 'wireWork.git.problem.unstageAll', code: 'wireWork.git.problem.unstageAllCode' },
  stage: { detail: 'wireWork.git.problem.stage', code: 'wireWork.git.problem.stageCode' },
  unstage: { detail: 'wireWork.git.problem.unstage', code: 'wireWork.git.problem.unstageCode' },
  revert: { detail: 'wireWork.git.problem.revert', code: 'wireWork.git.problem.revertCode' },
} as const satisfies Record<string, { detail: WireKey; code: WireKey }>;

function gitProblem(result: GitResult, action: string, keys: { detail: WireKey; code: WireKey }): Error {
  const text = result.stderr.trim();
  if (/index\.lock/.test(text)) return new WireError(wire('wireWork.git.indexLock'), '다른 Git 작업이 도는 중이야(index.lock). 끝난 뒤 다시 해 줘.');
  if (/dubious ownership/i.test(text)) return new WireError(wire('wireWork.git.dubiousOwner'), '다른 사용자 소유 저장소라 Git이 거절했어(safe.directory 설정이 필요해).');
  const line = text.split('\n').find(item => item.trim());
  const first = line ?? `종료 코드 ${result.code}`;
  const i18n: WireText = line !== undefined ? { key: keys.detail, args: { detail: line.slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') } } : { key: keys.code, args: { code: result.code } };
  return new WireError(i18n, `${action}하지 못했어. Git: ${first.slice(0, 300).replace(/[\uD800-\uDBFF]$/, '')}`);
}

/** Batch by count and, with weigh and maxWeight, total weight. Give oversized items their own batch. Never emit empty batches. */
function chunked<T>(list: T[], size = 100, weigh?: (item: T) => number, maxWeight = Infinity): T[][] {
  const parts: T[][] = [];
  let part: T[] = [];
  let weight = 0;
  for (const item of list) {
    const w = weigh ? weigh(item) : 0;
    if (part.length && (part.length >= size || weight + w > maxWeight)) {
      parts.push(part);
      part = [];
      weight = 0;
    }
    part.push(item);
    weight += w;
  }
  if (part.length) parts.push(part);
  return parts;
}

/** Limit Git batches to 100 paths and about 20,000 characters to stay within the Windows 32,767-character command line limit. */
function chunkedPaths(paths: string[]): string[][] {
  return chunked(paths, 100, path => path.length + 1, 20000);
}

/** Content version using the instruction editor's sha256. */
function fileVersion(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }

/** Return BOM-free text and line ending style only for UTF-8 text. Like Git, treat NUL in the first 8000 bytes as binary. */
function decode(bytes: Buffer): { text: string; eol: 'lf' | 'crlf' | 'mixed' | 'none' } | undefined {
  if (bytes.subarray(0, 8000).includes(0)) return undefined;
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return undefined; }
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/(^|[^\r])\n/g) ?? []).length;
  const cr = /\r(?!\n)/.test(text);
  return { text, eol: cr || (crlf && lf) ? 'mixed' : crlf ? 'crlf' : lf ? 'lf' : 'none' };
}

/** Restore original BOM and CRLF conventions to LF text from the editor. */
function encodeLike(before: Buffer, text: string): Buffer {
  const decoded = decode(before);
  const body = Buffer.from(decoded?.eol === 'crlf' ? text.replace(/\r?\n/g, '\r\n') : text, 'utf8');
  return before.subarray(0, 3).equals(BOM) ? Buffer.concat([BOM, body]) : body;
}

function splitFields(line: string, count: number): string[] {
  const fields: string[] = [];
  let rest = line;
  for (let i = 0; i < count - 1; i++) {
    const at = rest.indexOf(' ');
    if (at < 0) break;
    fields.push(rest.slice(0, at));
    rest = rest.slice(at + 1);
  }
  fields.push(rest);
  return fields;
}

function numstat(result: GitResult): Map<string, { added?: number; removed?: number; binary?: boolean }> {
  const stats = new Map<string, { added?: number; removed?: number; binary?: boolean }>();
  const records = result.stdout.toString('utf8').split('\0');
  for (let i = 0; i < records.length; i++) {
    // Renames have separate NUL-delimited old and new paths after "n\tn\t". Attach the combined line counts to the new path.
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(records[i]);
    if (!match) continue;
    let path = match[3];
    if (!path) { path = records[i + 2] ?? ''; i += 2; }
    if (path) stats.set(path, match[1] === '-' ? { binary: true } : { added: Number(match[1]), removed: Number(match[2]) });
  }
  return stats;
}

async function readWork(abs: string): Promise<WorkFile> {
  const info = await lstat(abs).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined; throw error; });
  if (!info) return { exists: false };
  if (info.isSymbolicLink()) return { exists: true, link: true };
  if (!info.isFile()) return { exists: true, other: true };
  if (info.size > TEXT_LIMIT) return { exists: true, size: info.size };
  const bytes = await readFile(abs);
  return { exists: true, size: bytes.length, bytes };
}

/** Operations modifying repositories or working files. Clear shared rename data on completion. */
const CHANGING_KINDS: ReadonlySet<string> = new Set(['commit', 'push', 'fetch', 'pull', 'stage-file', 'stage-files', 'unstage-file', 'unstage-all', 'stage-all',
  'revert-file', 'write-index', 'write-file']);

export class GitChanges {
  private readonly repos = new Map<string, { info: RepoInfo | null; at: number }>();
  private readonly refs: GitRefCache;
  /** Rename table shared by diff reads per repository and folder. Clear at the start and end of mutations. */
  private readonly renames = new Map<string, { pairs: Promise<Map<string, string>> }>();

  constructor(private readonly writer: ChangeFileWriter, refsChanged?: () => void) {
    this.refs = new GitRefCache(refsChanged);
  }

  /** The executor verified that folder is a real path inside the app workspace. */
  /** git-history.ts handles history reads (HistoryAction) separately. */
  async handle(action: Exclude<ChangesAction, HistoryAction>, folder: string): Promise<ChangesResult> {
    if (!CHANGING_KINDS.has(action.kind)) return this.dispatch(action, folder);
    // Force fresh reads by clearing shared rename data before and after mutations, even on failure.
    this.dropRenames();
    try { return await this.dispatch(action, folder); } finally {
      this.dropRenames();
      if (action.kind === 'commit' || action.kind === 'push' || action.kind === 'fetch' || action.kind === 'pull') this.refs.invalidate(folder);
    }
  }

  private async dispatch(action: Exclude<ChangesAction, HistoryAction>, folder: string): Promise<ChangesResult> {
    if (action.kind === 'list') return { list: await this.list(folder) };
    if (action.kind === 'list-marks') return { list: await this.listMarks(folder) };
    if (action.kind === 'check-ignored') return { ignored: await this.checkIgnored(folder, action.paths) };
    if (action.kind === 'read-remote') {
      const light = action.light === true;
      return { remote: await (action.reuse === undefined ? this.readRemote(folder, light)
        : this.refs.remote(folder, light, !action.reuse, () => this.refLayout(folder), () => this.readRemote(folder, light))) };
    }
    if (action.kind === 'read-badge') {
      return { badge: await (action.reuse === undefined ? this.readBadge(folder)
        : this.refs.badge(folder, !action.reuse, () => this.refLayout(folder), () => this.readBadge(folder))) };
    }
    const git = await findGit();
    if (!git) throw new WireError(wire('wireWork.git.changesNoGit'), 'Git이 없어서 변경을 다루지 못해. Git을 설치한 뒤 다시 열어 줘.');
    if (action.kind === 'commit') return this.commit(git, folder, action.message);
    if (action.kind === 'push') return action.target ? this.pushTarget(git, folder, action.target) : this.push(git, folder);
    if (action.kind === 'fetch') return this.fetch(git, folder);
    if (action.kind === 'pull') return this.pull(git, folder, action.expect);
    if (action.kind === 'stage-all' || action.kind === 'unstage-all') return this.stageAll(git, folder, action.kind === 'stage-all', action.kind === 'stage-all' ? action.versions : undefined);
    if (action.kind === 'stage-files') return this.stageFiles(git, folder, action.paths, action.versions);
    const repo = await this.repo(git, folder, action.kind === 'read' || action.kind === 'locate');
    if (!repo) throw new WireError(wire('wireWork.git.notRepo'), NOT_REPO);
    const target = this.target(repo, folder, action.path);
    switch (action.kind) {
      case 'locate': return { abs: target.abs };
      case 'read': return { view: await this.read(git, repo, target, action.group, action.versionsOnly) };
      case 'write-index': return this.writeIndex(git, repo, target, action.text, action.version);
      case 'write-file': return this.writeFile(git, repo, folder, target, action.text, action.version);
      case 'stage-file': return this.stageFile(git, repo, folder, target, action.version);
      case 'unstage-file': return this.unstageFile(git, repo, folder, target);
      case 'revert-file': return this.revertFile(git, repo, folder, target);
    }
  }

  /** Reuse repository info for same-folder lists and reads for five seconds. Always refresh before mutations. */
  private async repo(git: string, folder: string, cached = true): Promise<RepoInfo | null> {
    const known = this.repos.get(folder);
    if (cached && known && Date.now() - known.at < 5000) return known.info;
    const info = await this.readRepo(git, folder);
    this.repos.set(folder, { info, at: Date.now() });
    return info;
  }

  private async readRepo(git: string, folder: string): Promise<RepoInfo | null> {
    // For ordinary repositories with commits, read root, worktree membership, HEAD ID and symbolic name ('HEAD' if detached) in one Git call. Otherwise fall back below.
    const quick = await runGit(git, folder, ['rev-parse', '--show-toplevel', '--is-inside-work-tree', 'HEAD', '--symbolic-full-name', 'HEAD']);
    const lines = quick.code === 0 ? quick.stdout.toString('utf8').split('\n') : [];
    const [quickTop, quickInside, quickOid, quickRef] = lines;
    if (lines.length === 5 && lines[4] === '' && quickTop && quickInside === 'true' && quickOid && /^[0-9a-f]{40,64}$/.test(quickOid)
      && quickRef && (quickRef === 'HEAD' || quickRef.startsWith('refs/heads/'))) {
      const top = await realpath(quickTop);
      const folderRel = relative(top, folder).split(sep).join('/');
      if (folderRel.startsWith('..') || isAbsolute(folderRel)) return null;
      const name = quickRef === 'HEAD' ? '' : quickRef.slice('refs/heads/'.length);
      return { top, head: true, headOid: quickOid, ...(name ? { branch: name } : {}), folderRel };
    }
    const where = await runGit(git, folder, ['rev-parse', '--show-toplevel', '--is-inside-work-tree']);
    if (where.code !== 0) {
      if (/not a git repository/i.test(where.stderr)) return null;
      throw gitProblem(where, '저장소를 확인', PROBLEM.repo);
    }
    const [topRaw, inside] = where.stdout.toString('utf8').trim().split('\n');
    if (inside !== 'true' || !topRaw) return null;
    const top = await realpath(topRaw);
    const folderRel = relative(top, folder).split(sep).join('/');
    if (folderRel.startsWith('..') || isAbsolute(folderRel)) return null;
    const [head, branch] = await Promise.all([
      runGit(git, top, ['rev-parse', '-q', '--verify', 'HEAD']),
      runGit(git, top, ['symbolic-ref', '-q', '--short', 'HEAD']),
    ]);
    const name = branch.code === 0 ? branch.stdout.toString('utf8').trim() : '';
    const oid = head.code === 0 ? head.stdout.toString('utf8').trim() : '';
    return { top, head: head.code === 0, ...(oid ? { headOid: oid } : {}), ...(name ? { branch: name } : {}), folderRel };
  }

  /** Validate repository-relative list paths. Reject paths outside the open folder, inside .git or traversing upward. */
  private target(repo: RepoInfo, folder: string, path: string): { path: string; abs: string } {
    const trimmed = path.endsWith('/') ? path.slice(0, -1) : path;
    const parts = trimmed.split('/');
    if (!trimmed || trimmed.length > 4096 || trimmed.includes('\0') || trimmed.includes('\\') || parts.some(part => !part || part === '.' || part === '..')
      || !snapshotValidNative(trimmed)) throw new WireError(wire('wireWork.git.pathInvalid'), '파일 경로를 확인할 수 없어.');
    if (repo.folderRel && trimmed !== repo.folderRel && !trimmed.startsWith(`${repo.folderRel}/`)) throw new WireError(wire('wireWork.git.pathOutside'), '연 폴더 밖 파일이라 다루지 않아.');
    const abs = join(repo.top, ...parts);
    const inside = relative(folder, abs);
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) throw new WireError(wire('wireWork.git.pathOutside'), '연 폴더 밖 파일이라 다루지 않아.');
    return { path: trimmed, abs };
  }

  /** Shared list and tree preflight. Check Git availability, repository and ignored folders, returning either an early result or repository info. */
  private async gate(folder: string): Promise<{ done: ChangesList } | { git: string; repo: RepoInfo }> {
    // Skip git status for broad folders because --untracked-files=all scans the entire home directory in a home repository.
    if (isBroadRoot(folder)) return { done: { git: 'broad', entries: [], dropped: 0 } };
    const git = await findGit();
    if (!git) return { done: { git: 'missing', entries: [], dropped: 0 } };
    const repo = await this.repo(git, folder);
    if (!repo) return { done: { git: 'none', entries: [], dropped: 0 } };
    if (isBroadRoot(repo.top)) return { done: { git: 'broad', entries: [], dropped: 0 } };
    // Git has no comparison baseline for folders ignored by the parent repository.
    if (repo.folderRel && (await runGit(git, repo.top, ['check-ignore', '-q', '--', repo.folderRel], { literal: false })).code === 0) return { done: { git: 'ignored', entries: [], dropped: 0 } };
    return { git, repo };
  }

  /** Run git status once, retrying by directory for excessive untracked files. --branch includes upstream and ahead/behind counts on # lines. */
  private async status(git: string, repo: RepoInfo): Promise<Buffer> {
    // Even with the gate above, never run status at a broad repository root through any entry point.
    if (isBroadRoot(repo.top)) return Buffer.alloc(0);
    // Detect renames for display (--renames overrides status.renames). Staging, commits and reverts use separate calculations.
    const spec = ['--', repo.folderRel || '.'];
    const statusArgs = (untracked: string) => ['status', '--porcelain=v2', '--branch', '-z', `--untracked-files=${untracked}`, '--renames', ...spec];
    let status = await runGit(git, repo.top, statusArgs('all'), { limit: 4 * 1024 * 1024 });
    if (status.overflow) status = await runGit(git, repo.top, statusArgs('normal'), { limit: 4 * 1024 * 1024 });
    if (status.code !== 0 || status.overflow) throw status.overflow ? new WireError(wire('wireWork.git.listOverflow'), '바뀐 파일이 너무 많아 목록을 읽지 못했어.') : gitProblem(status, '변경 목록을 읽', PROBLEM.list);
    return status.stdout;
  }

  /** Parse status records into rows with project-relative paths (rel) converted from repository paths. Include counts only with stats. */
  private statusEntries(raw: Buffer, repo: RepoInfo, stats?: { work: Map<string, Partial<ChangeEntry>>; index: Map<string, Partial<ChangeEntry>> }) {
    const track: { branch?: string; upstream?: string; ahead?: number; behind?: number } = {};
    const rel = (path: string) => repo.folderRel ? path.slice(repo.folderRel.length + 1) : path;
    const entries: ChangeEntry[] = [];
    const kindOf = (code: string): ChangeEntry['kind'] => code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified';
    const markOf = (kind: ChangeEntry['kind']): ChangeEntry['mark'] => kind === 'conflict' ? '!' : kind === 'added' ? 'A' : kind === 'deleted' ? 'D' : 'M';
    const records = raw.toString('utf8').split('\0');
    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      if (!record) continue;
      if (record.startsWith('# ')) {
        const head = /^# branch\.head (.+)$/.exec(record)?.[1];
        if (head && head !== '(detached)') track.branch = head;
        const upstream = /^# branch\.upstream (.+)$/.exec(record);
        if (upstream) track.upstream = upstream[1];
        const counts = /^# branch\.ab \+(\d+) -(\d+)$/.exec(record);
        if (counts) { track.ahead = Number(counts[1]); track.behind = Number(counts[2]); }
        continue;
      }
      if (record.startsWith('? ')) {
        const path = record.slice(2);
        entries.push({ path, rel: rel(path), group: 'unstaged', kind: 'added', untracked: true, mark: 'U' });
      } else if (record.startsWith('1 ')) {
        // 1 XY sub mH mI mW hH hI path. Preserve spaces within the path.
        let start = 2, previous = 2;
        for (let field = 0; field < 7; field++) {
          previous = start;
          start = record.indexOf(' ', start) + 1;
          if (!start) break;
        }
        const fields = !start || record[4] !== ' ' ? splitFields(record, 9) : undefined;
        const xy = fields ? fields[1] : record.slice(2, 4);
        const submodule = fields ? fields[2].startsWith('S') : record[5] === 'S';
        const indexObject = fields ? fields[7] : record.slice(previous, start - 1);
        const path = fields ? fields[8] : record.slice(start);
        if (xy[0] !== '.') entries.push({ path, rel: rel(path), group: 'staged', kind: kindOf(xy[0]), mark: markOf(kindOf(xy[0])), ...stats?.index.get(path), ...(submodule ? { submodule } : {}), stamp: indexObject });
        if (xy[1] !== '.') entries.push({ path, rel: rel(path), group: 'unstaged', kind: kindOf(xy[1]), mark: markOf(kindOf(xy[1])), ...stats?.work.get(path), ...(submodule ? { submodule } : {}) });
      } else if (record.startsWith('2 ')) {
        // For renames and copies, the next NUL record after "2 XY sub mH mI mW hH hI X<score> newPath" holds the old path (-z).
        const [, xy, sub, , , , , indexObject, score, path] = splitFields(record, 10);
        const oldPath = records[++i] ?? '';
        const submodule = sub.startsWith('S');
        const renamed = score.startsWith('R') && oldPath !== '';
        // Include the old path only on staged rename rows. Unstaged changes are working edits to the new file.
        const base = { path, rel: rel(path), ...(submodule ? { submodule } : {}) };
        // Treat copies (C) as new files. Mark renames (R) as modified with mark R and the old path.
        const stagedKind: ChangeEntry['kind'] = xy[0] === 'C' ? 'added' : kindOf(xy[0]);
        if (xy[0] !== '.') entries.push({ ...base, group: 'staged', ...(renamed ? { oldPath, oldRel: rel(oldPath) } : {}), kind: stagedKind, mark: renamed && xy[0] === 'R' ? 'R' : markOf(stagedKind), ...stats?.index.get(path), stamp: indexObject });
        if (xy[1] !== '.') entries.push({ ...base, group: 'unstaged', kind: kindOf(xy[1]), mark: renamed && xy[1] === 'R' ? 'R' : markOf(kindOf(xy[1])), ...stats?.work.get(path) });
      } else if (record.startsWith('u ')) {
        const fields = splitFields(record, 11);
        const path = fields[10];
        entries.push({ path, rel: rel(path), group: 'unstaged', kind: 'conflict', mark: '!' });
      }
    }
    return { entries, track };
  }

  /**
   * Lightweight tree listing of changed files only (project-relative paths and kinds). Run git status once without line counts or working file versions.
   * Share repository discovery, project-relative path conversion and scope filtering with list.
   */
  private async listMarks(folder: string): Promise<ChangesList> {
    const gate = await this.gate(folder);
    if ('done' in gate) return gate.done;
    const { entries } = this.statusEntries(await this.status(gate.git, gate.repo), gate.repo);
    return { git: 'ok', entries: entries.slice(0, MARKS_LIMIT), dropped: Math.max(0, entries.length - MARKS_LIMIT) };
  }

  /**
   * Resume card folder row with branch and distinct changed path count. Run git status once without line counts or remote queries.
   * Return null outside repositories or on read failure. Share scope checks and status reads with listMarks.
   */
  async glance(path: string): Promise<{ branch?: string; changed: number } | null> {
    try {
      const gate = await this.gate(await realpath(path));
      if ('done' in gate) return null;
      const raw = await this.status(gate.git, gate.repo);
      const { entries, track } = this.statusEntries(raw, gate.repo);
      return { ...(track.branch ? { branch: track.branch } : {}), changed: new Set(entries.map(entry => entry.path)).size };
    } catch {
      return null;
    }
  }

  private async list(folder: string): Promise<ChangesList> {
    const gate = await this.gate(folder);
    if ('done' in gate) return gate.done;
    const { git, repo } = gate;
    const spec = ['--', repo.folderRel || '.'];
    const statusRaw = await this.status(git, repo);
    const [unstaged, staged, remote] = await Promise.all([
      runGit(git, repo.top, ['diff', '--numstat', '-z', '-M', ...spec]),
      runGit(git, repo.top, ['diff', '--cached', '--numstat', '-z', '-M', ...spec]),
      runGit(git, repo.top, ['remote']),
    ]);
    const remotes = remote.code === 0 ? remote.stdout.toString('utf8').split('\n').map(name => name.trim()).filter(Boolean) : [];
    const { entries, track } = this.statusEntries(statusRaw, repo, { work: numstat(unstaged), index: numstat(staged) });
    entries.sort((a, b) => a.group === b.group ? a.path.localeCompare(b.path) : a.group === 'unstaged' ? -1 : 1);
    const shown = entries.slice(0, LIST_LIMIT);
    // Git omits line counts for untracked files. Count only small text files.
    const countable = shown.filter(entry => entry.untracked && !entry.path.endsWith('/')).slice(0, COUNT_FILES);
    const countOne = async (entry: ChangeEntry) => {
      const work = await readWork(join(repo.top, ...entry.path.split('/'))).catch(() => undefined);
      if (!work?.bytes || work.bytes.length > COUNT_LIMIT) return;
      const decoded = decode(work.bytes);
      if (!decoded) { entry.binary = true; return; }
      const lines = decoded.text ? decoded.text.split(/\r\n|\r|\n/).length - (/(\r\n|\r|\n)$/.test(decoded.text) ? 1 : 0) : 0;
      entry.added = lines;
      entry.removed = 0;
    };
    // Read eight concurrently.
    for (let at = 0; at < countable.length; at += 8) await Promise.all(countable.slice(at, at + 8).map(countOne));
    // Include working file versions (mtime and size) for unstaged changes to detect external edits even with unchanged line counts.
    // Batch reads to limit latency with many files.
    await Promise.all(shown.filter(entry => entry.group === 'unstaged' && entry.kind !== 'conflict' && !entry.path.endsWith('/')).map(async entry => {
      const info = await lstat(join(repo.top, ...entry.path.split('/'))).catch(() => undefined);
      entry.stamp = info ? `${Math.round(info.mtimeMs)}:${info.size}` : 'missing';
    }));
    return { git: 'ok', ...track, remotes, entries: shown, dropped: entries.length - shown.length };
  }

  /**
   * Commit only staged changes. When viewing a repository subfolder reject commits with staged changes outside it
   * to avoid committing hidden changes. Pass the message via stdin and allow two minutes for commit hooks.
   */
  private async commit(git: string, folder: string, message: string): Promise<ChangesResult> {
    const repo = await this.repo(git, folder, false);
    if (!repo) throw new WireError(wire('wireWork.git.notRepo'), NOT_REPO);
    const staged = await runGit(git, repo.top, ['diff', '--cached', '--name-only', '-z', '--no-renames']);
    if (staged.code !== 0) throw gitProblem(staged, '스테이지에 올린 변경을 읽', PROBLEM.staged);
    const paths = staged.stdout.toString('utf8').split('\0').filter(Boolean);
    if (!paths.length) return { failed: { reason: '스테이지에 올린 변경이 없어. 커밋할 파일을 먼저 스테이지에 올려 줘.', reasonI18n: wire('wireWork.git.commit.nothingStaged'), output: '' } };
    if (repo.folderRel) {
      const outside = paths.filter(path => path !== repo.folderRel && !path.startsWith(`${repo.folderRel}/`));
      if (outside.length) return { failed: { reason: `연 폴더 밖에도 스테이지에 올린 변경이 ${outside.length}개 있어 커밋하지 않았어. 저장소 맨 위 폴더에서 커밋하거나 그 변경을 먼저 스테이지에서 내려 줘.`,
        reasonI18n: wire('wireWork.git.commit.outside', { count: outside.length }), output: outside.slice(0, 5).join('\n') } };
    }
    const result = await runGit(git, repo.top, ['commit', '-q', '-F', '-'], { input: Buffer.from(message, 'utf8'), timeoutMs: 120_000, tail: 6000 });
    this.repos.delete(folder);
    if (result.code !== 0) return { failed: commitFailure(result) };
    const head = await runGit(git, repo.top, ['log', '-1', '--format=%h%x00%s']);
    const [hash = '', summary = ''] = head.stdout.toString('utf8').trim().split('\0');
    return { committed: { hash, summary } };
  }

  /**
   * Push the current branch via user-configured git push with an upstream. Otherwise push under the same name to the sole remote or origin and set tracking.
   * Disable prompts via terminal input settings and SSH batch mode. Return a terminal command if blocked.
   */
  private async push(git: string, folder: string): Promise<ChangesResult> {
    const repo = await this.repo(git, folder, false);
    if (!repo) throw new WireError(wire('wireWork.git.notRepo'), NOT_REPO);
    if (!repo.branch) return { failed: { reason: '브랜치가 아닌 상태(detached HEAD)라 푸시하지 않아.', reasonI18n: wire('wireWork.git.push.detached'), output: '' } };
    const upstream = await runGit(git, repo.top, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
    let args: string[];
    let remote: string;
    let upstreamSet = false;
    if (upstream.code === 0 && upstream.stdout.toString('utf8').trim()) {
      const configured = await runGit(git, repo.top, ['config', '--get', `branch.${repo.branch}.remote`]);
      remote = configured.stdout.toString('utf8').trim() || upstream.stdout.toString('utf8').trim().split('/')[0];
      args = ['push'];
    } else {
      const listed = await runGit(git, repo.top, ['remote']);
      const remotes = listed.stdout.toString('utf8').split('\n').map(name => name.trim()).filter(Boolean);
      if (!remotes.length) return { failed: { reason: '원격 저장소가 없어 푸시할 곳이 없어. 터미널에서 git remote add로 먼저 더해 줘.', reasonI18n: wire('wireWork.git.push.noRemote'), output: '' } };
      const chosen = remotes.length === 1 ? remotes[0] : remotes.includes('origin') ? 'origin' : '';
      if (!chosen) return { failed: { reason: `원격이 여럿(${remotes.join(', ')})이고 따라가는 원격이 없어 어디로 올릴지 몰라. 터미널에서 git push -u <원격> ${repo.branch}로 정해 줘.`,
        reasonI18n: wire('wireWork.git.push.ambiguous', { remotes: remotes.join(', '), branch: repo.branch }), output: '' } };
      remote = chosen;
      args = ['push', '-u', remote, 'HEAD'];
      upstreamSet = true;
    }
    const env = await this.remoteEnv(git, repo.top);
    const result = await runGit(git, repo.top, args, { env, timeoutMs: 90_000, tail: 6000 });
    this.repos.delete(folder);
    if (result.code !== 0) return { failed: pushFailure(result, `git ${args.join(' ')}`) };
    return { pushed: { remote, branch: repo.branch, upstreamSet } };
  }

  /** Push and fetch environment. Unless the user configured an SSH command, fail without password or host confirmation prompts. */
  private async remoteEnv(git: string, top: string): Promise<Record<string, string>> {
    const env: Record<string, string> = {};
    if (!process.env.GIT_SSH_COMMAND && !process.env.GIT_SSH && (await runGit(git, top, ['config', '--get', 'core.sshCommand'])).code !== 0) {
      env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
    }
    return env;
  }

  /** Remote names. */
  private async remoteNames(git: string, top: string): Promise<string[]> {
    const listed = await runGit(git, top, ['remote']);
    return listed.stdout.toString('utf8').split('\n').map(name => name.trim()).filter(Boolean);
  }

  /** Effective URLs after insteadOf, pushInsteadOf and multiple pushurl entries, stripped of user info. Empty for missing remotes. */
  private async remoteUrls(git: string, top: string, remote: string, push: boolean): Promise<string[]> {
    const result = await runGit(git, top, ['remote', 'get-url', ...(push ? ['--push'] : []), '--all', remote]);
    if (result.code !== 0) return [];
    return result.stdout.toString('utf8').split('\n').map(line => line.trim()).filter(Boolean).map(stripUserInfo);
  }

  /** Real common directory shared by worktrees, used to key app fetch results. */
  private async commonDir(git: string, top: string): Promise<string> {
    const result = await runGit(git, top, ['rev-parse', '--git-common-dir']);
    const raw = result.stdout.toString('utf8').trim();
    const abs = isAbsolute(raw) ? raw : join(top, raw);
    const real = await realpath(abs).catch(() => abs);
    return process.platform === 'linux' ? real : real.toLowerCase();
  }

  /** Read the common directory key (as in commonDir) and FETCH_HEAD path together for remote status. */
  private async commonDirAndFetchHead(git: string, top: string): Promise<{ key: string; fetchHead: string }> {
    const result = await runGit(git, top, ['rev-parse', '--git-common-dir', '--git-path', 'FETCH_HEAD']);
    const [raw = '', fetchHead = ''] = result.stdout.toString('utf8').split('\n').map(line => line.trim());
    const abs = isAbsolute(raw) ? raw : join(top, raw);
    const real = await realpath(abs).catch(() => abs);
    return { key: process.platform === 'linux' ? real : real.toLowerCase(), fetchHead };
  }

  private async refLayout(folder: string) {
    const git = await findGit();
    if (!git || isBroadRoot(folder)) return;
    const result = await runGit(git, folder, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']);
    const [top, gitDir, commonDir] = result.stdout.toString('utf8').trimEnd().split(/\r?\n/);
    if (result.code === 0 && [top, gitDir, commonDir].every(path => path && isAbsolute(path))) return { top, gitDir, commonDir };
  }

  /**
   * Read only header badge values with the same ahead, behind and unpushed semantics as read-remote.
   * Get the current branch row with one for-each-ref. Fall back to config, remote names and rev-list counts only for unresolved push refs.
   */
  private async readBadge(folder: string): Promise<GitBadge> {
    const git = await findGit();
    if (!git) return { git: 'missing' };
    // Treat broad folders as outside repositories.
    if (isBroadRoot(folder)) return { git: 'none' };
    const format = '%(HEAD)%00%(refname)%00%(upstream)%00%(upstream:track,nobracket)%00%(push)%00%(push:track,nobracket)';
    const result = await runGit(git, folder, ['for-each-ref', '--points-at=HEAD', `--format=${format}`, 'refs/heads']);
    if (result.code !== 0) {
      if (result.code === 128 && /not a git repository/i.test(result.stderr)) return { git: 'none' };
      if (result.code === 129) {
        // Without commits HEAD cannot resolve, causing a usage error (129).
        if (/malformed object name|unknown revision|ambiguous argument/i.test(result.stderr)) return { git: 'empty' };
        // Without that message, 129 indicates older Git lacking --points-at. Fall back to remote status.
        const remote = await this.readRemote(folder);
        const fallback: GitBadge = { git: remote.git };
        if (remote.git === 'ok') {
          if (remote.ahead !== undefined) fallback.ahead = remote.ahead;
          if (remote.behind !== undefined) fallback.behind = remote.behind;
          if (remote.unpushed !== undefined) fallback.unpushed = remote.unpushed;
        }
        return fallback;
      }
      throw gitProblem(result, '배지를 읽', PROBLEM.badge);
    }
    const current = result.stdout.toString('utf8').split('\n').map(line => line.split('\0')).find(fields => fields[0] === '*');
    // Detached HEAD has no current branch row. Return ok without counts.
    if (!current) return { git: 'ok' };
    const [, ref = '', upstream = '', track = '', push = '', pushTrack = ''] = current;
    const counts = (text: string) => ({ ahead: Number(/ahead (\d+)/.exec(text)?.[1] ?? 0), behind: Number(/behind (\d+)/.exec(text)?.[1] ?? 0) });
    const badge: GitBadge = { git: 'ok' };
    if (upstream && track !== 'gone') Object.assign(badge, counts(track));
    if (push.startsWith('refs/remotes/') && pushTrack !== 'gone') badge.unpushed = counts(pushTrack).ahead;
    else {
      const unpushed = await badgeUnpushed(folder, ref.replace(/^refs\/heads\//, ''), push && pushTrack !== 'gone' ? push : undefined);
      if (unpushed !== undefined) badge.unpushed = unpushed;
    }
    return badge;
  }

  /** Remote URLs, upstream, push target, ahead/behind and last check from stored remote refs without fetching. */
  private async readRemote(folder: string, light = false): Promise<GitRemoteStatus> {
    const git = await findGit();
    if (!git) return { git: 'missing', note: 'Git을 찾을 수 없습니다. Git을 설치한 뒤 다시 해 주세요.', remotes: [] };
    // As with badges, treat broad folders (including neutral folders for folderless conversations) as outside repositories to hide ancestor branch and push data.
    if (isBroadRoot(folder)) return { git: 'none', note: NOT_REPO, remotes: [] };
    const repo = await this.repo(git, folder, false);
    if (!repo) return { git: 'none', note: NOT_REPO, remotes: [] };
    const branch = repo.head ? repo.branch : undefined;
    // Read independent data together, including remote names, config, tracking refs, current branch row, common directory and FETCH_HEAD.
    const [names, config, refsRead, { key, fetchHead: path }] = await Promise.all([
      this.remoteNames(git, repo.top),
      branch ? gitConfig(repo.top) : Promise.resolve(undefined),
      readBranchRefs(repo.top, branch),
      light ? Promise.resolve({ key: '', fetchHead: '' }) : this.commonDirAndFetchHead(git, repo.top),
    ]);
    const [remotes, sets] = await Promise.all([
      Promise.all(names.map(async name => {
        const [fetchUrls, pushUrls] = light ? [[], []] : await Promise.all([this.remoteUrls(git, repo.top, name, false), this.remoteUrls(git, repo.top, name, true)]);
        return { name, fetchUrls, pushUrls };
      })),
      branch ? syncSummary(repo.top, branch, { remotes: names, config: Promise.resolve(config ?? new Map<string, string>()), refs: Promise.resolve(refsRead) }) : undefined,
    ]);
    const status: GitRemoteStatus = { git: repo.head ? 'ok' : 'empty', ...(repo.head ? {} : { note: '아직 커밋이 없습니다.' }), ...(repo.branch ? { branch: repo.branch } : {}), remotes };
    // Exclude only symbolic refs (origin/HEAD). Keep all remote-tracking names even when they share a commit.
    const longest = [...names].sort((a, b) => b.length - a.length);
    let remoteRefs: Array<{ ref: string; oid: string; symref: string }> | undefined = refsRead?.remoteRefs;
    if (!refsRead) {
      // If the combined read exceeds size or time limits, fall back to reading remote-tracking refs separately.
      const listed = await runGit(git, repo.top, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', 'refs/remotes']);
      // Use available lines even after truncation. Filter incomplete trailing lines with missing names or IDs.
      remoteRefs = listed.stdout.toString('utf8').split('\n').map(line => {
        const [ref = '', oid = '', symref = ''] = line.split('\0');
        return { ref, oid, symref };
      }).filter(item => item.ref && item.oid);
    }
    const remoteBranches = (remoteRefs ?? []).filter(item => !item.symref).map(item => {
      const name = item.ref.replace(/^refs\/remotes\//, '');
      const remote = longest.find(candidate => name.startsWith(`${candidate}/`)) ?? name.slice(0, Math.max(name.indexOf('/'), 0));
      return { name, remote, oid: item.oid };
    }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).slice(0, 2000);
    if (remoteBranches.length) status.remoteBranches = remoteBranches;
    // readRemote just refreshed repo, so reuse its HEAD ID.
    if (repo.head && repo.headOid) status.head = repo.headOid;
    if (sets) {
      if (sets.upstream) status.upstream = { ref: sets.upstream.ref, remote: sets.upstream.remote, exists: sets.upstream.exists, ...(sets.upstream.oid ? { oid: sets.upstream.oid } : {}) };
      // Reuse URLs if the push remote was already read above.
      const known = remotes.find(item => item.name === sets.push.remote);
      const pushUrls = known ? known.pushUrls : sets.push.remote && !light ? await this.remoteUrls(git, repo.top, sets.push.remote, true) : [];
      status.push = { remote: sets.push.remote, branch: sets.push.branch, urls: pushUrls, source: sets.push.source, exists: sets.push.exists };
      if (sets.ahead !== undefined) status.ahead = sets.ahead;
      if (sets.behind !== undefined) status.behind = sets.behind;
      if (sets.unpushed !== undefined) status.unpushed = sets.unpushed;
      if (sets.truncated) status.truncated = true;
    }
    if (light) return status;
    const app = lastFetches.get(key);
    if (app) status.lastFetch = { at: app.at, ok: app.ok, ...(app.code ? { code: app.code } : {}), by: 'app' };
    else {
      const info = path ? await stat(isAbsolute(path) ? path : join(repo.top, path)).catch(() => undefined) : undefined;
      if (info?.isFile()) status.lastFetch = { at: Math.round(info.mtimeMs), ok: true, by: 'git' };
    }
    return status;
  }

  /**
   * Fetch the upstream and push remotes (both if distinct). If neither exists, fetch the sole remote if available. Never prune.
   * Explicitly pass --no-prune --no-prune-tags to override fetch.prune, remote.<name>.prune and pruneTags settings.
   */
  private async fetch(git: string, folder: string): Promise<ChangesResult> {
    const repo = await this.repo(git, folder, false);
    if (!repo) throw new WireError(wire('wireWork.git.notRepo'), NOT_REPO);
    const targets: string[] = [];
    if (repo.branch) {
      const upstream = await upstreamOf(repo.top, repo.branch);
      if (upstream && upstream.remote !== '.') targets.push(upstream.remote);
      const push = await resolvePushTarget(repo.top, repo.branch);
      if (push.remote && !targets.includes(push.remote)) targets.push(push.remote);
    }
    if (!targets.length) {
      const names = await this.remoteNames(git, repo.top);
      if (names.length === 1) targets.push(names[0]);
    }
    const usable = targets.filter(name => !name.startsWith('-'));
    if (!usable.length) return gitFailure('no-upstream');
    const key = await this.commonDir(git, repo.top);
    const env = await this.remoteEnv(git, repo.top);
    const done: string[] = [];
    for (const remote of usable) {
      const result = await runGit(git, repo.top, ['fetch', '--no-prune', '--no-prune-tags', remote], { env, timeoutMs: 90_000, tail: 6000 });
      if (result.code !== 0) {
        const code = remoteFailureCode(result);
        lastFetches.set(key, { at: Date.now(), ok: false, code });
        return gitFailure(code, result.stderr);
      }
      done.push(remote);
    }
    const at = Date.now();
    lastFetches.set(key, { at, ok: true });
    return { fetched: { remotes: done, at } };
  }

  /**
   * Fast-forward only to the upstream hash shown for confirmation. Check blocking conditions in order before proceeding.
   * As for worktree merges, --no-overwrite-ignore prevents tracked remote files silently overwriting ignored local files such as .env.
   */
  private async pull(git: string, folder: string, expect: { head: string; upstream: string }): Promise<ChangesResult> {
    const repo = await this.repo(git, folder, false);
    if (!repo) throw new WireError(wire('wireWork.git.notRepo'), NOT_REPO);
    if (!repo.branch || !repo.head) return gitFailure('detached');
    const upstream = await upstreamOf(repo.top, repo.branch);
    if (!upstream?.oid) return gitFailure('no-upstream');
    // Check uncommitted tracked changes (including staged changes) and unresolved conflicts. Ignore untracked files.
    const status = await runGit(git, repo.top, ['status', '--porcelain=v2', '-z', '--untracked-files=no']);
    if (status.code !== 0) throw gitProblem(status, '변경 상태를 읽', PROBLEM.status);
    const lines = status.stdout.toString('utf8').split('\0').filter(Boolean);
    const merging = (await runGit(git, repo.top, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0;
    if (merging || lines.some(line => line.startsWith('u '))) return gitFailure('conflict');
    if (lines.some(line => /^[12] /.test(line))) return gitFailure('dirty');
    const head = (await runGit(git, repo.top, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.toString('utf8').trim();
    if (head !== expect.head || upstream.oid !== expect.upstream) return gitFailure('target-changed');
    const incoming = await runGit(git, repo.top, ['rev-list', '--count', `${head}..${upstream.oid}`, '--']);
    const count = Number(incoming.stdout.toString('utf8').trim());
    if (incoming.code !== 0 || !Number.isInteger(count)) throw gitProblem(incoming, '받아올 커밋을 읽', PROBLEM.incoming);
    if (count === 0) return { pulled: { from: upstream.ref, count: 0, head } };
    // Fast-forward requires HEAD to be an ancestor of the upstream ref (0 for yes, 1 for no).
    const ancestor = await runGit(git, repo.top, ['merge-base', '--is-ancestor', head, upstream.oid]);
    if (ancestor.code === 1) return gitFailure('diverged');
    if (ancestor.code !== 0) throw gitProblem(ancestor, '커밋 관계를 확인', PROBLEM.ancestor);
    const result = await runGit(git, repo.top, ['merge', '--ff-only', '--no-overwrite-ignore', upstream.oid], { timeoutMs: 120_000, tail: 6000 });
    this.repos.delete(folder);
    if (result.code !== 0) {
      const text = result.stderr;
      if (/untracked working tree files would be overwritten/i.test(text)) return gitFailure('overwrite-untracked', text);
      if (/local changes to the following files would be overwritten/i.test(text)) return gitFailure('dirty', text);
      if (/Not possible to fast-forward|diverging/i.test(text)) return gitFailure('diverged', text);
      if (/unmerged|conflict/i.test(text)) return gitFailure('conflict', text);
      return gitFailure('other', text);
    }
    const after = (await runGit(git, repo.top, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.toString('utf8').trim();
    return { pulled: { from: upstream.ref, count, head: after || upstream.oid } };
  }

  /**
   * Push only to the confirmed target when HEAD matches the shown hash and sanitized destination URLs match exactly in order.
   * Never force. If there was no upstream, set it after success. Tracking failure leaves the push successful.
   */
  private async pushTarget(git: string, folder: string, target: { remote: string; branch: string; oid: string; urls: string[] }): Promise<ChangesResult> {
    const repo = await this.repo(git, folder, false);
    if (!repo) throw new WireError(wire('wireWork.git.notRepo'), NOT_REPO);
    if (!repo.branch || !repo.head) return gitFailure('detached');
    if (target.remote.startsWith('-') || !(await this.remoteNames(git, repo.top)).includes(target.remote)) return gitFailure('target-changed');
    const named = await runGit(git, repo.top, ['check-ref-format', '--branch', target.branch]);
    if (named.code !== 0 || named.stdout.toString('utf8').trim() !== target.branch) return gitFailure('other');
    const head = (await runGit(git, repo.top, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.toString('utf8').trim();
    if (head !== target.oid) return gitFailure('target-changed');
    const urls = await this.remoteUrls(git, repo.top, target.remote, true);
    const shown = target.urls.map(stripUserInfo);
    if (urls.length !== shown.length || urls.some((url, index) => url !== shown[index])) return gitFailure('target-changed');
    const hadUpstream = (await upstreamOf(repo.top, repo.branch)) !== undefined;
    const env = await this.remoteEnv(git, repo.top);
    const result = await runGit(git, repo.top, ['push', target.remote, `${target.oid}:refs/heads/${target.branch}`], { env, timeoutMs: 90_000, tail: 6000 });
    this.repos.delete(folder);
    if (result.code !== 0) return gitFailure(remoteFailureCode(result), result.stderr);
    let upstreamSet = false;
    if (!hadUpstream) {
      const set = await runGit(git, repo.top, ['branch', `--set-upstream-to=${target.remote}/${target.branch}`]);
      upstreamSet = set.code === 0;
    }
    return { pushed: { remote: target.remote, branch: target.branch, upstreamSet } };
  }

  /**
   * For a staged rename destination, return the old path only if paired inside the open folder, matching listing scope.
   * Handle both paths in staging, unstaging and diffs so the old deletion is never stranded in the index.
   */
  private async renamedFrom(git: string, repo: RepoInfo, path: string, shared = false): Promise<string | undefined> {
    if (!repo.head) return undefined;
    return (await (shared ? this.sharedRenamePairs(git, repo) : this.renamePairs(git, repo))).get(path);
  }

  /** Fresh staged rename map from new to old paths. Return an empty map on read failure. */
  private async renamePairs(git: string, repo: RepoInfo): Promise<Map<string, string>> {
    const pairs = new Map<string, string>();
    const result = await runGit(git, repo.top, ['diff', '--cached', '--name-status', '-z', '-M', '--', repo.folderRel || '.']);
    if (result.code !== 0) return pairs;
    const records = result.stdout.toString('utf8').split('\0');
    for (let i = 0; i < records.length; i++) {
      const oldPath = records[i + 1];
      const newPath = records[i + 2];
      if (/^R\d*$/.test(records[i]) && oldPath !== undefined && newPath !== undefined && !pairs.has(newPath)) pairs.set(newPath, oldPath);
      if (/^[RC]\d*$/.test(records[i])) i += 2;
      else i += 1;
    }
    return pairs;
  }

  /** Share only pending rename reads for the same repository and folder across diffs. Clear on completion. Mutations bypass and clear it before and after via dropRenames. */
  private sharedRenamePairs(git: string, repo: RepoInfo): Promise<Map<string, string>> {
    const key = `${repo.top}\0${repo.folderRel}`;
    const known = this.renames.get(key);
    if (known) return known.pairs;
    const entry: { pairs: Promise<Map<string, string>> } = { pairs: this.renamePairs(git, repo) };
    const finished = (): void => { if (this.renames.get(key) === entry) this.renames.delete(key); };
    entry.pairs.then(finished, finished);
    this.renames.set(key, entry);
    return entry.pairs;
  }

  /** Clear shared rename data at the start and end of mutations. */
  private dropRenames(): void { this.renames.clear(); }

  /**
   * Check up to 200 visible paths relative to the open folder for Git ignores. Skip external paths and link traversal, treating them as unignored.
   * Git considers tracked files unignored. If the whole open folder is ignored, mark every path ignored.
   */
  private async checkIgnored(folder: string, paths: string[]): Promise<string[]> {
    if (paths.length > 200) throw new Error('한 번에 200개까지만 무시 여부를 확인할 수 있습니다.');
    const git = await findGit();
    if (!git) return [];
    const repo = await this.repo(git, folder);
    if (!repo) return [];
    const wanted: { given: string; repoPath: string }[] = [];
    for (const given of paths) {
      const trimmed = given.endsWith('/') ? given.slice(0, -1) : given;
      const parts = trimmed.split('/');
      if (!trimmed || trimmed.includes('\\') || parts.some(part => !part || part === '.' || part === '..') || parts[0].toLowerCase() === '.git') continue;
      // Skip paths with ancestor links that could point outside the open folder.
      let linked = false;
      let at = folder;
      for (const part of parts) {
        at = join(at, part);
        const info = await lstat(at).catch(() => undefined);
        if (info?.isSymbolicLink()) { linked = true; break; }
        if (!info) break;
      }
      if (linked) continue;
      wanted.push({ given, repoPath: repo.folderRel ? `${repo.folderRel}/${trimmed}` : trimmed });
    }
    if (!wanted.length) return [];
    const result = await runGit(git, repo.top, ['check-ignore', '--stdin', '-z'], { input: Buffer.from(wanted.map(item => item.repoPath).join('\0') + '\0', 'utf8'), literal: false });
    // Exit 1 means none ignored. Exit 128 indicates an error.
    if (result.code !== 0 && result.code !== 1) throw gitProblem(result, '무시 여부를 확인', PROBLEM.ignore);
    const hit = new Set(result.stdout.toString('utf8').split('\0').filter(Boolean));
    return wanted.filter(item => hit.has(item.repoPath)).map(item => item.given);
  }

  private async indexEntries(git: string, repo: RepoInfo, path: string): Promise<IndexEntry[]> {
    const result = await runGit(git, repo.top, ['ls-files', '-s', '-z', '--', path]);
    if (result.code !== 0) throw gitProblem(result, '스테이지를 읽', PROBLEM.index);
    const entries: IndexEntry[] = [];
    for (const record of result.stdout.toString('utf8').split('\0')) {
      const match = /^(\d{6}) ([0-9a-f]{40,64}) (\d)\t(.*)$/s.exec(record);
      if (match && match[4] === path) entries.push({ mode: match[1], sha: match[2], stage: Number(match[3]) });
    }
    return entries;
  }

  private async headEntry(git: string, repo: RepoInfo, path: string): Promise<{ mode: string; sha: string } | null> {
    if (!repo.head) return null;
    const result = await runGit(git, repo.top, ['ls-tree', '-z', 'HEAD', '--', path]);
    if (result.code !== 0) throw gitProblem(result, '마지막 커밋을 읽', PROBLEM.head);
    for (const record of result.stdout.toString('utf8').split('\0')) {
      const match = /^(\d{6}) (\w+) ([0-9a-f]{40,64})\t(.*)$/s.exec(record);
      if (match && match[4] === path) return { mode: match[1], sha: match[3] };
    }
    return null;
  }

  /** Disable hunk writes with filters (including LFS), ident or working-tree encoding. Treat files with diff disabled as binary. */
  private async attributes(git: string, repo: RepoInfo, path: string): Promise<{ blocked: boolean; binary: boolean }> {
    const result = await runGit(git, repo.top, ['check-attr', '-z', 'filter', 'ident', 'working-tree-encoding', 'diff', '--', path]);
    if (result.code !== 0) return { blocked: false, binary: false };
    const parts = result.stdout.toString('utf8').split('\0');
    const values = new Map<string, string>();
    for (let i = 0; i + 2 < parts.length; i += 3) values.set(parts[i + 1], parts[i + 2]);
    const set = (name: string) => { const value = values.get(name); return Boolean(value && value !== 'unspecified' && value !== 'unset'); };
    return { blocked: set('filter') || set('ident') || set('working-tree-encoding'), binary: values.get('diff') === 'unset' };
  }

  private async blob(git: string, repo: RepoInfo, sha: string): Promise<Buffer | undefined> {
    const result = await runGit(git, repo.top, ['cat-file', 'blob', sha], { limit: TEXT_LIMIT });
    if (result.overflow) return undefined;
    if (result.code !== 0) throw gitProblem(result, '파일 내용을 읽', PROBLEM.content);
    return result.stdout;
  }

  private async read(git: string, repo: RepoInfo, target: { path: string; abs: string }, group: ChangeGroup, versionsOnly?: boolean): Promise<ChangeView> {
    if (versionsOnly) {
      // Return only two version values with an empty diff body.
      const versionEntries = await this.indexEntries(git, repo, target.path);
      const versionConflict = versionEntries.some(entry => entry.stage !== 0);
      const versionStage0 = versionEntries.find(entry => entry.stage === 0);
      const versionWork = group === 'unstaged' ? await readWork(target.abs) : undefined;
      return { path: target.path, abs: target.abs, group, kind: versionConflict ? 'conflict' : 'modified', original: '', current: '',
        indexVersion: versionStage0?.sha ?? '', fileVersion: versionWork?.bytes ? fileVersion(versionWork.bytes) : '', viewable: false, chunkable: false };
    }
    const [entries, attrs] = await Promise.all([this.indexEntries(git, repo, target.path), this.attributes(git, repo, target.path)]);
    const conflict = entries.some(entry => entry.stage !== 0);
    const stage0 = entries.find(entry => entry.stage === 0);
    const work = group === 'unstaged' ? await readWork(target.abs) : undefined;
    const oldPath = group === 'staged' ? await this.renamedFrom(git, repo, target.path, true) : undefined;
    const head = group === 'staged' ? await this.headEntry(git, repo, oldPath ?? target.path) : null;
    const kind: ChangeView['kind'] = conflict ? 'conflict'
      : group === 'unstaged' ? (!stage0 ? 'added' : !work?.exists ? 'deleted' : 'modified')
      : (!head ? 'added' : !stage0 ? 'deleted' : 'modified');
    const view: ChangeView = { path: target.path, abs: target.abs, group, kind, original: '', current: '', indexVersion: stage0?.sha ?? '',
      fileVersion: work?.bytes ? fileVersion(work.bytes) : '', viewable: false, chunkable: false, ...(oldPath ? { oldPath } : {}) };
    if (conflict) return { ...view, reason: '충돌이 난 파일이야. 외부 편집기에서 충돌을 푼 뒤 다시 열어 줘.', reasonI18n: wire('wireWork.git.diffConflict') };
    const modes = [stage0?.mode, head?.mode].filter(Boolean) as string[];
    if (modes.some(mode => mode === '160000')) return { ...view, reason: '하위 저장소라 비교를 보이지 않아. 파일 단위로만 받거나 되돌려.', reasonI18n: wire('wireWork.git.diffSubrepo') };
    if (modes.some(mode => mode === '120000') || work?.link) return { ...view, reason: '링크 파일이라 비교를 보이지 않아. 파일 단위로만 받거나 되돌려.', reasonI18n: wire('wireWork.git.diffSymlink') };
    if (work?.other) return { ...view, reason: '일반 파일이 아니라 비교를 보이지 않아.', reasonI18n: wire('wireWork.git.diffNotRegular') };
    if (attrs.blocked) return { ...view, reason: 'Git 필터(LFS 등)가 걸린 파일이라 비교를 보이지 않아. 파일 단위로만 받거나 되돌려.', reasonI18n: wire('wireWork.git.diffFiltered') };
    // Compare index to working file for unstaged changes and last commit to index for staged changes.
    const originalBytes = group === 'unstaged' ? (stage0 ? await this.blob(git, repo, stage0.sha) : Buffer.alloc(0))
      : (head ? await this.blob(git, repo, head.sha) : Buffer.alloc(0));
    const currentBytes = group === 'unstaged' ? (work?.exists ? work.bytes : Buffer.alloc(0))
      : (stage0 ? await this.blob(git, repo, stage0.sha) : Buffer.alloc(0));
    if (!originalBytes || !currentBytes) return { ...view, reason: '2 MiB를 넘는 파일이라 비교를 보이지 않아. 파일 단위로만 받거나 되돌려.', reasonI18n: wire('wireWork.git.diffTooLarge') };
    const original = decode(originalBytes);
    const current = decode(currentBytes);
    if (attrs.binary || !original || !current) return { ...view, reason: '텍스트 파일이 아니라 비교를 보이지 않아. 파일 단위로만 받거나 되돌려.', reasonI18n: wire('wireWork.git.diffNotText') };
    const shown = { ...view, original: original.text, current: current.text, viewable: true };
    // Compare renames against the last committed old path, unstage both paths together and disable hunk operations.
    if (oldPath) return { ...shown, reason: '이름을 바꾼 파일은 파일 단위로 받기를 취소해.', reasonI18n: wire('wireWork.git.diffRenamed') };
    if (kind === 'added') return { ...shown, reason: group === 'unstaged' ? '새 파일은 파일 단위로 받거나 되돌려.' : '새 파일은 파일 단위로 받기를 취소해.',
      reasonI18n: wire(group === 'unstaged' ? 'wireWork.git.diffAddedUnstaged' : 'wireWork.git.diffAddedStaged') };
    if (kind === 'deleted') return { ...shown, reason: group === 'unstaged' ? '지운 파일은 파일 단위로 받거나 되돌려.' : '지운 파일은 파일 단위로 받기를 취소해.',
      reasonI18n: wire(group === 'unstaged' ? 'wireWork.git.diffDeletedUnstaged' : 'wireWork.git.diffDeletedStaged') };
    if (original.eol === 'mixed' || current.eol === 'mixed') return { ...shown, reason: '줄바꿈이 섞인 파일이라 비교만 보이고 덩어리로 받거나 고치지 않아.', reasonI18n: wire('wireWork.git.diffMixedEol') };
    if (!stage0 || !/^100(644|755)$/.test(stage0.mode)) return { ...shown, reason: '덩어리로 받을 수 없는 파일이야.', reasonI18n: wire('wireWork.git.diffNotChunkable') };
    return { ...shown, chunkable: true };
  }

  /** Stage or unstage hunks only if the index blob still matches the version read. Preserve the original BOM and CRLF. */
  private async writeIndex(git: string, repo: RepoInfo, target: { path: string; abs: string }, text: string, version: string): Promise<ChangesResult> {
    const entries = await this.indexEntries(git, repo, target.path);
    const stage0 = entries.find(entry => entry.stage === 0);
    if (!stage0 || entries.length !== 1) throw new WireError(wire('wireWork.git.hunkIndexMissing'), '스테이지에 이 파일이 없거나 충돌 중이야. 목록을 새로 열어 줘.');
    if (!/^100(644|755)$/.test(stage0.mode)) throw new WireError(wire('wireWork.git.hunkKind'), '덩어리로 받을 수 없는 파일이야.');
    if ((await this.attributes(git, repo, target.path)).blocked) throw new WireError(wire('wireWork.git.hunkFilter'), 'Git 필터가 걸린 파일은 덩어리로 받지 않아.');
    if (stage0.sha !== version) return { saved: { conflict: true } };
    const before = await this.blob(git, repo, stage0.sha);
    if (!before || !decode(before)) throw new WireError(wire('wireWork.git.hunkNotText'), '텍스트가 아닌 파일은 덩어리로 받지 않아.');
    const bytes = encodeLike(before, text);
    if (bytes.length > TEXT_LIMIT) throw new WireError(wire('wireWork.git.hunkTooLarge'), '2 MiB를 넘는 내용은 스테이지에 쓰지 않아.');
    const hashed = await runGit(git, repo.top, ['hash-object', '-w', '--no-filters', '--stdin'], { input: bytes });
    const sha = hashed.stdout.toString('utf8').trim();
    if (hashed.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) throw gitProblem(hashed, '내용을 저장소에 넣', PROBLEM.hash);
    if (sha === stage0.sha) return { saved: { conflict: false, indexVersion: sha } };
    const updated = await runGit(git, repo.top, ['update-index', '--cacheinfo', `${stage0.mode},${sha},${target.path}`]);
    if (updated.code !== 0) throw gitProblem(updated, '스테이지를 바꾸', PROBLEM.restage);
    return { saved: { conflict: false, indexVersion: sha } };
  }

  /** Revert hunks or save edits only if the working file still matches the version read. */
  private async writeFile(git: string, repo: RepoInfo, folder: string, target: { path: string; abs: string }, text: string, version: string): Promise<ChangesResult> {
    await this.checkParent(folder, target.abs);
    const info = await lstat(target.abs).catch(() => undefined);
    if (!info?.isFile() || info.isSymbolicLink()) throw new WireError(wire('wireWork.git.writeNotFile'), '일반 파일이 아니라 고치지 않아.');
    const result = await this.writer.writeText(target.abs, version, text);
    return { saved: { conflict: result.conflict, ...(result.version ? { fileVersion: result.version } : {}) } };
  }

  /** Never write through links leading outside the open folder. */
  private async checkParent(folder: string, abs: string) {
    const parent = await realpath(dirname(abs)).catch(() => undefined);
    const inside = parent !== undefined ? relative(folder, parent) : '..';
    // On Windows relative returns an absolute path across drives. Treat that as outside too.
    if (inside.startsWith('..') || isAbsolute(inside)) throw new WireError(wire('wireWork.git.writeOutside'), '연 폴더 밖을 가리키는 경로라 다루지 않아.');
  }

  /** Stage or unstage the entire open folder. Refuse staging if any file conflicts to avoid staging conflict markers. */
  private async stageAll(git: string, folder: string, stage: boolean, versions?: Record<string, string>): Promise<ChangesResult> {
    const repo = await this.repo(git, folder, false);
    if (!repo) throw new WireError(wire('wireWork.git.notRepo'), NOT_REPO);
    const spec = ['--', repo.folderRel || '.'];
    if (stage) {
      const conflicts = await runGit(git, repo.top, ['diff', '--name-only', '-z', '--diff-filter=U', ...spec]);
      if (conflicts.stdout.length) throw new WireError(wire('wireWork.git.stageAllConflict'), '충돌이 난 파일이 있어 모두 받지 않았어. 충돌을 푼 뒤 받아 줘.');
      // Stage reviewed files only at the reviewed version. If any changed, stage nothing.
      for (const [path, version] of Object.entries(versions ?? {})) {
        const place = this.target(repo, folder, path);
        const work = await readWork(place.abs);
        if ((work.bytes ? fileVersion(work.bytes) : '') !== version) throw new WireError(wire('wireWork.git.stageAllStale', { path }), `LAIR_STALE: ${path} 파일이 그사이 바뀌어서 모두 받지 않았어. 비교를 새로 읽었어.`);
      }
    }
    const result = stage ? await runGit(git, repo.top, ['add', '-A', ...spec], { timeoutMs: 60_000 })
      : repo.head ? await runGit(git, repo.top, ['reset', '-q', 'HEAD', ...spec], { timeoutMs: 60_000 })
        : await runGit(git, repo.top, ['rm', '--cached', '-q', '-r', '--ignore-unmatch', ...spec], { timeoutMs: 60_000 });
    if (result.code !== 0) throw gitProblem(result, stage ? '모두 받' : '모두 받기를 취소', stage ? PROBLEM.stageAll : PROBLEM.unstageAll);
    return { list: await this.list(folder) };
  }

  /**
   * Batch staging for this turn with stageFile safeguards. Check conflicts and index once each, diff rename pairs once and add sequential batches of 100 to avoid index.lock contention.
   * Skip only files differing from reviewed versions, collecting them in stale without throwing. Compute the list once at the end.
   */
  private async stageFiles(git: string, folder: string, paths: string[], versions?: Record<string, string>): Promise<ChangesResult> {
    const repo = await this.repo(git, folder, false);
    if (!repo) throw new WireError(wire('wireWork.git.notRepo'), NOT_REPO);
    const unique = new Map<string, { given: string; path: string; abs: string }>();
    for (const given of paths) {
      const place = this.target(repo, folder, given);
      if (!unique.has(place.path)) unique.set(place.path, { given, path: place.path, abs: place.abs });
    }
    const wanted = [...unique.values()];
    if (wanted.length) {
      const conflictRuns = await Promise.all(chunkedPaths(wanted.map(item => item.path)).map(part => runGit(git, repo.top, ['ls-files', '-u', '-z', '--', ...part])));
      for (const run of conflictRuns) if (run.code !== 0) throw gitProblem(run, '스테이지를 읽', PROBLEM.index);
      if (conflictRuns.some(run => run.stdout.length)) throw new WireError(wire('wireWork.git.stageConflict'), '충돌이 난 파일이야. 충돌을 푼 뒤 받아 줘.');
    }
    // Stage only matching reviewed versions. Collect mismatches in stale and continue with the rest.
    const stale: string[] = [];
    const current: typeof wanted = [];
    const known = (item: { given: string; path: string }): string | undefined => {
      if (!versions) return undefined;
      const key = Object.prototype.hasOwnProperty.call(versions, item.given) ? item.given : item.path;
      return Object.prototype.hasOwnProperty.call(versions, key) ? versions[key] : undefined;
    };
    for (const part of chunked(wanted, 50)) {
      const same = await Promise.all(part.map(async item => {
        const version = known(item);
        if (version === undefined) return true;
        const work = await readWork(item.abs);
        return (work.bytes ? fileVersion(work.bytes) : '') === version;
      }));
      part.forEach((item, index) => { if (same[index]) current.push(item); else stale.push(item.given); });
    }
    if (!current.length) return { list: await this.list(folder), stagedFiles: { staged: [], stale } };
    // As in stageFile, stage the old deletion with a rename destination only if the old path remains indexed and is missing from the working tree.
    const adding = new Set(current.map(item => item.path));
    if (repo.head) {
      const pairs = await this.renamePairs(git, repo);
      const olds = [...new Set(current.flatMap(item => { const old = pairs.get(item.path); return old ? [old] : []; }))].filter(old => !adding.has(old));
      if (olds.length) {
        const listed = await Promise.all(chunkedPaths(olds).map(part => runGit(git, repo.top, ['ls-files', '-z', '--', ...part])));
        for (const run of listed) if (run.code !== 0) throw gitProblem(run, '스테이지를 읽', PROBLEM.index);
        const indexed = new Set(listed.flatMap(run => run.stdout.toString('utf8').split('\0')).filter(Boolean));
        for (const old of olds) {
          if (indexed.has(old) && !await lstat(join(repo.top, ...old.split('/'))).then(() => true, () => false)) adding.add(old);
        }
      }
    }
    for (const part of chunkedPaths([...adding])) {
      const result = await runGit(git, repo.top, ['add', '-A', '--', ...part], { timeoutMs: 60_000 });
      if (result.code !== 0) throw gitProblem(result, '받', PROBLEM.stage);
    }
    return { list: await this.list(folder), stagedFiles: { staged: current.map(item => item.given), stale } };
  }

  private async stageFile(git: string, repo: RepoInfo, folder: string, target: { path: string; abs: string }, version?: string): Promise<ChangesResult> {
    if ((await this.indexEntries(git, repo, target.path)).some(entry => entry.stage !== 0)) throw new WireError(wire('wireWork.git.stageConflict'), '충돌이 난 파일이야. 충돌을 푼 뒤 받아 줘.');
    // If given a reviewed version, stage only a matching working file to avoid staging unseen edits.
    if (version !== undefined) {
      const work = await readWork(target.abs);
      if ((work.bytes ? fileVersion(work.bytes) : '') !== version) throw new WireError(wire('wireWork.git.stageStale'), 'LAIR_STALE: 파일이 그사이 바뀌어서 받지 않았어. 비교를 새로 읽었어.');
    }
    // Include the old deletion with a rename destination only if still indexed and absent from the working tree.
    // An existing file under the old name is a separate new user file. Leave it unstaged unless selected.
    const old = await this.renamedFrom(git, repo, target.path);
    const paths = [target.path];
    if (old && (await this.indexEntries(git, repo, old)).length
      && !await lstat(join(repo.top, ...old.split('/'))).then(() => true, () => false)) paths.push(old);
    const result = await runGit(git, repo.top, ['add', '-A', '--', ...paths]);
    if (result.code !== 0) throw gitProblem(result, '받', PROBLEM.stage);
    return { list: await this.list(folder) };
  }

  private async unstageFile(git: string, repo: RepoInfo, folder: string, target: { path: string; abs: string }): Promise<ChangesResult> {
    // Without commits just remove from the index.
    // Unstage the old deletion along with the rename destination so the deletion does not remain staged.
    const old = await this.renamedFrom(git, repo, target.path);
    const result = repo.head ? await runGit(git, repo.top, ['reset', '-q', 'HEAD', '--', target.path, ...(old ? [old] : [])])
      : await runGit(git, repo.top, ['rm', '--cached', '-q', '-r', '--', target.path]);
    if (result.code !== 0) throw gitProblem(result, '받기를 취소', PROBLEM.unstage);
    return { list: await this.list(folder) };
  }

  /** Revert unstaged changes by restoring tracked files from the index and having the main process trash new untracked files. */
  private async revertFile(git: string, repo: RepoInfo, folder: string, target: { path: string; abs: string }): Promise<ChangesResult> {
    const entries = await this.indexEntries(git, repo, target.path);
    if (entries.some(entry => entry.stage !== 0)) throw new WireError(wire('wireWork.git.revertConflict'), '충돌이 난 파일이야. 외부 편집기에서 충돌을 풀어 줘.');
    if (!entries.length) {
      const tracked = await runGit(git, repo.top, ['ls-files', '-z', '--', target.path]);
      if (tracked.stdout.length) throw new WireError(wire('wireWork.git.revertTrackedInside'), '폴더 안에 추적하는 파일이 있어 통째로 휴지통에 옮기지 않아.');
      await this.checkParent(folder, target.abs);
      const info = await lstat(target.abs).catch(() => undefined);
      if (!info) return { list: await this.list(folder) };
      // Immediately before moving, the main process rechecks the parent's real path and the target's dev and ino.
      return { trash: { abs: target.abs, parentReal: await realpath(dirname(target.abs)), dev: info.dev, ino: info.ino } };
    }
    const result = await runGit(git, repo.top, ['checkout', '-q', '--', target.path]);
    if (result.code !== 0) throw gitProblem(result, '되돌리', PROBLEM.revert);
    return { list: await this.list(folder) };
  }

}
