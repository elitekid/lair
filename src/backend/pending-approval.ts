// Shared pending approval and question checks for service attentionOf and lair CLI counts (requests/cli.ts).
// Inspect only in-memory conversations. Skip disk, SQLite and past turns.
import type { Session, Turn } from '../shared/contracts';
import { RUNNING } from './requests/common';
import { unreadFacts } from './turn-facts';

type Approval = NonNullable<Turn['approvals']>[number];

/** Current request (last turn) and its oldest pending approval or question while running. */
export function livePending(session: Session): { last: Turn | undefined; approval: Approval | undefined } {
  const last = session.turns.at(-1);
  const approval = last && RUNNING.has(last.status) ? last.approvals?.find(item => item.status === 'pending') : undefined;
  return { last, approval };
}

/** Approval or question attention type. Engine terminals only wait for approval. Otherwise inspect the current request, counting tool prompts and question cards as question. */
export function waitingKind(session: Session): 'approval' | 'question' | undefined {
  if (session.terminal) return session.terminal.state === 'asking' ? 'approval' : undefined;
  if (unreadFacts(session)?.open === 0) return undefined;
  const { approval } = livePending(session);
  if (!approval) return undefined;
  return approval.kind === 'elicitation' || approval.kind === 'question' ? 'question' : 'approval';
}
