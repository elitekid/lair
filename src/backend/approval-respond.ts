import { randomUUID } from 'node:crypto';
import { WireError, wire, wireKo } from '../shared/i18n/wire';
import type { Approval } from '../shared/approval';
import type { AppRequest, Session, SentFrom, Snapshot, Turn } from '../shared/contracts';
import type { ApprovalDecision } from './engine-contract';
import type { AppActionRunner } from './app-actions';
import type { BrowserCowork } from './browser-cowork';
import type { SteerChain } from './steer-steps';
import { adoptAnswerOrigin, markOriginAdopted, stampAnswered, withAiAnswerer } from './approval-answer';
import { checkElicitationResponse, sameElicitationContent } from '../logic/elicitation';
import { sameAnswers, validAnswers } from './approval-shapes';
import { addCommandAllow } from './command-allows';
import { setProgress } from './run-end';
import { storeNative } from './store-native';
import {
  allowForSession, answerElicitation, publishAnsweredTurn, rememberMcpApproval, replaceApprovalFields, resolveApproval, restoreApprovalPlan, setApprovalAnswers,
  setApprovalScope, setExecutionApproval, setHandoffNext, setRaisedToFull, setSentFrom, setTurnStatus,
} from './turn-state';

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
}

/** Leave the active turn untouched until the approval or tool form is saved. */
export function copyApprovalTurn(session: Session, turn: Turn, approval: Approval) {
  const updatedTurn = structuredClone(turn);
  const updated = { ...session, turns: session.turns.map(item => item === turn ? updatedTurn : item) };
  const updatedApproval = updatedTurn.approvals!.find(item => item.id === approval.id)!;
  return { updated, updatedTurn, updatedApproval };
}

/**
 * Return true only after saving and sending the first valid tool response to the engine. Return false for identical repeats
 * and reject different responses. Revalidate forms here too.
 */
function respondElicitation(deps: ApprovalRespondDeps, session: Session, turn: Turn, approval: Approval, request: RespondApproval): boolean {
  const action = request.decision;
  const answers = request.answers !== undefined;
  const unsupported = request.noElicitation === true;
  const checked = !answers && !unsupported ? checkElicitationResponse(approval.elicitation!, action, request.content) : undefined;
  const valid = checked?.ok === true;
  const content = valid ? checked.content : undefined;
  const pending = approval.status === 'pending';
  const same = valid && !pending && approval.action === action && sameElicitationContent(approval.content, content);
  const live = valid && pending && deps.isCurrent(session, turn) && !deps.activeAborted(session.id) && deps.waiting(approval.id);
  const reply = { answers, unsupported, valid, pending, same, answered: Boolean(approval.action), live };
  const verdict = storeNative<{ apTool(r: typeof reply): number }>().apTool(reply);
  switch (verdict) {
    case 0: break;
    case 1: return false;
    case 10: throw new WireError(wire('wireRequests.approval.notQuestion'), '답을 받는 질문이 아니야.');
    case 12: throw new WireError(wire('wireRequests.service.requestAlreadyHandled'), '이미 처리됐거나 끝난 실행의 요청이야. 현재 상태를 다시 확인해 줘.');
    case 16: throw new WireError(wire('wireRequests.service.elicitationUnsupported'), '이 앱 버전은 도구가 묻는 것에 답할 수 없어. 앱을 새 버전으로 바꿔 줘.');
    case 18: throw new WireError(wire('wireRequests.service.alreadyAnswered'), '이미 답했어.');
    case 17:
      if (checked?.ok === false) throw new WireError(checked.error);
    default: throw new Error(`Unknown tool approval verdict ${verdict}`);
  }
  const { updated, updatedTurn, updatedApproval } = copyApprovalTurn(session, turn, approval);
  answerElicitation(updatedApproval, action === 'accept' ? 'accepted' : 'declined', action, content);
  stampAnswered(updatedApproval, request);
  setTurnStatus(updatedTurn, updatedTurn.approvals!.some(item => item.status === 'pending') ? 'waiting-approval' : 'running');
  setProgress(updatedTurn, `${action === 'accept' ? '도구가 묻는 것에 답했고' : action === 'decline' ? '도구가 묻는 것을 거절했고' : '도구가 묻는 것을 취소했고'} 다음 응답을 기다리고 있어.`,
    wire(action === 'accept' ? 'wireWork.progress.toolAnswered' : action === 'decline' ? 'wireWork.progress.toolDeclined' : 'wireWork.progress.toolCanceled'));
  try { deps.save(updated); }
  catch (error) {
    deps.storageFault(error);
    deps.stop(session.id);
    throw new WireError(wire('wireRequests.service.toolAnswerSaveFailed'), '도구 요청의 답을 저장하지 못해 실행을 중단했어.');
  }
  replaceApprovalFields(approval, updatedApproval);
  publishAnsweredTurn(turn, updatedTurn);
  deps.releaseApproval(approval.id, action);
  return true;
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
  const card = {
    kind: approval.kind, status: approval.status, repeat: Boolean(approval.repeat), planning: approval.appAction?.plan?.state === 'running',
    chatAllowed: approval.allowedFor === 'session', agentNext: approval.handoffNext === 'agent', raised: Boolean(approval.raisedToFull), mcp: Boolean(approval.mcp),
  };
  const reply = {
    accept: request.decision === 'accept', cancel: request.decision === 'cancel', content: request.content !== undefined,
    answers: request.answers !== undefined, same: false, valid: false,
    allowSet: request.allowFor !== undefined, allow: request.allowFor === 'session', agentSet: request.handoff !== undefined, agent: request.handoff === 'agent',
    scope: request.scope !== undefined, wide: request.scope === 'project' || request.scope === 'project-all',
    raise: request.raiseToFull === true, remember: request.remember === true, device: typeof request.byDevice === 'string',
  };
  const asking = card.kind === 'question';
  // Only collect fallible inputs on paths that need them. The native judge decides which error wins.
  const ordinary = card.kind !== 'elicitation' && !reply.cancel && !reply.content
    && (!reply.allowSet || (reply.allow && card.kind === 'command' && card.repeat && reply.accept))
    && (!reply.agentSet || (reply.agent && card.kind === 'browser-handoff' && reply.accept));
  if (ordinary && asking && reply.accept) {
    if (card.status === 'accepted') {
      reply.same = card.chatAllowed === reply.allow && sameAnswers(approval.answers, request.answers);
    } else {
      reply.valid = validAnswers(approval.questions ?? [], request.answers);
    }
  }
  const live = ordinary && card.status === 'pending' && (asking ? !reply.accept || reply.valid : !reply.answers)
    && !(card.kind === 'browser-handoff' && reply.scope)
    && deps.isCurrent(session, turn) && !deps.activeAborted(session.id) && deps.waiting(approval.id);
  const assistant = Boolean(session.settingsAssistant);
  const run = {
    live, assistant, full: session.approvalOverride === 'full' && turn.execution?.approval === 'full',
    consent: live && reply.raise && (card.kind === 'command' || card.kind === 'file-change') && !assistant && deps.approvalConsent(),
  };
  const verdict = storeNative<{
    apJudge(c: typeof card, r: typeof reply, state: typeof run): {
      code: number; project: boolean; raise: boolean; allow: boolean; agent: boolean; wide: boolean; remember: boolean;
    };
  }>().apJudge(card, reply, run);

  // Codes from native/checkpoints/approval_answer.pruv. Only AP_RECORD can reach the save path.
  switch (verdict.code) {
    case 0: break;
    case 1: return deps.snapshot(session.id);
    case 2:
      if (!deps.requestPlanStop(approval.id)) throw new WireError(wire('wireRequests.approval.planNotStoppable'), '이미 끝났거나 멈출 수 없는 계획이야.');
      return deps.snapshot(session.id);
    case 3:
      if (respondElicitation(deps, session, turn, approval, request)) {
        if (request.decision === 'accept') deps.humanSent(session, sentFrom, request.decision, 'card');
        deps.changed(session.id);
      }
      return deps.snapshot(session.id);
    case 4: throw new WireError(wire('wireWork.commandAllows.notAllowed'));
    case 5: throw new WireError(wire('wireWork.handoffAgent.notAllowed'));
    case 6: throw new WireError(wire('wireRequests.approval.noCancelOrContent'), '이 승인에는 취소나 입력값을 보낼 수 없어.');
    case 7: throw new WireError(wire('wireWork.commandAllows.otherChoice'));
    case 8: throw new WireError(wire('wireRequests.approval.otherAnswer'), '이미 다른 답으로 처리됐어.');
    case 9: throw new WireError(wire('wireRequests.approval.answerAll'), '모든 질문에 답해 줘.');
    case 10: throw new WireError(wire('wireRequests.approval.notQuestion'), '답을 받는 질문이 아니야.');
    case 11: throw new WireError(wire('wireRequests.approval.handoffChoiceOnly'), '브라우저 넘겨받기에는 다 했어·그만두기만 답할 수 있어.');
    case 12: throw new WireError(wire('wireRequests.approval.alreadyHandled'), '이미 처리됐거나 끝난 실행의 승인이야. 현재 상태를 다시 확인해 줘.');
    case 13: throw new WireError(wire('wireWork.sessionApproval.raiseKind'));
    case 14: throw new WireError(wire('wireWork.sessionApproval.fixed'));
    case 15: throw new WireError(wire('wireWork.sessionApproval.noConsent'));
    default: throw new Error(`Unknown approval verdict ${verdict.code}`);
  }
  if (verdict.project) deps.checkedProject(session.projectPath);
  const decision = reply.accept ? 'accepted' : 'declined';
  const { updated, updatedTurn, updatedApproval } = copyApprovalTurn(session, turn, approval);
  resolveApproval(updatedApproval, decision);
  // The main process supplies the answer source. Ignore UI values.
  stampAnswered(updatedApproval, request);
  // Persist the run's engine, tool, command and working directory from the approval in the chat allowlist. See command-allows.ts.
  const engine = updatedTurn.execution?.engine;
  if (verdict.allow) {
    if (!engine || !updatedApproval.repeat || !updatedApproval.command) throw new WireError(wire('wireWork.commandAllows.notAllowed'));
    allowForSession(updatedApproval);
    updated.commandAllows = addCommandAllow(updated.commandAllows, { id: randomUUID(), engine, tool: updatedApproval.repeat.tool, command: updatedApproval.command,
      cwd: updatedApproval.cwd, at: updatedApproval.resolvedAt!, ...(updatedApproval.answeredFrom ? { from: updatedApproval.answeredFrom } : {}) });
  }
  // Always save the chat setting. Raise the active request only if needed and record its previous setting in the approval. Update memory after saving.
  const raisedFrom = verdict.raise && updatedTurn.execution && updatedTurn.execution.approval !== 'full' ? updatedTurn.execution.approval ?? 'ask' : undefined;
  if (verdict.raise) {
    updated.approvalOverride = 'full';
    if (raisedFrom) {
      setExecutionApproval(updatedTurn.execution!, 'full');
      setRaisedToFull(updatedApproval, { from: raisedFrom });
    }
  }
  if (verdict.agent) setHandoffNext(updatedApproval, 'agent');
  if (asking && request.decision === 'accept') setApprovalAnswers(updatedApproval, { ...request.answers });
  // A human answer supplies the gateway envelope source for a turn started by a delegation result without a source.
  const answerFrom = adoptAnswerOrigin(updatedTurn, turn, asking && request.decision === 'accept', sentFrom, deps.activeClaim(session.id));
  // Record the chosen external origin scope. Default to this request only.
  if (approval.kind === 'browser-origin' && request.decision === 'accept') setApprovalScope(updatedApproval, verdict.wide ? 'project' : 'once');
  // Risky actions default to one use. Remember a site's choice by kind only if no kind requires a human (actionScope in browser-cowork.ts).
  if (approval.kind === 'browser-action' && request.decision === 'accept') setApprovalScope(updatedApproval, deps.actionScope(approval, request.scope));
  // Only the local Lair window can grant persistent app MCP tool access. Remote replies with a device ID cover one call.
  if (verdict.remember && updatedApproval.mcp) rememberMcpApproval(updatedApproval.mcp);
  setTurnStatus(updatedTurn, updatedTurn.approvals!.some(item => item.status === 'pending') ? 'waiting-approval' : 'running');
  const answered = approval.kind === 'browser-handoff'
    ? verdict.agent ? { text: wireKo(wire('wireWork.progress.handoffAgent')), key: 'wireWork.progress.handoffAgent' as const }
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
  replaceApprovalFields(approval, updatedApproval);
  if (livePlan && approval.appAction) restoreApprovalPlan(approval.appAction, livePlan);
  if (verdict.allow) session.commandAllows = structuredClone(updated.commandAllows);
  if (verdict.raise) session.approvalOverride = 'full';
  if (raisedFrom) setExecutionApproval(turn.execution!, 'full');
  publishAnsweredTurn(turn, updatedTurn);
  if (answerFrom) setSentFrom(turn, structuredClone(answerFrom));
  deps.releaseApproval(approval.id, request.decision);
  if (request.decision === 'accept') deps.humanSent(session, sentFrom, request.decision, 'card');
  deps.changed(session.id);
  return answerFrom ? markOriginAdopted(deps.snapshot(session.id)) : deps.snapshot(session.id);
}
