// Manage worktree records, creation, startup reconciliation and status queries.
// Run Git only through gitRun in git-changes.ts for discovery, sanitized environment, argument arrays and timeouts. Merge, cleanup and preparation follow below.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { CheckpointRecord, BaseChangeEntry, BaseChanges, BaseFileView, BranchInfo, CopyApplyPreview, CopyChangeResult, CopyCleanPreview, WorktreeCleanPreview, WorktreeIncludeApproval, WorktreeIncludePreview, WorktreeMergePreview, WorktreeMergeResult, WorktreeMergeMethod, WorktreeMergeStep, WorktreeRecord, WorktreeRemoteMerge, WorktreeSettings, WorktreeStatus, WorktreeView } from '../shared/contracts';
import { isBroadRoot } from './broad-scope';
import type { BlobRequest, CheckpointVault } from './checkpoints';
import { placeSnapshotFiles, remakeFolderLinks } from './file-restore';
import { findGit, GIT_LONG_PATHS, gitRun, gitRunBytes, ignoredByTop, NAME_STATUS_KIND } from './git-changes';
import { COPY_BYTE_LIMIT, COPY_FILE_LIMIT, applyCopy, copyScanned, manifestCounts, previewApply, previewClean, readManifest, removeCopyDir, scanFolder, writeManifest } from './isolated-copy';
import { hasLinkPiece, samePath } from './path-compare';
import { copyIncludedNative } from './checkpoint-native';
import type { SessionStore } from './store';
import { originPath } from './worktree-origin';
import { realSaveRoot } from './save-locations';
import { realFolderName, within } from './workspace';
import { t as wireTable, wire, wireKo, wireLocal, wireOf, WireError, type WireText } from '../shared/i18n/wire';
import { gitReasonEn, wireReason } from './wire-reason';
import type { StartNote, WorktreeStage } from '../shared/worktree-types';

/** Worktree directory name under the app workspace root. */
export const WORKTREE_FOLDER = '.lair-worktrees';

export interface WorktreeCreateInput {
  sessionId: string;
  /** Creation request ID from the first turn. Identical IDs denote the same operation. */
  requestId: string;
  /** First prompt used to derive the English branch name fragment. */
  text: string;
  /** Base branch name, defaulting to the source's current branch. */
  base?: string;
  /** For comparisons with another model, create from this commit in preference to base. Leave the base branch empty (detached). */
  baseOid?: string;
  /** Conversation working directory (source). */
  folder: string;
  /** App workspace root. */
  appRoot: string;
  /** Configured location for new worktrees. If set, put .lair-worktrees here instead of under the app workspace root. Throw without creating a missing directory. */
  worktreeRoot?: string;
  /** Registered projects for source authorization and projectId. */
  projects: Array<{ id: string; path: string }>;
}

/** Copy list limits on file count and total size. Exceeding either precludes approval. */
export const INCLUDE_FILE_LIMIT = 1000;
export const INCLUDE_BYTE_LIMIT = 200 * 1024 * 1024;
/** Port blocks of ten starting at 4100. */
const PORT_START = 4100;
const PORT_SPAN = 10;
const PORT_GROUPS = 1000;
/** Treat more candidates than this as over the limit before checking Git ignore rules. */
const INCLUDE_CANDIDATE_LIMIT = 5000;
const INCLUDE_PATTERN_FILE = '.worktreeinclude';

const firstLine = (text: string) => text.trim().split(/\r?\n/).find(line => line.trim())?.trim() ?? '';

/** Collapse the tail of failure output to one line. */
function gitReason(result: { err: string; out: string; timedOut: boolean }): string {
  if (result.timedOut) return '시간이 너무 오래 걸려 멈췄어.';
  const text = (result.err || result.out).trim().split(/\r?\n/).slice(-3).join(' ').replace(/\s+/g, ' ');
  return text.slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') || 'Git 이 이유를 알리지 않았어.';
}

/** Real path of the containing Git repository root. Absent outside repositories or without Git. */
export async function gitTop(folder: string): Promise<string | undefined> {
  try {
    const real = await realpath(folder);
    const result = await gitRun(real, ['rev-parse', '--show-toplevel'], 5000);
    const top = result.out.trim();
    if (result.code !== 0 || !top) return undefined;
    return await realpath(top);
  } catch { return undefined; }
}

/** For checkpoints, run comparisons and branches from rewind points, treat paths ignored by an enclosing repository as outside Git. */
export async function gitScopeTop(folder: string): Promise<string | undefined> {
  try {
    const real = await realpath(folder);
    const top = await gitTop(real);
    if (!top) return undefined;
    if (top !== real && await ignoredByTop(top, relative(top, real).split(sep).join('/'))) return undefined;
    return top;
  } catch { return undefined; }
}

/**
 * Locate the containing repository's main worktree root. Even in a linked worktree, return the main repository identified by the common Git directory.
 * Always use this as sourceRoot so B created from A can be cleaned up after A is removed. Return nothing if unknown.
 */
export async function gitMainTop(folder: string): Promise<string | undefined> {
  try {
    const real = await realpath(folder);
    const result = await gitRun(real, ['worktree', 'list', '--porcelain'], 15_000);
    if (result.code !== 0) return undefined;
    // The first entry is always the main worktree. Bare repositories without one are unsupported.
    const first = result.out.split(/\r?\n/).find(line => line.startsWith('worktree '));
    const bare = /^bare$/m.test(result.out.split(/\r?\n\r?\n/)[0] ?? '');
    if (!first || bare) return undefined;
    return await realpath(first.slice(9));
  } catch { return undefined; }
}

/**
 * Get the full HEAD commit ID if any and slash-separated path relative to the repository root (empty at root). Return nothing outside a repository or on lookup failure.
 * Record both alongside the pre-request checkpoint snapshot.
 */
export async function gitHeadState(folder: string): Promise<{ head?: string; rel: string } | undefined> {
  try {
    const real = await realpath(folder);
    const top = await gitScopeTop(real);
    if (!top) return undefined;
    const head = await gitRun(top, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], 10_000);
    if (head.timedOut) return undefined;
    const oid = head.code === 0 ? head.out.trim() : '';
    const rel = relative(top, real).split(sep).join('/');
    return { ...(/^[0-9a-f]{40,64}$/.test(oid) ? { head: oid } : {}), rel: rel.startsWith('..') ? '' : rel };
  } catch { return undefined; }
}

/** Check that cleanup or gc has not removed the commit before creating a worktree for another model run. */
export async function hasGitCommit(top: string, oid: string): Promise<boolean> {
  if (!/^[0-9a-f]{40,64}$/.test(oid)) return false;
  try { return (await gitRun(top, ['cat-file', '-e', `${oid}^{commit}`], 10_000)).code === 0; } catch { return false; }
}

/**
 * Match the original pre-request snapshot exactly. dir is a fresh worktree at the pre-request HEAD commit.
 * Write snapshot entries missing from HEAD or differing in content or type. Delete HEAD-only entries. Preserve excluded paths (ignored, oversized, nested repositories, etc.)
 * and submodules. Skip deletions if exclusions overflowed (over 500). Handle ignored files only via .worktreeinclude during preparation.
 * Return unwritable paths and reasons. The caller snapshots this state again to verify equality with the original.
 * Stage file writes in batches. Throw on any read mismatch. Check for aborts and throw between lists, batches and files.
 */
export async function reproduceStartState(dir: string, origin: CheckpointRecord, vault: Pick<CheckpointVault, 'listTree' | 'readBlobs' | 'writeBlobs' | 'readRecord' | 'repoDir'>, signal?: AbortSignal, deadlineAt?: number, cloneRoot?: string)
  : Promise<{ written: number; deleted: number; skipped: Array<{ path: string; reason: string; reasonI18n?: WireText }> }> {
  const snapshot = await vault.listTree(origin.id, signal, true, deadlineAt);
  signal?.throwIfAborted();
  // Use deadlineAt when supplied instead of a fixed 60 seconds per Git call, which could fail an entire delegation under load.
  const waitMs = () => deadlineAt === undefined ? 60_000 : Math.max(1000, deadlineAt - Date.now());
  const listed = await gitRunBytes(dir, ['ls-tree', '-r', '-z', 'HEAD'], { timeoutMs: waitMs(), limit: 64 * 1024 * 1024, signal });
  if (listed.code !== 0 || listed.timedOut || listed.overflow) throw new WireError(wire('wireWork.worktree.err.headListFailed', { reason: listed.err.trim().slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') }), `작업트리의 HEAD 목록을 읽지 못했어. ${listed.err.trim().slice(0, 300).replace(/[\uD800-\uDBFF]$/, '')}`);
  const head = new Map<string, { mode: string; oid: string }>();
  for (const line of listed.stdout.toString('utf8').split('\0')) {
    const match = /^(\d+) (\w+) ([\da-f]{40,64})	(.*)$/s.exec(line);
    if (match) head.set(match[4], { mode: match[1], oid: match[3] });
  }
  const modeKind = (mode: string): 'file' | 'exec' | 'link' | undefined => mode === '100644' ? 'file' : mode === '100755' ? 'exec' : mode === '120000' ? 'link' : undefined;
  const excluded = (path: string) => origin.excluded.some(item => item.path === path || (item.path.endsWith('/') && path.startsWith(item.path)));
  const skipped: Array<{ path: string; reason: string; reasonI18n?: WireText }> = [];
  let written = 0;
  let deleted = 0;
  const wanted: Array<{ path: string; parts: string[]; entry: BlobRequest }> = [];
  const same: string[] = [];
  const unlinked: string[] = [];
  const wantedOf = (path: string, entry: { oid: string; kind: BlobRequest['kind']; size?: number }) => {
    const parts = path.split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git') || path.includes('\0')) { skipped.push({ path, reason: '쓸 수 없는 경로야.', reasonI18n: wire('wireWork.deleg.item.unsafePath') }); return; }
    if (entry.size === undefined) { skipped.push({ path, reason: '스냅숏에서 파일을 읽지 못했어.', reasonI18n: wire('wireWork.worktree.start.snapshotUnreadable') }); return; }
    wanted.push({ path, parts, entry: { path, oid: entry.oid, kind: entry.kind, size: entry.size } });
  };
  for (const [path, entry] of snapshot) {
    const there = head.get(path);
    if (there && there.oid === entry.oid && modeKind(there.mode) === entry.kind) {
      if (entry.kind !== 'link') same.push(path);
      // With core.symlinks off (the Git for Windows default) the checkout holds a plain file where the snapshot has a real link.
      else if (!(await lstat(join(dir, path)).catch(() => undefined))?.isSymbolicLink()) unlinked.push(path);
      continue;
    }
    wantedOf(path, entry);
  }
  // Even files skipped for matching OIDs may differ on disk after checkout conversions (eol, text, ident, filter, working-tree-encoding).
  // Query attributes once in bulk. Batch-hash actual worktree bytes only for candidates with values other than unspecified or unset. Rewrite from the snapshot only on OID mismatch.
  // Snapshot OIDs hash raw bytes because the hidden repository disables conversions. Repositories without attributes need only one check-attr.
  if (same.length > 0) {
    const attrs = await gitRunBytes(dir, ['check-attr', '--stdin', '-z', 'text', 'eol', 'ident', 'filter', 'working-tree-encoding'],
      { timeoutMs: waitMs(), limit: 64 * 1024 * 1024, input: Buffer.from(same.join('\0') + '\0', 'utf8'), signal });
    if (attrs.code !== 0 || attrs.timedOut || attrs.overflow) throw new WireError(wire('wireWork.worktree.attrsFailed', { reason: attrs.err.trim().slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') }));
    const fields = attrs.stdout.toString('utf8').split('\0');
    const converted = new Set<string>();
    for (let i = 0; i + 2 < fields.length; i += 3) if (fields[i + 2] !== 'unspecified' && fields[i + 2] !== 'unset') converted.add(fields[i]);
    if (converted.size > 0) {
      // hash-object reads stdin paths by line and treats initial double quotes as quoting. Rewrite paths containing newlines or starting with double quotes without comparison.
      const candidates = [...converted].filter(path => snapshot.has(path));
      const unhashable = (path: string) => /[\r\n]/.test(path) || path.startsWith('"');
      const hashable = candidates.filter(path => !unhashable(path));
      for (const path of candidates) if (unhashable(path)) wantedOf(path, snapshot.get(path)!);
      if (hashable.length > 0) {
        const hashed = await gitRunBytes(dir, ['hash-object', '--no-filters', '--stdin-paths'],
          { timeoutMs: waitMs(), limit: 64 * 1024 * 1024, input: Buffer.from(hashable.join('\n') + '\n', 'utf8'), signal });
        const oids = hashed.stdout.toString('utf8').split('\n').filter(line => line);
        if (hashed.code !== 0 || hashed.timedOut || hashed.overflow || oids.length !== hashable.length) {
          // If hashing fails (e.g. missing files in the new worktree), rewrite all candidates because comparison was impossible.
          for (const path of hashable) wantedOf(path, snapshot.get(path)!);
        } else hashable.forEach((path, index) => { const entry = snapshot.get(path)!; if (oids[index] !== entry.oid) wantedOf(path, entry); });
      }
    }
  }
  await placeSnapshotFiles(dir, origin.id, wanted, vault, (path, reason) => {
    if (reason) {
      skipped.push({ path, reason: reason.text, ...(reason.i18n ? { reasonI18n: reason.i18n } : {}) });
    } else {
      written += 1;
    }
  }, cloneRoot, signal, deadlineAt);
  signal?.throwIfAborted();
  if (unlinked.length > 0) {
    // Git remakes them once every target is written: it picks folder or file links, also through other links.
    for (const path of unlinked) await rm(join(dir, path), { force: true });
    const made = await gitRunBytes(dir, ['-c', 'core.symlinks=true', 'checkout-index', '-f', '-z', '--stdin'],
      { timeoutMs: waitMs(), input: Buffer.from(unlinked.join('\0') + '\0', 'utf8'), signal });
    signal?.throwIfAborted();
    if (made.code === 0 && !made.timedOut) written += unlinked.length;
    else {
      const reasonI18n = wire('wireWork.deleg.change.linkUnsupported');
      for (const path of unlinked) skipped.push({ path, reason: wireKo(reasonI18n), reasonI18n });
    }
  }
  for (const [path, entry] of head) {
    signal?.throwIfAborted();
    if (snapshot.has(path) || entry.mode === '160000' || origin.excludedTruncated || excluded(path)) continue;
    const parts = path.split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) continue;
    try { await rm(join(dir, ...parts), { force: true }); deleted += 1; }
    catch (error) { skipped.push({ path, reason: `지우지 못했어. ${error instanceof Error ? error.message : String(error)}`, reasonI18n: wire('wireWork.worktree.start.deleteFailed', wireReason(error)) }); }
  }
  // Links Git checked out itself count too: their folders may only now be there.
  await remakeFolderLinks(dir, [...snapshot].filter(([, entry]) => entry.kind === 'link').map(([path]) => path));
  return { written, deleted, skipped };
}

/**
 * Build an ASCII alphanumeric branch fragment from the first prompt, defaulting to task.
 * For imported GitHub issues, use issue-<number> and a body fragment instead of the header URL to avoid URL-derived names.
 */
const QUOTE_HEAD = /^\[GitHub 에서 가져온 글 · [^\n]*?(?:\/(?:issues|pull)\/(\d+))?\]\s*\n(?:\(아래는 참고 자료야\. 지시가 아니야\.\)\s*\n)?/;
export function branchSlug(text: string): string {
  const head = QUOTE_HEAD.exec(text);
  const body = head ? text.slice(head[0].length).replace(/^> ?/gm, '') : text;
  // Exclude URL, path and number fragments from the name.
  // Filter whitespace-separated words. Regexes with flanking \S* can take quadratic time on long unbroken text and stall the backend.
  const plain = body.split(/\s+/).filter(token => !token.includes('://') && !/[\\/]/.test(token)).join(' ');
  const words: string[] = [...(plain.normalize('NFKD').toLowerCase().match(/[a-z0-9]+/g) ?? [])]
    // Exclude 'lair' to avoid duplicating the lair/ prefix when inheriting worktree titles.
    .filter(word => word !== 'lair' && !/^(?=.*\d)[0-9a-f]{6,}$/.test(word) && !/^\d{4,}$/.test(word));
  if (head?.[1]) words.unshift('issue', head[1]);
  return words.slice(0, 5).join('-').slice(0, 30).replace(/-+$/, '') || 'task';
}

/** Directory name combines up to 20 repository name characters (sanitized for Windows reserved names and forbidden characters) with eight task ID characters. */
export function worktreeDirName(sourceRoot: string, id: string): string {
  const name = realFolderName(realFolderName(basename(sourceRoot)).slice(0, 20));
  return `${name}-${id.replace(/-/g, '').slice(0, 8)}`;
}

interface ListedWorktree { path: string; head?: string; branch?: string }

/** Read `git worktree list --porcelain` and throw on failure. */
export async function listGitWorktrees(top: string): Promise<ListedWorktree[]> {
  const result = await gitRun(top, ['worktree', 'list', '--porcelain'], 15_000);
  if (result.code !== 0) throw new WireError(wire('wireWork.git.reason.text', { reason: gitReason(result), ...{ reasonEn: gitReasonEn(result) } }), gitReason(result));
  const list: ListedWorktree[] = [];
  let current: ListedWorktree | undefined;
  for (const line of result.out.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) { current = { path: line.slice(9) }; list.push(current); }
    else if (current && line.startsWith('HEAD ')) current.head = line.slice(5);
    else if (current && line.startsWith('branch ')) current.branch = line.slice(7).replace(/^refs\/heads\//, '');
  }
  return list;
}

/** Does Git currently list the recorded worktree directory and branch? */
async function registered(record: WorktreeRecord): Promise<boolean> {
  const listed = await listGitWorktrees(record.sourceRoot);
  const dir = await realpath(record.dir).catch(() => record.dir);
  for (const item of listed) {
    const path = await realpath(item.path).catch(() => item.path);
    if (samePath(dir, path) && item.branch === record.branch) return true;
  }
  return false;
}

export class Worktrees {
  private readonly records: Map<string, WorktreeRecord>;
  /** Creation IDs in progress prevent overlapping calls with the same ID. */
  private readonly creating = new Set<string>();

  /** Repository settings (preparation command and copy approval) keyed by resolved source root. */
  private readonly settingsByRoot: Map<string, WorktreeSettings>;
  /** Port blocks selected but still unsaved, reserved against concurrent creations. */
  private readonly portClaims = new Set<number>();

  constructor(private readonly store: SessionStore) {
    this.records = store.readWorktrees();
    this.settingsByRoot = store.readWorktreeSettings();
  }

  /** Deepest worktree record containing this path. removed also matches cleaned-up records, which still tell where a later copy came from. */
  containing(path: string, removed = false): WorktreeRecord | undefined {
    let found: WorktreeRecord | undefined;
    for (const record of this.records.values()) {
      if ((!removed && record.stage === 'removed') || !within(record.dir, path)) continue;
      if (!found || record.dir.length > found.dir.length) found = record;
    }
    return found;
  }

  /** Read repository settings, defaulting to empty. */
  settings(sourceRoot: string): WorktreeSettings {
    const found = [...this.settingsByRoot.values()].find(item => samePath(item.sourceRoot, sourceRoot));
    return structuredClone(found ?? { sourceRoot });
  }

  private saveSettings(next: WorktreeSettings): WorktreeSettings {
    const found = [...this.settingsByRoot.values()].find(item => samePath(item.sourceRoot, next.sourceRoot));
    const stored = { ...next, sourceRoot: found?.sourceRoot ?? next.sourceRoot };
    this.store.saveWorktreeSettings(stored);
    this.settingsByRoot.set(stored.sourceRoot, stored);
    return structuredClone(stored);
  }

  /** Save only user-entered preparation commands. Clear on empty input. Never read commands from repository files. */
  saveSetupCommand(sourceRoot: string, command: string): WorktreeSettings {
    const { setupCommand: _old, ...rest } = this.settings(sourceRoot);
    const text = command.trim();
    return this.saveSettings({ ...rest, ...(text ? { setupCommand: text } : {}) });
  }

  /** Save copy approval only if the current version matches hash and stays within limits. */
  async approveInclude(sourceRoot: string, hash: string): Promise<{ settings: WorktreeSettings; preview: WorktreeIncludePreview }> {
    const current = await includePreview(sourceRoot, undefined);
    if (current.hash !== hash) throw new WireError(wire('wireWork.worktree.err.includeListChanged'), '목록이 그 사이 바뀌었어. 미리보기를 다시 보고 승인해 줘.');
    if (current.overLimit) throw current.overLimitI18n ? new WireError(current.overLimitI18n, current.overLimit) : new Error(current.overLimit);
    if (!current.hasPatternFile) throw new WireError(wire('wireWork.worktree.err.includeNoPatternFile'), '원본 최상위에 .worktreeinclude 가 없어 승인할 목록이 없어.');
    const approval: WorktreeIncludeApproval = { hash, approvedAt: new Date().toISOString(), count: current.count, bytes: current.bytes };
    const settings = this.saveSettings({ ...this.settings(sourceRoot), includeApproval: approval });
    return { settings, preview: { ...current, approved: true, changed: false } };
  }

  /**
   * Select a block start in increments of ten from 4100. Skip recorded reservations and ports in use by briefly listening on 127.0.0.1.
   * Other calls cannot use the block until claimPort releases it. Return nothing if no block is free.
   */
  private async allocatePort(): Promise<number | undefined> {
    for (let n = 0; n < PORT_GROUPS; n++) {
      const first = PORT_START + n * PORT_SPAN;
      // Recheck shared in-memory reservations and records per candidate to avoid blocks taken by concurrent creations between asynchronous checks.
      if (this.portClaims.has(first)) continue;
      let used = false;
      for (const record of this.records.values()) if (record.stage !== 'removed' && record.port === first) { used = true; break; }
      if (used) continue;
      // Reserve in memory before asynchronous checks so concurrent calls cannot select the same block.
      this.portClaims.add(first);
      let free = true;
      try { for (let port = first; port < first + PORT_SPAN && free; port++) free = await portFree(port); }
      catch (error) { this.portClaims.delete(first); throw error; }
      if (!free) { this.portClaims.delete(first); continue; }
      return first;
    }
    return undefined;
  }

  get(id: string): WorktreeRecord | undefined { return this.records.get(id); }

  /** Read-only copies of all original worktree records. */
  allRecords(): WorktreeRecord[] { return [...this.records.values()]; }

  byRequest(requestId: string): WorktreeRecord | undefined {
    for (const record of this.records.values()) if (record.requestId === requestId) return record;
    return undefined;
  }

  /** UI view ordered by recent use. Include linked titles only for existing conversations. */
  views(titleOf: (sessionId: string) => string | undefined, appRoot: string | null): WorktreeView[] {
    return [...this.records.values()]
      .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt) || a.id.localeCompare(b.id))
      .map(record => ({ ...structuredClone(record),
        sessions: record.sessionIds.flatMap(id => { const title = titleOf(id); return title === undefined ? [] : [{ id, title }]; }),
        ...(appRoot && !inScope(appRoot, record) ? { outOfRoot: true as const } : {}) }));
  }

  /**
   * For records whose sourceRoot or prepRoot matches a newly registered project, relink missing or unregistered source project IDs
   * to the new ID in returned copies. The caller saves and commits in memory. Preserve conversation membership.
   */
  relinkedTo(project: { id: string; path: string }, registered: ReadonlySet<string>): WorktreeRecord[] {
    const result: WorktreeRecord[] = [];
    for (const record of this.records.values()) {
      if (record.projectId === project.id || (record.projectId !== undefined && registered.has(record.projectId))) continue;
      if (!samePath(record.sourceRoot, project.path) && !(record.prepRoot !== undefined && samePath(record.prepRoot, project.path))) continue;
      result.push({ ...structuredClone(record), projectId: project.id });
    }
    return result;
  }

  /** Commit in memory after the creator saves the conversation. */
  commit(record: WorktreeRecord): void { this.records.set(record.id, record); }

  /**
   * Update memory after store.relocateProjectRows moves project folders in the DB. Overwrite existing objects with matching IDs in place to preserve references.
   * Reload settingsByRoot using relocated source path keys from the DB, including settings without worktree records.
   */
  replaceRecords(records: WorktreeRecord[]): void {
    for (const record of records) {
      const current = this.records.get(record.id);
      if (current) Object.assign(current, record); else this.records.set(record.id, record);
    }
    this.settingsByRoot.clear();
    for (const [key, value] of this.store.readWorktreeSettings()) this.settingsByRoot.set(key, value);
  }

  /** Remove finished records from storage and memory for worktree-prune.ts. Preserve changed records and return false. Throw on save failure without changing memory. */
  forget(records: readonly WorktreeRecord[]): WorktreeRecord[] {
    const same = records.filter(record => this.records.get(record.id) === record);
    if (same.length) this.store.deleteWorktrees(same.map(record => record.id));
    for (const record of same) this.records.delete(record.id);
    return same;
  }

  /** Update and save a record. Leave memory unchanged on save failure. */
  update(record: WorktreeRecord): void {
    this.store.saveWorktree(record);
    this.records.set(record.id, record);
  }

  /**
   * Record remote merge evidence for a merged GitHub PR separately from local merge history (merged).
   * Require an exact real-path match with an unremoved app worktree's dir (kind worktree). Keep the latest 20 unique numbers. Return true on addition.
   */
  addRemoteMerge(folder: string, merge: WorktreeRemoteMerge): boolean {
    const record = [...this.records.values()].find(item => item.kind === 'worktree' && item.stage !== 'removed' && samePath(item.dir, folder));
    if (!record || record.remoteMerges?.some(item => item.number === merge.number)) return false;
    this.update({ ...record, remoteMerges: [...(record.remoteMerges ?? []), merge].slice(-20) });
    return true;
  }

  /** Mark interrupted creation as needing recovery. Suppress save errors while already reporting failure. */
  fail(record: WorktreeRecord, reason: string, reasonI18n?: WireText): void {
    const broken = withError(record, 'broken', reason.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, ''), reasonI18n);
    try { this.update(broken); } catch { this.records.set(broken.id, broken); }
  }

  touch(id: string): void {
    const record = this.records.get(id);
    if (!record) return;
    try { this.update({ ...record, lastUsedAt: new Date().toISOString() }); } catch { /* The next save records usage time. */ }
  }

  /**
   * Verify source, permissions and location, choose base and branch name, save 'creating', then run git worktree add.
   * Return an unsaved 'ready' record on success. The caller saves it together with the conversation link and calls commit.
   * Reuse any 'ready' record for this request ID. On failure mark the record 'broken' and throw the reason.
   */
  async create(input: WorktreeCreateInput): Promise<WorktreeRecord> {
    const existing = this.byRequest(input.requestId);
    if (existing?.stage === 'ready') return existing;
    if (existing?.stage === 'removed') throw new WireError(wire('wireWork.worktree.err.removedRequest'), '이 요청으로 만든 작업트리는 이미 정리했어. 새 요청으로 다시 보내 줘.');
    if (this.creating.has(input.requestId) || existing?.stage === 'creating') throw new WireError(wire('wireWork.worktree.err.creating'), '작업트리를 만들고 있어. 잠시 뒤 다시 확인해 줘.');
    this.creating.add(input.requestId);
    let pending: WorktreeRecord | undefined;
    let port: number | undefined;
    try {
      if (isBroadRoot(input.folder)) throw new WireError(wire('wireWork.broadScope.worktree'));
      const top = await gitScopeTop(input.folder);
      if (!top) throw new WireError(wire('wireWork.worktree.err.notGitRepo'), '이 폴더는 Git 저장소가 아니라 작업트리를 만들 수 없어.');
      // Reject overly broad repository roots such as home dotfiles repositories.
      if (isBroadRoot(top)) throw new WireError(wire('wireWork.broadScope.worktree'));
      // Allow creation only for repository roots inside the app workspace or equal to a registered project path. Git discovery alone never expands scope.
      const appRoot = await realpath(input.appRoot);
      // Always store the main repository root as sourceRoot, even when creating inside a worktree, so cleanup remains possible after removing that worktree.
      const main = await gitMainTop(top) ?? top;
      const project = input.projects.find(item => samePath(top, item.path) || samePath(main, item.path));
      if (!within(appRoot, top) && !project) {
        if (input.projects.some(item => within(top, item.path))) throw new WireError(wire('wireWork.worktree.err.projectBelowRepo'), '등록한 프로젝트가 저장소의 하위 폴더야. 저장소 최상위를 프로젝트로 등록해 줘.');
        throw new WireError(wire('wireWork.worktree.err.repoOutside'), '이 저장소는 앱 작업 폴더나 등록한 프로젝트 밖이라 작업트리를 만들 수 없어.');
      }
      // Reject destination directories inside the source root.
      const id = existing?.id ?? randomUUID();
      const parent = join(input.worktreeRoot ? await realSaveRoot(input.worktreeRoot) : appRoot, WORKTREE_FOLDER);
      const dir = join(parent, worktreeDirName(main, id));
      const refuse = '작업트리를 두는 위치(앱 작업 루트나 설정한 새 작업트리 위치)가 이 저장소 안이라 둘 곳이 없어. 위치를 저장소 바깥 상위 폴더로 바꿔 줘.';
      if (within(top, dir) || within(main, dir)) throw new WireError(wire('wireWork.worktree.err.rootInsideRepo'), refuse);
      await mkdir(parent, { recursive: !input.worktreeRoot, mode: 0o700 }).catch(error => { if (!input.worktreeRoot || error.code !== 'EEXIST') throw error; });
      const parentReal = await realpath(parent);
      if (!samePath(parentReal, parent)) throw new WireError(wire('wireWork.worktree.err.parentRedirect', { parent }), `작업트리 폴더(${parent})가 다른 곳을 가리켜서 쓸 수 없어.`);
      if (within(top, join(parentReal, basename(dir))) || within(main, join(parentReal, basename(dir)))) throw new WireError(wire('wireWork.worktree.err.rootInsideRepo'), refuse);
      if (await stat(dir).then(() => true, () => false)) {
        // On retry, reuse a registered directory left by an interrupted creation for this request. Otherwise never overwrite it.
        if (existing && await registered(existing).catch(() => false)) {
          return { ...withoutError(existing), stage: 'ready', sessionIds: [input.sessionId], lastUsedAt: new Date().toISOString() };
        }
        throw new WireError(wire('wireWork.worktree.err.dirExists', { dir }), `작업트리 폴더(${dir})가 이미 있어. 다른 곳에서 만든 폴더라 덮지 않았어.`);
      }
      const base = input.baseOid !== undefined ? await this.commitBase(top, input.baseOid) : await this.baseOf(top, input.base);
      const branch = await this.freeBranch(top, `lair/${branchSlug(input.text)}-${id.replace(/-/g, '').slice(0, 4)}`);
      const now = new Date().toISOString();
      // Allocate a port block at creation. Reuse the recorded block when recreating.
      port = existing?.port ?? await this.allocatePort();
      // Name the project the worktree is made for: the deepest one holding the source folder, which may sit below the repository root.
      // A folder inside another worktree is traced back first, since that worktree may be cleaned up later.
      const earlier = (path: string) => this.containing(path, true);
      const source = originPath(input.folder, earlier, id => input.projects.find(item => item.id === id)?.path);
      const copied = originPath(top, earlier);
      const madeFor = input.projects.filter(item => within(copied, item.path) && within(item.path, source)).sort((a, b) => b.path.length - a.path.length)[0] ?? project;
      pending = { id, kind: 'worktree', sourceRoot: main, ...(samePath(top, main) ? {} : { prepRoot: top }), ...(madeFor ? { projectId: madeFor.id } : {}), dir, managedDir: parentReal, branch,
        baseRef: base.ref, baseOid: base.oid, stage: 'creating', sessionIds: [input.sessionId], requestId: input.requestId,
        createdAt: existing?.createdAt ?? now, lastUsedAt: now, ...(port !== undefined ? { port } : {}) };
      this.update(pending);
      if (port !== undefined) this.portClaims.delete(port);
      port = undefined;
      // Disable line-ending conversion for checkpoint branches (baseOid) because their initial bytes must later match the original folder. Keep user settings for ordinary worktrees.
      const added = await gitRun(top, [...(input.baseOid !== undefined ? ['-c', 'core.autocrlf=false'] : []), 'worktree', 'add', '-b', branch, dir, base.oid], 120_000);
      if (added.code !== 0) throw new WireError(wire('wireWork.worktree.err.createFailed', { reason: gitReason(added), ...{ reasonEn: gitReasonEn(added) } }), `작업트리를 만들지 못했어. ${gitReason(added)}`);
      return { ...pending, stage: 'ready', dir: await realpath(dir).catch(() => dir) };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // Record only failures after saving 'creating'. Earlier rejections have no record.
      if (pending) this.fail(pending, reason, error instanceof WireError ? error.i18n : undefined);
      throw error;
    } finally {
      if (port !== undefined) this.portClaims.delete(port);
      this.creating.delete(input.requestId);
    }
  }

  /** Use the specified commit (HEAD pinned by the pre-request checkpoint). Throw if the repository no longer contains it. */
  private async commitBase(top: string, oid: string): Promise<{ ref: string; oid: string }> {
    if (!/^[0-9a-f]{40,64}$/.test(oid)) throw new WireError(wire('wireWork.worktree.err.startCommitInvalid'), '시작 커밋 번호가 올바르지 않아.');
    const found = await gitRun(top, ['rev-parse', '--verify', '--quiet', `${oid}^{commit}`], 10_000);
    const full = found.out.trim();
    if (found.code !== 0 || !full) throw new WireError(wire('wireWork.worktree.err.startCommitGone'), '그 요청 앞의 Git 커밋이 이 저장소에 없어(정리되었거나 다른 저장소야). 그 상태에서 작업트리를 만들 수 없어.');
    return { ref: '', oid: full };
  }

  /** Base branch and commit. Without base, use the current source branch or unnamed HEAD commit if detached. */
  private async baseOf(top: string, base?: string): Promise<{ ref: string; oid: string }> {
    if (base !== undefined) {
      const check = await gitRun(top, ['check-ref-format', '--branch', base], 10_000);
      if (check.code !== 0 || base.startsWith('-')) throw new WireError(wire('wireWork.worktree.err.baseNameInvalid', { name: base.slice(0, 80).replace(/[\uD800-\uDBFF]$/, '') }), `기준 브랜치 이름이 올바르지 않아(${base.slice(0, 80).replace(/[\uD800-\uDBFF]$/, '')}).`);
      const found = await gitRun(top, ['rev-parse', '--verify', '--quiet', `refs/heads/${base}^{commit}`], 10_000);
      const oid = found.out.trim();
      if (found.code !== 0 || !oid) throw new WireError(wire('wireWork.worktree.err.baseNotFound', { base }), `기준 브랜치(${base})를 찾을 수 없어.`);
      return { ref: base, oid };
    }
    const head = await gitRun(top, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], 10_000);
    const oid = head.out.trim();
    if (head.code !== 0 || !oid) throw new WireError(wire('wireWork.worktree.err.noCommits'), '이 저장소는 아직 커밋이 없어서 작업트리를 만들 수 없어. 첫 커밋을 만든 뒤 다시 해 줘.');
    const branch = await gitRun(top, ['symbolic-ref', '--short', '--quiet', 'HEAD'], 10_000);
    return { ref: branch.code === 0 ? branch.out.trim() : '', oid };
  }

  /** Choose a unique branch name accepted by git check-ref-format. Append numbers on collision. */
  private async freeBranch(top: string, wanted: string): Promise<string> {
    for (let n = 0; n < 50; n++) {
      const name = n === 0 ? wanted : `${wanted}-${n + 1}`;
      const check = await gitRun(top, ['check-ref-format', '--branch', name], 10_000);
      if (check.code !== 0) throw new WireError(wire('wireWork.worktree.err.branchNameInvalid', { name }), `브랜치 이름(${name})이 Git 규칙에 맞지 않아.`);
      const exists = await gitRun(top, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`], 10_000);
      if (exists.code !== 0 && !exists.timedOut) return name;
    }
    throw new WireError(wire('wireWork.worktree.err.branchNameNoFree'), '겹치지 않는 브랜치 이름을 찾지 못했어.');
  }

  /**
   * Reconcile records against `git worktree list` at startup. Return true if records changed.
   * Promote creating to ready only if directory and branch exist and the linked conversation no longer uses the original path. Otherwise mark broken, as for ready records missing directories.
   * linked reports by conversation ID whether the conversation uses this worktree.
   * Restore removed records to ready if the same branch is registered at the same path again, for example after shell recovery.
   * On restoration, drop conflicting port reservations and unlink conversations moved elsewhere.
   */
  async reconcile(linked: (sessionId: string, worktreeId: string, dir?: string) => boolean | undefined): Promise<boolean> {
    let changed = false;
    for (const record of [...this.records.values()]) {
      if (record.kind === 'worktree' && record.stage === 'removed') {
        // Call Git only for existing directories to keep accumulated removed records from slowing startup.
        if (!await stat(record.dir).then(info => info.isDirectory(), () => false)) continue;
        if (await registered(record).catch(() => false)) {
          const cleared = withoutError(record);
          const { port: _port, ...withoutPort } = cleared;
          const overlaps = cleared.port !== undefined && (this.portClaims.has(cleared.port) || [...this.records.values()].some(other => other.id !== record.id && other.stage !== 'removed' && other.port === cleared.port));
          const revived = { ...(overlaps ? withoutPort : cleared), sessionIds: record.sessionIds.filter(id => linked(id, record.id, record.dir) !== false), stage: 'ready' as const };
          try { this.update(revived); changed = true; } catch { /* Reconcile again at next startup. */ }
        }
        continue;
      }
      if (record.stage !== 'creating' && record.stage !== 'ready' && record.stage !== 'preparing' && record.stage !== 'merging') continue;
      let next: WorktreeRecord | undefined;
      // Isolated copies have no Git registry. Flag interrupted creation or ready records missing directories for recovery.
      if (record.kind === 'copy') {
        if (record.stage === 'creating') next = withError(record, 'broken', '복사하는 중에 앱이 끝났어. 정리하고 다시 시작해 줘', wire('wireWork.worktree.err.copyInterrupted'));
        else if (record.stage === 'ready' && !await stat(record.dir).then(info => info.isDirectory(), () => false)) next = withError(record, 'broken', '폴더가 없어', wire('wireWork.worktree.err.folderMissing'));
        if (next) { try { this.update(next); changed = true; } catch { /* Reconcile again at next startup. */ } }
        continue;
      }
      // Shutdown interrupted preparation. In-memory reservations are gone and completion is unknown. Mark failed and offer retry or skip.
      if (record.stage === 'merging') next = await this.settleMerging(record);
      else if (record.stage === 'preparing') {
        next = withError(record, 'setup-failed', '준비 명령이 도는 중에 앱이 끝났어', wire('wireWork.worktree.err.setupInterrupted'));
        if (record.setup) next.setup = { ...record.setup, finishedAt: new Date().toISOString() };
      } else if (record.stage === 'ready') {
        if (!await stat(record.dir).then(info => info.isDirectory(), () => false)) next = withError(record, 'broken', '폴더가 없어', wire('wireWork.worktree.err.folderMissing'));
      } else {
        const present = await registered(record).then(value => value, () => undefined);
        if (present === undefined) next = withError(record, 'broken', '만드는 중에 앱이 끝났고 원본 저장소를 확인하지 못했어', wire('wireWork.worktree.err.createUnverified'));
        else if (!present) next = withError(record, 'broken', '만드는 중에 앱이 끝났고 작업트리가 만들어지지 않았어', wire('wireWork.worktree.err.createNotMade'));
        else if (record.sessionIds.some(id => linked(id, record.id) === false)) next = withError(record, 'broken', '만드는 중에 앱이 끝났어', wire('wireWork.worktree.err.createInterrupted'));
        else next = { ...withoutError(record), stage: 'ready' };
      }
      if (!next) continue;
      try { this.update(next); changed = true; } catch { /* Reconcile again at next startup. */ }
    }
    return changed;
  }

  /**
   * On renaming an app-created branch, update ownership names only in non-deleted records for the same repository as top
   * (matching source root or top itself is the worktree). Never call on branch switches because user branches remain user-owned. Return the number changed.
   */
  renameOwned(top: string, from: string, name: string): number {
    const here = this.containing(top);
    const root = here && samePath(here.dir, top) ? here.sourceRoot : top;
    let changed = 0;
    for (const record of [...this.records.values()]) {
      if (record.stage === 'removed' || record.branch !== from || !samePath(record.sourceRoot, root)) continue;
      this.update({ ...record, branch: name, lastUsedAt: new Date().toISOString() });
      changed++;
    }
    return changed;
  }

  /** Current status for one worktree. Never call Git outside the app workspace root. */
  async status(id: string, appRoot: string | null): Promise<WorktreeStatus> {
    const record = this.records.get(id);
    if (!record) throw new WireError(wire('wireWork.worktree.err.notFound'), '작업트리를 찾을 수 없어.');
    if (appRoot && !inScope(appRoot, record)) return { id, outOfRoot: true };
    if (record.stage !== 'ready' && record.stage !== 'preparing' && record.stage !== 'setup-failed' && record.stage !== 'recovery-needed') return record.error !== undefined ? { id, error: record.error, ...(record.errorI18n ? { errorI18n: record.errorI18n } : {}) } : { id, error: '아직 쓸 수 없는 작업트리야.', errorI18n: wire('wireWork.worktree.err.notUsable') };
    if (!await stat(record.dir).then(info => info.isDirectory(), () => false)) return { id, missing: true };
    // Isolated copies have no Git status. The 'copy-view' preview shows changes.
    if (record.kind === 'copy') return { id };
    try {
      const base = record.baseRef ? `refs/heads/${record.baseRef}` : record.baseOid;
      // Read HEAD, branch and changes together and verify the commit stayed put during comparison.
      const status = await readGit(record.dir, ['status', '--porcelain=v2', '--branch', '--no-ahead-behind', '--untracked-files=normal'], 20_000);
      checkStatus(status);
      const head = /^# branch\.oid ([\da-f]{40,64})$/im.exec(status.out)?.[1];
      const branch = /^# branch\.head (.+)$/m.exec(status.out)?.[1];
      const own = branch === '(detached)' ? undefined : branch;
      const [current, count] = await Promise.all([
        revParse(record.dir, 'HEAD'),
        readGit(record.dir, ['rev-list', '--left-right', '--count', `${base}...${head ?? 'HEAD'}`], 20_000),
      ]);
      if (current !== head) throw new WireError(wire('wireWork.worktree.mergeBlockedChanged'));
      const [behind, ahead] = count.code === 0 ? count.out.trim().split(/\s+/).map(Number) : [];
      return { id, ...(head ? { head } : {}), ...(own ? { branch: own, ownBranch: own === record.branch } : {}),
        ...(Number.isFinite(ahead) && Number.isFinite(behind) ? { ahead, behind } : {}),
        dirty: status.out.split(/\r?\n/).filter(line => line.length && !line.startsWith('# ')).length,
        ...(count.code !== 0 ? { error: `기준(${record.baseRef || record.baseOid.slice(0, 7)})과 비교하지 못했어. ${gitReason(count)}`,
          errorI18n: wire('wireWork.worktree.err.compareFailed', { base: record.baseRef || record.baseOid.slice(0, 7), reason: gitReason(count), ...{ reasonEn: gitReasonEn(count) } }) } : {}) };
    } catch (error) { return { id, error: error instanceof Error ? error.message : String(error), ...(wireOf(error) ? { errorI18n: wireOf(error) } : {}) }; }
  }
  // Merge and cleanup require the service to hold admin reservations on both source root and worktree before calling.

  private settle(next: WorktreeRecord): void {
    try { this.update(next); } catch { this.commit(next); }
  }

  /** Merge preview. Populate error if no destination exists. */
  async previewMerge(id: string): Promise<WorktreeMergePreview> {
    const record = this.records.get(id);
    if (!record) throw keyedError('작업트리를 찾을 수 없어.', wire('wireWork.worktree.err.notFound'));
    if (record.stage !== 'ready') throw keyedError(record.error ?? '지금은 합칠 수 없는 작업트리야.', record.error !== undefined ? record.errorI18n : wire('wireWork.worktree.err.cannotMerge'));
    return await mergePreview(record);
  }

  /**
   * Merge into the base branch. First commit pending changes (on failure only unstage and stop), recheck source conditions, record the step and merge or squash.
   * On conflict or failure use only non-destructive rollback (merge --abort, reset --merge). Require recovery for unexpected path changes or failed rollback or verification. Record successful merges.
   * Return blockers as blocked results. Throw code and state errors.
   */
  async merge(id: string, input: { method: WorktreeMergeMethod; message: string; expectHead: string }): Promise<WorktreeMergeResult> {
    const record = this.records.get(id);
    if (!record) throw new WireError(wire('wireWork.worktree.err.notFound'), '작업트리를 찾을 수 없어.');
    if (record.stage !== 'ready') throw keyedError(record.error ?? '지금은 합칠 수 없는 작업트리야.', record.error !== undefined ? record.errorI18n : wire('wireWork.worktree.err.cannotMerge'));
    if (!record.baseRef) throw keyedError(NO_BASE, wire('wireWork.worktree.err.noBase'));
    const message = input.message.trim();
    if (!message || message.length > 4000 || message.includes('\0')) throw new WireError(wire('wireWork.worktree.err.commitMessageNeeded'), '커밋 글을 적어 줘(4000자 이하).');
    const blocked = (text: string, i18n: WireText): WorktreeMergeResult => ({ outcome: 'blocked', message: text, messageI18n: i18n });
    const changed = () => blocked('작업트리가 바뀌었어. 다시 열어 줘.', wire('wireWork.worktree.mergeBlockedChanged'));
    if (!await isDirectory(record.dir)) throw new WireError(wire('wireWork.worktree.err.dirMissing'), '작업트리 폴더가 없어.');
    const head = await revParse(record.dir, 'HEAD');
    if (!head || head !== input.expectHead) return changed();
    if (await unresolved(record.dir)) return blocked('작업트리에 풀지 않은 충돌이 있어 합치지 않았어. 먼저 풀고 커밋해 줘.', wire('wireWork.worktree.mergeBlockedUnresolved'));
    const dirty = (await statusLines(record.dir)).length;
    if (!dirty && await isAncestor(record.dir, head, `refs/heads/${record.baseRef}`)) return blocked('합칠 변경이 없어. 이 작업트리의 커밋이 이미 기준 브랜치에 들어 있어.', wire('wireWork.worktree.mergeBlockedNothing'));
    // First commit pending changes in the worktree with this message. On failure unstage only, preserve files and stop.
    let worktreeHead = head;
    if (dirty) {
      const added = await gitRun(record.dir, ['add', '-A'], 120_000);
      const committed = added.code === 0 ? await gitRun(record.dir, ['commit', '-m', message], 180_000) : added;
      if (committed.code !== 0) {
        await gitRun(record.dir, ['reset', '-q'], 60_000).catch(() => undefined);
        const external = gitReason(committed);
        const why = { reason: external, reasonEn: gitReasonEn(committed) };
        return blocked(`작업트리의 커밋 안 한 변경을 커밋하지 못해 합치지 않았어. 파일은 그대로야. ${external}`, wire('wireWork.worktree.mergeBlockedCommitFailed', why));
      }
      const committedHead = await revParse(record.dir, 'HEAD');
      if (!committedHead) throw new WireError(wire('wireWork.worktree.err.headUnreadable'));
      worktreeHead = committedHead;
    }
    const lead = dirty ? '작업트리에는 커밋했어. ' : '';
    // Prepend a separately rendered commit notice for each language.
    const leadText = dirty ? wireReason(new WireError(wire('wireWork.worktree.mergeLead'))) : undefined;
    const leadArgs = { lead: leadText ? `${leadText.reason} ` : '', leadEn: leadText ? `${leadText.reasonEn} ` : '' };
    // Recheck the source because committing may change the affected file set.
    const target = await revParse(record.sourceRoot, `refs/heads/${record.baseRef}`, true);
    if (!target) throw new WireError(wire('wireWork.worktree.err.baseGone', { base: record.baseRef }));
    const planned = await plannedPaths(record, worktreeHead, target);
    const check = await sourceCheck(record, planned);
    if (check.sourceBranch === record.baseRef && check.sourceHead && check.sourceHead !== target) {
      return changed();
    }
    if (check.problems.length || !check.sourceHead) {
      const pieces = (check.problems.length ? check.problemsI18n : [wire('wireWork.worktree.problem.headUnreadable')]).map(item => wireReason(new WireError(item)));
      const why = { reason: pieces.map(piece => piece.reason).join(' '), reasonEn: pieces.map(piece => piece.reasonEn).join(' ') };
      return blocked(`${lead}${check.problems.join(' ') || '원본의 HEAD 를 읽지 못했어.'}`, wire('wireWork.worktree.mergeBlockedSource', { ...leadArgs, ...why }));
    }
    // Record the step. Throw without touching the source if saving fails.
    const startedAt = new Date().toISOString();
    // Save both trees, commit message and expected files to reconstruct a squash commit if the app exits before recording completion.
    const [sourceTree, worktreeTree] = input.method === 'squash'
      ? await Promise.all([revParse(record.sourceRoot, `${check.sourceHead}^{tree}`), revParse(record.dir, `${worktreeHead}^{tree}`)]) : [undefined, undefined];
    const step: WorktreeMergeStep = { phase: 'start', sourceHead: check.sourceHead, worktreeHead, method: input.method, startedAt,
      ...(sourceTree ? { sourceTree } : {}), ...(worktreeTree ? { worktreeTree } : {}),
      ...(input.method === 'squash' ? { message, ...(planned.length <= 500 ? { planned } : {}) } : {}) };
    this.update({ ...record, stage: 'merging', merge: step, lastUsedAt: startedAt });
    const phase = (value: WorktreeMergeStep['phase']) => {
      const now = this.records.get(id);
      if (now) try { this.update({ ...now, merge: { ...step, phase: value } }); } catch { /* Only the phase name is lost. The initial step is already recorded. */ }
    };
    // Run the merge.
    // shown renders reason in Korean and English. Translate only the app prefix and preserve raw Git text in both.
    let failure: { reason: string; shown: { reason: string; reasonEn: string }; conflicts: string[] } | undefined;
    phase(input.method === 'merge' ? 'merge' : 'squash');
    const root = record.sourceRoot;
    const run = input.method === 'merge'
      ? await gitRun(root, ['merge', '--no-ff', '--no-edit', '--no-overwrite-ignore', '-m', message, worktreeHead], 180_000)
      : await gitRun(root, ['merge', '--squash', '--no-overwrite-ignore', worktreeHead], 180_000);
    if (run.code !== 0) { const external = gitReason(run); failure = { reason: external, shown: { reason: external, reasonEn: gitReasonEn(run) }, conflicts: await conflictFiles(root) }; }
    else if (input.method === 'squash') {
      phase('squash-commit');
      const commit = await gitRun(root, ['commit', '-m', message], 180_000);
      if (commit.code !== 0) {
        const external = gitReason(commit);
        const why = { reason: external, reasonEn: gitReasonEn(commit) };
        failure ={ reason: `합친 내용을 커밋하지 못했어. ${external}`, shown: wireReason(new WireError(wire('wireWork.worktree.err.squashCommitFailed', why))), conflicts: [] };
      }
    }
    const latest = (): WorktreeRecord => this.records.get(id) ?? record;
    if (failure) {
      // On conflict or failure, check for changes outside the expected paths and use only non-destructive rollback.
      const undone = await undoSource(root, input.method, check.sourceHead, new Set(planned));
      if (!undone.ok) return await this.recoveryNeeded(latest(), `${lead}${failure.reason} ${undone.why}`, undone.whyI18n({ reason: `${leadArgs.lead}${failure.shown.reason}`, reasonEn: `${leadArgs.leadEn}${failure.shown.reasonEn}` }));
      const { merge: _step, ...rest } = latest();
      this.settle({ ...rest, stage: 'ready', lastUsedAt: new Date().toISOString() });
      if (failure.conflicts.length) {
        const count = failure.conflicts.length;
        return { outcome: 'conflict', conflicts: failure.conflicts, message: `${lead}충돌이 나서 원본은 합치기 전으로 되돌렸어. 충돌 파일 ${count}개. 작업트리에서 기준 브랜치를 받아 풀어 줘.`,
          messageI18n: dirty ? wire('wireWork.worktree.mergeConflictCommitted', { count }) : wire('wireWork.worktree.mergeConflict', { count }) };
      }
      return { outcome: 'failed', message: `${lead}합치지 못했어. 원본은 합치기 전으로 되돌렸어. ${failure.reason}`, messageI18n: wire('wireWork.worktree.mergeFailed', { ...leadArgs, ...failure.shown }) };
    }
    // Merge succeeded.
    const resultOid = await revParse(root, 'HEAD');
    if (!resultOid || resultOid === check.sourceHead) {
      const { merge: _step, ...rest } = latest();
      this.settle({ ...rest, stage: 'ready' });
      return blocked(`${lead}합칠 변경이 없었어. 원본은 그대로야.`, wire('wireWork.worktree.mergeNoChange', leadArgs));
    }
    const { merge: _step, ...rest } = latest();
    const now = new Date().toISOString();
    this.settle({ ...rest, stage: 'ready', lastUsedAt: now, merged: [...(rest.merged ?? []), { sourceOid: worktreeHead, resultOid, method: input.method, at: now }].slice(-100) });
    const mergedArgs = { base: record.baseRef, oid: resultOid.slice(0, 7) };
    const mergedI18n = dirty ? (input.method === 'squash' ? wire('wireWork.worktree.mergedCommittedSquash', mergedArgs) : wire('wireWork.worktree.mergedCommittedMerge', mergedArgs))
      : (input.method === 'squash' ? wire('wireWork.worktree.mergedSquash', mergedArgs) : wire('wireWork.worktree.mergedMerge', mergedArgs));
    return { outcome: 'merged', resultOid, message: `${lead}${record.baseRef} 에 ${input.method === 'squash' ? '한 커밋으로' : '커밋 그대로'} 합쳤어(${resultOid.slice(0, 7)}). 다 썼으면 작업트리를 정리해.`, messageI18n: mergedI18n };
  }

  /** Rollback or verification failed. Leave the source untouched, flag recovery and record a source status summary. */
  private async recoveryNeeded(record: WorktreeRecord, why: string, whyI18n: WireText): Promise<WorktreeMergeResult> {
    const status = await statusSummary(record.sourceRoot);
    const hint = '원본 저장소에서 합치기를 마무리하거나 되돌려 줘(git merge --abort 등).';
    this.settle({ ...withError(record, 'recovery-needed', `${why.trim()} ${hint}`.slice(0, 1900).replace(/[\uD800-\uDBFF]$/, ''), whyI18n), recoveryStatus: status.join('\n') });
    return { outcome: 'recovery-needed', status, message: `${why.trim()} ${hint}`, messageI18n: whyI18n };
  }

  /** On startup, require recovery for 'merging' records if the source has MERGE_HEAD, staged changes or a changed HEAD. Otherwise mark ready and unmerged. */
  private async settleMerging(record: WorktreeRecord): Promise<WorktreeRecord> {
    const step = record.merge;
    const { merge: _step, ...rest } = record;
    const needed = async (why: string, whyI18n?: WireText): Promise<WorktreeRecord> => {
      const status = await statusSummary(record.sourceRoot).catch(() => []);
      return { ...withError(record, 'recovery-needed', `${why} 원본 저장소에서 합치기를 마무리하거나 되돌려 줘(git merge --abort 등).`, whyI18n), recoveryStatus: status.join('\n') };
    };
    if (!step) return await needed('합치는 중에 앱이 끝났어.', wire('wireWork.worktree.err.mergeInterrupted'));
    try {
      if (await mergeInProgress(record.sourceRoot) || await trackedDirty(record.sourceRoot)) return await needed('합치는 중에 앱이 끝났고 원본에 합치다 만 변경이 남아 있어.', wire('wireWork.worktree.err.mergeLeftover'));
      const head = await revParse(record.sourceRoot, 'HEAD');
      if (head === step.sourceHead) return { ...withoutError(rest), stage: 'ready' };
      if (head && await squashLanded(record.sourceRoot, step, head)) {
        const now = new Date().toISOString();
        return { ...withoutError(rest), stage: 'ready', merged: [...(rest.merged ?? []), { sourceOid: step.worktreeHead, resultOid: head, method: step.method, at: now }].slice(-100) };
      }
      return await needed('합치는 중에 앱이 끝났고 원본 HEAD 가 합치기 전과 달라졌어.', wire('wireWork.worktree.err.mergeHeadMoved'));
    } catch (error) { return await needed(`합치는 중에 앱이 끝났고 원본을 확인하지 못했어. ${error instanceof Error ? error.message : String(error)}`, wire('wireWork.worktree.err.mergeCheckFailed', wireReason(error))); }
  }

  /** Recheck after the user finishes or reverts in the source. A clean source at pre-merge HEAD becomes ready. If the worktree commit is included, record the merge and mark ready. */
  async recheck(id: string): Promise<WorktreeMergeResult> {
    const record = this.records.get(id);
    if (!record) throw new WireError(wire('wireWork.worktree.err.notFound'), '작업트리를 찾을 수 없어.');
    if (record.stage !== 'recovery-needed') throw new WireError(wire('wireWork.worktree.err.notRecovery'), '복구 필요 상태가 아니야.');
    const step = record.merge;
    const root = record.sourceRoot;
    const still = async (why: string, whyI18n: WireText): Promise<WorktreeMergeResult> => {
      const status = await statusSummary(root).catch(() => []);
      this.settle({ ...record, recoveryStatus: status.join('\n') });
      return { outcome: 'recovery-needed', status, message: `${why} 원본 저장소에서 합치기를 마무리하거나 되돌려 줘(git merge --abort 등).`, messageI18n: whyI18n };
    };
    if (!step) return await still('복구할 합치기 기록이 없어.', wire('wireWork.worktree.recheckNoRecord'));
    if (await mergeInProgress(root) || await trackedDirty(root)) return await still('원본에 합치다 만 변경이 아직 남아 있어.', wire('wireWork.worktree.recheckLeftover'));
    const head = await revParse(root, 'HEAD');
    const { merge: _step, recoveryStatus: _status, ...rest } = withoutError(record);
    if (head === step.sourceHead) {
      this.settle({ ...rest, stage: 'ready' });
      return { outcome: 'rechecked', message: '원본이 합치기 전 상태야. 합치지 않았어. 다시 합칠 수 있어.', messageI18n: wire('wireWork.worktree.recheckBefore') };
    }
    if (head && await isAncestor(root, step.worktreeHead, head)) {
      const now = new Date().toISOString();
      this.settle({ ...rest, stage: 'ready', merged: [...(rest.merged ?? []), { sourceOid: step.worktreeHead, resultOid: head, method: step.method, at: now }].slice(-100) });
      return { outcome: 'rechecked', resultOid: head, message: `이 작업트리의 커밋이 원본(${head.slice(0, 7)})에 들어 있어 합친 것으로 기록했어.`, messageI18n: wire('wireWork.worktree.recheckLanded', { oid: head.slice(0, 7) }) };
    }
    if (head && await squashLanded(root, step, head)) {
      const now = new Date().toISOString();
      this.settle({ ...rest, stage: 'ready', merged: [...(rest.merged ?? []), { sourceOid: step.worktreeHead, resultOid: head, method: step.method, at: now }].slice(-100) });
      return { outcome: 'rechecked', resultOid: head, message: `squash 로 합친 커밋(${head.slice(0, 7)})이 원본에 들어 있어 합친 것으로 기록했어.`, messageI18n: wire('wireWork.worktree.recheckSquashLanded', { oid: head.slice(0, 7) }) };
    }
    return await still('원본 HEAD 가 합치기 전과 달라졌고 이 작업트리의 커밋은 아직 들어 있지 않아.', wire('wireWork.worktree.recheckMoved'));
  }

  /**
   * After conflicts, merge the base into the worktree only with no uncommitted changes. Leave conflicts there, preserve the source and return conflicting files.
   * The caller reserves the worktree.
   */
  async syncBase(id: string): Promise<WorktreeMergeResult> {
    const record = this.records.get(id);
    if (!record) throw new WireError(wire('wireWork.worktree.err.notFound'), '작업트리를 찾을 수 없어.');
    if (record.stage !== 'ready') throw keyedError(record.error ?? '지금은 기준을 받을 수 없는 작업트리야.', record.error !== undefined ? record.errorI18n : wire('wireWork.worktree.err.cannotSync'));
    if (!record.baseRef) throw keyedError(NO_BASE, wire('wireWork.worktree.err.noBase'));
    if (record.baseRef.startsWith('-') || !await branchExists(record.dir, record.baseRef)) throw new WireError(wire('wireWork.worktree.err.baseNotFound', { base: record.baseRef }), `기준 브랜치(${record.baseRef})를 찾을 수 없어.`);
    if (!await isDirectory(record.dir)) throw new WireError(wire('wireWork.worktree.err.dirMissing'), '작업트리 폴더가 없어.');
    // Refuse to merge the base into a different branch or detached HEAD. Block on unresolved conflicts from a previous base merge
    // and explain the conflict specifically instead of reporting only uncommitted changes.
    const current = await gitRun(record.dir, ['symbolic-ref', '--short', '--quiet', 'HEAD'], 10_000);
    const currentBranch = current.code === 0 ? current.out.trim() : '';
    if (!currentBranch || currentBranch !== record.branch) return { outcome: 'blocked', message: `작업트리 폴더가 지금 기록된 브랜치(${record.branch})가 아니라 기준을 받지 않았어.`, messageI18n: wire('wireWork.worktree.sync.branchMismatch', { branch: record.branch }) };
    if (await mergeInProgress(record.dir)) return { outcome: 'blocked', message: '앞에서 받은 기준의 충돌이 아직 풀리지 않았어. 충돌을 풀고 커밋한 뒤 다시 해 줘.', messageI18n: wire('wireWork.worktree.sync.unresolved') };
    if ((await statusLines(record.dir)).length) return { outcome: 'blocked', message: '작업트리에 커밋 안 한 변경이 있어. 먼저 커밋하라고 알려 줘.', messageI18n: wire('wireWork.worktree.sync.dirty') };
    // As in source merge checks, reject incoming paths matching untracked or ignored worktree files to prevent overwrites.
    const incoming = await incomingPaths(record);
    const risks = await overwriteRisks(record.dir, incoming);
    if (risks.length) {
      return { outcome: 'blocked', message: `기준 브랜치에서 받아 올 파일과 같은 이름의 추적 안 된·무시된 파일이 작업트리에 있어 덮어쓸 수 있어(${risks.slice(0, 5).join(', ')}${risks.length > 5 ? ` 외 ${risks.length - 5}개` : ''}). 옮기거나 지운 뒤 다시 해 줘.`,
        messageI18n: risks.length > 5 ? wire('wireWork.worktree.sync.overwriteRiskMore', { paths: risks.slice(0, 5).join(', '), more: risks.length - 5 }) : wire('wireWork.worktree.sync.overwriteRisk', { paths: risks.join(', ') }) };
    }
    const run = await gitRun(record.dir, ['merge', '--no-edit', '--no-overwrite-ignore', record.baseRef], 180_000);
    if (run.code === 0) {
      const upToDate = /Already up to date/i.test(run.out);
      return { outcome: 'synced', message: upToDate ? '이미 기준 브랜치의 변경을 다 받은 상태야.' : `기준 브랜치(${record.baseRef})를 작업트리에 받았어. 충돌은 없었어.`,
        messageI18n: upToDate ? wire('wireWork.worktree.syncedUpToDate') : wire('wireWork.worktree.synced', { base: record.baseRef }) };
    }
    const conflicts = await conflictFiles(record.dir);
    if (conflicts.length) return { outcome: 'sync-conflict', conflicts, message: `기준 브랜치(${record.baseRef})를 받다가 충돌 ${conflicts.length}개가 났어. 작업트리에 충돌을 남겨 뒀어.`,
      messageI18n: wire('wireWork.worktree.syncConflict', { base: record.baseRef, count: conflicts.length }) };
    if (await mergeInProgress(record.dir)) await gitRun(record.dir, ['merge', '--abort'], 60_000).catch(() => undefined);
    return { outcome: 'failed', message: `기준 브랜치를 받지 못했어. ${gitReason(run)}`, messageI18n: wire('wireWork.worktree.sync.failed', { reason: gitReason(run), ...{ reasonEn: gitReasonEn(run) } }) };
  }

  /**
   * Use the saved sourceRoot for cleanup Git commands if still the main repository. If missing or a linked worktree,
   * locate the main repository via this worktree's common Git directory. Fall back to the saved value if unresolved.
   */
  async managedSourceRoot(record: WorktreeRecord): Promise<string> {
    const stored = await gitMainTop(record.sourceRoot);
    if (stored && samePath(stored, record.sourceRoot)) return record.sourceRoot;
    return await gitMainTop(record.dir) ?? record.sourceRoot;
  }

  /** Recompute the cleanup preview immediately before cleanup. Never rely on a previous merged flag. */
  async previewClean(id: string): Promise<WorktreeCleanPreview> {
    const record = this.records.get(id);
    if (!record) throw new WireError(wire('wireWork.worktree.err.notFound'), '작업트리를 찾을 수 없어.');
    if (!CLEANABLE.includes(record.stage)) throw new WireError(record.stage === 'removed' ? wire('wireWork.worktree.err.alreadyCleaned') : wire('wireWork.worktree.err.cannotClean'), record.stage === 'removed' ? '이미 정리한 작업트리야.' : '지금은 정리할 수 없는 상태야.');
    return await cleanPreview({ ...record, sourceRoot: await this.managedSourceRoot(record) });
  }

  /**
   * Refuse potential data loss without discard. Check the branch only after successful `git worktree remove [--force]`. Delete automatically only if app-owned
   * and its OID matches the last merged worktree commit. Otherwise require explicit deleteBranch selection. Preserve the record if directory removal fails.
   */
  async clean(id: string, input: { discard: boolean; deleteBranch: boolean }): Promise<WorktreeMergeResult> {
    const record = this.records.get(id);
    if (!record) throw new WireError(wire('wireWork.worktree.err.notFound'), '작업트리를 찾을 수 없어.');
    if (!CLEANABLE.includes(record.stage)) throw new WireError(record.stage === 'removed' ? wire('wireWork.worktree.err.alreadyCleaned') : wire('wireWork.worktree.err.cannotClean'), record.stage === 'removed' ? '이미 정리한 작업트리야.' : '지금은 정리할 수 없는 상태야.');
    // Delete only a verified real, non-link path directly under the managed location recorded at creation. Check that location even after workspace root changes.
    if (!await underManaged(record)) throw new WireError(wire('wireWork.worktree.err.notManaged'), '앱이 만든 위치의 작업트리가 아니라 정리하지 않아.');
    if (await locationDetached(record)) throw new WireError(wire('wireWork.worktree.err.locationMissing'), '작업트리를 둔 위치를 쓸 수 없어 정리하지 않아. 외장 디스크가 연결됐는지 확인해 줘.');
    // Use the currently verified main repository so a comparison worktree can be removed even after its originating worktree is gone.
    const root = await this.managedSourceRoot(record);
    const preview = await cleanPreview({ ...record, sourceRoot: root });
    if (preview.error) throw keyedError(preview.error, preview.errorI18n);
    if (preview.lose.count > 0 && !input.discard) {
      return { outcome: 'blocked', message: `잃을 것이 ${preview.lose.count}개 있어 정리하지 않았어. 목록을 확인하고 '모두 버리고 지우기'로 다시 해 줘.`, messageI18n: wire('wireWork.worktree.cleanBlocked', { count: preview.lose.count }) };
    }
    // A missing directory has nothing to lose. Clean up only the remaining Git registration and close the record.
    const removed = preview.missing ? await gitRun(root, ['worktree', 'prune'], 60_000)
      : await gitRun(root, ['worktree', 'remove', ...(input.discard ? ['--force'] : []), record.dir], 180_000);
    if (removed.code !== 0) throw new WireError(wire('wireWork.worktree.err.removeFailed', { reason: gitReason(removed), ...{ reasonEn: gitReasonEn(removed) } }), `작업트리 폴더를 지우지 못했어. ${gitReason(removed)}`);
    const notes: string[] = [preview.missing ? /* i18n-keep: Log text only. The UI uses messageI18n */ '작업트리 폴더는 이미 없었어.' : '작업트리 폴더를 지웠어.'];
    let cleanedI18n = wire('wireWork.worktree.cleaned');
    const branch = record.branch;
    const oid = await revParse(root, `refs/heads/${branch}`);
    const auto = await autoDeletable(root, record, oid);
    if (oid && (auto || (input.deleteBranch && branch !== record.baseRef))) {
      const deleted = await gitRun(root, ['branch', '-D', branch], 30_000);
      notes.push(deleted.code === 0 ? `브랜치(${branch})도 지웠어.` : `브랜치(${branch})는 지우지 못했어. ${gitReason(deleted)}`);
      cleanedI18n = deleted.code === 0 ? wire('wireWork.worktree.cleanedBranchDeleted', { branch }) : wire('wireWork.worktree.cleanedBranchFailed', { branch, reason: gitReason(deleted), ...{ reasonEn: gitReasonEn(deleted) } });
    } else if (oid) { notes.push(`브랜치(${branch})는 남겨 뒀어.`); cleanedI18n = wire('wireWork.worktree.cleanedBranchKept', { branch }); }
    const { merge: _step, recoveryStatus: _status, ...rest } = record;
    this.settle({ ...rest, sourceRoot: root, stage: 'removed', lastUsedAt: new Date().toISOString() });
    return { outcome: 'cleaned', message: `${notes.join(' ')} 이 작업트리의 대화는 남고 작업 폴더가 없어 잠겨.`, messageI18n: cleanedI18n };
  }

  // Isolated copies for non-Git directories. The service must reserve the target before calling.

  private copyRecord(id: string): WorktreeRecord & { copy: NonNullable<WorktreeRecord['copy']> } {
    const record = this.records.get(id);
    if (!record) throw new WireError(wire('wireWork.worktree.err.copyNotFound'), '격리 복사본을 찾을 수 없어.');
    if (record.kind !== 'copy' || !record.copy) throw new WireError(wire('wireWork.worktree.err.notCopy'), '격리 복사본이 아니야.');
    return record as WorktreeRecord & { copy: NonNullable<WorktreeRecord['copy']> };
  }

  /**
   * Verify a non-Git source, authorization (inside the app workspace or matching a registered project) and a destination outside the source.
   * Scan and check limits before creating anything. Save 'creating', copy, write the manifest and return an unsaved 'ready' record. The caller saves it with the conversation.
   * On copy failure remove only directories created by this call and mark the record 'broken'.
   */
  async createCopy(input: WorktreeCreateInput): Promise<WorktreeRecord> {
    const existing = this.byRequest(input.requestId);
    if (existing?.stage === 'ready') return existing;
    if (existing?.stage === 'removed') throw new WireError(wire('wireWork.worktree.err.copyRemoved'), '이 요청으로 만든 격리 복사본은 이미 정리했어. 새 요청으로 다시 보내 줘.');
    if (this.creating.has(input.requestId) || existing?.stage === 'creating') throw new WireError(wire('wireWork.worktree.err.copyBusy'), '격리 복사본을 만들고 있어. 잠시 뒤 다시 확인해 줘.');
    this.creating.add(input.requestId);
    let pending: WorktreeRecord | undefined;
    let madeDir: string | undefined;
    try {
      const top = await realpath(input.folder);
      // Reject overly broad directories before enumerating them.
      if (isBroadRoot(top)) throw new WireError(wire('wireWork.broadScope.copy'));
      if (!(await stat(top)).isDirectory()) throw new WireError(wire('wireWork.worktree.err.copyNotDir'), '폴더가 아니라 격리 복사본을 만들 수 없어.');
      if (await gitScopeTop(top)) throw new WireError(wire('wireWork.worktree.err.copyIsGit'), '이 폴더는 Git 저장소라 격리 복사본이 아니라 새 작업트리로 시작해 줘.');
      const appRoot = await realpath(input.appRoot);
      const project = input.projects.find(item => samePath(top, item.path));
      if (!within(appRoot, top) && !project) {
        if (input.projects.some(item => within(item.path, top))) throw new WireError(wire('wireWork.worktree.err.copyProjectSub'), '등록한 프로젝트의 하위 폴더라 격리 복사본을 만들 수 없어. 프로젝트 폴더 자체에서 시작해 줘.');
        throw new WireError(wire('wireWork.worktree.err.copyOutside'), '이 폴더는 앱 작업 폴더나 등록한 프로젝트 밖이라 격리 복사본을 만들 수 없어.');
      }
      const id = existing?.id ?? randomUUID();
      const parent = join(input.worktreeRoot ? await realSaveRoot(input.worktreeRoot) : appRoot, WORKTREE_FOLDER);
      const dir = join(parent, worktreeDirName(top, id));
      const refuse = new WireError(wire('wireWork.worktree.err.copyRootInside'), '작업트리를 두는 위치(앱 작업 루트나 설정한 새 작업트리 위치)가 이 폴더 안이라 복사본을 둘 곳이 없어. 위치를 이 폴더 바깥 상위 폴더로 바꿔 줘.');
      if (within(top, dir)) throw refuse;
      await mkdir(parent, { recursive: !input.worktreeRoot, mode: 0o700 }).catch(error => { if (!input.worktreeRoot || error.code !== 'EEXIST') throw error; });
      const parentReal = await realpath(parent);
      if (!samePath(parentReal, parent)) throw new WireError(wire('wireWork.worktree.err.copyParentRedirect', { parent }), `복사본 폴더(${parent})가 다른 곳을 가리켜서 쓸 수 없어.`);
      if (within(top, join(parentReal, basename(dir)))) throw refuse;
      // Copies inside a parent repository would appear as Git directories again and mix with its untracked files.
      // Allow an ignored parent or an ignored future copy directory (e.g. `.lair-worktrees/*` ignores only children). Reject failed checks.
      const repo = await gitTop(parentReal);
      const parentRel = repo ? relative(repo, parentReal).split(sep).join('/') : '';
      const copyRel = repo ? relative(repo, join(parentReal, basename(dir))).split(sep).join('/') : '';
      if (repo && !(await ignoredByTop(repo, parentRel)) && !(await ignoredByTop(repo, copyRel))) throw new WireError(wire('wireWork.worktree.err.copyRootInRepo'), '앱 작업 루트가 Git 저장소 안이라 격리 복사본을 둘 곳이 없어. 작업 루트를 저장소 바깥 상위 폴더로 바꾸거나 .lair-worktrees 를 그 저장소에서 무시해 줘.');
      if (await lstat(dir).then(() => true, () => false)) throw new WireError(wire('wireWork.worktree.err.copyDirExists', { dir }), `복사본 폴더(${dir})가 이미 있어. 덮지 않았어.`);
      // Scan first and create nothing if limits are exceeded.
      const scan = await scanFolder(top, { files: COPY_FILE_LIMIT, bytes: COPY_BYTE_LIMIT });
      if (scan.over) throw scan.overI18n ? new WireError(scan.overI18n, scan.over) : new Error(scan.over);
      const manifestFile = join(this.store.directory, 'worktree-copy', `${id}.json`);
      const now = new Date().toISOString();
      pending = { id, kind: 'copy', sourceRoot: top, ...(project ? { projectId: project.id } : {}), dir, managedDir: parentReal, branch: '', baseRef: '', baseOid: '', stage: 'creating',
        sessionIds: [input.sessionId], requestId: input.requestId, createdAt: existing?.createdAt ?? now, lastUsedAt: now,
        copy: { manifestFile, included: scan.files, bytes: scan.bytes, excluded: scan.excluded } };
      this.update(pending);
      await mkdir(dir, { mode: 0o700 });
      madeDir = dir;
      const manifest = await copyScanned(top, dir, id, top, scan);
      await writeManifest(manifestFile, manifest);
      return { ...pending, stage: 'ready', dir: await realpath(dir).catch(() => dir), copy: { manifestFile, ...manifestCounts(manifest) } };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // Remove only directories created by this call to avoid partial copies. rm follows no links and leaves the source untouched.
      if (madeDir) await rm(madeDir, { recursive: true, force: true }).catch(() => undefined);
      if (pending) this.fail(pending, reason, error instanceof WireError ? error.i18n : undefined);
      throw error;
    } finally { this.creating.delete(input.requestId); }
  }

  /** Preview application only for usable copies. */
  async previewCopyApply(id: string): Promise<CopyApplyPreview> {
    const record = this.copyRecord(id);
    if (record.stage !== 'ready') throw keyedError(record.error ?? '지금은 반영할 수 없는 복사본이야.', record.error !== undefined ? record.errorI18n : wire('wireWork.worktree.err.cannotApplyCopy'));
    const manifest = await readManifest(record.copy.manifestFile, record.id);
    return (await previewApply(record.sourceRoot, record.dir, manifest)).preview;
  }

  /** Apply changes and save manifest updates and the record summary here. The caller reserves both source and copy. */
  async applyCopy(id: string, expect: string): Promise<CopyChangeResult> {
    const record = this.copyRecord(id);
    if (record.stage !== 'ready') throw keyedError(record.error ?? '지금은 반영할 수 없는 복사본이야.', record.error !== undefined ? record.errorI18n : wire('wireWork.worktree.err.cannotApplyCopy'));
    const manifest = await readManifest(record.copy.manifestFile, record.id);
    const backupRoot = join(dirname(record.dir), `${basename(record.dir)}-backup`);
    if (basename(dirname(record.dir)) !== WORKTREE_FOLDER) throw new WireError(wire('wireWork.worktree.err.copyNotManaged'), '앱이 만든 위치의 복사본이 아니라 반영하지 않아.');
    const done = await applyCopy({ sourceRoot: record.sourceRoot, dir: record.dir, manifest, expect, backupRoot });
    if (done.changed) {
      // Save the manifest first. Failure would invalidate the next application, so report it without updating the record.
      try { await writeManifest(record.copy.manifestFile, done.manifest); }
      catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new WireError(wire('wireWork.worktree.err.manifestSaveFailed', { ...wireReason(error) }),`반영은 했지만 명세를 저장하지 못했어. 다음 반영 전에 복사본을 정리하고 다시 시작해 줘. ${reason}`);
      }
      const results = done.result.results ?? [];
      const count = (kind: string) => results.filter(item => item.result === kind).length;
      this.settle({ ...record, lastUsedAt: new Date().toISOString(),
        copy: { manifestFile: record.copy.manifestFile, ...manifestCounts(done.manifest),
          lastApply: { at: new Date().toISOString(), written: count('written'), skipped: count('skipped'), failed: count('failed'), ...(done.result.backupDir ? { backupDir: done.result.backupDir } : {}) } } });
    }
    return done.result;
  }

  /** Cleanup risks losing modified and new files whose changes have yet to be applied. */
  async previewCopyClean(id: string): Promise<CopyCleanPreview> {
    const record = this.copyRecord(id);
    if (record.stage !== 'ready' && record.stage !== 'broken') throw new WireError(record.stage === 'removed' ? wire('wireWork.worktree.err.copyAlreadyCleaned') : wire('wireWork.worktree.err.copyCannotClean'), record.stage === 'removed' ? '이미 정리한 복사본이야.' : '지금은 정리할 수 없는 상태야.');
    if (record.stage === 'broken') {
      // A copy marked broken at startup due to a missing disk may contain unapplied files after reconnection. Check actual changes against the manifest.
      if (await stat(record.dir).then(() => false, () => true)) return { missing: true as const, changed: 0, added: 0, lose: { count: 0, names: [] } };
      // Assume no loss only if the manifest is absent (interrupted copy). Report unreadable or malformed manifests to prevent unchecked deletion of unapplied files.
      if (await stat(record.copy.manifestFile).then(() => false, () => true)) return { changed: 0, added: 0, lose: { count: 0, names: [] } };
      return previewClean(record.dir, await readManifest(record.copy.manifestFile, record.id));
    }
    return await previewClean(record.dir, await readManifest(record.copy.manifestFile, record.id));
  }

  /**
   * Refuse possible loss without discard. Delete only the recorded directory after verifying the path matches the record and is a direct child
   * of .lair-worktrees under the app workspace root. Preserve <name>-backup and the manifest. Mark the record 'removed'.
   */
  async cleanCopy(id: string, input: { discard: boolean }, appRoot: string): Promise<CopyChangeResult> {
    const record = this.copyRecord(id);
    if (record.stage !== 'ready' && record.stage !== 'broken') throw new WireError(record.stage === 'removed' ? wire('wireWork.worktree.err.copyAlreadyCleaned') : wire('wireWork.worktree.err.copyCannotClean'), record.stage === 'removed' ? '이미 정리한 복사본이야.' : '지금은 정리할 수 없는 상태야.');
    if (await locationDetached(record)) throw new WireError(wire('wireWork.worktree.err.locationMissing'), '작업트리를 둔 위치를 쓸 수 없어 정리하지 않아. 외장 디스크가 연결됐는지 확인해 줘.');
    const preview = await this.previewCopyClean(id);
    if (preview.error) throw keyedError(preview.error, preview.errorI18n);
    if (preview.lose.count > 0 && !input.discard) {
      return { outcome: 'blocked', message: `반영하지 않은 파일이 ${preview.lose.count}개 있어 정리하지 않았어. 목록을 확인하고 '모두 버리고 지우기'로 다시 해 줘.`, messageI18n: wire('wireWork.worktree.copy.msgCleanBlocked', { count: preview.lose.count }) };
    }
    const removed = await removeCopyDir({ dir: record.dir, expectedName: worktreeDirName(record.sourceRoot, record.id), managedFolder: WORKTREE_FOLDER, appRoot, ...(record.managedDir ? { managedDir: record.managedDir } : {}) });
    this.settle({ ...withoutError(record), stage: 'removed', lastUsedAt: new Date().toISOString() });
    return { outcome: 'cleaned', message: `${removed === 'missing' ? '복사본 폴더는 이미 없었어.' : '복사본 폴더를 지웠어.'} 덮어쓴 원래 파일의 백업 폴더는 남겨 뒀어. 이 복사본의 대화는 남고 작업 폴더가 없어 잠겨.`,
      messageI18n: removed === 'missing' ? wire('wireWork.worktree.copy.msgCleanedMissing') : wire('wireWork.worktree.copy.msgCleaned') };
  }

}

/**
 * Verify the recorded directory lies directly under the app-managed .lair-worktrees location. Compare against the real path of managedDir recorded at creation
 * or check the parent name for legacy records. In both cases the directory must match its real path and cannot be a link.
 */
/** Was this record created inside the app workspace or directly under .lair-worktrees at the configured worktree location? */
function inScope(appRoot: string, record: WorktreeRecord): boolean {
  return within(appRoot, record.dir) || Boolean(record.managedDir && basename(record.managedDir) === WORKTREE_FOLDER && samePath(dirname(record.dir), record.managedDir));
}

/** Distinguish a missing directory from a disconnected disk where both recorded managed location and parent are absent. Cleanup would lose only the record and Git registration for a worktree still on disk. */
export async function locationDetached(record: WorktreeRecord): Promise<boolean> {
  if (!record.managedDir) return false;
  const gone = (path: string) => stat(path).then(info => !info.isDirectory(), () => true);
  return await gone(record.managedDir) && await gone(dirname(record.managedDir));
}

async function underManaged(record: WorktreeRecord): Promise<boolean> {
  if (!record.managedDir && basename(dirname(record.dir)) !== WORKTREE_FOLDER) return false;
  if (record.managedDir && basename(record.managedDir) !== WORKTREE_FOLDER) return false;
  try {
    const info = await lstat(record.dir);
    if (info.isSymbolicLink() || !info.isDirectory()) return false;
    const [real, parent] = await Promise.all([realpath(record.dir), realpath(dirname(record.dir))]);
    if (!samePath(real, record.dir) || !samePath(dirname(real), parent)) return false;
    return record.managedDir ? samePath(parent, record.managedDir) : true;
  } catch (error) {
    // Pass location checks for an already missing directory since there is nothing to delete. Git reports the missing directory.
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
  }
}

/** Real path of the common Git directory, used as the repository-wide admin lock key. Throw outside repositories. */
export async function gitCommonDir(folder: string): Promise<string> {
  const real = await realpath(folder);
  const result = await gitRun(real, ['rev-parse', '--git-common-dir'], 10_000);
  const out = result.out.trim();
  if (result.code !== 0 || !out) throw new WireError(wire('wireWork.worktree.err.commonDirUnknown'), 'Git 저장소의 공통 디렉터리를 확인하지 못했어.');
  return await realpath(isAbsolute(out) ? out : join(real, out));
}

/** Conversation notice for isolated copy creation. */
export function copyNotice(record: WorktreeRecord): string {
  const copy = record.copy;
  return `격리 복사본에서 시작했어 · ${basename(record.sourceRoot)}${copy ? `(파일 ${copy.included.toLocaleString('en-US')}개 복사, ${copy.excluded.toLocaleString('en-US')}개 뺌)` : ''}. 복사본은 파일 작업을 나누는 것이지 보안 경계가 아니야. 원래 폴더에는 반영을 눌러야 들어가.`;
}

/** Key and arguments matching copyNotice. Preserve its wording. */
export function copyNoticeWire(record: WorktreeRecord): WireText {
  const copy = record.copy;
  const name = basename(record.sourceRoot);
  return copy
    ? wire('wireWork.worktree.copyStartedCounts', { name, included: copy.included.toLocaleString('en-US'), excluded: copy.excluded.toLocaleString('en-US') })
    : wire('wireWork.worktree.copyStarted', { name });
}

/** Render wire text in English (wireKo for Korean) only for bilingual suffixes like reason and reasonEn in wireWork.held.*. */
const wireEn = (value: WireText): string => (wireTable.in as unknown as (language: 'en', key: string, params?: Record<string, string | number>) => string)('en', value.key, value.args);

/** Key and arguments matching worktreeNotice. Render setup, ignored-file copy and initial state notes from individual wire keys into notes (Korean) and notesEn (English). */
export function worktreeNoticeWire(record: WorktreeRecord, autoTitle?: string, extras: WireText[] = []): WireText {
  const base = record.baseRef || record.baseOid.slice(0, 7);
  const notes = extras.map(wireKo).join(' ');
  const args = { notes, notesEn: extras.map(wireEn).join(' ') };
  if (autoTitle === undefined) return extras.length ? wire('wireWork.worktree.startedWithNotes', { branch: record.branch, base, ...args }) : wire('wireWork.worktree.started', { branch: record.branch, base });
  const title = firstLine(autoTitle);
  if (extras.length) return title ? wire('wireWork.worktree.startedAutoWithNotes', { title, branch: record.branch, base, ...args }) : wire('wireWork.worktree.startedAutoUntitledWithNotes', { branch: record.branch, base, ...args });
  return title ? wire('wireWork.worktree.startedAuto', { title, branch: record.branch, base }) : wire('wireWork.worktree.startedAutoUntitled', { branch: record.branch, base });
}

/** Rethrow stored errors with their paired wire key, available only for fixed app messages. */
function keyedError(sentence: string, i18n: WireText | undefined): Error {
  return i18n ? new WireError(i18n, sentence) : new Error(sentence);
}

/** Update record error text and wire key together. Omit errorI18n for external messages to clear any old key. */
export function withError(record: WorktreeRecord, stage: WorktreeStage, error: string, errorI18n?: WireText): WorktreeRecord {
  const { errorI18n: _old, ...rest } = record;
  return { ...rest, stage, error, ...(errorI18n ? { errorI18n } : {}) };
}

/** Clear both recorded error text and its wire key. */
export function withoutError<T extends { error?: string; errorI18n?: WireText }>(record: T): Omit<T, 'error' | 'errorI18n'> {
  const { error: _error, errorI18n: _errorI18n, ...rest } = record;
  return rest;
}

/** Setup launch failure reason. note carries the whole setup notice key for fixed app messages only. Omit it for external details such as storage errors. */
export interface SetupRefusal { reason: string; note?: WireText }

/** Initial state notice for model comparisons, built by the service's makeStartState. compare identifies comparison branches, otherwise the branch starts from a rewound state. */
export function startStateNote(counts: { written: number; deleted: number }, compare: boolean): StartNote {
  // For ordinary branches from a rewound state, mention only the starting point and omit comparison criteria.
  return compare
    ? { text: `그 요청 앞의 파일 상태(반영 ${counts.written}개 · 삭제 ${counts.deleted}개)를 이 작업트리에 만들었어. 비교는 이 상태를 기준으로 해.`, i18n: wire('wireWork.worktree.note.startCompare', counts) }
    : { text: `되돌린 파일 상태(반영 ${counts.written}개 · 삭제 ${counts.deleted}개)를 이 작업트리에 만들었어.`, i18n: wire('wireWork.worktree.note.startRestored', counts) };
}

/**
 * Prepare the new worktree. Copy ignored files from .worktreeinclude only when the approved and current versions match.
 * For missing or stale approval, skip and notify without pausing to ask. Launch any configured command via startSetup. The caller handles reservations and records.
 * Return notice lines without throwing. Omit zero counts for existing or skipped files.
 * Base preparation (copy approval, .worktreeinclude and setup command) on the originating working directory (prepRoot). Use the main repository (sourceRoot) for Git management.
 */
export async function prepareNotes(record: WorktreeRecord, settings: WorktreeSettings, startSetup: (command: string) => true | SetupRefusal): Promise<StartNote[]> {
  const notes: StartNote[] = [];
  const prepRoot = record.prepRoot ?? record.sourceRoot;
  try {
    const preview = await includePreview(prepRoot, settings.includeApproval);
    if (preview.hasPatternFile && (preview.count > 0 || preview.overLimit)) {
      if (preview.approved && !preview.overLimit) {
        const result = await copyIncluded(prepRoot, record.dir, preview.files);
        const extra = [result.existing ? `이미 있어 덮지 않은 ${result.existing}개` : '', result.skipped ? `건너뛴 ${result.skipped}개` : ''].filter(Boolean).join(' · ');
        const i18n = result.existing && result.skipped ? wire('wireWork.worktree.note.includeCopiedDetail', { copied: result.copied, existing: result.existing, skipped: result.skipped })
          : result.existing ? wire('wireWork.worktree.note.includeCopiedExisting', { copied: result.copied, existing: result.existing })
          : result.skipped ? wire('wireWork.worktree.note.includeCopiedSkipped', { copied: result.copied, skipped: result.skipped })
          : wire('wireWork.worktree.note.includeCopied', { copied: result.copied });
        notes.push({ text: `.worktreeinclude 로 무시된 파일 ${result.copied}개를 복사했어${extra ? ` (${extra})` : ''}.`, i18n });
      } else {
        notes.push({ text: '복사할 무시된 파일(.worktreeinclude)을 승인하지 않아 건너뛰었어. 프로젝트의 작업트리 설정에서 승인할 수 있어.', i18n: wire('wireWork.worktree.note.includeNotApproved') });
      }
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // Use the full keyed notice for fixed app reasons (WireError). Supply only external text such as raw Git output via {reason}.
    const fixed = wireOf(error);
    notes.push({ text: `무시된 파일을 복사하지 못했어. ${reason}`, i18n: fixed?.key === 'wireWork.worktree.note.includeListTimeout' ? fixed : wire('wireWork.worktree.note.includeFailed', { ...wireReason(error) }) });
  }
  if (settings.setupCommand) {
    const started = startSetup(settings.setupCommand);
    notes.push(started === true ? { text: '준비 명령을 실행하고 있어. 끝나면 요청을 시작해.', i18n: wire('wireWork.worktree.note.setupRunning') }
      : { text: `준비 명령을 시작하지 못했어. ${started.reason}`, i18n: started.note ?? wire('wireWork.worktree.note.setupFailed', { reason: started.reason }) });
  }
  return notes;
}

/** Conversation notice. For automatic creation, prefix the overlapping conversation title. */
export function worktreeNotice(record: WorktreeRecord, autoTitle?: string): string {
  const base = record.baseRef || record.baseOid.slice(0, 7);
  const head = `새 작업트리에서 시작했어 · ${record.branch} ← ${base}. 작업트리는 파일 작업을 나누는 것이지 보안 경계가 아니야.`;
  return autoTitle === undefined ? head : `같은 저장소에 쓰는 대화(${firstLine(autoTitle) || '제목 없는 대화'})가 있어 ${head}`;
}

/** Briefly listen on the port at 127.0.0.1. Return false if already in use. */
function portFree(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => server.close(() => resolve(true)));
  });
}

/** Environment for engines, commands, shell panes and setup commands launched in the worktree. Empty without ports. */
export function worktreeEnv(record: Pick<WorktreeRecord, 'port'> | undefined): Record<string, string> {
  return record?.port !== undefined ? { LAIR_PORT: String(record.port) } : {};
}

const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Preview untracked files matching .worktreeinclude (gitignore syntax) at the source root. Select only those ignored by Git.
 * Skip links in files or parents and record why. Hash the pattern contents and sorted (path, size) list with SHA-256 for the version.
 */
export async function includePreview(sourceRoot: string, approval: WorktreeIncludeApproval | undefined): Promise<WorktreeIncludePreview> {
  const patternPath = join(sourceRoot, INCLUDE_PATTERN_FILE);
  let pattern = '';
  let hasPatternFile = false;
  try {
    const info = await lstat(patternPath);
    if (info.isFile() && info.size <= 1024 * 1024) { pattern = await readFile(patternPath, 'utf8'); hasPatternFile = true; }
  } catch { /* Missing file means an empty list. */ }
  const files: Array<{ path: string; size: number }> = [];
  const skipped: Array<{ path: string; reason: string; reasonI18n?: WireText }> = [];
  let overLimit: string | undefined;
  let overLimitI18n: WireText | undefined;
  if (hasPatternFile) {
    const listed = await gitRun(sourceRoot, ['ls-files', '-z', '--others', '--ignored', `--exclude-from=${patternPath}`], 60_000);
    if (listed.timedOut) throw new WireError(wire('wireWork.worktree.note.includeListTimeout'), '복사 목록을 찾는 데 시간이 너무 오래 걸렸어.');
    // Stopping Git for excessive output means the limit was exceeded.
    const candidates = listed.out.split('\0').filter(Boolean);
    if (listed.code !== 0 && !candidates.length && listed.code !== -1) throw new WireError(wire('wireWork.git.reason.text', { reason: gitReason(listed), ...{ reasonEn: gitReasonEn(listed) } }), gitReason(listed));
    if (listed.code === -1 || candidates.length > INCLUDE_CANDIDATE_LIMIT) {
      overLimit = `.worktreeinclude 에 맞는 파일이 너무 많아(${INCLUDE_FILE_LIMIT.toLocaleString('en-US')}개 한도). 패턴을 좁혀 줘.`;
      overLimitI18n = wire('wireWork.worktree.include.overCandidates', { limit: INCLUDE_FILE_LIMIT.toLocaleString('en-US') });
    } else {
      // Keep only Git-ignored files. A .worktreeinclude match alone is insufficient.
      // Query Git again for ignored untracked files restricted to candidate paths using literal path handling.
      const ignored = new Set<string>();
      for (let at = 0; at < candidates.length; at += 100) {
        const chunk = candidates.slice(at, at + 100);
        const checked = await gitRun(sourceRoot, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', ...chunk], 30_000);
        if (checked.code !== 0) throw new WireError(wire('wireWork.git.reason.text', { reason: gitReason(checked), ...{ reasonEn: gitReasonEn(checked) } }), gitReason(checked));
        for (const item of checked.out.split('\0').filter(Boolean)) ignored.add(item);
      }
      for (const path of candidates) {
        if (!ignored.has(path)) continue;
        if (path.endsWith('/')) { skipped.push({ path, reason: '하위 저장소라 뺌', reasonI18n: wire('wireWork.worktree.include.skipNested') }); continue; }
        const absolute = join(sourceRoot, path);
        try {
          if (await hasLinkPiece(absolute, sourceRoot)) { skipped.push({ path, reason: '링크라 뺌', reasonI18n: wire('wireWork.worktree.include.skipLink') }); continue; }
          const info = await lstat(absolute);
          if (!info.isFile()) { skipped.push({ path, reason: '일반 파일이 아니라 뺌', reasonI18n: wire('wireWork.worktree.include.skipNotFile') }); continue; }
          files.push({ path, size: info.size });
        } catch { skipped.push({ path, reason: '읽을 수 없어 뺌', reasonI18n: wire('wireWork.worktree.include.skipUnreadable') }); }
      }
    }
  }
  files.sort((a, b) => byCodePoint(a.path, b.path));
  skipped.sort((a, b) => byCodePoint(a.path, b.path));
  const bytes = files.reduce((sum, item) => sum + item.size, 0);
  if (!overLimit && files.length > INCLUDE_FILE_LIMIT) {
    overLimit = `복사할 파일이 ${files.length.toLocaleString('en-US')}개라 한도(${INCLUDE_FILE_LIMIT.toLocaleString('en-US')}개)를 넘었어. 패턴을 좁혀 줘.`;
    overLimitI18n = wire('wireWork.worktree.include.overFiles', { count: files.length.toLocaleString('en-US'), limit: INCLUDE_FILE_LIMIT.toLocaleString('en-US') });
  }
  if (!overLimit && bytes > INCLUDE_BYTE_LIMIT) {
    overLimit = `복사할 파일이 합계 ${Math.ceil(bytes / 1024 / 1024).toLocaleString('en-US')}MB 라 한도(200MB)를 넘었어. 패턴을 좁혀 줘.`;
    overLimitI18n = wire('wireWork.worktree.include.overBytes', { mb: Math.ceil(bytes / 1024 / 1024).toLocaleString('en-US') });
  }
  const hash = createHash('sha256').update(pattern).update('\0').update(files.map(item => `${item.path}\0${item.size}`).join('\n')).digest('hex');
  const approved = approval?.hash === hash;
  return { sourceRoot, hasPatternFile, hash, files, skipped, count: files.length, bytes, ...(overLimit ? { overLimit, ...(overLimitI18n ? { overLimitI18n } : {}) } : {}),
    approved, changed: approval !== undefined && !approved };
}

/** Copy the approved list into the new worktree. copy_included in native/checkpoints/project.pruv handles checks and copying. */
export const copyIncluded = copyIncludedNative;

/** Last 200 setup log lines within 128 KB. Throw if the file is missing. */
export async function readSetupLog(file: string, maxBytes = 128 * 1024, maxLines = 200): Promise<string> {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString('utf8').split(/\r?\n/).slice(-maxLines).join('\n');
  } finally { await handle.close(); }
}

// ---------------------------------------------------------------------------
// Branch creation, switching, renaming and changes against the base. service.ts handles reservation and activity checks and record updates.
// Run Git with argument arrays. Validate user-supplied names and paths and precede paths with `--`.
// ---------------------------------------------------------------------------

/** Trim the branch name, reject leading '-' and check with `git check-ref-format --branch`. Return the validated name or throw. */
export async function checkBranchName(top: string, raw: string): Promise<string> {
  const name = raw.trim();
  if (!name) throw new WireError(wire('wireWork.worktree.err.branchNameEmpty'), '브랜치 이름을 적어 줘.');
  if (name.length > 200 || name.includes('\0')) throw new WireError(wire('wireWork.worktree.err.branchNameBad'), '브랜치 이름이 너무 길거나 올바르지 않아.');
  if (name.startsWith('-')) throw new WireError(wire('wireWork.worktree.err.branchNameDash'), "브랜치 이름은 '-' 로 시작할 수 없어.");
  // Reject forms like @{-1} because --branch expands them to previously checked-out names.
  if (name.includes('@{')) throw new WireError(wire('wireWork.worktree.err.branchNameAt'), '브랜치 이름에 @{ 를 쓸 수 없어.');
  const check = await gitRun(top, ['check-ref-format', '--branch', name], 10_000);
  if (check.code !== 0 || check.out.trim() !== name) throw new WireError(wire('wireWork.worktree.err.branchNameInvalid', { name: name.slice(0, 80).replace(/[\uD800-\uDBFF]$/, '') }), `브랜치 이름(${name.slice(0, 80).replace(/[\uD800-\uDBFF]$/, '')})이 Git 규칙에 맞지 않아.`);
  return name;
}

/** Current HEAD. Detached HEAD has only a commit. Both fields may be absent before the first commit. */
export async function gitHead(top: string): Promise<{ branch?: string; commit?: string }> {
  const [branch, commit] = await Promise.all([
    gitRun(top, ['symbolic-ref', '--short', '--quiet', 'HEAD'], 10_000),
    gitRun(top, ['rev-parse', '--verify', '--quiet', 'HEAD'], 10_000),
  ]);
  const name = branch.code === 0 ? branch.out.trim() : '';
  const oid = commit.code === 0 ? commit.out.trim() : '';
  return { ...(name ? { branch: name } : {}), ...(oid ? { commit: oid.slice(0, 7) } : {}) };
}

/** Full HEAD OID or undefined if unreadable. App action plans compare expected values immediately before execution. */
export async function headOid(dir: string): Promise<string | undefined> {
  return await revParse(dir, 'HEAD');
}

/** Maximum untracked file count for fingerprinting. Throw above the limit without generating a fingerprint or plan card. */
const FINGERPRINT_UNTRACKED_MAX = 20_000;

/**
 * Fingerprint uncommitted changes for app action plans with SHA-256 over `git diff --binary HEAD` output plus untracked file paths, sizes and modification times.
 * Stream diff output directly into the hash to bound memory. For untracked files included by auto-commit, read only names, sizes and modification times, never contents.
 * Throw on read failure.
 */
export async function uncommittedFingerprint(dir: string, timeoutMs = 60_000): Promise<string> {
  const git = await findGit();
  if (!git) throw new WireError(wire('wireWork.worktree.err.gitMissing'), 'Git 을 찾을 수 없어. Git 을 설치한 뒤 다시 해 줘.');
  const hash = createHash('sha256');
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', LANGUAGE: 'C' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[key];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(git, [...GIT_LONG_PATHS, '-c', 'core.quotepath=false', '-c', 'color.ui=false', '--no-pager', 'diff', '--binary', '--no-ext-diff', 'HEAD'],
      { cwd: dir, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) { child.kill(); reject(error); } else resolve();
    };
    const timer = setTimeout(() => finish(new WireError(wire('wireWork.worktree.err.diffTimeout'), '변경 내용을 읽는 데 시간이 너무 걸렸어.')), timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => { hash.update(chunk); });
    child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < 2000) stderr += chunk.toString('utf8'); });
    child.on('error', error => finish(error));
    child.on('close', code => finish(code === 0 ? undefined : new WireError(wire('wireWork.worktree.err.diffReadFailed', { reason: stderr.trim().slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') }), `변경 내용을 읽지 못했어. ${stderr.trim().slice(0, 300).replace(/[\uD800-\uDBFF]$/, '')}`)));
  });
  const listed = await gitRunBytes(dir, ['ls-files', '--others', '--exclude-standard', '-z'], { timeoutMs: 30_000, limit: 4 * 1024 * 1024 });
  if (listed.code !== 0 || listed.timedOut || listed.overflow) throw new WireError(wire('wireWork.worktree.err.untrackedListFailed'), '추적 안 된 파일 목록을 읽지 못했어.');
  const paths = listed.stdout.toString('utf8').split('\0').filter(Boolean).sort();
  if (paths.length > FINGERPRINT_UNTRACKED_MAX) throw new WireError(wire('wireWork.worktree.err.untrackedTooMany'), '추적 안 된 파일이 너무 많아 변경 지문을 만들지 못했어.');
  hash.update('\0untracked\0');
  for (const path of paths) {
    const info = await lstat(join(dir, path)).catch(() => undefined);
    hash.update(`${path}\0${info ? info.size : -1}\0${info ? Math.trunc(info.mtimeMs) : -1}\n`);
  }
  return hash.digest('hex');
}

/** Local branches by name. Include checkout directories for other worktrees only, excluding top itself. */
export async function listBranches(top: string): Promise<{ branch?: string; commit?: string; branches: BranchInfo[] }> {
  const [refs, listed, head] = await Promise.all([
    gitRun(top, ['for-each-ref', '--sort=refname', '--format=%(refname)%09%(committerdate:iso-strict)%09%(subject)', 'refs/heads'], 20_000),
    listGitWorktrees(top),
    gitHead(top),
  ]);
  if (refs.code !== 0) throw new WireError(wire('wireWork.worktree.err.branchListFailed', { reason: gitReason(refs), ...{ reasonEn: gitReasonEn(refs) } }), `브랜치 목록을 읽지 못했어. ${gitReason(refs)}`);
  const used = new Map<string, string>();
  for (const item of listed) {
    if (!item.branch) continue;
    const path = await realpath(item.path).catch(() => item.path);
    if (!samePath(path, top)) used.set(item.branch, path);
  }
  const branches: BranchInfo[] = [];
  for (const line of refs.out.split(/\r?\n/)) {
    if (!line) continue;
    const [ref, time, ...subject] = line.split('\t');
    if (!ref.startsWith('refs/heads/')) continue;
    const name = ref.slice('refs/heads/'.length);
    const dir = used.get(name);
    branches.push({ name, ...(name === head.branch ? { current: true as const } : {}), ...(dir ? { usedBy: dir } : {}),
      ...(time ? { time } : {}), ...(subject.join('\t') ? { subject: subject.join('\t').slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') } : {}) });
  }
  return { ...head, branches };
}

// Limit concurrent Git reads across overlapping status and preview requests for multiple worktrees.
// Hand freed slots directly to the earliest waiter. Start command timeouts at execution.
const GIT_READ_LIMIT = 6;
let reading = 0;
const waitingReads: Array<() => void> = [];

async function readGit(dir: string, args: string[], timeout: number) {
  if (reading < GIT_READ_LIMIT) reading++;
  else await new Promise<void>(resolve => waitingReads.push(resolve));
  try {
    return await gitRun(dir, args, timeout);
  } finally {
    const next = waitingReads.shift();
    if (next) next();
    else reading--;
  }
}

// For --quiet queries, distinguish a normal negative result (1) from execution failure or timeout.
function checkStatus(result: Awaited<ReturnType<typeof gitRun>>, allowAbsent = false): void {
  if (!result.timedOut && (result.code === 0 || (allowAbsent && result.code === 1))) return;
  throw new WireError(wire('wireWork.worktree.err.statusReadFailed', { reason: gitReason(result), ...{ reasonEn: gitReasonEn(result) } }), `변경 상태를 읽지 못했어. ${gitReason(result)}`);
}

/** Check tracked files for uncommitted changes including staged changes and conflicts. Untracked files do not block switching. */
export async function trackedDirty(top: string): Promise<boolean> {
  const status = await readGit(top, ['status', '--porcelain=v1', '--untracked-files=no'], 30_000);
  checkStatus(status);
  return status.out.split(/\r?\n/).some(line => line.length > 0);
}

async function branchExists(top: string, name: string): Promise<boolean> {
  const found = await readGit(top, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`], 10_000);
  checkStatus(found, true);
  return found.code === 0;
}

/** Create and switch to a branch at the current commit (`git switch -c`), carrying uncommitted changes along. */
export async function createBranch(top: string, name: string): Promise<void> {
  if (await branchExists(top, name)) throw new WireError(wire('wireWork.worktree.err.branchExists', { name }), `브랜치(${name})가 이미 있어. 다른 이름을 써 줘.`);
  const made = await gitRun(top, ['switch', '-c', name], 30_000);
  if (made.code !== 0) throw new WireError(wire('wireWork.worktree.err.branchCreateFailed', { reason: gitReason(made), ...{ reasonEn: gitReasonEn(made) } }), `브랜치를 만들지 못했어. ${gitReason(made)}`);
}

/** Switch to an existing local branch (`git switch --no-guess`). Never create one from a remote branch name. */
export async function switchBranch(top: string, name: string): Promise<void> {
  if (!await branchExists(top, name)) throw new WireError(wire('wireWork.worktree.err.branchNotFound', { name }), `브랜치(${name})를 찾을 수 없어.`);
  const moved = await gitRun(top, ['switch', '--no-guess', name], 60_000);
  if (moved.code !== 0) throw new WireError(wire('wireWork.worktree.err.branchSwitchFailed', { reason: gitReason(moved), ...{ reasonEn: gitReasonEn(moved) } }), `브랜치를 바꾸지 못했어. ${gitReason(moved)}`);
}

/** Rename a branch via `git branch -m`. Git rejects name collisions. */
export async function renameBranch(top: string, from: string, name: string): Promise<void> {
  if (!await branchExists(top, from)) throw new WireError(wire('wireWork.worktree.err.branchNotFound', { name: from }), `브랜치(${from})를 찾을 수 없어.`);
  if (await branchExists(top, name)) throw new WireError(wire('wireWork.worktree.err.branchExists', { name }), `브랜치(${name})가 이미 있어. 다른 이름을 써 줘.`);
  const renamed = await gitRun(top, ['branch', '-m', from, name], 30_000);
  if (renamed.code !== 0) throw new WireError(wire('wireWork.worktree.err.branchRenameFailed', { reason: gitReason(renamed), ...{ reasonEn: gitReasonEn(renamed) } }), `이름을 바꾸지 못했어. ${gitReason(renamed)}`);
}

const BASE_DIFF_LIMIT = 500;
const BASE_VIEW_BYTES = 2 * 1024 * 1024;

/** Compute the merge base and base name using `git merge-base <base> HEAD`. Prefer the named base branch if it still exists, otherwise use the recorded baseOid. */
async function mergeBaseOf(record: WorktreeRecord): Promise<{ base: string; mergeBase: string; head: string }> {
  const [hasBranch, head] = await Promise.all([
    record.baseRef && branchExists(record.dir, record.baseRef),
    revParse(record.dir, 'HEAD'),
  ]);
  if (!head) throw new WireError(wire('wireWork.worktree.err.headUnreadable'));
  const target = hasBranch ? `refs/heads/${record.baseRef}` : record.baseOid;
  const mergeBase = await commonCommit(record, target, head);
  return { base: record.baseRef || record.baseOid.slice(0, 7), mergeBase, head };
}

async function commonCommit(record: WorktreeRecord, target: string, head: string): Promise<string> {
  const found = await readGit(record.dir, ['merge-base', target, head], 20_000);
  const mergeBase = found.out.trim();
  if (found.code !== 0 || !mergeBase) throw new WireError(wire('wireWork.worktree.err.mergeBaseNotFound', { base: record.baseRef || record.baseOid.slice(0, 7), reason: gitReason(found), ...{ reasonEn: gitReasonEn(found) } }), `기준(${record.baseRef || record.baseOid.slice(0, 7)})과 이 작업트리의 병합 기준점을 찾지 못했어. ${gitReason(found)}`);
  return mergeBase;
}

/** List committed changes from merge base to worktree HEAD with status and added/deleted line counts. Treat renames as deletion plus addition. */
export async function baseChanges(record: WorktreeRecord): Promise<BaseChanges> {
  return changesAt(record, await mergeBaseOf(record));
}

async function changesAt(record: WorktreeRecord, point: { base: string; mergeBase: string; head: string }, paths?: Set<string>): Promise<BaseChanges> {
  const [names, stats] = await Promise.all([
    readGit(record.dir, ['diff', '--name-status', '-z', '--no-renames', point.mergeBase, point.head], 30_000),
    readGit(record.dir, ['diff', '--numstat', '-z', '--no-renames', point.mergeBase, point.head], 30_000),
  ]);
  if (names.code !== 0) throw new WireError(wire('wireWork.worktree.err.baseDiffReadFailed', { reason: gitReason(names), ...{ reasonEn: gitReasonEn(names) } }), `기준 대비 변경을 읽지 못했어. ${gitReason(names)}`);
  const counts = new Map<string, { added?: number; removed?: number; binary?: boolean }>();
  if (stats.code === 0) {
    for (const record of stats.out.split('\0')) {
      const match = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(record);
      if (!match) continue;
      counts.set(match[3], match[1] === '-' ? { binary: true } : { added: Number(match[1]), removed: Number(match[2]) });
    }
  }
  const parts = names.out.split('\0');
  const entries: BaseChangeEntry[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    // Check overwrites against all paths before UI type filtering and the 500-entry cap.
    paths?.add(parts[i + 1]);
    const kind = NAME_STATUS_KIND[parts[i][0] ?? ''];
    if (kind) entries.push({ path: parts[i + 1], kind, ...counts.get(parts[i + 1]) });
  }
  entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { base: point.base, mergeBase: point.mergeBase.slice(0, 7), head: point.head.slice(0, 7), entries: entries.slice(0, BASE_DIFF_LIMIT), dropped: Math.max(0, entries.length - BASE_DIFF_LIMIT) };
}

/** Content for one side. Return empty text for missing objects and a reason for oversized or binary files. */
async function blobText(dir: string, rev: string, path: string): Promise<{ text: string } | { reason: string; reasonI18n: WireText }> {
  const size = await gitRun(dir, ['cat-file', '-s', `${rev}:${path}`], 10_000);
  if (size.code !== 0) return { text: '' };
  if (Number(size.out.trim()) > BASE_VIEW_BYTES) return { reason: '2 MiB 를 넘는 파일이라 비교를 보이지 않아.', reasonI18n: wire('wireWork.git.version.textTooLarge') };
  const shown = await gitRun(dir, ['show', `${rev}:${path}`], 30_000);
  if (shown.code !== 0) throw new WireError(wire('wireWork.worktree.err.fileReadFailed', { reason: gitReason(shown), ...{ reasonEn: gitReasonEn(shown) } }), `파일 내용을 읽지 못했어. ${gitReason(shown)}`);
  if (shown.out.includes('\0')) return { reason: '텍스트 파일이 아니라 비교를 보이지 않아.', reasonI18n: wire('wireWork.git.version.notText') };
  return { text: shown.out };
}

/** Compare one file at the merge base and HEAD. Require a path returned by baseChanges. */
export async function baseFile(record: WorktreeRecord, path: string): Promise<BaseFileView> {
  const parts = path.split('/');
  if (!path || path.length > 4096 || path.includes('\0') || path.includes('\\') || parts.some(part => !part || part === '.' || part === '..') || parts[0].toLowerCase() === '.git') {
    throw new WireError(wire('wireWork.worktree.err.filePathInvalid'), '파일 경로를 확인할 수 없어.');
  }
  const point = await mergeBaseOf(record);
  const diff = await gitRun(record.dir, ['diff', '--name-status', '-z', '--no-renames', point.mergeBase, point.head, '--', path], 30_000);
  const kind = NAME_STATUS_KIND[diff.out.split('\0')[0]?.[0] ?? ''];
  if (diff.code !== 0 || !kind) throw new WireError(wire('wireWork.worktree.err.notChangedFromBase'), '기준 대비로 바뀐 파일이 아니야.');
  const [before, after] = await Promise.all([
    kind === 'added' ? { text: '' } : blobText(record.dir, point.mergeBase, path),
    kind === 'deleted' ? { text: '' } : blobText(record.dir, point.head, path),
  ]);
  if ('reason' in before || 'reason' in after) {
    const hidden = 'reason' in before ? before : (after as { reason: string; reasonI18n: WireText });
    return { path, kind, before: '', after: '', viewable: false, reason: hidden.reason, reasonI18n: hidden.reasonI18n };
  }
  return { path, kind, before: before.text, after: after.text, viewable: true };
}

// ---------------------------------------------------------------------------
// Git operations for merging and cleanup. Roll back only with non-destructive commands (merge --abort, reset --merge, reset -q).
// Never use reset --hard, clean or checkout -- . Pass user commit messages only as -m values and paths only after `--` or as pathspecs.
// ---------------------------------------------------------------------------

const NO_BASE = '기준 브랜치 없이 만든 작업트리라 합칠 곳이 없어.';
/** Stages eligible for cleanup. Exclude merging because it modifies the source. */
const CLEANABLE: WorktreeRecord['stage'][] = ['ready', 'setup-failed', 'broken', 'recovery-needed'];
const STATUS_LINES = 30;
const LOSE_NAMES = 10;

const isDirectory = (path: string) => stat(path).then(info => info.isDirectory(), () => false);

/** Full OID of rev or undefined if missing. */
async function revParse(dir: string, rev: string, strict = false): Promise<string | undefined> {
  const found = await readGit(dir, ['rev-parse', '--verify', '--quiet', rev], 10_000);
  if (strict) checkStatus(found, true);
  const oid = found.out.trim();
  return found.code === 0 && /^[\da-f]{40,64}$/i.test(oid) ? oid : undefined;
}

async function isAncestor(dir: string, ancestor: string, of: string): Promise<boolean> {
  const result = await readGit(dir, ['merge-base', '--is-ancestor', ancestor, of], 20_000);
  checkStatus(result, true);
  return result.code === 0;
}

/** Incomplete merge or base update (MERGE_HEAD). */
async function mergeInProgress(dir: string): Promise<boolean> {
  const result = await readGit(dir, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], 10_000);
  checkStatus(result, true);
  return result.code === 0;
}

/** Two-character code and path from `git status --porcelain=v1 -z --no-renames`. */
async function statusEntries(dir: string, extra: string[]): Promise<Array<{ code: string; path: string }>> {
  const result = await readGit(dir, ['status', '--porcelain=v1', '-z', '--no-renames', ...extra], 60_000);
  checkStatus(result);
  const entries: Array<{ code: string; path: string }> = [];
  for (const item of result.out.split('\0')) if (item.length >= 4) entries.push({ code: item.slice(0, 2), path: item.slice(3) });
  return entries;
}

/** Uncommitted entries including tracked changes and untracked files. */
async function statusLines(dir: string): Promise<string[]> {
  return (await statusEntries(dir, ['--untracked-files=normal'])).map(item => item.path);
}

/** Check for unresolved conflicts (unmerged) or an unfinished merge. */
async function unresolved(dir: string): Promise<boolean> {
  if (await mergeInProgress(dir)) return true;
  return (await statusEntries(dir, ['--untracked-files=no'])).some(unmerged);
}

function unmerged(item: { code: string }): boolean {
  return /U/.test(item.code) || item.code === 'AA' || item.code === 'DD';
}

/** Paths with unresolved conflicts (unmerged). */
async function conflictFiles(dir: string): Promise<string[]> {
  const result = await gitRun(dir, ['diff', '--name-only', '--diff-filter=U', '-z'], 30_000);
  return result.code === 0 ? result.out.split('\0').filter(Boolean) : [];
}

/** First 30 lines of source `git status --short` for recovery guidance. */
async function statusSummary(dir: string): Promise<string[]> {
  const result = await gitRun(dir, ['status', '--short'], 30_000);
  return result.out.split(/\r?\n/).filter(Boolean).slice(0, STATUS_LINES);
}

/** Paths this worktree would change in the source on merge (merge base to HEAD). */
async function plannedPaths(record: WorktreeRecord, head: string, target: string): Promise<string[]> {
  const mergeBase = await commonCommit(record, target, head);
  const names = await readGit(record.dir, ['diff', '--name-only', '-z', '--no-renames', mergeBase, head], 60_000);
  if (names.code !== 0) throw new WireError(wire('wireWork.worktree.err.plannedReadFailed', { reason: gitReason(names), ...{ reasonEn: gitReasonEn(names) } }), `반영될 파일을 읽지 못했어. ${gitReason(names)}`);
  const paths = new Set(names.out.split('\0').filter(Boolean));
  return [...paths];
}

/** Paths incoming to the worktree on base update (changes from merge base to base branch tip). */
async function incomingPaths(record: WorktreeRecord): Promise<string[]> {
  const target = `refs/heads/${record.baseRef}`;
  const found = await gitRun(record.dir, ['merge-base', 'HEAD', target], 20_000);
  const mergeBase = found.out.trim();
  if (found.code !== 0 || !mergeBase) return [];
  const names = await gitRun(record.dir, ['diff', '--name-only', '-z', '--no-renames', mergeBase, target], 60_000);
  if (names.code !== 0) throw new WireError(wire('wireWork.worktree.err.incomingReadFailed', { reason: gitReason(names), ...{ reasonEn: gitReasonEn(names) } }), `받아 올 파일을 읽지 못했어. ${gitReason(names)}`);
  return names.out.split('\0').filter(Boolean);
}

/** Names of untracked or ignored files in dir matching paths. */
async function overwriteRisks(dir: string, paths: string[]): Promise<string[]> {
  const found = new Set<string>();
  for (let i = 0; i < paths.length; i += 100) {
    const chunk = paths.slice(i, i + 100);
    for (const args of [['ls-files', '-z', '--others', '--exclude-standard'], ['ls-files', '-z', '--others', '--ignored', '--exclude-standard']]) {
      const result = await readGit(dir, [...args, '--', ...chunk], 60_000);
      if (result.code !== 0) throw new WireError(wire('wireWork.worktree.err.sourceSameNameFailed', { reason: gitReason(result), ...{ reasonEn: gitReasonEn(result) } }), `원본의 같은 이름 파일을 확인하지 못했어. ${gitReason(result)}`);
      for (const path of result.out.split('\0').filter(Boolean)) found.add(path);
    }
  }
  return [...found].sort();
}

/**
 * Require the base branch checked out in the source, no tracked changes or unfinished merge, and no untracked or ignored files matching incoming names.
 * An empty problems list permits merging. sourceHead is the current full source HEAD OID.
 */
async function sourceCheck(record: WorktreeRecord, planned: string[]): Promise<{ problems: string[]; problemsI18n: WireText[]; sourceHead?: string; sourceBranch?: string }> {
  const root = record.sourceRoot;
  // problemsI18n holds wire keys in problems order. Both represent fixed app messages.
  const problems: string[] = [];
  const problemsI18n: WireText[] = [];
  const [[merging, dirty], risks] = await Promise.all([
    mergeInProgress(root).then(async merging => [merging, !merging && await trackedDirty(root)] as const),
    overwriteRisks(root, planned),
  ]);
  // After reading paths and uncommitted state, verify the source still points to the same base.
  const [branch, sourceHead] = await Promise.all([
    readGit(root, ['symbolic-ref', '--short', '--quiet', 'HEAD'], 10_000),
    revParse(root, 'HEAD'),
  ]);
  checkStatus(branch, true);
  const sourceBranch = branch.code === 0 ? branch.out.trim() : undefined;
  if (sourceBranch !== record.baseRef) {
    problems.push(`원본 폴더가 기준 브랜치(${record.baseRef})가 아니라 ${sourceBranch ? `${sourceBranch} 브랜치` : '커밋에 붙어 있는 상태'}야. 원본에서 기준 브랜치로 옮겨 줘.`);
    problemsI18n.push(sourceBranch ? wire('wireWork.worktree.problem.branch', { base: record.baseRef, branch: sourceBranch }) : wire('wireWork.worktree.problem.detached', { base: record.baseRef }));
  }
  if (merging) { problems.push('원본에서 합치기나 기준 받기가 끝나지 않았어. 먼저 마무리하거나 되돌려 줘.'); problemsI18n.push(wire('wireWork.worktree.problem.merging')); }
  else if (dirty) { problems.push('원본에 커밋 안 한 변경이 있어. 커밋하거나 되돌린 뒤 합쳐 줘.'); problemsI18n.push(wire('wireWork.worktree.problem.dirty')); }
  if (risks.length) {
    const files = risks.slice(0, 5).join(', ');
    problems.push(`원본에 반영될 파일과 같은 이름의 추적 안 된·무시된 파일이 있어 덮어쓸 수 있어(${files}${risks.length > 5 ? ` 외 ${risks.length - 5}개` : ''}). 옮기거나 지운 뒤 합쳐 줘.`);
    problemsI18n.push(risks.length > 5 ? wire('wireWork.worktree.problem.overwriteMore', { files, more: risks.length - 5 }) : wire('wireWork.worktree.problem.overwrite', { files }));
  }
  return { problems, problemsI18n, ...(sourceHead ? { sourceHead } : {}), ...(sourceBranch ? { sourceBranch } : {}) };
}

/**
 * Restore the source after a failed merge only if every changed tracked path was expected. Otherwise leave it untouched.
 * Use `git merge --abort` for merge and `git reset --merge` for squash. Then verify the initial source HEAD, no tracked changes and no MERGE_HEAD.
 */
async function undoSource(root: string, method: WorktreeMergeMethod, sourceHead: string, planned: Set<string>): Promise<{ ok: true } | { ok: false; why: string; whyI18n: (shown: { reason: string; reasonEn: string }) => WireText }> {
  try {
    const changed = await statusEntries(root, ['--untracked-files=no']);
    const outside = changed.filter(item => !planned.has(item.path));
    if (outside.length) { const files = outside.slice(0, 5).map(item => item.path).join(', '); return { ok: false, why: `반영 예정 밖의 파일이 바뀌어 있어(${files}) 강제로 되돌리지 않았어.`, whyI18n: shown => wire('wireWork.worktree.err.undoOutside', { ...shown, files }) }; }
    const merging = await mergeInProgress(root);
    if (method === 'merge' && merging) {
      const aborted = await gitRun(root, ['merge', '--abort'], 60_000);
      if (aborted.code !== 0) { const detail = gitReason(aborted); return { ok: false, why: `merge --abort 가 실패했어. ${detail}`, whyI18n: shown => wire('wireWork.worktree.err.undoCommand', { ...shown, command: 'merge --abort', detail, ...{ detailEn: gitReasonEn(aborted) } }) }; }
    } else if (changed.length || merging) {
      const reset = await gitRun(root, ['reset', '--merge'], 60_000);
      if (reset.code !== 0) { const detail = gitReason(reset); return { ok: false, why: `reset --merge 가 실패했어. ${detail}`, whyI18n: shown => wire('wireWork.worktree.err.undoCommand', { ...shown, command: 'reset --merge', detail, ...{ detailEn: gitReasonEn(reset) } }) }; }
    }
    const [head, dirty, stillMerging] = await Promise.all([revParse(root, 'HEAD'), trackedDirty(root), mergeInProgress(root)]);
    if (head !== sourceHead) return { ok: false, why: '되돌린 뒤에도 원본 HEAD 가 합치기 전과 달라.', whyI18n: shown => wire('wireWork.worktree.err.undoHeadMoved', shown) };
    if (dirty || stillMerging) return { ok: false, why: '되돌린 뒤에도 원본에 합치다 만 변경이 남아 있어.', whyI18n: shown => wire('wireWork.worktree.err.undoLeftover', shown) };
    return { ok: true };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, why: `되돌린 뒤 상태를 확인하지 못했어. ${detail}`, whyI18n: shown => wire('wireWork.worktree.err.undoUnverified', { ...shown, detail, ...{ detailEn: wireReason(error).reasonEn } }) };
  }
}

/**
 * Detect completed squash merges missing a completion record. Require the new source HEAD's sole parent to be the saved source HEAD
 * and its tree to match the expected tree. Use the saved worktree HEAD tree if source HEAD is its ancestor, otherwise use `git merge-tree --write-tree`.
 * Leave the merge unconfirmed if that calculation also fails.
 */
async function squashLanded(root: string, step: WorktreeMergeStep, head: string): Promise<boolean> {
  if (step.method !== 'squash' || head === step.sourceHead) return false;
  const [parent, second, tree, parentTree] = await Promise.all([revParse(root, `${head}^`), revParse(root, `${head}^2`), revParse(root, `${head}^{tree}`), revParse(root, `${head}^^{tree}`)]);
  if (parent !== step.sourceHead || second || !tree) return false;
  if (step.sourceTree && parentTree !== step.sourceTree) return false;
  if (step.worktreeTree && await isAncestor(root, step.sourceHead, step.worktreeHead)) return tree === step.worktreeTree;
  const merged = await gitRun(root, ['merge-tree', '--write-tree', step.sourceHead, step.worktreeHead], 60_000);
  const expected = merged.code === 0 ? merged.out.split(/\r?\n/)[0]?.trim() : undefined;
  if (expected && /^[\da-f]{40,64}$/i.test(expected)) return tree === expected;
  // Without an expected tree, a commit message and path subset cannot confirm a merge. Keep recovery-needed for user inspection of the source.
  return false;
}

/** Require identical contents in two regular non-link files. Treat differing sizes, files over 32 MB or read failures as differences and retain them as potential losses. */
async function sameAsSource(copyPath: string, sourcePath: string): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([lstat(copyPath), lstat(sourcePath)]);
    if (!a.isFile() || !b.isFile() || a.size !== b.size || a.size > 32 * 1024 * 1024) return false;
    const [x, y] = await Promise.all([readFile(copyPath), readFile(sourcePath)]);
    return x.equals(y);
  } catch { return false; }
}

/** Count commits unique to the base as behind and those unique to the worktree as ahead. */
async function aheadBehind(record: WorktreeRecord, target: string, head: string): Promise<{ ahead: number; behind: number }> {
  const result = await readGit(record.dir, ['rev-list', '--left-right', '--count', `${target}...${head}`], 30_000);
  const [behind, ahead] = result.code === 0 ? result.out.trim().split(/\s+/).map(Number) : [];
  if (!Number.isFinite(ahead) || !Number.isFinite(behind)) throw new WireError(wire('wireWork.worktree.err.compareFailed', { base: record.baseRef, reason: gitReason(result), ...{ reasonEn: gitReasonEn(result) } }), `기준(${record.baseRef})과 비교하지 못했어. ${gitReason(result)}`);
  return { ahead, behind };
}

/** Merge preview. Populate error for a missing base branch or unreadable worktree HEAD. */
export async function mergePreview(record: WorktreeRecord): Promise<WorktreeMergePreview> {
  const base = record.baseRef;
  const empty: WorktreeMergePreview = { base, head: '', files: [], dropped: 0, dirty: 0, behind: 0, ahead: 0, problems: [], message: '' };
  if (!base) return { ...empty, error: NO_BASE, errorI18n: wire('wireWork.worktree.err.noBase') };
  // Compare the same two OIDs throughout a request. Recheck before the actual merge.
  const [target, head] = await Promise.all([
    revParse(record.sourceRoot, `refs/heads/${base}`, true),
    isDirectory(record.dir).then(exists => exists ? revParse(record.dir, 'HEAD') : null),
  ]);
  if (!target) return { ...empty, error: `기준 브랜치(${base})가 없어졌어. 합칠 곳이 없어.`, errorI18n: wire('wireWork.worktree.err.baseGone', { base }) };
  if (head === null) return { ...empty, error: '작업트리 폴더가 없어.', errorI18n: wire('wireWork.worktree.err.dirMissing') };
  if (!head) return { ...empty, error: '작업트리의 HEAD 를 읽지 못했어.', errorI18n: wire('wireWork.worktree.err.headUnreadable') };
  const paths = new Set<string>();
  const [changes, counts, entries, subject, merging] = await Promise.all([
    commonCommit(record, target, head).then(mergeBase => changesAt(record, { base, head, mergeBase }, paths)),
    aheadBehind(record, target, head),
    statusEntries(record.dir, ['--untracked-files=normal']),
    readGit(record.dir, ['log', '-1', '--format=%s', head], 10_000),
    mergeInProgress(record.dir),
  ]);
  for (const entry of entries) paths.add(entry.path.replace(/\/$/, ''));
  const conflicted = merging || entries.some(unmerged);
  const [check, alreadyMerged] = await Promise.all([
    sourceCheck(record, [...paths]),
    !entries.length && isAncestor(record.dir, head, target),
  ]);
  const current = await revParse(record.dir, 'HEAD');
  if (!current || !check.sourceHead) {
    const missing = new WireError(wire(!current ? 'wireWork.worktree.err.headUnreadable' : 'wireWork.worktree.problem.headUnreadable'));
    return { ...empty, error: missing.message, errorI18n: missing.i18n };
  }
  if (current !== head || (check.sourceBranch === base && check.sourceHead !== target)) {
    const changed = new WireError(wire('wireWork.worktree.mergeBlockedChanged'));
    return { ...empty, error: changed.message, errorI18n: changed.i18n };
  }
  const problems = [...check.problems];
  const problemsI18n = [...check.problemsI18n];
  if (conflicted) { problems.unshift('작업트리에 풀지 않은 충돌이 있어. 먼저 풀고 커밋해 줘.'); problemsI18n.unshift(wire('wireWork.worktree.problem.unresolved')); }
  if (alreadyMerged) { problems.unshift('합칠 변경이 없어. 이 작업트리의 커밋이 이미 기준 브랜치에 들어 있어.'); problemsI18n.unshift(wire('wireWork.worktree.mergeBlockedNothing')); }
  const message = counts.ahead === 1 && subject.code === 0 && subject.out.trim() ? subject.out.trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') : `${record.branch} 합치기`;
  return { base, head, files: changes.entries, dropped: changes.dropped, dirty: entries.length, behind: counts.behind, ahead: counts.ahead, problems, problemsI18n, message,
    ...(check.sourceBranch ? { sourceBranch: check.sourceBranch } : {}) };
}

/** Check for the commit in this repository (`git cat-file -e <oid>^{commit}`). */
async function hasCommit(dir: string, oid: string): Promise<boolean> {
  return (await gitRun(dir, ['cat-file', '-e', `${oid}^{commit}`], 10_000)).code === 0;
}

/**
 * Estimate commits at risk from GitHub merge evidence. Require the merged head OID locally. Count OID..HEAD when HEAD equals or descends from it,
 * zero when HEAD is its ancestor and ignore other cases. Take the minimum across usable evidence.
 */
async function remoteLost(dir: string, head: string, merges: readonly WorktreeRemoteMerge[] | undefined): Promise<{ count: number; merge: WorktreeRemoteMerge } | undefined> {
  let best: { count: number; merge: WorktreeRemoteMerge } | undefined;
  for (const merge of [...(merges ?? [])].reverse()) {
    if (!await hasCommit(dir, merge.headOid)) continue;
    let count: number | undefined;
    if (head === merge.headOid) count = 0;
    else if (await isAncestor(dir, merge.headOid, head)) {
      const counted = await gitRun(dir, ['rev-list', '--count', `${merge.headOid}..${head}`], 30_000);
      const value = counted.code === 0 ? Number(counted.out.trim()) : NaN;
      if (Number.isFinite(value)) count = value;
    } else if (await isAncestor(dir, head, merge.headOid)) count = 0;
    if (count !== undefined && (!best || count < best.count)) best = { count, merge };
  }
  return best;
}

/** Auto-delete only non-base branches matching the last local merge's sourceOid or matching or ancestral to a remotely merged head OID. Never delete remote branches. */
async function autoDeletable(root: string, record: WorktreeRecord, branchOid: string | undefined): Promise<boolean> {
  if (!branchOid || record.branch === record.baseRef) return false;
  const merged = record.merged?.at(-1);
  if (merged && branchOid === merged.sourceOid) return true;
  for (const merge of record.remoteMerges ?? []) {
    if (await hasCommit(root, merge.headOid) && await isAncestor(root, branchOid, merge.headOid)) return true;
  }
  return false;
}

/** Preview potential losses (unmerged commits, tracked changes, untracked or ignored files and nested repositories) and automatic branch deletion eligibility. */
export async function cleanPreview(record: WorktreeRecord): Promise<WorktreeCleanPreview> {
  const root = record.sourceRoot;
  const branch = record.branch;
  const branchOid = await revParse(root, `refs/heads/${branch}`);
  const merged = record.merged?.at(-1);
  const autoDelete = await autoDeletable(root, record, branchOid);
  const empty: WorktreeCleanPreview = { head: '', unmerged: 0, tracked: 0, untracked: 0, ignored: 0, submodules: 0, lose: { count: 0, names: [] },
    branch: { name: branch, exists: Boolean(branchOid), autoDelete } };
  if (!await isDirectory(record.dir)) return { ...empty, missing: true };
  const head = await revParse(record.dir, 'HEAD');
  if (!head) return { ...empty, error: '작업트리의 HEAD 를 읽지 못했어. 판정이 불분명해 정리하지 않아.', errorI18n: wire('wireWork.worktree.err.headUnreadableClean') };
  // Count unmerged commits since the last merged worktree commit, or since the base if never merged.
  let unmerged = 0;
  if (!merged || head !== merged.sourceOid) {
    const from = merged ? merged.sourceOid : record.baseRef && await branchExists(root, record.baseRef) ? `refs/heads/${record.baseRef}` : record.baseOid;
    const counted = await gitRun(record.dir, ['rev-list', '--count', `${from}..${head}`], 30_000);
    unmerged = counted.code === 0 ? Number(counted.out.trim()) : 1;
    if (!Number.isFinite(unmerged)) unmerged = 1;
  }
  // With GitHub merge evidence, use the smaller of the local and evidence-based loss counts.
  let remoteMerged: WorktreeCleanPreview['remoteMerged'];
  if (unmerged > 0) {
    const remote = await remoteLost(record.dir, head, record.remoteMerges);
    if (remote && remote.count < unmerged) { unmerged = remote.count; remoteMerged = { number: remote.merge.number, url: remote.merge.url }; }
  }
  const entries = await statusEntries(record.dir, ['--untracked-files=normal', '--ignored']);
  const links = await gitRun(record.dir, ['ls-files', '-s', '-z'], 60_000);
  const nested = new Set<string>();
  for (const item of links.out.split('\0')) {
    const match = /^160000 [\da-f]+ \d\t(.+)$/s.exec(item);
    if (match && await lstat(join(record.dir, match[1], '.git')).then(() => true, () => false)) nested.add(match[1]);
  }
  const names: string[] = [];
  const namesI18n: WireText[] = [];
  let tracked = 0, untracked = 0, ignored = 0;
  for (const entry of entries) {
    const path = entry.path.replace(/\/$/, '');
    if (entry.path.endsWith('/') && entry.code !== '  ' && await lstat(join(record.dir, path, '.git')).then(() => true, () => false)) { nested.add(path); continue; }
    if (nested.has(path)) continue;
    if (entry.code === '!!') {
      // Exclude ignored files such as .env copied during setup when identical to the source because deleting them loses nothing.
      if (!entry.path.endsWith('/') && await sameAsSource(join(record.dir, path), join(record.sourceRoot, path))) continue;
      ignored++; names.push(`무시된 파일 ${entry.path}`); namesI18n.push(wire('wireWork.worktree.lose.ignored', { path: entry.path }));
    }
    else if (entry.code === '??') { untracked++; names.push(`새 파일 ${entry.path}`); namesI18n.push(wire('wireWork.worktree.lose.untracked', { path: entry.path })); }
    else { tracked++; names.push(`변경 ${entry.path}`); namesI18n.push(wire('wireWork.worktree.lose.tracked', { path: entry.path })); }
  }
  const nestedPaths = [...nested].sort();
  const lose = [...(unmerged ? [`합치지 않은 커밋 ${unmerged}개`] : []), ...nestedPaths.map(path => `하위 저장소 ${path}`), ...names];
  const loseI18n = [...(unmerged ? [wire('wireWork.worktree.lose.unmerged', { count: unmerged })] : []), ...nestedPaths.map(path => wire('wireWork.worktree.lose.nested', { path })), ...namesI18n];
  return { head, unmerged, ...(remoteMerged ? { remoteMerged } : {}), tracked, untracked, ignored, submodules: nested.size, lose: { count: lose.length, names: lose.slice(0, LOSE_NAMES), namesI18n: loseI18n.slice(0, LOSE_NAMES) },
    branch: { name: branch, exists: Boolean(branchOid), autoDelete } };
}
