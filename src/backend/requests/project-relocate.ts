// Project relocation requests take only the required values and readers, without importing the service or runtime.
// Validate the destination, scope and blockers for dryRun and recheck before confirmation. deps.commit handles stored paths, archives and repair.
//
// Service dependencies (ProjectRelocateDeps)
//   Projects: project(id), projects()
//   Workspace and data: workspaceRoot(), dataDirectory(), workspacePath(), restartRequired()
//   Sessions and runs: sessions(Map), delegationRuns, mainApplying, writeLocks, writeHolds, active, preparing, sendPreparing, restarting, planning
//   Store queries: sessionFolders(), worktrees(), schedules(), sources(projectId), browserKeys(), checkpointKeys(), ruleTargetKeys(), githubPrFolders()
//   Blockers: adminHeld(path), precheckRunning(path), creatingPrWithin(path), githubReadingWithin(path), sourceReading(projectId)
//   Git: runGit(cwd, args) accepts gitRun from git-changes.ts directly.
//   Confirmation: commit(plan) records the move durably, locks and rechecks, repairs, archives, transacts in the DB and switches in-memory state.
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { WireError, wire } from '../../shared/i18n/wire';
import type { AppRequestResult, Project, SentFrom, Snapshot } from '../../shared/contracts';
import type { WireText } from '../../shared/i18n/wire';
import type { RelocatePlan, RelocateProjectRequest, RenameProjectRequest } from '../../shared/requests/project-relocate';
import { samePath } from '../path-compare';
import { reserveProjectRelocation } from '../project-relocate/deferred';
import { createPathMap } from '../project-relocate/map';
import { planRenameTarget } from '../project-relocate/rename';
import { checkRelocateInside, gitTopLevel, liveWorktree, planIdOf, relocateBlocks, relocateScope, unmanagedWorktrees, validateRelocateTarget, type RelocateBlockDeps, type RelocateScopeDeps, type RunGit } from '../project-relocate/scope';
import type { AppRequestHandlers } from './types';

export type ProjectRelocateKind = RelocateProjectRequest['kind'] | RenameProjectRequest['kind'];

/** AI confirmation deferred until its own request ends. The 'scheduled' outcome does not imply completion. */
export interface ScheduledProjectRelocation { outcome: 'scheduled'; from: string; to: string; planId: string; note: string; noteI18n: WireText }

export interface ProjectRelocateDeps extends RelocateScopeDeps, RelocateBlockDeps {
  /** Read the request ID from the service's active Map to check whether the caller is still the session's current regular request. */
  active: { has: (id: string) => boolean; get: (id: string) => { turnId: string } | undefined };
  /** Report deferred confirmation failures at request completion via a global notification (service reportError). */
  notify(text: string, i18n: WireText): void;
  project(id: string): Project | undefined;
  /** All registered projects, used to detect duplicate paths. */
  projects(): Iterable<Project>;
  /** App workspace. Registration fails if missing. */
  workspaceRoot(): string | null | undefined;
  /** App data directory, checked for overlap with external projects. */
  dataDirectory(): string;
  /** Run Git asynchronously to list unmanaged worktrees. */
  runGit: RunGit;
  /** Apply an unblocked plan or throw. With options.rename, commit also renames the folder on disk. */
  commit(plan: RelocatePlan, options?: { rename: true }): Snapshot | Promise<Snapshot>;
}

export function createProjectRelocateRequests(deps: ProjectRelocateDeps) {
  /**
   * Collect blockers once. Remove only the exempt session from 'running' and return deferred as true if removed.
   * Decide after the last await so the exemption expires if the caller finishes or a new request starts.
   */
  function blocksOf(scope: Parameters<typeof relocateBlocks>[1], tops: string[], kind: 'relocate' | 'rename', caller: SentFrom | undefined): { blocks: RelocatePlan['blocks']; deferred: boolean; exempt?: string } {
    const blocks = relocateBlocks(deps, scope, tops, kind);
    const exempt = exemptOf(caller);
    const running = exempt === undefined ? undefined : blocks.find(block => block.code === 'running' && block.sessionIds?.includes(exempt) === true);
    if (!running || exempt === undefined) return { blocks, deferred: false };
    const rest = (running.sessionIds ?? []).filter(id => id !== exempt);
    const kept = rest.length ? blocks.map(block => block === running ? { ...block, sessionIds: rest } : block) : blocks.filter(block => block !== running);
    return { blocks: kept, deferred: true, exempt };
  }

  /**
   * Only the current regular AI request qualifies. Exclude preparation, send preparation, restart and recovery planning.
   */
  function exemptOf(caller: SentFrom | undefined): string | undefined {
    if (caller?.via !== 'ai' || !caller.sessionId || !caller.turnId) return undefined;
    const id = caller.sessionId;
    if (deps.active.get(id)?.turnId !== caller.turnId) return undefined;
    if (deps.preparing.has(id) || deps.sendPreparing.has(id) || deps.restarting.has(id) || deps.planning.has(id)) return undefined;
    return id;
  }

  /** Schedule an unblocked confirmation instead of committing immediately if it used an exemption. */
  function reserve(kind: 'relocate' | 'rename', request: RelocateProjectRequest | RenameProjectRequest, current: { plan: RelocatePlan; gitTops: string[]; exempt: string; turnId: string }): ScheduledProjectRelocation {
    reserveProjectRelocation(current.exempt, { kind, turnId: current.turnId, request: { ...request }, plan: current.plan, gitTops: current.gitTops });
    return { outcome: 'scheduled', from: current.plan.from, to: current.plan.to, planId: current.plan.planId,
      note: /* i18n-keep: model-only AI action result */ '이 요청이 끝나면 프로젝트 폴더를 바꿉니다. 앱을 끄면 이 예약은 사라집니다.', noteI18n: wire('wireWork.aiResult.projectRelocateScheduled') };
  }

  /** Validate the destination, determine scope, find unmanaged worktrees, check blockers and compute the plan ID without saving. */
  async function plan(project: Project, request: RelocateProjectRequest, caller?: SentFrom): Promise<{ plan: RelocatePlan; gitTops: string[]; exempt?: string }> {
    const to = validateRelocateTarget({ projectId: project.id, from: project.path, path: request.path, trust: request.trust === true, broad: request.broad === true },
      { workspaceRoot: deps.workspaceRoot(), dataDirectory: deps.dataDirectory(), projects: deps.projects() });
    const scope = relocateScope(deps, project, to);
    checkRelocateInside(deps, project, scope, { dataDirectory: deps.dataDirectory() });
    // Query the new location for Git roots using remapped sourceRoot values from uncleared Lair worktrees and the destination's Git top level.
    const map = createPathMap(scope.from, to);
    const live = scope.worktrees.filter(liveWorktree);
    const newTop = await gitTopLevel(deps.runGit, to);
    const oldTop = scope.oldExists ? await gitTopLevel(deps.runGit, scope.from) : undefined;
    const dirs = [...deps.worktrees()].filter(liveWorktree).map(record => record.dir);
    const sources = live.filter(record => record.kind === 'worktree').map(record => record.sourceRoot);
    map.prepare(collect => { sources.forEach(collect); dirs.forEach(collect); });
    const roots: string[] = [];
    for (const root of [...sources.map(map), ...(newTop ? [newTop] : [])]) {
      if (!roots.some(item => samePath(item, root))) roots.push(root);
    }
    const known = dirs.map(map);
    const { found, unknown } = await unmanagedWorktrees(roots, known, deps.runGit);
    // A project from another system can also list relative or server worktrees. Offer only the ones that are here.
    const unmanaged = isAbsolute(scope.from) ? found : found.filter(item => existsSync(item.path));
    const gitTops = [newTop, oldTop].filter((top): top is string => top !== undefined);
    const { blocks, deferred, exempt } = blocksOf(scope, gitTops, 'relocate', caller);
    const body = { projectId: project.id, from: scope.from, to, oldExists: scope.oldExists, counts: scope.counts, sessionIds: scope.sessionIds, unmanagedWorktrees: unmanaged, unmanagedUnknown: unknown, blocks, ...(deferred ? { deferred: true as const } : {}) };
    return { plan: { kind: 'relocate-plan', planId: planIdOf({ from: scope.from, to, sessionIds: scope.sessionIds, counts: scope.counts, unmanagedWorktrees: unmanaged, unmanagedUnknown: unknown }), ...body }, gitTops, ...(exempt ? { exempt } : {}) };
  }

  /**
   * For renames, planRenameTarget validates both paths. Query Git at the current path and remap only root and path in the plan.
   * The destination does not exist yet. Relative paths stay unchanged, so skip descendant link checks and extra folder rechecks (checkRelocateInside).
   */
  async function renamePlan(project: Project, request: RenameProjectRequest, caller?: SentFrom): Promise<{ plan: RelocatePlan; gitTops: string[]; exempt?: string }> {
    const target = planRenameTarget({ workspaceRoot: deps.workspaceRoot(), dataDirectory: deps.dataDirectory(), projects: deps.projects() }, project, request.name);
    const scope = relocateScope(deps, project, target.to);
    const map = createPathMap(scope.from, target.to);
    const live = scope.worktrees.filter(liveWorktree);
    const top = await gitTopLevel(deps.runGit, scope.from);
    const roots: string[] = [];
    for (const root of [...live.filter(record => record.kind === 'worktree').map(record => record.sourceRoot), ...(top ? [top] : [])]) {
      if (!roots.some(item => samePath(item, root))) roots.push(root);
    }
    const known = [...deps.worktrees()].filter(liveWorktree).map(record => record.dir);
    const { found, unknown } = await unmanagedWorktrees(roots, known, deps.runGit);
    map.prepare(collect => {
      for (const item of found) { collect(item.root); collect(item.path); }
      unknown.forEach(collect);
    });
    const unmanaged = found.map(item => ({ root: map(item.root), path: map(item.path) }));
    const unknownMapped = unknown.map(map);
    const gitTops = top ? [top] : [];
    const { blocks, deferred, exempt } = blocksOf(scope, gitTops, 'rename', caller);
    const rename = { fromName: target.fromName, toName: target.toName };
    const body = { projectId: project.id, from: scope.from, to: target.to, oldExists: scope.oldExists, counts: scope.counts, sessionIds: scope.sessionIds, unmanagedWorktrees: unmanaged, unmanagedUnknown: unknownMapped, blocks, rename, ...(deferred ? { deferred: true as const } : {}) };
    return { plan: { kind: 'relocate-plan', planId: planIdOf({ from: scope.from, to: target.to, sessionIds: scope.sessionIds, counts: scope.counts, unmanagedWorktrees: unmanaged, unmanagedUnknown: unknownMapped, rename }), ...body }, gitTops, ...(exempt ? { exempt } : {}) };
  }

  return {
    /** dryRun only plans the rename. After the usual relocate checks (expectFrom, planId, blockers), commit(plan, { rename: true }) renames on disk first. */
    async rename(request: RenameProjectRequest, caller?: SentFrom): Promise<RelocatePlan | Snapshot | ScheduledProjectRelocation> {
      const project = deps.project(request.projectId);
      if (!project) throw new WireError(wire('wireWork.rename.noProject'));
      if (request.dryRun === true) return (await renamePlan(project, request, caller)).plan;
      if (request.expectFrom === undefined || !samePath(project.path, request.expectFrom)) {
        throw new WireError(wire('wireWork.relocate.changed'), '미리보기 뒤에 프로젝트 폴더 경로가 바뀌어서 위치를 바꾸지 않았습니다. 다시 미리보기를 해 주세요.');
      }
      const current = await renamePlan(project, request, caller);
      if (request.planId === undefined || request.planId !== current.plan.planId) {
        throw new WireError(wire('wireWork.relocate.planChanged'), '미리보기 뒤에 바뀔 내용이 달라져서 위치를 바꾸지 않았습니다. 다시 미리보기를 해 주세요.');
      }
      if (current.plan.blocks.length) throw new WireError(wire('wireWork.relocate.blocked'), '지금은 폴더 위치를 바꿀 수 없는 일이 진행 중입니다. 끝난 뒤 다시 시도해 주세요.');
      if (current.exempt !== undefined && caller?.via === 'ai' && caller.turnId) {
        // Planning awaited other work. Recheck the current request just before scheduling and block if it ended.
        if (exemptOf(caller) !== current.exempt) throw new WireError(wire('wireWork.relocate.blocked'), '지금은 폴더 위치를 바꿀 수 없는 일이 진행 중입니다. 끝난 뒤 다시 시도해 주세요.');
        return reserve('rename', request, { ...current, exempt: current.exempt, turnId: caller.turnId });
      }
      return deps.commit(current.plan, { rename: true });
    },
    /**
     * dryRun returns only the plan. Call deps.commit only if expectFrom matches the current path, planId matches the recomputed ID and no blockers remain.
     * Check the current path first so an earlier move is reported as a change instead of an identical path.
     */
    async relocate(request: RelocateProjectRequest, caller?: SentFrom): Promise<RelocatePlan | Snapshot | ScheduledProjectRelocation> {
      const project = deps.project(request.projectId);
      if (!project) throw new WireError(wire('wireWork.relocate.noProject'), '폴더 위치를 바꿀 프로젝트를 찾을 수 없습니다.');
      if (request.dryRun === true) return (await plan(project, request, caller)).plan;
      if (request.expectFrom === undefined || !samePath(project.path, request.expectFrom)) {
        throw new WireError(wire('wireWork.relocate.changed'), '미리보기 뒤에 프로젝트 폴더 경로가 바뀌어서 위치를 바꾸지 않았습니다. 다시 미리보기를 해 주세요.');
      }
      const current = await plan(project, request, caller);
      if (request.planId === undefined || request.planId !== current.plan.planId) {
        throw new WireError(wire('wireWork.relocate.planChanged'), '미리보기 뒤에 바뀔 내용이 달라져서 위치를 바꾸지 않았습니다. 다시 미리보기를 해 주세요.');
      }
      if (current.plan.blocks.length) throw new WireError(wire('wireWork.relocate.blocked'), '지금은 폴더 위치를 바꿀 수 없는 일이 진행 중입니다. 끝난 뒤 다시 시도해 주세요.');
      if (current.exempt !== undefined && caller?.via === 'ai' && caller.turnId) {
        // Planning awaited other work. Recheck the current request just before scheduling and block if it ended.
        if (exemptOf(caller) !== current.exempt) throw new WireError(wire('wireWork.relocate.blocked'), '지금은 폴더 위치를 바꿀 수 없는 일이 진행 중입니다. 끝난 뒤 다시 시도해 주세요.');
        return reserve('relocate', request, { ...current, exempt: current.exempt, turnId: caller.turnId });
      }
      return deps.commit(current.plan);
    },
  };
}

export type ProjectRelocateRequests = ReturnType<typeof createProjectRelocateRequests>;

/** Handlers by kind. */
export function projectRelocateHandlers(requests: ProjectRelocateRequests): AppRequestHandlers<ProjectRelocateKind> {
  return {
    'relocate-project': (request, _remote, _tempVisible, caller) => requests.relocate(request, caller) as Promise<AppRequestResult>,
    'rename-project': (request, _remote, _tempVisible, caller) => requests.rename(request, caller) as Promise<AppRequestResult>,
  };
}
