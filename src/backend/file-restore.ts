// Plan each path for restoration, protection or deletion against the pre-turn checkpoint.
// Under an administrative lock independent of the session, write hidden repository bytes to a sibling temporary file and rename it. Also handle undo and restart recovery.
// Leave the user's Git index and refs untouched. The UI invokes the main process trash facility and reports results via trashed.
// src/backend/restore.ts handles history backup restoration separately.
// Applying an alternate model's branch response to the original folder (kind apply) differs only in its per-path targets.
// Planning, protection, execution, logging, undo and restart recovery are identical.
import { safeParts } from './delegation-paths';
import { fileKind, snapshotBatchNative, snapshotWriteNative, writeIoError, type StepResult } from './checkpoint-native';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readlink, realpath, stat, symlink, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { type CheckpointExcludeReason, type CheckpointRecord, type RestoreFileResult, type RestoreKind, type RestoreMark, type RestoreOp, type RestorePlan, type RestorePlanItem, type RestoreProtectReason, type ProjectTrashApproval, type RestoreRunResult, type RestoreStage, type Session, type Turn } from '../shared/contracts';
import { copiedTurn } from '../logic/records';
import { wire, wireKo, WireError, wireOf, type WireText } from '../shared/i18n/wire';
import { asyncReplyDisplay } from '../shared/async-reply';
import { snapshotReadError, type BlobRequest, type CheckpointStoreLike, type CheckpointVault, type FileStamps, type SnapshotFile, type VaultRecord } from './checkpoints';
import { aiCallScope } from './app-actions';
import { KeptRestore } from './kept-restore';
import { within } from './workspace';
import { wireReason } from './wire-reason';

/** Operation ID prefix for assessment snapshots used in planning. */
const JUDGE = 'judge-';
/** Time to wait for the UI to report trash results. */
const TRASH_WAIT_MS = 2 * 60 * 1000;
/** Files per operation log update. Record each batch as pending first. */
const BATCH = 25;
const MARKS = 20;

export interface RestoreStoreLike extends CheckpointStoreLike {
  checkpointsSince(id: string): CheckpointRecord[];
  checkpointsOfOtherKeysSince(key: string, at: string): CheckpointRecord[];
  saveRestoreOp(value: RestoreOp): void;
  readRestoreOp(id: string): RestoreOp | undefined;
  restoreOpByRequest(requestId: string): RestoreOp | undefined;
  listRestoreOps(stages: string[]): RestoreOp[];
}

export interface RestoreDeps {
  store: RestoreStoreLike;
  vault: CheckpointVault;
  session(id: string): Session | undefined;
  /** Request a session header save (full save if no prior record or turn count differs). Throw on failure for the caller to suppress. */
  saveHead(session: Session): void;
  /** Current session write lock key (resolved working directory path). */
  currentKey(session: Session): Promise<string>;
  /** Claim the scope under an independent administrative owner. For active writers return blocked text and its matching key. */
  /** Use apply wording for the blocking prompt when set, otherwise use restore wording. */
  claim(key: string, apply?: boolean): { blocked: string; blockedI18n?: WireText } | { release: () => void };
  changed(): void;
  closing(): boolean;
  /** Git HEAD and path relative to the repository root for this folder. Absent outside Git or if verification fails. */
  gitHead?(dir: string): Promise<{ head?: string; rel: string } | undefined>;
}

interface TargetBase {
  kind: RestoreKind;
  session: Session;
  key: string;
  dir: string;
  title: string;
  turnId?: string;
  op?: RestoreOp;
  /** For apply, session is the initiating branch, origin owns the original folder and turnId identifies the branch response. */
  origin?: Session;
  apply?: ApplyContext;
  /** Snapshot ID supplying each apply target. null means the path must be absent (trash). Rebuild for each plan. */
  wants?: Map<string, string | null>;
}

type SnapshotTarget = TargetBase & { target: CheckpointRecord; kept?: never };
type Target = SnapshotTarget | (TargetBase & { kept: KeptRestore; target?: never });

/** Apply records include the original turn, branch reply, original post-turn checkpoint (changed paths), comparison baseline and post-reply checkpoint. */
interface ApplyContext {
  originTurn: Turn;
  branchTurn: Turn;
  originAfter: CheckpointRecord;
  /** For contiguous checkpoints use the original turn's post-checkpoint change list. For intervening or concurrent work compare before and after directly. */
  originChanges: Array<{ path: string; status: string }>;
  baseline: CheckpointRecord;
  /** Measure branch changes from the first real turn's preceding checkpoint or fall back to baseline. prepMixed indicates baseline may include setup changes. */
  diffBase: CheckpointRecord;
  prepMixed: boolean;
  branchAfter: CheckpointRecord;
  worktreeId?: string;
}

interface Resolved { ok: true; value: Target }
interface Refused { ok: false; reason: string; reasonI18n?: WireText }

/** Refusal with a message and matching key. Preserve the existing Korean message. */
function refuse(reason: string, reasonI18n: WireText): Refused {
  return { ok: false, reason, reasonI18n };
}

/** First prompt line for display. */
export function firstLine(turn: Turn | undefined): string {
  const line = asyncReplyDisplay(turn?.prompt ?? '').split('\n').map(item => item.trim()).find(Boolean);
  if (!line) return '(첨부만)';
  return line.length > 80 ? `${line.slice(0, 80).replace(/[\uD800-\uDBFF]$/, '')}…` : line;
}

const REASON_ORDER: RestoreProtectReason[] = ['other-session', 'shared', 'later', 'mixed', 'unconfirmed', 'outside', 'changed', 'overlap', 'broken', 'branch-excluded', 'unknown'];
const REASON_NOTES: Record<RestoreProtectReason, string> = {
  outside: '그 뒤 사용자나 다른 도구가 바꿨어',
  'other-session': '다른 대화의 요청이 바꿨어',
  shared: '같은 폴더에서 다른 대화가 함께 돌아 어느 쪽 변경인지 가려내지 못했어',
  mixed: '명령 위임·터미널이 함께 바꿔 이 요청의 변경만 가려내지 못했어',
  unconfirmed: '결과를 알 수 없는 요청이 바꿨어',
  broken: '변경 기록이 끊겨 확인하지 못했어',
  changed: '지금 내용이 마지막 기록과 달라(그 뒤 바뀜)',
  overlap: '겹치는 다른 폴더 범위의 기록에서도 바뀌었어',
  unknown: '기록에 없는 변경이라 확인하지 못했어',
  later: '원래 요청 뒤의 요청이나 되돌리기가 바꿨어',
  'branch-excluded': '분기 대화 쪽에서 체크포인트 밖이 됐어',
};
/** Skip apply planning above this target path limit. */
const APPLY_PATHS = 3000;

type FindSession = (id: string) => Session | undefined;

/** Checkpoint field on the owning turn tracks concurrency even if saving peer details after the snapshot failed. */
function ownerSlot(record: CheckpointRecord, find: FindSession) {
  return find(record.sessionId)?.turns.find(turn => turn.id === record.turnId)?.checkpoint;
}

/** Union of concurrent peer session IDs from the record and its owning turn. */
function peerIds(record: CheckpointRecord, find: FindSession): string[] {
  const slot = ownerSlot(record, find);
  return [...new Set([...(record.peers ?? []), ...(slot?.concurrent ?? []).map(item => item.sessionId)])];
}

/** Treat possible concurrent changes as shared if either record or owner reports concurrency, including overflow. Return the first peer ID or an empty string if unavailable. */
function sharedPeer(record: CheckpointRecord, find: FindSession): string | undefined {
  const ids = peerIds(record, find);
  if (ids.length) return ids[0];
  return record.peersOverflow || ownerSlot(record, find)?.concurrentOverflow || record.interleaved ? '' : undefined;
}

/** If another session created this record while running alongside the session being assessed, its changes may include ours. Treat it as shared regardless of ownership. */
function sharedWithMe(record: CheckpointRecord, mine: readonly string[], find: FindSession): boolean {
  return !mine.includes(record.sessionId) && peerIds(record, find).some(peer => mine.includes(peer));
}

/** Single-line protection reason. Include the session title for other-session and shared. */
function reasonNote(reason: RestoreProtectReason, title: string | undefined): string {
  if (reason === 'other-session') return `다른 대화(${title})의 요청이 바꿨어`;
  if (reason === 'shared' && title) return `같은 폴더에서 다른 대화(${title})가 함께 돌아 어느 쪽 변경인지 가려내지 못했어`;
  return REASON_NOTES[reason];
}

/** Wire message for one protection reason. Use Named keys only for actual session titles and complete sentence keys for missing titles or unknown sessions. */
function reasonWire(reason: RestoreProtectReason, title: string | undefined, untitled: boolean): WireText {
  const named = title !== undefined && !untitled;
  if (reason === 'other-session') return named ? wire('wireWork.restore.protect.otherSessionNamed', { title }) : wire('wireWork.restore.protect.otherSession');
  if (reason === 'shared') return named ? wire('wireWork.restore.protect.sharedNamed', { title }) : wire('wireWork.restore.protect.shared');
  if (reason === 'branch-excluded') return wire('wireWork.restore.protect.branchExcluded');
  return wire(`wireWork.restore.protect.${reason}`);
}

/** Protected item's note and wire message. Combine multiple reasons in REASON_ORDER. */
function protectNote(reasons: Map<RestoreProtectReason, string | undefined>, untitled: Set<RestoreProtectReason>): { note: string; noteI18n: WireText } {
  const list = REASON_ORDER.filter(reason => reasons.has(reason));
  const note = list.map(reason => reasonNote(reason, reasons.get(reason))).join(' · ');
  if (list.length === 1) return { note, noteI18n: reasonWire(list[0], reasons.get(list[0]), untitled.has(list[0])) };
  const parts = list.map(reason => wireReason(new WireError(reasonWire(reason, reasons.get(reason), untitled.has(reason)), reasonNote(reason, reasons.get(reason)))));
  const args = { reason: parts.map(part => part.reason).join(' · '), reasonEn: parts.map(part => part.reasonEn).join(' · ') };
  return { note, noteI18n: wire('wireWork.command.errorCombined', args) };
}

/** Return the matching exclusion reason or undefined. Reasons are always nonempty, so callers can test truthiness. */
export function excludedAt(record: CheckpointRecord, path: string): CheckpointExcludeReason | undefined {
  return record.excluded.find(item => item.path === path || (item.path.endsWith('/') && path.startsWith(item.path)))?.reason;
}

/**
 * Choose the checkpoint for counting branch changes in apply and the branch file view. The comparison baseline predates setup commands,
 * so it can attribute setup edits such as lockfile changes to the engine. Use the checkpoint before the first non-copied turn, taken after setup and write lock acquisition just before sending (service.ts run → checkpointTurn).
 * If unavailable, fall back to the baseline and set prepMixed. Still use compare.baseline to compare the starting state with the original pre-turn snapshot.
 */
export function compareDiffBase(branch: Session, readCheckpoint: (id: string) => CheckpointRecord | undefined): { record?: CheckpointRecord; prepMixed: boolean } {
  const baseline = branch.branch?.compare?.baseline ? readCheckpoint(branch.branch.compare.baseline) : undefined;
  const first = branch.turns.find(item => !copiedTurn(item));
  const before = first?.checkpoint?.before ? readCheckpoint(first.checkpoint.before) : undefined;
  if (before && !before.unconfirmed && baseline && before.key === baseline.key) return { record: before, prepMixed: false };
  return { ...(baseline ? { record: baseline } : {}), prepMixed: true };
}

/** Which of these relative paths exist on disk, links included. */
async function presentPaths(vault: CheckpointVault, root: string, paths: string[]): Promise<Set<string>> {
  const found = await vault.steps('match', root, paths.map(path => ({ path })));
  return new Set(paths.filter((_, index) => found[index].code !== 30));
}

/**
 * Safely write one snapshot file at parts under root via a sibling temporary file and rename. Preserve symlinks and executable bits. Never write through a link or file parent.
 * Skip unsupported link creation on Windows or names differing only by case. Return undefined on success or a reason (text) and key (i18n) when skipped.
 * Shared by restore writes and alternate model comparison setup (worktrees.ts).
 */
export async function placeSnapshotFile(root: string, parts: string[], wanted: SnapshotFile, cloneRoot?: string): Promise<{ text: string; i18n: WireText } | undefined> {
  const path = parts.join('/');
  const result = await snapshotWriteNative({ root, path, to: wanted, cloneRoot, guarded: false, backed: false });
  return snapshotReason(result, path);
}

/**
 * Windows needs a folder link for a folder and a file link for a file, and a link written before its target is there can get the wrong one.
 * Call once everything is written: remakes the links among paths that have the wrong kind for what they end at, also through other links.
 */
export async function remakeLinkKinds(root: string, paths: string[]): Promise<void> {
  if (process.platform !== 'win32') return;
  for (const path of paths) {
    const full = join(root, ...path.split('/'));
    try {
      let found = await lstat(full);
      if (!found.isSymbolicLink()) continue;
      // Links that open are left alone. Windows answers EPERM for a file link that ends at a folder, ENOENT for a folder link that ends at a file.
      const failed = await stat(full).then(() => undefined, (error: NodeJS.ErrnoException) => error.code);
      if (failed !== 'EPERM' && failed !== 'ENOENT') continue;
      if (failed === 'ENOENT') {
        // Follow the chain by hand. A target that is not there throws and leaves the link. EPERM needs no walk:
        // Windows counts '..' from where a linked folder really is, which the walk does not.
        for (let at = full, hops = 0; found.isSymbolicLink() && hops < 16; hops++) {
          at = resolve(dirname(at), await readlink(at));
          found = await lstat(at);
        }
        if (!found.isFile()) continue;
      }
      const [type, other] = failed === 'EPERM' ? ['dir', 'file'] as const : ['file', 'dir'] as const;
      const target = await readlink(full);
      await unlink(full);
      await symlink(target, full, type).catch(() => symlink(target, full, other));
    } catch { /* the link stays as written */ }
  }
}

/** Translate shared write results into existing restore and delegation messages. */
export function snapshotReason({ code, detail }: { code: number; detail: string }, path: string) {
  switch (code) {
    case 0: return undefined;
    case 34: case 35: case 36: {
      const i18n = wire(code === 36 ? 'wireWork.deleg.change.folderBlocksWrite' : 'wireWork.deleg.change.pathBlocked');
      return { text: wireKo(i18n), i18n };
    }
    case 37: return { text: '이 컴퓨터에서 링크를 만들 수 없어 건너뛰었어.', i18n: wire('wireWork.deleg.change.linkUnsupported') };
    case 38: return caseClash(detail);
    default: return writeFailed(writeIoError(code, 'write', path));
  }
}

function caseClash(name: string): { text: string; i18n: WireText } {
  return { text: `대소문자만 다른 이름(${name})이 있어 쓰지 않았어.`, i18n: wire('wireWork.deleg.change.caseClash', { name }) };
}

function writeFailed(error: unknown): { text: string; i18n: WireText } {
  const reason = error instanceof Error ? error.message : String(error);
  return { text: `쓰지 못했어. ${reason}`, i18n: wire('wireWork.deleg.change.writeFailed', { reason }) };
}

const writeRefused = (path: string, action: 'write' | 'trash', error: unknown): RestoreFileResult =>
  ({ path, action, outcome: 'skipped', reason: `쓰지 못했습니다. ${error instanceof Error ? error.message : String(error)}` });

function writeOutcome(path: string, action: 'write' | 'trash', result: StepResult): RestoreFileResult {
  const skipped = (reason: string): RestoreFileResult => ({ path, action, outcome: 'skipped', reason });
  if (result.fail) return writeRefused(path, action, snapshotReadError(result.fail));
  switch (result.code) {
    case 34: return skipped('쓸 수 없는 경로입니다.');
    case 31: return skipped('그사이 바뀌어 쓰지 않았습니다.');
    case 40: return { path, action, outcome: 'pending' };
    case 41: return skipped('쓸 내용의 스냅숏을 찾지 못했습니다.');
    case 42: return skipped('목표 스냅숏에서 파일을 읽지 못했습니다.');
  }
  const reason = snapshotReason(result, path);
  return reason ? skipped(reason.text) : { path, action, outcome: 'written' };
}

export async function placeSnapshotFiles(
  root: string,
  checkpointId: string,
  items: Array<{ path: string; parts?: string[]; entry: BlobRequest }>,
  vault: Pick<CheckpointVault, 'readBlobs' | 'writeBlobs' | 'readRecord' | 'repoDir'>,
  onPlaced: (path: string, reason: { text: string; i18n?: WireText } | undefined) => void,
  cloneRoot?: string,
  signal?: AbortSignal,
  deadlineAt?: number,
): Promise<void> {
  signal?.throwIfAborted();
  if (!items.length) return;
  const record = vault.readRecord(checkpointId);
  if (!record) throw new WireError(wire('wireWork.snapshot.recordMissing'), '스냅숏 기록을 찾지 못했습니다.');
  const remaining = deadlineAt === undefined ? Infinity : deadlineAt - Date.now();
  const timeout = () => {
    const i18n = wire('wireWork.checkpoint.timeout', { seconds: deadlineAt === undefined ? 60 : 30 });
    return Object.assign(new WireError(i18n, wireKo(i18n)), { limit: true });
  };
  if (remaining <= 0) throw timeout();
  const timer = remaining <= 2_147_483_647 ? AbortSignal.timeout(Math.ceil(remaining)) : undefined;
  const stop = timer && signal ? AbortSignal.any([timer, signal]) : timer ?? signal;
  const result = await snapshotBatchNative(vault.repoDir(record.key), root, items.map(item => item.entry), cloneRoot, deadlineAt !== undefined, stop);
  signal?.throwIfAborted();
  let clash = 0;
  for (const [index, code] of result.codes.entries()) {
    signal?.throwIfAborted();
    const { path } = items[index];
    const detail = code === 38 ? result.clashes[clash++] : '';
    onPlaced(path, code === 34 ? { text: '쓸 수 없는 경로입니다.', i18n: wire('wireWork.deleg.item.unsafePath') }
      : snapshotReason({ code, detail }, path));
  }
  if (result.code === 4 || (result.code && timer?.aborted)) throw timeout();
  if (result.code === 39) {
    const { path, size } = items[result.index].entry;
    const detail = `${path}: size ${size}`;
    throw new WireError(wire('wireWork.snapshot.fileReadFailed', { detail }), `스냅숏 파일을 읽지 못했습니다. ${detail}`);
  }
  if (result.code) {
    const i18n = wire('wireWork.snapshot.fileReadFailed', { detail: `code ${result.code}` });
    throw new WireError(i18n, wireKo(i18n));
  }
}

export class RestoreService {
  /** Operations waiting for trash results while holding the lock. */
  private readonly waiting = new Map<string, { release: () => void; timer: NodeJS.Timeout; target: Target; lastCheck: Map<string, 'changed'> }>();

  constructor(private readonly deps: RestoreDeps) {}

  private readonly find: FindSession = id => this.deps.session(id);

  // ---- Target selection ----

  private async resolve(sessionId: string, turnId: string | undefined, opId: string | undefined, applyTurnId?: string): Promise<Resolved | Refused> {
    const { store, vault } = this.deps;
    const session = this.deps.session(sessionId);
    if (!session) return refuse('대화를 찾지 못했어.', wire('wireWork.restore.sessionMissing'));
    if (applyTurnId !== undefined) return this.resolveApply(session, applyTurnId);
    // Undo apply using the original folder key. The operation records the initiating branch session but the folder belongs to the original session.
    const keyOwner = opId !== undefined ? this.deps.session(store.readRestoreOp(opId)?.apply?.originSessionId ?? sessionId) ?? session : session;
    let key: string;
    try { key = await this.deps.currentKey(keyOwner); } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return refuse(`작업 폴더의 실제 경로를 확인하지 못했어. ${detail}`, wire('wireWork.restore.keyFailed', { detail }));
    }
    if (opId !== undefined) {
      const op = store.readRestoreOp(opId);
      if (!op || op.sessionId !== sessionId) return refuse('되돌리기 작업 기록을 찾지 못했어.', wire('wireWork.restore.opMissing'));
      if (op.stage === 'planned' || op.stage === 'writing') return refuse('이 되돌리기 작업이 아직 끝나지 않았어.', wire('wireWork.restore.opUnfinished'));
      if (!op.before) return refuse('이 작업은 앞 스냅숏을 남기지 못해 취소할 수 없어.', wire('wireWork.restore.opNoBefore'));
      const before = store.readCheckpoint(op.before);
      if (!before || !await vault.hasCommit(before)) return refuse('보존 한도가 지나 이 작업의 앞 체크포인트가 지워졌어.', wire('wireWork.restore.opBeforePruned'));
      if (op.dir !== keyOwner.projectPath) return refuse('대화가 다른 폴더로 옮겨져 이 작업은 취소할 수 없어.', wire('wireWork.restore.opMovedFolder'));
      // Git scope changes (ignore rules or forced tracking) can change keys without moving folders. Restore the recorded scope if contained in the current scope.
      if (op.key !== key && !within(key, op.key)) return refuse('이 폴더의 Git 범위(상위 저장소의 무시 규칙이나 추적 상태)가 바뀌어 이 작업은 취소할 수 없어.', wire('wireWork.restore.opGitScope'));
      const origin = op.targetTurnId ? keyOwner.turns.find(item => item.id === op.targetTurnId) : undefined;
      return { ok: true, value: { kind: 'undo', session, target: before, key: op.key, dir: op.dir, title: firstLine(origin), op } };
    }
    // For a canceled turn removed from history, use session.lastCanceled if the ID matches and checkpoints exist. Keep subsequent checks unchanged.
    const canceled = session.lastCanceled;
    const turn: Turn | undefined = session.turns.find(item => item.id === turnId)
      ?? (canceled && canceled.id === turnId && canceled.checkpoint
        ? { id: canceled.id, prompt: canceled.title, status: 'interrupted', reply: '', progress: '', usage: null, createdAt: canceled.at, checkpoint: canceled.checkpoint } : undefined);
    if (!turn) return refuse('요청을 찾지 못했어.', wire('wireWork.restore.turnMissing'));
    const slot = turn.checkpoint;
    if (!slot?.before) {
      if (Array.isArray(slot?.kept?.entries) && slot.kept.entries.length) {
        const title = firstLine(turn);
        return { ok: true, value: { kind: 'rewind', session, key, dir: session.projectPath, turnId: turn.id, title,
          kept: new KeptRestore(vault.kept, session, turn, title, safeParts) } };
      }
      if (!slot?.beforeMissing) return refuse('이 요청 앞의 체크포인트가 없어.', wire('wireWork.restore.noBefore'));
      // Build reasons in both languages from the saved keys for the complete sentence key. Without a key use the original for both. Keep the storage limit of 1000 characters.
      const meta = slot.beforeMissingI18n;
      const why = meta ? wireReason(new WireError(meta, slot.beforeMissing)) : { reason: slot.beforeMissing, reasonEn: slot.beforeMissing };
      const args = { detail: why.reason.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, ''), detailEn: why.reasonEn.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '') };
      return refuse(`이 요청 앞의 체크포인트를 남기지 못했어. ${slot.beforeMissing}`, wire('wireWork.restore.beforeMissingDetail', args));
    }
    const before = store.readCheckpoint(slot.before);
    if (!before || !await vault.hasCommit(before)) return refuse('보존 한도가 지나 이 요청 앞의 체크포인트가 지워졌어.', wire('wireWork.restore.beforePruned'));
    if (before.unconfirmed) return refuse('결과를 알 수 없는 요청 앞이라 되돌릴 기준으로 삼지 않아.', wire('wireWork.restore.unconfirmed'));
    if (slot.dir !== session.projectPath || (slot.worktreeId ?? '') !== (session.worktreeId ?? '')) {
      return refuse('대화가 다른 폴더로 옮겨져 이 요청 앞의 체크포인트를 쓸 수 없어.', wire('wireWork.restore.turnMovedFolder'));
    }
    // Git scope changes (ignore rules or forced tracking) can change keys without moving folders. Restore the recorded scope if contained in the current scope.
    if (slot.key !== key && !within(key, slot.key)) {
      return refuse('이 폴더의 Git 범위(상위 저장소의 무시 규칙이나 추적 상태)가 바뀌어 이 요청 앞의 체크포인트를 쓸 수 없어.', wire('wireWork.restore.turnGitScope'));
    }
    return { ok: true, value: { kind: 'rewind', session, target: before, key: slot.key, dir: slot.dir, title: firstLine(turn), turnId: turn.id } };
  }

  /**
   * Check whether an alternate model's branch reply can be applied to the original folder. Require the branch baseline, both original turn checkpoints (same checks as restore)
   * and the post-reply checkpoint, all within retention limits.
   */
  private async resolveApply(branch: Session, branchTurnId: string): Promise<Resolved | Refused> {
    const { store, vault } = this.deps;
    const link = branch.branch;
    const compare = link?.compare;
    if (!link || link.kind !== 'compare') return refuse('다른 모델로 받은 분기 대화의 답만 원래 폴더에 적용할 수 있어.', wire('wireWork.restore.applyNotCompare'));
    if (compare?.where !== 'worktree' || !compare.baseline) return refuse('이 분기 대화는 실행 비교 기준이 없어 적용할 수 없어. 비교 기준을 남기지 못한 분기 대화야.', wire('wireWork.restore.applyNoBaseline'));
    const origin = this.deps.session(link.fromSessionId);
    if (!origin) return refuse('원래 대화를 찾지 못해 적용할 수 없어.', wire('wireWork.restore.applyOriginMissing'));
    const originTurn = origin.turns.find(item => item.id === link.atTurnId);
    if (!originTurn) return refuse('원래 요청을 찾지 못해 적용할 수 없어.', wire('wireWork.restore.applyOriginTurnMissing'));
    const resolved = await this.resolve(origin.id, originTurn.id, undefined);
    // Forward any inner refusal key directly without nesting keys or changing the message.
    if (!resolved.ok) return refuse(`원래 요청 앞 상태를 쓸 수 없어. ${resolved.reason}`, resolved.reasonI18n ?? wire('wireWork.restore.applyOriginUnusable', { detail: resolved.reason }));
    if (resolved.value.kept) return refuse('이 요청 앞의 체크포인트가 없어.', wire('wireWork.restore.noBefore'));
    const branchTurn = branch.turns.find(item => item.id === branchTurnId);
    if (!branchTurn || copiedTurn(branchTurn)) return refuse('적용할 답을 이 분기 대화에서 찾지 못했어.', wire('wireWork.restore.applyAnswerMissing'));
    if (branchTurn.status !== 'completed') return refuse('끝나지 않았거나 결과를 알 수 없는 답은 적용하지 않아.', wire('wireWork.restore.applyNotCompleted'));
    const afterId = branchTurn.checkpoint?.after;
    const after = afterId ? store.readCheckpoint(afterId) : undefined;
    if (!after) {
      const missing = branchTurn.checkpoint?.afterMissing;
      if (!missing) return refuse('이 답 뒤의 체크포인트가 없어 적용할 수 없어.', wire('wireWork.restore.applyNoAfter'));
      const meta = branchTurn.checkpoint?.afterMissingI18n;
      const why = meta ? wireReason(new WireError(meta, missing)) : { reason: missing, reasonEn: missing };
      const args = { detail: why.reason.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, ''), detailEn: why.reasonEn.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '') };
      return refuse(`이 답 뒤의 체크포인트를 남기지 못했어. ${missing}`, wire('wireWork.restore.applyAfterMissingDetail', args));
    }
    const baseline = store.readCheckpoint(compare.baseline);
    if (!baseline) return refuse('비교 기준 체크포인트가 지워져 적용할 수 없어.', wire('wireWork.restore.applyBaselineGone'));
    if (baseline.key !== after.key) return refuse('이 답은 비교 기준과 다른 폴더에서 돌아 적용할 수 없어.', wire('wireWork.restore.applyOtherFolder'));
    if (!await vault.hasCommit(baseline) || !await vault.hasCommit(after)) return refuse('보존 한도가 지나 비교 기준이나 이 답의 체크포인트가 지워져 적용할 수 없어.', wire('wireWork.restore.applyPruned'));
    // Count branch changes from the first real pre-turn checkpoint after setup. Falling back to the baseline may include setup changes.
    const picked = compareDiffBase(branch, id => store.readCheckpoint(id));
    let diffBase = picked.record ?? baseline;
    let prepMixed = picked.prepMixed;
    if (diffBase.id !== baseline.id && (diffBase.key !== after.key || !await vault.hasCommit(diffBase))) { diffBase = baseline; prepMixed = true; }
    const originAfterId = originTurn.checkpoint?.after;
    const originAfter = originAfterId ? store.readCheckpoint(originAfterId) : undefined;
    if (!originAfter) {
      const missing = originTurn.checkpoint?.afterMissing;
      if (!missing) return refuse('원래 요청 뒤의 체크포인트가 없어 원래 요청이 바꾼 경로를 알 수 없어.', wire('wireWork.restore.applyNoOriginAfter'));
      const meta = originTurn.checkpoint?.afterMissingI18n;
      const why = meta ? wireReason(new WireError(meta, missing)) : { reason: missing, reasonEn: missing };
      const args = { detail: why.reason.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, ''), detailEn: why.reasonEn.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '') };
      return refuse(`원래 요청 뒤의 체크포인트를 남기지 못해 원래 요청이 바꾼 경로를 알 수 없어. ${missing}`, wire('wireWork.restore.applyOriginAfterMissingDetail', args));
    }
    const unsure = '원래 요청이 바꾼 경로를 확인하지 못해(변경 기록이 끊겼거나 넘쳤어) 적용할 수 없어.';
    const unsureWire = wire('wireWork.restore.applyUnsure');
    if (originAfter.changesOverflow || originAfter.broken) return refuse(unsure, unsureWire);
    let originChanges = originAfter.changes;
    if (sharedPeer(originAfter, this.find) !== undefined) {
      // For intervening or concurrent work compare the original turn's before and after states directly instead of using the chain predecessor.
      const beforeId = originTurn.checkpoint?.before;
      const originBefore = beforeId ? store.readCheckpoint(beforeId) : undefined;
      if (!originBefore || originBefore.key !== originAfter.key || originBefore.turnId !== originTurn.id || originBefore.sessionId !== origin.id || !await vault.hasCommit(originBefore) || !await vault.hasCommit(originAfter)) return refuse(unsure, unsureWire);
      try {
        const direct = await vault.diffDirect(originBefore, originAfter);
        if (direct.overflow) return refuse(unsure, unsureWire);
        originChanges = direct.changes;
      } catch { return refuse(unsure, unsureWire); }
    } else if (originAfter.prev !== originTurn.checkpoint?.before) return refuse(unsure, unsureWire);
    const base = resolved.value;
    return { ok: true, value: { ...base, kind: 'apply', session: branch, origin, turnId: branchTurn.id,
      title: firstLine(originTurn), apply: { originTurn, branchTurn, originAfter, originChanges, baseline, diffBase, prepMixed, branchAfter: after, ...(compare.worktreeId ? { worktreeId: compare.worktreeId } : {}) } } };
  }

  /**
   * Find the alternate model comparison starting state. Require a pre-turn checkpoint passing restore checks (execution turn, confirmed, retained, same folder) and the Git HEAD commit
   * and repository-relative path recorded then. Return a reason comparison is unavailable for legacy records, non-Git folders or missing commits.
   */
  async compareStart(sessionId: string, turnId: string): Promise<{ ok: true; before: CheckpointRecord; oid: string; rel: string } | Refused> {
    const resolved = await this.resolve(sessionId, turnId, undefined);
    if (!resolved.ok) return resolved;
    if (resolved.value.kept) return refuse('이 요청 앞의 체크포인트가 없어.', wire('wireWork.restore.noBefore'));
    const turn = resolved.value.session.turns.find(item => item.id === turnId);
    const git = turn?.checkpoint?.git;
    if (!git) return refuse('이 요청 앞의 Git HEAD 기록이 없어(옛 기록이거나 Git 저장소가 아니었어).', wire('wireWork.restore.compareNoGitHead'));
    if (!git.head) return refuse('이 요청 앞에는 Git 저장소에 커밋이 없었어.', wire('wireWork.restore.compareNoCommit'));
    return { ok: true, before: resolved.value.target, oid: git.head, rel: git.rel };
  }

  // ---- Planning ----

  /** Preview a restore under a brief scope lock. Snapshot current state (outside-turn changes) to assess each path. Keep this snapshot out of app history, the chain and gap markers. */
  async plan(sessionId: string, turnId: string | undefined, opId: string | undefined, applyTurnId?: string): Promise<RestorePlan> {
    const kind: RestoreKind = opId !== undefined ? 'undo' : applyTurnId !== undefined ? 'apply' : 'rewind';
    const empty = (reason: string, title = '', reasonI18n?: WireText): RestorePlan => ({ ok: false, reason, ...(reasonI18n ? { reasonI18n } : {}), sessionId, kind, ...(turnId ?? applyTurnId ? { turnId: (turnId ?? applyTurnId)! } : {}), ...(opId ? { opId } : {}), title, hash: '', items: [], otherSessions: [] });
    const resolved = await this.resolve(sessionId, turnId, opId, applyTurnId);
    if (!resolved.ok) return empty(resolved.reason, '', resolved.reasonI18n);
    const target = resolved.value;
    const claimed = this.deps.claim(target.key);
    if ('blocked' in claimed) return empty(claimed.blocked, target.title, claimed.blockedI18n);
    try {
      if (target.kept) return await target.kept.plan();
      const judged = await this.deps.vault.probeSnapshot({ key: target.key, dir: target.dir, ...(target.session.worktreeId ? { worktreeId: target.session.worktreeId } : {}),
        sessionId: target.session.id, turnId: target.turnId ?? target.op!.id, stage: 'op', opId: `${JUDGE}${randomUUID()}`, opPhase: 'before', owner: 'outside' },
      record => this.judgeAny(target, record));
      if (!judged.ok) {
        const why = judged.reasonI18n ? wireReason(new WireError(judged.reasonI18n, judged.reason)) : { reason: judged.reason, reasonEn: judged.reason };
        return empty(`지금 상태를 기록하지 못해 계획을 세우지 못했어. ${judged.reason}`, target.title,
          wire('wireWork.restore.planSnapshotFailed', { detail: why.reason, ...{ detailEn: why.reasonEn } }));
      }
      return judged.value;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return empty(`계획을 세우지 못했어. ${detail}`, target.title, wireOf(error) ?? wire('wireWork.restore.planFailed', { detail }));
    } finally { claimed.release(); }
  }

  private async snapshotOutside(target: Target, opId: string, turnId: string, phase: 'before' | 'after', stamps?: FileStamps) {
    return this.deps.vault.snapshot({ key: target.key, dir: target.dir, ...(target.session.worktreeId ? { worktreeId: target.session.worktreeId } : {}),
      sessionId: target.session.id, turnId, stage: 'op', opId, opPhase: phase, owner: 'outside', stamps });
  }

  /**
   * Read each path's object ID, type and disk presence from the assessment snapshot. Include these in the plan hash so further edits after overwrite selection
   * invalidate the plan at execution. The pre-operation snapshot uses the same calculation, so writeOne rechecks against a snapshot matching the planned state immediately before writing.
   */
  private async nowStates(judge: CheckpointRecord, items: RestorePlanItem[]): Promise<Map<string, string>> {
    const tree = await this.deps.vault.listTree(judge.id);
    const states = new Map<string, string>();
    const present = await presentPaths(this.deps.vault, judge.key, items.map(item => item.path).filter(path => safeParts(path)));
    for (const item of items) {
      const entry = tree.get(item.path);
      states.set(item.path, `${entry?.oid ?? '-'}:${entry?.kind ?? '-'}:${present.has(item.path) ? 1 : 0}`);
    }
    return states;
  }

  private judgeAny(target: SnapshotTarget, judge: CheckpointRecord): Promise<RestorePlan> {
    return target.kind === 'apply' ? this.judgeApply(target, judge) : this.judge(target, judge);
  }

  /** Assess paths using judge as the current state snapshot. */
  private async judge(target: SnapshotTarget, judge: CheckpointRecord, omitted?: string[], current?: FileStamps): Promise<RestorePlan> {
    const { store, vault } = this.deps;
    const { session, op } = target;
    const chain = store.checkpointsSince(target.target.id).filter(item => item.id !== judge.id);
    const body = chain;
    // The first record must follow the target and each later record must follow its predecessor. Treat all paths as unverified on a broken chain or change list overflow.
    let unknownAll = judge.broken === true || (judge.prev === undefined && body.length > 0);
    let previous = target.target.id;
    for (const item of body) {
      // A gap leaves all paths unverified even with an empty change list or identical contents across the gap.
      // This includes gaps on pre-operation or legacy assessment records (owner outside, op). Even if execution consumes the marker, the chain record preserves protection. Planning only peeks.
      if (item.prev !== previous || item.changesOverflow || item.broken) unknownAll = true;
      previous = item.id;
    }
    if (judge.changesOverflow || (body.length ? judge.prev !== body[body.length - 1].id : judge.prev !== target.target.id)) unknownAll = true;

    const rewindTurns = new Set<string>();
    if (target.kind === 'rewind') {
      const at = session.turns.findIndex(item => item.id === target.turnId);
      // For a removed canceled turn (session.lastCanceled), consider only its checkpoint records.
      if (at < 0 && target.turnId !== undefined && session.lastCanceled?.id === target.turnId) rewindTurns.add(target.turnId);
      else for (const item of session.turns.slice(Math.max(0, at))) rewindTurns.add(item.id);
    }
    const changers = new Map<string, CheckpointRecord[]>();
    for (const item of body) for (const change of item.changes) changers.set(change.path, [...changers.get(change.path) ?? [], item]);
    const judgeChanged = new Set(judge.changes.map(item => item.path));
    const change0 = (record: CheckpointRecord, path: string) => record.changes.find(change => change.path === path)?.status[0];

    let candidates = await vault.diffSnapshots(target.target, judge, omitted, current);
    let written: Set<string> | undefined;
    if (op) {
      written = new Set(op.results.filter(item => item.outcome !== 'skipped').map(item => item.path));
      candidates = candidates.filter(item => written!.has(item.path));
    }
    // Assess deletions with unknown trash outcomes separately below using current file state because the diff cannot establish whether a move occurred.
    const unknownTrash = op ? op.results.filter(item => item.outcome === 'unknown' && item.action === 'trash').map(item => item.path) : [];
    // Include missing deletion targets as ordinary deleted-file candidates so they undergo identical checks for change ownership, outside-turn edits and overlapping scopes.
    // Leave an existing file alone only if it matches its pre-deletion contents (never moved). The rest are protected below.
    const unknownPresent: string[] = [];
    if (unknownTrash.length) {
      const skip = new Set(unknownTrash);
      candidates = candidates.filter(item => !skip.has(item.path));
      const paths = unknownTrash.filter(path => safeParts(path));
      const found = await vault.steps('match', target.key, paths.map(path => ({ path, before: target.target.id })));
      for (const [index, path] of paths.entries()) {
        const { code, kind, before } = found[index];
        if (kind) { if (before && code !== 30) unknownPresent.push(path); }
        else if (before) candidates.push({ path, status: 'D' });
      }
    }
    const noAfter = Boolean(op && !op.after);
    // Sessions using fallback titles. Avoid mixing Korean default titles into translated text.
    const untitledIds = new Set<string>();
    const titleOf = (sessionId: string) => {
      const title = this.deps.session(sessionId)?.title.trim();
      if (!title) untitledIds.add(sessionId);
      return title || '제목 없는 대화';
    };
    // Identify temporary sessions by ID so regular sessions with identical titles stay visible. The mobile app substitutes a temporary session label for the name.
    const isTemp = (sessionId: string | undefined) => sessionId !== undefined && this.deps.session(sessionId)?.temporary === true;
    const others = new Map<string, string>();
    for (const item of body) if (item.owner !== 'outside' && item.sessionId !== session.id) others.set(item.sessionId, titleOf(item.sessionId));

    // Records in other hidden repositories with overlapping keys (ancestors or descendants of non-Git folders).
    const overlapPaths = new Set<string>();
    let overlapAll = false;
    for (const item of store.checkpointsOfOtherKeysSince(target.key, target.target.at)) {
      if (!within(target.key, item.key) && !within(item.key, target.key)) continue;
      if (item.changesOverflow || item.broken) overlapAll = true;
      for (const change of item.changes) overlapPaths.add(join(item.key, ...change.path.split('/')));
    }

    const present = await presentPaths(vault, target.key, candidates.filter(item => item.status[0] === 'D').map(item => item.path));
    // Without a post-operation snapshot, compare the disk with the contents the interrupted operation meant to leave.
    const intended = new Set<string>();
    if (noAfter && op!.target) {
      const found = await vault.steps('match', target.key, candidates.map(({ path }) => ({ path, before: op!.target })));
      for (const [index, { path }] of candidates.entries()) if (found[index].code === 30) intended.add(path);
    }

    const items: RestorePlanItem[] = [];
    for (const candidate of candidates) {
      const path = candidate.path;
      const abs = join(target.key, ...path.split('/'));
      const status = candidate.status[0];
      // Never delete or write excluded paths. A target missing from the current snapshot but present on disk is now excluded.
      let action: 'write' | 'trash';
      if (status === 'D') {
        if (present.has(path)) continue;
        action = 'write';
      } else if (status === 'A') {
        if (excludedAt(target.target, path)) continue;
        action = 'trash';
      } else action = 'write';
      const reasons = new Map<RestoreProtectReason, string | undefined>();
      const tempReasons = new Set<RestoreProtectReason>();
      const untitledReasons = new Set<RestoreProtectReason>();
      const add = (reason: RestoreProtectReason, sessionTitle?: string) => { if (!reasons.has(reason)) reasons.set(reason, sessionTitle); };
      // Add reasons naming other sessions by session ID to preserve temporary status too.
      const addFrom = (reason: RestoreProtectReason, sessionId: string | undefined) => {
        if (reasons.has(reason)) return;
        reasons.set(reason, sessionId === undefined ? undefined : titleOf(sessionId));
        if (sessionId !== undefined && untitledIds.has(sessionId)) untitledReasons.add(reason);
        if (isTemp(sessionId)) tempReasons.add(reason);
      };
      if (status === 'A' && target.target.excludedTruncated) add('unknown');
      if (unknownAll) add('broken');
      if (overlapAll || overlapPaths.has(abs)) add('overlap');
      const explained = changers.get(path) ?? [];
      if (!explained.length && !noAfter) add('unknown');
      for (const item of explained) {
        // If the creating session ran alongside this one, classify only as shared regardless of ownership (outside-turn or another session's turn).
        if (sharedWithMe(item, [session.id], this.find)) { addFrom('shared', item.sessionId); continue; }
        // For late deletion confirmation, attribute only that deleted path in the corresponding outside-turn snapshot to this operation. Other paths remain outside-turn changes.
        if (item.owner === 'outside') { if (op?.late && item.id === op.late.snapshot && op.late.paths.includes(path) && change0(item, path) === 'D') continue; add('outside'); continue; }
        if (item.owner === 'op') {
          const made = item.opId ? store.readRestoreOp(item.opId) : undefined;
          const mine = op ? item.opId === op.id : made?.sessionId === session.id;
          if (!mine) { if (made && made.sessionId !== session.id) addFrom('other-session', made.sessionId); else add('outside'); }
          continue;
        }
        if (item.sessionId !== session.id) { addFrom('other-session', item.sessionId); continue; }
        // Keep paths protected on concurrent history or intervening records even if this turn owns the changes and the engine reported them.
        const peer = sharedPeer(item, this.find);
        if (peer !== undefined) addFrom('shared', peer || undefined);
        if (op || !rewindTurns.has(item.turnId)) { add('outside'); continue; }
        if (item.mixed) add('mixed');
        if (item.unconfirmed) add('unconfirmed');
        if (item.broken) add('broken');
      }
      // Current contents must match the last record. If the operation being undone was interrupted without a post-operation snapshot, compare with its intended contents.
      if (noAfter) {
        if (!intended.has(path)) add('changed');
      } else if (judgeChanged.has(path)) add('changed');
      if (!reasons.size) { items.push({ path, group: action === 'trash' ? 'trash' : 'restore' }); continue; }
      const primary = REASON_ORDER.find(reason => reasons.has(reason))!;
      const sessionTitle = reasons.get(primary === 'shared' ? 'shared' : 'other-session');
      items.push({ path, group: 'protect', wouldDo: action, reason: primary, ...(sessionTitle ? { sessionTitle } : {}), ...(tempReasons.size ? { temporary: true as const } : {}),
        ...protectNote(reasons, untitledReasons) });
    }
    for (const path of unknownPresent) {
      items.push({ path, group: 'protect', wouldDo: 'write', reason: 'changed', note: REASON_NOTES.changed, noteI18n: wire('wireWork.restore.protect.changed') });
    }
    items.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const states = await this.nowStates(judge, items);
    // Use the last record excluding the target and assessment or pre-operation snapshots (op containing only outside-turn changes) as the reference ID for both planning and execution.
    const base = [...body].reverse().find(item => !(item.stage === 'op' && item.owner === 'outside'));
    const hash = createHash('sha256').update(JSON.stringify([target.kind, target.target.id, base?.id ?? null, items.map(item => [item.path, item.group, item.wouldDo ?? null, states.get(item.path) ?? null])])).digest('hex');
    return { ok: true, sessionId: session.id, kind: target.kind, ...(target.turnId ? { turnId: target.turnId } : {}), ...(op ? { opId: op.id } : {}),
      title: target.title, hash, items, otherSessions: [...others].map(([sessionId, title]) => ({ sessionId, title, ...(this.deps.session(sessionId)?.temporary ? { temporary: true as const } : {}) })) };
  }

  /**
   * Apply to the union of original turn changes (post-turn change list) and branch changes from baseline through this reply, fixed at its post-reply checkpoint.
   * Use post-reply contents for branch changes (absence for deletions) and pre-turn contents for original-only changes. Leave all other paths untouched.
   * Skip matches. Protect paths changed since the original turn except by that turn itself (confirmed and unmixed) or prior applies from the same branch.
   * Use later for subsequent turns and restores, standard restore reasons for outside-turn, other-session, mixed or missing history, and changed for current contents differing from the last record.
   */
  private async judgeApply(target: SnapshotTarget, judge: CheckpointRecord): Promise<RestorePlan> {
    const { store, vault } = this.deps;
    const branch = target.session;
    const origin = target.origin!;
    const apply = target.apply!;
    const chain = store.checkpointsSince(target.target.id).filter(item => item.id !== judge.id);
    let unknownAll = judge.broken === true || (judge.prev === undefined && chain.length > 0);
    let previous = target.target.id;
    for (const item of chain) {
      // As in judge, a gap protects all paths regardless of the change list.
      if (item.prev !== previous || item.changesOverflow || item.broken) unknownAll = true;
      previous = item.id;
    }
    if (judge.changesOverflow || (chain.length ? judge.prev !== chain[chain.length - 1].id : judge.prev !== target.target.id)) unknownAll = true;
    const changers = new Map<string, CheckpointRecord[]>();
    for (const item of chain) for (const change of item.changes) changers.set(change.path, [...changers.get(change.path) ?? [], item]);
    const judgeChanged = new Set(judge.changes.map(item => item.path));
    // Sessions using fallback titles. Avoid mixing Korean default titles into translated text.
    const untitledIds = new Set<string>();
    const titleOf = (sessionId: string) => {
      const title = this.deps.session(sessionId)?.title.trim();
      if (!title) untitledIds.add(sessionId);
      return title || '제목 없는 대화';
    };
    // Identify temporary sessions by ID so regular sessions with identical titles stay visible. The mobile app substitutes a temporary session label for the name.
    const isTemp = (sessionId: string | undefined) => sessionId !== undefined && this.deps.session(sessionId)?.temporary === true;
    const others = new Map<string, string>();
    for (const item of chain) if (item.owner !== 'outside' && item.sessionId !== origin.id && item.sessionId !== branch.id) others.set(item.sessionId, titleOf(item.sessionId));

    const overlapPaths = new Set<string>();
    let overlapAll = false;
    for (const item of store.checkpointsOfOtherKeysSince(target.key, target.target.at)) {
      if (!within(target.key, item.key) && !within(item.key, target.key)) continue;
      if (item.changesOverflow || item.broken) overlapAll = true;
      for (const change of item.changes) overlapPaths.add(join(item.key, ...change.path.split('/')));
    }

    const branchChanges = new Map((await vault.diffSnapshots(apply.diffBase, apply.branchAfter)).map(item => [item.path, item.status[0]] as const));
    const paths = [...new Set([...apply.originChanges.map(item => item.path), ...branchChanges.keys()])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (paths.length > APPLY_PATHS) throw new WireError(wire('wireWork.restore.applyPathLimit', { count: paths.length.toLocaleString('en-US'), limit: APPLY_PATHS.toLocaleString('en-US') }), `적용할 경로가 ${paths.length.toLocaleString('en-US')}개라 한도(${APPLY_PATHS.toLocaleString('en-US')}개)를 넘었어.`);

    const wants = new Map<string, string | null>();
    const originPaths = new Set(apply.originChanges.map(item => item.path));
    const items: RestorePlanItem[] = [];
    // Never delete or write paths excluded from the original pre-turn snapshot.
    const usable = paths.filter(path => !excludedAt(target.target, path) && safeParts(path));
    // Deleted in the branch: compare with absence. Changed there: with the branch file. Otherwise with the original before the turn.
    const found = await vault.steps('match', target.key, usable.map(path => ({ path,
      before: !branchChanges.has(path) ? target.target.id : branchChanges.get(path) === 'D' ? undefined : apply.branchAfter.id })));
    for (const [index, path] of usable.entries()) {
      const abs = join(target.key, ...path.split('/'));
      const fromBranch = branchChanges.has(path);
      const status = branchChanges.get(path);
      const now = found[index];
      // Check the manifest for actual branch deletions. Exclusions (size, failed checks, special files) or a truncated exclusion list make deletion uncertain. Never propose deleting the original in that case.
      if (fromBranch && status === 'D' && (excludedAt(apply.branchAfter, path) || apply.branchAfter.excludedTruncated)) {
        if (!now.kind) continue;
        items.push({ path, group: 'protect', reason: 'branch-excluded', note: REASON_NOTES['branch-excluded'], noteI18n: wire('wireWork.restore.protect.branchExcluded'), source: 'branch', branchStatus: 'D' });
        continue;
      }
      if (now.fail) throw snapshotReadError(now.fail);
      if (fromBranch && status !== 'D' && !now.before) continue;
      if (now.code === 30) continue;
      const action: 'write' | 'trash' = now.before ? 'write' : 'trash';
      wants.set(path, now.before ? fromBranch ? apply.branchAfter.id : target.target.id : null);
      const reasons = new Map<RestoreProtectReason, string | undefined>();
      const tempReasons = new Set<RestoreProtectReason>();
      const untitledReasons = new Set<RestoreProtectReason>();
      const add = (reason: RestoreProtectReason, sessionTitle?: string) => { if (!reasons.has(reason)) reasons.set(reason, sessionTitle); };
      // Add reasons naming other sessions by session ID to preserve temporary status too.
      const addFrom = (reason: RestoreProtectReason, sessionId: string | undefined) => {
        if (reasons.has(reason)) return;
        reasons.set(reason, sessionId === undefined ? undefined : titleOf(sessionId));
        if (sessionId !== undefined && untitledIds.has(sessionId)) untitledReasons.add(reason);
        if (isTemp(sessionId)) tempReasons.add(reason);
      };
      if (unknownAll) add('broken');
      if (overlapAll || overlapPaths.has(abs)) add('overlap');
      for (const item of changers.get(path) ?? []) {
        if (sharedWithMe(item, [origin.id, branch.id], this.find)) { addFrom('shared', item.sessionId); continue; }
        if (item.owner === 'outside') { add('outside'); continue; }
        if (item.owner === 'op') {
          const made = item.opId ? store.readRestoreOp(item.opId) : undefined;
          if (!made) { add('outside'); continue; }
          if (made.sessionId === branch.id) continue;
          if (made.sessionId === origin.id) add('later'); else addFrom('other-session', made.sessionId);
          continue;
        }
        if (item.sessionId !== origin.id) { addFrom('other-session', item.sessionId); continue; }
        if (item.turnId !== apply.originTurn.id) { add('later'); continue; }
        const peer = sharedPeer(item, this.find);
        if (peer !== undefined) addFrom('shared', peer || undefined);
        if (item.mixed) add('mixed');
        if (item.unconfirmed) add('unconfirmed');
        if (item.broken) add('broken');
      }
      // If the original post-turn, branch post-reply or baseline record indicates concurrency, protect the corresponding paths for the same reason.
      const originPeer = originPaths.has(path) ? sharedPeer(apply.originAfter, this.find) : undefined;
      const branchPeer = fromBranch ? (sharedPeer(apply.branchAfter, this.find) ?? sharedPeer(apply.diffBase, this.find)) : undefined;
      const sharedWith = originPeer ?? branchPeer;
      if (sharedWith !== undefined) {
        const list = originPeer !== undefined ? peerIds(apply.originAfter, this.find) : (sharedPeer(apply.branchAfter, this.find) !== undefined ? peerIds(apply.branchAfter, this.find) : peerIds(apply.diffBase, this.find));
        addFrom('shared', list?.length ? list[0] : undefined);
      }
      if (judgeChanged.has(path)) add('changed');
      const source: 'branch' | 'origin' = fromBranch ? 'branch' : 'origin';
      const extra = { source, ...(status ? { branchStatus: status } : {}) };
      if (!reasons.size) { items.push({ path, group: action === 'trash' ? 'trash' : 'restore', ...extra }); continue; }
      const primary = REASON_ORDER.find(reason => reasons.has(reason))!;
      const sessionTitle = reasons.get(primary === 'shared' ? 'shared' : 'other-session');
      items.push({ path, group: 'protect', wouldDo: action, reason: primary, ...(sessionTitle ? { sessionTitle } : {}), ...(tempReasons.size ? { temporary: true as const } : {}), ...extra,
        ...protectNote(reasons, untitledReasons) });
    }
    target.wants = wants;
    items.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const states = await this.nowStates(judge, items);
    const base = [...chain].reverse().find(item => !(item.stage === 'op' && item.owner === 'outside'));
    const hash = createHash('sha256').update(JSON.stringify([target.kind, target.target.id, apply.branchAfter.id, base?.id ?? null, apply.diffBase.id, items.map(item => [item.path, item.group, item.wouldDo ?? null, item.source ?? null, states.get(item.path) ?? null])])).digest('hex');
    return { ok: true, sessionId: branch.id, kind: 'apply', turnId: target.turnId!, title: target.title, hash, items, otherSessions: [...others].map(([sessionId, title]) => ({ sessionId, title, ...(this.deps.session(sessionId)?.temporary ? { temporary: true as const } : {}) })),
      ...(apply.worktreeId ? { worktreeId: apply.worktreeId } : {}), ...(apply.prepMixed ? { prepMixed: true as const } : {}) };
  }

  // ---- Execution ----

  /** Reuse the operation result for the same requestId. If trash moves are needed, return writing with pendingTrash and retain the lock. */
  async run(input: { kind: RestoreKind; sessionId: string; turnId?: string; opId?: string; requestId: string; planHash: string; overwrite: string[] }): Promise<RestoreRunResult> {
    // For kind apply, turnId identifies the branch reply turn.
    const applying = input.kind === 'apply';
    const { store } = this.deps;
    const existing = store.restoreOpByRequest(input.requestId);
    if (existing) {
      if (existing.sessionId !== input.sessionId || existing.kind !== input.kind) throw new WireError(wire('wireWork.restore.requestIdUsed'), '이 요청 번호는 다른 되돌리기 작업이 이미 썼어.');
      return this.view(existing);
    }
    if (this.deps.closing()) throw new Error('앱 종료 중입니다.');
    const resolved = await this.resolve(input.sessionId, applying ? undefined : input.turnId, input.opId, applying ? input.turnId : undefined);
    if (!resolved.ok) throw resolved.reasonI18n ? new WireError(resolved.reasonI18n, resolved.reason) : new Error(resolved.reason);
    const target = resolved.value;
    const claimed = this.deps.claim(target.key, applying);
    if ('blocked' in claimed) throw claimed.blockedI18n ? new WireError(claimed.blockedI18n, claimed.blocked) : new Error(claimed.blocked);
    let keep = false;
    let op: RestoreOp | undefined;
    try {
      const now = new Date().toISOString();
      const apply = target.apply;
      // Record Git HEAD immediately before restoring. Restore leaves HEAD unchanged. Branches starting from the restored state create worktrees from that commit.
      const git = await this.deps.gitHead?.(target.dir).catch(() => undefined);
      op = { id: randomUUID(), sessionId: target.session.id, kind: target.kind,
        ...(apply ? { targetTurnId: apply.originTurn.id, apply: { originSessionId: target.origin!.id, originTurnId: apply.originTurn.id, branchTurnId: apply.branchTurn.id,
          branchAfter: apply.branchAfter.id, baseline: apply.baseline.id, ...(apply.worktreeId ? { worktreeId: apply.worktreeId } : {}) } }
          : target.turnId ? { targetTurnId: target.turnId } : {}),
        ...(target.op ? { undoOf: target.op.id, ...(target.op.targetTurnId ? { targetTurnId: target.op.targetTurnId } : {}) } : {}),
        key: target.key, dir: target.dir, stage: 'planned', ...(target.target ? { target: target.target.id } : {}), results: [], requestId: input.requestId, createdAt: now, updatedAt: now,
        planHash: input.planHash, ...(input.overwrite.length ? { overwrite: input.overwrite.slice(0, 5000) } : {}), ...(git ? { git } : {}) };
      let before: CheckpointRecord | undefined;
      let plan: RestorePlan;
      const omitted: string[] | undefined = target.kind === 'rewind' && aiCallScope.active() ? [] : undefined;
      if (target.kept) {
        store.saveRestoreOp(op);
        plan = await target.kept.plan();
      } else {
        await this.deps.vault.holdRepo(target.key, () => store.saveRestoreOp(op!));
        const goal: VaultRecord = target.target;
        const current: FileStamps | undefined = omitted && goal.metadataOnly ? new Map() : undefined;
        const snapshot = await this.snapshotOutside(target, op.id, target.turnId ?? target.op!.id, 'before', current);
        if (!snapshot.ok) {
          const why = snapshot.reasonI18n ? wireReason(new WireError(snapshot.reasonI18n, snapshot.reason)) : { reason: snapshot.reason, reasonEn: snapshot.reason };
          const error = wire('wireWork.deleg.change.beforeSnapshot', why);
          return this.fail(op, wireKo(error), error);
        }
        before = snapshot.record;
        op.before = before.id;
        store.saveRestoreOp(op);
        plan = omitted ? await this.judge(target, before, omitted, current) : await this.judgeAny(target, before);
      }
      if (!plan.ok) return this.fail(op, plan.reason ?? '계획을 다시 세우지 못했어.', plan.reasonI18n);
      if (plan.hash !== input.planHash) return this.fail(op, '그사이 바뀌었어. 다시 열어 줘.');
      const overwrite = new Set(input.overwrite);
      const work = plan.items.filter(item => {
        if (item.group !== 'protect' || ((!target.kept || item.wouldDo) && overwrite.has(item.path))) return true;
        omitted?.push(item.path);
        return false;
      });
      op.stage = 'writing';
      op.updatedAt = new Date().toISOString();
      op.results = [];
      store.saveRestoreOp(op);
      this.mark(target, op);
      const pending = await this.write(target, op, before, work, omitted);
      if (pending.length) {
        keep = true;
        // A lost notification leaves the outcome unknown. settle records unknown and trashed applies late notifications.
        const timer = setTimeout(() => { void this.settle(op!.id, [], true).catch(() => undefined); }, TRASH_WAIT_MS);
        timer.unref?.();
        this.waiting.set(op.id, { release: claimed.release, timer, target, lastCheck: new Map() });
        const fresh = store.readRestoreOp(op.id)!;
        return { ...this.view(fresh), pendingTrash: pending.map(item => ({ folder: target.dir, path: item.rel })) };
      }
      return await this.finish(target, op);
    } catch (error) {
      if (op && op.stage !== 'done' && op.stage !== 'failed') {
        const message = error instanceof Error ? error.message : String(error);
        if (op.stage === 'planned') return this.fail(op, message, wireOf(error));
        op.error = message;
        try { return await this.finish(target, op, 'failed'); } catch { return this.fail(op, message, wireOf(error)); }
      }
      throw error;
    } finally { if (!keep) claimed.release(); }
  }

  private fail(op: RestoreOp, reason: string, i18n?: WireText): RestoreRunResult {
    op.stage = 'failed';
    op.error = reason;
    op.updatedAt = new Date().toISOString();
    this.deps.store.saveRestoreOp(op);
    throw i18n ? new WireError(i18n, reason) : new Error(reason);
  }

  /** Write files and register pending deletions. Return trash targets relative to the working folder. */
  private async write(target: Target, op: RestoreOp, before: CheckpointRecord | undefined, work: RestorePlanItem[], omitted?: string[]): Promise<Array<{ path: string; rel: string }>> {
    const { store } = this.deps;
    const pending: Array<{ path: string; rel: string }> = [];
    const results: RestoreFileResult[] = [];
    for (let from = 0; from < work.length; from += BATCH) {
      const batch = work.slice(from, from + BATCH);
      // Record the batch as pending before writing so a shutdown leaves a record of possible writes.
      op.results = [...results, ...batch.map(item => ({ path: item.path, action: (item.group === 'trash' || item.wouldDo === 'trash' ? 'trash' : 'write') as 'write' | 'trash', outcome: 'pending' as const }))];
      op.updatedAt = new Date().toISOString();
      store.saveRestoreOp(op);
      const actionOf = (item: RestorePlanItem): 'write' | 'trash' => item.group === 'trash' || item.wouldDo === 'trash' ? 'trash' : 'write';
      // Recheck contents against the pre-operation snapshot immediately before each write.
      // Apply targets vary by path (branch post-reply or original pre-turn snapshot). Restore uses one target snapshot.
      let failure: unknown;
      const done = target.kept ? undefined : await this.deps.vault.steps('restore', target.key, batch.map(item => ({
        path: item.path, before: before!.id, mark: actionOf(item) === 'trash',
        after: (target.wants ? target.wants.get(item.path) : target.target.id) ?? undefined,
      }))).catch(error => { failure = error; return undefined; });
      for (const [index, item] of batch.entries()) {
        const action = actionOf(item);
        const outcome = target.kept ? await target.kept.write(item.path, action, placeSnapshotFile).catch(error => writeRefused(item.path, action, error))
          : done ? writeOutcome(item.path, action, done[index]) : writeRefused(item.path, action, failure);
        results.push(outcome);
        if (outcome.outcome === 'pending') {
          const rel = target.kept ? item.path : relative(target.dir, join(target.key, ...item.path.split('/'))).split(sep).join('/');
          if (!rel || rel.split('/')[0] === '..' || isAbsolute(rel)) {
            results[results.length - 1] = { path: item.path, action, outcome: 'skipped', reason: '작업 폴더 밖 경로라 휴지통으로 옮기지 못했습니다.' };
          } else pending.push({ path: item.path, rel });
        }
      }
    }
    await remakeLinkKinds(target.kept ? target.dir : target.key, results.filter(item => item.outcome === 'written').map(item => item.path));
    op.results = results;
    if (omitted?.length) op.omittedPaths = omitted;
    op.updatedAt = new Date().toISOString();
    store.saveRestoreOp(op);
    return pending;
  }

  /**
   * Immediately before approving a trash move, compare the file with the intended deletion contents in the pre-operation snapshot (called by projectFiles in service.ts).
   * Pass only while this operation awaits trash results and the path is pending. Return undefined on success or the refusal reason otherwise.
   */
  async checkTrash(opId: string, folder: string, path: string): Promise<{ refused: string; reasonI18n?: WireText } | { expect: NonNullable<ProjectTrashApproval['expect']> }> {
    const refused = (reason: string) => ({ refused: reason });
    const op = this.deps.store.readRestoreOp(opId);
    const wait = this.waiting.get(opId);
    if (!op || !wait) return refused('이 되돌리기 작업은 휴지통 결과를 기다리고 있지 않아.');
    // Remember whether the last check rejected this path as changed. Overwrite on every call. settle uses this flag to select the change notice without matching text.
    const refuse = (reason: string, changed = false, reasonI18n?: WireText) => {
      if (changed) wait.lastCheck.set(path, 'changed');
      else wait.lastCheck.delete(path);
      return { refused: reason, reasonI18n };
    };
    const same = (a: string, b: string) => realpath(a).then(real => real, () => a).then(async left => left === await realpath(b).then(real => real, () => b));
    if (resolve(folder) !== resolve(op.dir) && !await same(folder, op.dir)) return refuse('이 작업의 폴더가 아니야.');
    const item = op.results.find(entry => entry.outcome === 'pending' && entry.action === 'trash'
      && (wait.target.kept ? entry.path : relative(op.dir, join(op.key, ...entry.path.split('/'))).split(sep).join('/')) === path);
    if (!item) return refuse('이 작업이 옮기려는 파일이 아니야.');
    const parts = safeParts(item.path);
    if (!parts) return refuse('쓸 수 없는 경로야.');
    if (wait.target.kept) {
      const expect = await wait.target.kept.trashExpectation(item.path);
      if (!expect) {
        const reason = wire('wireWork.projectFiles.skip.changed');
        return refuse(wireKo(reason), true, reason);
      }
      wait.lastCheck.delete(path);
      return { expect };
    }
    if (!op.before) return refuse('이 작업의 앞 스냅숏이 없어 지금 파일을 대조하지 못했어.');
    // Bind approval to a hash of the exact bytes checked in the same read. The mover hashes again immediately before moving and skips mismatches.
    const [now] = await this.deps.vault.steps('match', op.key, [{ path: item.path, before: op.before, mark: true }]);
    if (now.fail || !now.before) return refuse('이 작업의 앞 스냅숏에서 지우려던 파일 내용을 읽지 못했어.');
    if (now.code !== 30) return refuse('그사이 바뀌었어.', true);
    wait.lastCheck.delete(path);
    return { expect: { sha256: now.beforeDigest, size: now.size, kind: fileKind(now.before) } };
  }

  /** Finalize using trash results from the UI. Apply late results to entries still marked unknown after finalization. */
  async trashed(opId: string, results: Array<{ path: string; trashed: boolean; unknown?: true; reason?: string }>): Promise<RestoreRunResult> {
    return this.settle(opId, results, false);
  }

  private async settle(opId: string, results: Array<{ path: string; trashed: boolean; unknown?: true; reason?: string }>, timedOut: boolean): Promise<RestoreRunResult> {
    const wait = this.waiting.get(opId);
    const op = this.deps.store.readRestoreOp(opId);
    if (!op) throw new WireError(wire('wireWork.restore.opNotFound'), '되돌리기 작업을 찾지 못했어.');
    if (!wait) return this.late(op, results);
    clearTimeout(wait.timer);
    this.waiting.delete(opId);
    try {
      const byPath = new Map(results.map(item => [item.path, item]));
      op.results = op.results.map(item => {
        if (item.outcome !== 'pending') return item;
        const rel = wait.target.kept ? item.path : relative(op.dir, join(op.key, ...item.path.split('/'))).split(sep).join('/');
        const got = byPath.get(rel);
        if (got?.trashed) return { path: item.path, action: item.action, outcome: 'trashed' as const };
        // UI reports of invocation failure or no response leave the outcome unknown and do not imply mover rejection.
        if (got?.unknown) return { path: item.path, action: item.action, outcome: 'unknown' as const, reason: got.reason ? `휴지통 이동 결과를 받지 못해 옮겼는지 알 수 없어. ${got.reason}` : '휴지통 이동 결과를 받지 못해 옮겼는지 알 수 없어.' };
        if (got) return { path: item.path, action: item.action, outcome: 'skipped' as const, reason: wait.lastCheck.get(rel) === 'changed' ? '그사이 바뀌어 옮기지 않았어.' : got.reason ? `휴지통으로 옮기지 못했어. ${got.reason}` : '휴지통으로 옮기지 못했어.' };
        // Without a report the move remains uncertain. Do not record a definite failure.
        return { path: item.path, action: item.action, outcome: 'unknown' as const, reason: timedOut ? '화면이 휴지통 결과를 알리지 않아 옮겼는지 알 수 없습니다.' : '휴지통 결과에 이 파일이 없어 옮겼는지 알 수 없습니다.' };
      });
      return await this.finish(wait.target, op);
    } finally { wait.release(); }
  }

  /** Apply late trash results to finalized entries with unknown outcomes. For actual moves, snapshot again to attribute changes to this operation. Update only results if the lock is unavailable. */
  private async late(op: RestoreOp, results: Array<{ path: string; trashed: boolean; unknown?: true; reason?: string }>): Promise<RestoreRunResult> {
    if (!op.results.some(item => item.outcome === 'unknown') || !results.length) return this.view(op);
    const byPath = new Map(results.map(item => [item.path, item]));
    let moved = false;
    let touched = false;
    const confirmed: string[] = [];
    op.results = op.results.map(item => {
      if (item.outcome !== 'unknown') return item;
      const got = byPath.get(!op.before ? item.path : relative(op.dir, join(op.key, ...item.path.split('/'))).split(sep).join('/'));
      if (!got || got.unknown) return item;
      touched = true;
      if (got.trashed) { moved = true; confirmed.push(item.path); return { path: item.path, action: item.action, outcome: 'trashed' as const }; }
      return { path: item.path, action: item.action, outcome: 'skipped' as const, reason: got.reason ? `휴지통으로 옮기지 못했어. ${got.reason}` : '휴지통으로 옮기지 못했어.' };
    });
    if (!touched) return this.view(op);
    op.updatedAt = new Date().toISOString();
    this.deps.store.saveRestoreOp(op);
    if (moved && op.before && !this.deps.closing()) {
      const claimed = this.deps.claim(op.key, true);
      if ('release' in claimed) {
        try {
          // Avoid attributing user edits after finalization to this operation. First capture all changes so far in an outside-turn snapshot,
          // then attribute only late-confirmed deletions marked deleted and absent on disk to this operation (read by judge via op.late).
          const session = this.deps.session(op.sessionId);
          const late = await this.deps.vault.snapshot({ key: op.key, dir: op.dir, ...(session?.worktreeId ? { worktreeId: session.worktreeId } : {}),
            sessionId: op.sessionId, turnId: op.targetTurnId ?? op.id, stage: 'op', opId: op.id, opPhase: 'late', owner: 'outside' });
          if (late.ok) {
            const gone = confirmed.filter(item => safeParts(item) && late.record.changes.some(change => change.path === item && change.status[0] === 'D'));
            const present = await presentPaths(this.deps.vault, op.key, gone);
            const paths = gone.filter(item => !present.has(item));
            op.late = { snapshot: late.record.id, paths: [...new Set([...op.late?.paths ?? [], ...paths])] };
            this.deps.store.saveRestoreOp(op);
          }
        } catch { /* Result already recorded. No further opportunity for a post-operation snapshot. */ } finally { claimed.release(); }
      }
    }
    const view = this.view(op);
    this.updateSession(op.sessionId, session => {
      const found = session.restores?.find(item => item.id === op.id);
      if (found) Object.assign(found, { trashed: view.trashed, skipped: view.skipped, unknown: view.unknown ?? 0 });
    });
    this.deps.changed();
    return view;
  }

  /** Record the post-operation snapshot with this operation as owner and finalize the stage and session row. */
  private async finish(target: Target, op: RestoreOp, stage: RestoreStage = 'done'): Promise<RestoreRunResult> {
    let errorI18n: WireText | undefined;
    if (!target.kept) {
      const after = await this.deps.vault.snapshot({ key: target.key, dir: target.dir, ...(target.session.worktreeId ? { worktreeId: target.session.worktreeId } : {}),
        sessionId: target.session.id, turnId: target.turnId ?? target.op?.id ?? op.id, stage: 'op', opId: op.id, opPhase: 'after' });
      if (after.ok) op.after = after.record.id;
      else {
        const why = after.reasonI18n ? wireReason(new WireError(after.reasonI18n, after.reason)) : { reason: after.reason, reasonEn: after.reason };
        if (op.error) {
          why.reason += ` ${op.error}`;
          why.reasonEn += ` ${op.error}`;
        }
        errorI18n = wire('wireWork.deleg.change.afterSnapshot', why);
        op.error = wireKo(errorI18n);
        stage = 'failed';
      }
    }
    op.stage = stage;
    op.updatedAt = new Date().toISOString();
    this.deps.store.saveRestoreOp(op);
    this.mark(target, op);
    // Close rows that were undone or redone.
    this.updateSession(op.sessionId, session => {
      for (const item of session.restores ?? []) {
        if (stage !== 'done') break;
        if (op.undoOf && item.id === op.undoOf) item.resolved = 'undone';
        if (op.kind === 'rewind' && item.kind === 'rewind' && item.stage === 'interrupted' && item.targetTurnId === op.targetTurnId && item.id !== op.id) item.resolved = 'redone';
      }
    });
    this.deps.changed();
    return { ...this.view(op), ...(errorI18n ? { errorI18n } : {}) };
  }

  private view(op: RestoreOp): RestoreRunResult {
    const count = (outcome: RestoreFileResult['outcome']) => op.results.filter(item => item.outcome === outcome).length;
    const notRestored = op.kind === 'rewind' && aiCallScope.active()
      ? [...(op.omittedPaths ?? []), ...op.results.filter(item => item.outcome === 'skipped').map(item => item.path)] : [];
    if (op.before && op.key !== op.dir) {
      for (const [index, path] of notRestored.entries()) notRestored[index] = relative(op.dir, join(op.key, ...path.split('/'))).split(sep).join('/');
    }
    return { ...(notRestored.length ? { notRestored } : {}), opId: op.id, kind: op.kind, stage: op.stage, results: op.results, wrote: count('written'), trashed: count('trashed'), skipped: count('skipped'),
      ...(count('unknown') ? { unknown: count('unknown') } : {}), ...(op.error ? { error: op.error } : {}) };
  }

  private updateSession(id: string, mutate: (session: Session) => void): void {
    const current = this.deps.session(id);
    if (!current) return;
    // Update in place because active turns finalize against the same session object. Restore rows belong to the header, so save only the header.
    mutate(current);
    try { this.deps.saveHead(current); } catch { /* Included in the next save. */ }
  }

  /** Create or update the restore row in the session pane. Omit operations that failed before the pre-operation snapshot. */
  private mark(target: Target, op: RestoreOp): void {
    const view = this.view(op);
    this.updateSession(op.sessionId, session => {
      const list = session.restores ?? [];
      const found = list.find(item => item.id === op.id);
      const fields = { stage: op.stage, wrote: view.wrote, trashed: view.trashed, skipped: view.skipped, unknown: view.unknown ?? 0 };
      if (found) Object.assign(found, fields);
      else {
        // Place the apply row immediately after the applied branch reply.
        const last = op.apply ? session.turns.find(item => item.id === op.apply!.branchTurnId) ?? session.turns.at(-1) : session.turns.at(-1);
        list.push({ id: op.id, kind: op.kind, ...(op.targetTurnId ? { targetTurnId: op.targetTurnId } : {}), title: target.title.slice(0, 500).replace(/[\uD800-\uDBFF]$/, ''),
          ...(last ? { afterTurnId: last.id } : {}), ...(op.apply?.worktreeId ? { worktreeId: op.apply.worktreeId } : {}), ...fields, at: new Date().toISOString() } satisfies RestoreMark);
      }
      session.restores = list.slice(-MARKS);
    });
  }

  // ---- Restart recovery ----

  /**
   * Mark operations left writing at shutdown as interrupted and show an incomplete notice in the session row. Mark unstarted planned operations as failed.
   * Never resume writes automatically. Call once at startup.
   */
  recover(): void {
    const { store } = this.deps;
    for (const op of store.listRestoreOps(['planned', 'writing'])) {
      const now = new Date().toISOString();
      if (op.stage === 'planned') { op.stage = 'failed'; op.error = '앱이 끝나 시작하지 못했습니다.'; op.updatedAt = now; store.saveRestoreOp(op); continue; }
      op.stage = 'interrupted';
      op.error = '앱이 끝나 되돌리기가 끝나지 않았습니다.';
      op.updatedAt = now;
      store.saveRestoreOp(op);
      const view = this.view(op);
      // Pending writes may have happened. Count only confirmed writes in the row.
      this.updateSession(op.sessionId, session => {
        const list = session.restores ?? [];
        const found = list.find(item => item.id === op.id);
        const fields = { stage: 'interrupted' as const, wrote: view.wrote, trashed: view.trashed, skipped: view.skipped, unknown: view.unknown ?? 0 };
        if (found) Object.assign(found, fields);
        else {
          const last = op.apply ? session.turns.find(item => item.id === op.apply!.branchTurnId) ?? session.turns.at(-1) : session.turns.at(-1);
          const originTurn = op.apply ? this.deps.session(op.apply.originSessionId)?.turns.find(item => item.id === op.targetTurnId) : undefined;
          const turn = originTurn ?? session.turns.find(item => item.id === op.targetTurnId);
          list.push({ id: op.id, kind: op.kind, ...(op.targetTurnId ? { targetTurnId: op.targetTurnId } : {}), title: firstLine(turn),
            ...(last ? { afterTurnId: last.id } : {}), ...(op.apply?.worktreeId ? { worktreeId: op.apply.worktreeId } : {}), ...fields, at: now });
        }
        session.restores = list.slice(-MARKS);
      });
    }
  }
}
