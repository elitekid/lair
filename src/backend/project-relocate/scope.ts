// Validate relocation destinations, compute impact, identify blockers and generate plan IDs.
// Accept readers and values only. Compare paths exclusively via withinPath and samePath. Avoid string prefix tests.
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { Project, Session, SessionFolder, WorktreeRecord } from '../../shared/contracts';
import { WireError, wire } from '../../shared/i18n/wire';
import type { RelocateBlock, RelocateBlockCode, RelocateCounts, RelocatePlan } from '../../shared/requests/project-relocate';
import type { Schedule } from '../../shared/schedules';
import { canonicalPath } from '../broad-scope';
import { projectFolder } from '../folder-placement';
import { distinctFoldersNative, folderBatchNative, moveTargetNative, scopeFlagsNative } from '../checkpoint-native';
import { delegationsOf } from '../live-copies';
import { samePath } from '../path-compare';
import { validateProjectFolders } from '../project-folders';
import { createPathMap } from './map';
import { sessionBusyReason, type SessionRelocationDeps } from '../session-relocation';
import type { ProjectSourceRecord } from '../store';

/** Inputs for destination checks. */
export interface RelocateTargetContext {
  workspaceRoot: string | null | undefined;
  dataDirectory: string;
  /** All registered projects for detecting duplicate paths. */
  projects: Iterable<Project>;
}

/**
 * Validate and return the canonical destination. Apply registration checks via projectFolder, then reject symlink components, the current path,
 * other projects' paths and nesting in either direction. Read disk synchronously via realpath.
 */
export function validateRelocateTarget(input: { projectId: string; from: string; path: string; trust: boolean; broad: boolean }, ctx: RelocateTargetContext): string {
  const placed = projectFolder(input.path, input.trust, { workspaceRoot: ctx.workspaceRoot, dataDirectory: ctx.dataDirectory, broad: input.broad });
  const given = resolve(input.path);
  const real = canonicalPath(given);
  const canonical = canonicalPath(placed);
  const others = Array.from(ctx.projects).filter(project => project.id !== input.projectId).map(project => project.path);
  const result = moveTargetNative(real, given, input.from, canonical, others);
  if (result === 1) {
    throw new WireError(wire('wireWork.relocate.linked', { path: given, canonical: real }), `새 폴더 경로에 링크가 섞여 있어 실제 경로와 다릅니다(${given} → ${real}). 실제 경로로 골라 주세요.`);
  }
  if (result === 2) throw new WireError(wire('wireWork.relocate.same'), '지금 프로젝트 폴더와 같은 경로라서 바뀔 것이 없습니다.');
  if (result === 3) throw new WireError(wire('wireWork.relocate.otherProject'), '다른 프로젝트가 이미 이 폴더를 쓰고 있어서 위치를 바꿀 수 없습니다.');
  if (result === 4) {
    throw new WireError(wire('wireWork.relocate.nested'), '지금 경로와 새 경로가 서로 안쪽에 있어서 위치를 바꿀 수 없습니다. 서로 겹치지 않는 폴더를 골라 주세요.');
  }
  return canonical;
}

/** Read-only inputs for impact calculations. */
export interface RelocateScopeDeps {
  sessions: ReadonlyMap<string, Session>;
  sessionFolders: () => Iterable<SessionFolder>;
  worktrees: () => Iterable<WorktreeRecord>;
  schedules: () => Iterable<Pick<Schedule, 'projectPath'>>;
  /** Count only reference entries from store.readProjectSources for this project. */
  sources: (projectId: string) => Iterable<Pick<ProjectSourceRecord, 'mode' | 'path'>>;
  /** Project keys for browser permissions and risky modes from store.browserProjectKeys. */
  browserKeys: () => string[];
  /** Checkpoint keys from store.checkpointKeys. */
  checkpointKeys: () => string[];
  /** Rule file write consent keys from store.ruleTargetKeys. */
  ruleTargetKeys: () => string[];
  /** Folders from PR and PR creation history via store.githubPrFolders. */
  githubPrFolders: () => string[];
}

/** Impact results. worktrees contains records with sourceRoot or prepRoot inside the old path. */
export interface RelocateScope {
  projectId: string;
  from: string;
  to: string;
  oldExists: boolean;
  counts: RelocateCounts;
  /** Sorted affected conversation IDs. */
  sessionIds: string[];
  worktrees: WorktreeRecord[];
  gitRoots: string[];
}

function directoryExists(path: string): boolean {
  try { return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true; } catch { return false; }
}

/** Migrate paths for 'removed' records but exclude them from blockers, repair and unmanaged worktree comparisons. */
export const liveWorktree = (record: WorktreeRecord): boolean => record.stage !== 'removed';

/** Compute the scope and counts of commit changes. Access disk only once to check the old path. */
export function relocateScope(deps: RelocateScopeDeps, project: Pick<Project, 'id' | 'path' | 'folders'>, to: string): RelocateScope {
  const from = project.path;
  const worktrees = [...deps.worktrees()];
  const paths: string[] = [], kinds: number[] = [];
  const add = (path: string | undefined, kind = 0) => {
    if (path === undefined) return -1;
    kinds.push(kind);
    return paths.push(path) - 1;
  };
  const trees = worktrees.map(record => [
    add(record.sourceRoot, liveWorktree(record) && record.kind === 'worktree' ? 3 : 0),
    add(record.dir), add(record.prepRoot), add(record.managedDir),
  ]);
  const byId = new Map(worktrees.map((record, i) => [record.id, trees[i][0]]));
  const sessions = [...deps.sessions.values()];
  const sessionPaths = sessions.map(session => add(session.projectPath, 2));
  const writes: number[] = [];
  for (const session of sessions) for (const item of delegationsOf(session) ?? []) if (item.write) writes.push(add(item.write.root));
  const group = (items: (string | undefined)[]) => items.map(path => path ? add(path) : -1);
  const sources = group([...deps.sources(project.id)].filter(source => source.mode === 'reference').map(source => source.path));
  const folders = group([...deps.sessionFolders()].map(folder => folder.path));
  const schedules = group([...deps.schedules()].map(schedule => schedule.projectPath));
  const browser = group(deps.browserKeys()), checkpoints = group(deps.checkpointKeys());
  const github = group(deps.githubPrFolders()), rules = group(deps.ruleTargetKeys());
  const extra = group((project.folders ?? []).map(folder => folder.path));
  const flags = scopeFlagsNative(from, to, paths, kinds);
  const inside = (index: number) => flags[index] > 0;
  const count = (indices: number[]) => indices.reduce((n, index) => n + Number(inside(index)), 0);
  const insideWorktrees = worktrees.filter((_, i) => trees[i].some(inside));
  const gitRoots = worktrees.flatMap((record, i) => flags[trees[i][0]] === 3 ? [record.sourceRoot] : []);
  const sessionIds: string[] = [];
  let rewritten = 0;
  sessions.forEach((session, i) => {
    const source = session.worktreeId ? byId.get(session.worktreeId) : undefined;
    if (session.projectId === project.id || inside(sessionPaths[i]) || (source !== undefined && inside(source))) sessionIds.push(session.id);
    if (flags[sessionPaths[i]] === 1) rewritten++;
  });
  sessionIds.sort();
  const counts: RelocateCounts = {
    sessions: rewritten, sessionFolders: count(folders), worktrees: insideWorktrees.length,
    schedules: count(schedules), sources: count(sources), browserKeys: count(browser),
    checkpoints: count(checkpoints), delegations: count(writes), githubPrs: count(github),
    ruleTargets: count(rules), extraFolders: count(extra),
  };
  return { projectId: project.id, from, to, oldExists: directoryExists(from), counts, sessionIds, worktrees: insideWorktrees, gitRoots };
}

/** Blocker inputs supplied by the service as readers and sets only. */
export interface RelocateBlockDeps extends Pick<SessionRelocationDeps, 'sessions' | 'delegationRuns' | 'mainApplying' | 'writeLocks' | 'writeHolds'> {
  workspacePath: () => string | null;
  restartRequired: () => boolean;
  active: { has: (id: string) => boolean };
  preparing: { has: (id: string) => boolean };
  /** Conversations preparing attachments or sends. */
  sendPreparing: { has: (id: string) => boolean };
  /** Conversations restarting by reopening engine sessions. */
  restarting: { has: (id: string) => boolean };
  /** Conversations executing plans. */
  planning: { has: (id: string) => boolean };
  /** Does an administrative lock such as file rollback overlap this path? */
  adminHeld: (path: string) => boolean;
  /** Is a schedule under this path running preflight checks? */
  precheckRunning: (path: string) => boolean;
  /** Is PR creation active in an overlapping folder? Check synchronously. */
  creatingPrWithin: (path: string) => boolean;
  /** Does another device own this conversation? */
  /** Is a manual or watched GitHub PR lookup active in an overlapping folder? */
  githubReadingWithin: (path: string) => boolean;
  /** Are project source reads starting or running? */
  sourceReading: (projectId: string) => boolean;
}

/** WorktreeStage values for creation, preparation and merging. */
const BUSY_STAGES: ReadonlySet<WorktreeRecord['stage']> = new Set(['creating', 'preparing', 'merging']);

/**
 * Group blockers by code and collect sessionIds. Return an empty array without blockers.
 * gitTops contains old and new Git roots. Check conversations with projectPath under either independently of affected sessionIds and include both roots in PR creation checks.
 * Skip old-alive-worktrees for 'rename' plans because rename removes the old folder. Keep the observed scope.oldExists value.
 */
export function relocateBlocks(deps: RelocateBlockDeps & Pick<RelocateScopeDeps, 'worktrees'>, scope: RelocateScope, gitTops: readonly string[] = [], kind: 'relocate' | 'rename' = 'relocate'): RelocateBlock[] {
  const found = new Map<RelocateBlockCode, { sessionIds: Set<string>; path?: string }>();
  const add = (code: RelocateBlockCode, sessionIds: Iterable<string> = [], path?: string): void => {
    const entry = found.get(code) ?? { sessionIds: new Set<string>() };
    for (const id of sessionIds) entry.sessionIds.add(id);
    if (path !== undefined && entry.path === undefined) entry.path = path;
    found.set(code, entry);
  };
  // Keep checks synchronous to avoid await between final validation and commit locking.
  const liveWorktrees = scope.worktrees.filter(liveWorktree);
  const folders = [scope.from, scope.to, ...scope.gitRoots, ...liveWorktrees.map(record => record.dir), ...gitTops];
  const keep = distinctFoldersNative(folders);
  const prFolders = folders.filter((_, i) => keep[i]);
  const prCreating: string[] = [];
  for (const folder of prFolders) if (deps.creatingPrWithin(folder)) prCreating.push(folder);
  if (!deps.workspacePath()) add('no-workspace');
  if (deps.restartRequired()) add('restart-pending');
  const blockSessionIds = new Set(scope.sessionIds);
  if (gitTops.length) {
    const sessions = [...deps.sessions.values()];
    const records = [...deps.worktrees()].filter(liveWorktree);
    const inside = folderBatchNative(gitTops, [...sessions.map(session => session.projectPath), ...records.map(record => record.sourceRoot)]);
    sessions.forEach((session, i) => { if (inside[i]) blockSessionIds.add(session.id); });
    records.forEach((record, i) => {
      if (inside[sessions.length + i]) for (const id of record.sessionIds) blockSessionIds.add(id);
    });
  }
  for (const id of [...blockSessionIds].sort()) {
    const session = deps.sessions.get(id);
    if (!session) continue;
    if (deps.active.has(id) || deps.preparing.has(id) || deps.sendPreparing.has(id) || deps.restarting.has(id) || deps.planning.has(id)) add('running', [id]);
    const busy = sessionBusyReason(deps, id);
    if (busy) add(busy, [id]);
  }
  for (const record of liveWorktrees) {
    if (BUSY_STAGES.has(record.stage)) add('worktree-busy', record.sessionIds, record.dir);
    else if (deps.adminHeld(record.dir)) add('worktree-busy', record.sessionIds, record.dir);
  }
  for (const path of [scope.from, scope.to]) if (deps.adminHeld(path)) add('worktree-busy', [], path);
  for (const path of [scope.from, scope.to]) if (deps.precheckRunning(path)) add('schedule-precheck', [], path);
  for (const folder of prCreating) add('pr-create', [], folder);
  for (const folder of prFolders) if (deps.githubReadingWithin(folder)) add('github-read', [], folder);
  if (deps.sourceReading(scope.projectId)) add('source-read');
  if (kind === 'relocate' && scope.oldExists && liveWorktrees.some(record => record.kind === 'worktree' && isAbsolute(record.dir))) add('old-alive-worktrees', [], scope.from);
  return [...found].map(([code, entry]) => ({ code, ...(entry.sessionIds.size ? { sessionIds: [...entry.sessionIds].sort() } : {}), ...(entry.path !== undefined ? { path: entry.path } : {}) }));
}

/** Match the asynchronous gitRun function in git-changes.ts. */
export type RunGit = (cwd: string, args: string[]) => Promise<{ code: number; out: string }>;

/**
 * Run git worktree list --porcelain once per Git source to find worktrees outside the main folder and known Lair directories.
 * Record failed sources in unknown instead of treating them as empty. Return both lists sorted.
 */
export async function unmanagedWorktrees(roots: readonly string[], known: readonly string[], runGit: RunGit): Promise<{ found: Array<{ root: string; path: string }>; unknown: string[] }> {
  const found: Array<{ root: string; path: string }> = [];
  const unknown: string[] = [];
  for (const root of roots) {
    let result: { code: number; out: string };
    try { result = await runGit(root, ['worktree', 'list', '--porcelain']); } catch { unknown.push(root); continue; }
    if (result.code !== 0) { unknown.push(root); continue; }
    const paths: string[] = [];
    let first = true;
    for (const line of result.out.split(/\r?\n/)) {
      if (!line.startsWith('worktree ')) continue;
      const path = line.slice(9);
      if (first) { first = false; continue; }
      // Another system's worktree, as in a repository copied from Windows, is not here to repair. Git before 2.48 prints its
      // Windows path as is, and later versions print it as a drive folder under this repository.
      if ((!isAbsolute(path) || /\/[A-Za-z]:\//.test(path)) && !existsSync(path)) continue;
      paths.push(path);
    }
    const existing = [root, ...known, ...found.map(item => item.path)];
    const keep = distinctFoldersNative([...existing, ...paths]);
    paths.forEach((path, i) => { if (keep[existing.length + i]) found.push({ root, path }); });
  }
  return { found: found.sort((a, b) => a.path.localeCompare(b.path) || a.root.localeCompare(b.root)), unknown: unknown.sort() };
}

/** Find the Git root via git rev-parse --show-toplevel. Return undefined outside Git or on failure because the destination may not exist yet. */
export async function gitTopLevel(runGit: RunGit, cwd: string): Promise<string | undefined> {
  try {
    const result = await runGit(cwd, ['rev-parse', '--show-toplevel']);
    const top = result.code === 0 ? result.out.trim() : '';
    return top === '' ? undefined : top;
  } catch { return undefined; }
}

/**
 * Check relocated subpaths synchronously only at preview and commit. For affected projectPath values under the old path, require existing destinations to be canonical, rejecting links.
 * Remap only additional folders under the old path. Recheck overlaps and limits against the new base, passing the previously approved list as stored.
 */
export function checkRelocateInside(deps: Pick<RelocateScopeDeps, 'sessions' | 'sources'>, project: Pick<Project, 'path' | 'folders'> & { id: string }, scope: RelocateScope, ctx: { dataDirectory: string }): void {
  const map = createPathMap(scope.from, scope.to);
  const seen = new Set<string>();
  const inner: string[] = [];
  for (const id of scope.sessionIds) inner.push(deps.sessions.get(id)?.projectPath ?? '');
  for (const source of deps.sources(project.id)) if (source.mode === 'reference') inner.push(source.path);
  const stored = (project.folders ?? []).map(folder => folder.path);
  map.prepare(collect => {
    inner.forEach(path => { if (path) collect(path); });
    stored.forEach(collect);
  });
  for (const projectPath of inner) {
    if (!projectPath) continue;
    const mapped = map(projectPath);
    // Unchanged means outside the old folder.
    if (mapped === projectPath || seen.has(mapped)) continue;
    seen.add(mapped);
    let real: string;
    try { real = canonicalPath(mapped); } catch { continue; }
    if (!samePath(real, mapped)) throw new WireError(wire('wireWork.relocate.linkedInside', { path: mapped }), `옮긴 뒤 하위 경로에 링크가 섞여 있어 실제 경로와 다릅니다(${mapped}).`);
  }
  if (stored.length) validateProjectFolders(scope.to, stored.map(map), { dataDirectory: ctx.dataDirectory }, stored);
}

/** Plan ID uses the first 16 SHA-256 characters of JSON containing from, to, sorted affected session IDs, counts, sorted unmanaged paths and unresolved sources. */
export function planIdOf(plan: Pick<RelocatePlan, 'from' | 'to' | 'sessionIds' | 'counts' | 'unmanagedWorktrees' | 'unmanagedUnknown' | 'rename'>): string {
  // Append old and new names only for rename plans to preserve relocation IDs.
  const text = JSON.stringify([plan.from, plan.to, [...plan.sessionIds].sort(), plan.counts, plan.unmanagedWorktrees.map(item => `${item.root}|${item.path}`).sort(), [...plan.unmanagedUnknown].sort(), ...(plan.rename ? [plan.rename.fromName, plan.rename.toName] : [])]);
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}
