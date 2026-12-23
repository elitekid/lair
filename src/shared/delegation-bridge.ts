import type { Delegation, DelegationActivity } from './delegation-types';
import type { FileExport } from './file-export';

// Delegation text methods inherited by LairBridge in contracts.ts.
export interface DelegationBridge {
  /** Full delegation instructions and results, plus result text prefixed to a request. */
  readDelegation(sessionId: string, delegationId: string): Promise<{ task: string; result: string; partialResult?: string; activity?: DelegationActivity[]; missing?: true; delegation?: Omit<Delegation, 'task'> }>;
  /** Save delegation results as Markdown via the desktop save dialog (null on cancellation) or browser download. */
  exportDelegation(sessionId: string, delegationId: string): Promise<FileExport | null>;
}
