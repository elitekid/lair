// Read-only GitHub PR operations use the user's existing gh login to identify repositories, find PRs and interpret checks.
// The app never reads or stores tokens. Avoid --show-token and preserve GH_TOKEN, GITHUB_TOKEN and GH_HOST. Derive repository, host and gh arguments from the folder. Never accept them from clients.
import { createHash } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { lstat, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, sep } from 'node:path';
import type { AttentionChecks, GithubCheck, GithubCheckBucket, GithubChecksCounts, GithubChecksSummary, GithubCheckEvent, GithubCheckLogResult, GithubDraftIssue, GithubIssueDetail, GithubIssueLink, GithubIssueResult, GithubIssueSummary, GithubIssuesResult, GithubPrCreateExpect, GithubPrCreateRecord, GithubPrCreateResult, GithubPrDraft, GithubPrRecord, GithubReadResult, GithubReview, GithubReviewComment, GithubReviewsResult, GithubReviewThread, GithubStatus, GithubVerifyItem } from '../shared/contracts.js';
import { redact } from './diagnostics.js';
import { redactProviderKeys } from './provider-accounts.js';
import { wire, WireError, wireLocal, type WireText } from '../shared/i18n/wire.js';
import { withEngineFolders } from './engine-path.js';
import { findGit, gitEnvironment, gitRun, gitRunBytes, pushFailure } from './git-changes.js';
import { GH_FAIL, GH_READ, ghClassifyNative, ghReadNative, ghRunNative, gitDraftNative, gitIdentityNative, type GhAsk, type GhReply } from './github-native.js';
import { withinPath } from './path-compare.js';
import { githubPrCreateId, githubPrId, type SessionStore } from './store.js';
import { AI_RESULT_BYTES, alignOffset, bytesOf, fitSlice, largestFit, offsetOf } from './requests/ai-result.js';
import type { GithubCheckLogPage } from '../shared/github-types.js';

const GH_TIME_MS = 20_000;
const GH_OUTPUT_LIMIT = 2 * 1024 * 1024;
const GH_CONCURRENCY = 2;
const FIND_CACHE_MS = 30_000;
const AUTH_CACHE_MS = 60_000;
const REPO_CACHE_MS = 5 * 60_000;
/** Include reasonI18n only when wire text exists. */
const withI18n = (i18n: WireText | undefined): { reasonI18n?: WireText } => (i18n ? { reasonI18n: i18n } : {});

/** Wire text for unreadable gh output with its leading excerpt or an empty-output placeholder. */
const unreadableWire = (output: string): WireText => (output ? wire('wireGithub.gh.outputUnreadable', { output }) : wire('wireGithub.gh.outputUnreadableEmpty'));

// ---------------------------------------------------------------- Locate and run gh

let located: { path: string | null; at: number } | null = null;

function executable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (process.platform !== 'win32') accessSync(file, constants.X_OK);
    return true;
  } catch { return false; }
}

/** Find gh on PATH, in /opt/homebrew/bin or /usr/local/bin on macOS, or in C:\Program Files\GitHub CLI on Windows (spaces allowed). Cache for 30 seconds like findGit in git-changes.ts. */
export async function findGh(): Promise<string | null> {
  if (located && Date.now() - located.at < FIND_CACHE_MS) return located.path;
  const env = withEngineFolders(process.env);
  const key = Object.keys(env).find(name => name.toUpperCase() === 'PATH') ?? 'PATH';
  const folders = (env[key] ?? '').split(delimiter).filter(Boolean);
  if (process.platform === 'darwin') folders.push('/opt/homebrew/bin', '/usr/local/bin');
  if (process.platform === 'win32') {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs')]) {
      if (base) folders.push(join(base, 'GitHub CLI'));
    }
    folders.push('C:\\Program Files\\GitHub CLI');
  }
  const name = process.platform === 'win32' ? 'gh.exe' : 'gh';
  let found: string | null = null;
  for (const folder of folders) {
    const file = join(folder, name);
    if (executable(file)) { found = file; break; }
  }
  located = { path: found, at: Date.now() };
  return found;
}

/** Clear only gh discovery so Git settings can recheck after installation without restarting. */
export function clearGhLocated(): void { located = null; }

/** Clear discovery and read caches for tests and retries. */
export function resetGithubCaches(): void {
  located = null; authCache = null; repoCache.clear(); lastStatus.clear(); ghPausedUntil = 0;
}

interface GhRan { code: number; stdout: string; stderr: string; timedOut: boolean; overflow: boolean }

let running = 0;
const waiting: Array<() => void> = [];

/** A small queue limits concurrent gh processes to two app-wide. */
async function slot<T>(work: () => Promise<T>): Promise<T> {
  if (running >= GH_CONCURRENCY) await new Promise<void>(resolve => waiting.push(resolve));
  else running += 1;
  try { return await work(); }
  finally {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
}

function ghEnvironment(): NodeJS.ProcessEnv {
  return { ...withEngineFolders(process.env), GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1', GH_SPINNER_DISABLED: '1', CLICOLOR: '0' };
}

/** Run gh once with an argument array, no shell, a timeout, a stdout byte limit (terminate and flag overflow) and the first 2000 stderr characters. Throw if gh is missing. */
export async function ghRun(args: string[], options: { cwd?: string; timeoutMs?: number; limit?: number; signal?: AbortSignal } = {}): Promise<GhRan> {
  const gh = await findGh();
  if (!gh) throw new WireError(wire('wireGithub.gh.notFound'), 'gh 를 찾을 수 없어.');
  return slot(async () => {
    // When monitoring stops, skip launch if already aborted or terminate the running child.
    if (options.signal?.aborted) return { code: -1, stdout: '', stderr: '', timedOut: false, overflow: false };
    const ran = await ghRunNative(gh, options.cwd ?? homedir(), ghEnvironment(), args, options.limit ?? GH_OUTPUT_LIMIT, options.timeoutMs ?? GH_TIME_MS, options.signal);
    if (!ran.spawned) { located = null; throw new WireError(wire('wireGithub.gh.notFound'), 'gh 를 찾을 수 없어.'); }
    return { code: ran.code, stdout: ran.out, stderr: ran.err, timedOut: ran.late, overflow: ran.full };
  });
}

export type GhKind = 'missing' | 'old' | 'no-access' | 'logged-out' | 'rate-limit' | 'other';
export interface GhFailure { ok: false; kind: GhKind; reason: string; /** Only for app messages. Omit for raw gh output. */ reasonI18n?: WireText }
type GhJson<T> = { ok: true; value: T } | GhFailure & { fail: number; repo?: string };

const GH_KINDS: GhKind[] = ['other', 'old', 'rate-limit', 'logged-out', 'no-access'];

function said({ kind, reason, at }: GhReply): { kind: GhKind; reason: string; reasonI18n?: WireText } {
  if (GH_KINDS[kind] === 'rate-limit') {
    return { kind: 'rate-limit', reason: `GitHub 호출 한도에 걸렸어.${at ? ` ${at} 뒤에 다시 해 볼 수 있어.` : ' 잠시 뒤에 다시 해 줘.'}`,
      reasonI18n: at ? wire('wireGithub.gh.rateLimitAt', { at }) : wire('wireGithub.gh.rateLimit') };
  }
  return { kind: GH_KINDS[kind], reason: reason || 'gh 가 실패했어.', ...(reason ? {} : { reasonI18n: wire('wireGithub.gh.failed') }) };
}

/** Classify gh failures to distinguish login issues from repository access issues. */
export function classify(text: string): { kind: GhKind; reason: string; reasonI18n?: WireText } {
  return said(ghClassifyNative(text));
}

/** Module-wide rate-limit pause shared by PR monitoring and event polling. ghRun and manual reads ignore it. */
let ghPausedUntil = 0;
export function githubPausedUntil(): number { return ghPausedUntil; }
export function pauseGithub(until: number): void { if (until > ghPausedUntil) ghPausedUntil = until; }

/** Run one gh read of native/checkpoints/github.pruv. unreadable is the message for JSON of another shape. */
async function ghRead<T>(ask: Partial<GhAsk> & { op: number }, unreadable: { reason: string; reasonI18n?: WireText }, cwd?: string, signal?: AbortSignal): Promise<GhJson<T>> {
  const failed = (fail: number, reason: string, reasonI18n?: WireText): GhJson<T> => ({ ok: false, fail, kind: 'other', reason, ...withI18n(reasonI18n) });
  const missing: GhJson<T> = { ok: false, fail: GH_FAIL.start, kind: 'missing', reason: 'gh 를 찾을 수 없어.', reasonI18n: wire('wireGithub.gh.notFound') };
  const gh = await findGh();
  if (!gh) return missing;
  const read = await slot(async () => signal?.aborted ? undefined : ghReadNative(gh, cwd ?? homedir(), ghEnvironment(), { ms: GH_TIME_MS, ...ask }, signal));
  if (!read) return failed(GH_FAIL.said, 'gh 가 실패했어.', wire('wireGithub.gh.failed'));
  switch (read.fail) {
    case GH_FAIL.none: return { ok: true, value: JSON.parse(read.text) as T };
    case GH_FAIL.start: located = null; return missing;
    case GH_FAIL.late: return failed(read.fail, `gh 가 ${GH_TIME_MS / 1000}초 안에 끝나지 않았어.`, wire('wireGithub.gh.timeout', { seconds: GH_TIME_MS / 1000 }));
    case GH_FAIL.full: return failed(read.fail, `gh 출력이 한도(${GH_OUTPUT_LIMIT / 1024 / 1024} MB)를 넘어 다 읽지 못했어.`, wire('wireGithub.gh.outputLimitMb', { mb: GH_OUTPUT_LIMIT / 1024 / 1024 }));
    case GH_FAIL.json: return failed(read.fail, `gh 출력을 읽지 못했어: ${read.reason || '(빈 출력)'}`, unreadableWire(read.reason));
    case GH_FAIL.shape: return failed(read.fail, unreadable.reason, unreadable.reasonI18n);
    case GH_FAIL.graph: return failed(read.fail, `GitHub: ${read.reason}`);
    case GH_FAIL.auth: return failed(read.fail, read.reason);
    default: return { ok: false, fail: read.fail, repo: read.repo, ...said(read) };
  }
}

export async function ghVersion(): Promise<string | undefined> {
  // Extract only the version number from the first gh version line. The UI adds the gh prefix.
  try {
    const line = (await ghRun(['--version'], { timeoutMs: 10_000, limit: 16 * 1024 })).stdout.split('\n')[0].trim();
    return /^gh version (\S+)/i.exec(line)?.[1] ?? (line || undefined);
  }
  catch { return undefined; }
}

// ---------------------------------------------------------------- Authentication

/** accounts lists all logins on the host for Git settings without reading tokens. Other fields describe the active account. */
export interface AuthHost { state: string; login: string; tokenSource: string; accounts?: Array<{ login: string; active: boolean; state: string; tokenSource: string }> }
export type GhAuth =
  | { kind: 'ok'; hosts: Record<string, AuthHost> }
  | { kind: 'missing' }
  | { kind: 'old'; version?: string }
  | { kind: 'error'; reason: string; reasonI18n?: WireText };

let authCache: { value: GhAuth; at: number } | null = null;

/** Inspect gh auth status --json hosts output independently of exit code. Check only the active account per host. Cache for 60 seconds. */
export async function ghAuth(refresh = false): Promise<GhAuth> {
  if (!refresh && authCache && Date.now() - authCache.at < AUTH_CACHE_MS) return authCache.value;
  const value = await readAuth();
  authCache = { value, at: Date.now() };
  return value;
}

/** Clear the authentication cache after switching accounts or signing out in Git settings. */
export function clearGhAuthCache(): void { authCache = null; }

/**
 * After a gh account change, clear authentication and that host's repository identification (repoCache) and last connection status (lastStatus).
 * The next PR panel read checks again under the new account. No polling.
 */
export function clearGhHostCaches(host: string): void {
  authCache = null;
  const lowered = host.toLowerCase();
  for (const key of [...repoCache.keys()]) if (key.startsWith(`${lowered}/`)) repoCache.delete(key);
  for (const [folder, last] of [...lastStatus]) {
    const status = last.status;
    const same = 'host' in status ? status.host.toLowerCase() === lowered : status.kind === 'no-access' && status.repo.toLowerCase().startsWith(`${lowered}/`);
    if (same) lastStatus.delete(folder);
  }
}

async function readAuth(): Promise<GhAuth> {
  const read = await ghRead<Record<string, AuthHost>>({ op: GH_READ.auth, ms: 15_000 }, { reason: '' });
  if (read.ok) return { kind: 'ok', hosts: read.value };
  if (read.kind === 'missing') return { kind: 'missing' };
  if (read.kind === 'old') return { kind: 'old', version: await ghVersion() };
  if (read.fail === GH_FAIL.late) return { kind: 'error', reason: 'gh 로그인 상태를 15초 안에 읽지 못했어.', reasonI18n: wire('wireGithub.gh.authTimeout', { seconds: 15 }) };
  if (read.fail === GH_FAIL.json) return { kind: 'error', reason: read.reason, ...withI18n(read.reasonI18n) };
  return { kind: 'error', reason: read.reason || 'gh 로그인 상태를 읽지 못했어.', ...(read.reason ? {} : { reasonI18n: wire('wireGithub.gh.authUnreadable') }) };
}

export const ENV_TOKEN = /^(?:GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN)$/;

/** Whether this login works for the host, or why it does not. */
function hostLogin(auth: Extract<GhAuth, { kind: 'ok' }>, host: string): { login: string } | { problem: string; problemI18n: WireText } {
  const entry = auth.hosts[host];
  if (!entry) return { problem: `${host} 에 gh 로그인이 없어.`, problemI18n: wire('wireGithub.gh.noLogin', { host }) };
  if (entry.state === 'success') return { login: entry.login };
  if (ENV_TOKEN.test(entry.tokenSource)) return { problem: `환경 변수 토큰(${entry.tokenSource})이 저장된 로그인을 가리고 있어. 환경 변수 토큰이 유효한지 확인하거나 환경 변수를 지워 줘.`, problemI18n: wire('wireGithub.gh.envToken', { source: entry.tokenSource }) };
  return { problem: `${host} 의 gh 로그인이 ${entry.state || '정상이 아닌 상태'}야.`, problemI18n: entry.state ? wire('wireGithub.gh.loginState', { host, state: entry.state }) : wire('wireGithub.gh.loginStateBad', { host }) };
}

// ---------------------------------------------------------------- Repository identification with Git alone

export interface GithubIdentity { host: string; headRepo: string; headBranch: string; /** Remote used for pushes. */ remote?: string }
type IdentityResult = { ok: true; value: GithubIdentity } | { ok: false; status: GithubStatus };

/**
 * Determine head repository and branch using Git alone. Prefer branch.<b>.pushRemote, remote.pushDefault, branch.<b>.remote, then the sole remote or origin.
 * Prefer remote.<r>.pushurl over remote.<r>.url. Use the local branch name unless push.default is upstream and the head remote matches the tracking remote, then use the short branch.<b>.merge name.
 */
export async function gitIdentity(folder: string, githubHosts?: ReadonlySet<string>): Promise<IdentityResult> {
  const missing: IdentityResult = { ok: false, status: { kind: 'no-git', reason: 'Git 을 찾을 수 없어.', reasonI18n: wire('wireGithub.git.notFound') } };
  const git = await findGit();
  if (!git) return missing;
  const found = await gitIdentityNative(git, folder, gitEnvironment(true), githubHosts);
  if (found.kind === 1) return missing;
  if (found.kind === 2) return { ok: false, status: { kind: 'no-git', reason: 'Git 저장소가 아닌 폴더야.', reasonI18n: wire('wireGithub.git.notRepo') } };
  if (found.kind === 3) return { ok: false, status: { kind: 'detached', reason: 'HEAD 가 브랜치가 아니라 커밋을 가리키고 있어(분리된 HEAD). 브랜치로 옮긴 뒤 다시 해 줘.', reasonI18n: wire('wireGithub.git.detached') } };
  if (found.kind !== 0) return { ok: false, status: { kind: 'not-github' } };
  return { ok: true, value: { host: found.host, headRepo: found.repo, headBranch: found.branch, remote: found.remote } };
}

// ---------------------------------------------------------------- Status via gh

interface Resolved { baseRepo: string; defaultBranch: string }
const repoCache = new Map<string, { value: Resolved; at: number }>();
const lastStatus = new Map<string, { status: GithubStatus; at: string }>();

function failureStatus(failure: GhFailure, host: string, repo: string): GithubStatus {
  if (failure.kind === 'no-access') return { kind: 'no-access', repo: `${host}/${repo}`, reason: failure.reason, ...withI18n(failure.reasonI18n) };
  if (failure.kind === 'logged-out') return { kind: 'logged-out', host, reason: failure.reason, ...withI18n(failure.reasonI18n) };
  if (failure.kind === 'missing') return { kind: 'gh-missing', reason: 'gh 를 찾을 수 없어. GitHub CLI(gh)를 설치해 줘.', reasonI18n: wire('wireGithub.gh.notFoundInstall') };
  return { kind: 'error', reason: failure.reason, ...withI18n(failure.reasonI18n) };
}

/**
 * Summarize PR status for the folder. Git identifies the head repository and gh checks login, base repository and default branch.
 * Use the parent as base for forks and the head repository otherwise. Cache successes only for five minutes.
 */
export async function githubStatus(folder: string): Promise<{ status: GithubStatus; identity?: GithubIdentity; baseRepo?: string }> {
  const auth = await ghAuth();
  const known = new Set(auth.kind === 'ok' ? Object.keys(auth.hosts) : []);
  const found = await gitIdentity(folder, known);
  if (!found.ok) return { status: found.status };
  const identity = found.value;
  const { host, headRepo, headBranch } = identity;
  if (auth.kind === 'missing') return { status: { kind: 'gh-missing', reason: 'gh 를 찾을 수 없어. GitHub CLI(gh)를 설치해 줘.', reasonI18n: wire('wireGithub.gh.notFoundInstall') }, identity };
  if (auth.kind === 'old') {
    const oldI18n = auth.version ? wire('wireGithub.gh.oldVersion', { version: auth.version }) : wire('wireGithub.gh.old');
    return { status: { kind: 'gh-old', reason: `gh 버전이 낮아.${auth.version ? ` 설치된 버전: ${auth.version}.` : ''} gh 를 새로 설치해 줘.`, reasonI18n: oldI18n, ...(auth.version ? { version: auth.version } : {}) }, identity };
  }
  if (auth.kind === 'error') return { status: { kind: 'error', reason: auth.reason, ...withI18n(auth.reasonI18n) }, identity };
  const login = hostLogin(auth, host);
  if ('problem' in login) return { status: { kind: 'logged-out', host, reason: login.problem, reasonI18n: login.problemI18n }, identity };
  const key = `${host}/${headRepo}`.toLowerCase();
  let resolved = repoCache.get(key);
  if (!resolved || Date.now() - resolved.at > REPO_CACHE_MS) {
    const read = await ghRead<Resolved>({ op: GH_READ.repo, host, head: headRepo }, { reason: '' }, folder);
    if (!read.ok) return { status: failureStatus(read, host, read.repo || headRepo), identity };
    resolved = { value: read.value, at: Date.now() };
    repoCache.set(key, resolved);
  }
  const { baseRepo, defaultBranch } = resolved.value;
  return {
    identity, baseRepo,
    status: { kind: 'connected', host, login: login.login, baseRepo, headRepo, headBranch, defaultBranch,
      sameAsBase: baseRepo.toLowerCase() === headRepo.toLowerCase() && headBranch === defaultBranch },
  };
}

const text = (value: unknown): string => typeof value === 'string' ? value : '';

// ---------------------------------------------------------------- Read PRs

/** Find PRs for this head branch in the base repository, keep only our head repository and interpret checks. Return a reason on read failure. */
export async function readPrs(status: Extract<GithubStatus, { kind: 'connected' }>, folder: string, now: Date = new Date()): Promise<{ ok: true; prs: GithubPrRecord[] } | { ok: false; reason: string; reasonI18n?: WireText }> {
  const { host, baseRepo, headRepo, headBranch } = status;
  const real = await realpath(folder).catch(() => folder);
  const list = await ghRead<GithubPrRecord[]>({ op: GH_READ.list, host, base: baseRepo, head: headRepo, branch: headBranch, folder: real, now: now.toISOString() },
    { reason: 'gh 출력이 PR 목록이 아니야.', reasonI18n: wire('wireGithub.pr.listNotPr') }, folder);
  if (!list.ok) return { ok: false, reason: list.reason, ...withI18n(list.reasonI18n) };
  return { ok: true, prs: list.value };
}

// ---------------------------------------------------------------- Storage, completion events and monitoring

/** Dependencies supplied by the service without coupling github.ts to it. */
export interface GithubHooks {
  /** Refresh globally without an ID so sidebar chips and open panels reread. */
  changed(): void;
  /** Refresh only this chat. */
  changedSession(sessionId: string): void;
  /** Notify the creating chat, then the most recent linked chat for an app worktree, then the most recent chat in the same working folder, in priority order. Return undefined if none. */
  recipient(pr: GithubPrRecord): Promise<string | undefined>;
  /** Notify the selected chat via announce for items needing attention. */
  announce(sessionId: string, checks: AttentionChecks, body: string, bodyI18n: WireText): void;
  /** Add remote merge evidence for a merged PR to the folder's app worktree record. Return true if added. */
  remoteMerged(folder: string, merge: { number: number; url: string; mergedAt: string; headOid: string }): boolean;
}

let hooks: GithubHooks | null = null;

const isPending = (pr: Pick<GithubPrRecord, 'checks'>): boolean => pr.checks.some(check => check.bucket === 'pending');
const jobIds = (pr: Pick<GithubPrRecord, 'checks'>): Set<string> => new Set(pr.checks.map(check => check.jobId).filter((id): id is string => Boolean(id)));

/** Completion key combines PR ID, head OID and SHA-1 of sorted name|run ID|job ID|bucket strings for all checks. */
export function checkEventKey(pr: Pick<GithubPrRecord, 'host' | 'baseRepo' | 'number' | 'headOid' | 'checks'>): string {
  const parts = pr.checks.map(check => `${check.name}|${check.runId ?? ''}|${check.jobId ?? ''}|${check.bucket}`).sort().join('\n');
  return createHash('sha1').update(`${githubPrId(pr.host, pr.baseRepo, pr.number)}\n${pr.headOid}\n${parts}`).digest('hex');
}

/**
 * For open PRs with checks, none pending and a known summary, record each new completion event and notify the selected chat.
 * Notify on failure or cancellation even at first link. Only record passes or events without a recipient.
 */
async function recordCheckEvent(store: SessionStore, pr: GithubPrRecord & { pendingSeenOid?: string }): Promise<void> {
  if (pr.state !== 'OPEN' || !pr.checks.length || isPending(pr) || pr.checksSummary === 'unknown') return;
  // Skipped or neutral checks alone (skip-only) and absent checks (none) do not pass. Emit a pass event only for an actual pass summary.
  const failed = pr.checks.some(check => check.bucket === 'fail' || check.bucket === 'cancel');
  if (!failed && pr.checksSummary !== 'pass') return;
  const id = checkEventKey(pr);
  const outcome: 'pass' | 'fail' = failed ? 'fail' : 'pass';
  const event: GithubCheckEvent = { prId: githubPrId(pr.host, pr.baseRepo, pr.number), number: pr.number, title: pr.title, headOid: pr.headOid, outcome, at: new Date().toISOString(), seen: false };
  if (!store.insertGithubCheckEvent(id, event as unknown as Record<string, unknown>)) return;
  const sessionId = await hooks?.recipient(pr).catch(() => undefined);
  if (!sessionId || !hooks) return; // Stop saving and notifying once monitoring stops.
  const folder = pr.folder ?? '';
  store.updateGithubCheckEvent(id, { ...event, sessionId, ...(folder ? { folder } : {}), url: pr.url });
  if (outcome === 'pass') return;
  const checks: AttentionChecks = { number: pr.number, title: pr.title, outcome, folder, url: pr.url };
  hooks?.announce(sessionId, checks, `검사 실패 #${pr.number} · ${pr.title.slice(0, 80).replace(/[\uD800-\uDBFF]$/, '')}`, wire('wireWork.attention.checksFailed', { number: pr.number, title: pr.title.slice(0, 80).replace(/[\uD800-\uDBFF]$/, '') }));
  hooks?.changedSession(sessionId);
}

/** Changes requiring attention items and sidebar chips to refresh include status, check summary, head OID, draft flag and review decision. */
function prDiffers(before: Record<string, unknown> | undefined, after: Record<string, unknown>): boolean {
  if (!before) return true;
  return (['state', 'checksSummary', 'headOid', 'isDraft', 'reviewDecision'] as const).some(key => before[key] !== after[key]);
}

/**
 * Save a PR record for reads, monitoring or creation links. Record pendingSeenOid for pending checks, process completion events after saving,
 * add remote merge evidence for MERGED and update the next check time. The caller batches global refreshes into one.
 */
async function persistPr(store: SessionStore, pr: GithubPrRecord, extra: Record<string, unknown> = {}): Promise<{ record: GithubPrRecord; changed: boolean }> {
  const before = store.readGithubPr(pr.host, pr.baseRepo, pr.number);
  store.saveGithubPr({ ...pr, ...extra, ...(isPending(pr) ? { pendingSeenOid: pr.headOid } : {}) } as unknown as PrSave);
  const record = store.readGithubPr(pr.host, pr.baseRepo, pr.number) as unknown as GithubPrRecord & { pendingSeenOid?: string };
  let changed = prDiffers(before, record as unknown as Record<string, unknown>);
  try { await recordCheckEvent(store, record); } catch { /* Event recording failures must not block reads. */ }
  if (record.state === 'MERGED' && record.folder && hooks) {
    try {
      const at = record.mergedAt ?? record.closedAt ?? record.updatedAt;
      if (hooks.remoteMerged(record.folder, { number: record.number, url: record.url, mergedAt: Number.isFinite(Date.parse(at)) ? at : record.lastCheckedAt, headOid: record.headOid })) changed = true;
    } catch { /* Keep the PR record even if evidence cannot be saved. */ }
  }
  watchNote(record, before as unknown as GithubPrRecord | undefined);
  return { record, changed };
}

/** When the PR panel opens, mark unseen check completions for this folder's head (host, head repo and branch) seen and refresh affected chats. */
export async function markChecksSeen(store: SessionStore, folder: string): Promise<void> {
  const found = await gitIdentity(folder);
  if (!found.ok) return;
  const sessions = new Set<string>();
  for (const pr of store.findGithubPrs(found.value.host, found.value.headRepo, found.value.headBranch) as unknown as GithubPrRecord[]) {
    for (const event of store.listGithubCheckEvents({ prId: githubPrId(pr.host, pr.baseRepo, pr.number) })) {
      if (event.record.seen === true) continue;
      store.updateGithubCheckEvent(event.id, { ...event.record, seen: true });
      if (typeof event.record.sessionId === 'string') sessions.add(event.record.sessionId);
    }
  }
  for (const id of sessions) hooks?.changedSession(id);
  // Recount the Dock badge only on refreshes without an ID.
  if (sessions.size) hooks?.changed();
}

// ---- Monitor saved OPEN PRs with one chain of setTimeout calls.

const WATCH_PENDING_MS = 60_000;
const WATCH_VIEWED_MS = 3 * 60_000;
const WATCH_VIEWED_WINDOW_MS = 5 * 60_000;
const WATCH_KICK_MS = 15_000;
const WATCH_BOOT_MS = 2_000;
const WATCH_NEW_WORK_MS = 5 * 60_000;
const WATCH_BACKOFF_MS = [60_000, 120_000, 240_000, 480_000, 600_000];
const WATCH_RATE_PAUSE_MS = 10 * 60_000;
const WATCH_MAX_SLEEP_MS = 60_000;

interface WatchEntry {
  /** Check once at this time on startup, push or creation. */
  once?: number;
  /** Retry time after failure. */
  retryAt?: number;
  failures: number;
  /** Monitor as pending until this time (60 seconds) after detecting a new head OID or job. */
  watchUntil?: number;
}

/** abort terminates gh children launched by monitoring. tick tracks the current monitoring cycle. */
interface Watch { store: SessionStore; timer?: NodeJS.Timeout; entries: Map<string, WatchEntry>; running: boolean; stopped: boolean; abort: AbortController; tick?: Promise<void> }

let watch: Watch | null = null;
/** Last UI read-github request time per real folder path. */
const viewedAt = new Map<string, number>();
/** PR IDs being read by the monitor. read-github refreshes wait for reads in their folder. */
const watchReading = new Map<string, Promise<void>>();
/** Real paths of folders being refreshed. The monitor skips their PRs and retries shortly. */
const refreshingReal = new Set<string>();
/** Map PR IDs being monitored during reads to record folders for the isReadingWithin move guard. */
const watchReadingFolder = new Map<string, string>();

const prKey = (pr: Pick<GithubPrRecord, 'host' | 'baseRepo' | 'number'>): string => githubPrId(pr.host, pr.baseRepo, pr.number);

function entryOf(id: string): WatchEntry {
  let entry = watch!.entries.get(id);
  if (!entry) { entry = { failures: 0 }; watch!.entries.set(id, entry); }
  return entry;
}

/** Next check time, absent without a schedule. Poll pending PRs or folders viewed in the last five minutes. Otherwise check only once. */
function nextCheck(pr: GithubPrRecord, entry: WatchEntry, now: number): number | undefined {
  if (pr.state !== 'OPEN') return undefined;
  let at: number | undefined = entry.retryAt;
  if (at === undefined) {
    const last = Date.parse(pr.lastCheckedAt) || 0;
    const cadence: number[] = [];
    if (isPending(pr) || (entry.watchUntil !== undefined && now < entry.watchUntil)) cadence.push(last + WATCH_PENDING_MS);
    else if (pr.folder && now - (viewedAt.get(pr.folder) ?? -Infinity) < WATCH_VIEWED_WINDOW_MS) cadence.push(last + WATCH_VIEWED_MS);
    if (entry.once !== undefined) cadence.push(entry.once);
    at = cadence.length ? Math.min(...cadence) : undefined;
  }
  return at === undefined ? undefined : Math.max(at, ghPausedUntil);
}

/** On each save, monitor new head OIDs or job IDs as pending, remove closed or merged PRs and reschedule the next check. */
function watchNote(record: GithubPrRecord, before: GithubPrRecord | undefined): void {
  if (!watch || watch.stopped) return;
  const id = prKey(record);
  if (record.state !== 'OPEN') { watch.entries.delete(id); return; }
  const entry = entryOf(id);
  if (before && (before.headOid !== record.headOid || [...jobIds(record)].some(job => !jobIds(before).has(job)))) entry.watchUntil = Date.now() + WATCH_NEW_WORK_MS;
  else if (entry.watchUntil !== undefined && !isPending(record) && record.checks.length > 0) delete entry.watchUntil;
  watchArm();
}

/** A read-github request indicates the UI is viewing this folder's PRs. Poll every three minutes for five minutes after viewing. */
export async function watchViewed(folder: string): Promise<void> {
  viewedAt.set(await realpath(folder).catch(() => folder), Date.now());
  if (watch) watchArm();
}

/** After an in-app push or PR creation, check open PRs in this folder once after 15 seconds, then follow pending rules. */
export function watchKick(folderReal: string): void {
  if (!watch || watch.stopped) return;
  const due = Date.now() + WATCH_KICK_MS;
  for (const pr of watch.store.listOpenGithubPrs() as unknown as GithubPrRecord[]) if (pr.folder === folderReal) entryOf(prKey(pr)).once = due;
  watchArm();
}

/** Called by the service after a successful push. The folder path need not be resolved. */
export async function githubPushed(folder: string): Promise<void> {
  watchKick(await realpath(folder).catch(() => folder));
}

function watchArm(): void {
  if (!watch || watch.stopped) return;
  if (watch.timer) { clearTimeout(watch.timer); watch.timer = undefined; }
  if (watch.running) return;
  const now = Date.now();
  let earliest: number | undefined;
  for (const pr of watch.store.listOpenGithubPrs() as unknown as GithubPrRecord[]) {
    const at = nextCheck(pr, entryOf(prKey(pr)), now);
    if (at !== undefined && (earliest === undefined || at < earliest)) earliest = at;
  }
  if (earliest === undefined) return;
  watch.timer = setTimeout(() => { void watchTick(); }, Math.min(Math.max(earliest - now, 500), WATCH_MAX_SLEEP_MS));
  watch.timer.unref();
}

/** Retry time from the gh rate-limit message, defaulting to ten minutes. */
export function rateLimitPause(reason: string, now: number): number {
  const given = /\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:?\d\d)?/.exec(reason)?.[0];
  const at = given ? Date.parse(given) : NaN;
  return Number.isFinite(at) && at > now ? at : now + WATCH_RATE_PAUSE_MS;
}

/** Each check runs gh pr view <number> --repo <host/base> --json <PR fields> and queries required checks for open PRs. Return the reason on failure. */
async function checkOne(current: Watch, saved: GithubPrRecord): Promise<{ ok: true; changed: boolean } | { ok: false; kind: GhKind; reason: string }> {
  const { store } = current;
  const stopped = { ok: false as const, kind: 'other' as const, reason: '감시를 멈췄어.' };
  const view = await ghRead<GithubPrRecord>({ op: GH_READ.view, host: saved.host, base: saved.baseRepo, head: saved.headRepo, branch: saved.headBranch, number: saved.number,
    folder: saved.folder ?? '', now: new Date().toISOString() }, { reason: 'gh 출력이 PR 이 아니야.' }, undefined, current.abort.signal);
  if (current.stopped) return stopped; // Check for shutdown between awaits.
  if (!view.ok) return view;
  const { changed } = await persistPr(store, view.value);
  return { ok: true, changed };
}

async function watchTick(): Promise<void> {
  const current = watch;
  if (!current || current.stopped || current.running) return;
  current.running = true;
  current.timer = undefined;
  const round = watchRound(current);
  current.tick = round;
  await round;
}

async function watchRound(current: Watch): Promise<void> {
  let changed = false;
  try {
    const now = Date.now();
    const due = (current.store.listOpenGithubPrs() as unknown as GithubPrRecord[]).filter(pr => {
      const at = nextCheck(pr, entryOf(prKey(pr)), now);
      return at !== undefined && at <= now;
    });
    // ghRun enforces two concurrent slots. Start only two at a time here.
    const queue = [...due];
    const worker = async () => {
      for (let pr = queue.shift(); pr && !current.stopped && githubPausedUntil() <= Date.now(); pr = queue.shift()) {
        const key = prKey(pr);
        const entry = entryOf(key);
        if (pr.folder && refreshingReal.has(pr.folder)) { entry.retryAt = Date.now() + 3000; continue; }
        const work = (async () => {
          const result = await checkOne(current, pr!).catch(error => ({ ok: false as const, kind: 'other' as const, reason: String(error) }));
          if (current.stopped) return;
          if (result.ok && result.changed) changed = true;
          const after = current.entries.get(key);
          if (!after) return; // Removed from monitoring after closing or merging.
          if (result.ok) { after.failures = 0; delete after.retryAt; delete after.once; return; }
          after.failures += 1;
          if (result.kind === 'rate-limit') { pauseGithub(rateLimitPause(result.reason, Date.now())); after.once = ghPausedUntil; delete after.retryAt; }
          else after.retryAt = Date.now() + WATCH_BACKOFF_MS[Math.min(after.failures - 1, WATCH_BACKOFF_MS.length - 1)];
        })();
        watchReading.set(key, work.then(() => undefined));
        if (pr.folder) watchReadingFolder.set(key, pr.folder);
        try { await work; } finally { watchReading.delete(key); watchReadingFolder.delete(key); }
      }
    };
    await Promise.all([worker(), worker()]);
  } catch { /* A single failure must not stop monitoring. */ }
  finally { current.running = false; current.tick = undefined; }
  if (current.stopped) return;
  // Refresh globally once even if multiple records changed in this batch.
  if (changed) { try { hooks?.changed(); } catch { /* The next refresh will reconcile the UI. */ } }
  watchArm();
}

/** The service starts monitoring once. Check all open PRs once at app startup. */
export function startGithubWatch(store: SessionStore, given: GithubHooks, options: { bootMs?: number } = {}): void {
  void stopGithubWatch();
  hooks = given;
  watch = { store, entries: new Map(), running: false, stopped: false, abort: new AbortController() };
  const due = Date.now() + (options.bootMs ?? WATCH_BOOT_MS);
  for (const pr of store.listOpenGithubPrs() as unknown as GithubPrRecord[]) entryOf(prKey(pr)).once = due;
  watchArm();
}

/** On service close, stop monitoring and terminate its gh children. Return a promise that resolves after the current cycle finishes. */
export function stopGithubWatch(): Promise<void> {
  const current = watch;
  if (current) { current.stopped = true; if (current.timer) clearTimeout(current.timer); current.abort.abort(); }
  watch = null;
  hooks = null;
  return (current?.tick ?? Promise.resolve()).catch(() => undefined);
}

// ---------------------------------------------------------------- read-github handler

const refreshing = new Map<string, Promise<GithubReadResult>>();

function stored(store: SessionStore, identity: GithubIdentity): GithubPrRecord[] {
  const found = store.findGithubPrs(identity.host, identity.headRepo, identity.headBranch) as unknown as GithubPrRecord[];
  return found.sort((a, b) => (a.state === 'OPEN' ? 0 : 1) - (b.state === 'OPEN' ? 0 : 1) || text(b.updatedAt).localeCompare(text(a.updatedAt)));
}

const latest = (prs: GithubPrRecord[]): string | undefined => prs.map(pr => text(pr.lastCheckedAt)).filter(Boolean).sort().pop();

async function refresh(store: SessionStore, folder: string): Promise<GithubReadResult> {
  const real = await realpath(folder).catch(() => folder);
  // Wait for monitor reads in the same folder to finish to avoid reading the same PR concurrently.
  const sameFolder = (store.findGithubPrsByFolder(real) as unknown as GithubPrRecord[]).map(prKey);
  await Promise.all(sameFolder.map(key => watchReading.get(key)).filter((work): work is Promise<void> => work !== undefined));
  refreshingReal.add(real);
  try { return await refreshRead(store, folder); }
  finally { refreshingReal.delete(real); }
}

async function refreshRead(store: SessionStore, folder: string): Promise<GithubReadResult> {
  const checked = await githubStatus(folder);
  const { status, identity } = checked;
  if (!identity) return { status, prs: [] };
  const before = stored(store, identity);
  const asked = new Date();
  lastStatus.set(folder, { status, at: asked.toISOString() });
  if (status.kind !== 'connected') {
    const reason = 'reason' in status ? status.reason : undefined;
    const reasonI18n = 'reason' in status ? status.reasonI18n : undefined;
    return { status, prs: before, lastCheckedAt: latest(before), ...(reason ? { refreshError: reason } : {}), ...(reason && reasonI18n ? { refreshErrorI18n: reasonI18n } : {}) };
  }
  const read = await readPrs(status, folder, asked);
  if (!read.ok) return { status, prs: before, lastCheckedAt: latest(before), refreshError: read.reason, ...(read.reasonI18n ? { refreshErrorI18n: read.reasonI18n } : {}) };
  // Keep stored records for PRs absent from this read.
  await saveRead(store, read.prs, folder);
  // Reconcile or close out creation interrupted by app shutdown or a lost response.
  await recoverCreate(store, status, read.prs, folder);
  return { status, prs: stored(store, identity), lastCheckedAt: asked.toISOString() };
}

/**
 * With refresh false, read-github returns stored records and last cached status without gh (unchecked for GitHub repositories without cached status).
 * With refresh true, read, save and return status, PRs and checks via gh. Share any ongoing refresh for the same folder.
 */
export async function readGithub(store: SessionStore, folder: string, refreshNow: boolean): Promise<GithubReadResult> {
  if (refreshNow) {
    // Register the supplied folder string synchronously before the first await so move checks cannot slip through. Release in finally.
    const running = refreshing.get(folder);
    if (running) return running;
    const work = (async () => { await watchViewed(folder); return refresh(store, folder); })().finally(() => refreshing.delete(folder));
    refreshing.set(folder, work);
    return work;
  }
  await watchViewed(folder);
  // Git alone establishes not-github, no-git and detached. Without gh, only cached login data can extend host recognition.
  const auth = authCache?.value;
  const known = new Set(auth?.kind === 'ok' ? Object.keys(auth.hosts) : []);
  const found = await gitIdentity(folder, known);
  if (!found.ok) return { status: found.status, prs: [] };
  const prs = stored(store, found.value);
  // After a branch change, mark unchecked to avoid reusing another head branch's status.
  const last = lastStatus.get(folder);
  const cached = last && (last.status.kind !== 'connected'
    || (last.status.headBranch === found.value.headBranch && last.status.headRepo.toLowerCase() === found.value.headRepo.toLowerCase())) ? last : undefined;
  const status: GithubStatus = cached ? cached.status :{ kind: 'unchecked', host: found.value.host, headRepo: found.value.headRepo, headBranch: found.value.headBranch };
  return { status, prs, lastCheckedAt: latest(prs) ?? cached?.at };
}


// ---------------------------------------------------------------- PR preview and creation

/** Host dependencies supplied without coupling github.ts to the service. */
export interface PrDraftDeps {
  /** Recorded baseRef if the folder is an app worktree. */
  worktreeBaseRef?: string;
  /** Latest 20 requests with result reports completed after since (ISO) in chats using this folder. */
  verify?: (since: string) => GithubVerifyItem[];
  sessionExists?: (sessionId: string) => boolean;
  /** Chat IDs in issue-link lookup order. Use the requesting chat if it belongs to this folder, otherwise linked chats newest first for an app worktree. */
  issueSessions?: () => string[];
}

export interface PrCreateInput { base: string; title: string; body: string; draft: boolean; sessionId?: string; expect: GithubPrCreateExpect }

const TEMPLATE_LIMIT = 64 * 1024;
const TEMPLATES = ['.github/pull_request_template.md', '.github/PULL_REQUEST_TEMPLATE.md', 'docs/pull_request_template.md', 'pull_request_template.md'];
const PUSH_TIME_MS = 90_000;
const CREATE_TIME_MS = 60_000;
/** Creation keys active in this process. An intermediate record missing here indicates app shutdown or a lost response. */
const creatingNow = new Set<string>();
/** Count active creations per real worktree root to prevent overlapping in-app branch switches or renames. */
const creatingFolders = new Map<string, number>();

/** Service branch switch and rename handlers check whether PR creation is underway in this worktree. */
export async function isCreatingPrIn(folder: string): Promise<boolean> {
  if (!creatingFolders.size) return false;
  return creatingFolders.has(await realpath(folder).catch(() => folder));
}

/** Synchronously check for manual or monitor PR reads in overlapping paths (either contains the other) before moving a project. */
export function isReadingWithin(path: string): boolean {
  const related = (folder: string): boolean => withinPath(path, folder) || withinPath(folder, path);
  for (const folder of [...refreshing.keys(), ...refreshingReal, ...watchReadingFolder.values()]) if (related(folder)) return true;
  return false;
}

/** Synchronously check for PR creation in overlapping paths (either contains the other) before moving a project. */
export function isCreatingPrWithin(path: string): boolean {
  for (const folder of creatingFolders.keys()) if (withinPath(path, folder) || withinPath(folder, path)) return true;
  return false;
}

type Connected = Extract<GithubStatus, { kind: 'connected' }>;
type PrSave = Record<string, unknown> & { host: string; baseRepo: string; number: number };

async function saveRead(store: SessionStore, prs: GithubPrRecord[], folder: string): Promise<void> {
  const real = await realpath(folder).catch(() => folder);
  let changed = false;
  for (const pr of prs) if ((await persistPr(store, { ...pr, folder: real })).changed) changed = true;
  if (changed) hooks?.changed();
}

const createKey = (status: Connected): string => githubPrCreateId(status.host, status.baseRepo, status.headRepo, status.headBranch);

function readCreate(store: SessionStore, status: Connected): GithubPrCreateRecord | undefined {
  const value = store.readGithubPrCreate(createKey(status));
  return value && typeof value.stage === 'string' ? value as unknown as GithubPrCreateRecord : undefined;
}

function writeCreate(store: SessionStore, status: Connected, record: GithubPrCreateRecord): GithubPrCreateRecord {
  store.saveGithubPrCreate(createKey(status), record as unknown as Record<string, unknown>);
  return record;
}

/** Save the creating chat and real folder path on the linked PR. Refreshes retain them because store.saveGithubPr preserves unknown fields. */
async function linkPr(store: SessionStore, record: GithubPrCreateRecord, pr: GithubPrRecord): Promise<GithubPrRecord> {
  const real = await realpath(record.folder).catch(() => record.folder);
  const linked: GithubPrRecord = { ...pr, folder: real, ...(record.sessionId ? { createdSession: record.sessionId } : {}) };
  // Save createdSession first so event processing can read it to select the recipient.
  if ((await persistPr(store, linked)).changed) hooks?.changed();
  watchKick(real);
  return linked;
}

/**
 * Recover uncertain outcomes for creation records no longer active in this process.
 * Link creating or unknown to an open PR with the same head OID if found, otherwise leave both unknown. Mark pushing and pushed failed because creation had not begun. Never recreate automatically.
 * prs lists PRs just read for this head.
 */
async function recoverCreate(store: SessionStore, status: Connected, prs: GithubPrRecord[], _folder: string): Promise<GithubPrCreateRecord | undefined> {
  const record = readCreate(store, status);
  if (!record || creatingNow.has(createKey(status))) return record;
  const at = new Date().toISOString();
  if (record.stage === 'pushing' || record.stage === 'pushed') {
    return writeCreate(store, status, { ...record, stage: 'failed', at, reason: '앱이 끝나 만들기를 마치지 못했어', reasonI18n: wire('wireGithub.create.appEnded') });
  }
  if (record.stage !== 'creating' && record.stage !== 'unknown') return record;
  const found = prs.find(pr => pr.state === 'OPEN' && record.headOid !== undefined && pr.headOid === record.headOid);
  if (!found) return record.stage === 'unknown' ? record : writeCreate(store, status, { ...record, stage: 'unknown', at, reason: '만들었는지 알 수 없어. 다시 만들까?', reasonI18n: wire('wireGithub.create.unknown') });
  await linkPr(store, record, found);
  return writeCreate(store, status, { ...record, stage: 'linked', at, number: found.number, url: found.url });
}

/** Check for the base branch on the remote base repository via noninteractive gh api. Treat failure as absence. */
async function branchOnRemote(status: Connected, branch: string, folder: string): Promise<boolean> {
  const path = branch.split('/').map(encodeURIComponent).join('/');
  try {
    const ran = await ghRun(['api', `repos/${status.baseRepo}/branches/${path}`, '--hostname', status.host, '--silent'], { cwd: folder });
    return ran.code === 0 && !ran.timedOut && !ran.overflow;
  } catch { return false; }
}

async function baseCandidates(status: Connected, folder: string, deps: PrDraftDeps): Promise<{ baseBranches: string[]; defaultBase: string }> {
  const baseBranches = status.defaultBranch ? [status.defaultBranch] : [];
  const wanted = deps.worktreeBaseRef?.trim();
  let defaultBase = status.defaultBranch;
  if (wanted && wanted !== status.defaultBranch && await branchOnRemote(status, wanted, folder)) { baseBranches.push(wanted); defaultBase = wanted; }
  return { baseBranches, defaultBase };
}

/** Read the first repository PR template up to 64 KB, truncating longer content. Reject symlinks outside the repository. */
async function readTemplate(folder: string): Promise<string> {
  const top = (await gitRun(folder, ['rev-parse', '--show-toplevel'], 10_000)).out.trim() || folder;
  let realTop: string;
  try { realTop = await realpath(top); } catch { return ''; }
  for (const name of TEMPLATES) {
    try {
      const file = join(realTop, ...name.split('/'));
      if (!await lstat(file).catch(() => undefined)) continue;
      const real = await realpath(file);
      if (!real.startsWith(realTop + sep)) return '';
      const handle = await open(real, 'r');
      try {
        const info = await handle.stat();
        if (!info.isFile()) return '';
        const buffer = Buffer.alloc(Math.min(info.size, TEMPLATE_LIMIT));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        return buffer.subarray(0, bytesRead).toString('utf8');
      } finally { await handle.close(); }
    } catch { return ''; }
  }
  return '';
}

const branchTitle = (branch: string): string => (branch.split('/').pop() ?? branch).replace(/[-_]+/g, ' ').trim();

/**
 * read-pr-draft leaves other fields empty unless connected. Use only local remote-tracking refs for the base without fetching.
 * Save PRs read by this call and recover any interrupted creation.
 */
export async function readPrDraft(store: SessionStore, folder: string, requestedBase: string | undefined, deps: PrDraftDeps): Promise<GithubPrDraft> {
  const { status, identity } = await githubStatus(folder);
  const empty: GithubPrDraft = { status, baseBranches: [], defaultBase: '', base: '', headRepo: '', headBranch: '', headOid: '', hasUpstream: false, commits: [], commitCount: 0, baseMissing: false,
    changedFiles: 0, uncommitted: 0, template: '', titleSuggestion: '', verify: [] };
  if (status.kind !== 'connected' || !identity) return empty;
  const { baseBranches, defaultBase } = await baseCandidates(status, folder, deps);
  const base = requestedBase && baseBranches.includes(requestedBase) ? requestedBase : defaultBase;
  const git = await findGit();
  if (!git) throw new WireError(wire('wireWork.git.missing'), 'Git 을 찾을 수 없어. Git 을 설치한 뒤 다시 해 줘.');
  // Use only a local remote-tracking ref as the base: the push remote for the same repository, or a remote pointing to the base for forks.
  const drawn = await gitDraftNative(git, folder, gitEnvironment(true), { host: status.host, baseRepo: status.baseRepo, remote: identity.remote ?? '',
    same: status.baseRepo.toLowerCase() === status.headRepo.toLowerCase(), base });
  // On Git query failure retain unknown (null) and record the reason in gitError. Never substitute zero.
  const gitErrors: string[] = [];
  // One wire message per failure with a default failure key for empty output. The UI renders each line and joins with ' / '.
  const gitFailTexts: WireText[] = [];
  const failed = (what: string, key: 'uncommitted' | 'commits' | 'files', reason: string) => {
    gitErrors.push(`${what}: ${reason || 'git 이 실패했어.'}`);
    gitFailTexts.push(key === 'uncommitted' ? (reason ? wire('wireGithub.draft.gitFail.uncommitted', { reason }) : wire('wireGithub.draft.gitFail.uncommittedEmpty'))
      : key === 'commits' ? (reason ? wire('wireGithub.draft.gitFail.commits', { reason }) : wire('wireGithub.draft.gitFail.commitsEmpty'))
        : (reason ? wire('wireGithub.draft.gitFail.files', { reason }) : wire('wireGithub.draft.gitFail.filesEmpty')));
  };
  const count = (value: number, what: string, key: 'uncommitted' | 'commits' | 'files', reason: string): number | null => {
    if (value >= 0) return value;
    failed(what, key, reason);
    return null;
  };
  const uncommitted = count(drawn.dirty, '커밋 안 한 변경', 'uncommitted', drawn.dirtyError);
  const commits = JSON.parse(drawn.commits) as GithubPrDraft['commits'];
  const commitCount = count(drawn.count, '커밋 목록', 'commits', drawn.countError);
  const changedFiles = count(drawn.files, /* i18n-keep: Original text for legacy UI compatibility. The UI renders gitErrorI18n. */ '바뀐 파일', 'files', drawn.filesError);
  const template = await readTemplate(folder);
  const titleSuggestion = commitCount === 1 ? commits[0].subject : branchTitle(status.headBranch);
  let openPr: GithubPrRecord | undefined;
  let readError: string | undefined;
  let readErrorI18n: WireText | undefined;
  let create: GithubPrCreateRecord | undefined;
  const read = await readPrs(status, folder);
  if (read.ok) {
    await saveRead(store, read.prs, folder);
    create = await recoverCreate(store, status, read.prs, folder);
    const saved = store.findGithubPrs(status.host, status.headRepo, status.headBranch) as unknown as GithubPrRecord[];
    openPr = saved.filter(pr => pr.state === 'OPEN' && pr.baseRepo.toLowerCase() === status.baseRepo.toLowerCase()).sort((a, b) => text(b.updatedAt).localeCompare(text(a.updatedAt)))[0];
  } else {
    readError = read.reason;
    readErrorI18n = read.reasonI18n;
    create = readCreate(store, status);
  }
  const verify = drawn.oldest && deps.verify ? deps.verify(drawn.oldest) : [];
  const issue = draftIssue(store, status, deps);
  return { status, baseBranches, defaultBase, base, headRepo: status.headRepo, headBranch: status.headBranch, headOid: drawn.head, hasUpstream: drawn.upstream, commits, commitCount, baseMissing: drawn.missing,
    changedFiles, uncommitted, ...(gitErrors.length ? { gitError: gitErrors.join(' / ') } : {}), ...(gitFailTexts.length ? { gitErrorI18n: gitFailTexts } : {}), template, titleSuggestion, ...(openPr ? { openPr } : {}), ...(create ? { create } : {}), verify, ...(readError ? { readError } : {}), ...(readError && readErrorI18n ? { readErrorI18n } : {}), ...(issue ? { issue } : {}) };
}

function checkCreateInput(input: PrCreateInput, deps: PrDraftDeps): string {
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title || title.length > 256 || /[\r\n\0]/.test(title)) throw new WireError(wire('wireGithub.pr.titleInvalid'), 'PR 제목은 1~256자, 한 줄이어야 해.');
  if (typeof input.body !== 'string' || input.body.length > 65536 || input.body.includes('\0')) throw new WireError(wire('wireGithub.pr.bodyInvalid'), 'PR 본문은 65536자 이하여야 해.');
  if (typeof input.draft !== 'boolean') throw new WireError(wire('wireGithub.pr.requestInvalid'), 'PR 만들기 요청을 확인할 수 없어.');
  if (input.sessionId !== undefined && !deps.sessionExists?.(input.sessionId)) throw new WireError(wire('wireGithub.pr.sessionMissing'), '그 대화를 찾을 수 없어.');
  return title;
}

const escapeRe = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Open PRs in the base repository for this head. Require a matching head OID when headOid is supplied. */
async function findOpen(status: Connected, folder: string, headOid?: string): Promise<{ pr?: GithubPrRecord; prs?: GithubPrRecord[]; reason?: string; reasonI18n?: WireText }> {
  const read = await readPrs(status, folder);
  if (!read.ok) return { reason: read.reason, ...withI18n(read.reasonI18n) };
  const pr = read.prs.find(item => item.state === 'OPEN' && (headOid === undefined || item.headOid === headOid));
  return { prs: read.prs, ...(pr ? { pr } : {}) };
}

async function link(store: SessionStore, status: Connected, record: GithubPrCreateRecord, pr: GithubPrRecord, prs: GithubPrRecord[] | undefined): Promise<GithubPrCreateResult> {
  for (const item of prs ?? []) if (item.number !== pr.number) await persistPr(store, { ...item, folder: await realpath(record.folder).catch(() => record.folder) });
  const linked = await linkPr(store, record, pr);
  const create = writeCreate(store, status, { ...record, stage: 'linked', at: new Date().toISOString(), number: pr.number, url: pr.url });
  return { create, pr: linked };
}

/**
 * pr-create derives repository, host and head again from the folder. Allow only one creation per key in this process.
 * Progress from pushing to pushed (head OID), creating, then linked or failed. Link an existing open PR for the same head without creating another.
 * Throw on validation errors. Return a failed record on push or creation failure.
 */
export async function createPr(store: SessionStore, folder: string, input: PrCreateInput, deps: PrDraftDeps): Promise<GithubPrCreateResult> {
  const title = checkCreateInput(input, deps);
  // Block in-app branch switching and renaming in this folder throughout creation. Set the flag first and clear it at the end.
  const top = (await gitRun(folder, ['rev-parse', '--show-toplevel'], 10_000).catch(() => undefined))?.out.trim() || folder;
  const lockedFolder = await realpath(top).catch(() => top);
  creatingFolders.set(lockedFolder, (creatingFolders.get(lockedFolder) ?? 0) + 1);
  try { return await createPrLocked(store, folder, input, deps, title); }
  finally {
    const left = (creatingFolders.get(lockedFolder) ?? 1) - 1;
    if (left > 0) creatingFolders.set(lockedFolder, left); else creatingFolders.delete(lockedFolder);
  }
}

async function createPrLocked(store: SessionStore, folder: string, input: PrCreateInput, deps: PrDraftDeps, title: string): Promise<GithubPrCreateResult> {
  const { status, identity } = await githubStatus(folder);
  if (status.kind !== 'connected' || !identity) {
    const said = 'reason' in status ? status : undefined;
    if (said && !said.reasonI18n) throw new Error(said.reason);
    throw new WireError(said?.reasonI18n ?? wire('wireGithub.pr.notConnected'), said?.reason ?? 'GitHub 에 연결되어 있지 않아.');
  }
  // Require the previewed head repository, branch and OID to match freshly derived values. Push this pinned OID.
  const expect = input.expect;
  const currentOid = (await gitRun(folder, ['rev-parse', 'HEAD'], 10_000)).out.trim();
  if (!expect || expect.headRepo.toLowerCase() !== status.headRepo.toLowerCase() || expect.headBranch !== status.headBranch || expect.headOid.toLowerCase() !== currentOid.toLowerCase()) {
    throw new WireError(wire('wireWork.pr.headChanged'), '브랜치나 커밋이 바뀌었어. 만들기 창을 다시 열어 줘.', 'pr-head-changed');
  }
  const headOid = currentOid;
  const { baseBranches } = await baseCandidates(status, folder, deps);
  if (!baseBranches.includes(input.base)) throw new WireError(wire('wireGithub.pr.baseMissing'), '고른 기준 브랜치를 기준 저장소에서 찾을 수 없어.');
  if (status.baseRepo.toLowerCase() === status.headRepo.toLowerCase() && status.headBranch === input.base) throw new WireError(wire('wireGithub.pr.sameBranch'), '기준과 같은 브랜치라 PR 을 만들 수 없어. 다른 브랜치에서 PR 을 열 수 있어.');
  const key = createKey(status);
  if (creatingNow.has(key)) throw new WireError(wire('wireGithub.pr.creating'), '같은 브랜치의 PR 을 만들고 있어.');
  creatingNow.add(key);
  try {
    const real = await realpath(folder).catch(() => folder);
    let record = writeCreate(store, status, { stage: 'pushing', at: new Date().toISOString(), base: input.base, title, draft: input.draft, ...(input.sessionId ? { sessionId: input.sessionId } : {}), folder: real });
    const fail = (reason: string, reasonI18n?: WireText): GithubPrCreateResult => ({ create: record = writeCreate(store, status, { ...record, stage: 'failed', at: new Date().toISOString(), reason, ...(reasonI18n ? { reasonI18n } : {}) }) });
    // Explicitly push the pinned OID to the head remote instead of HEAD. Use -u only when tracking is unset.
    const upstream = (await gitRun(folder, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], 10_000)).code === 0;
    const remote = identity.remote ?? 'origin';
    const args = ['push', ...(upstream ? [] : ['-u']), remote, `${headOid}:refs/heads/${status.headBranch}`];
    // As in git-changes.ts, fail without password or host prompts unless the user configured a custom SSH command.
    const env: Record<string, string> = {};
    if (!process.env.GIT_SSH_COMMAND && !process.env.GIT_SSH && (await gitRun(folder, ['config', '--get', 'core.sshCommand'], 10_000)).code !== 0) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
    const pushed = await gitRunBytes(folder, args, { timeoutMs: PUSH_TIME_MS, env });
    if (pushed.code !== 0) { const pushFail = pushFailure({ code: pushed.code, stdout: pushed.stdout, stderr: pushed.err, overflow: pushed.overflow, timedOut: pushed.timedOut }, `git ${args.join(' ')}`); return fail(pushFail.reason, pushFail.reasonI18n); }
    // Pushing an OID with -u may leave tracking unset. Set it separately on the local branch if needed. Failure must not block creation after a successful push.
    if (!upstream && (await gitRun(folder, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], 10_000)).code !== 0) {
      const local = (await gitRun(folder, ['symbolic-ref', '--short', 'HEAD'], 10_000)).out.trim();
      if (local) await gitRun(folder, ['branch', `--set-upstream-to=${remote}/${status.headBranch}`, local], 10_000).catch(() => undefined);
    }
    record = writeCreate(store, status, { ...record, stage: 'pushed', at: new Date().toISOString(), headOid });
    const before = await findOpen(status, folder);
    if (before.pr) return await link(store, status, record, before.pr, before.prs);
    record = writeCreate(store, status, { ...record, stage: 'creating', at: new Date().toISOString() });
    const dir = await mkdtemp(join(tmpdir(), 'lair-pr-'));
    let ran: GhRan;
    try {
      const file = join(dir, 'body.md');
      await writeFile(file, input.body, 'utf8');
      ran = await ghRun(['pr', 'create', '--repo', `${status.host}/${status.baseRepo}`, '--base', input.base, '--head', `${status.headRepo.split('/')[0]}:${status.headBranch}`,
        '--title', title, '--body-file', file, ...(input.draft ? ['--draft'] : [])], { cwd: folder, timeoutMs: CREATE_TIME_MS });
    } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
    finally { await rm(dir, { recursive: true, force: true }).catch(() => undefined); }
    if (ran.code === 0 && !ran.timedOut) {
      const url = new RegExp(`https://${escapeRe(status.host)}/${escapeRe(status.baseRepo)}/pull/(\\d+)`, 'i').exec(ran.stdout);
      // After gh succeeds and returns a readable number and URL, record them first. Subsequent read or save failures must not mark creation failed.
      if (url) record = writeCreate(store, status, { ...record, number: Number(url[1]), url: url[0] });
      const after = await findOpen(status, folder, headOid);
      const made = url ? after.prs?.find(item => item.number === Number(url[1])) ?? after.pr : after.pr;
      if (made) {
        try { return await link(store, status, record, made, after.prs); }
        catch (error) {
          return { create: record = writeCreate(store, status, { ...record, stage: 'linked', at: new Date().toISOString(), number: made.number, url: made.url, reason: `PR 은 만들었지만 기록을 저장하지 못했어. ${error instanceof Error ? error.message : String(error)}`, reasonI18n: wire('wireGithub.create.savedFail', { error: error instanceof Error ? error.message : String(error) }) }) };
        }
      }
      if (url) return { create: record = writeCreate(store, status, { ...record, stage: 'linked', at: new Date().toISOString(), number: Number(url[1]), url: url[0], reason: `PR 을 만들었지만 기록을 읽지 못했어. ${after.reason ?? ''}`.trim(), reasonI18n: after.reason ? wire('wireGithub.create.readFail', { reason: wireLocal(after.reasonI18n, after.reason, 'ko'), ...{ reasonEn: wireLocal(after.reasonI18n, after.reason, 'en') } }) : wire('wireGithub.create.readFailBare') }) };
      if (after.reason) return { create: record = writeCreate(store, status, { ...record, stage: 'unknown', at: new Date().toISOString(), reason: '만들었는지 알 수 없어. 다시 만들까?', reasonI18n: wire('wireGithub.create.unknown') }) };
      return fail('PR 주소를 gh 출력에서 찾지 못했어.', wire('wireGithub.create.noUrl'));
    }
    // On timeout or any other failure, look once for an open PR matching the head repository, branch and pinned OID.
    const found = await findOpen(status, folder, headOid);
    if (found.pr) return await link(store, status, record, found.pr, found.prs);
    if (found.reason !== undefined) return { create: record = writeCreate(store, status, { ...record, stage: 'unknown', at: new Date().toISOString(), reason: '만들었는지 알 수 없어. 다시 만들까?', reasonI18n: wire('wireGithub.create.unknown') }) };
    // GitHub may create the PR after a single lookup misses it. Confirm failure only on explicit rejection by GitHub.
    // Leave timeouts and other errors such as disconnections unknown so recoverCreate can retry the same head OID on the next read.
    const said = ghClassifyNative(ran.stderr || ran.stdout).reason;
    if (!ran.timedOut && CREATE_REJECTED.test(`${ran.stderr}\n${ran.stdout}`)) return said ? fail(said) : fail('gh 가 PR 을 만들지 못했어.', wire('wireGithub.create.ghFailed'));
    return { create: record = writeCreate(store, status, { ...record, stage: 'unknown', at: new Date().toISOString(),
      reason: `만들었는지 알 수 없어. 다시 만들까?${ran.timedOut ? ` (gh 가 ${CREATE_TIME_MS / 1000}초 안에 끝나지 않았어)` : said ? ` (${said})` : ''}`,
      reasonI18n: ran.timedOut ? wire('wireGithub.create.unknownTimeout', { seconds: CREATE_TIME_MS / 1000 }) : said ? wire('wireGithub.create.unknownSaid', { said }) : wire('wireGithub.create.unknown') }) };
  } finally { creatingNow.delete(key); }
}


/** Only explicit confirmation that GitHub received and rejected the PR creation request establishes failure. */
const CREATE_REJECTED = /No commits between|must be a collaborator|Resource not accessible|Could not resolve to a|Validation Failed|Head sha can't be blank|is not a valid|HTTP 40[0134]|HTTP 422|permission denied|not have permission/i;

// ---------------------------------------------------------------- Issue listing and linking

const positive = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2_147_483_647;

/** List open base repository issues via gh issue list --repo --state open --limit 50 --json ... with optional --search trimmed to 200 characters. */
export async function readIssues(folder: string, search?: string): Promise<GithubIssuesResult> {
  // Derive the repository from the folder. Never accept it from the client.
  const { status } = await githubStatus(folder);
  if (status.kind !== 'connected') return { status, issues: [] };
  const list = await ghRead<GithubIssueSummary[]>({ op: GH_READ.issues, host: status.host, base: status.baseRepo, search: typeof search === 'string' ? search : '' },
    { reason: 'gh 출력이 이슈 목록이 아니야.', reasonI18n: wire('wireGithub.issue.listNotIssues') }, folder);
  if (!list.ok) return { status, issues: [], readError: list.reason, ...(list.reasonI18n ? { readErrorI18n: list.reasonI18n } : {}) };
  return { status, issues: list.value };
}

/** Read one issue via gh issue view <number> --repo --json number,title,body,author,url,state. Limit the body to 10,000 characters and flag longer bodies as truncated. */
export async function readIssue(folder: string, number: number): Promise<GithubIssueResult> {
  // Derive the repository from the folder. Never accept it from the client.
  const { status } = await githubStatus(folder);
  if (status.kind !== 'connected') return { status };
  if (!positive(number)) return { status, readError: '이슈 번호를 확인할 수 없어.', readErrorI18n: wire('wireGithub.issue.numberInvalid') };
  const view = await ghRead<GithubIssueDetail>({ op: GH_READ.issue, host: status.host, base: status.baseRepo, number },
    { reason: 'gh 출력이 이슈가 아니야.', reasonI18n: wire('wireGithub.issue.notIssue') }, folder);
  if (!view.ok) return { status, readError: view.reason, ...(view.reasonI18n ? { readErrorI18n: view.reasonI18n } : {}) };
  return { status, issue: view.value };
}

/**
 * Record the issue on the chat started from it. The calling service already verified that the chat exists and its working directory matches folder.
 * Reread the issue from the base repository to verify existence before writing github_issue_links. Throw on read failure.
 */
export async function linkIssue(store: SessionStore, folder: string, sessionId: string, number: number): Promise<{ link: GithubIssueLink }> {
  const read = await readIssue(folder, number);
  if (read.status.kind !== 'connected') {
    const said = 'reason' in read.status ? read.status : undefined;
    if (said && !said.reasonI18n) throw new Error(said.reason);
    throw new WireError(said?.reasonI18n ?? wire('wireGithub.issue.linkNotConnected'), said?.reason ?? 'GitHub 저장소로 확인되지 않아 이슈를 연결하지 않아.');
  }
  if (!read.issue) {
    if (read.readError && !read.readErrorI18n) throw new Error(read.readError);
    throw new WireError(read.readErrorI18n ?? wire('wireGithub.issue.readFailed'), read.readError ?? '이슈를 읽지 못했어.');
  }
  const link: GithubIssueLink = { host: read.status.host, repo: read.status.baseRepo, number, title: read.issue.title, url: read.issue.url, at: new Date().toISOString() };
  store.saveGithubIssueLink(sessionId, link as unknown as Record<string, unknown>);
  return { link };
}

/** read-pr-draft uses the first link in deps.issueSessions order. Set sameRepo when host and repository match the base. */
function draftIssue(store: SessionStore, status: Connected, deps: PrDraftDeps): GithubDraftIssue | undefined {
  for (const id of deps.issueSessions?.() ?? []) {
    const link = store.readGithubIssueLink(id) as Partial<GithubIssueLink> | undefined;
    if (!link || !positive(link.number) || typeof link.host !== 'string' || typeof link.repo !== 'string') continue;
    return { host: link.host, repo: link.repo, number: link.number, title: text(link.title), url: text(link.url),
      sameRepo: link.host.toLowerCase() === status.host.toLowerCase() && link.repo.toLowerCase() === status.baseRepo.toLowerCase() };
  }
  return undefined;
}


// ---------------------------------------------------------------- Failure logs and review comments

const LOG_TIME_MS = 60_000;
const LOG_OUTPUT_LIMIT = 4 * 1024 * 1024;
const LOG_TAIL_CHARS = 20_000;

/** Accept only matching numbers in saved PR records for this folder's head (host, head repository and branch) to reject arbitrary numbers. */
async function storedPr(store: SessionStore, folder: string, number: number): Promise<GithubPrRecord | undefined> {
  const found = await gitIdentity(folder);
  if (!found.ok) return undefined;
  return (store.findGithubPrs(found.value.host, found.value.headRepo, found.value.headBranch) as unknown as GithubPrRecord[])
    .filter(pr => pr.number === number).sort((a, b) => text(b.lastCheckedAt).localeCompare(text(a.lastCheckedAt)))[0];
}

type MaskedCheckLog = { key: string; check: GithubCheck; masked: string; redactions: number; truncatedByLimit: boolean };
// Single-entry cache for AI pagination to avoid rerunning gh per page. A different log key replaces the entry.
let aiCheckLog: MaskedCheckLog | undefined;

/** Return one AI log page, defaulting to the end where failures appear if offset is absent. Adapt the result shape to the AI type, which differs from the UI type. */
function checkLogPage(log: MaskedCheckLog, offset: number | undefined): GithubCheckLogResult {
  const { check, masked, redactions, truncatedByLimit } = log;
  const total = masked.length;
  const build = (start: number) => (body: string, end: number): GithubCheckLogPage =>
    ({ kind: 'log', check, offset: start, end, textTotal: total, ...(end < total ? { nextOffset: end } : {}), text: body, redactions, truncatedByLimit });
  let start: number;
  if (offset === undefined) {
    start = total - largestFit(Math.min(total, AI_RESULT_BYTES), count => bytesOf(build(total - count)(masked.slice(total - count), total)) <= AI_RESULT_BYTES);
    // Advance one position inside a surrogate pair. Moving back could exceed the budget and clip the end.
    if (alignOffset(masked, start) !== start) start += 1;
  } else start = alignOffset(masked, Math.min(offset, total));
  const { body, end } = fitSlice(masked, start, build(start));
  return build(start)(body, end) as unknown as GithubCheckLogResult;
}

/** Redact registered secrets. If a known secret pattern shares the line, redact the entire line because either order could leave fragments. */
function maskRegistered(text: string): { text: string; count: number } {
  if (redactProviderKeys(text) === text) return { text, count: 0 };
  let count = 0;
  const lines = text.split('\n').map(line => {
    const masked = redactProviderKeys(line);
    if (masked === line) return line;
    count++;
    const { redactions } = redact(line);
    return redactions.secrets + redactions.emails > 0 ? '<redacted>' : masked;
  });
  return { text: lines.join('\n'), count };
}

/**
 * Read one failed check log only for runId and jobId matching a check on a saved PR.
 * Limit gh run view <run> --job <job> --log-failed --repo <host/base> to 60 seconds and 4 MB. Normalize CRLF to LF and retain the last 20,000 characters.
 * Redact known secret patterns via diagnostics.ts redact. Detection is incomplete, so let users review and edit in the UI before use.
 */
export async function readCheckLog(store: SessionStore, folder: string, number: number, runId: string, jobId: string, ai: { forAi?: boolean; offset?: number } = {}): Promise<GithubCheckLogResult> {
  const offset = ai.forAi === true && ai.offset !== undefined ? offsetOf(ai.offset) : undefined;
  const key = JSON.stringify([folder, number, runId, jobId]);
  // Use the cache only for continuation reads with explicit offsets. Fetch afresh without an offset.
  if (offset !== undefined && aiCheckLog?.key === key) return checkLogPage(aiCheckLog, offset);
  const pr = positive(number) ? await storedPr(store, folder, number) : undefined;
  const check = pr?.checks.find(item => item.runId === runId && item.jobId === jobId);
  if (!pr || !check) throw new WireError(wire('wireGithub.check.notOfPr'), '이 PR 의 검사가 아니야.');
  if (check.bucket === 'pending') return { kind: 'in-progress', check };
  let ran: GhRan;
  try { ran = await ghRun(['run', 'view', runId, '--job', jobId, '--log-failed', '--repo', `${pr.host}/${pr.baseRepo}`], { cwd: folder, timeoutMs: LOG_TIME_MS, limit: LOG_OUTPUT_LIMIT }); }
  catch { return { kind: 'unavailable', check, reason: 'gh 를 찾을 수 없어.', reasonI18n: wire('wireGithub.gh.notFound') }; }
  if (ran.timedOut) return { kind: 'unavailable', check, reason: `로그를 ${LOG_TIME_MS / 1000}초 안에 받지 못했어.`, reasonI18n: wire('wireGithub.check.logTimeout', { seconds: LOG_TIME_MS / 1000 }) };
  // On overflow ghRun stops and returns only the prefix received so far (truncatedByLimit).
  if (ran.code !== 0 && !ran.overflow) { const failure = classify(`${ran.stderr}\n${ran.stdout}`); return { kind: 'unavailable', check, reason: failure.reason, ...withI18n(failure.reasonI18n) }; }
  const whole = ran.stdout.replace(/\r\n/g, '\n');
  if (!whole.trim()) return { kind: 'unavailable', check, reason: '받은 실패 로그가 비어 있어(로그가 지워졌거나 실패한 단계가 없어).', reasonI18n: wire('wireGithub.check.logEmpty') };
  // Redact the full received log before taking the tail to avoid exposing partial tokens at the boundary. Count redactions across the full received log.
  // Also mask registered secrets before slicing AI pages by offset because runtime redaction cannot detect fragments.
  const registered = ai.forAi === true ? maskRegistered(whole) : { text: whole, count: 0 };
  const { text: masked, redactions } = redact(registered.text);
  const hidden = redactions.secrets + redactions.emails + redactions.paths + registered.count;
  if (ai.forAi === true) {
    aiCheckLog = { key, check, masked, redactions: hidden, truncatedByLimit: ran.overflow };
    return checkLogPage(aiCheckLog, offset);
  }
  const shown = masked.slice(-LOG_TAIL_CHARS).replace(/^[\uDC00-\uDFFF]/, '');
  const droppedChars = masked.length - shown.length;
  return { kind: 'log', check, text: shown, droppedChars, redactions: hidden, truncatedByLimit: ran.overflow };
}

/**
 * Read PR reviews only for saved PR numbers. Fetch threads via a fixed gh api graphql query (50 threads, 10 comments each).
 * Include nonempty review bodies from gh pr view --json reviews. If one source fails, return the other and record the reason in readError.
 */
export async function readPrReviews(store: SessionStore, folder: string, number: number): Promise<GithubReviewsResult> {
  const pr = positive(number) ? await storedPr(store, folder, number) : undefined;
  if (!pr) throw new WireError(wire('wireGithub.review.notOfFolder'), '이 폴더의 PR 이 아니야.');
  const ask = { host: pr.host, base: pr.baseRepo, number };
  const errors: string[] = [];
  const errorsEn: string[] = [];
  const threads = await ghRead<GithubReviewThread[]>({ op: GH_READ.threads, ...ask }, { reason: '리뷰 스레드를 읽지 못했어.', reasonI18n: wire('wireGithub.review.threadsUnreadable') }, folder);
  if (!threads.ok) { errors.push(`리뷰 스레드: ${threads.reason}`); errorsEn.push(`Review threads: ${wireLocal(threads.reasonI18n, threads.reason, 'en')}`); }
  const view = await ghRead<GithubReview[]>({ op: GH_READ.reviews, ...ask }, { reason: '' }, folder);
  if (!view.ok) { errors.push(`리뷰 본문: ${view.reason}`); errorsEn.push(`Review text: ${wireLocal(view.reasonI18n, view.reason, 'en')}`); }
  const errorArgs = { error: errors.join(' / '), errorEn: errorsEn.join(' / ') };
  return { threads: threads.ok ? threads.value : [], reviews: view.ok ? view.value : [], ...(errors.length ? { readError: errors.join(' / '), readErrorI18n: wire('wireGithub.review.readError', errorArgs) } : {}) };
}
