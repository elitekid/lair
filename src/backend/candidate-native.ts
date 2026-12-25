// Candidate copy work of native/checkpoints/candidate.pruv. delegation-write.ts keeps the records, limits and messages.
import { tmpdir } from 'node:os';
import { checkpoints, writeRequest } from './checkpoint-native';
import type { SnapshotFile } from './checkpoints';
import { gitEnvironment } from './git-changes';
import { toolCall, withStop, type Stop, type ToolCall } from './github-native';

interface CandidateNative {
  placeNeed(flag: Stop, call: ToolCall, ask: { names: Buffer; sizes: number[]; head: string }): Promise<{ failed: boolean; late: boolean; bytes: number; err: string }>;
  newFiles(flag: Stop, ask: { place: string; since: number; visits: number; cap: number; depth: number; paths: string[]; deep: boolean[]; found: string[] }): Promise<string[]>;
  mergeThree(flag: Stop, call: ToolCall, ask: ReturnType<typeof writeRequest>, sides: { base: Buffer; cand: Buffer; temp: string }): Promise<{ ok: boolean; exec: boolean; from: Buffer; to: Buffer }>;
}
const native = (): CandidateNative => checkpoints() as unknown as CandidateNative;

/** Bytes a copy of the listed snapshot files needs, including what a worktree of head checks out first. failed: Git could not list head. */
export const placeNeedNative = (git: string, root: string, tree: { names: Buffer; sizes: Float64Array }, head = '', signal?: AbortSignal) =>
  withStop(signal, flag => native().placeNeed(flag, toolCall(git, root, gitEnvironment(true)), { names: tree.names, sizes: Array.from(tree.sizes), head }));

/** Files under place made or changed after since, inside the deep folders or among the other paths. found are listed already and count toward cap. */
export const newFilesNative = (ask: { place: string; since: number; visits: number; cap: number; depth: number; paths: string[]; deep: boolean[]; found: string[] }) =>
  withStop(undefined, flag => native().newFiles(flag, ask));

/** Merge the text file at root/path with both sides through git merge-file. null unless every side is text within limit and the merge is clean. */
export async function mergeThreeNative(git: string, root: string, path: string, limit: number, base: Buffer, cand: Buffer): Promise<{ from: SnapshotFile; to: Buffer } | null> {
  const temp = tmpdir();
  const out = await withStop(undefined, flag => native().mergeThree(flag, toolCall(git, temp, gitEnvironment(true)),
    writeRequest({ root, path, guarded: true, backed: false }, false, limit), { base, cand, temp }));
  return out.ok ? { from: { kind: out.exec ? 'exec' : 'file', bytes: out.from }, to: out.to } : null;
}
