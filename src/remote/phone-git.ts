/**
 * Phone adapter for Git branches, sync, history, worktrees and GitHub reads.
 * Route phone actions through lair:changes and lair:request, preserving PC field names in results.
 * The PC handles authorization, expect and expectHead comparisons, folder checks, occupancy and limits.
 * Inject request functions to avoid a circular import with phone.ts.
 * Use scrub from phone-shapes.ts for single-line reasons and errors that may contain paths or URLs. Scrub wire key arguments too.
 * As with failed git.push results, pass through gitFailure.output and check logs already redacted by the PC.
 */
import type { BranchResult, ChangesResult, WorktreeMergePreview } from '../shared/contracts';
import type { CommitDetail, HistoryCommit, HistoryList } from '../shared/git-history-types';
import type { GithubCheck, GithubCheckLogResult, GithubIssueDetail, GithubIssueResult, GithubIssuesResult, GithubPrRecord, GithubReadResult, GithubStatus } from '../shared/github-types';
import type { WorktreeCleanPreview, WorktreeMergeResult } from '../shared/worktree-types';
import { isWireText, type WireText } from '../shared/i18n/wire';
import { putI18n, putI18nList, scrub } from './phone-shapes';

type Json = Record<string, unknown>;

/** Include optional contract fields only when present. */
function put(target: Json, key: string, value: unknown): void {
  if (value !== undefined && value !== null) target[key] = value;
}
/** Scrub the message and forward its wire key with scrubbed arguments. */
function putSentence(target: Json, key: string, source: object, field = key): void {
  const text = (source as Json)[field];
  if (typeof text === 'string') target[key] = scrub(text);
  putI18n(target, key, source, field, true);
}
/** Copy only listed fields that are present. */
function pick(source: object, keys: readonly string[]): Json {
  const out: Json = {};
  for (const key of keys) put(out, key, (source as Json)[key]);
  return out;
}

/** changes uses lair:changes for reads and writes with PC folder checks. view reads via lair:request. change rejects read-only devices. */
export interface GitHost {
  changes(action: Json): Promise<ChangesResult>;
  view(fields: Json): Promise<unknown>;
  change(kind: string, fields: Json): Promise<unknown>;
  /** Reject an accepted PC request if the expected result field is missing. */
  lost(): Error;
}

// ── Branches ──

/** Map BranchResult to GitBranchResult. Keep only the basename of usedBy, another worktree's absolute path indicating the branch is unavailable. */
export function branchesOf(result: BranchResult): Json {
  const out: Json = {};
  put(out, 'branch', result.branch);
  put(out, 'commit', result.commit);
  if (result.branches) {
    out.branches = result.branches.map(item => {
      const entry: Json = { name: item.name, ...pick(item, ['current', 'time', 'subject']) };
      if (item.usedBy) entry.usedBy = item.usedBy.split(/[\\/]/).filter(Boolean).pop() ?? '';
      return entry;
    });
  }
  if (typeof result.done === 'string') out.done = scrub(result.done);
  return out;
}

/** Identify a branch in use by its refusal key. The dir argument contains the other worktree's absolute path. */
const BRANCH_IN_OTHER_WORKTREE_KEY = 'wireRequests.service.branchInOtherWorktree';

/**
 * For this refusal, return the message and key with dir reduced to its basename as in usedBy. Otherwise return undefined.
 * phone.ts constructs PhoneRefusal to avoid a circular import.
 */
export function otherWorktreeHidden(error: unknown): { message: string; i18n: WireText } | undefined {
  const item = error as { message?: unknown; i18n?: unknown } | null;
  const i18n = item?.i18n;
  if (!isWireText(i18n) || i18n.key !== BRANCH_IN_OTHER_WORKTREE_KEY) return undefined;
  const dir = i18n.args?.dir;
  if (typeof dir !== 'string' || !dir) return undefined;
  const base = dir.split(/[\\/]/).filter(Boolean).pop() ?? '';
  return { message: typeof item?.message === 'string' ? item.message.split(dir).join(base) : '', i18n: { key: i18n.key, args: { ...i18n.args, dir: base } } };
}

/** git.branches → PC branch-view(action list). */
export async function gitBranches(args: { folder: string }, host: Pick<GitHost, 'view'>): Promise<Json> {
  return branchesOf(await host.view({ kind: 'branch-view', action: 'list', folder: args.folder }) as BranchResult);
}

/** git.switchBranch calls branch-change (switch). The PC shows no confirmation dialog either. */
export async function gitSwitchBranch(args: { folder: string; name: string }, host: Pick<GitHost, 'change'>): Promise<Json> {
  return branchesOf(await host.change('branch-change', { action: 'switch', folder: args.folder, name: args.name }) as BranchResult);
}

// ── Fetch and pull ──

/** Map fetch and pull failures like failed git.push results, using the gitFailure category and the tail of Git output redacted by the PC. */
function gitFailureOf(failure: NonNullable<ChangesResult['gitFailure']>): Json {
  return { code: failure.code, output: failure.output };
}

/** git.fetch → PC lair:changes fetch. */
export async function gitFetch(args: { folder: string }, host: Pick<GitHost, 'changes'>): Promise<Json> {
  const result = await host.changes({ kind: 'fetch', folder: args.folder });
  const out: Json = {};
  if (result.fetched) out.fetched = { remotes: result.fetched.remotes, at: result.fetched.at };
  if (result.gitFailure) out.gitFailure = gitFailureOf(result.gitFailure);
  return out;
}

/** git.pull calls lair:changes pull. The PC compares expect exactly as shown on the phone. phone.ts already checked confirmed. */
export async function gitPull(args: { folder: string; expect: { head: string; upstream: string } }, host: Pick<GitHost, 'changes'>): Promise<Json> {
  const result = await host.changes({ kind: 'pull', folder: args.folder, expect: { head: args.expect.head, upstream: args.expect.upstream } });
  const out: Json = {};
  if (result.pulled) out.pulled = { from: result.pulled.from, count: result.pulled.count, head: result.pulled.head };
  if (result.gitFailure) out.gitFailure = gitFailureOf(result.gitFailure);
  return out;
}

// ── History ──

function historyCommitOf(commit: HistoryCommit): Json {
  return { oid: commit.oid, short: commit.short, parents: commit.parents, author: commit.author, at: commit.at, subject: commit.subject,
    refs: commit.refs.map(ref => ({ name: ref.name, kind: ref.kind, ...pick(ref, ['head']) })) };
}

/** Map HistoryList to GitHistoryList. Preserve oid and parents so the phone can compute graph coordinates. */
export function historyOf(list: HistoryList): Json {
  const out: Json = { git: list.git, newer: list.newer, commits: list.commits.map(historyCommitOf), more: list.more };
  putSentence(out, 'note', list);
  putSentence(out, 'incomplete', list);
  for (const key of ['start', 'head', 'refsMoved', 'ahead', 'behind', 'unpushed'] as const) put(out, key, list[key]);
  if (list.tips) out.tips = list.tips.map(tip => ({ name: tip.name, oid: tip.oid }));
  if (list.marks) out.marks = { unpushed: list.marks.unpushed, incoming: list.marks.incoming, ...pick(list.marks, ['truncated']) };
  return out;
}

export interface GitHistoryArgs { folder: string; skip: number; oid?: string; scope?: 'head' | 'related' | 'all'; tips?: string[]; base?: string; probe?: boolean }

/** git.history → PC lair:changes list-history. */
export async function gitHistory(args: GitHistoryArgs, host: Pick<GitHost, 'changes' | 'lost'>): Promise<Json> {
  const result = await host.changes({ kind: 'list-history', folder: args.folder, skip: args.skip,
    ...(args.oid !== undefined ? { oid: args.oid } : {}), ...(args.scope !== undefined ? { scope: args.scope } : {}), ...(args.tips !== undefined ? { tips: args.tips } : {}),
    ...(args.base !== undefined ? { base: args.base } : {}), ...(args.probe !== undefined ? { probe: args.probe } : {}) });
  if (!result.history) throw host.lost();
  return historyOf(result.history);
}

/** Map the PC CommitDetail to the contract's CommitDetail. */
export function commitDetailOf(detail: CommitDetail): Json {
  const out: Json = { oid: detail.oid, short: detail.short, parents: detail.parents, subject: detail.subject, body: detail.body, author: detail.author, authorAt: detail.authorAt,
    committer: detail.committer, committerAt: detail.committerAt, files: detail.files.map(file => ({ path: file.path, kind: file.kind, ...pick(file, ['oldPath']) })) };
  for (const key of ['bodyTruncated', 'parent'] as const) put(out, key, detail[key]);
  putSentence(out, 'incomplete', detail);
  return out;
}

/** git.commitDetail → PC read-commit. */
export async function gitCommitDetail(args: { folder: string; oid: string; parent?: string }, host: Pick<GitHost, 'changes' | 'lost'>): Promise<Json> {
  const result = await host.changes({ kind: 'read-commit', folder: args.folder, oid: args.oid, ...(args.parent !== undefined ? { parent: args.parent } : {}) });
  if (!result.commit) throw host.lost();
  return commitDetailOf(result.commit);
}

/** git.commitFile calls read-commit-file and adds oldPath and incomplete to BaseFileView. */
export async function gitCommitFile(args: { folder: string; oid: string; path: string; oldPath?: string; parent?: string }, host: Pick<GitHost, 'changes' | 'lost'>): Promise<Json> {
  const result = await host.changes({ kind: 'read-commit-file', folder: args.folder, oid: args.oid, path: args.path,
    ...(args.oldPath !== undefined ? { oldPath: args.oldPath } : {}), ...(args.parent !== undefined ? { parent: args.parent } : {}) });
  const file = result.commitFile;
  if (!file) throw host.lost();
  const out: Json = { path: file.path, kind: file.kind, before: file.before, after: file.after, viewable: file.viewable };
  put(out, 'oldPath', file.oldPath);
  putSentence(out, 'reason', file);
  putSentence(out, 'incomplete', file);
  return out;
}

// ── Worktree merge and cleanup ──

/**
 * Map a history.list-worktrees page to WorktreeListShape. Scrub only error and setup.command.
 * Keep partial entries, copying only known fields so new PC fields cannot break older phones.
 */
export function worktreeListOf(page: Json): Json {
  const items = Array.isArray(page.items) ? page.items as Json[] : [];
  const out: Json = {
    items: items.map(item => {
      const row: Json = pick(item, ['worktreeId', 'kind', 'stage', 'branch', 'folder', 'sourceRoot', 'sessionCount', 'outOfRoot', 'errorKey', 'pr']);
      row.sessions = Array.isArray(item.sessions) ? (item.sessions as Json[]).map(session => pick(session, ['id', 'title'])) : [];
      if (typeof item.error === 'string') row.error = scrub(item.error);
      const setup = item.setup as Json | undefined;
      if (setup) row.setup = { ...pick(setup, ['startedAt', 'finishedAt', 'exitCode', 'skipped']), command: typeof setup.command === 'string' ? scrub(setup.command) : '' };
      return row;
    }),
    ...pick(page, ['total', 'offset', 'nextOffset', 'matched']),
  };
  return out;
}

/** worktrees.list reads worktree-list (history.list-worktrees excluding temporary sessions). The PC filters and paginates. */
export async function worktreesList(args: { worktreeId?: string; query?: string; offset?: number }, host: Pick<GitHost, 'view'>): Promise<Json> {
  return worktreeListOf(await host.view({ kind: 'worktree-list', ...pick(args, ['worktreeId', 'query', 'offset']) }) as Json);
}

/** Map WorktreeMergePreview to the wire format. Return head unchanged as expectHead when executing. */
export function mergePreviewOf(preview: WorktreeMergePreview): Json {
  const out: Json = { base: preview.base, head: preview.head, files: preview.files.map(file => ({ path: file.path, kind: file.kind, ...pick(file, ['added', 'removed', 'binary']) })),
    dropped: preview.dropped, dirty: preview.dirty, behind: preview.behind, ahead: preview.ahead, problems: preview.problems.map(scrub), message: preview.message };
  put(out, 'sourceBranch', preview.sourceBranch);
  putSentence(out, 'error', preview);
  putI18nList(out, 'problems', preview, 'problems', preview.problems.length, true);
  return out;
}

/** worktree.mergePreview → PC worktree-merge-view(action merge). */
export async function worktreeMergePreview(args: { worktreeId: string }, host: Pick<GitHost, 'view'>): Promise<Json> {
  return mergePreviewOf(await host.view({ kind: 'worktree-merge-view', action: 'merge', worktreeId: args.worktreeId }) as WorktreeMergePreview);
}

/** Map WorktreeCleanPreview to the wire format. */
export function cleanPreviewOf(preview: WorktreeCleanPreview): Json {
  const out: Json = { head: preview.head, unmerged: preview.unmerged, tracked: preview.tracked, untracked: preview.untracked, ignored: preview.ignored, submodules: preview.submodules,
    lose: { count: preview.lose.count, names: preview.lose.names, ...pick(preview.lose, ['namesI18n']) },
    branch: { name: preview.branch.name, exists: preview.branch.exists, autoDelete: preview.branch.autoDelete } };
  put(out, 'missing', preview.missing);
  if (preview.remoteMerged) out.remoteMerged = { number: preview.remoteMerged.number, url: preview.remoteMerged.url };
  putSentence(out, 'error', preview);
  return out;
}

/** worktree.cleanPreview → PC worktree-merge-view(action clean). */
export async function worktreeCleanPreview(args: { worktreeId: string }, host: Pick<GitHost, 'view'>): Promise<Json> {
  return cleanPreviewOf(await host.view({ kind: 'worktree-merge-view', action: 'clean', worktreeId: args.worktreeId }) as WorktreeCleanPreview);
}

/** Map WorktreeMergeResult to the wire format. */
export function mergeResultOf(result: WorktreeMergeResult): Json {
  const out: Json = { outcome: result.outcome };
  putSentence(out, 'message', result);
  for (const key of ['conflicts', 'resultOid', 'status'] as const) put(out, key, result[key]);
  return out;
}

/** worktree.merge calls worktree-merge (merge). The PC checks HEAD against expectHead from the preview's head. */
export async function worktreeMerge(args: { worktreeId: string; method: 'squash' | 'merge'; message: string; expectHead: string }, host: Pick<GitHost, 'change'>): Promise<Json> {
  return mergeResultOf(await host.change('worktree-merge', { action: 'merge', worktreeId: args.worktreeId, method: args.method, message: args.message, expectHead: args.expectHead }) as WorktreeMergeResult);
}

/** worktree.clean calls worktree-merge (clean). The PC recomputes cleanup targets immediately before execution. */
export async function worktreeClean(args: { worktreeId: string; discard: boolean; deleteBranch: boolean }, host: Pick<GitHost, 'change'>): Promise<Json> {
  return mergeResultOf(await host.change('worktree-merge', { action: 'clean', worktreeId: args.worktreeId, discard: args.discard, deleteBranch: args.deleteBranch }) as WorktreeMergeResult);
}

// ── GitHub reads ──

/** Status summary without the GitHub login. The PC result already excludes tokens and credentials. */
export function githubStatusOf(status: GithubStatus): Json {
  const out: Json = { kind: status.kind, ...pick(status, ['host', 'repo', 'version', 'headRepo', 'headBranch', 'baseRepo', 'defaultBranch', 'sameAsBase']) };
  putSentence(out, 'reason', status);
  return out;
}

function githubCheckOf(check: GithubCheck): Json {
  return { kind: check.kind, name: check.name, required: check.required, bucket: check.bucket,
    ...pick(check, ['workflow', 'status', 'conclusion', 'state', 'url', 'startedAt', 'completedAt', 'runId', 'jobId', 'headOid']) };
}

/** Omit the PC folder path, createdSession and pendingSeenOid from each PR. */
function githubPrOf(pr: GithubPrRecord): Json {
  return { ...pick(pr, ['host', 'baseRepo', 'number', 'url', 'title', 'state', 'isDraft', 'headRepo', 'headBranch', 'baseBranch', 'headOid', 'reviewDecision', 'mergeable',
    'mergeStateStatus', 'mergedAt', 'closedAt', 'updatedAt', 'checksSummary', 'checksCounts', 'lastCheckedAt']), checks: pr.checks.map(githubCheckOf) };
}

/** github.prs calls lair:changes read-github. Phone views omit seen. */
export async function githubPrs(args: { folder: string; refresh?: boolean }, host: Pick<GitHost, 'changes' | 'lost'>): Promise<Json> {
  const github: GithubReadResult | undefined = (await host.changes({ kind: 'read-github', folder: args.folder, refresh: args.refresh === true })).github;
  if (!github) throw host.lost();
  const out: Json = { status: githubStatusOf(github.status), prs: github.prs.map(githubPrOf) };
  put(out, 'lastCheckedAt', github.lastCheckedAt);
  putSentence(out, 'refreshError', github);
  return out;
}

/** github.issues → PC read-issues. */
export async function githubIssues(args: { folder: string; search?: string }, host: Pick<GitHost, 'changes' | 'lost'>): Promise<Json> {
  const issues: GithubIssuesResult | undefined = (await host.changes({ kind: 'read-issues', folder: args.folder, ...(args.search !== undefined ? { search: args.search } : {}) })).issues;
  if (!issues) throw host.lost();
  const out: Json = { status: githubStatusOf(issues.status),
    issues: issues.issues.map(item => ({ number: item.number, title: item.title, labels: item.labels, assignees: item.assignees, author: item.author, updatedAt: item.updatedAt, url: item.url })) };
  putSentence(out, 'readError', issues);
  return out;
}

function githubIssueDetailOf(issue: GithubIssueDetail): Json {
  return { number: issue.number, title: issue.title, body: issue.body, truncated: issue.truncated, author: issue.author, url: issue.url, state: issue.state };
}

/** github.issue → PC read-issue. */
export async function githubIssue(args: { folder: string; number: number }, host: Pick<GitHost, 'changes' | 'lost'>): Promise<Json> {
  const result: GithubIssueResult | undefined = (await host.changes({ kind: 'read-issue', folder: args.folder, number: args.number })).issue;
  if (!result) throw host.lost();
  const out: Json = { status: githubStatusOf(result.status) };
  if (result.issue) out.issue = githubIssueDetailOf(result.issue);
  putSentence(out, 'readError', result);
  return out;
}

/** Pass through the check log text, already truncated to the tail and scrubbed of known secret patterns by the PC. */
export function checkLogOf(result: GithubCheckLogResult): Json {
  const out: Json = { kind: result.kind, check: githubCheckOf(result.check) };
  if (result.kind === 'log') Object.assign(out, pick(result, ['text', 'droppedChars', 'redactions', 'truncatedByLimit']));
  if (result.kind === 'unavailable') putSentence(out, 'reason', result);
  return out;
}

/** github.checkLog → PC read-check-log. */
export async function githubCheckLog(args: { folder: string; number: number; runId: string; jobId: string }, host: Pick<GitHost, 'changes' | 'lost'>): Promise<Json> {
  const log = (await host.changes({ kind: 'read-check-log', folder: args.folder, number: args.number, runId: args.runId, jobId: args.jobId })).checkLog;
  if (!log) throw host.lost();
  return checkLogOf(log);
}
