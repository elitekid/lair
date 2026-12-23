import { randomUUID } from 'node:crypto';
import { WireError, wire, wireKo } from '../shared/i18n/wire';
import type { Approval } from '../shared/approval';
import type { AppRequest, Session, SentFrom, Snapshot, Turn } from '../shared/contracts';
import type { ApprovalDecision } from './engine-contract';
import type { AppActionRunner } from './app-actions';
import type { BrowserCowork } from './browser-cowork';
import type { SteerChain } from './steer-steps';
import { adoptAnswerOrigin, markOriginAdopted, stampAnswered, withAiAnswerer } from './approval-answer';
import { sameAnswers, validAnswers } from './approval-shapes';
import { addCommandAllow } from './command-allows';
import { insideNoFolderChat } from './no-folder';
import { setProgress } from './run-end';

type RespondApproval = Extract<AppRequest, { kind: 'respond-approval' }>;

/** Service dependencies of respondApproval. */
export interface ApprovalRespondDeps {
  session(id: string): Session | undefined;
  /** Load approvals, progress and forwarded text from the DB for a skeletal turn. */
  fillTurn(session: Session, turn: Turn): void;
  isCurrent(session: Session, turn: Turn): boolean;
  /** Has the current run received a stop signal? Throws without a run. Call only after isCurrent succeeds. */
  activeAborted(sessionId: string): boolean;
  /** Source claimed by the active run in this chat. */
  activeClaim(sessionId: string): SteerChain['claim'] | undefined;
  waiting(approvalId: string): boolean;
  checkedProject(path: string): string;
  /** Check settings.approvalConsent only for escalation to full access. */
  approvalConsent(): boolean;
  /** Save the chat header and request row including approvals atomically. A throw leaves no changes. */
  save(session: Session): void;
  storageFault(error: unknown): void;
  stop(sessionId: string): void;
  requestPlanStop: AppActionRunner['requestPlanStop'];
  actionScope: BrowserCowork['actionScope'];
  releaseApproval(id: string, decision: ApprovalDecision): void;
  changed(sessionId: string): void;
  snapshot(sessionId: string): Snapshot;
  humanSent: BrowserCowork['waits']['humanSent'];
  /** True only for a newly accepted form. Duplicate submissions return false. */
  respondElicitation(session: Session, turn: Turn, approval: Approval, request: RespondApproval): boolean;
}

/** Leave the active turn untouched until the approval or tool form is saved. */
export function copyApprovalTurn(session: Session, turn: Turn, approval: Approval) {
  const updatedTurn = structuredClone(turn);
  const updated = { ...session, turns: session.turns.map(item => item === turn ? updatedTurn : item) };
  const updatedApproval = updatedTurn.approvals!.find(item => item.id === approval.id)!;
  return { updated, updatedTurn, updatedApproval };
}

export function respondApproval(deps: ApprovalRespondDeps, answer: RespondApproval, sentFrom?: SentFrom): Snapshot {
  // Record the answering chat for AI app actions. Apply the same checks as for human answers.
  const request = withAiAnswerer(answer, sentFrom);
  const session = deps.session(request.sessionId);
  const turn = session?.turns.find(turn => turn.id === request.turnId);
  if (session && turn) deps.fillTurn(session, turn); // Load approvals before searching a skeletal turn.
  const approval = turn?.approvals?.find(approval => approval.id === request.approvalId);
  if (!session || !turn || !approval || approval.attemptId !== request.attemptId || turn.attemptId !== request.attemptId) {
    throw new WireError(wire('wireRequests.approval.notFound'), '이 실행에 해당하는 승인 요청을 찾을 수 없어.');
  }
  // Allow persistent chat permission only for accepted command approvals marked repeat.
  const allowSession = request.allowFor === 'session';
  if (request.allowFor !== undefined && (!allowSession || approval.kind !== 'command' || !approval.repeat || request.decision !== 'accept')) {
    throw new WireError(wire('wireWork.commandAllows.notAllowed'));
  }
  // Allow AI continuation only when accepting a browser handoff.
  if (request.handoff !== undefined && (request.handoff !== 'agent' || approval.kind !== 'browser-handoff' || request.decision !== 'accept')) {
    throw new WireError(wire('wireWork.handoffAgent.notAllowed'));
  }
  if (approval.kind === 'elicitation') {
    if (deps.respondElicitation(session, turn, approval, request)) {
      if (request.decision === 'accept') deps.humanSent(session, sentFrom, request.decision, 'card');
      deps.changed(session.id);
    }
    return deps.snapshot(session.id);
  }
  // The stop button reuses cancel on a running app action plan card to stop after the current step.
  if (approval.kind === 'app-action' && request.decision === 'cancel' && approval.appAction?.plan?.state === 'running' && request.content === undefined) {
    if (!deps.requestPlanStop(approval.id)) throw new WireError(wire('wireRequests.approval.planNotStoppable'), '이미 끝났거나 멈출 수 없는 계획이야.');
    return deps.snapshot(session.id);
  }
  if (request.decision === 'cancel' || request.content !== undefined) throw new WireError(wire('wireRequests.approval.noCancelOrContent'), '이 승인에는 취소나 입력값을 보낼 수 없어.');
  const decision = request.decision === 'accept' ? 'accepted' : 'declined';
  const asking = approval.kind === 'question';
  // Return the stored choice on retries without resending to the engine. Require identical answers to detect conflicts across devices.
  if (approval.status === decision) {
    if ((approval.allowedFor === 'session') !== allowSession) throw new WireError(wire('wireWork.commandAllows.otherChoice'));
    if (approval.kind === 'browser-handoff' && decision === 'accepted' && (approval.handoffNext === 'agent') !== (request.handoff === 'agent')) throw new WireError(wire('wireWork.commandAllows.otherChoice'));
    if (asking && decision === 'accepted' && !sameAnswers(approval.answers, request.answers)) throw new WireError(wire('wireRequests.approval.otherAnswer'), '이미 다른 답으로 처리됐어.');
    // An escalation is a duplicate only if this card raised access or both chat and request run already have full access.
    if (request.raiseToFull === true && !approval.raisedToFull && !(session.approvalOverride === 'full' && turn.execution?.approval === 'full')) throw new WireError(wire('wireWork.commandAllows.otherChoice'));
    return deps.snapshot(session.id);
  }
  // Require all answers for questions. Approvals take none.
  if (asking && request.decision === 'accept' && !validAnswers(approval.questions ?? [], request.answers)) throw new WireError(wire('wireRequests.approval.answerAll'), '모든 질문에 답해 줘.');
  if (!asking && request.answers !== undefined) throw new WireError(wire('wireRequests.approval.notQuestion'), '답을 받는 질문이 아니야.');
  if (approval.kind === 'browser-handoff' && (request.scope !== undefined || request.content !== undefined)) throw new WireError(wire('wireRequests.approval.handoffChoiceOnly'), '브라우저 넘겨받기에는 다 했어·그만두기만 답할 수 있어.');
  if (approval.status !== 'pending' || !deps.isCurrent(session, turn)
    || deps.activeAborted(session.id) || !deps.waiting(approval.id)) {
    throw new WireError(wire('wireRequests.approval.alreadyHandled'), '이미 처리됐거나 끝난 실행의 승인이야. 현재 상태를 다시 확인해 줘.');
  }
  // Full access requires app consent and a regular command or file change approval outside setup assistant chats.
  const raise = request.raiseToFull === true;
  if (raise) {
    if (approval.kind !== 'command' && approval.kind !== 'file-change') throw new WireError(wire('wireWork.sessionApproval.raiseKind'));
    if (session.settingsAssistant) throw new WireError(wire('wireWork.sessionApproval.fixed'));
    if (!deps.approvalConsent()) throw new WireError(wire('wireWork.sessionApproval.noConsent'));
  }
  if (request.decision === 'accept' && !asking && approval.kind !== 'browser-origin' && approval.kind !== 'browser-handoff' && approval.kind !== 'browser-action') {
    const project = deps.checkedProject(session.projectPath);
    if (!(session.noFolder === true && insideNoFolderChat(project, approval.cwd))) deps.checkedProject(approval.cwd);
  }
  const { updated, updatedTurn, updatedApproval } = copyApprovalTurn(session, turn, approval);
  updatedApproval.status = decision;
  updatedApproval.resolvedAt = new Date().toISOString();
  // The main process supplies the answer source. Ignore UI values.
  stampAnswered(updatedApproval, request);
  // Persist the run's engine, tool, command and working directory from the approval in the chat allowlist. See command-allows.ts.
  const engine = updatedTurn.execution?.engine;
  if (allowSession) {
    if (!engine || !updatedApproval.repeat || !updatedApproval.command) throw new WireError(wire('wireWork.commandAllows.notAllowed'));
    updatedApproval.allowedFor = 'session';
    updated.commandAllows = addCommandAllow(updated.commandAllows, { id: randomUUID(), engine, tool: updatedApproval.repeat.tool, command: updatedApproval.command,
      cwd: updatedApproval.cwd, at: updatedApproval.resolvedAt!, ...(updatedApproval.answeredFrom ? { from: updatedApproval.answeredFrom } : {}) });
  }
  // Always save the chat setting. Raise the active request only if needed and record its previous setting in the approval. Update memory after saving.
  const raisedFrom = raise && updatedTurn.execution && updatedTurn.execution.approval !== 'full' ? updatedTurn.execution.approval ?? 'ask' : undefined;
  if (raise) {
    updated.approvalOverride = 'full';
    if (raisedFrom) {
      updatedTurn.execution!.approval = 'full';
      updatedApproval.raisedToFull = { from: raisedFrom };
    }
  }
  if (approval.kind === 'browser-handoff' && request.handoff === 'agent') updatedApproval.handoffNext = 'agent';
  if (asking && request.decision === 'accept') updatedApproval.answers = { ...request.answers };
  // A human answer supplies the gateway envelope source for a turn started by a delegation result without a source.
  const answerFrom = adoptAnswerOrigin(updatedTurn, turn, asking && request.decision === 'accept', sentFrom, deps.activeClaim(session.id));
  // Record the chosen external origin scope. Default to this request only.
  if (approval.kind === 'browser-origin' && request.decision === 'accept') updatedApproval.scope = request.scope === 'project' || request.scope === 'project-all' ? 'project' : 'once';
  // Risky actions default to one use. Remember a site's choice by kind only if no kind requires a human (actionScope in browser-cowork.ts).
  if (approval.kind === 'browser-action' && request.decision === 'accept') updatedApproval.scope = deps.actionScope(approval, request.scope);
  // Only the local Lair window can grant persistent app MCP tool access. Remote replies with a device ID cover one call.
  if (approval.kind === 'mcp-tool' && request.decision === 'accept' && request.remember === true && typeof request.byDevice !== 'string' && updatedApproval.mcp) updatedApproval.mcp.remember = true;
  updatedTurn.status = updatedTurn.approvals!.some(item => item.status === 'pending') ? 'waiting-approval' : 'running';
  const answered = approval.kind === 'browser-handoff'
    ? decision === 'accepted' && request.handoff === 'agent' ? { text: wireKo(wire('wireWork.progress.handoffAgent')), key: 'wireWork.progress.handoffAgent' as const }
      : decision === 'accepted' ? { text: '사용자가 브라우저 일을 끝냈다고 했고 결과를 기다리고 있어.', key: 'wireWork.progress.handoffDone' as const } : { text: '넘겨받기를 그만뒀고 다음 응답을 기다리고 있어.', key: 'wireWork.progress.handoffDropped' as const }
    : asking
    ? decision === 'accepted' ? { text: '질문에 답했고 다음 응답을 기다리고 있어.', key: 'wireWork.progress.questionAnswered' as const } : { text: '질문에 답하지 않았고 다음 응답을 기다리고 있어.', key: 'wireWork.progress.questionSkipped' as const }
    : decision === 'accepted' ? { text: '이번 행동을 허용했고 실행 결과를 기다리고 있어.', key: 'wireWork.progress.allowed' as const } : { text: '행동을 거절했고 다음 응답을 기다리고 있어.', key: 'wireWork.progress.declined' as const };
  setProgress(updatedTurn, answered.text, wire(answered.key));
  // Withhold approval or answers from the engine if saving the choice fails.
  try { deps.save(updated); }
  catch (error) {
    deps.storageFault(error);
    deps.stop(session.id);
    throw asking ? new WireError(wire('wireRequests.approval.answerSaveFailed'), '질문의 답을 저장하지 못해 실행을 중단했어.')
      : new WireError(wire('wireRequests.approval.saveFailed'), '승인 응답을 저장하지 못해 실행을 중단했어.');
  }
  // Restore the original plan object the runner mutates. A clone would break card updates and stop requests.
  const livePlan = approval.appAction?.plan;
  Object.assign(approval, updatedApproval);
  if (livePlan && approval.appAction) approval.appAction.plan = livePlan;
  if (allowSession) session.commandAllows = structuredClone(updated.commandAllows);
  if (raise) session.approvalOverride = 'full';
  if (raisedFrom) turn.execution!.approval = 'full';
  turn.status = updatedTurn.status;
  turn.progress = updatedTurn.progress;
  if (updatedTurn.progressI18n) turn.progressI18n = updatedTurn.progressI18n; else delete turn.progressI18n;
  if (answerFrom) turn.sentFrom = structuredClone(answerFrom);
  deps.releaseApproval(approval.id, request.decision);
  if (request.decision === 'accept') deps.humanSent(session, sentFrom, request.decision, 'card');
  deps.changed(session.id);
  return answerFrom ? markOriginAdopted(deps.snapshot(session.id)) : deps.snapshot(session.id);
}
