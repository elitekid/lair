// Store before and after snapshots as parentless commits in a hidden Git repository under app data, scoped to the worktree.
// Keep manifests and changes in the app's checkpoints table (store.ts). Leave the user's .git, index and refs untouched.
// This component records snapshots for rewind and branching.
import { createHash, randomUUID } from 'node:crypto';
import { constants, realpathSync, statSync } from 'node:fs';
import { access, copyFile, lstat, mkdir, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { CheckpointExcludeReason, CheckpointRecord, CheckpointStage, Delegation, DelegationWrite } from '../shared/contracts';
import { abortError, findGit, gitRunBytes } from './git-changes';
import { withEngineFolders } from './engine-path';
import { toolCall } from './github-native';
import { placesRoot, releasedCheckpointAttempt, referencedCheckpoints, RELEASED_HOLD_MS } from './delegation-retention';
import { CHECKPOINT_KEEP_REQUESTS } from '../logic/write-undo';
import { wire, wireKo, wireLocal, WireError, wireOf, type WireText } from '../shared/i18n/wire';
import { logLine } from './app-log';
import { CheckpointObjects, checkpointScratch, scratchName, SIZE_CHECK_MS } from './checkpoint-objects';
import { metadataOnly } from './checkpoint-size-policy';
import { KeptFileStore } from './kept-files';
import { isBroadRoot } from './broad-scope';
import { checkWriteBaseNative, fileKind, readCheckpoint, snapshotStepsNative, treesDifferNative, type NativeStep, type StepOp, type StepResult } from './checkpoint-native';

const MAX_FILES = 20_000;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
const SNAPSHOT_MS = 30_000;
/** Default timeout for a hidden repository Git call without a deadline. */
const GIT_DEFAULT_MS = 60_000;
const EXCLUDE_LIST = 500;
const CHANGE_LIST = 2000;
const GC_DAY_MS = 24 * 60 * 60 * 1000;
const GC_MS = 5 * 60 * 1000;
const LIST_LIMIT = 64 * 1024 * 1024;
/** Result card line counts have separate time and output limits. */
const NUMSTAT_MS = 5000;
const NUMSTAT_LIMIT = 8 * 1024 * 1024;
const READ_LIMIT = 64 * 1024 * 1024;
/** Maximum total bytes of file contents held at once for restoration. Read objects in smaller batches. */
export const BLOB_BATCH_BYTES = 32 * 1024 * 1024;
const BLOB_READ_BYTES = 8 * 1024 * 1024;
const BLOB_BATCH_COUNT = 500;
const BLOB_READ_FAILED = '스냅숏 파일을 읽지 못했습니다.';
const STAT_PARALLEL = 64;
/** Default directory exclusions for the hidden repository (info/exclude). */
const DEFAULT_EXCLUDES = ['.git/', 'node_modules/', '.venv/', 'dist/', 'build/', 'out/', '.next/', '.cache/', 'target/', '__pycache__/', 'coverage/', '.lair-worktrees/'];
/** True if the first or any intermediate path component is a default exclusion. */
function isDefaultExcluded(path: string): boolean {
  return DEFAULT_EXCLUDES.some(item => path.startsWith(item) || path.includes(`/${item}`));
}
const ATTRIBUTES = '* -text -eol -filter -ident -working-tree-encoding\n';
const EXCLUDE_FILE = `# lair 체크포인트 기본 제외\n${DEFAULT_EXCLUDES.join('\n')}\n`;
/** Put important exclusion reasons first in the manifest. */
const REASON_ORDER: CheckpointExcludeReason[] = ['sub-repo', 'size', 'special', 'unreadable', 'default-exclude', 'ignored'];

/** Snapshot failure reason. limit indicates a file count, size or time limit. i18n carries the app message key while message retains the original text. */
class SnapshotFailure extends Error {
  constructor(message: string, readonly limit = false, readonly i18n?: WireText) { super(message); }
}

/** Wire key passed explicitly to okOrThrow at each step. */
type StepKey = 'wireWork.checkpoint.step.list' | 'wireWork.checkpoint.step.exclude' | 'wireWork.checkpoint.step.add' | 'wireWork.checkpoint.step.tree'
  | 'wireWork.checkpoint.step.commit' | 'wireWork.checkpoint.step.ref' | 'wireWork.checkpoint.step.diff';

function okOrThrow(result: { code: number; err: string }, key: StepKey, what?: string): void {
  if (result.code === 0) return;
  const err = result.err.trim().slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');
  const args = { detail: err || `종료 코드 ${result.code}`, detailEn: err || `exit code ${result.code}` };
  const reason = wire(key, args);
  throw new SnapshotFailure(what ? `${what} 실패: ${args.detail}` : wireKo(reason), false, reason);
}

/** Persistence interface implemented by SessionStore in store.ts. */
type VaultEntry = {
  id: string; key: string; sessionId: string; turnId: string; ref: string; at: string;
  addedBytes?: number | null; usedAt?: number | null;
};

function isOperation(row: VaultEntry): boolean {
  return basename(row.ref).startsWith('op-');
}

export interface CheckpointStoreLike {
  saveCheckpoint(value: CheckpointRecord, repo?: string, addedBytes?: number): void;
  touchCheckpoints?(used: ReadonlyMap<string, number>): void;
  hasCheckpointKey?(key: string): boolean;
  checkpointRepos?(): Array<{ key: string; repo: string }>;
  readCheckpoint(id: string): CheckpointRecord | undefined;
  lastCheckpoint(key: string): CheckpointRecord | undefined;
  listCheckpointIndex(key?: string): VaultEntry[];
  checkpointKeys(): string[];
  deleteCheckpoints(ids: string[]): void;
  markCheckpointGap(key: string): void;
  takeCheckpointGap(key: string): boolean;
  hasCheckpointGap(key: string): boolean;
  recentCheckpointRequests?(sessionId: string): string[];
  readCheckpointDelegation?(sessionId: string, delegationId: string): Pick<Delegation, 'id' | 'status' | 'write'> | undefined;
}

export interface SnapshotRequest {
  /** Stop at this deadline (epoch ms) instead of the default SNAPSHOT_MS. For copies, include time waiting for the source repository lock. */
  deadlineAt?: number;
  /** Abort between steps, during Git calls or while queued. snapshot returns a failure without throwing or setting limit. */
  signal?: AbortSignal;
  /** Write lock key (Git worktree root or real working directory path). */
  key: string;
  /** Actual working directory at the time. */
  dir: string;
  worktreeId?: string;
  sessionId: string;
  turnId: string;
  stage: CheckpointStage;
  /** Operation ID and before/after phase when stage is op. */
  opId?: string;
  opPhase?: 'before' | 'after' | 'late';
  mixed?: boolean;
  unconfirmed?: boolean;
  /** Other session and turn IDs from concurrent runs. An intervening before snapshot from a peer turn indicates interleaving. */
  peers?: string[];
  peerTurns?: string[];
  /** Override stage-based change ownership. Rewind checks and before snapshots cover only changes outside the turn. */
  owner?: 'outside' | 'request' | 'op';
  /** viewSnapshot only. Build just the tree without recording history, chaining snapshots or marking gaps. */
  view?: true;
  /**
   * Store the baseline for delegated writes outside the chain. Persist it without reading or writing predecessor links, change lists or gap markers.
   * Exclude it from chain queries such as lastCheckpoint so it cannot affect changed files or rewind checks for active turns.
   */
  detached?: true;
  /** probeSnapshot only. Use this ref name and compute the usual predecessor, changes and gap. Leave the gap marker intact and skip persistence. */
  probeRef?: string;
  /** Comparison data for this turn only. Avoid duplicating sizes and timestamps in the DB for files with stored content. */
  stamps?: FileStamps;
}

export type VaultRecord = CheckpointRecord & { metaBlob?: string; metadataOnly?: true };
/** What one pass over the work tree produced. Every record of a shared scan uses it. */
type Scan = Pick<VaultRecord, 'metaBlob' | 'metadataOnly'> & {
  treeId: string; metaParent?: string; present: number; addedBytes: number;
  excluded: Array<{ path: string; reason: CheckpointExcludeReason }>; ignoredList: string[];
};
type WaitingSnapshot = { request: SnapshotRequest; resolve: (record: CheckpointRecord) => void; reject: (error: unknown) => void };
export type FileStamps = Map<string, { bytes: number; ns: string; omitted: boolean }>;
export type SnapshotResult = { ok: true; record: VaultRecord } | { ok: false; reason: string; reasonI18n?: WireText; diskFull?: true; limit: boolean };

export interface SnapshotFile { kind: 'file' | 'exec' | 'link'; bytes: Buffer }
/** One readPathAcross result per snapshot. The commit or path may be missing, otherwise return the file. */
export type PathAcross = { gone: true } | { absent: true } | { kind: 'file' | 'exec' | 'link'; bytes: Buffer };

/** One listTree entry. Populate size in bytes only when requested. */
export interface TreeEntry { kind: 'file' | 'exec' | 'link'; oid: string; size?: number }

/** Input to readBlobs from listTree with sizes enabled. Each path has a type, object ID and size. */
export interface BlobRequest { path: string; oid: string; kind: 'file' | 'exec' | 'link'; size: number }

interface Candidate { path: string; indexed: boolean }

/** Hash session and turn IDs containing characters invalid in ref names. */
function refPart(value: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/.test(value) && !value.includes('..') && !value.endsWith('.lock') && !value.endsWith('.')
    ? value : `h-${createHash('sha256').update(value).digest('hex').slice(0, 24)}`;
}

/** Native object read timeout (code 4). */
function readTimeout(deadline?: number): SnapshotFailure {
  const reason = wire('wireWork.checkpoint.timeout', { seconds: (deadline === undefined ? GIT_DEFAULT_MS : SNAPSHOT_MS) / 1000 });
  return new SnapshotFailure(wireKo(reason), true, reason);
}

function readFailed(key: 'fileReadFailed' | 'listFailed' | 'indexReadFailed', code: number): WireError {
  // Retain the native code for diagnostics in place of Git stderr.
  const reason = wire(`wireWork.snapshot.${key}`, { detail: `(code ${code})` });
  return new WireError(reason, wireKo(reason));
}

/** Error of readFile and steps for a native read code. */
export function snapshotReadError(code: number): Error {
  return code === 4 ? readTimeout() : readFailed(code === 2 ? 'fileReadFailed' : 'listFailed', code);
}

function parseNames(bytes: Buffer): string[] {
  // For truncated output, use only names through the last NUL.
  return bytes.toString('utf8', 0, bytes.lastIndexOf(0) + 1).split('\0').filter(Boolean);
}

/** Avoid key collisions by naming directories with the first 16 SHA-256 characters of the lock key's real path. */
export function checkpointRepoName(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

export class CheckpointVault {
  public readonly kept: KeptFileStore;
  private readonly openedAt = Date.now();
  private readonly root: string;
  private readonly objects: CheckpointObjects;
  private readonly tails = new Map<string, Promise<void>>();
  private readonly ready = new Set<string>();
  private readonly userExcludePaths = new Map<string, { file: string | undefined; at: number; ignoredHash?: string }>();
  private protector: () => Iterable<string> = () => [];
  private pruning?: Promise<void>;

  private pending?: ReadonlySet<string>;
  private live?: ReadonlySet<string>;
  private blockedAt = 0;
  private readonly recent = new Map<string, Map<string, VaultEntry[]>>();
  private readonly measuredRefs = new Map<string, { refs: string; bytes: number }>();
  private readonly used = new Map<string, number>();
  private readonly collecting = new Map<string, AbortController>();
  private straySweepAt = 0;
  private retryAt = 0;
  private migrationQueued = false;
  private readonly pendingGc = new Set<string>();
  /** Keep recent viewSnapshot records only in process memory and temporary refs (refs/lair-view). */
  private readonly views = new Map<string, CheckpointRecord>();
  /** Keep active probeSnapshot records separate from the eight view slots to prevent mutual eviction. */
  private readonly probes = new Map<string, CheckpointRecord>();

  constructor(private readonly dataDir: string, private readonly store: CheckpointStoreLike) {
    this.root = join(dataDir, 'checkpoints');
    this.objects = new CheckpointObjects(this.root);
    for (const { key, repo } of store.checkpointRepos?.() ?? []) this.copyRoots.set(key, repo);
    this.kept = new KeptFileStore(join(dataDir, 'kept-files'));
  }

  /** Branch, rewind and comparison callers report snapshot IDs in use to protect them from pruning. */
  setProtector(protect: () => Iterable<string>, _recoverSpace?: () => Promise<void>): void {
    this.protector = protect;
  }

  /** Lair's data folder as a directory prefix inside a snapshot root that contains it, otherwise ''. Lair never records its own files. */
  private ownData(key: string): string {
    let data = this.dataDir;
    try { data = realpathSync.native(data); } catch { /* Not created yet. */ }
    const inside = relative(key, data);
    return inside && inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside) ? `${inside.split(sep).join('/')}/` : '';
  }

  private readonly copyRoots = new Map<string, string>();
  private readonly repoDirs = new Map<string, string>();

  repoDir(key: string): string {
    key = this.copyRoots.get(key) ?? key;
    let dir = this.repoDirs.get(key);
    if (dir === undefined) { dir = join(this.root, checkpointRepoName(key)); this.repoDirs.set(key, dir); }
    return dir;
  }

  /**
   * Hold the repository lock for short operations that depend on snapshot refs, such as registering a rewind target.
   * The same lock prevents new protections between rechecking deletion candidates and deleting refs.
   */
  holdRepo<T>(key: string, task: () => T): Promise<T> {
    return this.withRepo(this.repoDir(key), Date.now() + SNAPSHOT_MS, async () => task());
  }

  private hasKey(key: string): boolean {
    return this.store.hasCheckpointKey?.(key) ?? this.store.listCheckpointIndex(key).length > 0;
  }

  private releaseCopy(key: string): void {
    if (!this.copyRoots.has(key) || this.hasKey(key)) return;
    if ([...this.views.values(), ...this.probes.values()].some(record => record.key === key)) return;
    this.userExcludePaths.delete(key);
    this.copyRoots.delete(key);
  }

  /** Capture before and after snapshots. Return failure or limit reasons without throwing and mark a gap in this scope on failure. */
  async snapshot(request: Omit<SnapshotRequest, 'probeRef'>): Promise<SnapshotResult> {
    const deadline = request.deadlineAt ?? Date.now() + SNAPSHOT_MS;
    let registered = false;
    try {
      // Use the source and candidate IDs saved before copying. Existing pending copies keep their previous repository.
      const { key, opId } = request;
      if (request.stage === 'op' && request.opPhase === 'before' && opId === basename(key)
          && dirname(dirname(key)) === placesRoot(this.dataDir) && !this.copyRoots.has(key)) {
        const write = this.store.readCheckpointDelegation?.(request.sessionId, basename(dirname(key)))?.write;
        if (write && write.root !== key && write.attempts.some(attempt => attempt.id === opId) && !this.hasKey(key)) {
          this.copyRoots.set(key, write.root);
          registered = true;
        }
      }
      const repo = this.repoDir(key);
      // Only plain turn snapshots share a scan. Operations keep their own deadline, abort signal and place in the queue.
      const record = (request.stage === 'before' || request.stage === 'after') && !request.detached && !request.signal && request.deadlineAt === undefined
        ? await this.sharedScan(request, repo, deadline)
        : await this.withRepo(repo, deadline, () => this.build(request, repo, deadline), request.signal);
      return { ok: true, record };
    } catch (error) {
      if (registered) {
        this.copyRoots.delete(request.key);
        this.userExcludePaths.delete(request.key);
      }
      // Detached snapshots are outside the chain, so failures leave no gap.
      if (!request.detached) { try { this.store.markCheckpointGap(request.key); } catch { /* Return the reason even if marking the gap fails. */ } }
      const limit = error instanceof SnapshotFailure && error.limit;
      const reasonI18n = wireOf(error);
      const diskFull = (error as NodeJS.ErrnoException)?.code === 'ENOSPC';
      return { ok: false, reason: error instanceof Error ? error.message : String(error), ...(reasonI18n ? { reasonI18n } : {}), ...(diskFull ? { diskFull: true } : {}), limit };
    }
  }

  /** Turn snapshots of one scope still waiting for the repository lock. */
  private readonly batches = new Map<string, { deadline: number; members: WaitingSnapshot[] }>();

  /**
   * Turn snapshots that queue up on one scope share one scan of the work tree, which starts after all of them were asked for.
   * Each returns as soon as its own record exists.
   */
  private sharedScan(request: SnapshotRequest, repo: string, deadline: number): Promise<CheckpointRecord> {
    const { key } = request;
    // A batch runs on its first request's time limit, so a much later request opens its own.
    const open = this.batches.get(key);
    const waiting = open && deadline - open.deadline <= SNAPSHOT_MS / 6 ? open : undefined;
    const batch = waiting ?? { deadline, members: [] as WaitingSnapshot[] };
    const { members } = batch;
    const own = new Promise<CheckpointRecord>((resolve, reject) => members.push({ request, resolve, reject }));
    if (waiting) return own;
    this.batches.set(key, batch);
    const close = (): void => { if (this.batches.get(key) === batch) this.batches.delete(key); };
    this.withRepo(repo, deadline, () => {
      close();
      return this.buildBatch(members.map(member => member.request), repo, deadline, (at, result) =>
        result.status === 'fulfilled' ? members[at].resolve(result.value) : members[at].reject(result.reason));
    }).catch(error => { close(); for (const member of members) member.reject(error); });
    return own;
  }

  /**
   * Capture the current tree for viewing changed files in comparison branches. Skip persistence, predecessor links and change lists.
   * Leave gap markers and active rewind checks untouched. Protect the latest eight commits from GC with temporary refs.
   */
  async viewSnapshot(request: Omit<SnapshotRequest, 'view' | 'probeRef'>): Promise<SnapshotResult> {
    const deadline = Date.now() + SNAPSHOT_MS;
    const repo = this.repoDir(request.key);
    const pushedOut: CheckpointRecord[] = [];
    try {
      const record = await this.withRepo(repo, deadline, async () => {
        const made = await this.build({ ...request, view: true }, repo, deadline);
        this.views.set(made.id, made);
        const keep = new Set<string>([...this.views.keys()].slice(-8));
        // The shared table may evict another repository's entry. Remove it here and delete its ref after unlocking to avoid nested locks.
        for (const id of [...this.views.keys()]) if (!keep.has(id)) { pushedOut.push(this.views.get(id)!); this.views.delete(id); }
        return made;
      }, request.signal);
      // Avoid delaying the view on another repository's lock. Orphan cleanup collects leftover refs.
      for (const old of pushedOut) void this.dropViewRef(old);
      return { ok: true, record };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error), ...(wireOf(error) ? { reasonI18n: wireOf(error)! } : {}), limit: error instanceof SnapshotFailure && error.limit };
    }
  }

  /**
   * For rewind planning, compute the usual tree, predecessor, changes and gap without persisting, consuming a gap marker or marking failures.
   * Protect the commit from GC with refs/lair-probe/<id> until use finishes. Always remove the ref and record, even if creation fails.
   */
  async probeSnapshot<T>(request: Omit<SnapshotRequest, 'view' | 'detached' | 'probeRef'>, use: (record: CheckpointRecord) => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; reason: string; reasonI18n?: WireText; limit: boolean }> {
    const deadline = Math.min(Date.now() + SNAPSHOT_MS, request.deadlineAt ?? Infinity);
    const repo = this.repoDir(request.key);
    const probeRef = `refs/lair-probe/${randomUUID()}`;
    let record: CheckpointRecord;
    try {
      record = await this.withRepo(repo, deadline, async () => {
        const made = await this.build({ ...request, probeRef }, repo, deadline);
        this.probes.set(made.id, made);
        return made;
      }, request.signal);
    } catch (error) {
      await this.dropProbeRef(repo, probeRef);
      const limit = error instanceof SnapshotFailure && error.limit;
      return { ok: false, reason: error instanceof Error ? error.message : String(error), reasonI18n: wireOf(error), limit };
    }
    try {
      return { ok: true, value: await use(record) };
    } finally {
      this.probes.delete(record.id);
      this.releaseCopy(record.key);
      await this.dropProbeRef(repo, probeRef);
    }
  }

  /** Delete an evicted view ref from its repository with a fresh 10-second timeout. Ignore all failures including lock timeouts. */
  private async dropViewRef(old: CheckpointRecord): Promise<void> {
    try {
      const own = this.repoDir(old.key);
      this.releaseCopy(old.key);
      const end = Date.now() + 10_000;
      await this.withRepo(own, end, () => this.git(own, this.root, ['update-ref', '-d', old.ref], { deadline: end }));
    } catch { /* Orphan cleanup will collect it. */ }
  }

  /** Remove the probe ref with a fresh timeout. Ignore failures such as a missing ref. */
  private async dropProbeRef(repo: string, ref: string): Promise<void> {
    await this.git(repo, this.root, ['update-ref', '-d', ref], { deadline: Date.now() + 10_000 }).catch(() => undefined);
  }

  /** Persisted snapshot or temporary view or probe record. */
  readRecord(id: string): CheckpointRecord | undefined { return this.store.readCheckpoint(id) ?? this.views.get(id) ?? this.probes.get(id); }

  /** Internal verification only. Return bytes and type (regular, executable or symlink) for one path, or undefined if absent. Keep private to the backend. */
  async readFile(checkpointId: string, path: string): Promise<SnapshotFile | undefined> {
    const record = this.readRecord(checkpointId);
    if (!record) return undefined;
    this.used.set(checkpointId, Date.now());
    const repo = this.repoDir(record.key);
    const { code, kinds, data } = await readCheckpoint({ op: 'readFile', repo, ids: record.commit, path });
    if (code) throw snapshotReadError(code);
    return kinds.length ? { kind: fileKind(kinds[0]), bytes: data } : undefined;
  }

  /**
   * Read, check and write paths under root in order without passing their contents through JS. before, after and backup are checkpoint IDs.
   * An unknown ID counts as absent, as in readFile, except for the side an apply call writes or an undo plan (probe) goes back to: absence there would delete the file. A nonzero fail in a result is the argument for snapshotReadError.
   */
  async steps(op: StepOp, root: string, items: readonly NativeStep[]): Promise<StepResult[]> {
    const repos = new Set<string>();
    const commits = new Map<string, string | undefined>();
    const commit = (id: string | undefined) => {
      if (id === undefined || commits.has(id)) return id === undefined ? undefined : commits.get(id);
      const record = this.readRecord(id);
      if (record) { repos.add(this.repoDir(record.key)); this.used.set(id, Date.now()); }
      commits.set(id, record?.commit);
      return record?.commit;
    };
    const restored = op === 'apply' ? 'after' : op === 'probe' ? 'before' : undefined;
    if (restored && items.some(item => item[restored] !== undefined && !commit(item[restored]))) {
      throw new WireError(wire('wireWork.snapshot.recordMissing'), '스냅숏 기록을 찾지 못했습니다.');
    }
    const steps = items.map(item => ({ ...item, before: commit(item.before), after: commit(item.after), backup: commit(item.backup) }));
    return snapshotStepsNative([...repos], op, root, steps);
  }

  /** Is the commit still in the hidden repository after pruning and GC? */
  async hasCommit(record: CheckpointRecord): Promise<boolean> {
    try {
      const result = await readCheckpoint({ op: 'hasCommit', repo: this.repoDir(record.key), ids: record.commit });
      return result.code === 0;
    } catch { return false; }
  }

  /** Rewind candidates between snapshots with the same key. Status codes are A (added), D (deleted), M (modified) and T (type changed). */
  async diffSnapshots(from: VaultRecord, to: VaultRecord, omitted?: string[], current?: FileStamps): Promise<Array<{ path: string; status: string }>> {
    this.used.set(from.id, Date.now());
    this.used.set(to.id, Date.now());
    if (from.key !== to.key) throw new WireError(wire('wireWork.snapshot.otherScope'), '다른 범위의 스냅숏은 비교하지 않습니다.');
    if (from.metadataOnly || to.metadataOnly) {
      // Compare a metadata-only target against the full pre-execution list. Ordinary metadata trees contain only files with omitted content.
      if (omitted && from.metadataOnly && current) this.collectOmitted(await this.fileStamps(from), current, omitted);
      return [];
    }
    const list = await this.compareTrees(from, to, false);
    if ((!list.length && !omitted) || (!from.metaBlob && !to.metaBlob)) return list;
    const [a, b] = await Promise.all([this.fileStamps(from), this.fileStamps(to)]);
    // Metadata-only files may be absent from both Git trees.
    if (omitted) this.collectOmitted(a, b, omitted);
    return list.filter(item => !a.get(item.path)?.omitted && !b.get(item.path)?.omitted);
  }

  private collectOmitted(a: FileStamps, b: FileStamps, omitted: string[]): void {
    for (const [path, left] of a) {
      const right = b.get(path);
      if (!right || left.bytes !== right.bytes || left.ns !== right.ns) omitted.push(path);
    }
    for (const path of b.keys()) if (!a.has(path)) omitted.push(path);
  }

  /**
   * Compare a turn's before and after snapshots directly using the chain format and limits. Flag overflow and throw on comparison failure.
   */
  async diffDirect(from: CheckpointRecord, to: CheckpointRecord): Promise<{ changes: Array<{ path: string; status: string }>; overflow: boolean }> {
    this.used.set(from.id, Date.now());
    this.used.set(to.id, Date.now());
    if (from.key !== to.key) throw new Error('다른 범위의 스냅숏은 비교하지 않습니다.');
    const changes = await this.compareTrees(from, to, true);
    const overflow = changes.length > CHANGE_LIST;
    if (overflow) changes.length = CHANGE_LIST;
    return { changes, overflow };
  }

  /** Changed paths between commits or against an uncommitted tree. Throw on timeout or output overflow and return other codes. */
  private async readChanges(repo: string, ids: string, deadline?: number, signal?: AbortSignal) {
    const reply = await readCheckpoint({ op: 'changes', repo, ids, limit: LIST_LIMIT }, signal, deadline ?? Date.now() + GIT_DEFAULT_MS);
    if (reply.code === 4) throw readTimeout(deadline);
    if (reply.code === 6) {
      const reason = wire('wireWork.checkpoint.gitOutputTooBig');
      throw new SnapshotFailure(wireKo(reason), true, reason);
    }
    return reply;
  }

  private async compareTrees(from: Pick<CheckpointRecord, 'key' | 'commit'>, to: Pick<CheckpointRecord, 'commit'>, direct: boolean) {
    const { code, names, kinds } = await this.readChanges(this.repoDir(from.key), from.commit + to.commit);
    if (code !== 0) {
      const detail = `(code ${code})`;
      const message = `스냅숏을 비교하지 못했습니다. ${detail}`;
      if (direct) throw new Error(message);
      throw new WireError(wire('wireWork.snapshot.compareFailed', { detail }), message);
    }
    const list: Array<{ path: string; status: string }> = [];
    const count = direct ? Math.min(kinds.length, CHANGE_LIST + 1) : kinds.length;
    for (let i = 0, start = 0; i < count; i++) {
      const end = names.indexOf(0, start);
      list.push({ path: names.toString('utf8', start, end), status: String.fromCharCode(kinds[i]) });
      start = end + 1;
    }
    return list;
  }

  /**
   * Count lines per path between snapshots with the same key. Apply a separate 5-second timeout and output cap. Omit counts for binaries.
   * Throw on timeout, overflow or failure so callers can fall back to paths alone.
   */
  async diffNumstat(from: CheckpointRecord, to: CheckpointRecord): Promise<Map<string, { added: number; removed: number }>> {
    this.used.set(from.id, Date.now());
    this.used.set(to.id, Date.now());
    if (from.key !== to.key) throw new Error('다른 범위의 스냅숏은 비교하지 않습니다.');
    const { code, names, values } = await readCheckpoint({
      op: 'numstat', repo: this.repoDir(from.key), ids: from.commit + to.commit, limit: NUMSTAT_LIMIT,
    }, undefined, Date.now() + NUMSTAT_MS);
    if (code !== 0) throw new Error('줄 수를 세지 못했습니다.');
    const counts = new Map<string, { added: number; removed: number }>();
    const paths = names.toString('utf8').split('\0');
    for (let i = 0; i < values.length; i += 2) {
      if (values[i] >= 0) counts.set(paths[i / 2], { added: values[i], removed: values[i + 1] });
    }
    return counts;
  }

  /**
   * Unified diff for delegated writes between snapshots with the same key. If output exceeds limitBytes, return overflow without text.
   * Use the diffNumstat timeout and throw on comparison failure.
   */
  async diffPatch(from: CheckpointRecord, to: CheckpointRecord, limitBytes: number): Promise<{ text: string } | { overflow: true }> {
    this.used.set(from.id, Date.now());
    this.used.set(to.id, Date.now());
    if (from.key !== to.key) throw new Error('다른 범위의 스냅숏은 비교하지 않습니다.');
    const result = await gitRunBytes(this.root, this.gitArgs(this.repoDir(from.key), ['diff-tree', '-r', '--no-renames', '-p', '--no-color', from.commit, to.commit]),
      { timeoutMs: NUMSTAT_MS * 2, limit: limitBytes });
    if (result.overflow) return { overflow: true };
    if (result.timedOut || result.code !== 0) throw new Error('통합 diff 를 만들지 못했습니다.');
    return { text: result.stdout.toString('utf8') };
  }

  /** Line counts for one path, or undefined for missing or binary files. Use the diffNumstat timeout. */
  async diffNumstatPath(from: CheckpointRecord, to: CheckpointRecord, rel: string): Promise<{ added: number; removed: number } | undefined> {
    this.used.set(from.id, Date.now());
    this.used.set(to.id, Date.now());
    if (from.key !== to.key) throw new Error('다른 범위의 스냅숏은 비교하지 않습니다.');
    const { code, values } = await readCheckpoint({
      op: 'numstat', repo: this.repoDir(from.key), ids: from.commit + to.commit, path: rel, limit: NUMSTAT_LIMIT,
    }, undefined, Date.now() + NUMSTAT_MS);
    if (code !== 0) throw new Error('줄 수를 세지 못했습니다.');
    if (!values.length || values[0] < 0) return undefined;
    return { added: values[0], removed: values[1] };
  }

  /** Return counts for the first text change to the path in each pair of snapshots sharing a key. */
  async diffNumstatPaths(pairs: ReadonlyArray<readonly [CheckpointRecord, CheckpointRecord]>, rel: string): Promise<({ added: number; removed: number } | undefined)[]> {
    if (!pairs.length) return [];
    const now = Date.now();
    for (const [from, to] of pairs) {
      this.used.set(from.id, now);
      this.used.set(to.id, now);
    }
    const key = pairs[0][0].key;
    if (pairs.some(([from, to]) => from.key !== key || to.key !== key)) throw new Error('numstat batch: mixed keys');
    if (/[\n\0]/.test(rel)) throw new Error('numstat batch failed');
    const { code, values } = await readCheckpoint({
      op: 'numstatPairs', repo: this.repoDir(key), path: rel, limit: NUMSTAT_LIMIT * pairs.length,
      ids: pairs.map(([from, to]) => from.commit + to.commit).join(''),
    }, undefined, now + NUMSTAT_MS + pairs.length * 50);
    if (code !== 0 || values.length !== pairs.length * 2) throw new Error('numstat batch failed');
    const groups: ({ added: number; removed: number } | undefined)[] = [];
    for (let i = 0; i < values.length; i += 2) {
      groups.push(values[i] < 0 ? undefined : { added: values[i], removed: values[i + 1] });
    }
    return groups;
  }

  /**
   * Read one path across snapshots sharing a key. Reuse content for identical objects.
   * Throw on unexpected formats, mixed keys or paths containing newlines or \0 so callers can fall back to per-record reads.
   */
  async readPathAcross(records: CheckpointRecord[], rel: string): Promise<Map<string, PathAcross>> {
    const out = new Map<string, PathAcross>();
    if (!records.length) return out;
    const key = records[0].key;
    if (records.some(record => record.key !== key)) throw new Error('path batch: mixed keys');
    if (!rel || rel.includes('\n') || rel.includes('\0') || rel.endsWith('/')) throw new Error(BLOB_READ_FAILED);
    const unique = [...new Map(records.map(record => [record.id, record])).values()];
    if (unique.some(record => record.commit.length !== 40)) throw new Error(BLOB_READ_FAILED);
    const { code, kinds, data, values } = await readCheckpoint({
      op: 'readPathAcross', repo: this.repoDir(key), ids: unique.map(record => record.commit).join(''), path: rel,
    });
    if (code) throw new Error(BLOB_READ_FAILED);
    for (let i = 0; i < unique.length; i++) {
      const kind = kinds[i];
      const id = unique[i].id;
      if (kind === 4) out.set(id, { gone: true });
      else if (kind === 5) out.set(id, { absent: true });
      else if (kind) out.set(id, { kind: fileKind(kind), bytes: data.subarray(values[2 * i], values[2 * i + 1]) });
    }
    return out;
  }

  /**
   * Use path types and object IDs to reproduce the original before snapshot in a worktree and verify the new comparison baseline.
   * The hidden repository disables filters and line ending conversion so identical bytes yield identical object IDs.
   */
  async listTree(checkpointId: string, signal?: AbortSignal, withSizes = false, deadline?: number, paths?: string[]): Promise<Map<string, TreeEntry>> {
    const { repo, commit } = this.treeOf(checkpointId);
    const { code, names, kinds, data, values } = await readCheckpoint({
      op: 'listTree', repo, ids: commit, withSizes, paths,
    }, signal, deadline);
    if (code === 4) throw readTimeout(deadline);
    if (code) throw readFailed('indexReadFailed', code);
    const tree = new Map<string, TreeEntry>();
    const ids = data.toString('latin1');
    let start = 0;
    for (let i = 0; i < kinds.length; i++) {
      const end = names.indexOf(0, start);
      const path = names.toString('utf8', start, end);
      start = end + 1;
      const entry: TreeEntry = { kind: fileKind(kinds[i]), oid: ids.slice(i * 40, i * 40 + 40) };
      if (withSizes) entry.size = values[i];
      tree.set(path, entry);
    }
    return tree;
  }

  /** An excluded starting folder is reported even if pathsSignal (stop or deadline) aborted after it was found. */
  async checkWriteBase(base: Pick<CheckpointRecord, 'id' | 'key' | 'commit'>, write: Pick<DelegationWrite, 'root' | 'git' | 'scopeRel' | 'startRel'>,
    task: string, signal: AbortSignal, pathsSignal: AbortSignal, deadline?: number) {
    try {
      signal.throwIfAborted();
      this.used.set(base.id, Date.now());
      const repo = this.repoDir(base.key);
      const { root, git, scopeRel, startRel } = write;
      const program = git ? await findGit().catch(() => null) ?? '' : '';
      const call = toolCall(program, root, program ? withEngineFolders(process.env) : {});
      const result = await checkWriteBaseNative(pathsSignal, call, { repo, commit: base.commit, git, scopeRel, startRel, task, deadline: deadline ?? 0 });
      if (result.excluded) return { excluded: result.excluded };
      pathsSignal.throwIfAborted();
      if (result.unreachable.length) return { unreachable: result.unreachable };
    } catch {
      if (pathsSignal.aborted) throw abortError(pathsSignal);
    }
    return undefined;
  }

  /** The paths of listTree joined by NUL bytes with their sizes, for one native call. */
  async treeSizes(checkpointId: string, signal?: AbortSignal, deadline?: number): Promise<{ names: Buffer; sizes: Float64Array }> {
    const { repo, commit } = this.treeOf(checkpointId);
    const { code, names, values } = await readCheckpoint({ op: 'listTree', repo, ids: commit, withSizes: true }, signal, deadline);
    if (code === 4) throw readTimeout(deadline);
    if (code) throw readFailed('indexReadFailed', code);
    return { names, sizes: values };
  }

  /** Paths, kinds and contents that differ between two snapshots after removing what either side excluded. paths holds the first three. */
  async treesDiffer(wantedId: string, gotId: string, signal?: AbortSignal, deadline?: number): Promise<{ count: number; paths: string[] }> {
    const wanted = this.treeOf(wantedId), got = this.treeOf(gotId);
    const { code, count, paths } = await treesDifferNative([...new Set([wanted.repo, got.repo])], {
      wanted: wanted.commit, got: got.commit, wantedOut: wanted.record.excluded.map(item => item.path), gotOut: got.record.excluded.map(item => item.path),
      wantedFull: wanted.record.excludedTruncated === true,
    }, signal, deadline);
    if (code === 4) throw readTimeout(deadline);
    if (code) throw readFailed('indexReadFailed', code);
    return { count, paths };
  }

  private treeOf(checkpointId: string) {
    this.used.set(checkpointId, Date.now());
    const record = this.readRecord(checkpointId);
    if (!record) throw new WireError(wire('wireWork.snapshot.recordMissing'), '스냅숏 기록을 찾지 못했습니다.');
    return { record, repo: this.repoDir(record.key), commit: record.commit };
  }

  /** Allocate a buffer per batch so byte views passed to onFile remain valid after the callback. */
  async readBlobs(checkpointId: string, entries: readonly BlobRequest[], onFile: (path: string, file: SnapshotFile) => Promise<void>, signal?: AbortSignal, deadline?: number): Promise<void> {
    this.used.set(checkpointId, Date.now());
    const record = this.readRecord(checkpointId);
    if (!record) throw new WireError(wire('wireWork.snapshot.recordMissing'), '스냅숏 기록을 찾지 못했습니다.');
    const repo = this.repoDir(record.key);
    let batch: BlobRequest[] = [];
    let batchBytes = 0;
    const flush = async () => {
      if (signal?.aborted) throw abortError(signal);
      const { code, values, out: output } = await readCheckpoint({
        op: 'readBlobs', repo, ids: batch.map(entry => entry.oid).join(''),
        sizes: batch.map(entry => entry.size), capacity: batchBytes,
      }, signal, deadline);
      if (code === 4) throw readTimeout(deadline);
      if (code) throw new Error(BLOB_READ_FAILED);
      let start = 0;
      for (let i = 0; i < batch.length; i++) {
        if (signal?.aborted) throw abortError(signal);
        const entry = batch[i];
        await onFile(entry.path, { kind: entry.kind, bytes: output.subarray(start, values[i]) });
        start = values[i];
      }
      batch = [];
      batchBytes = 0;
    };
    for (const entry of entries) {
      if (entry.oid.length !== 40) throw new Error(BLOB_READ_FAILED);
      if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > READ_LIMIT) throw new Error(`${BLOB_READ_FAILED} ${entry.path}: size ${entry.size}`);
      if (batch.length && (batch.length >= BLOB_BATCH_COUNT || batchBytes + entry.size > BLOB_READ_BYTES)) await flush();
      batch.push(entry);
      batchBytes += entry.size;
    }
    if (batch.length) await flush();
  }

  /** Await onBatch (start offset, 1 for directly written entries) before writing the next batch. The caller removes leftover temporary files. */
  async writeBlobs(
    checkpointId: string,
    entries: readonly (BlobRequest & { temp: string })[],
    onBatch: (offset: number, written: Uint8Array) => Promise<void>,
    signal?: AbortSignal,
    deadline?: number,
  ): Promise<void> {
    this.used.set(checkpointId, Date.now());
    const record = this.readRecord(checkpointId);
    if (!record) throw new WireError(wire('wireWork.snapshot.recordMissing'), '스냅숏 기록을 찾지 못했습니다.');
    const repo = this.repoDir(record.key);
    let offset = 0;
    let batch: (BlobRequest & { temp: string })[] = [];
    let batchBytes = 0;
    const flush = async () => {
      if (signal?.aborted) throw abortError(signal);
      const { code, values } = await readCheckpoint({
        op: 'writeBlobs', repo, ids: batch.map(entry => entry.oid).join(''),
        sizes: batch.map(entry => entry.size), paths: batch.map(entry => entry.temp),
      }, signal, deadline);
      if (code === 4) throw readTimeout(deadline);
      if (code) throw new Error(BLOB_READ_FAILED);
      const written = new Uint8Array(batch.length);
      for (let i = 0; i < batch.length; i++) {
        written[i] = values[i] === 0 ? 1 : 0;
      }
      const at = offset;
      offset += batch.length;
      batch = [];
      batchBytes = 0;
      await onBatch(at, written);
    };
    for (const entry of entries) {
      if (entry.oid.length !== 40) throw new Error(BLOB_READ_FAILED);
      if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > READ_LIMIT) throw new Error(`${BLOB_READ_FAILED} ${entry.path}: size ${entry.size}`);
      if (batch.length && (batch.length >= BLOB_BATCH_COUNT || batchBytes + entry.size > BLOB_READ_BYTES)) await flush();
      batch.push(entry);
      batchBytes += entry.size;
    }
    if (batch.length) await flush();
  }

  // ---- Snapshot creation ----

  // Keep metadata in a separate parent to avoid collisions with user files named .lair-meta and keep it out of the restore tree.
  async fileStamps(record: VaultRecord): Promise<FileStamps> {
    const result: FileStamps = new Map();
    if (!record.metaBlob) return result;
    const { code, names, data, values } = await readCheckpoint({
      op: 'fileStamps', repo: this.repoDir(record.key), ids: record.metaBlob,
    });
    if (code) throw new Error(BLOB_READ_FAILED);
    let name = 0;
    let stamp = 0;
    for (const bytes of values) {
      const end = names.indexOf(0, name);
      const next = data.indexOf(0, stamp);
      const path = names.toString('utf8', name, end);
      result.set(path, { bytes, ns: data.toString('utf8', stamp, next), omitted: true });
      name = end + 1;
      stamp = next + 1;
    }
    return result;
  }

  private async build(request: SnapshotRequest, repo: string, deadline: number): Promise<CheckpointRecord> {
    let own!: PromiseSettledResult<CheckpointRecord>;
    await this.buildBatch([request], repo, deadline, (_, result) => { own = result; });
    if (own.status === 'rejected') throw own.reason;
    return own.value;
  }

  /** One scan of the first member's scope and one record per member. A record failure does not undo the other members. */
  private async buildBatch(members: SnapshotRequest[], repo: string, deadline: number,
    settled: (at: number, result: PromiseSettledResult<CheckpointRecord>) => void): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await this.objects.refreshLimit();
    // Preserve objects referenced by existing refs even if commit-tree or update-ref fails after publication.
    const keepPublished = async (): Promise<void> => {
      if (!this.objects.published(repo)) return;
      await rm(checkpointScratch(repo, checkpointRepoName(members[0].key)).indexFile, { force: true }).catch(() => undefined);
      this.pendingGc.add(repo);
      await writeFile(join(repo, 'lair-gc-at'), '0').catch(() => undefined);
    };
    try {
      const stamps: FileStamps = members[0].stamps ?? new Map();
      let scan = await this.scanTree({ ...members[0], stamps }, repo, deadline);
      let failed = false;
      for (const [at, member] of members.entries()) {
        if (member.stamps && member.stamps !== stamps) for (const [path, stamp] of stamps) member.stamps.set(path, { ...stamp });
        const [result] = await Promise.allSettled([this.writeRecord(member, repo, deadline, scan)]);
        failed ||= result.status === 'rejected';
        settled(at, result);
        scan = { ...scan, addedBytes: 16 * 1024 };
      }
      if (failed) await keepPublished();
    } catch (error) {
      await keepPublished();
      throw error;
    } finally {
      this.objects.end(repo);
    }
  }

  private async scanTree(request: SnapshotRequest, repo: string, deadline: number): Promise<Scan> {
    const { key } = request;
    // Skip file collection for overly broad directories. Report the missing rewind snapshot through the usual failure reason.
    if (isBroadRoot(key)) throw new SnapshotFailure(wireKo(wire('wireWork.broadScope.checkpoint')), false, wire('wireWork.broadScope.checkpoint'));
    if (!await lstat(key).then(info => info.isDirectory(), () => false)) throw new SnapshotFailure('작업 폴더를 찾지 못해 체크포인트를 만들지 않았습니다.', false, wire('wireWork.checkpoint.dirMissing'));
    const { signal } = request;
    signal?.throwIfAborted();
    await this.ensureRepo(repo, deadline, signal);
    const excludesChanged = await this.syncUserExcludes(repo, key, deadline, signal);
    signal?.throwIfAborted();
    const { indexFile, incoming } = checkpointScratch(repo, checkpointRepoName(key));
    // An interrupted git add may leave unpublished objects in the index.
    if (await access(incoming).then(() => true, () => false)) {
      await rm(indexFile, { force: true });
      await rm(incoming, { recursive: true, force: true });
    }
    let objectEnv: Record<string, string> | undefined;
    const inRepo = (args: string[], options: { input?: Buffer; limit?: number; literal?: boolean } = {}) => this.git(repo, key, args, { ...options, workTree: key, indexFile, deadline, signal, env: objectEnv });
    const own = this.ownData(key);
    const leftOut = (path: string): boolean => isDefaultExcluded(path) || (own !== '' && path.startsWith(own));

    // Collect tracked and new files from the hidden index with ignore rules applied. Use -t to identify tracked entries (H).
    const listed = await inRepo(['ls-files', '-z', '-v', '--cached', '--others', '--exclude-standard'], { limit: LIST_LIMIT });
    okOrThrow(listed, 'wireWork.checkpoint.step.list', '후보 목록');
    const candidates: Candidate[] = [];
    let assumeUnchanged = false;
    {
      const data = listed.stdout.toString('utf8');
      for (let from = 0, end; from < data.length; from = end + 1) {
        end = data.indexOf('\0', from);
        if (end < 0) end = data.length;
        if (end - from < 3) continue;
        if (data[from] === 'h') assumeUnchanged = true;
        candidates.push({ indexed: data[from] === 'H' || data[from] === 'h', path: data.slice(from + 2, end) });
      }
    }
    // Force-tracked files under ignored paths may be missing from both the hidden index and --others. Consult the user's tracked list.
    // Add only paths ignored by the hidden repository, excluding deleted tracked files and sparse checkout paths.
    // Skip additions on read or filter failure, timeout or overflow. Reuse the list below when filtering ignored paths.
    // Keep tracked files under default exclusions out of the snapshot.
    let ownTracked: Set<string> | undefined;
    const forcedTracked = new Set<string>();
    if (await lstat(join(key, '.git')).then(() => true, () => false)) {
      // Spend at most a third of the remaining time (up to 10 seconds) on optional additions, then proceed without them.
      const left = deadline - Date.now();
      const supplementEnd = Date.now() + Math.min(10_000, Math.max(0, Math.floor((deadline - Date.now()) / 3)));
      if (left > 0 && supplementEnd - Date.now() > 0) {
        try {
          // Filter missing tracked files by Git tags because an in-flight lstat cannot be cancelled.
          // git ls-files -t marks ordinary --cached entries H, sparse skip-worktree entries S and repeats deleted paths with R under --deleted.
          const own = await gitRunBytes(key, ['--git-dir', join(key, '.git'), '--work-tree', key, '-c', 'core.fsmonitor=false', 'ls-files', '-z', '-t', '--cached', '--deleted'],
            { timeoutMs: supplementEnd - Date.now(), limit: LIST_LIMIT, signal });
          if (!own.timedOut && !own.overflow && own.code === 0) {
            const have = new Set(candidates.map(item => item.path));
            const names = new Set<string>();
            const deleted = new Set<string>();
            const sparse = new Set<string>();
            for (const entry of parseNames(own.stdout)) {
              if (entry.length < 3 || entry[1] !== ' ') continue;
              const name = entry.slice(2);
              if (entry[0] === 'R') { deleted.add(name); continue; }
              if (entry[0] === 'S') sparse.add(name);
              names.add(name);
            }
            const missing: string[] = [];
            for (const name of names) {
              if (have.has(name) || sparse.has(name) || deleted.has(name) || leftOut(name)) continue;
              missing.push(name);
            }
            ownTracked = names;
            if (missing.length) {
              try {
                const ignoredMissing = await this.git(repo, key, ['check-ignore', '-z', '--stdin', '--no-index'],
                  { input: Buffer.from(missing.join('\0') + '\0'), limit: LIST_LIMIT, literal: false, workTree: key, indexFile, deadline: supplementEnd, signal });
                if (ignoredMissing.code === 0) {
                  // If the file disappears meanwhile, the later lstat skips it on ENOENT because indexed is false.
                  for (const name of parseNames(ignoredMissing.stdout)) {
                    candidates.push({ path: name, indexed: false });
                    forcedTracked.add(name);
                  }
                }
              } catch { /* Proceed without additions if filtering fails. */ }
            }
          }
        } catch { /* Keep the original candidates on read failure. */ }
      }
    }
    signal?.throwIfAborted();
    const canReduce = request.stage !== 'op' && !request.probeRef && !request.view;
    const countOnly = candidates.length > MAX_FILES;
    if (countOnly && !canReduce) throw new SnapshotFailure(`파일이 ${MAX_FILES.toLocaleString('en-US')}개를 넘었습니다(후보 ${candidates.length.toLocaleString('en-US')}개). 체크포인트를 만들지 않았습니다.`, true,
      wire('wireWork.checkpoint.tooManyFiles', { max: MAX_FILES.toLocaleString('en-US'), count: candidates.length.toLocaleString('en-US') }));

    // ls-files may report nested repositories including submodules as "dir/" but misses invalid .git files.
    // Check candidate directories for .git directly and exclude previously tracked descendants too.
    const nestedSet = new Set(candidates.filter(item => item.path.endsWith('/') && !item.indexed).map(item => item.path));
    {
      const folders = new Set<string>();
      for (const item of candidates) {
        if (item.path.endsWith('/')) continue;
        let slash = item.path.indexOf('/');
        while (slash >= 0) { folders.add(item.path.slice(0, slash + 1)); slash = item.path.indexOf('/', slash + 1); }
      }
      const list = [...folders];
      for (let from = 0; from < list.length; from += STAT_PARALLEL) {
        signal?.throwIfAborted();
        if (Date.now() > deadline) throw new SnapshotFailure(`시간 한도(${SNAPSHOT_MS / 1000}초)를 넘었습니다. 체크포인트를 만들지 않았습니다.`, true, wire('wireWork.checkpoint.timeout', { seconds: SNAPSHOT_MS / 1000 }));
        await Promise.all(list.slice(from, from + STAT_PARALLEL).map(async folder => {
          if (await lstat(join(key, folder, '.git')).then(() => true, () => false)) nestedSet.add(folder);
        }));
      }
    }
    // List only the outermost nested repositories, one entry each.
    const nested = [...nestedSet].filter(folder => {
      let slash = folder.indexOf('/');
      while (slash >= 0 && slash < folder.length - 1) { if (nestedSet.has(folder.slice(0, slash + 1))) return false; slash = folder.indexOf('/', slash + 1); }
      return true;
    });
    const nestedTop = new Set(nested);
    const underNested = (path: string): boolean => {
      if (!nestedTop.size) return false;
      let slash = path.indexOf('/');
      while (slash >= 0) {
        if (nestedTop.has(path.slice(0, slash + 1))) return true;
        slash = path.indexOf('/', slash + 1);
      }
      return false;
    };

    const excluded: Array<{ path: string; reason: CheckpointExcludeReason }> = [];
    const includePaths: string[] = [];
    const omittedPaths: string[] = [];
    const dropFromIndex: string[] = [...nested];
    let total = 0;
    let present = 0;
    let hasLink = false;
    // Track path sizes for present and total so ignored paths can be subtracted.
    const counted = new Map<string, number>();
    const stamps: FileStamps = request.stamps ?? new Map();
    for (const folder of nested) excluded.push({ path: folder, reason: 'sub-repo' });
    const work = candidates.filter(item => {
      if (item.path.endsWith('/') && !item.indexed) return false;
      if (leftOut(item.path) || underNested(item.path)) { if (item.indexed) dropFromIndex.push(item.path); return false; }
      return true;
    });
    for (let from = 0; from < work.length; from += STAT_PARALLEL) {
      signal?.throwIfAborted();
      if (Date.now() > deadline) throw new SnapshotFailure(`시간 한도(${SNAPSHOT_MS / 1000}초)를 넘었습니다. 체크포인트를 만들지 않았습니다.`, true, wire('wireWork.checkpoint.timeout', { seconds: SNAPSHOT_MS / 1000 }));
      await Promise.all(work.slice(from, from + STAT_PARALLEL).map(async item => {
        let info;
        const absolute = join(key, item.path);
        try { info = await lstat(absolute, { bigint: true }); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') {
            // Let add record tracked deletions. Skip new untracked files that disappeared.
            if (item.indexed) includePaths.push(item.path);
            return;
          }
          excluded.push({ path: item.path, reason: 'unreadable' });
          if (item.indexed) dropFromIndex.push(item.path);
          return;
        }
        const reject = (reason: CheckpointExcludeReason): void => { excluded.push({ path: item.path, reason }); if (item.indexed) dropFromIndex.push(item.path); };
        const bytes = Number(info.size);
        const ns = String(info.mtimeNs);
        if (info.isSymbolicLink()) {
          stamps.set(item.path, { bytes, ns, omitted: false });
          hasLink = true;
          present += 1;
          counted.set(item.path, 0);
          includePaths.push(item.path);
          return;
        }
        if (!info.isFile()) { reject(info.isDirectory() ? 'sub-repo' : 'special'); return; }
        try {
          const omitted = countOnly || await metadataOnly(absolute, bytes, bytes + ':' + ns + ':' + info.ctimeNs + ':' + info.ino);
          if (!omitted) await access(absolute, constants.R_OK);
          stamps.set(item.path, { bytes, ns, omitted });
          if (omitted) { omittedPaths.push(item.path); reject('size'); return; }
        } catch { reject('unreadable'); return; }
        total += bytes;
        present += 1;
        counted.set(item.path, bytes);
        includePaths.push(item.path);
      }));
    }

    // git add can reject previously indexed paths that are now ignored with "paths are ignored", blocking the entire snapshot.
    // Drop ignored paths unless the user's repository tracks them and their uncommitted changes must be preserved.
    // If filtering fails (missing Git, timeout, etc.), let add fail safely instead of silently including ignored files.
    let ignoreCheckFailure: string | undefined;
    let ignoreCheckFailureEn: string | undefined;
    const ignoredDropped: string[] = [];
    const keptIgnored = new Set<string>();
    const pathsToCheck = omittedPaths.length ? includePaths.concat(omittedPaths) : includePaths;
    if (pathsToCheck.length) {
      try {
        const checked = await inRepo(['check-ignore', '-z', '--stdin', '--no-index'], { input: Buffer.from(pathsToCheck.join('\0') + '\0'), limit: LIST_LIMIT, literal: false });
        if (checked.code > 1) {
          const checkErr = checked.err.trim().slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');
          if (!checkErr) throw new WireError(wire('wireWork.checkpoint.ignoreExitCode', { code: checked.code }), `종료 코드 ${checked.code}`);
          throw new Error(checkErr);
        }
        const ignoredNow = new Set(checked.code === 0 ? parseNames(checked.stdout) : []);
        if (ignoredNow.size) {
          // Read the user's tracked list without the hidden repository environment. Outside a repository the list is empty.
          const tracked = new Set<string>(ownTracked ?? []);
          if (!ownTracked && await lstat(join(key, '.git')).then(() => true, () => false)) {
            const left = deadline - Date.now();
            if (left <= 0) throw new WireError(wire('wireWork.checkpoint.ignoreTimeLimit'), '시간 한도를 넘었습니다.');
            const own = await gitRunBytes(key, ['--git-dir', join(key, '.git'), '--work-tree', key, '-c', 'core.fsmonitor=false', 'ls-files', '-z'],
              { timeoutMs: left, limit: LIST_LIMIT, signal });
            if (own.timedOut || own.overflow || own.code !== 0) {
              const ownErr = own.err.trim().slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');
              if (!ownErr) throw new WireError(wire('wireWork.checkpoint.ignoreTrackedListFailed'), '사용자 저장소 추적 목록을 읽지 못했습니다.');
              throw new Error(ownErr);
            }
            for (const name of parseNames(own.stdout)) tracked.add(name);
          }
          for (const path of ignoredNow) if (tracked.has(path)) keptIgnored.add(path);
          const dropped = [...ignoredNow].filter(path => !tracked.has(path));
          if (dropped.length) {
            const droppedSet = new Set(dropped);
            let keptCount = 0;
            for (const item of excluded) if (!droppedSet.has(item.path)) excluded[keptCount++] = item;
            excluded.length = keptCount;
            const kept = includePaths.filter(path => !droppedSet.has(path));
            includePaths.length = 0;
            includePaths.push(...kept);
            for (const path of dropped) {
              ignoredDropped.push(path);
              stamps.delete(path);
              const size = counted.get(path);
              if (size !== undefined) { present -= 1; total -= size; counted.delete(path); }
            }
            dropFromIndex.push(...dropped);
          }
        }
      } catch (error) {
        ignoreCheckFailure = error instanceof Error ? error.message : String(error);
        ignoreCheckFailureEn = wireLocal(wireOf(error), ignoreCheckFailure, 'en');
        // If ignore checks fail, omit force-tracked additions that add might reject.
        if (forcedTracked.size) {
          const kept = includePaths.filter(path => !forcedTracked.has(path));
          includePaths.length = 0;
          includePaths.push(...kept);
          for (const path of forcedTracked) {
            stamps.delete(path);
            const size = counted.get(path);
            if (size !== undefined) { present -= 1; total -= size; counted.delete(path); }
          }
        }
      }
    }
    let reduced = countOnly || total > MAX_TOTAL_BYTES ||
      (canReduce && (this.objects.limit === 0 || total >= this.objects.free));
    if (reduced && !canReduce) throw new SnapshotFailure(`파일 크기 합계가 1GB 를 넘었습니다(${Math.round(total / 1024 / 1024).toLocaleString('en-US')}MB). 체크포인트를 만들지 않았습니다.`, true,
      wire('wireWork.checkpoint.totalTooBig', { mb: Math.round(total / 1024 / 1024).toLocaleString('en-US') }));

    // Remove newly excluded paths from the index before add without touching worktree files. The hidden repository's empty HEAD requires -f.
    if (!reduced && dropFromIndex.length) {
      const removed = await inRepo(['rm', '-r', '--cached', '-f', '--ignore-unmatch', '-q', '--pathspec-from-file=-', '--pathspec-file-nul'],
        { input: Buffer.from(dropFromIndex.join('\0') + '\0') });
      okOrThrow(removed, 'wireWork.checkpoint.step.exclude', '제외 경로 정리');
    }

    // Record only counts and a sample of ignored paths by directory. Continue even if enumeration fails.
    signal?.throwIfAborted();
    const ignoredList = await this.ignoredPaths(repo, key, indexFile, deadline, signal);
    signal?.throwIfAborted();
    // Avoid double-counting ignored paths removed from the hidden index. Mark each path absent from the directory list as 'ignored'.
    const ignoredFolders = ignoredList.filter(path => path.endsWith('/'));
    const ignoredSet = new Set(ignoredList);
    for (const path of ignoredDropped) {
      if (ignoredSet.has(path) || ignoredFolders.some(folder => path.startsWith(folder))) continue;
      excluded.push({ path, reason: 'ignored' });
    }

    // Use the regular staging path even if only global ignore rules changed the classification of tracked files.
    const largeList = includePaths.length >= 4096;
    const excludes = largeList ? this.userExcludePaths.get(key) : undefined;
    const ignoredHash = !excludes || ignoreCheckFailure ? undefined : keptIgnored.size
      ? createHash('sha256').update([...keptIgnored].sort().join('\0')).digest('hex') : '';
    const addAll = async (reuseIndex: boolean): Promise<void> => {
      if (!includePaths.length) return;
      // Matching every path against the entire pathspec is expensive for large lists. Use an extra Git call only when
      // every candidate is a regular H file and no entries were excluded or added.
      if (reuseIndex && !excludesChanged && !assumeUnchanged &&
          ignoredHash !== undefined && excludes?.ignoredHash === ignoredHash &&
          !dropFromIndex.length && !hasLink && counted.size === candidates.length &&
          candidates.every(item => item.indexed && !item.path.includes('\uFFFD'))) {
        // Raw -z output pairs headers with paths. Stage type changes, deletions and ignore rule edits normally.
        const diff = await inRepo(['diff-files', '--raw', '-z', '--no-renames'], { limit: LIST_LIMIT });
        const entries = parseNames(diff.stdout);
        if (diff.code === 0 && entries.length % 2 === 0 && entries.every((entry, i) =>
          i % 2 === 0 ? /^:(100644|100755) \1 .* M$/.test(entry) : !/(^|\/)\.gitignore$/i.test(entry))) {
          // Preserve the original index for regular add even if files disappear or the index changes between checks.
          const trial = join(incoming, 'index');
          if (await copyFile(indexFile, trial).then(() => true, () => false)) {
            const options = { workTree: key, indexFile: trial, deadline, signal, env: objectEnv };
            // Compare before and after updating because -u may remove paths introduced before the copy.
            const matches = async (): Promise<boolean> => {
              const current = await this.git(repo, key, ['ls-files', '-z', '-v', '--cached'], { ...options, limit: LIST_LIMIT });
              return current.code === 0 && current.stdout.equals(listed.stdout);
            };
            if (await matches() && (await this.git(repo, key, ['add', '-u'], options)).code === 0 && await matches()) {
              await rename(trial, indexFile);
              return;
            }
          }
          await rm(trial, { force: true });
        }
      }
      // Use -f for ignored paths tracked by the user's repository, including those already in the hidden index on subsequent snapshots.
      // Ignored untracked paths were filtered above, as were forced paths when checks failed.
      // Writing and moving thousands of individual objects on Windows exceeds the deadline.
      // Let Git pack content only for this add into an empty index.
      const pack = process.platform === 'win32' && largeList && !reuseIndex ? ['-c', 'core.bigFileThreshold=0'] : [];
      const added = await inRepo([...pack, 'add', '-A', ...(keptIgnored.size > 0 && !ignoreCheckFailure ? ['-f'] : []), '--pathspec-from-file=-', '--pathspec-file-nul'], { input: Buffer.from(includePaths.join('\0') + '\0') });
      if (added.code !== 0 && ignoreCheckFailure) {
        const err = added.err.trim().slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');
        const args = { detail: err || `종료 코드 ${added.code}`, detailEn: err || `exit code ${added.code}`, ignore: ignoreCheckFailure.slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''), ignoreEn: (ignoreCheckFailureEn ?? ignoreCheckFailure).slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') };
        throw new SnapshotFailure(`파일 담기 실패: ${args.detail} (무시 경로 확인도 실패했습니다: ${args.ignore})`, false, wire('wireWork.checkpoint.addFailedIgnore', args));
      }
      okOrThrow(added, 'wireWork.checkpoint.step.add', '파일 담기');
    };
    const identity = { GIT_AUTHOR_NAME: 'lair', GIT_AUTHOR_EMAIL: 'lair@localhost', GIT_COMMITTER_NAME: 'lair', GIT_COMMITTER_EMAIL: 'lair@localhost' };
    let metaBlob: string | undefined;
    let metaParent: string | undefined;
    const oldIndex = await lstat(indexFile).then(info => Math.max(info.size, (info.blocks || 0) * 512), () => 0);
    await mkdir(incoming);
    const incomingEnv = { GIT_OBJECT_DIRECTORY: incoming, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(repo, 'objects')) };
    objectEnv = incomingEnv;
    let addedBytes: number | undefined;
    let treeId = '';
    try {
      for (;;) {
        try {
          if (!reduced) {
            await addAll(oldIndex > 0);
            let tree = await inRepo(['write-tree']);
            if (tree.code !== 0) {
              // GC may leave the index pointing to missing objects. Rebuild the index and retry once.
              await unlink(indexFile).catch(() => undefined);
              await addAll(false);
              tree = await inRepo(['write-tree']);
            }
            okOrThrow(tree, 'wireWork.checkpoint.step.tree', '트리 쓰기');
            treeId = tree.stdout.toString('utf8').trim();
          } else {
            metaParent = metaBlob = undefined;
            // Discard unpublished content together with the temporary index referencing it.
            await rm(indexFile, { force: true });
            await rm(incoming, { recursive: true, force: true });
            await mkdir(incoming);
            const empty = await inRepo(['mktree'], { input: Buffer.alloc(0) });
            okOrThrow(empty, 'wireWork.checkpoint.step.tree');
            treeId = empty.stdout.toString().trim();
            present = 0;
          }
          const lines: string[] = [];
          for (const path of reduced ? stamps.keys() : omittedPaths) {
            const entry = stamps.get(path);
            if (!entry) continue; // File excluded by ignore rules.
            entry.omitted = true;
            lines.push(JSON.stringify(path) + '\t' + entry.bytes + '\t' + entry.ns + '\n');
          }
          if (lines.length) {
            const blob = await inRepo(['hash-object', '-w', '--stdin'], { input: Buffer.from(lines.sort().join('')) });
            okOrThrow(blob, 'wireWork.checkpoint.step.add');
            metaBlob = blob.stdout.toString().trim();
            const tree = await inRepo(['mktree'], { input: Buffer.from('100644 blob ' + metaBlob + '\t.lair-meta\n') });
            okOrThrow(tree, 'wireWork.checkpoint.step.tree');
            const parent = await this.git(repo, key, ['-c', 'commit.gpgsign=false', 'commit-tree', tree.stdout.toString().trim(), '-m', 'lair metadata'],
              { deadline, signal, env: { ...objectEnv, ...identity, GIT_AUTHOR_DATE: '@1 +0000', GIT_COMMITTER_DATE: '@1 +0000' } });
            okOrThrow(parent, 'wireWork.checkpoint.step.commit');
            metaParent = parent.stdout.toString().trim();
          }
        } catch (error) {
          if (reduced || !canReduce || signal?.aborted) throw error;
          // Git exit codes lack errno. Check actual free space without parsing output messages.
          if ((error as NodeJS.ErrnoException)?.code !== 'ENOSPC') {
            await this.objects.refreshLimit(true);
            if (this.objects.free > total && this.objects.limit) throw error;
          }
          reduced = true;
          continue;
        }
        addedBytes = await this.objects.publish(repo, incoming, indexFile, oldIndex,
          reduced || !canReduce ? undefined : () => this.protectedSize(request, deadline, treeId, metaParent, incomingEnv));
        if (addedBytes !== undefined) break;
        reduced = true;
      }
      if (excludes) excludes.ignoredHash = ignoredHash;
    } catch (error) {
      // Prevent the next request from using an index referencing temporary objects.
      await unlink(indexFile).catch(() => undefined);
      throw error;
    } finally {
      await rm(incoming, { recursive: true, force: true });
    }

    return { ...(metaBlob ? { metaBlob } : {}), ...(metaParent ? { metaParent } : {}), ...(reduced ? { metadataOnly: true as const } : {}),
      treeId, present, addedBytes, excluded, ignoredList };
  }

  private async writeRecord(request: SnapshotRequest, repo: string, deadline: number, scan: Scan): Promise<CheckpointRecord> {
    const { key, signal } = request;
    const { treeId, metaBlob, metaParent, present, excluded, ignoredList, addedBytes } = scan;
    const canReduce = request.stage !== 'op' && !request.probeRef && !request.view;
    const identity = { GIT_AUTHOR_NAME: 'lair', GIT_AUTHOR_EMAIL: 'lair@localhost', GIT_COMMITTER_NAME: 'lair', GIT_COMMITTER_EMAIL: 'lair@localhost' };
    // Start checking the ref name now and await it when choosing the ref.
    const phaseName = request.stage === 'op' ? `op-${refPart(request.opId ?? 'unknown')}${request.opPhase ? `-${request.opPhase}` : ''}` : request.stage;
    const prefix = this.copyRoots.has(key) ? checkpointRepoName(key) + '/' : '';
    const refBase = `refs/lair/${prefix}${refPart(request.sessionId)}/${refPart(request.turnId)}/${phaseName}`;
    const existingRun = request.view || request.probeRef ? Promise.resolve(undefined) : this.git(repo, this.root, ['rev-parse', '--verify', '-q', refBase], { deadline, signal });
    existingRun.catch(() => undefined);
    // The lock keeps the previous snapshot for this key stable across the checks below.
    // Start the native predecessor check early and compare trees natively without invoking Git.
    const prev = request.view || request.detached ? undefined : this.store.lastCheckpoint(key);
    const aliveRun = prev ? readCheckpoint({ op: 'hasCommit', repo, ids: prev.commit }, signal, deadline) : undefined;
    aliveRun?.catch(() => undefined);

    const id = randomUUID();
    const at = new Date().toISOString();
    const message = `lair checkpoint ${request.stage}${request.opPhase ? ` ${request.opPhase}` : ''}\n\n대화: ${request.sessionId}\n요청: ${request.turnId}\n`
      + `${request.opId ? `작업: ${request.opId}\n` : ''}번호: ${id}\n작업 폴더: ${request.dir}\n`;
    // Changed paths since the previous snapshot for this key.
    let prevId: string | undefined;
    let changes: Array<{ path: string; status: string }> = [];
    let changesOverflow = false;
    let lost = false;
    // Run commit and ref writes alongside the predecessor check and tree comparison.
    // Keep lookup decisions in the second task and return lost as a value so saving the commit never waits for lookup.
    signal?.throwIfAborted();
    const [made, checkRun] = await Promise.allSettled([
      (async () => {
        const commit = await this.git(repo, key, ['-c', 'commit.gpgsign=false', 'commit-tree', treeId, ...(metaParent ? ['-p', metaParent] : []), '-m', message], { deadline, env: identity, signal });
        okOrThrow(commit, 'wireWork.checkpoint.step.commit', '커밋 만들기');
        const made = commit.stdout.toString('utf8').trim();
        const existing = await existingRun;
        const ref = request.probeRef ?? (request.view ? `refs/lair-view/${id}` : existing?.code === 0 ? `${refBase}-${id.slice(0, 8)}` : refBase);
        okOrThrow(await this.git(repo, this.root, ['update-ref', ref, made], { deadline, signal }), 'wireWork.checkpoint.step.ref', 'ref 쓰기');
        return { commit: made, ref };
      })(),
      (async () => {
        if (!prev || !aliveRun) return { lost: false, diff: undefined };
        // Break the chain if pruning or GC left no valid previous commit. Native comparison returns immediately for identical trees.
        const alive = await aliveRun;
        if (alive.code === 4) throw readTimeout(deadline);
        if (alive.code !== 0) return { lost: true, diff: undefined };
        return { lost: false, diff: await this.readChanges(repo, prev.commit + treeId, deadline, signal) };
      })(),
    ]);
    if (made.status === 'rejected') throw made.reason;
    const { commit: commitId, ref } = made.value;
    if (prev) {
      if (checkRun.status === 'rejected') throw checkRun.reason;
      lost = checkRun.value.lost;
    }
    if (prev && !lost) {
      prevId = prev.id;
      const diff = checkRun.status === 'fulfilled' ? checkRun.value.diff : undefined;
      if (diff) {
        okOrThrow({ code: diff.code, err: `(code ${diff.code})` }, 'wireWork.checkpoint.step.diff', '변경 경로 비교');
        // Snapshots taken before Lair's folder was left out still hold it. Its absence here is not a deletion.
        const own = this.ownData(key);
        for (let i = 0, start = 0; i < diff.kinds.length; i++) {
          const end = diff.names.indexOf(0, start);
          const path = diff.names.toString('utf8', start, end);
          start = end + 1;
          if (own && path.startsWith(own)) continue;
          if (changes.length >= CHANGE_LIST) { changesOverflow = true; break; }
          changes.push({ status: String.fromCharCode(diff.kinds[i]), path });
        }
      }
    }
    if (!prevId) changes = [];

    // Exclusions with reasons (up to 500 entries plus counts by reason).
    const counts: Partial<Record<CheckpointExcludeReason, number>> = {};
    for (const item of [...excluded, ...ignoredList.map(path => ({ path, reason: this.ignoredReason(path) }))]) counts[item.reason] = (counts[item.reason] ?? 0) + 1;
    // A separate blob lists all metadata paths for this turn, leaving the 500 manifest slots free.
    const exclusions = canReduce ? excluded.filter(item => item.reason !== 'size') : excluded;
    const everything = [...exclusions, ...ignoredList.map(path => ({ path, reason: this.ignoredReason(path) }))]
      .sort((a, b) => REASON_ORDER.indexOf(a.reason) - REASON_ORDER.indexOf(b.reason));
    const excludedTotal = everything.length;

    // A missed checkpoint, unmatched before snapshot or lost predecessor creates a gap in this scope.
    // A mid-turn main apply before snapshot owned by the same request may immediately follow its before snapshot without a gap.
    const opened = prev && prev.stage === 'before' && !((request.stage === 'after' || request.owner === 'request') && prev.turnId === request.turnId);
    // A concurrent peer's before snapshot indicates interleaving. Other opened entries still indicate gaps.
    const interleaved = Boolean(opened && prev && request.peerTurns?.includes(prev.turnId));
    const peers = request.peers?.length ? [...new Set(request.peers)].slice(0, 50) : undefined;
    const gap = request.view || request.detached ? false : request.probeRef ? this.store.hasCheckpointGap(key) : this.store.takeCheckpointGap(key);
    const record: VaultRecord = {
      ...(metaBlob ? { metaBlob } : {}), ...(scan.metadataOnly ? { metadataOnly: true } : {}),
      id, key, dir: request.dir, ...(request.worktreeId ? { worktreeId: request.worktreeId } : {}),
      sessionId: request.sessionId, turnId: request.turnId, stage: request.stage,
      ...(request.opId ? { opId: request.opId } : {}), ref, commit: commitId, at,
      included: present, excluded: everything.slice(0, EXCLUDE_LIST), excludedCounts: counts,
      ...(excludedTotal > EXCLUDE_LIST ? { excludedTruncated: true as const } : {}),
      ...(prevId ? { prev: prevId } : {}), changes, ...(changesOverflow ? { changesOverflow: true as const } : {}),
      owner: request.owner ?? (request.stage === 'before' ? 'outside' : request.stage === 'after' ? 'request' : 'op'),
      ...(request.mixed ? { mixed: true as const } : {}),
      ...(request.unconfirmed ? { unconfirmed: true as const } : {}),
      ...(gap || (opened && !interleaved) || lost ? { broken: true as const } : {}),
      ...(interleaved ? { interleaved: true as const } : {}),
      ...(peers ? { peers } : {}),
      ...(request.detached ? { detached: true as const } : {}),
    };
    // Skip persistence for views and probes.
    if (request.view || request.probeRef) return record;
    try { this.store.saveCheckpoint(record, this.copyRoots.get(key), addedBytes); }
    catch (error) {
      if (gap) { try { this.store.markCheckpointGap(key); } catch { /* Already handling a failure. */ } }
      throw error;
    }
    if (canReduce) this.remember({ id, key, sessionId: record.sessionId, turnId: record.turnId, ref, at, addedBytes });
    return record;
  }

  /** Paths omitted by ignore rules or default exclusions, one entry per directory. Return an empty list on failure. */
  private async ignoredPaths(repo: string, key: string, indexFile: string, deadline: number, signal?: AbortSignal): Promise<string[]> {
    try {
      const left = Math.min(10_000, deadline - Date.now());
      if (left <= 0) return [];
      const result = await gitRunBytes(key, this.gitArgs(repo, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], key),
        { timeoutMs: left, env: { GIT_INDEX_FILE: indexFile }, limit: 16 * 1024 * 1024, signal });
      if (result.code !== 0 || result.timedOut || result.overflow) return [];
      return parseNames(result.stdout);
    } catch { return []; }
  }

  private ignoredReason(path: string): CheckpointExcludeReason {
    return isDefaultExcluded(path) ? 'default-exclude' : 'ignored';
  }

  // ---- Hidden repository ----

  private gitArgs(repo: string, args: string[], workTree?: string): string[] {
    return ['--git-dir', repo, ...(workTree ? ['--work-tree', workTree] : []),
      '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args];
  }

  private async git(repo: string, cwd: string, args: string[],
    options: { input?: Buffer; limit?: number; literal?: boolean; workTree?: string; indexFile?: string; deadline?: number; env?: Record<string, string>; signal?: AbortSignal } = {})
    : Promise<{ code: number; stdout: Buffer; err: string; overflow: boolean }> {
    options.signal?.throwIfAborted();
    const left = options.deadline === undefined ? GIT_DEFAULT_MS : options.deadline - Date.now();
    // Report the actual default timeout (60 seconds) for calls without a deadline.
    const seconds = (options.deadline === undefined ? GIT_DEFAULT_MS : SNAPSHOT_MS) / 1000;
    if (left <= 0) throw new SnapshotFailure(`시간 한도(${seconds}초)를 넘었습니다. 체크포인트를 만들지 않았습니다.`, true, wire('wireWork.checkpoint.timeout', { seconds }));
    const result = await gitRunBytes(cwd, this.gitArgs(repo, args, options.workTree),
      { timeoutMs: left, input: options.input, limit: options.limit, literal: options.literal, signal: options.signal, env: { ...(options.indexFile ? { GIT_INDEX_FILE: options.indexFile } : {}), ...options.env } });
    if (result.timedOut) throw new SnapshotFailure(`시간 한도(${seconds}초)를 넘었습니다. 체크포인트를 만들지 않았습니다.`, true, wire('wireWork.checkpoint.timeout', { seconds }));
    if (result.overflow) throw new SnapshotFailure('Git 출력이 너무 커서 체크포인트를 만들지 않았습니다.', true, wire('wireWork.checkpoint.gitOutputTooBig'));
    return result;
  }

  /**
   * Serialize object publication, exclusion updates and cleanup per repository. Bound the wait and throw abortError if signal aborts.
   * Remove a queue tail only once it finishes and only if still current. Early departures must leave their tails linked until completion.
   */
  private async withRepo<T>(repo: string, deadline: number | undefined, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (deadline !== undefined) this.collecting.get(repo)?.abort();
    const prior = this.tails.get(repo) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>(done => { release = done; });
    const tail = prior.then(() => mine);
    this.tails.set(repo, tail);
    void tail.then(() => { if (this.tails.get(repo) === tail) this.tails.delete(repo); });
    try {
      await this.waitForRepo(prior, deadline, signal);
      return await task();
    } finally { release(); }
  }

  private async waitForRepo(prior: Promise<void>, deadline?: number, signal?: AbortSignal, timeout?: SnapshotFailure): Promise<void> {
    if (deadline !== undefined || signal) {
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      try {
        const waited = await Promise.race([
          prior.then(() => true),
          new Promise<boolean>(done => { if (deadline !== undefined) timer = setTimeout(() => done(false), Math.max(0, deadline - Date.now())); }),
          new Promise<never>((_, fail) => {
            if (!signal) return;
            onAbort = () => fail(abortError(signal));
            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) onAbort();
          }),
        ]);
        if (!waited) throw timeout ?? new SnapshotFailure('같은 범위의 다른 체크포인트 작업이 끝나지 않았습니다. 체크포인트를 만들지 않았습니다.', true, wire('wireWork.checkpoint.repoBusy'));
      } finally {
        if (timer) clearTimeout(timer);
        if (onAbort) signal?.removeEventListener('abort', onAbort);
      }
    } else await prior;
    signal?.throwIfAborted();
  }

  /**
   * For project moves, enqueue a barrier for each key. Wait for active operations and block new withRepo entries until release.
   * Queued calls resume on release or fail via repoBusy on deadline. Acquire repositories in sorted order to avoid deadlock. Release is idempotent.
   */
  async quiesce(keys: string[]): Promise<() => void> {
    const repos = [...new Set(keys.map(key => this.repoDir(key)))].sort();
    const releases: Array<() => void> = [];
    let released = false;
    const releaseAll = (): void => {
      if (released) return;
      released = true;
      for (const done of releases) done();
    };
    try {
      for (const repo of repos) {
        const prior = this.tails.get(repo) ?? Promise.resolve();
        let release!: () => void;
        const mine = new Promise<void>(done => { release = done; });
        const tail = prior.then(() => mine);
        this.tails.set(repo, tail);
        void tail.then(() => { if (this.tails.get(repo) === tail) this.tails.delete(repo); });
        releases.push(release);
        await prior;
      }
    } catch (error) {
      releaseAll();
      throw error;
    }
    return releaseAll;
  }

  /** Report storage paths, source existence and destination conflicts with one synchronous stat each during preview and confirmation. The caller moves files. */
  archiveMoves(pairs: Array<{ from: string; to: string }>): Array<{ from: string; to: string; fromDir: string; toDir: string; exists: boolean; conflict: boolean }> {
    const present = (path: string): boolean => { try { statSync(path); return true; } catch { return false; } };
    return pairs.map(pair => {
      const fromDir = this.repoDir(pair.from);
      const toDir = this.repoDir(pair.to);
      return { from: pair.from, to: pair.to, fromDir, toDir, exists: present(fromDir), conflict: present(toDir) };
    });
  }

  /** Clear ready, views and probes for the old key only while idle inside quiesce. */
  forgetKeys(keys: string[]): void {
    const set = new Set(keys);
    for (const key of set) {
      this.ready.delete(this.repoDir(key));
      this.repoDirs.delete(key);
      this.userExcludePaths.delete(key);
    }
    for (const [key, root] of this.copyRoots) if (set.has(root)) this.copyRoots.delete(key);
    for (const { key, repo } of this.store.checkpointRepos?.() ?? []) this.copyRoots.set(key, repo);
    for (const [id, record] of this.views) if (set.has(record.key)) this.views.delete(id);
    for (const [id, record] of this.probes) if (set.has(record.key)) this.probes.delete(id);
  }

  /** Initialize the bare repository and byte-preserving settings on first use per process. */
  private async ensureRepo(repo: string, deadline: number, signal?: AbortSignal): Promise<void> {
    if (this.ready.has(repo)) return;
    await mkdir(this.root, { recursive: true });
    const exists = await readFile(join(repo, 'HEAD')).then(() => true, () => false);
    if (!exists) {
      const made = await gitRunBytes(this.root, ['init', '--bare', '-q', repo], { timeoutMs: Math.max(1000, deadline - Date.now()), signal });
      if (made.code !== 0) {
        const detail = made.err.trim().slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');
        throw new SnapshotFailure(`숨은 저장소를 만들지 못했습니다. ${detail}`, false, wire('wireWork.checkpoint.repoInitFailed', { detail }));
      }
    }
    // Disable line ending conversion, path quoting, automatic GC and reflogs. Preserve executable bits and symlinks. Git for Windows turns
    // symlinks off system-wide, which would keep recording a file that replaced a link as a link.
    const config = ['[core]', '\trepositoryformatversion = 0', '\tbare = true', '\tautocrlf = false', '\tsafecrlf = false', '\tquotepath = false', '\tlogAllRefUpdates = false',
      ...(process.platform === 'win32' ? ['\tfscache = true', '\tignorecase = false'] : ['\tfilemode = true']), '\tsymlinks = true', '[gc]', '\tauto = 0', ''].join('\n');
    const current = await readFile(join(repo, 'config'), 'utf8').catch(() => '');
    if (current !== config) await writeFile(join(repo, 'config'), config);
    await mkdir(join(repo, 'info'), { recursive: true });
    if (await readFile(join(repo, 'info', 'attributes'), 'utf8').catch(() => '') !== ATTRIBUTES) await writeFile(join(repo, 'info', 'attributes'), ATTRIBUTES);
    if (!await readFile(join(repo, 'lair-gc-at'), 'utf8').then(() => true, () => false)) await writeFile(join(repo, 'lair-gc-at'), String(Date.now()));
    this.ready.add(repo);
  }

  /**
   * Append the user's .git/info/exclude (from the common Git directory for worktrees) to the hidden repository's info/exclude so candidate selection, forced additions and ignored lists agree.
   * Git already reads global core.excludesFile. Locate the file once per key with Git (retry after 30 seconds outside repositories), then read it directly.
   * Skip this for subdirectories because root-relative patterns would resolve incorrectly and could exclude files from rewind.
   */
  private async syncUserExcludes(repo: string, key: string, deadline: number, signal?: AbortSignal): Promise<boolean> {
    let cached = this.userExcludePaths.get(key);
    if (!cached || (cached.file === undefined && Date.now() - cached.at > 30_000)) {
      let file: string | undefined;
      let settled = false;
      const left = Math.min(5_000, deadline - Date.now());
      if (left > 0) {
        const found = await gitRunBytes(key, ['rev-parse', '--show-prefix', '--git-path', 'info/exclude'], { timeoutMs: left, signal }).catch(() => undefined);
        if (found && found.code === 0 && !found.timedOut) {
          // The first line is the working directory prefix from the repository root (empty at root). Cache confirmed subdirectories.
          const [prefix = '', line = ''] = found.stdout.toString('utf8').split('\n').map(item => item.trim());
          if (!prefix && line) file = resolve(key, line);
          settled = true;
        }
      }
      cached = { file, at: settled ? Number.POSITIVE_INFINITY : Date.now() };
      this.userExcludePaths.set(key, cached);
    }
    const user = cached.file ? await readFile(cached.file, 'utf8').catch(() => '') : '';
    // Keep Git from walking Lair's own folder. A work tree .gitignore can still re-include it; the candidate filter drops it then.
    const own = this.ownData(key);
    const want = (user.trim() ? `${EXCLUDE_FILE}# user repo info/exclude\n${user.endsWith('\n') ? user : `${user}\n`}` : EXCLUDE_FILE)
      + (own ? `/${own.replace(/[\\*?[]/g, '\\$&')}\n` : '');
    const target = join(repo, 'info', 'exclude');
    const previous = await readFile(target, 'utf8').catch(() => '');
    if (previous === want) return false;
    const growth = (Math.ceil(Buffer.byteLength(want) / 4096) - Math.ceil(Buffer.byteLength(previous) / 4096)) * 4096;

    await writeFile(target, want);
    this.objects.chargeExclude(repo, growth);
    return true;
  }

  // ---- Retention ----

  /**
   * Remove refs and records only for turns withdrawn before reaching the engine. Use the same repository lock as prune.
   * Skip protected snapshots and leave failures for the next cleanup without throwing.
   */
  async dropTurn(sessionId: string, turnId: string): Promise<void> {
    const pick = (): VaultEntry[] => {
      const guard = new Set(this.protector());
      return this.store.listCheckpointIndex().filter(entry => entry.sessionId === sessionId && entry.turnId === turnId && !guard.has(entry.id));
    };
    const entries = pick();
    if (!entries.length) return;
    try { await this.deleteSnapshots(entries, () => new Set(pick().map(entry => entry.id))); } catch { /* Retry during the next cleanup. */ }
  }

  private loadRecent(index: VaultEntry[], live: ReadonlySet<string>): void {
    this.recent.clear();
    for (const entry of index) {
      if (live.has(entry.sessionId) && !isOperation(entry)) this.remember(entry);
    }
  }

  // Before and after snapshots share one turn slot per session even if received separately.
  private remember(row: VaultEntry): void {
    const { sessionId, turnId } = row;
    let recent = this.recent.get(sessionId);
    if (!recent) this.recent.set(sessionId, recent = new Map());
    const rows = recent.get(turnId) ?? [];
    rows.push(row);
    recent.set(turnId, rows);
    if (recent.size > CHECKPOINT_KEEP_REQUESTS) recent.delete(recent.keys().next().value!);
  }

  // Check only above total size H. Git counts objects reused by later turns once even after the oldest turn expires.
  private async protectedSize(request: SnapshotRequest, deadline: number, tree: string, meta: string | undefined, env: Record<string, string>): Promise<number> {
    // Count temporary objects alongside guaranteed storage because the new tree may reuse content from evicted turns.
    const current = this.repoDir(request.key);
    const groups = new Map<string, string[]>([[current, meta ? [tree, meta] : [tree]]]);
    for (const [session, turns] of this.recent) {
      const outgoing = session === request.sessionId && !turns.has(request.turnId) && turns.size === CHECKPOINT_KEEP_REQUESTS
        ? turns.keys().next().value : undefined;
      for (const [turn, rows] of turns) {
        if (turn === outgoing) continue;
        for (const row of rows) {
          const repo = this.repoDir(row.key);
          const refs = groups.get(repo) ?? [];
          refs.push(row.ref);
          groups.set(repo, refs);
        }
      }
    }
    let total = 0;
    const until = Math.min(deadline, Date.now() + 1500);
    for (const [repo, names] of groups) {
      const refs = names.join('\n') + '\n';
      const cached = this.measuredRefs.get(repo);
      if (cached?.refs === refs) { total += cached.bytes; continue; }
      if (Date.now() >= until) return Infinity;
      const result = await gitRunBytes(this.root, ['--git-dir', repo, 'rev-list', '--objects', '--disk-usage', '--stdin'],
        { input: Buffer.from(refs), timeoutMs: Math.max(1, until - Date.now()), signal: request.signal, env: repo === current ? env : undefined });
      const bytes = Number(result.stdout.toString().trim());
      if (result.code || result.timedOut || !Number.isSafeInteger(bytes)) return Infinity;
      this.measuredRefs.set(repo, { refs, bytes });
      total += bytes;
    }
    return total;
  }

  /** Coalesce concurrent cleanup requests from startup, periodic checks and turn completion. */
  prune(liveSessions: ReadonlySet<string>): Promise<void> {
    if (this.pruning) {
      this.pending = liveSessions;
      return this.pruning;
    }
    this.pruning = this.runPrune(liveSessions).finally(() => {
      this.pruning = undefined;
      const pending = this.pending;
      this.pending = undefined;
      if (pending) return this.prune(pending);
    });
    return this.pruning;
  }

  private async runPrune(live: ReadonlySet<string>): Promise<void> {
    const cutoff = Date.now();
    if (cutoff < this.retryAt) return;
    const sweep = cutoff - this.straySweepAt >= SIZE_CHECK_MS;
    const removed = this.live && [...this.live].some(id => !live.has(id));
    this.live = live;
    if (!sweep && !removed && !this.retryAt && !this.pendingGc.size && this.objects.bytes <= Math.max(this.objects.limit, this.blockedAt)) return;
    let complete = false;
    try {
      await mkdir(this.root, { recursive: true });
      await this.objects.refreshLimit();
      const marker = join(this.root, 'retention-v2');
      const migrate = !await access(marker).then(() => true, () => false);
      if (sweep) {
        const current = this.store.listCheckpointIndex();
        if (!this.straySweepAt) {
          this.loadRecent(current, live);
          await this.objects.measure();
        }
        this.straySweepAt = cutoff;
        await this.dropStrayRefs(current);
      }
      // Measure the previous collection before deciding how much more to delete.
      const collected = new Set<string>();
      if (!await this.flushGc(collected)) return;
      this.store.touchCheckpoints?.(this.used);
      this.used.clear();
      const index = this.store.listCheckpointIndex();
      this.loadRecent(index, live);
      const retired = await this.retiredKeys(index, cutoff);
      const guard = new Set(this.protector());
      const obsolete: VaultEntry[] = [];
      const groups = new Map<string, { rows: VaultEntry[]; used: number; bytes: number; protected: boolean }>();
      const sessionUse = new Map<string, number>();
      for (const entry of index) {
        const { key, sessionId, turnId, id } = entry;
        const at = Date.parse(entry.at);
        const op = isOperation(entry);
        if (!(at <= cutoff) || (op && at >= this.openedAt && cutoff - at < 60_000)) continue;
        const recent = this.recent.get(sessionId)?.has(turnId);
        if ((retired.has(key) && !recent) || (!live.has(sessionId) && !this.isPlace(key))) {
          if (!guard.has(id)) obsolete.push(entry);
          continue;
        }
        if (this.isPlace(key)) continue;
        const turn = sessionId + '\0' + turnId;
        const group = groups.get(turn) ?? { rows: [], used: 0, bytes: 0, protected: false };
        group.rows.push(entry);
        group.used = Math.max(group.used, at, entry.usedAt ?? 0, this.used.get(id) ?? 0);
        group.bytes += entry.addedBytes ?? 0;
        group.protected ||= guard.has(id);
        groups.set(turn, group);
        sessionUse.set(sessionId, Math.max(group.used, sessionUse.get(sessionId) ?? 0));
      }
      const older: Array<NonNullable<ReturnType<typeof groups.get>>> = [];
      const fallback: typeof older = [];
      for (const group of groups.values()) {
        if (group.protected) continue;
        const { sessionId, turnId } = group.rows[0];
        const recent = this.recent.get(sessionId);
        if (!recent?.has(turnId)) {
          if (migrate && group.rows.every(row => row.addedBytes == null)) obsolete.push(...group.rows);
          else older.push(group);
        } else if ([...recent.keys()].at(-1) !== turnId) fallback.push(group);
      }
      await this.deleteSnapshots(obsolete, async (rows, signal) => {
        const gone = await this.retiredKeys(rows, cutoff, signal);
        signal.throwIfAborted();
        const protectedIds = new Set(this.protector());
        return new Set(rows.filter(row => !protectedIds.has(row.id) &&
          (!retired.has(row.key) || gone.has(row.key))).map(row => row.id));
      });
      if (sweep || (migrate && !this.migrationQueued)) {
        for (const repo of new Set(index.map(entry => this.repoDir(entry.key)))) {
          if (this.pendingGc.has(repo) || collected.has(repo)) continue;
          const stamp = await readFile(join(repo, 'lair-gc-at'), 'utf8').catch(() => undefined);
          if (migrate || (stamp !== undefined && (!Number(stamp) || cutoff - Number(stamp) > GC_DAY_MS))) this.pendingGc.add(repo);
        }
        if (migrate) this.migrationQueued = true;
      }
      if (!await this.flushGc(collected)) return;
      if (migrate) await writeFile(marker, String(cutoff));
      if (this.objects.bytes > this.objects.limit) {
        older.sort((a, b) => a.used - b.used);
        fallback.sort((a, b) => sessionUse.get(a.rows[0].sessionId)! - sessionUse.get(b.rows[0].sessionId)! || a.used - b.used);
        if (!await this.enforceLimit(older, this.objects.limit * 0.75, collected)) return;
        if (this.objects.bytes > this.objects.limit && !await this.enforceLimit(fallback, this.objects.limit, collected)) return;
      }
      complete = true;
      this.blockedAt = this.objects.bytes > this.objects.limit ? this.objects.bytes + Math.min(this.objects.limit / 100, 1024 ** 2) : 0;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logLine('backend', `checkpoint prune failed: ${error}`);
    } finally {
      this.retryAt = complete ? 0 : Date.now() + 10_000;
      if (sweep || removed) await this.kept.prune(live, cutoff).catch(() => undefined);
    }
  }

  private async flushGc(collected: Set<string>): Promise<boolean> {
    for (const repo of this.pendingGc) {
      if (collected.has(repo)) return false;
      this.pendingGc.delete(repo);
      try {
        if (!await this.gcRepo(repo)) return false;
        collected.add(repo);
      } finally {
        if (!collected.has(repo)) this.pendingGc.add(repo);
      }
    }
    return this.objects.reconcile();
  }

  /** Reclaim one batch at a time. Recalculate from the remainder on the next pass if estimates were off. */
  private async enforceLimit(queue: Array<{ rows: VaultEntry[]; bytes: number }>, target: number, collected: Set<string>): Promise<boolean> {
    const plan: VaultEntry[] = [];
    let estimate = 0;
    let picked = 0;
    for (const group of queue) {
      if (this.objects.bytes - estimate <= target) break;
      if (group.rows.some(row => collected.has(this.repoDir(row.key)))) break;
      plan.push(...group.rows);
      estimate += group.bytes || Math.max(1, this.objects.bytes / queue.length);
      picked++;
    }
    await this.deleteSnapshots(plan, rows => {
      const guard = new Set(this.protector());
      const ids = new Set<string>();
      const held = new Set(rows.filter(row => guard.has(row.id) || this.used.has(row.id)).map(row => row.turnId));
      for (const row of rows) if (!held.has(row.turnId)) ids.add(row.id);
      return ids;
    });
    if (!await this.flushGc(collected)) return false;
    return picked === queue.length || this.objects.bytes <= this.objects.limit;
  }

  private isPlace(key: string): boolean {
    const rel = relative(placesRoot(this.dataDir), key);
    return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
  }

  private async retiredKeys(index: VaultEntry[], cutoff: number, signal?: AbortSignal): Promise<Set<string>> {
    const retired = new Set<string>();
    const keyOf = new Map<string, string>();
    const ownersOf = new Map<string, Set<string>>();
    for (const entry of index) {
      keyOf.set(entry.id, entry.key);
      const set = ownersOf.get(entry.key) ?? new Set<string>();
      set.add(entry.sessionId);
      ownersOf.set(entry.key, set);
    }
    for (const [key, owners] of ownersOf) {
      signal?.throwIfAborted();
      if (!this.isPlace(key)) {
        try { await lstat(key); } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') retired.add(key);
        }
        continue;
      }
      const parts = relative(placesRoot(this.dataDir), key).split(sep);
      // Accept only the two UUID components produced by the generator. Preserve aliases, nested paths and unknown records.
      if (parts.length !== 2 || parts.some(part => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(part))
        || key !== join(placesRoot(this.dataDir), ...parts)) continue;
      let missing = false;
      for (const dir of [placesRoot(this.dataDir), join(placesRoot(this.dataDir), parts[0]), key]) {
        signal?.throwIfAborted();
        try {
          const info = await lstat(dir);
          if (!info.isDirectory() || info.isSymbolicLink()) { missing = false; break; }
          missing = false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { missing = false; break; }
          missing = true;
        }
      }
      if (!missing) continue;
      // Even over budget, reclaim temporary copies only after confirming return and retention expiry.
      // Keep copies without evidence of return even if the owning session is gone.
      let released = true;
      for (const sessionId of owners) {
        signal?.throwIfAborted();
        const item = this.store.readCheckpointDelegation?.(sessionId, parts[0]);
        const attempt = item?.write?.attempts.find(candidate => candidate.id === parts[1]);
        if (!item || !attempt || item.write!.root === key || !releasedCheckpointAttempt(item, attempt, cutoff, RELEASED_HOLD_MS)) { released = false; break; }
        if (referencedCheckpoints(item).some(id => keyOf.get(id) === key)) { released = false; break; }
      }
      if (released) retired.add(key);
    }
    return retired;
  }

  /**
   * Delete refs and app records. Under the repository lock, compare candidates with fresh IDs recomputed from current records and protections.
   * Preserve entries created or protected while waiting for the lock.
   */
  private async deleteSnapshots(entries: VaultEntry[], fresh: (rows: VaultEntry[], signal: AbortSignal) => Set<string> | Promise<Set<string>>): Promise<void> {
    const byRepo = new Map<string, VaultEntry[]>();
    for (const entry of entries) {
      const repo = this.repoDir(entry.key);
      const group = byRepo.get(repo);
      if (group) group.push(entry);
      else byRepo.set(repo, [entry]);
    }
    for (const [repo, rows] of byRepo) {
      const finished = await this.maintenance(repo, async signal => {
        if (!await access(join(repo, 'HEAD')).then(() => true, () => false)) return;
        signal.throwIfAborted();
        const still = await fresh(rows, signal);
        signal.throwIfAborted();
        const list = rows.filter(item => still.has(item.id));
        if (!list.length) return;
        const input = Buffer.from(list.map(item => `delete ${item.ref}\n`).join(''));
        const result = await gitRunBytes(this.root, ['--git-dir', repo, 'update-ref', '--stdin'], { timeoutMs: GIT_DEFAULT_MS, input, signal });
        if (result.code !== 0 || result.timedOut) throw new Error(`checkpoint ref cleanup failed: ${repo}`);
        this.store.deleteCheckpoints(list.map(item => item.id));
        this.pendingGc.add(repo);
        for (const row of list) {
          const turns = this.recent.get(row.sessionId);
          if (!turns?.has(row.turnId) || isOperation(row)) continue;
          const kept = turns.get(row.turnId)!.filter(entry => entry.id !== row.id);
          if (kept.length) turns.set(row.turnId, kept);
          else turns.delete(row.turnId);
        }
        await writeFile(join(repo, 'lair-gc-at'), '0');
        const rootKey = this.copyRoots.get(list[0].key) ?? list[0].key;
        for (const key of new Set(list.map(item => item.key))) {
          if (!this.copyRoots.has(key) || this.hasKey(key)) continue;
          await rm(checkpointScratch(repo, checkpointRepoName(key)).indexFile, { force: true });
          this.releaseCopy(key);
        }
        await this.removeEmptyRepo(repo, signal, rootKey);
      });
      if (!finished) throw new Error('checkpoint cleanup interrupted');
    }
  }

  /** Call only under the repository lock. Reclaim disk space only when no records, Git refs, active views or probes remain. */
  private async removeEmptyRepo(repo: string, signal: AbortSignal, rootKey?: string): Promise<boolean> {
    const occupied = () => (rootKey ? this.hasKey(rootKey)
      : this.store.checkpointKeys().some(key => this.repoDir(key) === repo))
      || [...this.views.values(), ...this.probes.values()].some(entry => this.repoDir(entry.key) === repo);
    if (occupied()) return false;
    const refs = await gitRunBytes(this.root, ['--git-dir', repo, 'for-each-ref', '--format=%(refname)'], { timeoutMs: GIT_DEFAULT_MS, signal }).catch(() => undefined);
    if (!refs || refs.code !== 0 || refs.stdout.toString('utf8').trim()) return false;
    const info = await lstat(repo);
    if (!info.isDirectory() || info.isSymbolicLink() || occupied()) return false;
    signal.throwIfAborted();
    await this.discardDirectory(repo);
    this.pendingGc.delete(repo);
    this.ready.delete(repo);
    this.measuredRefs.delete(repo);
    if (rootKey) {
      this.repoDirs.delete(rootKey);
      this.userExcludePaths.delete(rootKey);
    }
    await this.objects.measure(repo);
    return true;
  }

  // Detach the directory first to release the repository lock before deleting many files.
  private async discardDirectory(path: string): Promise<void> {
    const discarded = join(this.root, 'discard-' + randomUUID());
    await rename(path, discarded);
    void rm(discarded, { recursive: true, force: true }).catch(() => undefined);
  }

  private async dropStrayRefs(index: VaultEntry[]): Promise<void> {
    const known = new Set(index.map(entry => entry.ref));
    const repos = new Set(index.map(entry => this.repoDir(entry.key)));
    // Also collect leftover view refs in repositories without records and temporary directories from interrupted cleanup.
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (/^[0-9a-f]{16}$/.test(entry.name)) repos.add(join(this.root, entry.name));
      if (/^(?:pack-[a-zA-Z0-9]{6}|discard-[0-9a-f-]{36})$/.test(entry.name)) {
        await rm(join(this.root, entry.name), { recursive: true, force: true });
      }
    }
    for (const repo of repos) {
      await this.maintenance(repo, async signal => {
        for (const name of await readdir(repo).catch(() => [])) {
          signal.throwIfAborted();
          const scratch = scratchName(name);
          if (!scratch || (scratch.kind === 'index' && scratch.hash)) continue;
          const { indexFile, incoming } = checkpointScratch(repo, scratch.hash);
          await rm(indexFile, { force: true });
          if (scratch.kind === 'incoming') await this.discardDirectory(incoming);
        }
        // Recheck only candidates missing from the initial list against current records under the lock.
        const listed = await gitRunBytes(this.root, ['--git-dir', repo, 'for-each-ref', '--format=%(refname)', 'refs/lair', 'refs/lair-probe', 'refs/lair-view'], { timeoutMs: GIT_DEFAULT_MS, signal }).catch(() => undefined);
        if (!listed || listed.code !== 0) return;
        // Collect probe and view refs left by shutdown. Creation registers probes and views under the same lock, protecting work in progress.
        const probing = new Set([...this.probes.values()].map(record => record.ref));
        const viewing = new Set([...this.views.values()].map(record => record.ref));
        const kept = (name: string, known: ReadonlySet<string>): boolean => name.startsWith('refs/lair-probe/') ? probing.has(name) : name.startsWith('refs/lair-view/') ? viewing.has(name) : known.has(name);
        const listedNames = listed.stdout.toString('utf8').split('\n').filter(name => name && !kept(name, known));
        if (!listedNames.length && listed.stdout.length) return;
        // Recheck immediately before deletion to preserve refs in app records.
        const stillKnown = listedNames.length ? new Set(this.store.listCheckpointIndex().map(entry => entry.ref)) : known;
        const stray = listedNames.filter(name => !kept(name, stillKnown));
        if (stray.length) {
          const input = Buffer.from(stray.map(name => `delete ${name}\n`).join(''));
          const result = await gitRunBytes(this.root, ['--git-dir', repo, 'update-ref', '--stdin'], { timeoutMs: GIT_DEFAULT_MS, signal, input });
          if (result.code || result.timedOut) return;
          this.pendingGc.add(repo);
          await writeFile(join(repo, 'lair-gc-at'), '0');
        }
        await this.removeEmptyRepo(repo, signal);
      });
    }
  }

  /** Avoid unpacking and duplicating packs shared across repositories. The last link is eligible for normal cleanup. */
  private async repack(repo: string, until: number, signal: AbortSignal): Promise<void> {
    const dir = join(repo, 'objects', 'pack');
    const keep: string[] = [];
    let independent = false;
    for (const name of await readdir(dir)) {
      signal.throwIfAborted();
      if (!/^pack-[0-9a-f]{40}\.pack$/.test(name)) continue;
      if ((await lstat(join(dir, name))).nlink > 1) keep.push('--keep-pack=' + name);
      else independent = true;
    }
    if (!independent) return;
    const repack = await gitRunBytes(this.root, ['--git-dir', repo, '-c', 'repack.writeBitmaps=false', 'repack', '-a', '-d', ...keep],
      { timeoutMs: Math.max(1, until - Date.now()), signal }).catch(() => undefined);
    if (!repack || repack.code !== 0 || repack.timedOut) throw new Error(`checkpoint repack failed: ${repo}`);
  }

  /** Incoming saves interrupt only cleanup Git processes in the same repository. Transfer the lock after Git exits. */
  private async maintenance(repo: string, task: (signal: AbortSignal) => Promise<void>): Promise<boolean> {
    if (this.tails.has(repo)) return false;
    const controller = new AbortController();
    const { signal } = controller;
    this.collecting.set(repo, controller);
    try {
      await this.withRepo(repo, undefined, async () => {
        signal.throwIfAborted();
        await task(signal);
      });
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally { this.collecting.delete(repo); }
    return !signal.aborted;
  }

  private async gcRepo(repo: string): Promise<boolean> {
    const done = await this.maintenance(repo, async signal => {
      if (!await access(join(repo, 'HEAD')).then(() => true, () => false)) return;
      await writeFile(join(repo, 'lair-gc-at'), '0');
      signal.throwIfAborted();
      await this.repack(repo, Date.now() + GC_MS, signal);
      const result = await gitRunBytes(this.root, ['--git-dir', repo, 'prune', '--expire=now'], { timeoutMs: GC_MS, signal });
      if (result.code !== 0 || result.timedOut) throw new Error(`checkpoint prune failed: ${repo}`);
      for (const name of await readdir(repo)) {
        signal.throwIfAborted();
        if (scratchName(name)?.kind === 'index') await rm(join(repo, name), { force: true });
      }
      await writeFile(join(repo, 'lair-gc-at'), String(Date.now()));
    });
    if (done) {
      this.measuredRefs.delete(repo);
      await this.objects.measure(repo);
    }
    return done;
  }
}
