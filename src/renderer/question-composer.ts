// Send composer text as a question card answer only when exactly one question card is pending. Preserve normal behavior if other approvals are pending.
import type { Approval, Session, Turn } from '../shared/contracts.js';
import { t as chatText } from '../shared/i18n/chat.js';
import { respondApproval } from './approval-response.js';

export function composerQuestionTarget(session: Session): { turn: Turn; approval: Approval } | null {
  const turn = session.turns.find(item => item.status === 'waiting-approval');
  if (!turn) return null;
  const pending = (turn.approvals ?? []).filter(item => item.status === 'pending' && !item.auto);
  if (pending.length !== 1) return null;
  const approval = pending[0]!;
  if (approval.kind !== 'question' || !approval.questions?.length) return null;
  return { turn, approval };
}

export async function answerQuestionFromComposer(target: { turn: Turn; approval: Approval }, sessionId: string, text: string): Promise<boolean> {
  const { turn, approval } = target;
  const answers: Record<string, string> = {};
  for (const question of approval.questions ?? []) answers[question.question] = text;
  return respondApproval(
    { sessionId, turnId: turn.id, attemptId: approval.attemptId, approvalId: approval.id },
    { decision: 'accept', answers },
    reason => chatText('chat.approval.answerFailed', { reason }),
  );
}
