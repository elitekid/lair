// Read a single file's version history from undo snapshots (commits in the hidden Git repository).
// Read only via checkpoints.ts readFile, readRecord and hasCommit. Never create snapshots. Only stored app checkpoints count, excluding view snapshots.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readlink, realpath } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import type { CheckpointRecord, FileVersionFlag, FileVersionKind, FileVersionLine, FileVersionList, FileVersionNow, FileVersionSource, FileVersionState, FileVersionView, Session, Turn, VersionImageSide } from '../shared/contracts';
import { asyncReplyDisplay } from '../shared/async-reply';
import type { CheckpointVault } from './checkpoints';
import { excludedAt, firstLine } from './file-restore';
import { imageType } from './files';
import { gitLinkTarget } from './link-target';
import { redactProviderKeys } from './provider-accounts';
import { wire, WireError, type WireText } from '../shared/i18n/wire';

const SCAN = 2000;
const MAX_LINES = 100;
const MAX_SOURCES = 20;
const COUNT_LINES = 20;
const PREFETCH_CHUNK = 250;
/** Candidate batch size to prefetch from the first cache miss in the loop. */
const PREFETCH_AHEAD = 64;
export const VERSION_VIEW_LIMIT = 2 * 1024 * 1024;
export const VERSION_COPY_LIMIT = 20 * 1024 * 1024;
/** Size limit for displaying image versions as data URLs. */
export const VERSION_IMAGE_LIMIT = 8 * 1024 * 1024;

export interface FileVersionDeps {
  store: {
    checkpointKeys(): string[];
    recentCheckpoints(key: string, limit: number): CheckpointRecord[];
    readCheckpoint(id: string): CheckpointRecord | undefined;
    isTemporary(sessionId: string): boolean;
  };
  vault: Pick<CheckpointVault, 'readFile' | 'hasCommit' | 'diffNumstatPath' | 'readPathAcross' | 'diffNumstatPaths'>;
  session(id: string): Session | undefined;
  /** SHA-256 hashes of bytes this app wrote to disk at this path. */
  appWrites(path: string): string[];
}

interface Content {
  state: FileVersionState;
  fileKind?: 'file' | 'exec' | 'link';
  size?: number;
  sha256?: string;
  bytes?: Buffer;
}

const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** Resolve a relative path inside the folder. The final name may be missing for a deleted file's history, but the real parent must be inside. */
export async function resolveVersionPath(folder: string, path: string): Promise<string> {
  const rel = path.replace(/\/+$/, '');
  if (!rel || rel.length > 4096 || rel.includes('\0') || rel.includes('\\')) throw new WireError(wire('wireExtra.files.pathUnverifiable'), '파일 경로를 확인할 수 없어.');
  const parts = rel.split('/');
  if (parts.some(part => !part || part === '.' || part === '..') || parts[0]?.toLowerCase() === '.git') throw new WireError(wire('wireExtra.files.pathUnverifiable'), '파일 경로를 확인할 수 없어.');
  const realFolder = await realpath(folder).catch(() => { throw new WireError(wire('wireExtra.files.folderUnverifiable'), '폴더를 확인할 수 없어.'); });
  const abs = join(realFolder, ...parts);
  const parent = await realpath(dirname(abs)).catch(() => undefined);
  if (parent === undefined) throw new WireError(wire('wireExtra.files.parentFolderMissing'), '파일의 폴더를 찾을 수 없어.');
  const inner = relative(realFolder, parent);
  if (inner === '..' || inner.startsWith(`..${sep}`) || isAbsolute(inner)) throw new WireError(wire('wireExtra.files.outsideManage'), '연 폴더 밖을 가리키는 경로라 다루지 않아.');
  return join(parent, basename(abs));
}

/** Slash-separated path of P relative to the key (worktree root), absent if outside. */
function relIn(key: string, P: string): string | undefined {
  const rel = relative(key, P);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return rel.split(sep).join('/');
}

function same(a: Content, b: Content): boolean {
  if (a.state === 'absent' && b.state === 'absent') return true;
  return a.state === 'present' && b.state === 'present' && a.sha256 === b.sha256 && (a.fileKind === 'link') === (b.fileKind === 'link');
}

class Reader {
  private readonly cache = new Map<string, Content>();
  private readonly commits = new Map<string, boolean>();
  constructor(private readonly deps: FileVersionDeps, private readonly rel: Map<string, string>) {}

  relOf(record: CheckpointRecord): string { return this.rel.get(record.key)!; }

  keyList(): string[] { return [...this.rel.keys()]; }

  has(record: CheckpointRecord): boolean { return this.cache.has(record.id); }

  /** Batch uncached records once per key via vault.readPathAcross and cache content() equivalents. Silently fall back to individual content() reads on error. */
  async prefetch(records: CheckpointRecord[], keepBytes = false): Promise<void> {
    const byKey = new Map<string, CheckpointRecord[]>();
    const seen = new Set<string>();
    for (const record of records) {
      const rel = this.rel.get(record.key);
      if (rel === undefined || seen.has(record.id)) continue;
      seen.add(record.id);
      const hit = this.cache.get(record.id);
      if ((hit && (!keepBytes || hit.bytes || hit.state !== 'present')) || excludedAt(record, rel)) continue;
      const list = byKey.get(record.key);
      if (list) list.push(record); else byKey.set(record.key, [record]);
    }
    for (const [key, list] of byKey) {
      const rel = this.rel.get(key)!;
      for (let from = 0; from < list.length; from += PREFETCH_CHUNK) {
        try {
          const chunk = list.slice(from, from + PREFETCH_CHUNK);
          const found = await this.deps.vault.readPathAcross(chunk, rel);
          for (const record of chunk) {
            const item = found.get(record.id);
            if (!item) continue;
            let value: Content;
            if ('gone' in item) value = { state: 'gone' };
            else if ('absent' in item) value = { state: record.excludedTruncated ? 'unknown' : 'absent' };
            else value = { state: 'present', fileKind: item.kind, size: item.bytes.length, sha256: sha(item.bytes), ...(keepBytes ? { bytes: item.bytes } : {}) };
            this.commits.set(record.id, !('gone' in item));
            this.cache.set(record.id, value);
          }
        } catch { /* Fall back to individual reads. */ }
      }
    }
  }

  /** Contents of P in this record. Excluded paths are unknown and unreadable commits are gone. Discard bytes unless keepBytes is set. */
  async content(record: CheckpointRecord, keepBytes = false): Promise<Content> {
    const rel = this.relOf(record);
    const hit = this.cache.get(record.id);
    if (hit && (!keepBytes || hit.bytes || hit.state !== 'present')) return hit;
    let value: Content;
    if (excludedAt(record, rel)) value = { state: 'unknown' };
    else {
      let commit = this.commits.get(record.id);
      if (commit === undefined) { commit = await this.deps.vault.hasCommit(record); this.commits.set(record.id, commit); }
      if (!commit) value = { state: 'gone' };
      else {
        try {
          const file = await this.deps.vault.readFile(record.id, rel);
          value = file ? { state: 'present', fileKind: file.kind, size: file.bytes.length, sha256: sha(file.bytes), ...(keepBytes ? { bytes: file.bytes } : {}) }
            : { state: record.excludedTruncated ? 'unknown' : 'absent' };
        } catch { value = { state: 'gone' }; }
      }
    }
    this.cache.set(record.id, keepBytes ? value : { ...value, bytes: undefined });
    return value;
  }
}

async function linkNow(P: string, mtime?: string): Promise<{ now: FileVersionNow; content: Content; mtime?: string }> {
  const target = gitLinkTarget(await readlink(P).catch(() => ''));
  const digest = sha(Buffer.from(target, 'utf8'));
  return { now: { state: 'link', sha256: digest, unrecorded: false, app: false }, content: { state: 'present', fileKind: 'link', sha256: digest, size: Buffer.byteLength(target), bytes: Buffer.from(target, 'utf8') }, ...(mtime ? { mtime } : {}) };
}

/**
 * Read via a handle opened without following links to guard against swaps after lstat. Without O_NOFOLLOW compare fstat and lstat dev/ino after opening.
 * Return 'link' for a link at open time or undefined for nonregular files, oversized files or parents outside the folder.
 */
async function readNoFollow(P: string, before: { dev: number; ino: number }): Promise<Buffer | 'link' | undefined> {
  const parentBefore = await realpath(dirname(P)).catch(() => undefined);
  if (parentBefore === undefined) return undefined;
  const handle = await open(P, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch((error: NodeJS.ErrnoException) => error.code === 'ELOOP' ? 'link' as const : undefined);
  if (handle === 'link' || !handle) return handle;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > VERSION_COPY_LIMIT) return undefined;
    if (constants.O_NOFOLLOW === undefined) {
      const path = await lstat(P).catch(() => undefined);
      if (!path || path.isSymbolicLink()) return 'link';
      if (path.dev !== info.dev || path.ino !== info.ino) return undefined;
    }
    if (info.dev !== before.dev || info.ino !== before.ino) return undefined;
    const parentAfter = await realpath(dirname(P)).catch(() => undefined);
    if (parentAfter !== parentBefore) return undefined;
    return await handle.readFile();
  } catch { return undefined; } finally { await handle.close().catch(() => undefined); }
}

/** P on disk now. Hash link target text and classify files over 20 MiB as other without hashing. */
async function readNow(P: string, keepBytes: boolean): Promise<{ now: FileVersionNow; content: Content; mtime?: string }> {
  const info = await lstat(P).catch(() => undefined);
  if (!info) return { now: { state: 'absent', unrecorded: false, app: false }, content: { state: 'absent' } };
  if (info.isSymbolicLink()) return linkNow(P, info.mtime.toISOString());
  if (!info.isFile() || info.size > VERSION_COPY_LIMIT) return { now: { state: 'other', size: info.size, unrecorded: false, app: false }, content: { state: 'unknown', size: info.size }, mtime: info.mtime.toISOString() };
  const bytes = await readNoFollow(P, info);
  if (bytes === 'link') return linkNow(P);
  if (!bytes) return { now: { state: 'other', unrecorded: false, app: false }, content: { state: 'unknown' } };
  const digest = sha(bytes);
  return { now: { state: 'present', size: bytes.length, sha256: digest, unrecorded: false, app: false },
    content: { state: 'present', fileKind: 'file', size: bytes.length, sha256: digest, ...(keepBytes ? { bytes } : {}) }, mtime: info.mtime.toISOString() };
}

function keysOf(deps: FileVersionDeps, P: string): Map<string, string> {
  const keys = new Map<string, string>();
  for (const key of deps.store.checkpointKeys()) { const rel = relIn(key, P); if (rel) keys.set(key, rel); }
  return keys;
}

interface Built { line: FileVersionLine; content: Content }

function foldSources(a: FileVersionSource[] | undefined, b: FileVersionSource[] | undefined): FileVersionSource[] | undefined {
  const merged = [...(a ?? []), ...(b ?? [])].slice(0, MAX_SOURCES);
  return merged.length ? merged : undefined;
}

export async function listFileVersions(deps: FileVersionDeps, folder: string, path: string): Promise<FileVersionList> {
  const P = await resolveVersionPath(folder, path);
  const keys = keysOf(deps, P);
  const reader = new Reader(deps, keys);
  let more = false;
  const lines: Built[] = [];
  const firsts: Built[] = [];
  let newest: CheckpointRecord | undefined;
  let counted = 0;

  for (const key of keys.keys()) {
    const scan = deps.store.recentCheckpoints(key, SCAN);
    if (!scan.length) continue;
    if (scan.length >= SCAN) more = true;
    if (!newest || scan[0].at > newest.at) newest = scan[0];
    // Look up the predecessor just once when the loop reaches it, preserving on-demand access.
    const preds = new Map<number, CheckpointRecord | undefined>();
    const predOf = (index: number): CheckpointRecord | undefined => {
      if (preds.has(index)) return preds.get(index);
      const record = scan[index];
      const pred = !record.prev ? undefined : scan[index + 1]?.id === record.prev ? scan[index + 1] : deps.store.readCheckpoint(record.prev);
      preds.set(index, pred);
      return pred;
    };
    // On a cache miss, batch PREFETCH_AHEAD candidates from here using the loop's rules, including predecessors and pre-request records.
    // Fall back to individual content reads on failure.
    const aheadFrom = (start: number, head: boolean): CheckpointRecord[] => {
      const batch: CheckpointRecord[] = head ? [scan[0]] : [];
      let taken = 0;
      for (let index = start; index < scan.length && taken < PREFETCH_AHEAD; index += 1) {
        const record = scan[index];
        if (!record.prev) continue;
        const pred = predOf(index);
        const complete = !record.changesOverflow && !record.broken && !record.interleaved && pred !== undefined;
        if (complete && !record.changes.some(change => change.path === keys.get(key))) continue;
        taken += 1;
        batch.push(record);
        if (pred) batch.push(pred);
        if (record.owner === 'request') {
          const session = deps.session(record.sessionId);
          const turn = session !== undefined && !deps.store.isTemporary(record.sessionId) ? session.turns.find(item => item.id === record.turnId) : undefined;
          const beforeId = turn?.checkpoint?.before;
          const before = beforeId ? deps.store.readCheckpoint(beforeId) : undefined;
          if (before && before.key === record.key) batch.push(before);
        }
      }
      return batch;
    };
    const pending: { line: FileVersionLine; pred: CheckpointRecord; record: CheckpointRecord; predContent: Content }[] = [];
    const folded = new Set<FileVersionLine>();
    const built: Built[] = [];
    let oldestPred: CheckpointRecord | undefined;
    let capped = false;
    let headDone = false;
    for (let index = 0; index < scan.length; index += 1) {
      const record = scan[index];
      if (!record.prev) continue;
      const pred = predOf(index);
      const complete = !record.changesOverflow && !record.broken && !record.interleaved && pred !== undefined;
      if (complete && !record.changes.some(change => change.path === keys.get(key))) continue;
      if (!reader.has(record)) { await reader.prefetch(aheadFrom(index, !headDone)); headDone = true; }
      const cur = await reader.content(record);
      const predContent = pred ? await reader.content(pred) : undefined;
      // Compare bytes directly for incomplete records. Equal bytes mean no change.
      if (!complete && predContent && same(cur, predContent)) continue;
      const flags: FileVersionFlag[] = [];
      if (!complete) flags.push('incomplete');
      if (record.unconfirmed) flags.push('unconfirmed');
      if (record.mixed || record.peers?.length || record.peersOverflow) flags.push('mixed');
      const line: FileVersionLine = { id: record.id, kind: 'outside', at: record.at, state: cur.state, ...(cur.fileKind ? { fileKind: cur.fileKind } : {}),
        ...(cur.size !== undefined ? { size: cur.size } : {}), ...(cur.sha256 ? { sha256: cur.sha256 } : {}), flags };
      if (record.owner === 'op') line.kind = 'op';
      else if (record.owner === 'request') await classifyRequest(deps, reader, record, cur, line);
      else if (cur.state === 'present' && cur.sha256 && deps.appWrites(P).includes(cur.sha256)) line.kind = 'app';
      if (counted < COUNT_LINES && pred && pred.key === record.key && cur.state === 'present' && (predContent?.state === 'present' || predContent?.state === 'absent')) {
        counted += 1;
        pending.push({ line, pred, record, predContent });
      }
      // Collapse adjacent rows with identical bytes while retaining the source list.
      const last = built[built.length - 1];
      if (last && same(last.content, cur)) {
        last.line.sources = foldSources(last.line.sources, line.sources);
        for (const flag of flags) if (!last.line.flags.includes(flag)) last.line.flags.push(flag);
        delete last.line.added; delete last.line.removed;
        folded.add(last.line);
        oldestPred = pred;
        continue;
      }
      if (built.length >= MAX_LINES) { capped = true; break; }
      built.push({ line, content: cur });
      oldestPred = pred;
    }
    // Count lines once per key, skipping collapsed and unlisted rows.
    const kept = new Set(built.map(item => item.line));
    const wanted = pending.filter(item => kept.has(item.line) && !folded.has(item.line));
    if (wanted.length) {
      const fill = (item: (typeof wanted)[number], found: { added: number; removed: number } | undefined): void => {
        if (found && (item.predContent.state === 'present' || found.removed === 0)) { item.line.added = found.added; item.line.removed = found.removed; }
      };
      let counts: ({ added: number; removed: number } | undefined)[] | undefined;
      try { counts = await deps.vault.diffNumstatPaths(wanted.map(item => [item.pred, item.record] as const), keys.get(key)!); } catch { counts = undefined; }
      if (counts) wanted.forEach((item, index) => fill(item, counts![index]));
      else {
        // If the batch throws, retry each pair individually. Omit counts only for pairs that still fail.
        for (const item of wanted) {
          try { fill(item, await deps.vault.diffNumstatPath(item.pred, item.record, keys.get(key)!)); } catch { /* Show versions even without line counts. */ }
        }
      }
    }
    if (capped) more = true;
    lines.push(...built);
    // Initial contents come from the oldest version's predecessor or the latest record if there are no change rows.
    if (!capped) {
      const base = built.length ? oldestPred : scan[0];
      if (base) {
        const content = await reader.content(base);
        if (content.state === 'present') firsts.push({ line: { id: base.id, kind: 'first', at: base.at, state: 'present', ...(content.fileKind ? { fileKind: content.fileKind } : {}),
          ...(content.size !== undefined ? { size: content.size } : {}), ...(content.sha256 ? { sha256: content.sha256 } : {}), flags: [] }, content });
      }
    }
  }

  lines.sort((a, b) => b.line.at.localeCompare(a.line.at));
  const versions = lines.slice(0, MAX_LINES).map(item => item.line);
  if (lines.length > MAX_LINES) more = true;
  else {
    const first = firsts.sort((a, b) => a.line.at.localeCompare(b.line.at))[0];
    if (first) versions.push(first.line);
  }

  const { now, content: disk, mtime } = await readNow(P, false);
  if (newest) {
    const latest = await reader.content(newest);
    now.unrecorded = (latest.state === 'present' || latest.state === 'absent') && !same(latest, disk) && disk.state !== 'unknown';
  }
  now.app = disk.state === 'present' && disk.fileKind !== 'link' && !!disk.sha256 && deps.appWrites(P).includes(disk.sha256);
  if (now.unrecorded) {
    versions.unshift({ id: 'now', kind: 'now', at: mtime ?? new Date().toISOString(), state: disk.state === 'present' ? 'present' : 'absent',
      ...(disk.fileKind ? { fileKind: disk.fileKind } : {}), ...(disk.size !== undefined ? { size: disk.size } : {}), ...(disk.sha256 ? { sha256: disk.sha256 } : {}),
      flags: now.app ? ['unrecorded', 'app'] : ['unrecorded'] });
  }
  // Extract only the reason from the latest record's cached exclusions. Return any retained match even if the list was truncated.
  const excluded = newest ? excludedAt(newest, keys.get(newest.key)!) : undefined;
  return { name: basename(P), versions, ...(more ? { more: true as const } : {}), now, ...(excluded ? { excluded } : {}) };
}

/** Request type data when asyncReplyDisplay has no first line of user text, equivalent to firstLine indicating attachments only. */
function untitledOf(turn: Turn): { delegations: number; children: number; attachments: number } | undefined {
  const hasLine = asyncReplyDisplay(turn.prompt ?? '').split('\n').some(item => item.trim());
  if (hasLine) return undefined;
  const children = turn.delivery?.childIds?.length ?? 0;
  const all = turn.delivery?.delegationIds.length ?? 0;
  return { delegations: Math.max(0, all - children), children, attachments: turn.attachments?.length ?? 0 };
}

/** Attribute a request row to AI only if its bytes differ directly from the pre-request checkpoint. */
async function classifyRequest(deps: FileVersionDeps, reader: Reader, record: CheckpointRecord, cur: Content, line: FileVersionLine): Promise<void> {
  const session = deps.session(record.sessionId);
  const known = session !== undefined && !deps.store.isTemporary(record.sessionId);
  const turn = known ? session.turns.find(item => item.id === record.turnId) : undefined;
  const untitled = turn ? untitledOf(turn) : undefined;
  const title = untitled ? '' : (turn ? firstLine(turn) : (session?.title ?? ''));
  const source: FileVersionSource = { id: record.id, at: record.at };
  if (known) {
    source.sessionId = record.sessionId;
    source.turnId = record.turnId;
    if (untitled) source.untitled = untitled;
    else source.title = title;
  } else source.deleted = true;
  line.sources = [source];
  if (known) {
    line.sessionId = record.sessionId;
    line.turnId = record.turnId;
    if (untitled) line.untitled = untitled;
    else line.title = title;
  } else line.deleted = true;
  if (turn?.execution) { line.engine = turn.execution.engine; line.model = turn.execution.model; }
  const beforeId = turn?.checkpoint?.before;
  const before = beforeId ? deps.store.readCheckpoint(beforeId) : undefined;
  const beforeContent = before && before.key === record.key ? await reader.content(before) : undefined;
  const sure = (value: Content | undefined): value is Content => value?.state === 'present' || value?.state === 'absent';
  if (sure(beforeContent) && sure(cur)) { line.kind = same(beforeContent, cur) ? 'overlap' : 'ai'; return; }
  line.kind = 'overlap';
  if (!line.flags.includes('incomplete')) line.flags.push('incomplete');
}

interface Resolved { content: Content; record?: CheckpointRecord; id: string }

/** Verify id is a stored checkpoint (excluding view snapshots), its key contains P and key plus relative path equals P. 'now' reads current disk contents. */
async function resolveVersion(deps: FileVersionDeps, reader: Reader, P: string, id: string, keepBytes: boolean): Promise<Resolved> {
  if (id === 'now') return { id, content: (await readNow(P, keepBytes)).content };
  const record = deps.store.readCheckpoint(id);
  if (!record) throw new WireError(wire('wireExtra.files.versionRecordMissing'), '버전 기록을 찾을 수 없어. 정리됐을 수 있어.');
  const rel = relIn(record.key, P);
  if (!rel || join(record.key, ...rel.split('/')) !== P) throw new WireError(wire('wireExtra.files.notThisFileVersion'), '이 파일의 버전이 아니야.');
  return { id, record, content: await reader.content(record, keepBytes) };
}

/** Resolve target and base records and prefetch before calling content only for matching keys. Fall back to individual content reads on failure. */
async function prefetchPair(deps: FileVersionDeps, reader: Reader, id: string, base?: string): Promise<void> {
  const target = id === 'now' ? undefined : deps.store.readCheckpoint(id);
  const baseId = base !== undefined ? base : target?.prev;
  const baseRecord = baseId && baseId !== 'now' ? deps.store.readCheckpoint(baseId) : undefined;
  if (!target || !baseRecord || target.key !== baseRecord.key) return;
  await reader.prefetch([target, baseRecord], true);
}

function textOf(content: Content, side: 'target' | 'base', allowAbsent: boolean): { text?: string; reason?: string; reasonI18n?: WireText } {
  const noun = side === 'target' ? '그 버전' : '기준 버전';
  if (content.state === 'absent') return allowAbsent ? { text: '' } : { reason: `${noun}에는 이 파일이 없었어.`, reasonI18n: wire(side === 'target' ? 'wireWork.git.version.targetAbsent' : 'wireWork.git.version.baseAbsent') };
  if (content.state === 'unknown') return { reason: `${noun}의 이 경로는 제외되어 내용을 알 수 없어.`, reasonI18n: wire(side === 'target' ? 'wireWork.git.version.targetUnknown' : 'wireWork.git.version.baseUnknown') };
  if (content.state === 'gone') return { reason: `${noun}의 스냅숏을 읽지 못했어.`, reasonI18n: wire(side === 'target' ? 'wireWork.git.version.targetGone' : 'wireWork.git.version.baseGone') };
  if (content.fileKind === 'link') return { reason: '링크는 본문을 보이지 않아.', reasonI18n: wire('wireWork.git.version.link') };
  if ((content.size ?? 0) > VERSION_VIEW_LIMIT) return { reason: '2 MiB 를 넘는 파일이라 비교를 보이지 않아.', reasonI18n: wire('wireWork.git.version.textTooLarge') };
  const bytes = content.bytes ?? Buffer.alloc(0);
  if (bytes.includes(0)) return { reason: '글이 아닌 파일이라 비교를 보이지 않아.', reasonI18n: wire('wireWork.git.version.notText') };
  return { text: bytes.toString('utf8') };
}

export async function readFileVersion(deps: FileVersionDeps, folder: string, path: string, id: string, base?: string): Promise<FileVersionView> {
  const P = await resolveVersionPath(folder, path);
  const reader = new Reader(deps, keysOf(deps, P));
  await prefetchPair(deps, reader, id, base);
  const target = await resolveVersion(deps, reader, P, id, true);
  let baseSide: Resolved | undefined;
  if (base !== undefined) baseSide = await resolveVersion(deps, reader, P, base, true);
  else if (target.record?.prev) {
    const prev = deps.store.readCheckpoint(target.record.prev);
    if (prev && relIn(prev.key, P)) baseSide = { id: prev.id, record: prev, content: await reader.content(prev, true) };
  } else if (id === 'now') {
    let latest: CheckpointRecord | undefined;
    for (const key of reader.keyList()) { const [record] = deps.store.recentCheckpoints(key, 1); if (record && (!latest || record.at > latest.at)) latest = record; }
    if (latest) baseSide = { id: latest.id, record: latest, content: await reader.content(latest, true) };
  }
  // The first record has no predecessor. Compare initial contents against empty text.
  const baseContent: Content = baseSide?.content ?? (target.record && !target.record.prev && base === undefined ? { state: 'absent' } : { state: 'unknown' });
  const left = textOf(target.content, 'target', false);
  const right = textOf(baseContent, 'base', true);
  const picked = left.reason !== undefined ? left : right;
  const reason = picked.reason;
  const image = target.content.state === 'present' && target.content.fileKind !== 'link' && target.content.bytes !== undefined
    && imageType(target.content.bytes.subarray(0, 16)) !== undefined;
  return { id, baseId: baseSide?.id ?? '', state: target.content.state, baseState: baseContent.state, viewable: reason === undefined,
    ...(reason ? { reason, ...(picked.reasonI18n ? { reasonI18n: picked.reasonI18n } : {}) } : { text: left.text, baseText: right.text }), ...(image ? { image: true as const } : {}) };
}

function imageSide(content: Content, side: 'target' | 'base'): VersionImageSide {
  const noun = side === 'target' ? '그 버전' : '기준 버전';
  if (content.state === 'absent') return { reason: `${noun}에는 파일이 없었어.`, reasonI18n: wire(side === 'target' ? 'wireWork.git.version.targetAbsent' : 'wireWork.git.version.baseAbsent') };
  if (content.state === 'unknown') return { reason: `${noun}의 이 경로는 제외되어 내용을 알 수 없어.`, reasonI18n: wire(side === 'target' ? 'wireWork.git.version.targetUnknown' : 'wireWork.git.version.baseUnknown') };
  if (content.state === 'gone') return { reason: `${noun}의 스냅숏을 읽지 못했어.`, reasonI18n: wire(side === 'target' ? 'wireWork.git.version.targetGone' : 'wireWork.git.version.baseGone') };
  if (content.fileKind === 'link') return { reason: '링크는 본문을 보이지 않아.', reasonI18n: wire('wireWork.git.version.link') };
  const bytes = content.bytes ?? Buffer.alloc(0);
  const size = content.size ?? bytes.length;
  const mime = imageType(bytes.subarray(0, 16));
  if (!mime) return { reason: '그림이 아니야.', reasonI18n: wire('wireWork.git.version.notImage'), size };
  if (size > VERSION_IMAGE_LIMIT) return { reason: '8 MiB 를 넘는 그림이라 보이지 않아.', reasonI18n: wire('wireWork.git.version.imageTooLarge'), size };
  return { dataUrl: `data:${mime};base64,${bytes.toString('base64')}`, size };
}

/** Side-by-side image versions. Validate id and base as in readFileVersion, defaulting base to the previous version. */
export async function readFileVersionImage(deps: FileVersionDeps, folder: string, path: string, id: string, base?: string): Promise<{ image: VersionImageSide; baseImage?: VersionImageSide }> {
  const P = await resolveVersionPath(folder, path);
  const reader = new Reader(deps, keysOf(deps, P));
  await prefetchPair(deps, reader, id, base);
  const target = await resolveVersion(deps, reader, P, id, true);
  let baseSide: Resolved | undefined;
  if (base !== undefined) baseSide = await resolveVersion(deps, reader, P, base, true);
  else if (target.record?.prev) {
    const prev = deps.store.readCheckpoint(target.record.prev);
    if (prev && relIn(prev.key, P)) baseSide = { id: prev.id, record: prev, content: await reader.content(prev, true) };
  } else if (id === 'now') {
    let latest: CheckpointRecord | undefined;
    for (const key of reader.keyList()) { const [record] = deps.store.recentCheckpoints(key, 1); if (record && (!latest || record.at > latest.at)) latest = record; }
    if (latest) baseSide = { id: latest.id, record: latest, content: await reader.content(latest, true) };
  }
  const baseContent: Content | undefined = baseSide?.content ?? (target.record && !target.record.prev && base === undefined ? { state: 'absent' } : undefined);
  return { image: imageSide(target.content, 'target'), ...(baseContent ? { baseImage: imageSide(baseContent, 'base') } : {}) };
}

/** Version bytes for attachment or save copies. Existing regular or executable files up to 20 MiB only. name includes the version timestamp at. */
export async function readVersionBytes(deps: FileVersionDeps, folder: string, path: string, id: string): Promise<{ name: string; bytes: Buffer; at: string }> {
  const P = await resolveVersionPath(folder, path);
  const reader = new Reader(deps, keysOf(deps, P));
  await reader.prefetch([deps.store.readCheckpoint(id)].filter((record): record is CheckpointRecord => record !== undefined), true);
  const target = await resolveVersion(deps, reader, P, id, true);
  const { content } = target;
  if (content.state === 'absent') throw new WireError(wire('wireExtra.files.versionAbsent'), '그 버전에는 이 파일이 없었어.');
  if (content.state === 'unknown') throw new WireError(wire('wireExtra.files.versionExcluded'), '그 버전의 이 경로는 제외되어 내용을 알 수 없어.');
  if (content.state === 'gone') throw new WireError(wire('wireExtra.files.versionGone'), '그 버전의 스냅숏을 읽지 못했어.');
  if (content.fileKind === 'link') throw new WireError(wire('wireExtra.files.linkNoCopy'), '링크는 사본으로 만들지 않아.');
  if (!content.bytes || content.bytes.length > VERSION_COPY_LIMIT) throw new WireError(wire('wireExtra.files.copyTooBig'), '20 MiB 를 넘는 파일은 사본으로 만들지 않아.');
  const at = target.record?.at ?? new Date().toISOString();
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, '0');
  const stamp = Number.isNaN(date.getTime()) ? '' : ` (버전 ${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}.${pad(date.getMinutes())})`;
  // Redact first because inserting a date before the extension can split secrets containing dots.
  // Replace <> in redaction markers as for attachment copies because the desktop save dialog uses this default name and Windows forbids them.
  const original = redactProviderKeys(basename(P)).replaceAll('<redacted>', '_redacted_');
  const extension = extname(original);
  return { name: `${extension ? original.slice(0, -extension.length) : original}${stamp}${extension}`, bytes: content.bytes, at };
}
