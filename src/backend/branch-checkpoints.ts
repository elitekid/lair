// Checkpoints that branches still need, also while the branch or its source is in the trash.
import type { RestoreOp, Session, Turn } from '../shared/contracts';
import { copiedTurn } from '../logic/records';
import { unreadFacts } from './turn-facts';

export interface BranchCheckpointDeps {
  /** Live conversations and those in the trash. */
  sessions(): Session[];
  storedTurn(sessionId: string, turnId: string): Turn | undefined;
  readRestoreOp(id: string): RestoreOp | undefined;
}

/** The branch point's pre-checkpoint, the rewind that set the first file state, and what a model comparison needs. */
function checkpointsOfBranch(session: Session, source: Session | undefined, deps: BranchCheckpointDeps): string[] {
  const branch = session.branch;
  if (!branch) return [];
  const point = (source && unreadFacts(source) ? deps.storedTurn(source.id, branch.atTurnId) : source?.turns.find(turn => turn.id === branch.atTurnId))?.checkpoint;
  const op = branch.startOp ? deps.readRestoreOp(branch.startOp) : undefined;
  const ids = [point?.before, op?.before, op?.after, op?.target, branch.compare?.origin];
  // Protect the comparison baseline, original request snapshots, and each branch request's before and after snapshots for alternate-model application.
  if (branch.compare?.baseline) {
    ids.push(branch.compare.baseline, point?.after);
    for (const turn of session.turns) if (!copiedTurn(turn)) ids.push(turn.checkpoint?.before, turn.checkpoint?.after);
  }
  return ids.filter(id => id !== undefined);
}

export function branchCheckpoints(deps: BranchCheckpointDeps): string[] {
  const sessions = deps.sessions();
  const byId = new Map(sessions.map(session => [session.id, session]));
  return [...new Set(sessions.flatMap(session => session.branch ? checkpointsOfBranch(session, byId.get(session.branch.fromSessionId), deps) : []))];
}

/** What is known only from the rows of this conversation: its own needs as a branch, and those of branches made from it. */
export function checkpointsBeforePacking(session: Session, deps: BranchCheckpointDeps): string[] {
  const sessions = deps.sessions();
  const source = session.branch && sessions.find(item => item.id === session.branch!.fromSessionId);
  return [...new Set([
    ...checkpointsOfBranch(session, source, deps),
    ...sessions.flatMap(item => item.branch?.fromSessionId === session.id ? checkpointsOfBranch(item, session, deps) : []),
  ])];
}
