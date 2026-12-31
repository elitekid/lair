// Create a branch using only the required service functions.
import { randomUUID } from 'node:crypto';
import { BRANCH_MISSING_PREFIX, ENGINE_IDS, type AppRequest, type Attachment, type BranchFirst, type BranchInput, type BranchKind, type CheckpointRecord, type Session, type SessionBranch, type SentFrom, type Snapshot, type Turn, type WorktreeRecord } from '../shared/contracts';
import type { EngineId } from '../shared/contracts';
import type { InstructionLanguage } from '../shared/engine-text';
import { wire, wireLocal, WireError, type WireText } from '../shared/i18n/wire';
import { copiedTurn } from '../logic/records';
import { branchCopyEnd, branchFill, branchStartRefusal, copiedCompactions, copiedTurnOf } from './branch-copy';
import type { CodingEngine } from './engine-contract';
import type { FileAccess } from './files';
import type { RestoreService } from './file-restore';
import { noWorkspaceError } from './file-targets';
import type { MemoryContext } from './memory-context';
import { noFolderBesides } from './no-folder';
import { message } from './requests/common';
import type { SessionStore } from './store';
import { webRefusalError, webRefusalKind } from './web-refusal';
import { wireReason } from './wire-reason';
import { gitScopeTop, hasGitCommit } from './worktrees';

import { reproducedRequestSource } from './request-source';

export interface BranchCreateDeps {
  sessions(): Map<string, Session>;
  closing(): boolean;
  workspacePath(): string | null;
  hasProject(projectId: string): boolean;
  snapshot(sessionId?: string): Snapshot;
  textLanguageOf(session: Pick<Session, 'instructionLanguage'> | undefined): InstructionLanguage;
  engineCapabilities(engine: EngineId): CodingEngine['capabilities'];
  keepEffort(engine: EngineId, model: string, effort: string | null | undefined, account?: string): string | null;
  reproduceInput(source: Session, at: number, kind: BranchKind, send: NonNullable<BranchInput['send']>): { text: string; keep: Attachment[];
    delivery?: BranchFirst['delivery']; missing: string[] };
  sendFirst(session: Session, firstId: string, spec: { text: string; attachments: Attachment[]; sentFrom?: SentFrom }): Promise<void>;
  compareStart: RestoreService['compareStart'];
  /** Copy attachments into the new chat's ownership. Validate against the source attachment root, using its neutral directory for folderless chats even without an app workspace. */
  duplicateCopies(fromSessionId: string, toSessionId: string, attachments: Attachment[]): ReturnType<FileAccess['duplicateCopies']>;
  readRestoreOp: SessionStore['readRestoreOp'];
  saveSession: SessionStore['save'];
  saveSessionWithWorktree: SessionStore['saveSessionWithWorktree'];
  saveDraft: SessionStore['saveDraft'];
  saveBranch: MemoryContext['saveBranch'];
  worktreeRecord(id: string): WorktreeRecord | undefined;
  commitWorktree(record: WorktreeRecord): void;
  reportError(text: string, i18n?: WireText): void;
  changed(): void;
}

/**
 * Create a branch by copying turns before atTurnId into a new session. Files stay untouched, so the source session can keep running.
 * Reusing requestId returns the same session. With no engine binding yet, the first real request carries the copied turns via the app's history handoff.
 */
export async function createBranchRequest(deps: BranchCreateDeps, request: Extract<AppRequest, { kind: 'branch-create' }>, sentFrom?: SentFrom): Promise<Snapshot> {
  const existing = [...deps.sessions().values()].find(item => item.branch?.requestId === request.requestId);
  if (existing) {
    if (existing.branch!.fromSessionId !== request.sessionId || existing.branch!.atTurnId !== request.atTurnId) throw new WireError(wire('wireRequests.service.branchRequestIdUsed'), '이 요청 번호는 다른 분기 대화에 이미 썼어. 새 번호로 다시 보내 줘.');
    return deps.snapshot(existing.id);
  }
  const source = deps.sessions().get(request.sessionId);
  if (!source) throw new WireError(wire('wireRequests.service.sessionMissing'), '대화를 찾을 수 없어.');
  if (source.terminal) throw new WireError(wire('wireRequests.service.terminalNoBranch'), '엔진 터미널 대화는 분기할 수 없어.');
  const at = source.turns.findIndex(turn => turn.id === request.atTurnId);
  if (at < 0) throw new WireError(wire('wireRequests.service.branchTurnMissing'), '분기할 요청을 이 대화에서 찾을 수 없어.');
  const atTurn = source.turns[at];
  const startRefusal = branchStartRefusal(Boolean(request.whole), atTurn.status, copiedTurn(atTurn));
  if (startRefusal === 'copied') throw new WireError(wire('wireRequests.service.branchFromCopied'), '분기 대화가 복사해 온 요청에서는 다시 분기할 수 없어. 원래 요청이 있는 대화에서 만들어 줘.');
  if (startRefusal === 'running') throw new WireError(wire('wireRequests.service.branchTurnRunning'), '도는 중인 요청은 복사할 수 없어. 끝난 뒤 다시 해 줘.');
  if (request.startOp !== undefined) {
    const op = deps.readRestoreOp(request.startOp);
    if (!op || op.sessionId !== source.id || op.stage !== 'done') throw new WireError(wire('wireRequests.service.branchRestoreOpMissing'), '파일을 되돌린 작업을 찾을 수 없거나 아직 끝나지 않았어. 분기 대화를 만들지 않았어.');
  }
  // Gather branch point inputs from current history if the branch sends a first request.
  const sending = request.input?.send;
  const repro = sending ? deps.reproduceInput(source, at, request.branchKind, sending) : undefined;
  // Only compare accepts engine, model and effort overrides. Otherwise inherit the source values.
  const compare = request.branchKind === 'compare';
  const engine = compare ? request.engine ?? source.engine : source.engine;
  const model = compare ? request.model ?? source.model : source.model;
  const sameEngine = (engine ?? 'codex') === (source.engine ?? 'codex');
  const account = sameEngine ? source.account : undefined;
  if (compare && engine && !ENGINE_IDS.includes(engine)) throw new WireError(wire('wireRequests.service.engineUnknown'), '모르는 엔진이야.');
  // Reject incompatible engines before creating a site-scoped chat. Repeat the check before automatically sending the first request.
  if (compare) { const refusal = webRefusalKind(engine ?? 'codex', deps.engineCapabilities(engine ?? 'codex'), source.web); if (refusal) throw webRefusalError(refusal); }
  let start: { before: CheckpointRecord; oid: string; rel: string } | undefined;
  if (compare && repro && !source.settingsAssistant) {
    const found = await deps.compareStart(source.id, atTurn.id);
    if (!found.ok) throw new WireError(wire('wireRequests.service.compareRunUnavailable', { reason: found.reasonI18n ? wireLocal(found.reasonI18n, found.reason, 'ko') : found.reason, ...{ reasonEn: found.reasonI18n ? wireLocal(found.reasonI18n, found.reason, 'en') : found.reason } }), `다른 모델로 실행한 결과를 비교할 수 없어. ${found.reason}`);
    const top = await gitScopeTop(source.projectPath);
    if (!top) throw new WireError(wire('wireRequests.service.compareRunNotGit'), '다른 모델로 실행한 결과를 비교할 수 없어. 이 폴더는 이제 Git 저장소가 아니야.');
    if (!await hasGitCommit(top, found.oid)) throw new WireError(wire('wireRequests.service.compareRunCommitGone'), '다른 모델로 실행한 결과를 비교할 수 없어. 그 요청 앞의 Git 커밋이 이 저장소에 없어(정리되었거나 다른 저장소야).');
    if (!deps.workspacePath()) throw noWorkspaceError();
    start = found;
  }
  const effort = compare ? deps.keepEffort(engine ?? 'codex', model, request.effort ?? (sameEngine && model === source.model ? source.effort : null), account)
    : source.effort ?? null;
  const id = randomUUID();
  const now = new Date().toISOString();
  const before = source.turns.slice(0, branchCopyEnd(Boolean(request.whole), at));
  const ids = new Map<string, string>();
  for (const turn of before) ids.set(turn.id, randomUUID());
  // Copy archived attachments into the new chat, including branch point attachments for the draft.
  const { text: fillText, attachments: fillAttachments } = branchFill(Boolean(request.whole), Boolean(sending), request.branchKind, request.input, atTurn.prompt);
  const mine = repro ? repro.keep : fillAttachments ? atTurn.attachments ?? [] : [];
  const wanted = [...before.flatMap(turn => turn.attachments ?? []), ...mine];
  let discard: () => Promise<void> = async () => undefined;
  const owned = new Map<string, Attachment>();
  const refused: string[] = [];
  if (wanted.length) {
    const made = await deps.duplicateCopies(source.id, id, wanted);
    discard = made.discard;
    const heldBack = wanted.length - mine.length;
    wanted.forEach((file, index) => {
      const copy = made.results[index];
      if (typeof copy !== 'string') owned.set(`${index}`, copy);
      else if (repro && index >= heldBack) refused.push(`'${file.name}'(${copy})`);
    });
  }
  if (repro) {
    // If a first-request attachment cannot be copied, abort branch creation and sending. Users can explicitly remove attachment chips in the resend editor.
    // Other missing inputs require allowMissing confirmation before sending. Stop check mode here without creating anything.
    const stop = refused.length ? `첨부(${refused.join(', ')})를 새 대화로 복사하지 못해 보내지 않았어. 분기 대화도 만들지 않았어. 첨부 칩을 빼고 다시 보내면 첨부 없이 보낼 수 있어.`
      : repro.missing.length && !sending!.allowMissing ? `${BRANCH_MISSING_PREFIX}\n${repro.missing.join('\n')}` : undefined;
    const stopI18n = refused.length ? wire('wireRequests.service.branchAttachCopyFailed', { names: refused.join(', ') }) : undefined;
    if (stop || sending!.check) {
      await discard();
      if (stop) throw stopI18n ? new WireError(stopI18n, stop) : new Error(stop);
      return deps.snapshot(source.id);
    }
  }
  try {
    // Give folderless branches and copies separate neutral directories under the same root. Await only before the change check below.
    const projectPath = source.noFolder ? await noFolderBesides(source.projectPath, id) : source.projectPath;
    if (deps.sessions().get(source.id) !== source || deps.closing()) throw new WireError(wire('wireRequests.service.sessionChangedRetry'), '그사이 대화가 바뀌었어. 다시 해 줘.');
    let index = 0;
    const attachmentIds = new Map<string, string>();
    const turns: Turn[] = before.map(turn => copiedTurnOf(turn, source.id, ids, turn.attachments?.map(() => owned.get(`${index++}`)), now, attachmentIds));
    const compactions = source.compactions?.length
      ? copiedCompactions(source.compactions, ids, new Set(turns.map(turn => turn.id))) : [];
    const base = source.title.replace(/ · (?:갈래|분기|Branch)$/, '');
    // The title suffix follows the screen language, not the language the source chat started in.
    const suffix = wireLocal(wire('wireExtra.branch.titleSuffix'), '분기', deps.textLanguageOf(undefined));
    const pending = fillAttachments ? mine.map((file, offset) => owned.get(`${index + offset}`) ?? file) : [];
    // Send only copies owned by the new chat on the first request. Report unreadable copies as missing inputs.
    const firstAttachments: Attachment[] = [];
    const missing = [...repro?.missing ?? []];
    if (repro) mine.forEach((_file, offset) => { const copy = owned.get(`${index + offset}`); if (copy) firstAttachments.push(copy); });
    if (repro && !repro.text.trim() && !firstAttachments.length && !repro.delivery) throw new WireError(wire('wireRequests.service.branchInputGone'), '다시 보낼 수 있는 입력이 남지 않았어. 분기 대화를 만들지 않았어.');
    const firstId = repro ? randomUUID() : undefined;
    const firstFileIds = new Map(mine.map((file, offset) => [file.id, owned.get(`${index + offset}`)?.id]));
    const first: BranchFirst | undefined = repro && firstId ? { id: firstId,
      ...(repro.delivery ? { delivery: repro.delivery } : {}),
      ...reproducedRequestSource(atTurn, { id: firstId, copyMessage: request.branchKind !== 'edit', copyResults: Boolean(repro.delivery),
        attachmentId: id => firstFileIds.get(id) }),
      // Carry the replayed request's effective reply language into the first request.
      ...(atTurn.answerLanguage ? { answerLanguage: atTurn.answerLanguage.code } : {}),
      // Reuse original excerpts only for alternate answers and comparisons. Reread for edits and rewinds.
      ...((request.branchKind === 'regenerate' || request.branchKind === 'compare') && atTurn.chatRefs?.length ? { chatRefs: structuredClone(atTurn.chatRefs) } : {}) } : undefined;
    const branch: SessionBranch = { rootId: source.branch?.rootId ?? source.id, fromSessionId: source.id, atTurnId: atTurn.id, kind: request.branchKind,
      ...(request.startOp ? { startOp: request.startOp } : {}), requestId: request.requestId, ...(first ? { first } : {}),
      ...(missing.length ? { missing: missing.slice(0, 20) } : {}),
      ...(compare && repro ? { compare: start ? { where: 'worktree' as const, origin: start.before.id, head: start.oid } : { where: 'folder' as const } } : {}), createdAt: now };
    const session: Session = { id, title: source.settingsAssistant ? source.title : `${base} · ${suffix}`.slice(0, 120).replace(/[\uD800-\uDBFF]$/, ''), projectPath, ...(engine ? { engine } : {}), model,
      // Inherit only the assistant role and target. Leave suggestion cards behind.
      ...(source.settingsAssistant ? { settingsAssistant: { ...source.settingsAssistant }, customTitle: true }
        : {}),
      ...(effort ? { effort } : {}), ...(source.web ? { web: structuredClone(source.web) } : {}), ...(account ? { account } : {}),
      // Keep memory disabled if it was off in the source chat.
      ...(source.memoryOff ? { memoryOff: true as const } : {}),
      // Folderless branches and copies stay folderless and use their own neutral directories.
      ...(source.noFolder ? { noFolder: true as const } : {}),
      ...(source.mcpOff?.length ? { mcpOff: [...source.mcpOff] } : {}),
      ...(source.approvalOverride ? { approvalOverride: source.approvalOverride } : {}),
      ...(source.folderId !== undefined ? { folderId: source.folderId } : {}),
      // Inherit project membership only while the source project remains registered.
      ...(source.projectId !== undefined && deps.hasProject(source.projectId) ? { projectId: source.projectId } : {}),
      ...(source.worktreeId && !start ? { worktreeId: source.worktreeId } : {}),
      ...(start ? { isolation: { kind: 'worktree' as const, from: { oid: start.oid, checkpointId: start.before.id, rel: start.rel } } } : {}),
      createdAt: now, updatedAt: now, seenAt: now, turns, instructionLanguage: deps.textLanguageOf(source), ...(compactions.length ? { compactions } : {}),
      ...(pending.length ? { pendingAttachments: structuredClone(pending) } : {}), branch };
    const record = source.worktreeId && !start ? deps.worktreeRecord(source.worktreeId) : undefined;
    if (record) deps.saveBranch(source.id, session, inside => deps.saveSessionWithWorktree(session, { ...record, sessionIds: [...new Set([...record.sessionIds, id])], lastUsedAt: now }, inside));
    else deps.saveBranch(source.id, session, inside => deps.saveSession(session, inside));
    if (record) deps.commitWorktree({ ...record, sessionIds: [...new Set([...record.sessionIds, id])], lastUsedAt: now });
    deps.sessions().set(id, session);
    if (fillText !== undefined && fillText.trim()) {
      try { deps.saveDraft(id, fillText.slice(0, 50_000).replace(/[\uD800-\uDBFF]$/, ''), 0); }
      catch (error) { deps.reportError(`분기 대화의 입력창에 요청 글을 채우지 못했어. ${message(error)}`, wire('wireWork.notice.branchDraftNotFilled', wireReason(error))); }
    }
    if (repro && first) {
      deps.changed();
      await deps.sendFirst(session, first.id, { text: repro.text, attachments: firstAttachments,
        // Inherit the branching request's source so approvalFor applies the narrower permissions to the first request.
        ...(sentFrom ? { sentFrom } : {}) });
    }
  } catch (error) {
    // sendFirst records send errors on the branch. Only errors before saving the branch reach here.
    if (!deps.sessions().has(id)) await discard();
    throw error;
  }
  deps.changed();
  return deps.snapshot(id);
}
