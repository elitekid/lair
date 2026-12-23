// Write delegations handle copy creation, candidate snapshot comparison, apply decisions, apply and undo operations, and cleanup.
// service.ts owns persistence, reservations and session lists. This module handles disk and checkpoint storage, writing to the original only in runChange for apply or undo.
import { WRITE_BLOCKED_MAX } from '../shared/delegation-write-limits';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { type CheckpointRecord, type Delegation, type DelegationApplyOp, type DelegationApplyPreview, type DelegationAttempt, type DelegationChangeResult, type DelegationFileChange,
  type DelegationStatus, type DelegationWrite, type Session, WRITE_FILES_MAX, WRITE_IGNORED_NEW_MAX, WRITE_OPS_MAX } from '../shared/contracts';
import { undoSources } from '../logic/write-undo';
import { originLabel } from './engine-names';
import { delegationStatusLabels, deliveryTurnLabel } from '../shared/delivery-text';
import { engineText, ENGINE_TEXT, NO_TRANSLATE, type InstructionLanguage } from '../shared/engine-text';
import { SERVICE_ENGINE_TEXT } from '../shared/engine-text-service';
import { wire, wireLocal, WireError, wireOf, type WireText } from '../shared/i18n/wire';
import { gitReasonEn, wireReason } from './wire-reason';
import { logLine } from './app-log';
import { isBroadRoot } from './broad-scope';
import type { BlobRequest, CheckpointVault, SnapshotFile, SnapshotResult } from './checkpoints';
import { placeBytes } from './checkpoint-objects';
import { placeDir, placesRoot, referencedCheckpoints, releasedCheckpointAttempt, settledWrite, RELEASED_HOLD_MS } from './delegation-retention';
import { clipText, inScope } from './delegation-paths';
import { snapshotCompareNative, snapshotValidNative, snapshotWriteNative, writeIoError } from './checkpoint-native';
import { excludedAt, placeSnapshotFiles, snapshotReason } from './file-restore';
import { gitRun, gitRunBytes, ignoredByTop, NAME_STATUS_KIND } from './git-changes';
import { systemPowerShellPath } from './windows-system';
import { within } from './workspace';
import { copySession } from './turn-facts';
import { gitTop, reproduceStartState } from './worktrees';

/** Total unified diff character limit and per-candidate file line and worker reply limits in result text */
export const DIFF_TEXT_LIMIT = 40_000;
const TEXT_FILE_LINES = 100;
const TEXT_REPLY_CHARS = 6000; // Include only the first 6,000 saved characters (write-run.ts saves up to 10,000). Full replies are not retained.

const posix = (path: string) => path.split(sep).join('/');
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error);

// Re-export safeParts, inScope and clipText from delegation-paths.ts for existing importers.
export { safeParts, clipText } from './delegation-paths';

// ---- Scope ----

export interface WriteScope { root: string; git: boolean; scopeRel: string; startRel: string }

/** Delegation key root and relative path. Use the Git root or the real session directory if outside Git or ignored by a parent repository. directory is canonicalized within the session by delegationFolder. */
export async function resolveScope(sessionFolder: string, directory: string): Promise<WriteScope> {
  const scope = await plainScope(sessionFolder, directory);
  // Keep ordinary roots. Narrow overly broad roots to the delegation start directory and reject if still too broad to avoid scanning the entire tree.
  if (!isBroadRoot(scope.root)) return scope;
  const start = await realpath(directory);
  if (isBroadRoot(start)) throw new WireError(wire('wireWork.broadScope.delegationCopy'));
  const top = await gitTop(start);
  if (top && !isBroadRoot(top)) {
    const startRel = posix(relative(top, start));
    // Treat a start directory ignored by a parent repository as its own non-Git root because the parent snapshot omits it.
    if (!(top !== start && await ignoredByTop(top, startRel))) return { root: top, git: true, scopeRel: '', startRel };
  }
  return { root: start, git: false, scopeRel: '', startRel: '' };
}

async function plainScope(sessionFolder: string, directory: string): Promise<WriteScope> {
  const real = await realpath(sessionFolder);
  // Scope to a nested repository when starting there within the session. An outer snapshot omits the entire nested repository, leaving no start directory in the copy.
  const start = await realpath(directory);
  const startTop = await gitTop(start);
  if (startTop && startTop !== real && within(real, startTop)) return { root: startTop, git: true, scopeRel: '', startRel: posix(relative(startTop, start)) };
  const top = await gitTop(real);
  const root = top ?? real;
  const scopeRel = posix(relative(root, real));
  const startRel = posix(relative(real, directory));
  if (scopeRel.startsWith('..') || isAbsolute(scopeRel)) throw new WireError(wire('wireWork.deleg.scope.outsideGit'), '작업 폴더가 Git 최상위 밖으로 풀려 사본 범위를 정할 수 없습니다.');
  if (startRel.startsWith('..') || isAbsolute(startRel)) throw new WireError(wire('wireWork.deleg.scope.startOutside'), '작업자 시작 폴더가 대화 작업 폴더 안이 아닙니다.');
  // Use the session directory as its own non-Git root when ignored by a parent repository whose snapshot would omit it entirely.
  if (top && top !== real && await ignoredByTop(top, scopeRel)) return { root: real, git: false, scopeRel: '', startRel };
  return { root, git: Boolean(top), scopeRel, startRel };
}

/** Worker start directory under copy/scopeRel/startRel */
export function workerDirectory(place: { dir: string }, write: Pick<DelegationWrite, 'scopeRel' | 'startRel'>): string {
  return join(place.dir, ...[write.scopeRel, write.startRel].flatMap(part => part ? part.split('/') : []));
}

// ---- Copy creation ----

async function headCommit(root: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const result = await gitRun(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], 10_000, signal);
    return result.code === 0 ? result.out.trim() : undefined;
  } catch { signal?.throwIfAborted(); return undefined; }
}

function gitReason(result: { err: string; out: string; timedOut: boolean }): string {
  if (result.timedOut) return '시간이 너무 오래 걸려 멈췄습니다.';
  return (result.err || result.out).trim().split(/\r?\n/).slice(-3).join(' ').replace(/\s+/g, ' ').slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') || 'Git 이 이유를 알리지 않았습니다.';
}

/**
 * Write all baseline files to an empty directory outside Git or without commits. Return paths that could not be written.
 * Process files in batches. Throw on any inconsistent read so createPlace removes the copy. Check cancellation between batches and files and throw on abort.
 */
async function fillFromSnapshot(dir: string, origin: CheckpointRecord, vault: CheckpointVault, signal?: AbortSignal, deadlineAt?: number): Promise<Array<{ path: string; reason: string; reasonI18n?: WireText }>> {
  const skipped: Array<{ path: string; reason: string; reasonI18n?: WireText }> = [];
  const wanted: Array<{ path: string; entry: BlobRequest }> = [];
  for (const [path, entry] of await vault.listTree(origin.id, signal, true, deadlineAt)) {
    if (entry.size === undefined) { skipped.push({ path, reason: '스냅숏에서 파일을 읽지 못했습니다.', reasonI18n: wire('wireWork.worktree.start.snapshotUnreadable') }); continue; }
    wanted.push({ path, entry: { path, oid: entry.oid, kind: entry.kind, size: entry.size } });
  }
  await placeSnapshotFiles(dir, origin.id, wanted, vault, (path, reason) => {
    if (reason) skipped.push({ path, reason: reason.text, reasonI18n: reason.i18n });
  }, origin.key, signal, deadlineAt);
  signal?.throwIfAborted();
  return skipped;
}

/** Compare paths, kinds and contents (oid) after removing excluded paths from both snapshots. Return differences as in service.ts makeStartState. */
async function differingPaths(vault: CheckpointVault, wantedRecord: CheckpointRecord, gotRecord: CheckpointRecord, signal?: AbortSignal, deadlineAt?: number): Promise<string[]> {
  const [wanted, got] = await Promise.all([vault.listTree(wantedRecord.id, signal, false, deadlineAt), vault.listTree(gotRecord.id, signal, false, deadlineAt)]);
  const differ: string[] = [];
  for (const [path, entry] of wanted) {
    const other = got.get(path);
    if (!other ? !excludedAt(gotRecord, path) : other.oid !== entry.oid || other.kind !== entry.kind) differ.push(path);
  }
  for (const path of got.keys()) if (!wanted.has(path) && !wantedRecord.excludedTruncated && !excludedAt(wantedRecord, path)) differ.push(path);
  return differ;
}

export interface PlaceInput {
  vault: CheckpointVault;
  dataDir: string;
  root: string;
  git: boolean;
  delegationId: string;
  attemptId: string;
  sessionId: string;
  turnId: string;
  /** Original baseline snapshot keyed by root */
  base: CheckpointRecord;
  /** Delegation deadline in epoch milliseconds and matching cancellation signal. Check each preparation stage and throw on expiry to clean up the copy. */
  deadlineAt?: number;
  signal?: AbortSignal;
}

// Pending copies cannot be deleted. Count existing and in-progress copies together to limit only new copies.
const PLACE_LIMIT = 4 * 1024 ** 3;
const reservations = new Map<string, number>();
const measured = new Map<string, { bytes: number; at: number }>();

let admission = Promise.resolve();

async function reservePlace(input: PlaceInput, dir: string, head?: string): Promise<void> {
  const base = placesRoot(input.dataDir);
  const tree = await input.vault.listTree(input.base.id, input.signal, true, input.deadlineAt);
  const sizes = new Map<string, number>();
  for (const [path, file] of tree) sizes.set(path, file.size ?? 0);
  if (head) {
    // worktree add initially checks out even excluded files. Pin the exact commit measured.
    const list = await gitRunBytes(input.root, ['ls-tree', '-r', '-l', '-z', head], {
      signal: input.signal, timeoutMs: 60_000, limit: 64 * 1024 * 1024,
    });
    if (list.code || list.overflow || list.timedOut) {
      const error = { ...list, out: '' };
      const args = { detail: gitReason(error), detailEn: gitReasonEn(error) };
      throw new WireError(wire('wireWork.deleg.prepare.worktreeFailed', args));
    }
    for (const line of list.stdout.toString('utf8').split('\0')) {
      const match = /^\d+ blob [\da-f]+\s+(\d+)\t(.*)$/s.exec(line);
      // Even with core.autocrlf=false, eol=crlf attributes can add a byte per LF.
      if (match) sizes.set(match[2], Math.max(sizes.get(match[2]) ?? 0, 2 * Number(match[1])));
    }
  }
  let wanted = 1024 ** 2;
  for (const size of sizes.values()) wanted += Math.ceil(size / 4096) * 4096;
  // Count copies completed during measurement against reservations at the start. Copying itself runs in parallel.
  const check = admission.then(async () => {
    input.signal?.throwIfAborted();
    const pending = new Map(reservations);
    const now = Date.now();
    for (const [path, item] of measured) if (now - item.at >= 60_000) measured.delete(path);
    let total = wanted;
    for (const [path, bytes] of pending) if (dirname(dirname(path)) === base) total += bytes;
    for (const group of await readdir(base, { withFileTypes: true })) {
      if (!group.isDirectory()) continue;
      const parent = join(base, group.name);
      const entries = await readdir(parent, { withFileTypes: true }).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return [];
      });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        input.signal?.throwIfAborted();
        const path = join(parent, entry.name);
        if (pending.has(path)) continue;
        let item = measured.get(path);
        if (!item) {
          try { item = { bytes: await placeBytes(path), at: Date.now() }; }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !await lstat(path).catch(() => undefined)) continue;
            throw error;
          }
          measured.set(path, item);
        }
        total += item.bytes;
      }
    }
    if (total > PLACE_LIMIT) {
      // This limit covers copy space. Report pending and new copy sizes separately so users can clear accumulated copies.
      const gb = (bytes: number): string => (bytes / 1024 ** 3).toFixed(1);
      if (wanted > PLACE_LIMIT) throw new WireError(wire('wireWork.deleg.prepare.placeTooLarge', { limit: gb(PLACE_LIMIT), needed: gb(wanted) }));
      throw new WireError(wire('wireWork.deleg.prepare.placesFull', { limit: gb(PLACE_LIMIT), used: gb(total - wanted), needed: gb(wanted) }));
    }
    reservations.set(dir, wanted);
  });
  admission = check.catch(() => undefined);
  return check;
}

/**
 * Create one candidate copy. With Git commits, create a detached HEAD worktree under app data and align it to baseline. Otherwise populate an empty directory from the baseline.
 * Take the candidate start snapshot keyed by the real copy path and compare with baseline. On any difference throw, fail the candidate and remove the copy here.
 * Keep these out of session Worktrees records.
 */
export async function createPlace(input: PlaceInput): Promise<{ place: { kind: 'worktree' | 'copy'; dir: string }; start: CheckpointRecord }> {
  const { vault, dataDir, root, base } = input;
  const dir = placeDir(dataDir, input.delegationId, input.attemptId);
  const alive = (): void => input.signal?.throwIfAborted();
  const gitMs = (): number => Math.max(1000, Math.min(120_000, (input.deadlineAt ?? Infinity) - Date.now()));
  alive();
  const head = input.git ? await headCommit(root, input.signal) : undefined;
  await mkdir(placesRoot(dataDir), { recursive: true, mode: 0o700 });
  let kind: 'worktree' | 'copy' = 'copy';
  await reservePlace(input, dir, head);
  try {
    let skipped: Array<{ path: string; reason: string; reasonI18n?: WireText }>;
    await mkdir(dirname(dir), { recursive: true, mode: 0o700 });
    alive();
    if (head) {
      // Set the kind just before add because even a failed add may leave a registration. Removing or pruning a missing copy is harmless.
      kind = 'worktree';
      // Clear the hooks path to prevent user hooks running inside the app.
      // Disable core.autocrlf at checkout to match original bytes. Baseline alignment skips files whose hash matches HEAD.
      const added = await gitRun(root, ['-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, '-c', 'core.autocrlf=false', 'worktree', 'add', '--detach', dir, head], gitMs(), input.signal);
      alive();
      if (added.code !== 0) throw new WireError(wire('wireWork.deleg.prepare.worktreeFailed', { detail: gitReason(added), ...{ detailEn: gitReasonEn(added) } }), `사본(Git 작업트리)을 만들지 못했습니다. ${gitReason(added)}`);
      skipped = (await reproduceStartState(dir, base, vault, input.signal, input.deadlineAt, root)).skipped;
    } else {
      await mkdir(dir, { mode: 0o700 });
      skipped = await fillFromSnapshot(dir, base, vault, input.signal, input.deadlineAt);
    }
    alive();
    if (skipped.length) {
      const detail = skipped.slice(0, 3).map(item => `${item.path}: ${item.reason}`).join(' · ');
      const detailEn = skipped.slice(0, 3).map(item => `${item.path}: ${item.reasonI18n ? wireLocal(item.reasonI18n, item.reason, 'en') : item.reason}`).join(' · ');
      throw new WireError(wire('wireWork.deleg.prepare.filesFailed', { count: skipped.length, detail, ...{ detailEn } }),`파일 ${skipped.length}개를 사본에 같게 만들지 못했어(${detail}).`);
    }
    const real = await realpath(dir);
    const taken = await vault.snapshot({ key: real, dir: real, sessionId: input.sessionId, turnId: input.turnId, stage: 'op', opId: input.attemptId, opPhase: 'before', owner: 'outside', ...(input.deadlineAt !== undefined ? { deadlineAt: input.deadlineAt } : {}), ...(input.signal ? { signal: input.signal } : {}) });
    alive();
    if (!taken.ok) {
      const { reason: detail, reasonEn: detailEn } = taken.reasonI18n ? wireReason(new WireError(taken.reasonI18n, taken.reason)) : { reason: taken.reason, reasonEn: taken.reason };
      const args = { detail, detailEn };
      throw new WireError(wire('wireWork.deleg.prepare.snapshotFailedReason', args), `사본의 시작 상태를 스냅숏으로 남기지 못했습니다. ${taken.reason}`);
    }
    const differ = await differingPaths(vault, base, taken.record, input.signal, input.deadlineAt);
    alive();
    if (differ.length) throw new WireError(wire('wireWork.deleg.prepare.mismatch', { count: differ.length, detail: differ.slice(0, 3).join(', ') }), `사본의 시작 상태가 기준과 달라(${differ.length}개: ${differ.slice(0, 3).join(', ')}).`);
    return { place: { kind, dir: real }, start: taken.record };
  } catch (error) {
    // If cleanup fails, throw with the leftover path so the caller retains place in the record.
    const failure = error instanceof Error ? error : new Error(reasonOf(error));
    try { await removePlace(dataDir, { kind, dir }, root); }
    catch { Object.assign(failure, { leftover: { kind, dir } satisfies PlaceLeftover }); }
    throw failure;
  } finally {
    reservations.delete(dir);
  }
}

/** Leftover copy location attached to createPlace errors only when cleanup fails */
export interface PlaceLeftover { kind: 'worktree' | 'copy'; dir: string }

/** Remove copies only under the app data copy directory. Throw on links or outside paths. Also unregister Git worktrees. */
export async function removePlace(dataDir: string, place: { kind: 'worktree' | 'copy'; dir: string }, root: string): Promise<void> {
  const base = placesRoot(dataDir);
  const real = await realpath(base).catch(() => base);
  if (!(within(base, place.dir) || within(real, place.dir)) || place.dir === base || place.dir === real) throw new Error('사본 관리 폴더 밖이라 지우지 않았습니다.');
  // Stop if the copy management or delegation group directory is a link to avoid deleting its target's contents.
  let linked = false;
  for (const ancestor of [base, dirname(place.dir)]) if ((await lstat(ancestor).catch(() => undefined))?.isSymbolicLink()) linked = true;
  const info = await lstat(place.dir).catch(() => undefined);
  if (info || linked) {
    if (linked || !info || info.isSymbolicLink() || !info.isDirectory()) throw new Error('사본 위치가 링크이거나 폴더가 아니라 지우지 않았습니다.');
    if (place.kind === 'worktree') await gitRun(root, ['worktree', 'remove', '--force', place.dir], 180_000).catch(() => undefined);
    await rm(place.dir, { recursive: true, force: true, maxRetries: 2 }).catch(error => {
      logLine('backend', `remove place failed: ${error}`);
      throw error;
    });
  }
  if (place.kind === 'worktree') await gitRun(root, ['worktree', 'prune'], 60_000).catch(() => undefined);
  await rmdir(dirname(place.dir)).catch(() => undefined);
}

/** On session deletion remove write delegation copies and mark them deleted in saved records for restoration. */
export function detachWritePlaces(
  dataDir: string,
  saved: { delegations?: Array<{ write?: { root: string; attempts: Array<{ place?: { kind: 'worktree' | 'copy'; dir: string }; placeRemoved?: { at: string; reason: string } }> } }> },
): void {
  const goneAt = new Date().toISOString();
  for (const item of saved.delegations ?? []) for (const attempt of item.write?.attempts ?? []) {
    if (!attempt.place) continue;
    void removePlace(dataDir, attempt.place, item.write!.root).catch(() => undefined);
    attempt.placeRemoved = { at: goneAt, reason: 'session-deleted' };
    delete attempt.place;
  }
}

/**
 * At startup and periodic cleanup remove copies without live records under the copies directory. Also unregister worktrees via the common directory referenced by their .git file.
 * Prune all original repositories known to records in roots. Return the number of removed copies without throwing.
 * known includes delegation IDs retained by any session or dropped by the loader. Remove their copies only if released (paths already recorded as deleted).
 */
export async function sweepPlaces(dataDir: string, live: ReadonlySet<string>, roots: Iterable<string>,
  known: ReadonlySet<string> = new Set(), released: ReadonlySet<string> = new Set(), opts: { startedAt?: number; busy?: () => boolean; writeRunActive?: () => boolean } = {}): Promise<number> {
  const base = placesRoot(dataDir);
  // Unrecorded copies may still be under construction. Reclaim only old enough copies when no write runs are active.
  const fresh = (opts.startedAt ?? Date.now()) - RELEASED_HOLD_MS;
  let removed = 0;
  const commons = new Set<string>();
  let groups: string[];
  try {
    const baseInfo = await lstat(base);
    groups = baseInfo.isSymbolicLink() || !baseInfo.isDirectory() ? [] : await readdir(base); // Never delete through a link
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logLine('backend', `list places failed: ${error}`);
    return 0;
  }
  for (const group of groups) {
    if (opts.busy?.()) break;
    const groupDir = join(base, group);
    let names: string[];
    let groupFresh = true;
    try {
      const groupInfo = await lstat(groupDir);
      if (groupInfo.isSymbolicLink() || !groupInfo.isDirectory()) continue; // Never follow links
      groupFresh = (groupInfo.birthtimeMs || groupInfo.ctimeMs) >= fresh;
      names = await readdir(groupDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logLine('backend', `list place group failed: ${error}`);
      continue;
    }
    for (const name of names) {
      if (opts.busy?.()) break;
      const dir = join(groupDir, name);
      const real = await realpath(dir).catch(() => dir);
      if (live.has(dir) || live.has(real)) continue;
      if (known.has(group) && !released.has(dir) && !released.has(real)) continue;
      try {
        const info = await lstat(dir);
        if (info.isSymbolicLink() || !info.isDirectory()) { await unlink(dir).catch(() => undefined); continue; }
        if (!known.has(group) && ((info.birthtimeMs || info.ctimeMs) >= fresh || opts.writeRunActive?.())) continue;
        const link = await readFile(join(dir, '.git'), 'utf8').catch(() => '');
        const match = /^gitdir:\s*(.+)$/m.exec(link);
        if (match) commons.add(dirname(dirname(match[1].trim())));
        await rm(dir, { recursive: true, force: true, maxRetries: 2 });
        removed += 1;
      } catch (error) { logLine('backend', `sweep place failed: ${error}`); }
    }
    // Keep empty groups for live delegations or newly created groups since candidate creation may be imminent.
    if ((!groupFresh && !known.has(group)) || (known.has(group) && names.every(name => released.has(join(groupDir, name))) && names.length > 0)) await rmdir(groupDir).catch(() => undefined);
  }
  for (const common of commons) await gitRun(dirname(common), ['--git-dir', common, 'worktree', 'prune'], 60_000).catch(() => undefined);
  if (removed) for (const root of roots) await gitRun(root, ['worktree', 'prune'], 60_000).catch(() => undefined);
  return removed;
}

// ---- Stale worker termination ----

function processStart(pid: number): Promise<number | undefined> {
  return new Promise(done => {
    execFile('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C' }, timeout: 5000, encoding: 'utf8' }, (error, stdout) => {
      const at = error ? NaN : Date.parse(String(stdout).trim());
      done(Number.isFinite(at) ? at : undefined);
    });
  });
}

/**
 * On Windows only query once with PowerShell and never terminate. Return gone for a missing PID. If start time differs by over five seconds,
 * return mismatch for PID reuse since live processes cannot share a PID. Within five seconds it might still be the original worker.
 * Return unknown because Date.now recorded just after launch cannot prove identity. Also return unknown for a direct child born from five seconds before
 * the recorded time up to the PID's start time, indicating surviving worker activity because Windows retains orphan parent IDs.
 * Queries miss grandchildren spawned in the 1–3 seconds before job assignment whose intermediate parent exited first (see win-job.ts).
 * Return unknown for errors, timeouts or unparseable output.
 */
function windowsStale(pid: number, startedAt: number): Promise<'gone' | 'mismatch' | 'unknown'> {
  if (!Number.isInteger(pid) || !Number.isInteger(startedAt)) return Promise.resolve('unknown');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$self = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"`,
    `$from = [DateTimeOffset]::FromUnixTimeMilliseconds(${startedAt - 5000}).UtcDateTime`,
    '$until = if ($self) { $self.CreationDate.ToUniversalTime() } else { [DateTime]::MaxValue }',
    `$n = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" | Where-Object { $_.CreationDate.ToUniversalTime() -ge $from -and $_.CreationDate.ToUniversalTime() -lt $until }).Count`,
    '$selfMs = if ($self) { [DateTimeOffset]::new($self.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds() } else { -1 }',
    '"$selfMs $n"',
  ].join('\n');
  return new Promise(done => {
    execFile(systemPowerShellPath(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 10000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024, encoding: 'utf8' }, (error, stdout) => {
        const match = error ? null : /^\s*(-?\d+) (\d+)\s*$/.exec(String(stdout));
        if (!match) { done('unknown'); return; }
        const selfMs = Number(match[1]);
        if (Number(match[2]) > 0) { done('unknown'); return; }
        if (selfMs === -1) { done('gone'); return; }
        done(Math.abs(selfMs - startedAt) > 5000 ? 'mismatch' : 'unknown');
      });
  });
}

/**
 * Terminate workers left after app shutdown only for a live PID with ps lstart (seconds) within five seconds of the record. Kill the group first and fall back to the process.
 * On Windows even a start time cannot prove identity against the record. Return windowsStale without terminating.
 * killed means confirmed termination, gone means already absent, mismatch means another process and unknown means unverifiable.
 */
export async function killStale(pid: number, startedAt: number): Promise<'killed' | 'gone' | 'mismatch' | 'unknown'> {
  if (!Number.isInteger(pid) || pid <= 1) return 'unknown';
  if (process.platform === 'win32') return windowsStale(pid, startedAt);
  const started = await processStart(pid);
  if (started === undefined) {
    try { process.kill(pid, 0); return 'unknown'; } catch { return 'gone'; }
  }
  if (Math.abs(started - startedAt) > 5000) return 'mismatch';
  try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* Already exited. */ } }
  // Report killed only after confirming disappearance. Otherwise leave termination unconfirmed.
  for (let tries = 0; tries < 15; tries += 1) {
    try { process.kill(pid, 0); } catch { return 'killed'; }
    await new Promise(done => setTimeout(done, 200));
  }
  return 'unknown';
}

/** Does killStale confirm the worker is gone through termination, prior absence or PID reuse? */
export const workerGone = (result: Awaited<ReturnType<typeof killStale>>): boolean => result === 'killed' || result === 'gone' || result === 'mismatch';

// ---- Candidate result comparison ----

export interface AttemptChanges { files: DelegationFileChange[]; blocked?: string; blockedI18n?: WireText; ignoredNew?: string[] }

const UNKNOWN_REASONS = new Set(['size', 'unreadable', 'special', 'sub-repo']);
const REASON_KEY = {
  size: 'wireWork.deleg.capture.excludedReason.size', unreadable: 'wireWork.deleg.capture.excludedReason.unreadable',
  special: 'wireWork.deleg.capture.excludedReason.special', 'sub-repo': 'wireWork.deleg.capture.excludedReason.sub-repo',
} as const;

/** Maximum length per path in a blocking message */
const BLOCKED_PATH_MAX = 200;

/** Total entry and depth limits for ignored directory traversal */
const SCAN_VISIT_LIMIT = 5000;
const SCAN_DEPTH_LIMIT = 8;

/**
 * Scan an ignored directory in the copy (folder uses repository-relative slash paths). Append regular files created or changed since the epoch millisecond timestamp to out.
 * Skip links and read errors. Share the remaining entry budget across calls and cap out at WRITE_IGNORED_NEW_MAX.
 */
async function newFilesIn(placeRoot: string, folder: string, since: number, budget: { left: number }, out: string[]): Promise<void> {
  const stack: Array<{ rel: string; depth: number }> = [{ rel: folder, depth: 0 }];
  while (stack.length && budget.left > 0 && out.length < WRITE_IGNORED_NEW_MAX) {
    const { rel, depth } = stack.pop()!;
    let names: string[];
    try { names = await readdir(join(placeRoot, ...rel.split('/'))); } catch { continue; }
    for (const name of names) {
      if (budget.left <= 0 || out.length >= WRITE_IGNORED_NEW_MAX) return;
      budget.left -= 1;
      if (name.toLowerCase() === '.git') continue;
      const path = `${rel}/${name}`;
      let info: Stats;
      try { info = await lstat(join(placeRoot, ...path.split('/'))); } catch { continue; }
      if (info.isDirectory()) { if (depth + 1 < SCAN_DEPTH_LIMIT) stack.push({ rel: path, depth: depth + 1 }); continue; }
      if (!info.isFile()) continue;
      // Some filesystems report zero birthtime. Use the latest of all three times on every platform.
      if (Math.max(info.birthtimeMs, info.ctimeMs, info.mtimeMs) > since && !out.includes(path)) out.push(path);
    }
  }
}

/**
 * Changed files between candidate start and result snapshots sharing a key. Treat excluded or unreadable result paths as unknown, never deleted.
 * Set blocked to prevent applying on exclusion overflow, unknowns, out-of-scope changes, unsafe paths or an excessively long list.
 */
export async function collectChanges(vault: CheckpointVault, start: CheckpointRecord, after: CheckpointRecord, scopeRel: string, placeDirectory?: string): Promise<AttemptChanges> {
  const diff = await vault.diffSnapshots(start, after);
  let counts: Map<string, { added: number; removed: number }> | undefined;
  try { counts = await vault.diffNumstat(start, after); } catch { counts = undefined; }
  const files: DelegationFileChange[] = [];
  const listed = new Set<string>();
  const unknownOf = (path: string): DelegationFileChange => {
    const found = after.excluded.find(item => item.path === path || (item.path.endsWith('/') && path.startsWith(item.path)));
    const why = wire(REASON_KEY[(found?.reason ?? '') as keyof typeof REASON_KEY] ?? 'wireWork.deleg.capture.excludedReason.unknown');
    const reason = wireLocal(why, '', 'ko');
    // Pass reasonEn via a variable because the Korean table type omits it, as with snapshotBlocked detailEn.
    const reasonArgs = { reason, reasonEn: wireLocal(why, '', 'en') };
    const reasonI18n = wire('wireWork.deleg.capture.excludedFromResult', reasonArgs);
    return { path, kind: 'unknown', reason: wireLocal(reasonI18n, '', 'ko'), reasonI18n };
  };
  for (const item of diff) {
    const kind = NAME_STATUS_KIND[item.status[0] ?? ''];
    if (!kind) continue;
    listed.add(item.path);
    if (kind === 'deleted' && excludedAt(after, item.path)) { files.push(unknownOf(item.path)); continue; }
    const count = counts?.get(item.path);
    files.push({ path: item.path, kind, ...(count ? { added: count.added, removed: count.removed } : {}) });
  }
  // Newly excluded paths such as large files never appear in the diff. Flag only paths that were not already excluded at startup as unverifiable.
  for (const item of after.excluded) {
    if (!UNKNOWN_REASONS.has(item.reason) || listed.has(item.path) || excludedAt(start, item.path)) continue;
    listed.add(item.path);
    files.push(unknownOf(item.path));
  }
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const problems: string[] = [];
  const problemsI18n: WireText[] = [];
  if (start.excludedTruncated || after.excludedTruncated) {
    problems.push('제외된 경로 목록이 넘쳐 바뀐 파일을 모두 확인하지 못했습니다.');
    problemsI18n.push(wire('wireWork.deleg.capture.excludedTruncated'));
  }
  const unknown = files.filter(file => file.kind === 'unknown');
  if (unknown.length) {
    const paths = unknown.slice(0, 3).map(file => clipText(file.path, BLOCKED_PATH_MAX)).join(', ');
    problems.push(`확인하지 못한 경로 ${unknown.length}개(${paths})가 있습니다.`);
    problemsI18n.push(wire('wireWork.deleg.capture.unknownPaths', { count: unknown.length, paths }));
  }
  const outside = files.filter(file => file.kind !== 'unknown' && !inScope(file.path, scopeRel));
  if (outside.length) {
    const paths = outside.slice(0, 3).map(file => clipText(file.path, BLOCKED_PATH_MAX)).join(', ');
    problems.push(`작업 폴더 밖 변경 ${outside.length}개(${paths})가 있습니다.`);
    problemsI18n.push(wire('wireWork.deleg.capture.outsideScope', { count: outside.length, paths }));
  }
  if (files.length > WRITE_FILES_MAX) {
    files.length = WRITE_FILES_MAX;
    const max = WRITE_FILES_MAX.toLocaleString('en-US');
    problems.push(`바뀐 파일이 ${max}개를 넘어 전체 목록을 얻지 못했습니다.`);
    problemsI18n.push(wire('wireWork.deleg.capture.tooManyFiles', { max }));
  }
  // New paths omitted by ignore rules or default exclusions stay out of candidate changes. Include only the reason on the card and in result text.
  const ignoredNew: string[] = [];
  for (const item of after.excluded) {
    if (ignoredNew.length >= WRITE_IGNORED_NEW_MAX) break;
    if (item.reason !== 'ignored' && item.reason !== 'default-exclude') continue;
    const path = item.path.replace(/\/+$/, '');
    if (!inScope(path, scopeRel) || excludedAt(start, item.path)) continue;
    ignoredNew.push(path);
  }
  // The earlier exclusion check filters new files inside initially ignored directories. The start snapshot lists the whole directory as P/.
  // The result may list P/ or a single P/newfile.txt after a force-tracked file enters the hidden index. Scan directories with limits,
  // or inspect only the listed file, adding files created or changed after worker startup.
  // Use the start snapshot's at as cutoff. createPlace takes it after copying and before worker launch, so copy timestamps precede it.
  const since = Date.parse(start.at);
  if (placeDirectory && Number.isFinite(since) && ignoredNew.length < WRITE_IGNORED_NEW_MAX) {
    const budget = { left: SCAN_VISIT_LIMIT };
    for (const item of after.excluded) {
      if (ignoredNew.length >= WRITE_IGNORED_NEW_MAX || budget.left <= 0) break;
      if (item.reason !== 'ignored') continue;
      const path = item.path.replace(/\/+$/, '');
      if (!inScope(path, scopeRel) || !excludedAt(start, item.path) || ignoredNew.includes(path)) continue;
      if (item.path.endsWith('/')) { await newFilesIn(placeDirectory, path, since, budget, ignoredNew); continue; }
      budget.left -= 1;
      const info = await lstat(join(placeDirectory, ...path.split('/'))).catch(() => undefined);
      if (info?.isFile() && Math.max(info.birthtimeMs, info.ctimeMs, info.mtimeMs) > since) ignoredNew.push(path);
    }
  }
  let blockedI18n: WireText | undefined;
  if (problems.length) {
    const detail = problemsI18n.map((item, index) => wireLocal(item, problems[index]!, 'ko')).join(' ');
    const detailEn = problemsI18n.map((item, index) => wireLocal(item, problems[index]!, 'en')).join(' ');
    // As in write-run.ts blockedArgs, pass detailEn via a variable because the Korean table type omits it.
    const blockedArgs = { detail: clipText(detail, WRITE_BLOCKED_MAX), detailEn: clipText(detailEn, WRITE_BLOCKED_MAX) };
    blockedI18n = wire('wireWork.deleg.capture.snapshotBlocked', blockedArgs);
  }
  return { files, ...(problems.length ? { blocked: clipText(`${problems.join(' ')} 적용할 수 없습니다.`, WRITE_BLOCKED_MAX) } : {}), ...(blockedI18n ? { blockedI18n } : {}), ...(ignoredNew.length ? { ignoredNew } : {}) };
}

/** Total line count */
export function lineTotals(files: DelegationFileChange[] | undefined): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const file of files ?? []) { added += file.added ?? 0; removed += file.removed ?? 0; }
  return { added, removed };
}

// ---- Read current originals and decide whether to apply ----

function comparisonProblem(current: Awaited<ReturnType<typeof snapshotCompareNative>>, path: string) {
  if (current.error) {
    const detail = reasonOf(writeIoError(current.error, current.kind === 3 ? 'readlink' : current.kind ? 'open' : 'lstat', path));
    return { reason: `읽지 못했습니다. ${detail}`, reasonI18n: wire('wireWork.deleg.item.unreadable', { detail }) };
  }
  switch (current.kind) {
    case 4: return { reason: '경로 안에 링크나 파일이 있습니다.', reasonI18n: wire('wireWork.deleg.item.pathBlocked') };
    case 5: return { reason: '같은 이름의 폴더가 있습니다.', reasonI18n: wire('wireWork.deleg.item.folderSameName') };
    case 6: return { reason: '일반 파일이 아닙니다.', reasonI18n: wire('wireWork.deleg.item.notRegularFile') };
  }
}

const digestOfSnapshot = (file: SnapshotFile | undefined) => file ? `${file.kind}:${sha(file.bytes)}` : 'none';

export interface JudgeInput {
  vault: CheckpointVault;
  /** Original root (write.root) */
  root: string;
  /** Original baseline snapshot */
  base: CheckpointRecord;
  after: CheckpointRecord;
  attempt: DelegationAttempt;
  skipConflicts: boolean;
}

// Keep immutable snapshots for one decision only. A key without a value means the file is absent from the snapshot.
// A missing key requires individual lookup because the batch limit was exceeded.
type AttemptFiles = Map<string, SnapshotFile | undefined>;
async function readAttemptFiles(vault: CheckpointVault, id: string, paths: string[]): Promise<AttemptFiles> {
  const tree = await vault.listTree(id, undefined, true, undefined, paths);
  const entries: BlobRequest[] = [];
  const files: AttemptFiles = new Map();
  let remaining = 8 * 1024 * 1024;
  for (const path of paths) {
    const entry = tree.get(path);
    if (!entry) { files.set(path, undefined); continue; }
    if (entry.size === undefined || entry.size > remaining) continue;
    remaining -= entry.size;
    entries.push({ path, ...entry, size: entry.size });
  }
  await vault.readBlobs(id, entries, async (path, file) => {
    files.set(path, { kind: file.kind, bytes: file.bytes });
  });
  return files;
}

/**
 * Read each changed original directly. Match baseline for apply or candidate for same. Otherwise report conflict, including links, directories and read failures.
 * version hashes candidate and snapshot IDs, each path's kind and baseline, candidate and current hashes, plus skipConflicts.
 */
export async function judgeAttempt(input: JudgeInput): Promise<{ items: DelegationApplyPreview['items']; version: string; from?: AttemptFiles; to?: AttemptFiles }> {
  const { vault, root, base, after, attempt } = input;
  const items: DelegationApplyPreview['items'] = [];
  const parts: unknown[] = [attempt.id, attempt.startCheckpoint, attempt.afterCheckpoint, base.id, input.skipConflicts];
  const paths = (attempt.files ?? []).filter(file => file.kind !== 'unknown' && snapshotValidNative(file.path)).map(file => file.path);
  const valid = new Set(paths);
  // Query individually for oversized command lines or mixed parent and child paths.
  const names = paths.map(path => path + '/').sort();
  const batch = paths.length > 1 && names.join('').length <= 16_000
    && !names.some((name, index) => index > 0 && name.startsWith(names[index - 1]));
  const [from, to] = batch ? await Promise.all([base.id, after.id].map(id =>
    readAttemptFiles(vault, id, paths).catch(() => undefined))) : [];
  for (const file of attempt.files ?? []) {
    if (file.kind === 'unknown') continue;
    const action = file.kind === 'deleted' ? 'delete' : 'write';
    if (!valid.has(file.path)) { items.push({ path: file.path, action, state: 'conflict', reason: '쓸 수 없는 경로입니다.', reasonI18n: wire('wireWork.deleg.item.unsafePath') }); parts.push([file.path, 'unsafe']); continue; }
    let baseFile: SnapshotFile | undefined;
    let candFile: SnapshotFile | undefined;
    try {
      [baseFile, candFile] = await Promise.all([
        from?.has(file.path) ? from.get(file.path) : vault.readFile(base.id, file.path),
        to?.has(file.path) ? to.get(file.path) : vault.readFile(after.id, file.path),
      ]);
    }
    catch (error) { const inner = wireReason(error); items.push({ path: file.path, action, state: 'conflict', reason: `스냅숏을 읽지 못했습니다. ${reasonOf(error)}`, reasonI18n: wire('wireWork.deleg.item.snapshotUnreadable', { detail: inner.reason, ...{ detailEn: inner.reasonEn } }) }); parts.push([file.path, 'snapshot-error']); continue; }
    const current = await snapshotCompareNative({ root, path: file.path, from: baseFile, to: candFile, preview: true });
    const problem = comparisonProblem(current, join(root, file.path));
    const digest = problem ? `x:${problem.reason}` : current.kind === 0 ? 'none'
      : `${current.kind === 3 ? 'l' : current.kind === 2 ? 'e' : 'f'}:${current.digest}`;
    let state: 'apply' | 'same' | 'conflict';
    let reason: string | undefined;
    // Key for rendering in the UI language. Preserve the original message.
    let reasonI18n: WireText | undefined;
    if (current.code === 30) { state = 'same'; reason = '이미 같습니다.'; reasonI18n = wire('wireWork.deleg.item.same'); }
    else if (current.code === 0) state = 'apply';
    else if (problem) { state = 'conflict'; ({ reason, reasonI18n } = problem); }
    else { state = 'conflict'; reason = '위임을 맡긴 뒤 원래 폴더에서 바뀌었습니다.'; reasonI18n = wire('wireWork.deleg.item.changedSince'); }
    items.push({ path: file.path, action, state, ...(reason ? { reason } : {}), ...(reason && reasonI18n ? { reasonI18n } : {}) });
    parts.push([file.path, file.kind, state, digestOfSnapshot(baseFile), digestOfSnapshot(candFile), digest]);
  }
  return { items, version: sha(JSON.stringify(parts)), from, to };
}

export function previewOf(items: DelegationApplyPreview['items'], version: string, blocked?: string): DelegationApplyPreview {
  const apply = items.filter(item => item.state === 'apply');
  return { version, items, write: apply.filter(item => item.action === 'write').length, remove: apply.filter(item => item.action === 'delete').length,
    same: items.filter(item => item.state === 'same').length, conflicts: items.filter(item => item.state === 'conflict').length, ...(blocked ? { blocked } : {}) };
}

// ---- Three-way merge for main and automatic application ----

const MERGE_FILE_MAX = 2 * 1024 * 1024;
const MERGE_TRIES_MAX = 200;
const textKind = (kind: string | undefined): kind is 'file' | 'exec' => kind === 'file' || kind === 'exec';

/**
 * Use git merge-file for conflicting writes only if baseline, candidate and current versions are regular text files (present, no links, at most 2 MB each, no NUL).
 * Return only clean merges by path with previous content from and new content to. Skip individual overlaps, errors and exceptions. Try up to 200 files sequentially.
 */
export async function mergeConflicts(input: { vault: CheckpointVault; root: string; base: CheckpointRecord; after: CheckpointRecord; items: DelegationApplyPreview['items'] }):
  Promise<Map<string, { from: SnapshotFile; to: SnapshotFile }>> {
  const merged = new Map<string, { from: SnapshotFile; to: SnapshotFile }>();
  let tries = 0;
  for (const item of input.items) {
    if (item.state !== 'conflict' || item.action !== 'write') continue;
    if (!snapshotValidNative(item.path)) continue;
    if (tries >= MERGE_TRIES_MAX) break;
    tries += 1;
    let dir: string | undefined;
    try {
      const [base, cand] = await Promise.all([input.vault.readFile(input.base.id, item.path), input.vault.readFile(input.after.id, item.path)]);
      if (!base || !cand || !textKind(base.kind) || !textKind(cand.kind)) continue;
      const read = await snapshotCompareNative({ root: input.root, path: item.path, mergeLimit: MERGE_FILE_MAX });
      if (read.code !== 0) continue;
      const current: SnapshotFile = { kind: read.kind === 2 ? 'exec' : 'file', bytes: read.data };
      const sides = [current.bytes, base.bytes, cand.bytes];
      if (sides.some(bytes => bytes.length > MERGE_FILE_MAX || bytes.includes(0))) continue;
      dir = await mkdtemp(join(tmpdir(), 'lair-merge-'));
      await Promise.all([writeFile(join(dir, 'cur'), current.bytes), writeFile(join(dir, 'base'), base.bytes), writeFile(join(dir, 'cand'), cand.bytes)]);
      const run = await gitRunBytes(dir, ['merge-file', '-p', '--', 'cur', 'base', 'cand'], { timeoutMs: 10_000, limit: 8 * 1024 * 1024 });
      if (run.code !== 0 || run.timedOut || run.overflow) continue;
      merged.set(item.path, { from: { kind: current.kind, bytes: current.bytes }, to: { kind: cand.kind !== base.kind ? cand.kind : current.kind, bytes: run.stdout } });
    } catch { /* Skip only this file's merge. */ }
    finally { if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined); }
  }
  return merged;
}

/**
 * Conflicts already incorporated into the original require a clean mergeConflicts result identical to the current bytes and file kind (file/exec).
 * Verify older candidates without applying them to current code. Exclude deletions, links, read failures and unmergeable files.
 */
export async function containedConflicts(input: { vault: CheckpointVault; root: string; base: CheckpointRecord; after: CheckpointRecord; items: DelegationApplyPreview['items'] }): Promise<Set<string>> {
  const merged = await mergeConflicts(input);
  const contained = new Set<string>();
  for (const [path, pair] of merged) if (pair.to.kind === pair.from.kind && pair.to.bytes.equals(pair.from.bytes)) contained.add(path);
  return contained;
}

// ---- Apply and undo ----

export interface ChangeDeps {
  vault: CheckpointVault;
  root: string;
  /** Save the operation record, overwriting the same ID. Throw on failure. */
  persist(op: DelegationApplyOp): void;
  /** Original root snapshot before or after the operation */
  snapshot(phase: 'before' | 'after', opId: string): Promise<SnapshotResult>;
}

/** Recheck immediately before each write or deletion. Proceed on from and skip as completed on to. A missing checkpoint ID means absence. */
export interface ChangeStep { fromId?: string; toId?: string; /** For merge undo, require a regular file with this hash when supplied. */ fromSha?: string; /** Compare this kind alongside fromSha when present, otherwise compare content only. */ fromKind?: 'file' | 'exec'; /** For merge steps use supplied content for final checks and writes in place of fromId and toId snapshots. */ from?: SnapshotFile; to?: SnapshotFile }

const BATCH = 10;

async function snapshotFile(vault: CheckpointVault, id: string | undefined, path: string): Promise<SnapshotFile | undefined> {
  return id ? vault.readFile(id, path) : undefined;
}

/**
 * Execute op with pending/skipped files and matching ordered steps. Save preparing, take a before snapshot (never write on failure), then save writing.
 * Recheck each file immediately before writing or deleting and record it. Take an after snapshot then set done/partial/failed. Delete only paths with content in the before snapshot.
 * If the after snapshot or final save fails, stage cannot become done and saved is false. The caller keeps the copy.
 */
export async function runChange(deps: ChangeDeps, op: DelegationApplyOp, steps: Array<ChangeStep | undefined>): Promise<{ op: DelegationApplyOp; saved: boolean }> {
  const { vault, root } = deps;
  const tryPersist = (): boolean => { try { deps.persist(op); return true; } catch { return false; } };
  const fail = (error: string): { op: DelegationApplyOp; saved: boolean } => {
    op.stage = 'failed';
    op.error = error;
    op.completedAt = new Date().toISOString();
    return { op, saved: tryPersist() };
  };
  try { deps.persist(op); } catch (error) { op.stage = 'failed'; op.error = `작업 기록을 저장하지 못해 쓰지 않았습니다. ${reasonOf(error)}`; return { op, saved: false }; }
  const before = await deps.snapshot('before', op.id);
  if (!before.ok) {
    const why = before.reasonI18n ? wireReason(new WireError(before.reasonI18n, before.reason)) : { reason: before.reason, reasonEn: before.reason };
    op.errorI18n = wire('wireWork.deleg.change.beforeSnapshot', why);
    return fail(wireLocal(op.errorI18n, before.reason, 'ko'));
  }
  op.beforeCheckpoint = before.record.id;
  op.stage = 'writing';
  try { deps.persist(op); } catch (error) { return fail(`작업 기록을 저장하지 못해 쓰지 않았습니다. ${reasonOf(error)}`); }

  let touched = 0;
  for (let index = 0; index < op.files.length; index += 1) {
    const file = op.files[index];
    const step = steps[index];
    if (file.result !== 'pending' || !step) continue;
    try {
      const [from, to] = await Promise.all([step.from ?? snapshotFile(vault, step.fromId, file.path), step.to ?? snapshotFile(vault, step.toId, file.path)]);
      const backup = to ? undefined : await vault.readFile(before.record.id, file.path);
      const result = await snapshotWriteNative({
        root, path: file.path, guarded: true, from, to, fromSha: step.fromSha, fromKind: step.fromKind, backed: Boolean(backup),
      });
      switch (result.code) {
        case 34: file.result = 'failed'; file.reason = '쓸 수 없는 경로입니다.'; file.reasonI18n = wire('wireWork.deleg.item.unsafePath'); continue;
        case 30: file.result = 'skipped'; file.reason = '이미 같아 건너뜁니다.'; file.reasonI18n = wire('wireWork.deleg.change.skipSame'); file.skip = 'same'; break;
        case 31: file.result = 'skipped'; file.reason = '직전에 원래 폴더에서 바뀌어 건너뜁니다.'; file.reasonI18n = wire('wireWork.deleg.change.skipChanged'); break;
        case 32: file.result = 'skipped'; file.reason = '앞 스냅숏에 내용이 없어 지우지 않음.'; file.reasonI18n = wire('wireWork.deleg.change.skipDeleteNoBefore'); break;
        case 33: file.result = 'deleted'; break;
        default: {
          if (!to) throw writeIoError(result.code, 'unlink', join(root, file.path));
          const reason = snapshotReason(result, file.path);
          if (reason) { file.result = 'failed'; file.reason = reason.text; file.reasonI18n = reason.i18n; } else file.result = 'written';
        }
      }
    } catch (error) { file.result = 'failed'; file.reason = reasonOf(error); const i18n = wireOf(error); if (i18n) file.reasonI18n = i18n; }
    touched += 1;
    if (touched % BATCH === 0) tryPersist();
  }
  tryPersist();

  const after = await deps.snapshot('after', op.id);
  const wrote = op.files.some(file => file.result === 'written' || file.result === 'deleted');
  // For files without steps count only recorded failures as unmet. Exclude conflicts skipped by the apply plan.
  const unmet = op.files.some((file, index) => steps[index] ? file.result !== 'written' && file.result !== 'deleted' && !(file.result === 'skipped' && file.skip === 'same') : file.result === 'failed');
  op.completedAt = new Date().toISOString();
  if (!after.ok) {
    op.stage = wrote ? 'partial' : 'failed';
    const why = after.reasonI18n ? wireReason(new WireError(after.reasonI18n, after.reason)) : { reason: after.reason, reasonEn: after.reason };
    op.errorI18n = wire('wireWork.deleg.change.afterSnapshot', why);
    op.error = wireLocal(op.errorI18n, after.reason, 'ko');
    return { op, saved: tryPersist() };
  }
  op.afterCheckpoint = after.record.id;
  op.stage = !unmet ? 'done' : wrote ? 'partial' : 'failed';
  try { deps.persist(op); } catch (error) { op.error = `작업 기록을 저장하지 못했습니다. ${reasonOf(error)}`; return { op, saved: false }; }
  return { op, saved: true };
}

/** Rejection for apply, discard or preview with message and translation key messageI18n matching response fields. */
export interface ChangeRefusal { message: string; messageI18n?: WireText }
/** Fixed apply rejection messages paired with translation keys. Callers pass the pair directly without deriving keys from text. */
export const CHANGE_REFUSED = {
  reapFailed: { message: /* i18n-keep: fallback for older UIs and engines, current UI uses messageI18n */ '작업자를 끝낸 뒤 남은 프로세스가 있거나 정리를 확인하지 못해 적용할 수 없습니다.', messageI18n: wire('wireWork.change.reapFailed') },
  opsFull: { message: '적용 시도가 너무 많습니다. 모두 버리거나 원래 폴더를 정리한 뒤 다시 하세요.', messageI18n: wire('wireWork.change.opsFull') },
  busy: { message: '이 위임의 다른 작업이 진행 중입니다.', messageI18n: wire('wireWork.change.busy') },
  noSnapshotRecord: { message: '후보의 스냅숏 기록이 없습니다.', messageI18n: wire('wireWork.change.noSnapshotRecord') },
  snapshotPruned: { message: '보존 한도가 지나 스냅숏이 지워졌습니다.', messageI18n: wire('wireWork.change.snapshotPruned') },
  alreadyApplied: { message: '이미 한 후보를 적용했습니다.', messageI18n: wire('wireWork.change.alreadyApplied') },
  alreadyDiscarded: { message: '이미 모두 버렸습니다.', messageI18n: wire('wireWork.change.alreadyDiscarded') },
  runningApply: { message: '아직 도는 후보가 있습니다. 끝난 뒤 적용하세요.', messageI18n: wire('wireWork.change.runningApply') },
  noFileList: { message: '바뀐 파일 목록을 얻지 못해 적용할 수 없습니다.', messageI18n: wire('wireWork.change.noFileList') },
  noChangedFiles: { message: '바뀐 파일이 없습니다.', messageI18n: wire('wireWork.change.noChangedFiles') },
} as const satisfies Record<string, ChangeRefusal>;

/** Apply records and steps. Execute only apply and mark same and conflicts skipped. from is baseline and to is candidate result (absent for deletion). */
export function applyPlan({ items, from, to }: Awaited<ReturnType<typeof judgeAttempt>>, baseId: string, afterId: string, merged?: Map<string, { from: SnapshotFile; to: SnapshotFile }>): { files: DelegationApplyOp['files']; steps: Array<ChangeStep | undefined> } {
  const files: DelegationApplyOp['files'] = [];
  const steps: Array<ChangeStep | undefined> = [];
  for (const item of items) {
    const joined = item.state === 'conflict' && item.action === 'write' ? merged?.get(item.path) : undefined;
    if (joined) {
      files.push({ path: item.path, action: 'write', result: 'pending', merged: true, writtenSha: sha(joined.to.bytes), writtenKind: joined.to.kind === 'exec' ? 'exec' : 'file' });
      steps.push({ from: joined.from, to: joined.to });
    } else if (item.state === 'apply') {
      files.push({ path: item.path, action: item.action, result: 'pending' });
      const step: ChangeStep = from?.has(item.path) ? { from: from.get(item.path) } : { fromId: baseId };
      if (item.action === 'write') {
        if (to?.has(item.path)) step.to = to.get(item.path);
        else step.toId = afterId;
      }
      steps.push(step);
    } else {
      const reasonI18n = item.state === 'same' ? wire('wireWork.deleg.change.skipSame')
        : item.reason && item.reasonI18n ? wire('wireWork.deleg.change.skipConflict', { reason: wireLocal(item.reasonI18n, item.reason, 'ko'), ...{ reasonEn: wireLocal(item.reasonI18n, item.reason, 'en') } }) : undefined;
      files.push({ path: item.path, action: item.action, result: 'skipped', reason: item.state === 'same' ? '이미 같아 건너뜁니다.' : `충돌로 건너뜁니다. ${item.reason ?? ''}`.trim(), ...(reasonI18n ? { reasonI18n } : {}), skip: item.state === 'same' ? 'same' : 'conflict' });
      steps.push(undefined);
    }
  }
  return { files, steps };
}

export { undoSources } from '../logic/write-undo';
/** Even released candidates must remain restorable while session deletion can be undone. */
export function delegationProtectedCheckpoints(sessions: Iterable<Session>, undo: { session: Session; until: number } | null): string[] {
  const ids: string[] = [];
  for (const session of sessions) for (const item of session.delegations ?? []) ids.push(...referencedCheckpoints(item));
  if (undo && Date.now() < undo.until) {
    for (const { write } of undo.session.delegations ?? []) ids.push(...referencedCheckpoints({ write }));
  }
  return ids;
}

export { placeDir, referencedCheckpoints } from './delegation-retention';

type PathBound = { beforeId: string; attemptId: string; result: 'written' | 'deleted'; /** Last written snapshot ID, absent for deletion or merged writes */ afterId?: string; merged: boolean; /** SHA-256 of merged content, absent in older records */ writtenSha?: string; /** Merged file kind, absent in older records */ writtenKind?: 'file' | 'exec' };

/** Track the first pre-apply snapshot and last candidate and result per path. Use the candidate result snapshot for writes, nothing for deletions and writtenSha instead of a snapshot for merged writes. */
function pathBounds(sources: DelegationApplyOp[], baseId: string, afterOf: (attemptId: string) => string | undefined): Map<string, PathBound> {
  const bounds = new Map<string, PathBound>();
  for (const op of sources) for (const file of op.files) {
    if (file.result !== 'written' && file.result !== 'deleted') continue;
    const merged = file.result === 'written' && file.merged === true;
    const afterId = file.result === 'deleted' || merged ? undefined : afterOf(op.attemptId);
    bounds.set(file.path, { beforeId: bounds.get(file.path)?.beforeId ?? op.beforeCheckpoint ?? baseId, attemptId: op.attemptId, result: file.result, merged, ...(afterId ? { afterId } : {}),
      ...(merged && file.writtenSha ? { writtenSha: file.writtenSha } : {}), ...(merged && file.writtenKind ? { writtenKind: file.writtenKind } : {}) });
  }
  return bounds;
}

/**
 * Build undo records and steps for all paths written or deleted by undoSources. If current content matches the candidate result (absent for deletion), restore the first pre-apply content or delete if originally absent.
 * Skip mismatches during execution. Record paths without a verifiable candidate result as skipped.
 */
export async function undoPlan(vault: CheckpointVault, sources: DelegationApplyOp[], baseId: string, afterOf: (attemptId: string) => string | undefined): Promise<{ files: DelegationApplyOp['files']; steps: Array<ChangeStep | undefined> }> {
  const files: DelegationApplyOp['files'] = [];
  const steps: Array<ChangeStep | undefined> = [];
  for (const [path, bound] of pathBounds(sources, baseId, afterOf)) {
    const afterId = bound.afterId;
    if (bound.merged && !bound.writtenSha) {
      files.push({ path, action: 'write', result: 'failed', reason: '병합해 쓴 내용을 확인할 수 없어 되돌리지 못했습니다.', reasonI18n: wire('wireWork.deleg.change.undoMergedUnknown') });
      steps.push(undefined);
      continue;
    }
    if (bound.result === 'written' && !bound.merged && !afterId) {
      files.push({ path, action: 'write', result: 'skipped', reason: '후보 결과를 찾지 못해 건너뜁니다.', reasonI18n: wire('wireWork.deleg.change.skipResultMissing') });
      steps.push(undefined);
      continue;
    }
    let existedBefore: boolean;
    try { existedBefore = Boolean(await vault.readFile(bound.beforeId, path)); }
    catch (error) { files.push({ path, action: 'write', result: 'failed', reason: `적용 앞 내용을 읽지 못했습니다. ${reasonOf(error)}`, reasonI18n: wire('wireWork.deleg.change.beforeReadFailed', wireReason(error)) }); steps.push(undefined); continue; }
    files.push({ path, action: existedBefore ? 'write' : 'delete', result: 'pending' });
    steps.push({ ...(bound.result === 'written' ? bound.merged ? { fromSha: bound.writtenSha, ...(bound.writtenKind ? { fromKind: bound.writtenKind } : {}) } : { fromId: afterId } : {}), ...(existedBefore ? { toId: bound.beforeId } : {}) });
  }
  return { files, steps };
}

/** Is there an apply operation to undo? */
export const undoable = (write: Pick<DelegationWrite, 'ops' | 'undoExpiredAt'>): boolean => undoSources(write).length > 0;

/**
 * Reconcile pending files after app shutdown interrupted an operation. Mark matches to intended content written/deleted, matches to prior content skipped and others failed.
 * Apply targets the candidate result (absent for deletion) from the prior snapshot. Undo targets the first pre-write content from the candidate result. sources lists the applies being undone.
 * If stopped before writing (wasWriting false), mark all skipped. Return true on change.
 */
export async function reconcileInterrupted(deps: { vault: CheckpointVault; root: string; baseId: string; afterOf: (attemptId: string) => string | undefined },
  op: DelegationApplyOp, wasWriting: boolean, sources: DelegationApplyOp[]): Promise<boolean> {
  let changed = false;
  const bounds = op.kind === 'undo' ? pathBounds(sources, deps.baseId, deps.afterOf) : undefined;
  for (const file of op.files) {
    if (file.result !== 'pending') continue;
    changed = true;
    if (!wasWriting) { file.result = 'skipped'; file.reason = '쓰기 전에 중단'; file.reasonI18n = wire('wireWork.deleg.recover.notWritten'); continue; }
    if (!snapshotValidNative(file.path)) { file.result = 'failed'; file.reason = '쓸 수 없는 경로입니다.'; file.reasonI18n = wire('wireWork.deleg.item.unsafePath'); continue; }
    try {
      let intended: SnapshotFile | undefined;
      let original: SnapshotFile | undefined;
      let originalSha: string | undefined;
      let originalKind: 'file' | 'exec' | undefined;
      if (op.kind === 'apply' && file.merged) {
        // Intended merged content has no snapshot. Matching prior content means no write, otherwise the outcome is unknown.
        if (!op.beforeCheckpoint) throw new WireError(wire('wireWork.deleg.recover.beforeMissing'), '적용 앞 스냅숏이 없습니다.');
        let before: SnapshotFile | undefined;
        let failure: { error: unknown } | undefined;
        try { before = await deps.vault.readFile(op.beforeCheckpoint, file.path); }
        catch (error) { failure = { error }; }
        const now = await snapshotCompareNative({ root: deps.root, path: file.path, to: before,
          fromSha: file.writtenSha, fromKind: file.writtenKind, preferSha: true });
        if (file.writtenSha && now.code === 0) { file.result = 'written'; file.reason = '재시작 때 확인'; file.reasonI18n = wire('wireWork.deleg.recover.confirmed'); continue; }
        if (failure) throw failure.error;
        if (now.code === 30) { file.result = 'skipped'; file.reason = '쓰기 전에 중단'; file.reasonI18n = wire('wireWork.deleg.recover.notWritten'); }
        else { file.result = 'failed'; file.reason = '중단 뒤 내용이 달라 확인 못 함'; file.reasonI18n = wire('wireWork.deleg.recover.differs'); }
        continue;
      }
      if (op.kind === 'apply') {
        const afterId = deps.afterOf(op.attemptId);
        if (file.action === 'write' && !afterId) throw new WireError(wire('wireWork.deleg.recover.resultMissing'), '후보 결과를 찾지 못했습니다.');
        if (!op.beforeCheckpoint) throw new WireError(wire('wireWork.deleg.recover.beforeMissing'), '적용 앞 스냅숏이 없습니다.');
        intended = file.action === 'write' && afterId ? await deps.vault.readFile(afterId, file.path) : undefined;
        original = await deps.vault.readFile(op.beforeCheckpoint, file.path);
      } else {
        const bound = bounds?.get(file.path);
        if (!bound) throw new WireError(wire('wireWork.deleg.recover.applyMissing'), '되돌릴 적용 기록을 찾지 못했습니다.');
        intended = file.action === 'write' ? await deps.vault.readFile(bound.beforeId, file.path) : undefined;
        if (bound.merged) { originalSha = bound.writtenSha; originalKind = bound.writtenKind; }
        else original = bound.result === 'written' && bound.afterId ? await deps.vault.readFile(bound.afterId, file.path) : undefined;
      }
      const current = await snapshotCompareNative({ root: deps.root, path: file.path, to: intended,
        from: original, fromSha: originalSha, fromKind: originalKind });
      if (current.code === 30) { file.result = file.action === 'delete' ? 'deleted' : 'written'; file.reason = '재시작 때 확인'; file.reasonI18n = wire('wireWork.deleg.recover.confirmed'); }
      else if (current.code === 0) { file.result = 'skipped'; file.reason = '쓰기 전에 중단'; file.reasonI18n = wire('wireWork.deleg.recover.notWritten'); }
      else { file.result = 'failed'; file.reason = '중단 뒤 내용이 달라 확인 못 함'; file.reasonI18n = wire('wireWork.deleg.recover.differs'); }
    } catch (error) {
      file.result = 'failed';
      file.reason = `중단 뒤 내용을 확인하지 못했습니다. ${reasonOf(error)}`;
      const reasons = wireReason(error);
      file.reasonI18n = wire('wireWork.deleg.recover.inspectFailed', reasons);
    }
  }
  return changed;
}

/** Expire only per-delegation undo six hours after completion and confirmed release, even for recent turns. Keep snapshot IDs in records under normal retention rules. */
export async function expireDelegationUndo(dataDir: string, sessions: ReadonlyMap<string, Session>, recent: (sessionId: string) => string[], persist: (session: Session) => void, changed: () => void): Promise<void> {
  for (const session of sessions.values()) {
    if (session.temporary) continue;
    // Read the turns only for a delegation that is ready to expire.
    let turns: Set<string> | undefined;
    const known = (id: string) => (turns ??= new Set(session.turns.map(turn => turn.id))).has(id);
    const expired: Array<{ item: Delegation; before: string }> = [];
    for (const item of session.delegations ?? []) {
      const write = item.write;
      if (!write || write.undoExpiredAt || !write.attempts.length) continue;
      // Siblings failing before copy creation lack release records. Check that their directories are absent too.
      const released = (attempt: DelegationAttempt) => releasedCheckpointAttempt(item, attempt, Date.now(), RELEASED_HOLD_MS)
        || Boolean(write.outcome && settledWrite(item, Date.now(), RELEASED_HOLD_MS)
          && ['failed', 'stopped', 'timeout'].includes(attempt.status) && !attempt.place && !attempt.placeRemoved
          && !attempt.workerStarted && !attempt.startCheckpoint && !attempt.afterCheckpoint && !attempt.files?.length && !attempt.ignoredNew?.length
          && Date.parse(attempt.completedAt ?? '') <= Date.now() - RELEASED_HOLD_MS);
      if (!write.attempts.every(released) || (item.direct?.requestId !== item.turnId && !known(item.turnId))) continue;
      const before = JSON.stringify(write);
      let missing = true;
      for (const attempt of write.attempts) {
        const parts = [item.id, attempt.id];
        if (write.root === join(placesRoot(dataDir), ...parts)) { missing = false; break; }
        if (parts.some(part => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(part))) { missing = false; break; }
        for (const dir of [placesRoot(dataDir), join(placesRoot(dataDir), item.id), join(placesRoot(dataDir), ...parts)]) {
          try {
            const info = await lstat(dir);
            if (!info.isDirectory() || info.isSymbolicLink() || dir === join(placesRoot(dataDir), ...parts)) { missing = false; break; }
          } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { missing = false; break; } }
        }
        if (!missing) break;
      }
      // Preserve if completion status changed during file lookup.
      if (missing && write.attempts.every(released))
        expired.push({ item, before });
    }
    if (sessions.get(session.id) !== session) continue;
    const ready = expired.filter(({ item, before }) => session.delegations?.includes(item) && JSON.stringify(item.write) === before);
    if (ready.length) {
      const at = new Date().toISOString();
      const ids = new Set(ready.map(({ item }) => item.id));
      // Leave originals untouched until save succeeds and preserve lazy reads of past replies.
      const delegations = session.delegations?.map(item => ids.has(item.id) && item.write
        ? { ...item, write: { ...item.write, undoExpiredAt: at } }
        : item);
      persist(copySession(session, { delegations }));
      for (const { item } of ready) item.write!.undoExpiredAt = at;
      changed();
    }
  }
}

/** Retention period for copies of results neither applied nor discarded */
export const UNAPPLIED_HOLD_MS = 7 * 24 * 60 * 60_000;

/**
 * Remove only unresolved copies after seven days. Allow seven more days from the latest apply attempt for conflicts or partial application since merging uses the copy. Checkpoints still allow application.
 * Keep copies with missing checkpoints, blocks, missing file lists or new ignored files because they may hold the only results.
 * Record deletion only after success. Retry failures such as locked files next cycle.
 */
async function expireUnapplied(dataDir: string, sessionId: string, item: Delegation, write: DelegationWrite,
  mutate: (sessionId: string, delegationId: string, change: (write: DelegationWrite, item: Delegation) => void) => void,
  checkpointKept: (id: string) => boolean, now: number): Promise<void> {
  if (item.mainApply?.state === 'scheduled' || Date.parse(item.mainApply?.at ?? '') > now - UNAPPLIED_HOLD_MS || !settledWrite(item, now, UNAPPLIED_HOLD_MS)) return;
  for (const attempt of write.attempts) {
    const place = attempt.place;
    if (!place || !(Date.parse(attempt.completedAt ?? '') <= now - UNAPPLIED_HOLD_MS)) continue;
    if (attempt.blocked || attempt.filesError || !attempt.files || attempt.ignoredNew?.length) continue;
    const ids = [write.baseCheckpoint, attempt.startCheckpoint, attempt.afterCheckpoint];
    if (!ids.every(id => id !== undefined && checkpointKept(id))) continue;
    await removePlace(dataDir, place, write.root);
    mutate(sessionId, item.id, target => {
      const found = target.attempts.find(candidate => candidate.id === attempt.id);
      if (!found?.place) return;
      found.placeRemoved = { at: new Date(now).toISOString(), reason: 'expired' };
      delete found.place;
    });
  }
}

/** Reclaim copies interrupted between confirmed apply or discard and recorded release. Keep the seven-day window for copies retained for conflicts. */
export async function expireKeptPlaces(dataDir: string, sessions: ReadonlyMap<string, Session>, locks: Set<string>,
  mutate: (sessionId: string, delegationId: string, change: (write: DelegationWrite, item: Delegation) => void) => void,
  checkpointKept: (id: string) => boolean, now = Date.now()): Promise<void> {
  for (const session of sessions.values()) {
    for (const item of session.delegations ?? []) {
      const write = item.write;
      const outcome = write?.outcome;
      if (!write || locks.has(item.id) || !write.attempts.some(attempt => attempt.place)
        || sessions.get(session.id) !== session || !session.delegations?.includes(item)) continue;
      if (!outcome) {
        locks.add(item.id);
        try { await expireUnapplied(dataDir, session.id, item, write, mutate, checkpointKept, now); }
        catch (error) { logLine('backend', `expire unapplied place failed: ${error}`); }
        finally { locks.delete(item.id); }
        continue;
      }
      const applied = outcome.kind === 'applied' ? write.ops?.find(op => op.id === outcome.opId) : undefined;
      if (outcome.kind === 'applied' && applied?.stage !== 'done') continue;
      const hold = applied?.files.some(file => file.skip === 'conflict') ? 7 * 24 * 60 * 60_000 : RELEASED_HOLD_MS;
      if (!settledWrite(item, now, hold) || write.attempts.some(a => a.place && !(Date.parse(a.completedAt ?? '') <= now - hold))) continue;
      locks.add(item.id);
      try {
        const places = write.attempts.flatMap(attempt => attempt.place ? [attempt.place] : []);
        const at = new Date(now).toISOString();
        mutate(session.id, item.id, target => {
          for (const attempt of target.attempts) if (attempt.place) {
            attempt.placeRemoved = { at, reason: outcome.kind };
            delete attempt.place;
          }
        });
        for (const place of places) await removePlace(dataDir, place, write.root);
      } catch (error) { logLine('backend', `expire place failed: ${error}`); }
      finally { locks.delete(item.id); }
    }
  }
}

// ---- Status helpers ----

const LIVE = new Set<string>(['preparing', 'running']);
export const attemptLive = (attempt: Pick<DelegationAttempt, 'status'>) => LIVE.has(attempt.status);
/** Actual candidate account. Prefer its recorded account and fall back to the delegation account only for older records without transfers. */
export const attemptAccount = (item: Pick<Delegation, 'account'>, attempt: Pick<DelegationAttempt, 'account' | 'priorUsage' | 'defaultAccount'>): { id: string; name: string } | undefined =>
  attempt.account ?? (attempt.defaultAccount || attempt.priorUsage?.length ? undefined : item.account);
/** Does the candidate have applicable changes? Require successful completion, no block or file list error and changed files. Automatic application, guidance and follow-up checks share this test. */
export function applicableCandidate(attempt: Pick<DelegationAttempt, 'status' | 'blocked' | 'filesError' | 'files' | 'reapFailed'>): boolean {
  return attempt.status === 'completed' && !attempt.blocked && !attempt.reapFailed && !attempt.filesError && Boolean(attempt.files?.length);
}

/** Static reason application is unavailable, excluding conflicts and concurrent runs, or undefined. Cleanup failures block even if blocked was cleared. */
export function applyProblem(item: Delegation, write: DelegationWrite, attempt: DelegationAttempt): ChangeRefusal | undefined {
  if (write.outcome) return write.outcome.kind === 'applied' ? CHANGE_REFUSED.alreadyApplied : CHANGE_REFUSED.alreadyDiscarded;
  if (item.status === 'running' || write.attempts.some(attemptLive)) return CHANGE_REFUSED.runningApply;
  // Check cleanup failure first to send a translation key to the UI because blocked contains text in the session language.
  if (attempt.reapFailed) return CHANGE_REFUSED.reapFailed;
  if (attempt.blocked) return { message: attempt.blocked, ...(attempt.blockedI18n ? { messageI18n: attempt.blockedI18n } : {}) };
  if ((write.ops?.length ?? 0) >= WRITE_OPS_MAX) return CHANGE_REFUSED.opsFull;
  if (!attempt.files || attempt.filesError) return CHANGE_REFUSED.noFileList;
  if (!attempt.files.length) return CHANGE_REFUSED.noChangedFiles;
  return undefined;
}
/** Is this unresolved write delegation awaiting user choice with at least one changed candidate? */
export function writeWaitingPick(item: Delegation): boolean {
  return item.mode === 'write' && Boolean(item.write) && !item.deliveryCanceled && item.applyReview !== 'canceled' && !item.write!.outcome && item.mainApply?.state !== 'done' && item.mainApply?.state !== 'scheduled' && item.write!.attempts.some(attempt => attempt.files?.length);
}
/**
 * Count applicableCandidate matches for completed delegations awaiting application with no resolution or scheduled apply. Return zero otherwise.
 * The waiting filter, attention list and card header share this test. Scan only candidates without disk reads.
 */
export function writeApplyWaiting(item: Delegation): number {
  if (item.mode !== 'write' || !item.write || item.status === 'running' || item.deliveryCanceled || item.applyReview === 'canceled' || item.write.outcome || item.mainApply?.state === 'done' || item.mainApply?.state === 'scheduled') return 0;
  // Exclude copies removed after apply, discard or cleanup failure. Count expired copies because checkpoints still allow application.
  return item.write.attempts.filter(attempt => (attempt.place || attempt.placeRemoved?.reason === 'expired') && applicableCandidate(attempt)).length;
}
/** Active candidates including preparation, counted toward the limit. */
export const liveAttempts = (item: Pick<Delegation, 'write'>) => (item.write?.attempts ?? []).filter(attemptLive).length;

/** Overall status is completed for any success, the common failure if uniform, otherwise failed > timeout > stopped. mapInterrupted treats shutdown recovery as failed. */
export function aggregateStatus(attempts: DelegationAttempt[], mapInterrupted = false): DelegationStatus {
  const states = attempts.map(attempt => (attempt.status === 'preparing' ? 'running' : attempt.status) as DelegationStatus);
  if (states.includes('completed')) return 'completed';
  const unique = new Set(states);
  let status: DelegationStatus;
  if (unique.size === 1) status = states[0];
  else status = unique.has('failed') ? 'failed' : unique.has('timeout') ? 'timeout' : unique.has('stopped') ? 'stopped' : 'interrupted';
  return status === 'interrupted' && mapInterrupted ? 'failed' : status;
}

/**
 * Record one candidate's final status and result for captureAttempt. Return the copy location to remove (removing) or undefined.
 * The caller then saves, notifies and removes the copy in that order.
 */
export function settleAttempt(target: DelegationAttempt, got: { status: DelegationAttempt['status']; error?: string; errorI18n?: WireText; unconfirmed: boolean; afterId?: string;
  files?: DelegationAttempt['files']; filesError?: string; filesErrorI18n?: WireText; blocked?: string; blockedI18n?: WireText; ignoredNew?: string[] }): NonNullable<DelegationAttempt['place']> | undefined {
  const { status, error, errorI18n, unconfirmed, afterId, files, filesError, filesErrorI18n, blocked, blockedI18n, ignoredNew } = got;
  target.status = status;
  target.completedAt = new Date().toISOString();
  if (unconfirmed) target.resultUnknown = true;
  else {
    // Retain pid when the caller marks reapFailed so retention and reassignment checks continue to protect this candidate.
    if (!target.reapFailed) { delete target.pid; delete target.pidStartedAt; }
    delete target.resultUnknown;
  }
  if (error) { target.error = error.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, ''); if (errorI18n) target.errorI18n = errorI18n; else delete target.errorI18n; }
  if (afterId) target.afterCheckpoint = afterId;
  if (files) target.files = files; else delete target.files;
  if (filesError) { target.filesError = filesError; if (filesErrorI18n) target.filesErrorI18n = filesErrorI18n; else delete target.filesErrorI18n; } else { delete target.filesError; delete target.filesErrorI18n; }
  if (blocked) { target.blocked = blocked; if (blockedI18n) target.blockedI18n = blockedI18n; else delete target.blockedI18n; } else { delete target.blocked; delete target.blockedI18n; }
  // Remove a copy immediately for an empty complete change list with no block. Preserve it if new ignored files might contain worker output.
  const empty = Boolean(target.place && files && !files.length && !blocked);
  if (empty && ignoredNew) target.ignoredNew = ignoredNew; else delete target.ignoredNew;
  const removing = empty && !ignoredNew && !unconfirmed && !target.reapFailed && !filesError ? target.place : undefined;
  if (removing) { target.placeRemoved = { at: new Date().toISOString(), reason: 'no-changes' }; delete target.place; }
  return removing;
}

/**
 * Even for one candidate the main agent checks user instructions before applying.
 */
export function settleWriteRecord(item: Delegation, opts: { recovered: boolean; language: InstructionLanguage; diffs: Map<string, string>; omitted: boolean; sessionId?: string }): void {
  const { recovered, language, diffs, omitted, sessionId } = opts;
  item.applyReview = 'main';
  item.status = aggregateStatus(item.write!.attempts, recovered);
  item.completedAt = new Date().toISOString();
  const body = writeResultBody(item, diffs, omitted && !diffs.size, language, recovered ? engineText(SERVICE_ENGINE_TEXT.writeResult, language).recoveredHeadline : undefined,
    item.write!.attempts.some(applicableCandidate) ? { kind: 'pick' } : { kind: 'off', sessionId });
  item.result = body.slice(0, 70_000).replace(/[\uD800-\uDBFF]$/, '');
  if (body.length > 70_000) item.resultTruncated = true;
  const firstFailed = item.write!.attempts.find(attempt => attempt.error);
  const firstError = firstFailed?.error;
  if (item.status === 'failed' || item.status === 'timeout') { if (firstError) { item.error = firstError.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, ''); if (firstFailed.errorI18n) item.errorI18n = firstFailed.errorI18n; else delete item.errorI18n; } }
}

/** Path limit for main apply results. Summarize overflow as a count of additional paths. */
const LIST_MAX = 40;
export const cutPaths = (paths: string[]): string[] => paths.length > LIST_MAX ? [...paths.slice(0, LIST_MAX), `… 외 ${paths.length - LIST_MAX}개`] : paths;

/** Saved result for verification without writing (delegationChange verifyOnly). T supplies localized apply tool text. */
export const verifiedMainDetail = (T: NonNullable<(typeof ENGINE_TEXT.applyTool)['ko']>, attempt: number): string => `${T.resultHead(attempt)} ${T.resultVerified}\n${T.verifiedDetail}`;

/**
 * Build status and detail after main, automatic or user-scheduled application (executeMainApply). A supplies apply tool text and head is the result heading.
 * The service reads and passes the candidate's current copy directory in placeDirNow.
 */
export function mainApplyOutcome(A: NonNullable<(typeof ENGINE_TEXT.applyTool)['ko']>, head: string, preview: DelegationApplyPreview, result: DelegationChangeResult, placeDirNow: string | undefined, language: InstructionLanguage)
  : { state: NonNullable<Delegation['mainApply']>['state']; detail: string; conflicts: number } {
  const files = result.op?.files ?? [];
  const paths = A.pathsLine(cutPaths(files.filter(file => file.result === 'written').map(file => file.path)), cutPaths(files.filter(file => file.result === 'deleted').map(file => file.path)),
    cutPaths(files.filter(file => file.result === 'skipped').map(file => file.path)));
  const left = files.filter(file => file.result === 'skipped' && file.skip === 'conflict').map(file => file.path);
  const mergedPaths = files.filter(file => file.result === 'written' && file.merged).map(file => file.path);
  const conflictOnly = result.outcome === 'nothing' && preview.conflicts > 0;
  const state: NonNullable<Delegation['mainApply']>['state'] = result.outcome === 'applied' ? (left.length ? 'partial' : 'done') : result.outcome === 'nothing' ? (conflictOnly ? 'conflict' : 'done')
    : result.outcome === 'partial' ? 'partial' : result.outcome === 'stale' ? 'stale' : 'failed';
  // Omit undo guidance when nothing was written or deleted. Report verification when all files already matched and only a record was added.
  const wroteAny = files.some(file => file.result === 'written' || file.result === 'deleted');
  const message = wireLocal(result.messageI18n, result.message, language);
  const lead = result.outcome === 'applied' ? (left.length ? A.resultPartial : wroteAny ? A.resultApplied : A.resultVerified) : result.outcome === 'partial' ? A.resultPartial : result.outcome === 'stale' ? A.resultStale
    : result.outcome === 'nothing' ? (conflictOnly ? A.resultConflict : A.resultBlocked(message)) : A.resultFailed;
  const conflictPaths = conflictOnly ? preview.items.filter(entry => entry.state === 'conflict').map(entry => entry.path) : left;
  const detail = `${head} ${lead}\n${message}${files.length ? `\n${paths}` : ''}`
    + `${mergedPaths.length ? `\n${A.mergedLine(cutPaths(mergedPaths))}` : ''}`
    + `${conflictPaths.length ? `\n${A.conflictSkipped(cutPaths(conflictPaths))}\n${placeDirNow ? A.placeKept(placeDirNow) : A.placeGone}` : ''}${wroteAny ? `\n${A.undoNote}` : ''}`;
  return { state, detail, conflicts: conflictPaths.length };
}

/**
 * Startup cleanup sets at the end of recoverWriteDelegations. live holds recorded copies and roots holds original write delegation directories.
 * known covers retained or discarded delegation IDs, released covers copies recorded as deleted and dropped contains malformed delegation IDs rejected by the loader.
 */
export function placeSweepSets(sessions: Iterable<Pick<Session, 'delegations'>>, dropped: Iterable<string>, dataDir: string, now = Date.now()): { live: Set<string>; roots: Set<string>; known: Set<string>; released: Set<string> } {
  const live = new Set<string>();
  const roots = new Set<string>();
  // For IDs retained by any session or rejected as malformed by the loader, remove only copies recorded as deleted.
  const known = new Set<string>(dropped);
  const released = new Set<string>();
  for (const session of sessions) for (const item of session.delegations ?? []) {
    if (!item.write) continue;
    known.add(item.id);
    if (item.write.git) roots.add(item.write.root);
    for (const attempt of item.write.attempts) {
      // Mark finished candidates that never invoked a worker as released because no result needs protection after failed cleanup on preparation failure or stop.
      // A start snapshot indicates running status. The worker may have run before workerStarted or onPid was saved at shutdown. Preserve such copies for recovery.
      if (attempt.place && !attempt.workerStarted && !attempt.startCheckpoint && !attempt.files?.length && !attempt.ignoredNew?.length
        && settledWrite(item, now, RELEASED_HOLD_MS) && Date.parse(attempt.completedAt ?? '') <= now - RELEASED_HOLD_MS) {
        released.add(attempt.place.dir);
        released.add(placeDir(dataDir, item.id, attempt.id));
      } else if (attempt.place) live.add(attempt.place.dir);
      else if (releasedCheckpointAttempt(item, attempt, now, RELEASED_HOLD_MS)) released.add(placeDir(dataDir, item.id, attempt.id));
    }
  }
  return { live, roots, known, released };
}

// ---- Result text ----

/** Choose closing guidance for disabled policy (off), multiple candidates (pick) or automatic application of one candidate (auto). */
export type WriteApplyMode = { kind: 'off'; sessionId?: string } | { kind: 'pick' } | { kind: 'auto'; attempt: number };

/**
 * Send the main agent a body after all candidates finish with each status, engine, model, changed files, block reason, reply and optional unified diff, followed by apply guidance.
 * diffs maps candidate IDs to unified diffs. The caller omits diffs exceeding DIFF_TEXT_LIMIT in total. deliveryBlock guards closing markers to prevent results being read as instructions.
 */
export function writeResultBody(item: Delegation, diffs: ReadonlyMap<string, string>, diffOmitted: boolean, language: InstructionLanguage, headline?: string, applyMode: WriteApplyMode = { kind: 'off' }): string {
  const write = item.write!;
  const W = engineText(SERVICE_ENGINE_TEXT.writeResult, language);
  const lines: string[] = [];
  if (headline) lines.push(headline);
  lines.push(W.head(write.attempts.length, `${originLabel(item.engine!, language)} ${item.model}`));
  for (const attempt of write.attempts) {
    const totals = lineTotals(attempt.files);
    const count = attempt.files?.length ?? 0;
    const status = attempt.status === 'preparing' ? W.preparing : delegationStatusLabels(language)[attempt.status];
    lines.push('', W.attempt(attempt.index, status, `${originLabel(attempt.engine, language)} ${attempt.model}`,
      attempt.files ? (count ? W.filesChanged(count, totals.added, totals.removed)
        : attempt.place && attempt.ignoredNew?.length ? W.filesNoneIgnoredKept(attempt.ignoredNew.length, attempt.place.dir, attempt.ignoredNew.slice(0, 5).join(', '))
        // Display no-changes-ignored for older records that removed copies even with new ignored files.
        : attempt.placeRemoved?.reason === 'no-changes-ignored' ? W.filesNoneIgnored : W.filesNone) : W.filesUnknown));
    // Include the absolute copy path so the main agent can read candidate files even without a diff.
    if (attempt.place) {
      const T = engineText(ENGINE_TEXT.applyTool, language);
      lines.push(applyMode.kind === 'auto' && applyMode.attempt === attempt.index ? T.candidatePlaceAuto(attempt.place.dir) : T.candidatePlace(attempt.place.dir));
    }
    for (const file of (attempt.files ?? []).slice(0, TEXT_FILE_LINES)) {
      lines.push(`  - ${W.kind[file.kind]} ${file.path}${file.added !== undefined || file.removed !== undefined ? ` (+${file.added ?? 0} −${file.removed ?? 0})` : ''}${file.reason ? ` · ${file.reason}` : ''}`);
    }
    if ((attempt.files?.length ?? 0) > TEXT_FILE_LINES) lines.push(W.more(attempt.files!.length - TEXT_FILE_LINES));
    if (attempt.blocked) lines.push(W.blocked(attempt.blocked));
    if (attempt.filesError) lines.push(W.filesError(attempt.filesError));
    if (attempt.error) lines.push(W.error(attempt.error.slice(0, 500).replace(/[\uD800-\uDBFF]$/, '')));
    if (attempt.reply) lines.push(W.reply(attempt.reply.slice(0, TEXT_REPLY_CHARS).replace(/[\uD800-\uDBFF]$/, ''), attempt.reply.length > TEXT_REPLY_CHARS));
    // Mark partial replies from incomplete candidates as incomplete and summarize tool failures in one line using the standard delegation delivery table.
    const D = engineText(ENGINE_TEXT.delivery, language);
    if (attempt.status !== 'completed' && attempt.partialReply?.trim()) lines.push(D.partialBody(attempt.partialReply.slice(0, TEXT_REPLY_CHARS).replace(/[\uD800-\uDBFF]$/, '')));
    if (attempt.toolFailures?.length) {
      lines.push(D.failuresLine(attempt.toolFailures.slice(0, 5).map(entry => `${entry.tool}/${entry.stage}/${entry.kind}: ${entry.message.slice(0, 100).replace(/[\uD800-\uDBFF]$/, '')}`).join(' | ')
        + (attempt.toolFailures.length > 5 ? ` (+${attempt.toolFailures.length - 5})` : '')));
    }
  }
  if (diffs.size) {
    lines.push('', W.diffHead);
    for (const attempt of write.attempts) { const text = diffs.get(attempt.id); if (text) lines.push(W.diffOf(attempt.index), text.trimEnd()); }
  } else if (diffOmitted) lines.push('', W.diffOmitted(DIFF_TEXT_LIMIT.toLocaleString('en-US')));
  const A = engineText(ENGINE_TEXT.applyTool, language);
  // When only new ignored files keep a copy alive, the card has no apply button. Direct users to inspect the copy.
  const keptOnly = !write.attempts.some(attempt => attempt.files?.length) && write.attempts.some(attempt => attempt.place && attempt.ignoredNew?.length);
  // With policy disabled include the actual session ID when known and applicable candidates exist so the AI can use schedule-apply directly.
  const applicable = write.attempts.filter(applicableCandidate).map(attempt => ({ index: attempt.index, id: attempt.id }));
  const offText = keptOnly ? W.keptOnly : applyMode.kind === 'off' && applyMode.sessionId && applicable.length ? W.applyByAction(applyMode.sessionId, item.id, applicable) : W.notApplied;
  lines.push('', applyMode.kind === 'auto' ? A.autoApplied(applyMode.attempt) : applyMode.kind === 'pick' ? A.notAppliedMain : offText);
  return lines.join('\n');
}

/** Write-mode deliveryBlock for the engine. Reuse other delegation marker attributes with only the mode set to write. */
export function writeDeliveryBlock(item: Delegation, task: string, result: string, turnNumber: number, language: InstructionLanguage): string {
  const T = engineText(ENGINE_TEXT.delivery, language);
  const TAG = NO_TRANSLATE.deliveryTag;
  const attrs = [`${T.attrId}="${item.id.slice(0, 8)}"`, `${T.attrTarget}="${originLabel(item.engine!, language)} ${item.model}"`, `${T.attrMode}="${T.modeWrite}"`,
    `${T.attrState}="${T.status[item.status]}"`, `${T.attrTurn}="${deliveryTurnLabel(item, turnNumber, language)}"`].join(' ');
  const body = `${T.taskFirstLine(task.split('\n')[0].slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''))}\n${result || (item.error ?? '')}`.replaceAll(`</${TAG}`, `<\\/${TAG}`);
  return `<${TAG} ${attrs}>\n${body}\n</${TAG}>`;
}

/** Main-agent scheduled apply result with writeDeliveryBlock attributes and apply status in the status field. body is generated by the app. */
export function applyDeliveryBlock(item: Delegation, task: string, body: string, turnNumber: number, language: InstructionLanguage): string {
  const T = engineText(ENGINE_TEXT.delivery, language);
  const A = engineText(ENGINE_TEXT.applyTool, language);
  const TAG = NO_TRANSLATE.deliveryTag;
  const apply = item.mainApply!;
  const attrs = [`${T.attrId}="${item.id.slice(0, 8)}"`, `${T.attrTarget}="${originLabel(item.engine!, language)} ${item.model}"`, `${T.attrMode}="${T.modeWrite}"`,
    `${T.attrState}="${A.state[apply.state]}"`, `${T.attrTurn}="${deliveryTurnLabel(item, turnNumber, language)}"`].join(' ');
  const text = `${T.taskFirstLine(task.split('\n')[0].slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''))}\n${body}`.replaceAll(`</${TAG}`, `<\\/${TAG}`);
  return `<${TAG} ${attrs}>\n${text}\n</${TAG}>`;
}
