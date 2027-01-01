// What cleanup still has to know about a trashed conversation once its rows are in a pack.
import { delegationsOf } from './live-copies';
import type { Delegation, Session } from '../shared/contracts';

/** The delegations of a conversation without their texts. Keeps every folder, output file and checkpoint they refer to. */
export function guardOf(session: Session): Delegation[] {
  return (delegationsOf(session) ?? []).map(item => ({
    id: item.id, turnId: item.turnId, mode: item.mode, task: '', directory: item.directory, status: item.status, createdAt: item.createdAt,
    ...(item.completedAt ? { completedAt: item.completedAt } : {}),
    ...(item.outputFile ? { outputFile: item.outputFile } : {}),
    ...(item.write ? { write: {
      ...item.write,
      // One changed file is enough to tell a candidate with changes from one without.
      attempts: item.write.attempts.map(({ reply: _reply, partialReply: _partial, priorUsage: _prior, toolFailures: _failures, usage: _usage, files, ...attempt }) => ({
        ...attempt, ...(files ? { files: files.slice(0, 1) } : {}),
      })),
    } } : {}),
  }));
}
