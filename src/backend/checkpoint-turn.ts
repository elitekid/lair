// Compare before and after request checkpoints directly and assemble changed files for result cards. checkpoints.ts stores snapshots and Git objects.
import { realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { CheckpointFile, CheckpointRecord, Session, Turn } from '../shared/contracts';
import { isWireText, type WireText } from '../shared/i18n/wire';
import { isBroadRoot } from './broad-scope';
import { beginProbe, pendingProbe, takeRestoreNotice } from './checkpoint-size-policy';
import type { CheckpointVault, FileStamps, VaultRecord } from './checkpoints';
import { excludedAt } from './file-restore';
import { NAME_STATUS_KIND } from './git-changes';
import { holdAbove } from './run-record';
import type { SessionStore } from './store';
import { unreadFacts } from './turn-facts';
import {
  appendConcurrent, checkpointSlot, clearCheckpointChanged, clearCheckpointFiles, concurrentList, markCheckpointBroad, markCheckpointFilesPartial,
  markCheckpointMixed, markConcurrentOverflow, markNoRestorableChanges, publishCheckpointGit, publishCheckpointMissingI18n, setCheckpointChanged,
  setCheckpointFiles, setCheckpointFilesDropped, setCheckpointMissing, setCheckpointRecord, setRestoreNotice,
} from './turn-state';
import { within } from './workspace';

/** One concurrent run history entry matching the request checkpoint's concurrent items. */
export const CONCURRENT_LIMIT = 50;
export type ConcurrentHold = NonNullable<NonNullable<Turn['checkpoint']>['concurrent']>[number];

/**
 * Append peers to the request checkpoint, deduplicating by claim ID and setting concurrentOverflow beyond CONCURRENT_LIMIT.
 * The service reads peers and overflow at each call.
 */
export function mergeConcurrentInto(slot: NonNullable<Turn['checkpoint']>, peers: ReadonlyMap<string, ConcurrentHold> | undefined, overflow: boolean): void {
  if (overflow) markConcurrentOverflow(slot);
  if (!peers?.size) return;
  const list = concurrentList(slot);
  const known = new Set(list.map(item => item.holdId));
  for (const item of peers.values()) {
    if (known.has(item.holdId)) continue;
    if (list.length >= CONCURRENT_LIMIT) { markConcurrentOverflow(slot); break; }
    appendConcurrent(list, { ...item }); known.add(item.holdId);
  }
}

/**
 * Return a record with peers and peersOverflow updated for runs joining during the snapshot, or undefined if unchanged.
 */
export function mergedPeersRecord(record: CheckpointRecord, slot: NonNullable<Turn['checkpoint']>): CheckpointRecord | undefined {
  const latest = [...new Set((slot.concurrent ?? []).map(item => item.sessionId))];
  const known = new Set(record.peers ?? []);
  const wantOverflow = Boolean(slot.concurrentOverflow) && !record.peersOverflow;
  if (!(latest.some(id => !known.has(id)) || wantOverflow)) return undefined;
  const all = [...new Set([...(record.peers ?? []), ...latest])];
  const over = all.length > CONCURRENT_LIMIT || Boolean(slot.concurrentOverflow) || Boolean(record.peersOverflow);
  return { ...record, peers: all.slice(0, CONCURRENT_LIMIT), ...(over ? { peersOverflow: true as const } : {}) };
}

/** Narrow service dependencies for checkpointTurn. Read current values through callbacks on each call. */
export interface CheckpointTurnDeps {
  /** This request's write claim. Skip checkpoints without one. */
  hold: { key: string; kind: string } | undefined;
  /** Does another claim cover the same scope? */
  mixedAt: (key: string) => boolean;
  /** Read concurrent run history and overflow status on each call. */
  concurrent: () => { peers: ReadonlyMap<string, ConcurrentHold> | undefined; overflow: boolean };
  store: Pick<SessionStore, 'readCheckpoint' | 'saveCheckpoint'>;
  vault: Pick<CheckpointVault, 'snapshot' | 'diffDirect' | 'diffNumstat' | 'fileStamps'>;
  gitHead: (dir: string) => Promise<{ head?: string; rel: string } | undefined>;
  /** Handle overwrite failure while letting the request proceed. */
  onSaveFailed: (error: unknown) => void;
}

/** Keep only WireText omission metadata. Limit string arguments to the same 1000 characters as the original text. */
function boundedMeta(meta: unknown): WireText | undefined {
  if (!isWireText(meta)) return undefined;
  if (!meta.args) return { key: meta.key };
  return { key: meta.key, args: Object.fromEntries(Object.entries(meta.args).map(([name, value]) => [name, typeof value === 'string' ? value.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '') : value])) };
}

const pendingStamps = new WeakMap<NonNullable<Turn['checkpoint']>, FileStamps>();

function alreadyNoticed(session: Session, slot: NonNullable<Turn['checkpoint']>): boolean {
  // Count large-folder notices in older records as already shown.
  return session.turns.some(({ checkpoint }) => checkpoint !== slot
    && (checkpoint?.restoreNotice || checkpoint?.beforeMissingI18n?.key === 'wireWork.checkpoint.largeFolder'));
}

/**
 * Capture main request checkpoints after acquiring a claim before engine dispatch and before releasing it. Skip unclaimed requests.
 * On failure or exceeded limits, continue the request and record only the reason on Turn with the first 1000 characters and localization metadata.
 */
export async function checkpointTurn(deps: CheckpointTurnDeps, session: Session, turn: Turn, stage: 'before' | 'after', onTaking?: () => void): Promise<void> {
  // Skip checkpoints for temporary chats.
  if (session.temporary) return;
  const hold = deps.hold;
  if (!hold || hold.kind !== 'request') return;
  const mixed = deps.mixedAt(hold.key);
  const slot = checkpointSlot(turn, { key: hold.key, dir: session.projectPath, ...(session.worktreeId ? { worktreeId: session.worktreeId } : {}) });
  if (mixed) markCheckpointMixed(slot);
  // Append concurrent history by unique claim ID. For the after checkpoint, append again after snapshot completion before releasing the claim.
  const mergeConcurrent = () => { const now = deps.concurrent(); mergeConcurrentInto(slot, now.peers, now.overflow); };
  mergeConcurrent();
  // Skip waiting in the after phase for requests with an existing before snapshot.
  const afterOfSnapshotted = stage === 'after' && !!slot.before;
  if (!afterOfSnapshotted) await pendingProbe(hold.key);
  onTaking?.();
  const endProbe = afterOfSnapshotted ? undefined : beginProbe(hold.key);
  // For Git repositories, record HEAD and the repository-relative path at the before snapshot. Omit them if unavailable, disabling run comparison.
  // Start the HEAD lookup first and run it concurrently with the snapshot.
  // Skip automatic HEAD lookup for broad directory keys to avoid querying home repositories.
  const gitRun = stage === 'before' && !isBroadRoot(hold.key) ? deps.gitHead(session.projectPath).catch(() => undefined) : undefined;
  const stamps: FileStamps = new Map();
  const priorStamps = pendingStamps.get(slot);
  pendingStamps.delete(slot);
  const result = await deps.vault.snapshot({ stamps, key: hold.key, dir: slot.dir, ...(slot.worktreeId ? { worktreeId: slot.worktreeId } : {}),
    sessionId: session.id, turnId: turn.id, stage, ...(slot.mixed ? { mixed: true } : {}),
    ...(slot.concurrent?.length ? { peers: [...new Set(slot.concurrent.map(item => item.sessionId))],
      peerTurns: slot.concurrent.filter(item => item.kind === 'request').map(item => item.holdId) } : {}),
    ...(stage === 'after' && turn.status === 'unknown' ? { unconfirmed: true } : {}) }).finally(() => endProbe?.());
  if (result.ok) {
    setCheckpointRecord(slot, stage, result.record.id);
    if (stage === 'before') pendingStamps.set(slot, stamps);
  }
  if (gitRun) {
    const git = await gitRun;
    publishCheckpointGit(slot, git);
  }
  if (result.ok) {
    // Include peers that joined during capture and overwrite the same record ID for subsequent file, changed and rewind checks.
    mergeConcurrent();
    const updated = mergedPeersRecord(result.record, slot);
    if (updated) {
      try { deps.store.saveCheckpoint(updated); result.record = updated; }
      catch (error) { deps.onSaveFailed(error); }
    }
    // Use before-to-after changes to record whether the request modified files. Leave it unset for disconnected snapshots or unknown results.
    if (stage === 'after') {
      const after = result.record;
      // Compare directly for interleaving or concurrent history. Omit the list for broken chains, uncertain outcomes or overflow.
      const before: VaultRecord | undefined = slot.before ? deps.store.readCheckpoint(slot.before) : undefined;
      const direct = before && await directChanges(deps.store, deps.vault, session, turn, slot, after, before).catch(() => undefined);
      if (direct) {
        if (direct.overflow) clearCheckpointChanged(slot);
        else setCheckpointChanged(slot, direct.changes.length > 0 ? 'yes' : 'no');
      } else if (after.interleaved) clearCheckpointChanged(slot);
      else if (after.changes.length > 0 || after.changesOverflow) setCheckpointChanged(slot, 'yes');
      else if (after.prev !== undefined && after.prev === slot.before && !after.broken && !after.unconfirmed) setCheckpointChanged(slot, 'no');
      else clearCheckpointChanged(slot);
      // A result card failure clears only files. Request completion and checkpoint storage proceed normally.
      clearCheckpointFiles(slot);
      const listed = before && await checkpointFiles(deps.store, deps.vault, session, turn, slot, after, direct, before, priorStamps, stamps).catch(() => undefined);
      const reduced = after.metadataOnly || before?.metadataOnly;
      if (reduced) markNoRestorableChanges(slot);
      if (listed) {
        if (reduced) setCheckpointChanged(slot, listed.files.length ? 'yes' : 'no');
        if (listed.omitted) {
          setCheckpointChanged(slot, 'yes');
          if (!listed.restorable) markNoRestorableChanges(slot);
        }
        setCheckpointFiles(slot, listed.files);
        if (listed.dropped) setCheckpointFilesDropped(slot, listed.dropped);
        if (listed.partial) markCheckpointFilesPartial(slot);
      }
    }
  } else {
    // Replace localization metadata alongside the first 1000 characters. Clear stale metadata if missing or invalid. Exclude it from decisions and hashes.
    setCheckpointMissing(slot, stage, result.reason.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, ''));
    if (result.diskFull) setRestoreNotice(slot, 'disk');
    publishCheckpointMissingI18n(slot, stage, boundedMeta(result.reasonI18n));
    if (stage === 'before' && isBroadRoot(hold.key)) markCheckpointBroad(slot);
  }
  if (stage === 'after') {
    if (slot.beforeMissing || slot.afterMissing) {
      const disk = slot.restoreNotice === 'disk';
      setRestoreNotice(slot, disk ? 'disk' : 'missing');
    }
    if (slot.restoreNotice && !takeRestoreNotice(session.id, () => alreadyNoticed(session, slot))) {
      setRestoreNotice(slot, 'silent');
    }
  }
  mergeConcurrent();
}

/**
 * Return direct before-to-after paths only for interleaving or concurrent history on either side. Otherwise return undefined to use the chain.
 * Require this request's before record, matching keys and a confirmed, unbroken result. Set overflow if exceeded. May throw.
 */
export async function directChanges(store: Pick<SessionStore, 'readCheckpoint'>, vault: Pick<CheckpointVault, 'diffDirect'>, session: Session, turn: Turn, slot: NonNullable<Turn['checkpoint']>, after: CheckpointRecord, before = slot.before ? store.readCheckpoint(slot.before) : undefined)
  : Promise<{ before: CheckpointRecord; changes: Array<{ path: string; status: string }>; overflow: boolean } | undefined> {
  if (!slot.before || after.sessionId !== session.id || after.turnId !== turn.id || after.stage !== 'after' || after.owner !== 'request' || after.broken || after.unconfirmed) return undefined;
  if (!before || before.sessionId !== session.id || before.turnId !== turn.id || before.stage !== 'before' || before.key !== after.key) return undefined;
  if (!(after.interleaved || after.peers?.length || after.peersOverflow || slot.concurrent?.length || slot.concurrentOverflow || before.interleaved || before.peers?.length || before.peersOverflow)) return undefined;
  return { before, ...await vault.diffDirect(before, after) };
}

/**
 * Convert the after record's changed paths to absolute paths and merge them with the engine summary (Turn.changes) for the result card.
 * Require both records to connect to this chat and request or return undefined. On error the caller clears only files.
 */
export async function checkpointFiles(store: Pick<SessionStore, 'readCheckpoint'>, vault: Pick<CheckpointVault, 'diffDirect' | 'diffNumstat' | 'fileStamps'>, session: Session, turn: Turn, slot: NonNullable<Turn['checkpoint']>, after: VaultRecord,
  direct?: { before: CheckpointRecord; changes: Array<{ path: string; status: string }>; overflow: boolean },
  before: VaultRecord | undefined = direct?.before ?? (slot.before ? store.readCheckpoint(slot.before) : undefined),
  priorStamps?: FileStamps, currentStamps?: FileStamps)
  : Promise<{ files: CheckpointFile[]; dropped: number; partial: boolean; omitted: boolean; restorable: boolean } | undefined> {
  if (!slot.before || after.sessionId !== session.id || after.turnId !== turn.id || after.stage !== 'after' || after.owner !== 'request'
    || after.broken || after.unconfirmed) return undefined;
  // Direct comparisons require this request's before record and matching key. Otherwise require a chain back to the before record.
  if (!direct && after.prev === undefined) return undefined;
  // Trace indirect chains back up to 20 records, allowing only intermediate records for this request and delegation applications.
  const walked = !direct && after.prev !== slot.before;
  const foreign = new Set<string>();
  if (walked) {
    let currentId: string | undefined = after.prev;
    for (let step = 0; currentId !== slot.before; step += 1) {
      const middle: CheckpointRecord | undefined = step < 20 && currentId ? store.readCheckpoint(currentId) : undefined;
      if (!middle || middle.changesOverflow) return undefined;
      const own = middle.owner === 'request' && middle.sessionId === session.id && middle.turnId === turn.id && middle.stage === 'op' && !middle.broken && !middle.unconfirmed;
      const applied = middle.stage === 'op' && Boolean(middle.opId) && middle.owner !== 'request';
      if (!own && !applied) return undefined;
      if (applied) for (const item of middle.changes ?? []) foreign.add(item.path);
      currentId = middle.prev;
    }
  }
  if (!before || before.sessionId !== session.id || before.turnId !== turn.id || before.stage !== 'before' || before.key !== after.key) return undefined;
  const reduced = before.metadataOnly || after.metadataOnly;
  const left = priorStamps ?? (before.metaBlob ? await vault.fileStamps(before) : new Map());
  const right = currentStamps ?? (after.metaBlob ? await vault.fileStamps(after) : new Map());
  if (!reduced && (direct ? direct.overflow : after.changesOverflow)) return undefined;
  let changes: Array<{ path: string; status: string }>;
  if (reduced) changes = [];
  else if (direct) changes = direct.changes;
  else if (walked) {
    const compared = await vault.diffDirect(before, after);
    if (compared.overflow) return undefined;
    changes = compared.changes;
  } else changes = after.changes ?? [];
  // Express paths relative to the real path key using the recorded dir spelling without lowercasing or following links.
  const realDir = await realpath(after.dir);
  const absolute = (rel: string) => resolve(after.dir, relative(realDir, join(after.key, ...rel.split('/'))));
  const partial = Boolean(before.excludedTruncated || after.excludedTruncated);
  const seen = new Map<string, CheckpointFile>();
  const omitted = new Set<string>();
  const observedRel = new Map<string, string>();
  for (const item of changes) {
    if (left.get(item.path)?.omitted || right.get(item.path)?.omitted) continue;
    const kind = NAME_STATUS_KIND[item.status[0] ?? ''];
    if (!kind) continue;
    // As in compareChanges, ignore additions and deletions excluded on either side. Omit both kinds if the exclusion list was truncated.
    if (kind === 'deleted' && (after.excludedTruncated || excludedAt(after, item.path))) continue;
    if (kind === 'added' && (before.excludedTruncated || excludedAt(before, item.path))) continue;
    const path = absolute(item.path);
    seen.set(path, { path, kind, source: 'observed' });
    observedRel.set(path, item.path);
  }
  // Get line counts with one numstat on the hidden repository. Keep paths alone on failure and skip the call if no paths were observed.
  const counts = observedRel.size ? await vault.diffNumstat(before, after).catch(() => undefined) : undefined;
  if (counts) for (const [path, rel] of observedRel) {
    const count = counts.get(rel);
    const file = seen.get(path);
    if (count && file) { file.added = count.added; file.removed = count.removed; }
  }
  if (before.metaBlob || after.metaBlob || reduced) {
    const compare = (rel: string): void => {
      const a = left.get(rel), b = right.get(rel);
      if (!reduced && !a?.omitted && !b?.omitted) return;
      if (a && b && a.bytes === b.bytes && a.ns === b.ns) return;
      if (!a && (before.excludedTruncated || excludedAt(before, rel))) return;
      if (!b && (after.excludedTruncated || excludedAt(after, rel))) return;
      const path = absolute(rel);
      seen.set(path, { path, kind: !a ? 'added' : !b ? 'deleted' : 'modified', source: 'observed' });
      omitted.add(path);
      observedRel.set(path, rel);
    };
    for (const [rel, a] of left) if (reduced || a.omitted) compare(rel);
    for (const [rel, b] of right) if (reduced ? !left.has(rel) : b.omitted && !left.get(rel)?.omitted) compare(rel);
  }
  // Merge using the engine summary's string keys. Drop paths fully covered by checkpoints with no net change.
  const covered = (path: string): boolean => {
    if (before.excludedTruncated || after.excludedTruncated) return false;
    const rel = relative(after.key, resolve(realDir, relative(after.dir, path)));
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
    const posix = rel.split(sep).join('/');
    return !excludedAt(before, posix) && !excludedAt(after, posix);
  };
  for (const item of turn.changes ?? []) {
    const found = seen.get(item.path);
    if (found) { found.source = 'both'; continue; }
    if (covered(item.path)) continue;
    seen.set(item.path, { path: item.path, kind: item.kind === 'renamed' ? 'modified' : item.kind, added: item.added, removed: item.removed, source: 'engine' });
  }
  // During concurrent runs, another chat may have changed paths seen only by direct comparison. Skip marking overlaps limited to ancestor or descendant claims.
  // This flag is for desktop and phone display only. Rewind still uses peers and concurrent. Mark peers missing from history because their locations are unknown.
  const holds = slot.concurrent ?? [];
  // Exclude observation-only paths under a descendant claim as changes in that chat's repository. Keep engine-reported paths.
  const belowKeys = holds.filter(item => holdAbove(slot.key, item.key)).map(item => item.key);
  if (belowKeys.length) for (const [path, file] of [...seen]) {
    const rel = observedRel.get(path);
    if (file.source === 'observed' && rel !== undefined && belowKeys.some(key => within(key, join(after.key, ...rel.split('/'))))) seen.delete(path);
  }
  const beside = holds.some(item => !holdAbove(item.key, slot.key) && !holdAbove(slot.key, item.key)) || after.peers?.some(id => !holds.some(item => item.sessionId === id));
  if (beside || after.peersOverflow || slot.concurrentOverflow) {
    const reported = new Set((turn.changes ?? []).map(item => item.path));
    for (const file of seen.values()) if (file.source === 'observed' && !reported.has(file.path)) file.uncertain = true;
  }
  // Exclude paths changed by delegation application unless also reported by the engine, in which case attribution is uncertain.
  if (foreign.size) {
    const foreignPaths = new Set([...foreign].map(absolute));
    for (const [path, file] of [...seen]) {
      if (!foreignPaths.has(path)) continue;
      if (file.source === 'observed') seen.delete(path);
      else if (file.source === 'both') file.uncertain = true;
    }
  }
  const all = [...seen.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { files: all.slice(0, 100), dropped: Math.max(0, all.length - 100), partial: !reduced && partial,
    omitted: all.some(file => reduced || omitted.has(file.path)), restorable: !reduced && all.some(file => !omitted.has(file.path) && file.source !== 'engine') };
}

/** Keep active and canceled requests restorable during storage cleanup. */
export function protectedTurnCheckpoints(sessions: Iterable<Session>, active: ReadonlyMap<string, { turnId: string }>): string[] {
  const ids: string[] = [];
  const recent = Date.now() - 60 * 60_000;
  for (const session of sessions) {
    const running = active.get(session.id);
    const facts = unreadFacts(session);
    const stale = !running && facts && !(facts.ended && Date.parse(facts.ended.at) >= recent);
    const turns = stale ? [] : session.turns;
    const turn = running && turns.find(item => item.id === running.turnId);
    // In addition to active requests, protect both snapshots of the last reversible request within the past hour.
    let previous: Turn['checkpoint'];
    let incomplete: Turn['checkpoint'];
    for (let i = turns.length - 1; i >= 0; i--) {
      const item = turns[i];
      if (!item.completedAt) continue;
      if (Date.parse(item.completedAt) < recent) break;
      if (!item.checkpoint?.before) continue;
      if (!item.checkpoint.after) incomplete ??= item.checkpoint;
      else if (item.checkpoint.changed !== 'no' && !item.checkpoint.noRestorableChanges) {
        previous = item.checkpoint;
        break;
      }
    }
    for (const slot of [turn?.checkpoint, session.lastCanceled?.checkpoint, previous, incomplete]) {
      if (slot?.before) ids.push(slot.before);
      if (slot?.after) ids.push(slot.after);
    }
  }
  return ids;
}
