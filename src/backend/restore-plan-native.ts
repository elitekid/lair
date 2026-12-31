import type { CheckpointRecord, RestoreKind, RestoreOp, RestorePlanItem, RestoreProtectReason } from '../shared/contracts';
import { checkpoints } from './checkpoint-native';

export type PlanPeers = Pick<CheckpointRecord, 'peers' | 'peersOverflow' | 'interleaved'> & {
  concurrent?: string[];
  concurrentOverflow?: boolean;
};

type PlanRecord = PlanPeers & Pick<CheckpointRecord, 'id' | 'prev' | 'changesOverflow' | 'broken' | 'owner' |
  'opId' | 'sessionId' | 'turnId' | 'stage' | 'mixed' | 'unconfirmed'> & {
  /** Status letter followed by the path: one JSON node per change. */
  changes: string[];
};

interface Manifest { id: string; excluded: string[]; excludedTruncated?: boolean }
interface Match { path: string; kind: boolean; before: boolean; matches: boolean }
interface Facts {
  key: string;
  sessionId: string;
  target: Manifest;
  chain: PlanRecord[];
  judge: Pick<CheckpointRecord, 'prev' | 'broken' | 'changesOverflow'> & { paths: string[] };
  overlaps: Array<Pick<CheckpointRecord, 'key' | 'changesOverflow' | 'broken'> & { paths: string[] }>;
  ops: Record<string, string | undefined>;
  present: string[];
  tree: Array<{ path: string; oid: string; kind: 'file' | 'exec' | 'link' }>;
}
export interface RestoreFacts {
  kind: Exclude<RestoreKind, 'apply'>;
  turns: string[];
  turnId?: string;
  lastCanceled?: string;
  op?: Pick<RestoreOp, 'id' | 'late'> & { noAfter: boolean };
  candidates: CheckpointRecord['changes'];
  unknownTrash: string[];
  unknownMatches: Match[];
  intended: string[];
}
export interface ApplyFacts {
  kind: 'apply';
  originId: string;
  originTurnId: string;
  originPaths: string[];
  branchChanges: CheckpointRecord['changes'];
  originAfter: PlanPeers;
  branchAfter: PlanPeers & Manifest;
  diffBase: PlanPeers & { id: string };
  usable: Array<Match & { fail: number }>;
}

interface PlanResult {
  items: Array<Pick<RestorePlanItem, 'path' | 'group' | 'wouldDo' | 'source' | 'branchStatus'> & {
    reasons: Array<[RestoreProtectReason, string | null]>;
    want?: 'branch' | 'target' | 'trash';
  }>;
  others: string[];
  hash: string;
  fail: number;
}

interface RestoreNative {
  restorePlan(json: string): { code: number; value: string };
  rpConcurrent(json: string): boolean;
}

const native = (): RestoreNative => checkpoints() as unknown as RestoreNative;

export function restorePlan(input: Facts & (RestoreFacts | ApplyFacts)): PlanResult {
  const reply = native().restorePlan(JSON.stringify(input));
  if (reply.code) throw new Error(`restorePlan (${reply.code})`);
  return JSON.parse(reply.value) as PlanResult;
}

export function restoreConcurrent(input: PlanPeers): boolean {
  return native().rpConcurrent(JSON.stringify(input));
}
