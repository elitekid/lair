// Defer AI-confirmed project folder moves and renames until the initiating request ends.
// Follow session-relocation.ts scheduling. Accept types only without importing the service or app-actions.
import type { Project, Session, Snapshot } from '../../shared/contracts';
import { WireError, wire, wireLocal, type WireText } from '../../shared/i18n/wire';
import type { RelocatePlan, RelocateProjectRequest, RenameProjectRequest } from '../../shared/requests/project-relocate';
import { samePath } from '../path-compare';
import { wireReason } from '../wire-reason';
import { planRenameTarget } from './rename';
import { checkRelocateInside, planIdOf, relocateBlocks, relocateScope, validateRelocateTarget, type RelocateBlockDeps, type RelocateScopeDeps } from './scope';

/** Fields for request-end validation and commit. Define locally to avoid circular imports while matching ProjectRelocateDeps in requests/project-relocate.ts. */
export interface DeferredRelocationDeps extends RelocateScopeDeps, RelocateBlockDeps {
  project(id: string): Project | undefined;
  projects(): Iterable<Project>;
  workspaceRoot(): string | null | undefined;
  dataDirectory(): string;
  commit(plan: RelocatePlan, options?: { rename: true }): Snapshot | Promise<Snapshot>;
  notify(text: string, i18n: WireText): void;
}

/** Store plan and gitTops from confirmation time to avoid querying Git again at request end. */
export interface DeferredRelocation {
  kind: 'relocate' | 'rename';
  /** Initiating request ID. Consume only when that request ends. */
  turnId: string;
  request: RelocateProjectRequest | RenameProjectRequest;
  plan: RelocatePlan;
  gitTops: string[];
}

/** One pending operation per conversation ID, held in memory until app shutdown. */
const reserved = new Map<string, DeferredRelocation>();

/** Schedule for the end of this conversation's request. Reject duplicate conversation or project reservations. */
export function reserveProjectRelocation(sessionId: string, entry: DeferredRelocation): void {
  if (reserved.has(sessionId)) throw new WireError(wire('wireWork.relocate.alreadyScheduled'), '이 프로젝트의 폴더 위치·이름 바꾸기가 이미 요청이 끝난 뒤 하도록 예약되어 있습니다.');
  for (const held of reserved.values()) {
    if (held.plan.projectId === entry.plan.projectId) throw new WireError(wire('wireWork.relocate.alreadyScheduled'), '이 프로젝트의 폴더 위치·이름 바꾸기가 이미 요청이 끝난 뒤 하도록 예약되어 있습니다.');
  }
  reserved.set(sessionId, entry);
}

/** Revalidate synchronously against current state without await. Return the valid plan or throw. */
function recheck(deps: DeferredRelocationDeps, held: DeferredRelocation): RelocatePlan {
  const project = deps.project(held.plan.projectId);
  if (!project) throw new WireError(wire('wireWork.relocate.noProject'), '폴더 위치를 바꿀 프로젝트를 찾을 수 없습니다.');
  const { request } = held;
  if (request.expectFrom === undefined || !samePath(project.path, request.expectFrom)) {
    throw new WireError(wire('wireWork.relocate.changed'), '미리보기 뒤에 프로젝트 폴더 경로가 바뀌어서 위치를 바꾸지 않았습니다. 다시 미리보기를 해 주세요.');
  }
  let to: string;
  let rename: { fromName: string; toName: string } | undefined;
  if (request.kind === 'rename-project') {
    const target = planRenameTarget({ workspaceRoot: deps.workspaceRoot(), dataDirectory: deps.dataDirectory(), projects: deps.projects() }, project, request.name);
    to = target.to;
    rename = { fromName: target.fromName, toName: target.toName };
  } else {
    to = validateRelocateTarget({ projectId: project.id, from: project.path, path: request.path, trust: request.trust === true, broad: request.broad === true },
      { workspaceRoot: deps.workspaceRoot(), dataDirectory: deps.dataDirectory(), projects: deps.projects() });
  }
  const scope = relocateScope(deps, project, to);
  if (request.kind === 'relocate-project') checkRelocateInside(deps, project, scope, { dataDirectory: deps.dataDirectory() });
  const blocks = relocateBlocks(deps, scope, held.gitTops, held.kind);
  if (blocks.length) throw new WireError(wire('wireWork.relocate.blocked'), '지금은 폴더 위치를 바꿀 수 없는 일이 진행 중입니다. 끝난 뒤 다시 시도해 주세요.');
  const planId = planIdOf({ from: scope.from, to, sessionIds: scope.sessionIds, counts: scope.counts, unmanagedWorktrees: held.plan.unmanagedWorktrees, unmanagedUnknown: held.plan.unmanagedUnknown, ...(rename ? { rename } : {}) });
  if (planId !== held.plan.planId) throw new WireError(wire('wireWork.relocate.planChanged'), '미리보기 뒤에 바뀔 내용이 달라져서 위치를 바꾸지 않았습니다. 다시 미리보기를 해 주세요.');
  return { ...held.plan, from: scope.from, to, oldExists: scope.oldExists, counts: scope.counts, sessionIds: scope.sessionIds, blocks, ...(rename ? { rename } : {}) };
}

/**
 * At request end consume the reservation, revalidate synchronously and immediately call commit, which locks before its first await.
 * Consume only for the initiating turnId. Discard if proceed is false. Report synchronous failures and commit rejections with conversation title and reason via app notifications without throwing.
 */
export function afterTurnProjectRelocation(deps: DeferredRelocationDeps, session: Session, turnId: string, proceed: boolean): void {
  const held = reserved.get(session.id);
  if (!held || held.turnId !== turnId) return;
  reserved.delete(session.id);
  if (!proceed) return;
  const fail = (error: unknown): void => {
    const why = wireReason(error);
    const i18n = wire('wireWork.relocate.scheduledFailed', { title: session.title, ...why });
    deps.notify(wireLocal(i18n, why.reason, 'ko'), i18n);
  };
  try {
    const current = recheck(deps, held);
    Promise.resolve(deps.commit(current, held.kind === 'rename' ? { rename: true } : undefined)).catch(fail);
  } catch (error) {
    fail(error);
  }
}
