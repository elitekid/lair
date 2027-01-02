import type { ImportedThreads } from './store-live';
import { logTargetSwitch } from './app-log';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { isAcpEngine, isEngineOn } from '../logic/engines';
import { decisionEngineOrder } from './process-decision-state';
import { pickStartEngine } from '../logic/start-engine-pick';
import type { EngineEnabled } from '../shared/engine-release-data';
import type { RecoveryStep } from '../shared/recovery-types';
import type { AppRequest, AppRequestResult, EngineAccount, EngineCapabilities, EngineId, Project, Session, SessionFolder, Snapshot } from '../shared/contracts';
import type { StartChoice } from '../shared/start-choice';
import type { InstructionLanguage } from '../shared/engine-text';
import { wire, WireError, t as wireText } from '../shared/i18n/wire';
import { createFolderOf, withoutFolderPlace } from './no-folder';
import { defaultFolderFor } from './project-default-folder';
import { createLayerField } from './requests/auto-compact';
import { explicitSpeed, type SpeedLists } from './requests/session-model';
import { DEFAULT_ACCOUNT } from './role-policy-resolve';
import { inheritedPlace, parentLinkFor, type PlaceKnown, type SubSessionDeps } from './sub-sessions';
import { choiceAccount, pickForStart, recoveryStartInput, type StartAccountDeps } from './start-account';
import { createWebOf, webRefusalKind } from './web-refusal';

export interface SessionCreateDeps {
  dataDirectory(): string;
  markTemporary(sessionId: string): void;
  save(session: Session, inside?: () => void): void;
  saveImportedThreads(id: string, fields: ImportedThreads, save: () => void): void;
  saveSessionWithDefaultFolder(session: Session, folder: SessionFolder, project: Project): void;
  projects(): Map<string, Project>;
  folders(): Map<string, SessionFolder>;
  checkedProject(path: string): string;
  assertPickable(account: string): void;
  accountById(id: string): Pick<EngineAccount, 'engine'> | undefined;
  /** Check whether a new target can use the engine login. Reject removed logins. */
  assertEngineLogin(engine: EngineId): void;
  capabilities(engine: EngineId): EngineCapabilities;
  explicitEffort(engine: EngineId, model: string, effort: string | null | undefined, account: string | undefined, strict: boolean): string | null;
  sessionModelDeps(): SpeedLists;
  newChatLanguage(): InstructionLanguage;
  subSessionDeps(): SubSessionDeps;
  workspacePath(): PlaceKnown['workRoot'];
  isChatFolderRoot(path: string): boolean;
  sessions(): Pick<Map<string, Session>, 'set'>;
  changed(sessionId: string): void;
  snapshot(sessionId: string): Snapshot;
  startAccount: StartAccountDeps;
  startFallbackOrder(parentId: string | undefined): readonly RecoveryStep[] | undefined;
  engineEnabled(): EngineEnabled;
}

export function createSessionCreator(deps: SessionCreateDeps, allowStartCredits = true) {
  /**
   * Resolve the additional account ID to save. Omission means engine login for older clients and 'default' explicitly requests it. Store no ID for either.
   * Reject both forms if the engine login was removed. Request validation already rejects null.
   */
  function createAccountOf(request: Extract<AppRequest, { kind: 'create-session' }>): string | undefined {
    const engine = request.engine ?? 'codex';
    if (request.account === undefined || request.account === DEFAULT_ACCOUNT) {
      deps.assertEngineLogin(engine);
      return undefined;
    }
    deps.assertPickable(request.account);
    if (deps.accountById(request.account)?.engine !== engine) {
      throw new WireError(wire('wireRequests.service.newSessionAccountMissing'), '새 대화에 고른 계정을 찾을 수 없어. 모델 버튼에서 계정을 다시 골라 줘.');
    }
    return request.account;
  }

  function accountForStart(request: Extract<AppRequest, { kind: 'create-session' }>, creditsAllowed = true, policySessionId?: string) {
    const preferredAccount = createAccountOf(request);
    if (request.accountAuto !== true) return { request, account: preferredAccount, choice: undefined };
    const { model, effort, speed } = request;
    const engine = request.engine ?? 'codex';
    const now = Date.now();
    const parentId = request.parentSessionId ?? policySessionId;
    let order: readonly RecoveryStep[] | undefined;
    const result = pickForStart({ engine, model, effort: effort ?? undefined,
      speed: speed ?? undefined, preferredAccount, creditsAllowed, now,
      checkSingleLimit: () => {
        order = deps.startFallbackOrder(parentId);
        return !!order?.length;
      } }, deps.startAccount);
    if (result.account && result.account !== preferredAccount) deps.assertPickable(result.account);
    if (!result.choice?.allBlocked) return { request, ...result };
    order ??= deps.startFallbackOrder(parentId);
    if (!order?.length) return { request, ...result };
    const enabled = deps.engineEnabled();
    const inputs = [];
    for (const index of decisionEngineOrder(engine, order)) {
      const step = order[index];
      if (!isEngineOn(step.engine, enabled) || (request.terminal && isAcpEngine(step.engine))
        || (request.temporary && (isAcpEngine(step.engine) || step.engine === 'grok'))) continue;
      if (request.web && webRefusalKind(step.engine, deps.capabilities(step.engine), request.web)) continue;
      inputs.push(recoveryStartInput(step, creditsAllowed, now, deps.startAccount));
    }
    const picked = pickStartEngine(engine, inputs);
    if (!picked) return { request, ...result };
    if (picked.account) deps.assertPickable(picked.account);
    const choice = { engine, toEngine: picked.engine, toModel: picked.model,
      fromAccount: result.choice.fromAccount, toAccount: choiceAccount(picked.engine, picked.account, deps.startAccount),
      reason: result.choice.reason, ...(result.choice.scope ? { scope: result.choice.scope } : {}) };
    return { request: { ...request, engine: picked.engine, model: picked.model, effort: undefined, speed: undefined },
      account: picked.account, choice };
  }

  /** Keep temporary sessions in memory only, without folders, default organization folders, worktrees or persistence. Ignore folderId and isolation. */
  function createTemporary(request: Extract<AppRequest, { kind: 'create-session' }>, strict = false, policySessionId?: string): AppRequestResult {
    if (isAcpEngine(request.engine ?? 'codex')) throw new WireError(wire('wireWork.request.temporaryAcp'));
    if ((request.engine ?? 'codex') === 'grok') throw new WireError(wire('wireWork.request.temporaryGrok'));
    if (request.terminal) throw new WireError(wire('wireWork.request.temporaryTerminal'));
    const owner = request.projectId !== undefined ? deps.projects().get(request.projectId) : undefined;
    if (request.projectId !== undefined && !owner) throw new WireError(wire('wireRequests.service.newSessionProjectMissing'), '새 대화의 프로젝트를 찾을 수 없어. 등록이 해제됐는지 확인해 줘.');
    const { path, noFolder, id } = createFolderOf(deps.dataDirectory(), request, undefined, folder => deps.checkedProject(folder));
    const { request: selected, account, choice } = accountForStart(request, allowStartCredits, policySessionId);
    request = selected;
    const createWeb = createWebOf(request, engine => deps.capabilities(engine));
    const now = new Date().toISOString();
    const effort = deps.explicitEffort(request.engine ?? 'codex', request.model, request.effort, account, strict);
    const speed = explicitSpeed(deps.sessionModelDeps(), request.engine ?? 'codex', request.model, request.speed, account);
    const session: Session = { id, title: '', projectPath: path, engine: request.engine ?? 'codex',
      model: request.model, ...(effort ? { effort } : {}), ...(speed ? { speed } : {}), ...(createWeb ? { web: createWeb } : {}),
      createdAt: now, updatedAt: now, seenAt: now, turns: [], temporary: true, instructionLanguage: deps.newChatLanguage(),
      ...(account ? { account } : {}), ...(choice ? { startChoice: choice } : {}), ...(owner ? { projectId: owner.id } : {}), ...(noFolder ? { noFolder: true as const } : {}) };
    // Register the ID first so no subsequent save path can write this session to disk.
    deps.markTemporary(session.id);
    deps.sessions().set(session.id, session);
    if (choice) logTargetSwitch(session.id, choice);
    deps.changed(session.id);
    return deps.snapshot(session.id);
  }

  /**
   * Create, save and list a new session. Apply identical checks to create-session requests and scheduled runs.
   * extra supplies the ID, title and schedule marker chosen in advance for scheduled runs.
   */
  function createSessionFrom(request: Extract<AppRequest, { kind: 'create-session' }>, extra?: { id: string; title: string; scheduled: NonNullable<Session['scheduled']>; startChoice?: StartChoice },
    inherit?: InstructionLanguage, seed?: (session: Session) => void | ImportedThreads, policySessionId?: string): Session {
    const { path, noFolder, id } = createFolderOf(deps.dataDirectory(), request, extra?.id, folder => deps.checkedProject(folder));
    // Ignore worktree and session directory reservations for folderless sessions even if supplied.
    request = withoutFolderPlace(request, noFolder);
    const parentDeps = deps.subSessionDeps();
    request = { ...request, ...inheritedPlace(request, path, { projects: deps.projects(), folders: deps.folders(), worktree: parentDeps.containingWorktree, workRoot: deps.workspacePath() }, parentDeps) };
    if (request.folderId !== undefined && !deps.folders().has(request.folderId)) throw new WireError(wire('wireRequests.service.newSessionFolderMissing'), '새 대화를 넣을 폴더를 찾을 수 없어.');
    const owner = request.projectId !== undefined ? deps.projects().get(request.projectId) : undefined;
    if (request.projectId !== undefined && !owner) throw new WireError(wire('wireRequests.service.newSessionProjectMissing'), '새 대화의 프로젝트를 찾을 수 없어. 등록이 해제됐는지 확인해 줘.');
    const { request: selected, account, choice } = extra?.startChoice
      ? { request, account: createAccountOf(request), choice: extra.startChoice }
      : accountForStart(request, allowStartCredits && !extra?.scheduled, policySessionId);
    request = selected;
    if (request.terminal && isAcpEngine(request.engine ?? 'codex')) throw new WireError(wire('wireRequests.service.terminalNotOpenable'), '이 엔진은 터미널로 열 수 없습니다.');
    if (request.isolation && request.terminal) throw new WireError(wire(request.isolation.kind === 'copy' ? 'wireRequests.service.terminalCopyIsolation' : 'wireRequests.service.terminalWorktreeIsolation'), `엔진 터미널 대화는 ${request.isolation.kind === 'copy' ? '격리 복사본' : '새 작업트리'}로 시작할 수 없어.`);
    const createWeb = createWebOf(request, engine => deps.capabilities(engine));
    const now = new Date().toISOString();
    const parent = parentLinkFor(request, now, parentDeps);
    // For Claude and Grok engine terminals the app assigns the CLI session ID in advance.
    const terminal = request.terminal ? { terminal: (request.engine ?? 'codex') === 'codex' ? {} : { cliSession: randomUUID() } } : {};
    const effort = deps.explicitEffort(request.engine ?? 'codex', request.model, request.effort, account, request.effortStrict === true);
    // Accept a speed selected during session creation only if the chosen model reports it in the account's own list.
    const speed = explicitSpeed(deps.sessionModelDeps(), request.engine ?? 'codex', request.model, request.speed, account);
    const session: Session = { id, title: extra?.title ?? (noFolder ? '' : basename(path) || path), projectPath: path, engine: request.engine ?? 'codex',
      ...(noFolder ? { noFolder: true as const } : {}), ...terminal, model: request.model, ...(effort ? { effort } : {}), ...(speed ? { speed } : {}), ...(createWeb ? { web: createWeb } : {}),
      // Shared memory opt-out selected during session creation.
      ...(request.memoryOff === true ? { memoryOff: true as const } : {}),
      ...createLayerField(request),
      ...(request.isolation?.kind === 'copy' ? { isolation: { kind: 'copy' as const } }
        : request.isolation ? { isolation: { kind: 'worktree' as const, ...(request.isolation.base !== undefined ? { base: request.isolation.base } : {}) } } : {}),
      createdAt: now, updatedAt: now, seenAt: now, turns: [], instructionLanguage: inherit ?? deps.newChatLanguage(),
      ...(account ? { account } : {}), ...(choice ? { startChoice: choice } : {}), ...(request.folderId !== undefined ? { folderId: request.folderId } : {}),
      ...(owner ? { projectId: owner.id } : {}), ...(extra?.scheduled ? { scheduled: extra.scheduled } : {}), ...(parent ? { parent } : {}) };
    // For new projectless sessions opened at the app workspace root, create a session folder on the first turn. Never infer this later from the path alone.
    if (request.place !== 'here' && !request.terminal && !request.isolation && deps.isChatFolderRoot(path)) session.chatFolder = { root: path };
    const threads = seed?.(session);
    const save = (write: () => void) => threads ? deps.saveImportedThreads(session.id, threads, write) : write();
    const placement = parent ? parentDeps.childPane(parent.sessionId, session.id, 'open', session) : undefined;
    // Project sessions use the default organization folder. Request folderId takes precedence and children inherit the parent's folder including none (inheritedPlace). project-default-folder.ts selects or creates it. Save folder, link and session in one transaction.
    if (owner && request.folderId === undefined && !parent) {
      const pick = defaultFolderFor(owner, deps.folders(), now, deps.projects());
      session.folderId = pick.folder.id;
      const linked = pick.linked;
      if (!linked) save(() => deps.save(session));
      else {
        save(() => deps.saveSessionWithDefaultFolder(session, pick.folder, linked));
        deps.folders().set(pick.folder.id, pick.folder);
        deps.projects().set(linked.id, linked);
      }
    } else save(() => deps.save(session, placement?.write));
    deps.sessions().set(session.id, session);
    if (choice) logTargetSwitch(session.id, choice);
    placement?.committed();
    deps.changed(session.id);
    return session;
  }

  function create(request: Extract<AppRequest, { kind: 'create-session' }>, policySessionId?: string): AppRequestResult {
    if (request.temporary) return createTemporary(request, request.effortStrict === true, policySessionId);
    const session = createSessionFrom(request, undefined, undefined, created => {
      if (!created.terminal) created.title = wireText.in(deps.newChatLanguage(), 'wireWork.title.newChat');
    }, policySessionId);
    return deps.snapshot(session.id);
  }

  return { create, createAccountOf, createTemporary, createSessionFrom };
}
