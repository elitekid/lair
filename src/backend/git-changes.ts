// The changes view lists Git changes under the open folder, reads both sides of a file diff and handles
// staging, unstaging and reverting files or hunks. Use installed Git without bundling it. Disable optional locks for reads.
import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import type { ChangeEntry, ChangeGroup, ChangesAction, ChangesList, GitFailureCode, HistoryAction, ChangesResult, ChangeView, GitBadge, GitRemoteStatus } from '../shared/contracts.js';
import { isBroadRoot } from './broad-scope.js';
import { withEngineFolders } from './engine-path.js';
import { wire, WireError, type WireKey, type WireText } from '../shared/i18n/wire.js';
import { GitRefCache } from './git-ref-cache.js';
import { abortError, writeIoError } from './checkpoint-native.js';
import { gitFlow, pushKindNative, type GitAsk } from './git-changes-native.js';

/** Reads for the changes panel and Git badges. Use only while synchronously checking and closing shared path components. */
export function isChangesPanelRead(kind: string): boolean {
  return kind === 'list' || kind === 'list-marks' || kind === 'check-ignored'
    || kind === 'read' || kind === 'locate' || kind === 'read-remote' || kind === 'read-badge';
}

/** Shared notice for operations outside repositories. */
const NOT_REPO = 'Git 저장소가 아닌 폴더야.';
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
 * timeoutMs defaults to 30 seconds. env adds variables.
 * An already aborted signal fails with abortError before spawning Git. Mid-run abort uses timeout cleanup (terminate child and clean up pipes) then fails with abortError.
 * Preserve timedOut semantics. Always detach the abort listener on completion.
 */
function runGit(git: string, cwd: string, args: string[],
  options: { input?: Buffer; output?: Buffer; limit?: number; literal?: boolean; timeoutMs?: number; env?: Record<string, string>; signal?: AbortSignal } = {}): Promise<GitResult> {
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
      if (stderr.length < 4000) stderr += chunk.toString('utf8');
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

/** One native flow. Its error reply is thrown with the sentences below. */
async function flow(git: string, folder: string, ask: Partial<GitAsk> & { op: string }): Promise<{ reply: any; original: string; current: string }> {
  const out = await gitFlow(git, folder, gitEnvironment(true), ask);
  const reply = JSON.parse(out.json);
  if (reply.error) throw flowError(...reply.error as [string, number, string]);
  return { reply, original: out.original, current: out.current };
}

async function needGit(): Promise<string> {
  const git = await findGit();
  if (!git) throw new WireError(wire('wireWork.git.missing'), 'Git 을 찾을 수 없어. Git 을 설치한 뒤 다시 해 줘.');
  return git;
}

/** Batch rule checks only for concurrent paths in the same repository. Fall back to individual checks if inconclusive. */
export async function ignoredPathsByTop(top: string, paths: ReadonlySet<string>): Promise<Set<string> | null> {
  if (paths.size < 2) return null;
  try {
    const { reply } = await flow(await needGit(), top, { op: 'ignored-batch', paths: [...paths] });
    return reply.matches ? new Set<string>(reply.matches) : null;
  } catch { return null; }
}

/** True only when root ignore rules cover the path and no files below it are tracked. Force-added files (git add -f) keep worktree copies and checkpoints rooted at the repository and yield false. Return 'error' for failures, timeouts and exceptions to avoid caching transient failures as decisions. Disable literal for check-ignore. Use --no-index only to test rules because even one tracked file under an ignored folder normally yields exit 1 (not ignored). Check tracking separately via ls-files --cached. */
export async function ignoredByTopResult(top: string, rel: string, matches?: ReadonlySet<string> | null): Promise<boolean | 'error'> {
  try {
    if (matches && !matches.has(rel)) return false;
    const { reply } = await flow(await needGit(), top, { op: 'ignored-one', path: rel, matched: !!matches });
    return reply.state === 2 ? 'error' : reply.state === 1;
  } catch { return 'error'; }
}

/** Boolean view of ignoredByTopResult. Preserve false for failures, timeouts and exceptions. */
export async function ignoredByTop(top: string, rel: string): Promise<boolean> {
  return (await ignoredByTopResult(top, rel)) === true;
}

/** Explain commit failure and append the Git output tail verbatim. Kinds come from gc_commit_kind. */
const COMMIT_FAILURES: ReadonlyArray<readonly [WireText, string]> = [
  [wire('wireWork.git.commit.timeout'), '커밋이 2분 안에 끝나지 않아 멈췄어. 커밋 훅이 오래 걸리거나 입력을 기다리는지 터미널에서 확인해 줘.'],
  [wire('wireWork.git.commit.noIdentity'), 'Git 사용자 이름·이메일이 없어 커밋하지 못했어. 터미널에서 git config --global user.name과 user.email을 정해 줘.'],
  [wire('wireWork.git.commit.gpg'), '커밋 서명(GPG)을 하지 못해 커밋하지 못했어. 터미널에서 서명 설정을 확인해 줘.'],
  [wire('wireWork.git.commit.unmerged'), '충돌이 풀리지 않은 파일이 있어 커밋하지 못했어.'],
  [wire('wireWork.git.indexLock'), '다른 Git 작업이 도는 중이야(index.lock). 끝난 뒤 다시 해 줘.'],
  [wire('wireWork.git.commit.failed'), '커밋하지 못했어. 커밋 훅이 막았거나 Git이 거절했어. 아래 출력을 봐 줘.'],
];

/** Push failure sentences by gc_push_kind. A rejected push is retried with git pull. */
const PUSH_FAILURES: ReadonlyArray<readonly [WireText, string]> = [
  [wire('wireWork.git.push.timeout'), '푸시가 90초 안에 끝나지 않아 멈췄어. 네트워크나 인증을 터미널에서 확인해 줘.'],
  [wire('wireWork.git.push.rejected'), '원격에 이 컴퓨터에 없는 커밋이 있어 푸시하지 않았어. 먼저 받아 와(git pull) 합친 뒤 다시 푸시해 줘.'],
  [wire('wireWork.git.push.auth'), '인증이 필요해 푸시하지 못했어. 터미널에서 푸시하면 암호·로그인·호스트 확인을 받을 수 있어.'],
  [wire('wireWork.git.push.network'), '원격 저장소에 연결하지 못했어. 주소와 네트워크를 확인해 줘.'],
  [wire('wireWork.git.push.failed'), '푸시하지 못했어. 아래 출력을 봐 줘.'],
];

function pushReason(kind: number, output: string, command: string): { reason: string; reasonI18n: WireText; output: string; terminalCommand?: string } {
  const [reasonI18n, reason] = PUSH_FAILURES[kind];
  return { reason, reasonI18n, output, terminalCommand: kind === 1 ? 'git pull' : command };
}

/** Return a push failure reason and a terminal retry command. */
export function pushFailure(result: GitResult, command: string): { reason: string; reasonI18n: WireText; output: string; terminalCommand?: string } {
  const output = result.stderr.trim();
  return pushReason(pushKindNative(output, result.timedOut === true), output, command);
}

/** Keep app fetch results in memory per common Git directory until restart. */
const lastFetches = new Map<string, { at: number; ok: boolean; code?: GitFailureCode }>();

/** Callers supply per-operation failure keys explicitly. Use detail ({detail}) with an external Git first line, otherwise code ({code}). */
const PROBLEM: Readonly<Record<string, readonly [action: string, detail: WireKey, code: WireKey]>> = {
  repo: ['저장소를 확인', 'wireWork.git.problem.repo', 'wireWork.git.problem.repoCode'],
  list: ['변경 목록을 읽', 'wireWork.git.problem.list', 'wireWork.git.problem.listCode'],
  staged: ['스테이지에 올린 변경을 읽', 'wireWork.git.problem.staged', 'wireWork.git.problem.stagedCode'],
  badge: ['배지를 읽', 'wireWork.git.problem.badge', 'wireWork.git.problem.badgeCode'],
  status: ['변경 상태를 읽', 'wireWork.git.problem.status', 'wireWork.git.problem.statusCode'],
  incoming: ['받아올 커밋을 읽', 'wireWork.git.problem.incoming', 'wireWork.git.problem.incomingCode'],
  ancestor: ['커밋 관계를 확인', 'wireWork.git.problem.ancestor', 'wireWork.git.problem.ancestorCode'],
  ignore: ['무시 여부를 확인', 'wireWork.git.problem.ignore', 'wireWork.git.problem.ignoreCode'],
  index: ['스테이지를 읽', 'wireWork.git.problem.index', 'wireWork.git.problem.indexCode'],
  head: ['마지막 커밋을 읽', 'wireWork.git.problem.head', 'wireWork.git.problem.headCode'],
  content: ['파일 내용을 읽', 'wireWork.git.problem.content', 'wireWork.git.problem.contentCode'],
  hash: ['내용을 저장소에 넣', 'wireWork.git.problem.hash', 'wireWork.git.problem.hashCode'],
  restage: ['스테이지를 바꾸', 'wireWork.git.problem.restage', 'wireWork.git.problem.restageCode'],
  stageAll: ['모두 받', 'wireWork.git.problem.stageAll', 'wireWork.git.problem.stageAllCode'],
  unstageAll: ['모두 받기를 취소', 'wireWork.git.problem.unstageAll', 'wireWork.git.problem.unstageAllCode'],
  stage: ['받', 'wireWork.git.problem.stage', 'wireWork.git.problem.stageCode'],
  unstage: ['받기를 취소', 'wireWork.git.problem.unstage', 'wireWork.git.problem.unstageCode'],
  revert: ['되돌리', 'wireWork.git.problem.revert', 'wireWork.git.problem.revertCode'],
};

const FLOW_ERRORS: Readonly<Record<string, readonly [WireText, string]>> = {
  indexLock: [wire('wireWork.git.indexLock'), '다른 Git 작업이 도는 중이야(index.lock). 끝난 뒤 다시 해 줘.'],
  dubiousOwner: [wire('wireWork.git.dubiousOwner'), '다른 사용자 소유 저장소라 Git이 거절했어(safe.directory 설정이 필요해).'],
  missing: [wire('wireWork.git.missing'), 'Git 을 찾을 수 없어. Git 을 설치한 뒤 다시 해 줘.'],
  pathInvalid: [wire('wireWork.git.pathInvalid'), '파일 경로를 확인할 수 없어.'],
  pathOutside: [wire('wireWork.git.pathOutside'), '연 폴더 밖 파일이라 다루지 않아.'],
  writeNotFile: [wire('wireWork.git.writeNotFile'), '일반 파일이 아니라 고치지 않아.'],
  writeOutside: [wire('wireWork.git.writeOutside'), '연 폴더 밖을 가리키는 경로라 다루지 않아.'],
  hunkIndexMissing: [wire('wireWork.git.hunkIndexMissing'), '스테이지에 이 파일이 없거나 충돌 중이야. 목록을 새로 열어 줘.'],
  hunkKind: [wire('wireWork.git.hunkKind'), '덩어리로 받을 수 없는 파일이야.'],
  hunkFilter: [wire('wireWork.git.hunkFilter'), 'Git 필터가 걸린 파일은 덩어리로 받지 않아.'],
  hunkNotText: [wire('wireWork.git.hunkNotText'), '텍스트가 아닌 파일은 덩어리로 받지 않아.'],
  hunkTooLarge: [wire('wireWork.git.hunkTooLarge'), '2 MiB를 넘는 내용은 스테이지에 쓰지 않아.'],
  listOverflow: [wire('wireWork.git.listOverflow'), '바뀐 파일이 너무 많아 목록을 읽지 못했어.'],
  stageAllConflict: [wire('wireWork.git.stageAllConflict'), '충돌이 난 파일이 있어 모두 받지 않았어. 충돌을 푼 뒤 받아 줘.'],
  stageConflict: [wire('wireWork.git.stageConflict'), '충돌이 난 파일이야. 충돌을 푼 뒤 받아 줘.'],
  stageStale: [wire('wireWork.git.stageStale'), 'LAIR_STALE: 파일이 그사이 바뀌어서 받지 않았어. 비교를 새로 읽었어.'],
  revertConflict: [wire('wireWork.git.revertConflict'), '충돌이 난 파일이야. 외부 편집기에서 충돌을 풀어 줘.'],
  revertTrackedInside: [wire('wireWork.git.revertTrackedInside'), '폴더 안에 추적하는 파일이 있어 통째로 휴지통에 옮기지 않아.'],
};

function flowError(key: string, code: number, detail: string): Error {
  if (key.startsWith('problem:')) {
    const [action, detailKey, codeKey] = PROBLEM[key.slice('problem:'.length)];
    const i18n: WireText = detail ? { key: detailKey, args: { detail } } : { key: codeKey, args: { code } };
    return new WireError(i18n, `${action}하지 못했어. Git: ${detail || `종료 코드 ${code}`}`);
  }
  if (key === 'stageAllStale') return new WireError(wire('wireWork.git.stageAllStale', { path: detail }), `LAIR_STALE: ${detail} 파일이 그사이 바뀌어서 모두 받지 않았어. 비교를 새로 읽었어.`);
  // detail is the program that did not start, or the system call and path of a failed file read.
  if (key === 'spawn') return Object.assign(new Error(`spawn ${detail} ENOENT`), { code: 'ENOENT', syscall: `spawn ${detail}`, path: detail });
  if (key === 'fs') {
    const at = detail.indexOf('\n');
    return writeIoError(code, detail.slice(0, at), detail.slice(at + 1));
  }
  const [i18n, sentence] = FLOW_ERRORS[key];
  return new WireError(i18n, sentence);
}

/** Why a diff side is shown without hunk actions, or not at all. */
const VIEW_REASONS: Readonly<Record<string, readonly [WireText, string]>> = {
  conflict: [wire('wireWork.git.diffConflict'), '충돌이 난 파일이야. 외부 편집기에서 충돌을 푼 뒤 다시 열어 줘.'],
  subrepo: [wire('wireWork.git.diffSubrepo'), '하위 저장소라 비교를 보이지 않아. 파일 단위로만 받거나 되돌려.'],
  symlink: [wire('wireWork.git.diffSymlink'), '링크 파일이라 비교를 보이지 않아. 파일 단위로만 받거나 되돌려.'],
  notRegular: [wire('wireWork.git.diffNotRegular'), '일반 파일이 아니라 비교를 보이지 않아.'],
  filtered: [wire('wireWork.git.diffFiltered'), 'Git 필터(LFS 등)가 걸린 파일이라 비교를 보이지 않아. 파일 단위로만 받거나 되돌려.'],
  tooLarge: [wire('wireWork.git.diffTooLarge'), '2 MiB를 넘는 파일이라 비교를 보이지 않아. 파일 단위로만 받거나 되돌려.'],
  notText: [wire('wireWork.git.diffNotText'), '텍스트 파일이 아니라 비교를 보이지 않아. 파일 단위로만 받거나 되돌려.'],
  renamed: [wire('wireWork.git.diffRenamed'), '이름을 바꾼 파일은 파일 단위로 받기를 취소해.'],
  addedUnstaged: [wire('wireWork.git.diffAddedUnstaged'), '새 파일은 파일 단위로 받거나 되돌려.'],
  addedStaged: [wire('wireWork.git.diffAddedStaged'), '새 파일은 파일 단위로 받기를 취소해.'],
  deletedUnstaged: [wire('wireWork.git.diffDeletedUnstaged'), '지운 파일은 파일 단위로 받거나 되돌려.'],
  deletedStaged: [wire('wireWork.git.diffDeletedStaged'), '지운 파일은 파일 단위로 받기를 취소해.'],
  mixedEol: [wire('wireWork.git.diffMixedEol'), '줄바꿈이 섞인 파일이라 비교만 보이고 덩어리로 받거나 고치지 않아.'],
  notChunkable: [wire('wireWork.git.diffNotChunkable'), '덩어리로 받을 수 없는 파일이야.'],
};

/** Operations modifying repositories or working files. Clear shared rename data on completion. */
const CHANGING_KINDS: ReadonlySet<string> = new Set(['commit', 'push', 'fetch', 'pull', 'stage-file', 'stage-files', 'unstage-file', 'unstage-all', 'stage-all',
  'revert-file', 'write-index', 'write-file']);

/** What a flow needs to know about the repository it works in. */
function place(repo: RepoInfo): Pick<GitAsk, 'top' | 'folderRel' | 'head' | 'headOid' | 'branch'> {
  return { top: repo.top, folderRel: repo.folderRel, head: repo.head, headOid: repo.headOid ?? '', branch: repo.branch ?? '' };
}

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
    // Each flow checks the path first: inside the opened folder, outside .git and without traversal.
    const at = { ...place(repo), path: action.path };
    switch (action.kind) {
      case 'locate': return { abs: (await flow(git, folder, { ...at, op: 'target' })).reply.abs };
      case 'read': return { view: await this.read(git, repo, folder, action.path, action.group, action.versionsOnly) };
      case 'write-index': return (await flow(git, folder, { ...at, op: 'write-index', text: action.text, version: action.version })).reply;
      // Revert hunks or save edits only if the working file still matches the version read.
      case 'write-file': {
        const { reply } = await flow(git, folder, { ...at, op: 'write-check' });
        const result = await this.writer.writeText(reply.abs, action.version, action.text);
        return { saved: { conflict: result.conflict, ...(result.version ? { fileVersion: result.version } : {}) } };
      }
      case 'stage-file': await flow(git, folder, { ...at, op: 'stage-file', version: action.version ?? '', hasVersion: action.version !== undefined }); break;
      case 'unstage-file': await flow(git, folder, { ...at, op: 'unstage-file' }); break;
      // Restore tracked files from the index. The main process trashes a new untracked file.
      case 'revert-file': {
        const { reply } = await flow(git, folder, { ...at, op: 'revert-file' });
        if (reply.trash === undefined) break;
        const info = await lstat(reply.trash).catch(() => undefined);
        // Immediately before moving, the main process rechecks the parent's real path and the target's dev and ino.
        if (info) return { trash: { abs: reply.trash, parentReal: await realpath(dirname(reply.trash)), dev: info.dev, ino: info.ino } };
        break;
      }
    }
    return { list: await this.list(folder) };
  }

  /** Reuse repository info for same-folder lists and reads for five seconds. Always refresh before mutations. */
  private async repo(git: string, folder: string, cached = true): Promise<RepoInfo | null> {
    const known = this.repos.get(folder);
    if (cached && known && Date.now() - known.at < 5000) return known.info;
    const info: RepoInfo | null = (await flow(git, folder, { op: 'repo' })).reply.repo;
    this.repos.set(folder, { info, at: Date.now() });
    return info;
  }

  /** Shared list and tree preflight. Check Git availability and the repository, returning either an early result or repository info. */
  private async gate(folder: string): Promise<{ done: ChangesList } | { git: string; repo: RepoInfo }> {
    // Skip git status for broad folders because --untracked-files=all scans the entire home directory in a home repository.
    if (isBroadRoot(folder)) return { done: { git: 'broad', entries: [], dropped: 0 } };
    const git = await findGit();
    if (!git) return { done: { git: 'missing', entries: [], dropped: 0 } };
    const repo = await this.repo(git, folder);
    if (!repo) return { done: { git: 'none', entries: [], dropped: 0 } };
    if (isBroadRoot(repo.top)) return { done: { git: 'broad', entries: [], dropped: 0 } };
    return { git, repo };
  }

  /**
   * Lightweight tree listing of changed files only (project-relative paths and kinds). Run git status once without line counts or working file versions.
   * Share repository discovery, project-relative path conversion and scope filtering with list.
   */
  private async listMarks(folder: string): Promise<ChangesList> {
    const gate = await this.gate(folder);
    if ('done' in gate) return gate.done;
    return (await flow(gate.git, folder, { ...place(gate.repo), op: 'marks' })).reply.list;
  }

  /**
   * Resume card folder row with branch and distinct changed path count. Run git status once without line counts or remote queries.
   * Return null outside repositories or on read failure. Share scope checks and status reads with listMarks.
   */
  async glance(path: string): Promise<{ branch?: string; changed: number } | null> {
    try {
      const folder = await realpath(path);
      const gate = await this.gate(folder);
      if ('done' in gate) return null;
      return (await flow(gate.git, folder, { ...place(gate.repo), op: 'glance' })).reply.glance ?? null;
    } catch {
      return null;
    }
  }

  private async list(folder: string): Promise<ChangesList> {
    const gate = await this.gate(folder);
    if ('done' in gate) return gate.done;
    return (await flow(gate.git, folder, { ...place(gate.repo), op: 'list' })).reply.list;
  }

  /** A mutation in the repository root, read fresh. */
  private async fresh(git: string, folder: string): Promise<RepoInfo> {
    const repo = await this.repo(git, folder, false);
    if (!repo) throw new WireError(wire('wireWork.git.notRepo'), NOT_REPO);
    return repo;
  }

  /**
   * Commit only staged changes. When viewing a repository subfolder reject commits with staged changes outside it
   * to avoid committing hidden changes. Pass the message via stdin and allow two minutes for commit hooks.
   */
  private async commit(git: string, folder: string, message: string): Promise<ChangesResult> {
    const repo = await this.fresh(git, folder);
    const { reply } = await flow(git, folder, { ...place(repo), op: 'commit', text: message });
    if (reply.nothing) return { failed: { reason: '스테이지에 올린 변경이 없어. 커밋할 파일을 먼저 스테이지에 올려 줘.', reasonI18n: wire('wireWork.git.commit.nothingStaged'), output: '' } };
    if (reply.outside !== undefined) {
      return { failed: { reason: `연 폴더 밖에도 스테이지에 올린 변경이 ${reply.outside}개 있어 커밋하지 않았어. 저장소 맨 위 폴더에서 커밋하거나 그 변경을 먼저 스테이지에서 내려 줘.`,
        reasonI18n: wire('wireWork.git.commit.outside', { count: reply.outside }), output: reply.first.join('\n') } };
    }
    this.repos.delete(folder);
    if (reply.failed !== undefined) {
      const [reasonI18n, reason] = COMMIT_FAILURES[reply.failed];
      return { failed: { reason, reasonI18n, output: reply.output } };
    }
    return { committed: { hash: reply.hash, summary: reply.summary } };
  }

  /**
   * Push the current branch via user-configured git push with an upstream. Otherwise push under the same name to the sole remote or origin and set tracking.
   * Disable prompts via terminal input settings and SSH batch mode. Return a terminal command if blocked.
   */
  private async push(git: string, folder: string): Promise<ChangesResult> {
    const repo = await this.fresh(git, folder);
    const { reply } = await flow(git, folder, { ...place(repo), op: 'push' });
    if (reply.detached) return { failed: { reason: '브랜치가 아닌 상태(detached HEAD)라 푸시하지 않아.', reasonI18n: wire('wireWork.git.push.detached'), output: '' } };
    if (reply.noRemote) return { failed: { reason: '원격 저장소가 없어 푸시할 곳이 없어. 터미널에서 git remote add로 먼저 더해 줘.', reasonI18n: wire('wireWork.git.push.noRemote'), output: '' } };
    if (reply.ambiguous) {
      const remotes = reply.ambiguous.join(', ');
      return { failed: { reason: `원격이 여럿(${remotes})이고 따라가는 원격이 없어 어디로 올릴지 몰라. 터미널에서 git push -u <원격> ${repo.branch}로 정해 줘.`,
        reasonI18n: wire('wireWork.git.push.ambiguous', { remotes, branch: repo.branch! }), output: '' } };
    }
    this.repos.delete(folder);
    if (reply.failed !== undefined) return { failed: pushReason(reply.failed, reply.output, reply.command) };
    return { pushed: { remote: reply.remote, branch: repo.branch!, upstreamSet: reply.upstreamSet } };
  }

  private async refLayout(folder: string) {
    const git = await findGit();
    if (!git || isBroadRoot(folder)) return;
    const { reply } = await flow(git, folder, { op: 'layout' });
    if (reply.top) return reply as { top: string; gitDir: string; commonDir: string };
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
    const { reply } = await flow(git, folder, { op: 'badge' });
    if (!reply.fallback) return reply;
    // Older Git lacks --points-at. Fall back to remote status.
    const remote = await this.readRemote(folder);
    const fallback: GitBadge = { git: remote.git };
    if (remote.git === 'ok') {
      if (remote.ahead !== undefined) fallback.ahead = remote.ahead;
      if (remote.behind !== undefined) fallback.behind = remote.behind;
      if (remote.unpushed !== undefined) fallback.unpushed = remote.unpushed;
    }
    return fallback;
  }

  /** Remote URLs, upstream, push target, ahead/behind and last check from stored remote refs without fetching. */
  private async readRemote(folder: string, light = false): Promise<GitRemoteStatus> {
    const git = await findGit();
    if (!git) return { git: 'missing', note: 'Git을 찾을 수 없습니다. Git을 설치한 뒤 다시 해 주세요.', remotes: [] };
    // As with badges, treat broad folders (including neutral folders for folderless conversations) as outside repositories to hide ancestor branch and push data.
    if (isBroadRoot(folder)) return { git: 'none', note: NOT_REPO, remotes: [] };
    const repo = await this.repo(git, folder, false);
    if (!repo) return { git: 'none', note: NOT_REPO, remotes: [] };
    const { key, fetchedAt, ...status } = (await flow(git, folder, { ...place(repo), op: 'remote', light })).reply;
    if (status.git === 'empty') status.note = '아직 커밋이 없습니다.';
    if (light) return status;
    const app = lastFetches.get(key);
    if (app) status.lastFetch = { at: app.at, ok: app.ok, ...(app.code ? { code: app.code } : {}), by: 'app' };
    else if (fetchedAt !== undefined) status.lastFetch = { at: fetchedAt, ok: true, by: 'git' };
    return status;
  }

  /**
   * Fetch the upstream and push remotes (both if distinct). If neither exists, fetch the sole remote if available. Never prune.
   * Explicitly pass --no-prune --no-prune-tags to override fetch.prune, remote.<name>.prune and pruneTags settings.
   */
  private async fetch(git: string, folder: string): Promise<ChangesResult> {
    const repo = await this.fresh(git, folder);
    const { reply } = await flow(git, folder, { ...place(repo), op: 'fetch' });
    if (reply.gitFailure) return { gitFailure: { code: reply.gitFailure, output: reply.output } };
    const at = Date.now();
    if (reply.code) {
      lastFetches.set(reply.key, { at, ok: false, code: reply.code });
      return { gitFailure: { code: reply.code, output: reply.output } };
    }
    lastFetches.set(reply.key, { at, ok: true });
    return { fetched: { remotes: reply.remotes, at } };
  }

  /**
   * Fast-forward only to the upstream hash shown for confirmation. Check blocking conditions in order before proceeding.
   * As for worktree merges, --no-overwrite-ignore prevents tracked remote files silently overwriting ignored local files such as .env.
   */
  private async pull(git: string, folder: string, expect: { head: string; upstream: string }): Promise<ChangesResult> {
    const repo = await this.fresh(git, folder);
    const { reply } = await flow(git, folder, { ...place(repo), op: 'pull', expectHead: expect.head, expectUpstream: expect.upstream });
    this.repos.delete(folder);
    if (reply.gitFailure) return { gitFailure: { code: reply.gitFailure, output: reply.output } };
    return { pulled: reply };
  }

  /**
   * Push only to the confirmed target when HEAD matches the shown hash and sanitized destination URLs match exactly in order.
   * Never force. If there was no upstream, set it after success. Tracking failure leaves the push successful.
   */
  private async pushTarget(git: string, folder: string, target: { remote: string; branch: string; oid: string; urls: string[] }): Promise<ChangesResult> {
    const repo = await this.fresh(git, folder);
    const { reply } = await flow(git, folder, { ...place(repo), op: 'push-target', remote: target.remote, target: target.branch, oid: target.oid, urls: target.urls });
    this.repos.delete(folder);
    if (reply.gitFailure) return { gitFailure: { code: reply.gitFailure, output: reply.output } };
    return { pushed: { remote: target.remote, branch: target.branch, upstreamSet: reply.upstreamSet } };
  }

  /**
   * For a staged rename destination, the old path only if paired inside the open folder, matching listing scope.
   * Diff reads share the pending rename table per repository and folder.
   */
  private renamedFrom(git: string, repo: RepoInfo, folder: string, path: string): Promise<string | undefined> {
    if (!repo.head) return Promise.resolve(undefined);
    const key = `${repo.top}\0${repo.folderRel}`;
    let entry = this.renames.get(key);
    if (!entry) {
      const pending = flow(git, folder, { ...place(repo), op: 'renames' }).then(({ reply }) => {
        const pairs = new Map<string, string>();
        for (let i = 0; i + 1 < reply.pairs.length; i += 2) if (!pairs.has(reply.pairs[i])) pairs.set(reply.pairs[i], reply.pairs[i + 1]);
        return pairs;
      });
      const made = { pairs: pending };
      const finished = (): void => { if (this.renames.get(key) === made) this.renames.delete(key); };
      pending.then(finished, finished);
      this.renames.set(key, made);
      entry = made;
    }
    return entry.pairs.then(pairs => pairs.get(path));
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
    return (await flow(git, folder, { ...place(repo), op: 'check-ignored', paths })).reply.ignored;
  }

  private async read(git: string, repo: RepoInfo, folder: string, path: string, group: ChangeGroup, versionsOnly?: boolean): Promise<ChangeView> {
    const oldPath = group === 'staged' && !versionsOnly ? await this.renamedFrom(git, repo, folder, path.endsWith('/') ? path.slice(0, -1) : path) : undefined;
    const { reply, original, current } = await flow(git, folder, { ...place(repo), op: versionsOnly ? 'versions' : 'read', path, group, oldPath: oldPath ?? '' });
    const view: ChangeView = { ...reply.view, original, current };
    if (!reply.reason) return view;
    const [reasonI18n, reason] = VIEW_REASONS[reply.reason];
    return { ...view, reason, reasonI18n };
  }

  /** Stage or unstage the entire open folder. Refuse staging if any file conflicts to avoid staging conflict markers. */
  private async stageAll(git: string, folder: string, stage: boolean, versions?: Record<string, string>): Promise<ChangesResult> {
    const repo = await this.fresh(git, folder);
    const entries = Object.entries(versions ?? {});
    await flow(git, folder, { ...place(repo), op: stage ? 'stage-all' : 'unstage-all', versionKeys: entries.map(([path]) => path), versionValues: entries.map(([, version]) => version) });
    return { list: await this.list(folder) };
  }

  /**
   * Batch staging for this turn with stageFile safeguards. Check conflicts and index once each, diff rename pairs once and add sequential batches of 100 to avoid index.lock contention.
   * Skip only files differing from reviewed versions, collecting them in stale without throwing. Compute the list once at the end.
   */
  private async stageFiles(git: string, folder: string, paths: string[], versions?: Record<string, string>): Promise<ChangesResult> {
    const repo = await this.fresh(git, folder);
    const entries = Object.entries(versions ?? {});
    const { reply } = await flow(git, folder, { ...place(repo), op: 'stage-files', paths, versionKeys: entries.map(([path]) => path), versionValues: entries.map(([, version]) => version) });
    return { list: await this.list(folder), stagedFiles: reply.stagedFiles };
  }

}
