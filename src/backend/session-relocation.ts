// Relocate conversation workspaces.
import { randomUUID } from 'node:crypto';
import type { Project, Relocation, Session, Snapshot } from '../shared/contracts';
import { WireError, wire, wireLocal, type WireText } from '../shared/i18n/wire';
import { rlJudgeNative } from './checkpoint-native';
import { delegationsOf } from './live-copies';
import { policyProject } from './role-policy-resolve';
import { wireReason } from './wire-reason';
import { sessionFolderProblem, validateWorkspace, within } from './workspace';

/** Machine-readable busy reasons beyond active and preparing. Includes engine terminals, owned delegations, write delegation apply, undo or scheduled apply, and file undo claims. */
export type RelocationBusy = 'terminal' | 'delegation' | 'apply' | 'restore';

/** Relocation fields. Omitted projectId infers membership from the destination, null clears it. With noFolder omit projectPath and target an empty neutral directory. */
export interface RelocationRequest { sessionId: string; projectPath?: string; noFolder?: true; expectFrom?: string; projectId?: string | null; undoOf?: string }

/** Destination and membership. noFolder identifies the neutral destination and controls the conversation's noFolder field. */
interface MovePlan { target: string; projectIdAfter: string | undefined; noFolder: boolean }

/** Request origin. ai indicates an AI app action via the gateway envelope. sessionId and turnId identify the calling conversation and request. */
export interface RelocationCaller { ai: boolean; sessionId?: string; turnId?: string }

/** AI app action result without a full Snapshot. Invoke undo unchanged to reverse the move. */
export interface AiRelocationResult {
  from: string; to: string; projectIdBefore: string | null; projectIdAfter: string | null;
  undo: { sessionId: string; projectPath: string; undoOf: string; projectId: string | null };
}

/** Self-relocation reservation. The app-action-catalog.ts classifier treats 'scheduled' as accepted, with completion still pending. */
export interface ScheduledRelocationResult { outcome: 'scheduled'; from: string; to: string; projectIdBefore: string | null; projectIdAfter: string | null; note: string; noteI18n: WireText }

/** Only service dependencies needed for relocation. Access mutable values through getters. */
export interface SessionRelocationDeps {
  workspacePath: () => string | null;
  restartRequired: () => boolean;
  active: { has: (id: string) => boolean; get: (id: string) => { turnId: string } | undefined };
  preparing: { has: (id: string) => boolean };
  checkedProject: (path: string) => string;
  /** For folderless conversations, path identifies the conversation's canonical neutral directory and is recognizes neutral roots or session directories. */
  noFolder: { path: (sessionId: string) => string; is: (path: string) => boolean };
  /** Read-only registered projects for containment checks and membership selection. */
  projects: () => ReadonlyMap<string, Project>;
  /** Read-only busy checks use conversations, delegation session IDs, conversations applying changes, write locks and file undo claims. */
  sessions: ReadonlyMap<string, Session>;
  delegationRuns: ReadonlyMap<string, { sessionId: string }>;
  mainApplying: { has: (id: string) => boolean };
  writeLocks: { has: (id: string) => boolean };
  writeHolds: ReadonlyMap<string, { kind: string; key: string }>;
  saveHead: (next: Session) => void;
  changed: () => void;
  snapshot: (sessionId: string) => Snapshot;
  /** Report failed scheduled moves through service reportError as global notices visible in the active conversation and logged by the app. */
  notifyFailed: (text: string, i18n: WireText) => void;
}

/** One in-memory self-relocation per conversation. Consume at request end. Lost on app exit. */
const reserved = new Map<string, { request: RelocationRequest }>();

/** Whether a conversation locked by its own workspace problem can move elsewhere. Preserve this composer button condition. */
export function sessionRelocatable(deps: SessionRelocationDeps, session: Session): boolean {
  if (!deps.workspacePath() || deps.restartRequired() || deps.active.has(session.id) || deps.preparing.has(session.id)) return false;
  return folderLocked(deps, session);
}

/**
 * Return membership after moving or undefined for none. Explicit projectId wins (null clears). Otherwise use the deepest enclosing registered project if different, retaining current membership if none.
 * Pass only the path to policyProject because a conversation object prioritizes old membership. The caller rejects unknown IDs.
 */
export function projectAfterMove(session: Pick<Session, 'projectId'>, target: string, projectId: string | null | undefined, projects: ReadonlyMap<string, Project>): string | undefined {
  if (projectId !== undefined) return projectId ?? undefined;
  const found = policyProject({ projectPath: target }, projects);
  return found && found.id !== session.projectId ? found.id : session.projectId;
}

/** Was the request sent to the engine or presumed sent for legacy records? */
export function dispatchedTurn(session: Session, turnId: string | undefined): boolean {
  const turn = turnId ? session.turns.find(item => item.id === turnId) : undefined;
  return Boolean(turn && turn.dispatch !== 'pending');
}

/** Check for a lock caused by the workspace itself. Treat unrelated errors as healthy to restrict worktree conversations conservatively. */
function folderLocked(deps: SessionRelocationDeps, session: Session): boolean {
  try { if (!session.noFolder) deps.checkedProject(session.projectPath); return false; }
  catch (error) { return sessionFolderProblem(error); }
}

/** One busy reason outside active and preparing, including engine terminals, owned delegations, write apply locks, scheduled applies and file undo claims on the same directory. */
export function sessionBusyReason(deps: Pick<SessionRelocationDeps, 'sessions' | 'delegationRuns' | 'mainApplying' | 'writeLocks' | 'writeHolds'>, sessionId: string): RelocationBusy | undefined {
  const session = deps.sessions.get(sessionId);
  if (!session) return undefined;
  const items = delegationsOf(session) ?? [];
  if (session.terminal?.state !== undefined && session.terminal.state !== 'ended') return 'terminal';
  if (items.some(item => item.status === 'running') || [...deps.delegationRuns.values()].some(run => run.sessionId === sessionId)) return 'delegation';
  if (deps.mainApplying.has(sessionId) || items.some(item => deps.writeLocks.has(item.id) || item.mainApply?.state === 'scheduled')) return 'apply';
  if ([...deps.writeHolds.values()].some(hold => hold.kind === 'admin' && (within(hold.key, session.projectPath) || within(session.projectPath, hold.key)))) return 'restore';
  return undefined;
}

function busyError(busy: RelocationBusy): WireError {
  switch (busy) {
    case 'terminal': return new WireError(wire('wireDoor.relocate.busyTerminal'), '엔진 터미널이 실행 중입니다. 끝난 뒤 옮겨 주세요.');
    case 'delegation': return new WireError(wire('wireDoor.relocate.busyDelegation'), '이 대화의 위임이 실행 중입니다. 위임이 끝난 뒤 옮겨 주세요.');
    case 'apply': return new WireError(wire('wireDoor.relocate.busyApply'), '위임 결과 적용이나 되돌리기가 진행 중이거나 예약되어 있습니다. 끝난 뒤 옮겨 주세요.');
    case 'restore': return new WireError(wire('wireDoor.relocate.busyRestore'), '이 폴더의 파일 되돌리기가 진행 중입니다. 끝난 뒤 옮겨 주세요.');
  }
}

const noWorkspaceError = (): WireError => new WireError(wire('wireDoor.relocate.noWorkspace'), '앱 작업 폴더가 없거나 앱을 다시 시작해야 해서 작업 폴더를 옮길 수 없습니다.');
const runningError = (): WireError => new WireError(wire('wireDoor.relocate.running'), '실행이나 첨부 확인이 끝난 뒤 옮겨 주세요.');

/**
 * Check busy state, worktree, same directory, confirmed path, undo history, destination scope and membership in order. The caller first checks execution, attachment validation and app workspace.
 * Do not save here. Repeat these checks at reservation and application.
 */
function planMove(deps: SessionRelocationDeps, session: Session, request: RelocationRequest): MovePlan {
  const busy = sessionBusyReason(deps, session.id);
  const worktree = !!session.worktreeId;
  const locked = !busy && worktree && folderLocked(deps, session);
  let root = '', target = '';
  let noFolder = false, badTarget = false;
  let targetError: unknown, projectError: unknown;

  // Even resolving a neutral path can create a directory. Defer it until the conversation is movable.
  if (!busy && (!worktree || locked)) {
    root = deps.workspacePath()!;
    noFolder = request.noFolder === true || (request.projectPath !== undefined && deps.noFolder.is(request.projectPath));
    if (noFolder) target = deps.noFolder.path(session.id);
    else if (request.projectPath !== undefined) {
      try { target = validateWorkspace(request.projectPath, undefined, 'project'); }
      catch (error) { badTarget = true; targetError = error; }
    }
  }

  const last = request.undoOf !== undefined ? session.relocations?.at(-1) : undefined;
  // JSON strings preserve exact JS equality across the UTF-8 bridge, including unpaired surrogates.
  const exact = (value: string | undefined) => JSON.stringify(value) ?? '';
  const facts = {
    busy: !!busy, worktree, locked, neutral: noFolder, given: request.projectPath !== undefined, badTarget,
    target: exact(target), current: exact(session.projectPath), expects: request.expectFrom !== undefined, expected: exact(request.expectFrom),
    undo: request.undoOf !== undefined, undoOf: exact(request.undoOf), hasLast: !!last, lastId: exact(last?.id),
    lastFrom: exact(last?.from), lastTo: exact(last?.to), fromNeutral: false,
    inside: false, registered: false, unusable: false, namesProject: false, knownProject: false,
  };
  let code = rlJudgeNative(facts);
  // Only a matching undo with a different path needs the legacy neutral directory check.
  if (code === 7 && noFolder && last && last.id === request.undoOf && session.projectPath === last.to && target !== last.from) {
    facts.fromNeutral = deps.noFolder.is(last.from);
    code = rlJudgeNative(facts);
  }

  // With scope still unknown, only 8 (ordinary path) or 0 (neutral) reaches the project checks.
  const projects = code === 8 || code === 0 ? deps.projects() : undefined;
  if (projects) {
    if (!noFolder) {
      facts.inside = within(root, target);
      facts.registered = !facts.inside && !!policyProject({ projectPath: target }, projects);
    }
    if (noFolder || facts.inside || facts.registered) {
      if (!noFolder) {
        try { deps.checkedProject(target); }
        catch (error) { facts.unusable = true; projectError = error; }
      }
      if (!facts.unusable && typeof request.projectId === 'string') {
        facts.namesProject = true;
        facts.knownProject = projects.has(request.projectId);
      }
    }
    code = rlJudgeNative(facts);
  }

  switch (code) {
    case 0: return { target, projectIdAfter: projectAfterMove(session, target, request.projectId, projects!), noFolder };
    case 1: throw busyError(busy!);
    case 2: throw new WireError(wire('wireDoor.relocate.worktree'), '작업트리 대화는 작업 폴더를 옮길 수 없습니다. 작업트리 합치기와 정리가 옛 관리 기록을 계속 쓰기 때문입니다.');
    case 3: throw new WireError(wire('wireWork.request.projectPathRequired'), '작업 폴더 경로(projectPath)가 없어. 폴더 없음으로 옮기려면 noFolder 를 함께 보내.');
    case 4: throw targetError;
    case 5: throw new WireError(wire('wireDoor.relocate.same'), '이미 이 작업 폴더를 쓰고 있어서 바뀔 것이 없습니다.');
    case 6: throw new WireError(wire('wireDoor.relocate.changed'), '승인하거나 되돌리는 사이에 이 대화의 작업 폴더가 바뀌어 옮기지 않았습니다. 다시 요청해 주세요.');
    case 7: throw new WireError(wire('wireDoor.relocate.undoMismatch'), '이 옮김은 이 대화의 마지막 옮긴 기록이 아니거나 작업 폴더가 그 뒤로 바뀌어 되돌릴 수 없습니다.');
    case 8: throw new WireError(wire('wireDoor.relocate.outside', { path: target, root }), `고른 폴더가 앱 작업 폴더와 등록한 프로젝트 밖에 있습니다(${target}). 앱 작업 폴더(${root})나 등록한 프로젝트 안의 폴더를 골라 주세요. 다른 폴더는 먼저 프로젝트로 믿고 등록해 주세요.`);
    case 9: throw projectError;
    case 10: throw new WireError(wire('wireDoor.relocate.noProject'), '소속으로 정한 프로젝트를 찾을 수 없어 옮기지 않았습니다.');
    default: throw new Error(`Invalid rl_judge result: ${code}`);
  }
}

/** Persist workspace, move history and membership in one saveHead. Mutate the existing conversation so running requests see changes. */
function commitMove(deps: SessionRelocationDeps, session: Session, plan: MovePlan): { record: Relocation; projectIdBefore: string | undefined } {
  const last = session.turns.at(-1);
  const projectIdBefore = session.projectId;
  const record: Relocation = { id: randomUUID(), from: session.projectPath, to: plan.target, at: new Date().toISOString(), ...(last ? { afterTurnId: last.id } : {}) };
  const relocations = [...(session.relocations ?? []), record].slice(-20);
  const next: Session = { ...session, projectPath: plan.target, relocations };
  if (plan.projectIdAfter === undefined) delete next.projectId;
  else next.projectId = plan.projectIdAfter;
  // Set noFolder for neutral destinations and clear it for actual directories.
  if (plan.noFolder) next.noFolder = true; else delete next.noFolder;
  deps.saveHead(next);
  session.projectPath = plan.target;
  if (plan.noFolder) session.noFolder = true; else delete session.noFolder;
  session.relocations = relocations;
  if (plan.projectIdAfter === undefined) delete session.projectId;
  else session.projectId = plan.projectIdAfter;
  deps.changed();
  return { record, projectIdBefore };
}

/**
 * Move even healthy conversations to the selected workspace. Preserve history, engine bindings and queues
 * so the next request continues the same engine conversation there. If the engine loses it, recovery hands over the full history.
 * Return Snapshot for humans and a short result for AI actions. Schedule without saving when an AI moves its own conversation during its only active request.
 */
export function relocateSessionTo(deps: SessionRelocationDeps, session: Session, request: RelocationRequest, caller: RelocationCaller): Snapshot | AiRelocationResult | ScheduledRelocationResult {
  if (!deps.workspacePath() || deps.restartRequired()) throw noWorkspaceError();
  const running = deps.active.has(session.id) || deps.preparing.has(session.id);
  const own = caller.ai && caller.sessionId === session.id;
  // Schedule only if the caller is the sole active ordinary request. Reject attachment checks, compaction, summaries without request IDs and other requests.
  const reservable = running && own && !deps.preparing.has(session.id) && caller.turnId !== undefined && deps.active.get(session.id)?.turnId === caller.turnId;
  if (running && !reservable) throw own ? new WireError(wire('wireDoor.relocate.notNow'), '지금 도는 일반 요청 하나가 아니라서 이 대화를 예약으로 옮길 수 없습니다. 첨부 확인·압축·요약이 끝난 뒤 다시 요청해 주세요.') : runningError();
  const plan = planMove(deps, session, request);
  const before = session.projectId ?? null;
  if (reservable) {
    if (reserved.has(session.id)) throw new WireError(wire('wireDoor.relocate.alreadyScheduled'), '이 대화는 이미 요청이 끝난 뒤 옮기도록 예약되어 있습니다.');
    reserved.set(session.id, { request: { ...request } });
    return { outcome: 'scheduled', from: session.projectPath, to: plan.target, projectIdBefore: before, projectIdAfter: plan.projectIdAfter ?? null,
      note: /* i18n-keep: AI app action result sent only to the model */ '이 요청이 끝나면 작업 폴더를 옮깁니다. 앱을 끄면 이 예약은 사라집니다.', noteI18n: wire('wireDoor.relocate.scheduledNote') };
  }
  const { record } = commitMove(deps, session, plan);
  if (!caller.ai) return deps.snapshot(session.id);
  return { from: record.from, to: record.to, projectIdBefore: before, projectIdAfter: plan.projectIdAfter ?? null,
    undo: { sessionId: session.id, projectPath: record.from, undoOf: record.id, projectId: before } };
}

/**
 * At ordinary request completion consume the reservation, recheck synchronously and move. Discard if proceed is false due to save failure, stop or ownership change.
 * Never throw. On failure leave the conversation in place and issue a notice identifying it.
 */
export function applyScheduledRelocation(deps: SessionRelocationDeps, session: Session, proceed: boolean): void {
  const held = reserved.get(session.id);
  if (!held) return;
  reserved.delete(session.id);
  if (!proceed) return;
  try {
    if (!deps.workspacePath() || deps.restartRequired()) throw noWorkspaceError();
    if (deps.active.has(session.id) || deps.preparing.has(session.id)) throw runningError();
    commitMove(deps, session, planMove(deps, session, held.request));
  } catch (error) {
    // Combine title and reason. Localize keyed errors in both languages and use original text for both otherwise.
    const why = wireReason(error);
    const i18n = wire('wireDoor.relocate.scheduledFailed', { title: session.title, ...why });
    deps.notifyFailed(wireLocal(i18n, why.reason, 'ko'), i18n);
  }
}
