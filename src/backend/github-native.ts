// Git and gh children of native/checkpoints/github.pruv. Callers keep the queue, caches and messages.
import { checkpoints, type ToolCall } from './checkpoint-native';
export type { ToolCall };

export interface Stop { cancel(): void }
interface GhOutput { spawned: boolean; code: number; late: boolean; full: boolean; out: string; err: string }

/** fail: 0 success, 1 gh did not start, 2 time limit, 3 output limit, 4 gh failed, 5 unreadable output, 6 another shape, 7 GitHub error, 8 sign-in unreadable, 9 invalid poll repository. */
export const GH_FAIL = { none: 0, start: 1, late: 2, full: 3, said: 4, json: 5, shape: 6, graph: 7, auth: 8, invalidRepo: 9 } as const;
export const GH_READ = { list: 0, view: 1, issues: 2, issue: 3, threads: 4, reviews: 5, repo: 6, auth: 7, poll: 8, permission: 9 } as const;

/** kind: 0 other, 1 old gh, 2 rate limit, 3 logged out, 4 no access. */
export interface GhReply { fail: number; kind: number; reason: string; at: string; repo: string; text: string }
export interface GhAsk { op: number; host: string; base: string; head: string; branch: string; number: number; search: string; folder: string; now: string; ms: number }

/** kind: 0 found, 1 Git did not start, 2 not a repository, 3 detached HEAD, 4 not a GitHub remote. */
export interface Identity { kind: number; host: string; repo: string; branch: string; remote: string }
export interface DraftAsk { host: string; baseRepo: string; remote: string; same: boolean; base: string }
/** Counts are -1 when Git failed; the matching text says why. */
export interface Draft {
  head: string; upstream: boolean; missing: boolean; dirty: number; dirtyError: string;
  commits: string; count: number; countError: string; oldest: string; files: number; filesError: string;
  /** Pull request template text, empty when there is none. */
  template: Buffer;
}

interface GithubNative {
  PruvCancel: new () => Stop;
  gitIdentity(flag: Stop, call: ToolCall, hosts: string[], known: boolean): Promise<Identity>;
  gitDraft(flag: Stop, call: ToolCall, ask: DraftAsk): Promise<Draft>;
  ghRun(flag: Stop, call: ToolCall, args: string[], cap: number, ms: number): Promise<GhOutput>;
  ghRead(flag: Stop, call: ToolCall, ask: GhAsk): Promise<GhReply>;
  ghMatch(input: string, poll: string): string;
  ghMergeSeen(input: string): string;
  ghClassify(text: string): GhReply;
  ghEnvToken(source: string): boolean;
}

const native = (): GithubNative => checkpoints() as unknown as GithubNative;

export function toolCall(program: string, folder: string, env: NodeJS.ProcessEnv): ToolCall {
  const names: string[] = [];
  const values: string[] = [];
  for (const [name, value] of Object.entries(env)) if (value !== undefined) { names.push(name); values.push(value); }
  return { program, folder, names, values };
}

/** An abort cancels the running child. */
export async function withStop<T>(signal: AbortSignal | undefined, work: (flag: Stop) => Promise<T>): Promise<T> {
  const flag = new (native().PruvCancel)();
  const cancel = () => flag.cancel();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    if (signal?.aborted) flag.cancel();
    return await work(flag);
  } finally { signal?.removeEventListener('abort', cancel); }
}

export function gitIdentityNative(git: string, folder: string, env: NodeJS.ProcessEnv, hosts?: ReadonlySet<string>): Promise<Identity> {
  return withStop(undefined, flag => native().gitIdentity(flag, toolCall(git, folder, env), hosts ? [...hosts] : [], hosts !== undefined));
}

export function gitDraftNative(git: string, folder: string, env: NodeJS.ProcessEnv, ask: DraftAsk): Promise<Draft> {
  return withStop(undefined, flag => native().gitDraft(flag, toolCall(git, folder, env), ask));
}

export function ghRunNative(gh: string, folder: string, env: NodeJS.ProcessEnv, args: string[], cap: number, ms: number, signal?: AbortSignal): Promise<GhOutput> {
  return withStop(signal, flag => native().ghRun(flag, toolCall(gh, folder, env), args, cap, ms));
}

export function ghReadNative(gh: string, folder: string, env: NodeJS.ProcessEnv, ask: Partial<GhAsk> & { op: number }, signal?: AbortSignal): Promise<GhReply> {
  const whole: GhAsk = { host: '', base: '', head: '', branch: '', number: 0, search: '', folder: '', now: '', ms: 0, ...ask };
  return withStop(signal, flag => native().ghRead(flag, toolCall(gh, folder, env), whole));
}

export const ghMatchNative = (input: string, poll: string): string => native().ghMatch(input, poll);
export const ghMergeSeenNative = (input: string): string => native().ghMergeSeen(input);

export const ghEnvTokenNative = (source: string): boolean => native().ghEnvToken(source);

export function ghClassifyNative(text: string): GhReply {
  return native().ghClassify(text);
}
