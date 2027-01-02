import { languageFromPreferred, type UiLanguage } from '../shared/i18n/core';
import type { FileChangeSummary, ProjectScript, ProjectScripts, ProjectReplaceTarget, ProjectReplacePreviewFile, ProjectSearchHit } from '../shared/contracts';
import { join } from 'node:path';
import { constants } from 'node:os';
import { getSystemErrorMap, getSystemErrorName } from 'node:util';

/** Return the abort reason as an error. Wrap non-Error reasons in AbortError so callers can distinguish timedOut. */
export function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  return Object.assign(new Error(typeof reason === 'string' && reason ? reason : 'This operation was aborted'), { name: 'AbortError' });
}

interface Query {
  repo: string;
  op: 'readFile' | 'hasCommit' | 'readPathAcross' | 'listTree' | 'readBlobs' | 'writeBlobs' | 'fileStamps' | 'changes' | 'numstat' | 'numstatPairs';
  ids: string;
  path?: string;
  /** Temporary paths for writeBlobs. Per-file values are 0 for success and 1 for failure. */
  paths?: string[];
  withSizes?: boolean;
  sizes?: number[];
  limit?: number;
  /** Native readBlobs allocates this buffer size and returns only the populated prefix in out. */
  capacity?: number;
}

// code values are 0 success, 1 format or I/O error, 2 file content error, 3 missing object, 4 abort, 5 kind mismatch and 6 output overflow.
// changes stores ASCII status in kinds. numstat stores additions and deletions in values. Negative counts mean binary or unavailable.
// kinds uses 1 regular, 2 executable and 3 link. Multi-record reads also use 0 overflow, 4 lost and 5 missing path.
// readBlobs returns content in out (a zero-copy view of the first used bytes of the allocated buffer) instead of data.
interface Reply {
  code: number;
  held: number;
  used: number;
  out: Buffer;
  kinds: Buffer;
  names: Buffer;
  data: Buffer;
  values: Float64Array;
}

/** Workspace scan request from workspace-scan.ts. Pass TypeScript limit constants unchanged. */
export interface ScanAsk {
  from: string;
  rel: string;
  depth: number;
  /** When false, scan only the directory named by from, matching TypeScript behavior for roots beneath links. */
  descend: boolean;
  stats: boolean;
  maxDepth: number;
  maxEntries: number;
  scanMs: number;
  statMs: number;
  batch: number;
  skip: string[];
}

/** code is 0 on success, 4 on abort and 1 on format or limit errors. names holds NUL-terminated relative paths. With stats, values holds size and mtimeMs per file (-1 size for non-files). */
export interface ScanReply {
  code: number;
  visited: number;
  truncated: boolean;
  late: boolean;
  names: Buffer;
  values: Float64Array;
}

/** Isolated copy scan request from scanFolder in isolated-copy.ts. A files or bytes value of -1 means unlimited. */
export interface CopyAsk {
  root: string;
  files: number;
  bytes: number;
  visitLimit: number;
  pathLimit: number;
  maxFile: number;
  skip: string[];
}

/**
 * code is 0 on success, 1 on format or limit error and 2 on directory read failure (relative path in failed). over is 0 none, 1 visits, 2 files or 3 total size.
 * names holds NUL-terminated slash-separated relative paths. values holds kind, size and mtimeMs per entry.
 * Kinds are 0 included, 1 rule directory, 2 link, 3 oversized, 4 non-regular file, 5 long directory path and 6 long file path.
 */
export interface CopyScanReply {
  code: number;
  over: number;
  files: number;
  bytes: number;
  excluded: number;
  names: Buffer;
  values: Float64Array;
  failed: string;
}

interface Store { readonly checkpointStore: unique symbol }
interface Stop { cancel(): void }

interface BackupResult { code: number; value: number; message: string; missing: boolean }
interface BackupStatus extends BackupResult { why: { call: string; at: string } }
interface BackupFile { path: string; size: number; sha256: string }
interface BackupCandidate {
  backup: { path: string; createdAt: string; ok: boolean; restorable: boolean; bytes: number };
  id: { devHi: number; devLo: number; inoHi: number; inoLo: number };
}
interface Native {
  bkFinishUpgrade(flag: Stop, data: string, folder: string, raw: string, start: number, mac: boolean): Promise<{
    io: BackupStatus & { files: BackupFile[]; folders: string[] }; revision: BackupResult;
    next: number; done: boolean; temp: string; target: string; outcome: boolean;
  }>;
  bkPacks(rows: string): Promise<BackupResult>;
  bkInspect(flag: Stop, root: string, limit: number, version: number): Promise<{
    code: number; path: string; createdAt: string; archive: string; bytes: number; missing: number;
    io: BackupStatus & { files: BackupFile[] };
    db: BackupResult;
  }>;
  bkScanAuto(flag: Stop, folder: string, limit: number, clean: boolean): Promise<{ entries: BackupCandidate[]; status: BackupStatus }>;
  bkGoodCopy(flag: Stop, entries: BackupCandidate[], path: string, sha: string): Promise<string>;
  bkPrune(flag: Stop, folder: string, entries: BackupCandidate[], absent: { path: string; sha256: string }[], remaining: number): Promise<BackupStatus>;
  bkLiveBytes(flag: Stop, data: string, names: string[]): Promise<BackupStatus>;
  bkFinishedAuto(folder: string, limit: number): Promise<boolean>;
}

interface PathAsk {
  path: string;
  below: string;
  platform: number;
  linksOnly: boolean;
}

interface OutputAsk {
  platform: number;
  off: boolean;
  workspacePath: string;
  engine: string;
  folderEngines: Buffer;
  temporary: boolean;
  terminal: boolean;
  settingsAssistant: boolean;
  projectPath: string;
  projectOrigin: string;
  extraFolders: Buffer;
  dataDirectory: string;
  outputRoot: string;
  hasOutputRoot: boolean;
  outputParent: string;
  chatParent: string;
  legacyChatParent: string;
  sessionId: string;
  createdAt: string;
  previous: string;
  preview: boolean;
  chatRootChecked: boolean;
  chatRoot: boolean;
}

interface OutputReply {
  code: number;
  path: string;
}

/** Native state caching link status per path component for one batch. */
export interface PathMemo { readonly __pathMemo: unique symbol }

interface Native {
  pathState(flag: Stop, ask: PathAsk): Promise<number>;
  pathStateSync(ask: PathAsk): number;
  PathMemo: abstract new () => PathMemo;
  pathMemo(): PathMemo;
  pathStateMemo(memo: PathMemo, ask: PathAsk): number;
  /** --napi-owned-output returns codes as a Float64Array. */
  pathStates(flag: Stop, ask: Omit<PathAsk, 'path'> & { paths: string[] }): Promise<{ codes: Float64Array }>;
  /** libuv names from native/uv-errors.pruv. POSIX entries are empty because the host knows their names. */
  osErrorName(windows: boolean, os: number, error: number): string;
  prepareOutput(flag: Stop, ask: OutputAsk): Promise<OutputReply>;
  CheckpointStore: abstract new () => Store;
  PruvCancel: new () => Stop;
  openStore(repo: string): Store;
  openStores(repos: string[]): Store;
  read(state: Store, flag: Stop, query: Required<Omit<Query, 'repo' | 'capacity'>> & {
    filtered: boolean; selected: boolean;
  }, capacity: number): Promise<Reply>;
  scanFiles(flag: Stop, ask: ScanAsk): Promise<ScanReply>;
  scanCopy(flag: Stop, ask: CopyAsk): Promise<CopyScanReply>;
  /** See the comment above turn_changes in native/checkpoints/index.pruv for the result text format. */
  turnChanges(line: Uint8Array, thread: string, turn: string, patched: string): string;
  /** First due instant after the given one, or -1. */
  nextDue(kind: string, text: string, number: number, after: number): number;
  /** Layout described before pick_due in native/checkpoints/due.pruv. */
  pickDue(kind: string, text: string, number: number, next: number, now: number, previous: number, last: number, boot: number, window: number, gap: number): Float64Array;
}

// Remove borrowed state from the pool so concurrent calls on the same repository can proceed independently.
const idle: { repo: string; state: Store; held: number; expiry?: NodeJS.Timeout }[] = [];
let heldBytes = 0;

function borrow(api: Native, repo: string, repos?: string[]): Store {
  for (let i = idle.length - 1; i >= 0; i--) {
    if (idle[i].repo !== repo) continue;
    const [entry] = idle.splice(i, 1);
    heldBytes -= entry.held;
    clearTimeout(entry.expiry);
    return entry.state;
  }
  return repos ? api.openStores(repos) : api.openStore(repo);
}

/** File contents kept for a following apply call are dropped with their state after this time. */
const KEPT_MS = 10_000;

function release(repo: string, state: Store, held: number, kept = 0): void {
  const entry: (typeof idle)[number] = { repo, state, held: held + kept };
  if (kept) {
    entry.expiry = setTimeout(() => {
      const at = idle.indexOf(entry);
      if (at >= 0) heldBytes -= idle.splice(at, 1)[0].held;
    }, KEPT_MS).unref();
  }
  idle.push(entry);
  heldBytes += entry.held;
  while (idle.length > 1 && (idle.length > 32 || heldBytes > 32 * 1024 * 1024)) {
    const oldest = idle.shift()!;
    clearTimeout(oldest.expiry);
    heldBytes -= oldest.held;
  }
}

let loaded: Native | undefined;
/** Sorted exports for this build include public functions and state from native/checkpoints/*.pruv plus watchOpen, PruvWatch and PruvCancel. */
const EXPORTS = ['CheckpointStore', 'PathMemo', 'PruvCancel', 'PruvWatch', 'applyCopy', 'attachmentBase', 'attachmentLocation',
  'biNext', 'biOpen', 'biOpenFile', 'browserSources', 'chNew', 'chSessionEnd', 'chSettings', 'checkWriteBase',
  'cleanPreview', 'copyIncluded', 'copyScanned', 'directoryList', 'distinctFolders', 'findFiles', 'folderBatch', 'folderCheck', 'imageLocation', 'imageRemap', 'lairUploads', 'moveTarget', 'nextDue',
  'openStore', 'openStores', 'osErrorName', 'pathMemo', 'pathState', 'pathStateMemo', 'pathStateSync', 'pathStates', 'pickDue', 'piecePlan',
  'prepareOutput', 'previewCopyApply', 'previewPaths', 'projectExisting', 'projectRequest', 'projectScripts', 'quickFold', 'quickPaths', 'rankPaths', 'read', 'recordSignatures', 'registerBridgeHost', 'relocatePaths',
  'removeCopy', 'replyBase', 'replySource', 'restoreLocation', 'rlJudge', 'ruleContent', 'ruleIo', 'safeName', 'savePathValid', 'scanCopy',
  'scanFiles', 'scopeFlags', 'snapshotBatch', 'snapshotCompare', 'snapshotSteps', 'snapshotValid', 'snapshotWrite', 'svgImage', 'targetMedia',
  'targetResultAbsolute', 'targetRoute', 'taskOutputClip', 'teCodex', 'teComplete', 'teFinish', 'teIo', 'teNew', 'teNotify', 'teReset', 'teSaved', 'teStart',
  'trashPack', 'trashOriginal', 'trashRemoveOriginals', 'trashRestore', 'trashRepair',
  'textDecode', 'textFind', 'textPattern', 'turnChanges', 'watchOpen', 'wtCleanPreview', 'wtRemove', 'wtiPreview', 'wtlBranches', 'wtlSelect', 'wtlTrees'];

/** store-native.ts shares this .node module to keep one SQLite instance. */
export function checkpoints(): Native {
  if (loaded) return loaded;
  const file = join(__dirname, '../documents/native', `checkpoints-${process.platform}-${process.arch}.node`);
  const api: Native = require(file);
  const ctor = api.PruvCancel;
  // The module also exports store_*.pruv functions. Validate required function names here without checking the total count.
  if (EXPORTS.some(name => typeof (api as unknown as Record<string, unknown>)[name] !== 'function')
    || typeof ctor.prototype.cancel !== 'function') {
    throw new Error(`Invalid checkpoint module ${file}`);
  }
  return loaded = api;
}

export function fileKind(kind: number): 'file' | 'exec' | 'link' {
  return kind === 3 ? 'link' : kind === 2 ? 'exec' : 'file';
}

export async function readCheckpoint(query: Query, signal?: AbortSignal, deadline?: number): Promise<Reply> {
  const api = checkpoints();
  const { repo, op, ids, path, paths, sizes, withSizes, limit, capacity } = query;
  return limited(api, signal, deadline, async flag => {
    const state = borrow(api, repo);
    const result = await api.read(state, flag, {
      op, ids, path: path ?? '', filtered: path !== undefined,
      paths: paths ?? [], selected: paths !== undefined, withSizes: withSizes ?? false,
      sizes: sizes ?? [], limit: limit ?? -1,
    }, capacity ?? 0);
    release(repo, state, result.held);
    return result;
  });
}

/** Run one call that signal or deadline (60 seconds by default) cancels. */
async function limited<T>(api: Native, signal: AbortSignal | undefined, deadline: number | undefined, work: (flag: Stop) => Promise<T>): Promise<T> {
  if (signal?.aborted) throw abortError(signal);
  const end = deadline ?? Date.now() + 60_000;
  const flag = new api.PruvCancel();
  const cancel = () => flag.cancel();
  signal?.addEventListener('abort', cancel, { once: true });
  // One timer covers the deadline including worker queue time.
  const remaining = end - Date.now();
  const timer = remaining > 0 && remaining <= 2_147_483_647 ? setTimeout(cancel, remaining) : undefined;
  let result: T;
  try {
    if (remaining <= 0) flag.cancel();
    result = await work(flag);
  } catch (error) {
    if (signal?.aborted) throw abortError(signal);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
  if (signal?.aborted) throw abortError(signal);
  return result;
}

interface Native {
  directoryList(flag: Stop, ask: { path: string; locale: string; workspace: boolean; broad: boolean; limit: number; readMs: number; statMs: number; batch: number }): Promise<{
    code: number; os: number; errorName: string; limited: number; dropped: number; names: Buffer; values: Float64Array;
  }>;
  quickFold(paths: Uint16Array, folders: boolean, casing: string): QuickFold;
  quickPaths(paths: Uint16Array, folded: Uint16Array, table: Uint8Array, tokens: Uint16Array, limit: number, locale: string): Float64Array;
  rankPaths(paths: Uint8Array, scores: Uint8Array, limit: number, filterOnly: boolean, locale: string): Float64Array;
  previewPaths(paths: Uint8Array, locale: string): Float64Array;
}

export const DIRECTORY_LIMIT = 2000;

/** Name sort language follows runtime UI changes (ko or en). On servers and older desktops without a UI language, resolve locale using UI rules. */
let sortLocale = sortLanguage(process.env.LAIR_NEXT_UI_LANGUAGE, process.env.LAIR_NEXT_LOCALE);
function sortLanguage(language: unknown, locale: unknown): UiLanguage {
  return language === 'ko' || language === 'en' ? language : languageFromPreferred(typeof locale === 'string' ? [locale] : []);
}
export function setSortLanguage(language: unknown, locale: unknown): void { sortLocale = sortLanguage(language, locale); }

/** Callers set readMs per view to limit time spent reading names in broad directories. */
export async function directoryNative(path: string, broad: boolean, readMs: number, stats?: { statMs: number; batch: number }) {
  const api = checkpoints();
  const result = await api.directoryList(new api.PruvCancel(), {
    path, locale: sortLocale, broad, workspace: !!stats, limit: DIRECTORY_LIMIT, readMs, statMs: stats?.statMs ?? 0, batch: stats?.batch ?? 1,
  });
  if (result.code) throw writeIoError(result, broad ? 'opendir' : 'scandir', path);
  const limited = result.limited === 1 ? 'entries' as const : result.limited === 2 ? 'time' as const : undefined;
  const names = result.names.length ? result.names.toString('utf8').slice(0, -1).split('\0') : [];
  return { names, values: result.values, dropped: result.dropped, limited };
}

type QuickFold = { folded: Uint16Array; table: Buffer };
export type QuickPaths = { paths: Uint16Array; files?: QuickFold; folders?: QuickFold };

/** Every path has a NUL after it. */
export function quickInputNative(text: string): QuickPaths {
  return { paths: utf16(text) };
}

export function quickPathsNative(input: QuickPaths, tokens: string[], limit: number, folders: boolean): Float64Array {
  const api = checkpoints();
  const key = folders ? 'folders' : 'files';
  const { folded, table } = input[key] ??= api.quickFold(input.paths, folders, defaultLocale);
  return api.quickPaths(input.paths, folded, table, utf16(tokens.join(' ')), limit, sortLocale);
}

// Reuse RANK_CHUNK slots (about 80 KB) for scores, lengths and caller IDs regardless of list size.
// When full, retain candidates through the cutoff ties. Discarded items rank below at least limit candidates by score and length.
// Subsequently skip items below the cutoff but retain ties.
const RANK_CHUNK = 4096;
let rankScores = new Float64Array(RANK_CHUNK * 2);
let rankIds = new Uint32Array(RANK_CHUNK);
let rankUsed = 0;
let rankMatched = 0;
let rankLimit = 0;
let cutScore = -Infinity;
let cutLength = Infinity;

/**
 * Begin ranking via rank.pruv. Feed matches with rankAdd and get the top limit IDs with rankEnd by descending score, ascending length and path name.
 * Call synchronously within one tick. Break final ties by UTF-16 code unit.
 */
export function rankBegin(limit: number): void {
  rankUsed = 0;
  rankMatched = 0;
  rankLimit = limit;
  cutScore = -Infinity;
  cutLength = Infinity;
}

export function rankAdd(id: number, score: number, length: number): void {
  rankMatched++;
  if (score < cutScore || (score === cutScore && length > cutLength)) return;
  if (rankUsed === rankIds.length) rankKeep();
  rankScores[rankUsed * 2] = score;
  rankScores[rankUsed * 2 + 1] = length;
  rankIds[rankUsed++] = id;
}

// Retained IDs including cutoff ties stay in input order for forward compaction. The worst retained score and length set the new cutoff.
// Double capacity if ties retain more than half the slots.
function rankKeep(): void {
  const keep = checkpoints().rankPaths(NO_PATHS, new Uint8Array(rankScores.buffer, 0, rankUsed * 16), rankLimit, true, sortLocale);
  let score = Infinity;
  let length = -Infinity;
  for (let k = 0; k < keep.length; k++) {
    const at = keep[k];
    const s = rankScores[at * 2];
    const l = rankScores[at * 2 + 1];
    rankScores[k * 2] = s;
    rankScores[k * 2 + 1] = l;
    rankIds[k] = rankIds[at];
    if (s < score || (s === score && l > length)) { score = s; length = l; }
  }
  rankUsed = keep.length;
  if (rankUsed >= rankLimit) { cutScore = score; cutLength = length; }
  if (rankUsed * 2 > rankIds.length) {
    const scores = new Float64Array(rankScores.length * 2);
    const ids = new Uint32Array(rankIds.length * 2);
    scores.set(rankScores.subarray(0, rankUsed * 2));
    ids.set(rankIds.subarray(0, rankUsed));
    rankScores = scores;
    rankIds = ids;
  }
}

/** Return top rankAdd IDs and total matches submitted. Release extra capacity allocated for ties afterward. */
export function rankEnd(path: (id: number) => string): { order: number[]; matched: number } {
  const ids = rankIds;
  const order = rankNative(rankScores, rankUsed, i => path(ids[i]), rankLimit).map(i => ids[i]);
  if (rankIds.length > RANK_CHUNK) { rankScores = new Float64Array(RANK_CHUNK * 2); rankIds = new Uint32Array(RANK_CHUNK); }
  return { order, matched: rankMatched };
}

// scores holds [score, length] per item. Use only the first count entries and omit paths outside the result.
function rankNative(scores: Float64Array, count: number, path: (i: number) => string, limit: number): number[] {
  if (!count) return [];
  const api = checkpoints();
  const packed = new Uint8Array(scores.buffer, 0, count * 16);
  // Candidate IDs including cutoff ties remain in input order, allowing forward score compaction in the same buffer.
  const selected = count > limit * 4 ? api.rankPaths(NO_PATHS, packed, limit, true, sortLocale) : undefined;
  const n = selected?.length ?? count;
  let order: Float64Array;
  try {
    let size = 0;
    for (let i = 0; i < n; i++) {
      const at = selected?.[i] ?? i;
      size = bundlePath(size, path(at));
      scores[i * 2] = scores[at * 2];
      scores[i * 2 + 1] = scores[at * 2 + 1];
    }
    order = api.rankPaths(bundle.subarray(0, size), packed.subarray(0, n * 16), limit, false, sortLocale);
  } finally { releaseBundle(); }
  return Array.from(order, i => selected?.[i] ?? i);
}

// Write NUL-terminated UTF-8 paths directly into a module buffer to avoid string concatenation and copying per call.
// Use the buffer within one tick only. Release buffers larger than BUNDLE_KEEP after the call.
const BUNDLE_KEEP = 256 * 1024;
const NO_PATHS = new Uint8Array(0);
let bundle = Buffer.allocUnsafe(0);

/** Write the path and NUL at the given offset and return the next offset. Each UTF-16 code unit needs at most three UTF-8 bytes. */
function bundlePath(at: number, path: string): number {
  const need = at + path.length * 3 + 1;
  if (need > bundle.length) {
    const grown = Buffer.allocUnsafe(Math.max(need, bundle.length * 2, 64 * 1024));
    bundle.copy(grown, 0, 0, at);
    bundle = grown;
  }
  at += bundle.write(path, at);
  bundle[at] = 0;
  return at + 1;
}

function releaseBundle(): void {
  if (bundle.length > BUNDLE_KEEP) bundle = Buffer.allocUnsafe(0);
}

export function previewPathsNative(paths: string[]) {
  const api = checkpoints();
  if (!paths.length) return [];
  let order: Float64Array;
  try {
    let size = 0;
    for (const path of paths) size = bundlePath(size, path);
    order = api.previewPaths(bundle.subarray(0, size), sortLocale);
  } finally { releaseBundle(); }
  if (order.length !== paths.length) throw new Error(`Name sort returned ${order.length} of ${paths.length}`);
  const sorted = new Array<string>(order.length);
  for (let i = 0; i < order.length; i++) sorted[i] = paths[order[i]];
  return sorted;
}

/** Match the noncancelable TypeScript workspace scan with a flag that never aborts. Native code enforces the time limit. */
export function scanNative(ask: ScanAsk): Promise<ScanReply> {
  const api = checkpoints();
  return api.scanFiles(new api.PruvCancel(), ask);
}

/** Keep isolated copy scans noncancelable like the earlier TypeScript implementation. */
export function scanCopyNative(ask: CopyAsk): Promise<CopyScanReply> {
  const api = checkpoints();
  return api.scanCopy(new api.PruvCancel(), ask);
}

export function platformCode(platform: NodeJS.Platform): number {
  return platform === 'win32' ? 2 : platform === 'darwin' ? 1 : 0;
}

export function pathStateNative(path: string, below: string | undefined, linksOnly: boolean, platform = process.platform): Promise<number> {
  const api = checkpoints();
  return api.pathState(new api.PruvCancel(), { path, below: below ?? '', platform: platformCode(platform), linksOnly });
}

export function pathStateSyncNative(path: string, below: string | undefined, linksOnly: boolean): number {
  return checkpoints().pathStateSync({ path, below: below ?? '', platform: platformCode(process.platform), linksOnly });
}

export function newPathMemo(): PathMemo {
  return checkpoints().pathMemo();
}

/** Cached checks are synchronous because only one call can use the state at a time. */
/** Check paths in one async call with per-call component caching and worker-thread disk reads. Return pathStateNative values in paths order. */
export async function pathStatesNative(paths: string[], linksOnly: boolean): Promise<Float64Array> {
  const api = checkpoints();
  return (await api.pathStates(new api.PruvCancel(), { paths, below: '', platform: platformCode(process.platform), linksOnly })).codes;
}

/** Node error name for a Windows error number from this OS. */
export function windowsErrorNameNative(os: number): string {
  return checkpoints().osErrorName(true, os, 0);
}

export function pathStateMemoNative(memo: PathMemo, path: string, below: string | undefined, linksOnly: boolean, platform = process.platform): number {
  return checkpoints().pathStateMemo(memo, { path, below: below ?? '', platform: platformCode(platform), linksOnly });
}

function nulList(items: readonly string[]): Buffer {
  return Buffer.from(items.length ? items.join('\0') + '\0' : '');
}

export function prepareOutputNative(ask: Omit<OutputAsk, 'platform' | 'folderEngines' | 'extraFolders'> & {
  folderEngines: readonly string[];
  extraFolders: readonly string[];
}): Promise<OutputReply> {
  return Promise.resolve().then(() => {
    const api = checkpoints();
    return api.prepareOutput(new api.PruvCancel(), {
      ...ask, platform: platformCode(process.platform),
      folderEngines: nulList(ask.folderEngines), extraFolders: nulList(ask.extraFolders),
    });
  }).catch(() => ({ code: 2, path: '' }));
}

const CHANGE_KINDS: FileChangeSummary['kind'][] = ['modified', 'added', 'deleted', 'renamed'];
const CHANGE_STATUS = ['ok', 'other', 'invalid'] as const;

/** Pass the engine line's original UTF-8 bytes without decoding. See the description before turn_changes in index.pruv for the output format. */
export function turnChangesNative(line: Uint8Array, threadId: string, turnId: string, patched: string[]) {
  const out = checkpoints().turnChanges(line, threadId, turnId, patched.join('\0'));
  const changes: FileChangeSummary[] = [];
  let at = out.indexOf('\n') + 1;
  if (!at) return { status: CHANGE_STATUS[Number(out)], changes, dropped: 0 };
  const head = out.slice(0, at - 1).split(' ');
  for (let i = 1; i < head.length; i += 4) {
    const end = at + Number(head[i + 3]);
    changes.push({ path: out.slice(at, end), kind: CHANGE_KINDS[Number(head[i])], added: Number(head[i + 1]), removed: Number(head[i + 2]) });
    at = end;
  }
  return { status: CHANGE_STATUS[0], changes, dropped: Number(head[0]) };
}

interface ProjectAsk {
  kind: 'create' | 'rename' | 'trash' | 'apply' | 'preview' | 'list-dir' | 'read-text' | 'write-text' | 'locate';
  folder: string; path: string; to: string; dir: boolean; blocked: boolean; platform: number;
}
export interface ProjectReply {
  status: string; rel: string; abs: string; parentReal: string;
  dev: number; ino: number; until: number; os: number; errorName: string;
  destination: string; to: string; direct: boolean; size: number;
}

interface TrashRoot { base: string; parts: readonly string[] }
export interface PackedFile { path: string; sha256: string; bytes: number }
export interface TrashFileReply {
  code: number; why: { call: string; at: string }; dest: string; original: string; files: PackedFile[];
}

interface Native {
  trashPack(signal: AbortSignal, directory: string, root: TrashRoot, id: string): Promise<TrashFileReply>;
  trashOriginal(directory: string, id: string, file: PackedFile): Promise<TrashFileReply>;
  trashRemoveOriginals(directory: string, id: string, files: readonly PackedFile[]): Promise<TrashFileReply>;
  trashRestore(directory: string, root: TrashRoot, id: string, files: readonly PackedFile[]): Promise<TrashFileReply>;
  trashRepair(root: TrashRoot, location: string, source: string, sha: string): Promise<TrashFileReply>;
  projectScripts(folder: string): Promise<{ packageManager: ProjectScripts['packageManager'] | ''; packages: ProjectScript[]; targets: ProjectScript[]; invalid: boolean }>;
  projectExisting(flag: Stop | AbortSignal, ask: { folder: string; paths: string[]; platform: number }, signal?: AbortSignal): Promise<{ paths: string[] }>;
  projectRequest(flag: Stop | AbortSignal, ask: ProjectAsk, signal?: AbortSignal): Promise<ProjectReply>;
}

export function projectExistingNative(folder: string, paths: string[]): Promise<{ paths: string[] }> {
  const api = checkpoints();
  return api.projectExisting(new api.PruvCancel(), { folder, paths, platform: platformCode(process.platform) });
}

export function projectRequestNative(ask: Omit<ProjectAsk, 'platform'>): Promise<ProjectReply> {
  const api = checkpoints();
  return api.projectRequest(new api.PruvCancel(), { ...ask, platform: platformCode(process.platform) });
}

interface IncludeAsk { source: string; dir: string; paths: string[]; sizes: number[]; platform: number }
interface Native {
  copyIncluded(flag: Stop | AbortSignal, ask: IncludeAsk, signal?: AbortSignal): Promise<{ copied: number; existing: number; skipped: number; cancelled: boolean }>;
}

export async function copyIncludedNative(source: string, dir: string, files: Array<{ path: string; size: number }>) {
  const api = checkpoints();
  const { copied, existing, skipped } = await api.copyIncluded(new api.PruvCancel(), {
    source, dir, paths: files.map(item => item.path), sizes: files.map(item => item.size), platform: platformCode(process.platform),
  });
  return { copied, existing, skipped };
}

interface RuleOutput {
  first: number; conflict: boolean;
  code: number; actual: string; size: number; data: Buffer; version: string; next: number; more: boolean;
  devHi: number; devLo: number; inoHi: number; inoLo: number; mode: number;
  mt: number; mr: number; ct: number; cr: number;
}

interface CleanInput {
  root: string; paths: string; included: Uint8Array; sizes: number[]; hashes: Buffer;
  skip: readonly string[]; visitLimit: number; maxFile: number; samples: number;
}
interface RemoveCopyInput {
  dir: string; expectedName: string; managedFolder: string; appRoot: string; managedDir?: string;
}
interface WriteInput {
  root: string; path: string; cloneRoot?: string; guarded: boolean; backed: boolean;
  from?: { kind: string; bytes: Buffer }; to?: { kind: string; bytes: Buffer }; fromSha?: string; fromKind?: string;
}

interface Native {
  ruleContent(data: Buffer): { version: string; first: number };
  ruleIo(flag: Stop, ask: { path: string; platform: number; action: number; offset: number; want: number; version: string }): Promise<RuleOutput>;
  cleanPreview(flag: Stop, ask: CleanInput): Promise<{
    code: number; changed: number; added: number; count: number; names: Buffer; kinds: Buffer; failed: string;
  }>;
  removeCopy(flag: Stop, ask: Required<RemoveCopyInput> & { recorded: boolean; platform: number }): Promise<number>;
  snapshotValid(path: string): boolean;
  snapshotWrite(flag: Stop, ask: ReturnType<typeof writeRequest>): Promise<{ code: number; detail: string }>;
  treesDiffer(state: Store, flag: Stop, ask: DifferAsk): Promise<{ code: number; held: number; count: number; paths: string[] }>;
  checkWriteBase(stop: Stop, call: ToolCall, ask: WriteBaseAsk): Promise<{ excluded: string; unreachable: string[] }>;
  snapshotCompare(flag: Stop, ask: ReturnType<typeof writeRequest>): Promise<{
    code: number; kind: number; digest: string; data: Buffer; error: number;
  }>;
  snapshotBatch(state: Store, flag: Stop, ask: {
    root: string; cloneRoot: string; mask: number; platform: number;
    paths: string[]; kinds: string[]; ids: string[]; sizes: number[]; timed: boolean;
  }): Promise<Omit<Reply, 'out'>>;
}

export function ruleContentNative(data: Buffer) { return checkpoints().ruleContent(data); }

export async function ruleIoNative(path: string, action: 0 | 1 | 2 | 3 | 4, offset = 0, want = 0, version = '') {
  const api = checkpoints();
  const out = await api.ruleIo(new api.PruvCancel(), { path, action, offset, want, version, platform: platformCode(process.platform) });
  return {
    ...out,
    initial: {
      dev: BigInt(out.devHi) << 32n | BigInt(out.devLo), ino: BigInt(out.inoHi) << 32n | BigInt(out.inoLo),
      size: BigInt(out.size), mode: BigInt(out.mode),
      mtimeNs: BigInt(out.mt) * 1000000000n + BigInt(out.mr), ctimeNs: BigInt(out.ct) * 1000000000n + BigInt(out.cr),
    },
  };
}

interface CopyEntry { path: string; include: boolean; size: number; sha256?: string }
interface IsoAsk {
  scan: CopyAsk; source: string; checkSource: boolean; platform: number;
  paths: string; included: Uint8Array; hashes: Buffer;
}
export interface IsoFault { code: number; errorName: string; op: number; base: number; path: string }
export interface IsoRow {
  path: string; index: number; code: number; size: number; ms: number; mode: number; sha: string; fault: IsoFault;
}
export interface IsoReply {
  code: number; over: number; bytes: number; fault: IsoFault; rows: IsoRow[]; deleted: string[]; version: string; backup: boolean;
}
interface Native {
  copyScanned(flag: Stop, source: string, dir: string, paths: string[], limit: number): Promise<IsoReply>;
  previewCopyApply(flag: Stop, ask: IsoAsk): Promise<IsoReply>;
  applyCopy(flag: Stop, ask: IsoAsk, expect: string, backupRoot: string, stamp: string): Promise<IsoReply>;
}

function copyEntries(entries: readonly CopyEntry[]) {
  // Pack NUL-terminated paths and 32-byte hashes. Use 2 for unreadable hashes.
  // Match the older TypeScript lowercase hex comparison by treating uppercase hashes as unreadable (changed).
  const hashes = Buffer.alloc(entries.length * 32);
  const included = new Uint8Array(entries.length);
  let paths = '';
  for (const [index, entry] of entries.entries()) {
    paths += entry.path + '\0';
    if (entry.include) included[index] = entry.sha256 && /^[0-9a-f]{64}$/.test(entry.sha256) && hashes.write(entry.sha256, index * 32, 'hex') === 32 ? 1 : 2;
  }
  return { paths, hashes, included };
}

export function copyScannedNative(source: string, dir: string, paths: string[], limit: number) {
  const api = checkpoints();
  return api.copyScanned(new api.PruvCancel(), source, dir, paths, limit);
}

export function copyApplyNative(scan: CopyAsk, source: string | undefined, entries: readonly CopyEntry[],
  apply?: { expect: string; backupRoot: string; stamp: string }) {
  const api = checkpoints();
  const ask = { scan, source: source ?? '', checkSource: source !== undefined, platform: platformCode(process.platform), ...copyEntries(entries) };
  return apply ? api.applyCopy(new api.PruvCancel(), ask, apply.expect, apply.backupRoot, apply.stamp)
    : api.previewCopyApply(new api.PruvCancel(), ask);
}

export async function cleanPreviewNative(ask: Omit<CleanInput, 'paths' | 'included' | 'sizes' | 'hashes'>, entries: readonly CopyEntry[]) {
  const api = checkpoints();
  const sizes = entries.map(entry => entry.size);
  const out = await api.cleanPreview(new api.PruvCancel(), { ...ask, sizes, ...copyEntries(entries) });
  return { ...out, names: out.names.toString('utf8').split('\0').slice(0, -1) };
}

export async function removeCopyNative(input: RemoveCopyInput) {
  const api = checkpoints();
  return api.removeCopy(new api.PruvCancel(), {
    ...input, recorded: input.managedDir !== undefined, managedDir: input.managedDir ?? '', platform: platformCode(process.platform),
  });
}

interface Native { recordSignatures(lines: string): string }

const SIGNATURE_LENGTH = 22;
/** One fingerprint per JSON line. */
export function recordSignaturesNative(lines: string): string[] {
  const text = checkpoints().recordSignatures(lines);
  const out: string[] = [];
  for (let at = 0; at < text.length; at += SIGNATURE_LENGTH) out.push(text.slice(at, at + SIGNATURE_LENGTH));
  return out;
}

export function snapshotValidNative(path: string) {
  return checkpoints().snapshotValid(path);
}

const emptySnapshotBytes = Buffer.alloc(0);

export function writeRequest(input: WriteInput, preview = false, mergeLimit = 0, preferSha = false) {
  return {
    preview, mergeLimit, preferSha,
    root: input.root, path: input.path, mask: process.umask(), cloneRoot: input.cloneRoot ?? '', guarded: input.guarded,
    fromKind: input.from?.kind ?? '', prior: input.from?.bytes ?? emptySnapshotBytes,
    useSha: input.fromSha !== undefined, sha: input.fromSha ?? '', shaKind: input.fromKind ?? '',
    toKind: input.to?.kind ?? '', data: input.to?.bytes ?? emptySnapshotBytes, backed: input.backed, platform: platformCode(process.platform),
  };
}

export async function snapshotWriteNative(input: WriteInput) {
  const api = checkpoints();
  return api.snapshotWrite(new api.PruvCancel(), writeRequest(input));
}

export async function snapshotCompareNative(input: Omit<WriteInput, 'guarded' | 'backed'> & {
  preview?: boolean; mergeLimit?: number; preferSha?: boolean;
}) {
  const api = checkpoints();
  return api.snapshotCompare(new api.PruvCancel(), writeRequest({ ...input, guarded: true, backed: false },
    input.preview, input.mergeLimit, input.preferSha));
}

export async function snapshotBatchNative(repo: string, root: string, entries: readonly {
  path: string; kind: string; oid: string; size: number;
}[], cloneRoot: string | undefined, timed: boolean, signal?: AbortSignal) {
  const api = checkpoints();
  const flag = new api.PruvCancel();
  const cancel = () => flag.cancel();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const state = borrow(api, repo);
    const paths: string[] = [], kinds: string[] = [], ids: string[] = [], sizes: number[] = [];
    for (const entry of entries) {
      paths.push(entry.path);
      kinds.push(entry.kind);
      ids.push(entry.oid);
      sizes.push(entry.size);
    }
    const result = await api.snapshotBatch(state, flag, {
      root, timed, cloneRoot: cloneRoot ?? '', mask: process.umask(), platform: platformCode(process.platform),
      paths, kinds, ids, sizes,
    });
    release(repo, state, result.held);
    return { code: result.code, index: result.used, codes: result.values, clashes: result.names.toString('utf8').split('\0') };
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

/** Operations of snapshot_steps in native/checkpoints/steps.pruv. */
const STEP_OPS = { judge: 0, apply: 1, recover: 2, probe: 3, restore: 4, match: 5 } as const;
export type StepOp = keyof typeof STEP_OPS;
/** before, after and backup are commits of the hidden repositories, absent when the path has no such side. */
export interface NativeStep { path: string; before?: string; after?: string; backup?: string; mark?: boolean; sha?: string; shaKind?: string; /** Object of the after side found by an earlier judge call */ afterObject?: { oid: string; kind: number } }
export interface StepResult {
  /** snapshotWrite code, 40 pending trash, 41 no source, 42 missing from the source */
  code: number;
  detail: string;
  /** Read code of an unreadable side, otherwise 0 */
  fail: number;
  kind: number; error: number; digest: string;
  before: number; after: number; size: number; beforeDigest: string; afterDigest: string; afterOid: string;
}

interface Native {
  snapshotSteps(state: Store, flag: Stop, ask: {
    op: number; root: string; mask: number; platform: number; commits: string[]; paths: string[];
    before: number[]; after: number[]; backups: number[]; marks: boolean[]; shas: string[]; shaKinds: string[]; afterIds: string[]; afterKinds: number[];
  }): Promise<{
    code: number; held: number; kept: number; codes: Float64Array; errors: Float64Array; fails: Float64Array; sizes: Float64Array;
    kinds: Buffer; digests: string[]; names: string[]; ids: string[];
  }>;
}

/** Process the steps in order in one worker call. repos are the hidden repositories that hold the commits. */
export async function snapshotStepsNative(repos: string[], op: StepOp, root: string, steps: readonly NativeStep[]): Promise<StepResult[]> {
  if (!steps.length) return [];
  const api = checkpoints();
  const commits: string[] = [];
  const known = new Map<string, number>();
  const at = (commit: string | undefined) => {
    if (commit === undefined) return -1;
    let index = known.get(commit);
    if (index === undefined) { index = commits.push(commit) - 1; known.set(commit, index); }
    return index;
  };
  const ask = { op: STEP_OPS[op], root, mask: process.umask(), platform: platformCode(process.platform), commits,
    paths: steps.map(step => step.path), before: steps.map(step => at(step.before)), after: steps.map(step => at(step.after)),
    backups: steps.map(step => at(step.backup)), marks: steps.map(step => step.mark === true),
    shas: steps.map(step => step.sha ?? ''), shaKinds: steps.map(step => step.shaKind ?? ''),
    afterIds: steps.map(step => step.afterObject?.oid ?? ''), afterKinds: steps.map(step => step.afterObject?.kind ?? 0) };
  // The judge and apply calls of one change name the same repositories in different order.
  repos.sort();
  const key = repos.join('\0');
  const state = borrow(api, key, repos);
  const out = await api.snapshotSteps(state, new api.PruvCancel(), ask);
  release(key, state, out.held, out.kept);
  let clash = 0;
  // A stopped call reports the finished items. The rest were not touched.
  return steps.map((_, i) => i >= out.codes.length ? {
    code: 0, detail: '', fail: out.code || 1, error: 0, kind: 0, before: 0, after: 0, size: 0, beforeDigest: '', afterDigest: '', digest: '', afterOid: '',
  } : ({
    code: out.codes[i], detail: out.codes[i] === 38 ? out.names[clash++] : '', fail: out.fails[i], error: out.errors[i], size: out.sizes[i],
    kind: out.kinds[3 * i], before: out.kinds[3 * i + 1], after: out.kinds[3 * i + 2],
    beforeDigest: out.digests[3 * i] ?? '', afterDigest: out.digests[3 * i + 1] ?? '', digest: out.digests[3 * i + 2] ?? '', afterOid: out.ids[i] ?? '',
  }));
}

/** wanted and got are commits. The lists hold what each side excluded; wantedFull: the wanted list was cut, so extra paths prove nothing. */
export interface DifferAsk { wanted: string; got: string; wantedOut: string[]; gotOut: string[]; wantedFull: boolean }

/** Program, folder and environment of a child that a native entry starts (github-native.ts builds it). */
export interface ToolCall { program: string; folder: string; names: string[]; values: string[] }
export interface WtAsk { dir: string; branch: string; baseRef: string; baseOid: string; merged: string; remotes: string[] }
interface WtGit { code: number; out: string; err: string; timedOut: boolean }
export interface WtResult { fault: { spawn: boolean; status: WtGit }; branch: { oid: string; autoDelete: boolean; remote: boolean } }
type WtLookup<T> = Promise<Pick<WtResult, 'fault'> & T>;
interface Native {
  wtiPreview(flag: Stop, call: ToolCall, platform: number, prior: string, hasPrior: boolean): WtLookup<{
    timeout: boolean; hasPatternFile: boolean; hash: string; files: { path: string; size: number }[]; skipped: { path: string; kind: 1 | 2 | 3 | 4 }[];
    count: number; bytes: number; over: 0 | 1 | 2 | 3; approved: boolean; changed: boolean;
  }>;
  wtlTrees(flag: Stop, call: ToolCall, platform: number, mode: 'main' | 'list' | 'registered', dir: string, branch: string):
    WtLookup<{ main: string; registered: boolean; listed: { path: string; head: string; branch: string }[] }>;
  wtlBranches(flag: Stop, call: ToolCall, platform: number, allRefs: boolean): WtLookup<{ refsFailed: boolean; branch: string; commit: string;
    branches: { name: string; current: boolean; usedBy: string; time: string; subject: string }[] }>;
  wtlSelect(flag: Stop, call: ToolCall, ask: { wanted: string; checkOnly: boolean; base: string; hasBase: boolean; oid: string; pinned: boolean }):
    WtLookup<{ error: string; branch: string; baseRef: string; oid: string; number: number; code: number; late: boolean }>;
  wtCleanPreview(flag: Stop, call: ToolCall, ask: WtAsk): Promise<WtResult & {
    missing: boolean; head: string; unmerged: number; remote: number;
    loss: { tracked: number; untracked: number; ignored: number; submodules: number; count: number; names: { kind: number; path: string }[] };
  }>;
  wtRemove(flag: Stop, call: ToolCall, ask: WtAsk, missing: boolean, discard: boolean, deleteBranch: boolean):
    Promise<WtResult & { removed: WtGit; forced: boolean; attempted: boolean; deleted: WtGit }>;
}
interface WriteBaseAsk { repo: string; commit: string; git: boolean; scopeRel: string; startRel: string; task: string; deadline: number }

/** A native entry takes one cancel flag: signal and the default read timeout both cancel it. A cancelled call still returns. */
export function checkWriteBaseNative(signal: AbortSignal, call: ToolCall, ask: WriteBaseAsk) {
  const api = checkpoints();
  return limited(api, undefined, undefined, async flag => {
    const cancel = () => flag.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (signal.aborted) flag.cancel();
      return await api.checkWriteBase(flag, call, ask);
    } finally { signal.removeEventListener('abort', cancel); }
  });
}

/** Count the paths that differ between two commits, apart from the ones either side excluded. repos are the hidden repositories that hold them. */
export async function treesDifferNative(repos: string[], ask: DifferAsk, signal?: AbortSignal, deadline?: number): Promise<{ code: number; count: number; paths: string[] }> {
  const api = checkpoints();
  repos.sort();
  const key = repos.join('\0');
  return limited(api, signal, deadline, async flag => {
    const state = borrow(api, key, repos);
    const out = await api.treesDiffer(state, flag, ask);
    release(key, state, out.held);
    return out;
  });
}

const namedErrors: Record<number, string> = { 3: 'ENOENT', 4: 'ENOTDIR', 5: 'EACCES', 6: 'EPERM' };
let errnoNames: Map<number, string> | undefined;
let systemErrors: ReturnType<typeof getSystemErrorMap> | undefined;
let errnoByName: Map<string, number> | undefined;

/** Convert fail_code or a project OS error to a Node ErrnoException. */
export function writeIoError(code: number | Pick<ProjectReply, 'os' | 'errorName'>, syscall: string, path: string, pathState = false): NodeJS.ErrnoException {
  if (!errnoByName) {
    systemErrors = getSystemErrorMap();
    errnoByName = new Map();
    for (const [errno, [name]] of systemErrors) if (!errnoByName.has(name)) errnoByName.set(name, errno);
  }
  let name: string | undefined;
  let errno: number | undefined;
  if (typeof code === 'number') {
    name = namedErrors[code];
    if (!name && code > 1000) {
      if (process.platform === 'win32') name = windowsErrorNameNative(code - 1000);
      else if (pathState) {
        errnoNames ??= new Map(Object.entries(constants.errno).map(([key, value]) => [value, key]));
        name = errnoNames.get(code - 1000);
      } else name = getSystemErrorName(1000 - code);
    }
    if (!name && pathState) return new Error('ERR_PATH_STATE');
    name ??= 'EIO';
    errno = errnoByName.get(name);
  } else {
    errno = code.errorName ? errnoByName.get(code.errorName) : -code.os;
    name = systemErrors?.get(errno ?? 0)?.[0] ?? code.errorName;
  }
  const description = systemErrors?.get(errno ?? 0)?.[1] ?? 'unknown error';
  return Object.assign(new Error(`${name}: ${description}, ${syscall} '${path}'`), {
    code: name, ...(pathState && errno === undefined ? {} : { errno }), path, syscall,
  });
}

interface Native {
  folderCheck(a: { root: string; canonical: string; path: string; linked: boolean; boundary: boolean; platform: number }): number;
  attachmentLocation(root: string, path: string, platform: number): number;
  piecePlan(a: { path: string; below: string; platform: number; absolute: boolean; at: number }): { valid: boolean; prefix: Buffer; ends: Float64Array };
  scopeFlags(a: { oldRoot: string; newRoot: string; paths: string[]; kinds: Buffer; platform: number }): Buffer;
}

export function folderCheckNative(canonical: string, path: string, linked: boolean, root?: string) {
  return checkpoints().folderCheck({ canonical, path, linked, root: root ?? '', boundary: root !== undefined, platform: platformCode(process.platform) });
}

export function attachmentLocationNative(root: string, path: string) {
  return checkpoints().attachmentLocation(root, path, platformCode(process.platform));
}

export function piecePlanNative(path: string, below: string, platform: NodeJS.Platform, absolute = false, at = 0) {
  const { valid, prefix, ends } = checkpoints().piecePlan({ path, below, platform: platformCode(platform), absolute, at });
  return { valid, pieces: Array.from(ends, end => prefix.toString('utf8', 0, end)) };
}

export function scopeFlagsNative(oldRoot: string, newRoot: string, paths: string[], kinds: number[]) {
  return checkpoints().scopeFlags({ oldRoot, newRoot, paths, kinds: Buffer.from(kinds), platform: platformCode(process.platform) });
}

interface TargetMedia { image: boolean; named: boolean; svg: boolean; bytes: boolean; requested: boolean; name: string; preview: boolean }
interface Native {
  targetRoute(flags: number, path: string, platform: number): number;
  targetResultAbsolute(path: string, platform: number): boolean;
  targetMedia(a: TargetMedia): { reject: boolean; byName: boolean; candidate: boolean; readBytes: boolean; explicit: boolean };
  moveTarget(a: { real: string; given: string; original: string; canonical: string; others: string[]; platform: number }): number;
}

export function targetRouteNative(flags: number, path: string) {
  const code = checkpoints().targetRoute(flags, path, platformCode(process.platform));
  return { kind: code & 15, validId: !!(code & 16), missingTurn: !!(code & 32), denied: !!(code & 64), delegate: !!(code & 128), context: code >> 8 };
}
export const targetMediaNative = (a: TargetMedia) => checkpoints().targetMedia(a);
export function targetResultAbsoluteNative(path: string): boolean {
  return checkpoints().targetResultAbsolute(path, platformCode(process.platform));
}
export function moveTargetNative(real: string, given: string, original: string, canonical: string, others: string[]) {
  return checkpoints().moveTarget({ real, given, original, canonical, others, platform: platformCode(process.platform) });
}

interface Native {
  folderBatch(a: { roots: readonly string[]; paths: string[]; strict: boolean; platform: number }): Buffer;
  distinctFolders(a: { paths: string[]; below: string; linksOnly: boolean; platform: number }): Buffer;
  safeName(name: string): string;
  savePathValid(path: string, normalized: string, joined: string, name: string, limit: number, platform: number): boolean;
  imageLocation(root: string, path: string, platform: number): number;
  replyBase(relative: string, platform: number): boolean;
}
export function folderBatchNative(roots: readonly string[], paths: string[], strict = false, platform = process.platform) {
  return checkpoints().folderBatch({ roots, paths, strict, platform: platformCode(platform) });
}
export function distinctFoldersNative(paths: string[]) {
  return checkpoints().distinctFolders({ paths, below: '', linksOnly: false, platform: platformCode(process.platform) });
}
export function safeNameNative(name: string) { return checkpoints().safeName(name); }

export function savePathValidNative(path: string, normalized: string, joined: string, name: string, limit: number) {
  return checkpoints().savePathValid(path, normalized, joined, name, limit, platformCode(process.platform));
}
export const imageLocationNative = (root: string, path: string) => checkpoints().imageLocation(root, path, platformCode(process.platform));
export const replyBaseNative = (relative: string) => checkpoints().replyBase(relative, platformCode(process.platform));

interface Native {
  imageRemap(root: string, project: string, path: string, platform: number): boolean;
  restoreLocation(root: string, path: string, backup: string, platform: number): boolean;
  attachmentBase(workspace: boolean, neutral: boolean): number;
  replySource(source: string, requested: string, platform: number): boolean;
}
export const imageRemapNative = (root: string, project: string, path: string) => checkpoints().imageRemap(root, project, path, platformCode(process.platform));
export const restoreLocationNative = (root: string, path: string, backup: string, platform: NodeJS.Platform) => checkpoints().restoreLocation(root, path, backup, platformCode(platform));
export const attachmentBaseNative = (workspace: boolean, neutral: boolean) => checkpoints().attachmentBase(workspace, neutral);
export const replySourceNative = (source: string, requested: string) => checkpoints().replySource(source, requested, platformCode(process.platform));

export interface PruvWatch {
  readonly ready: Promise<void>;
  close(): void;
}

type WatchOptions = {
  recursive?: boolean;
  countOnly?: boolean;
  windowMs?: number;
  /** Restart the window on every event. Notify once after windowMs of silence. */
  trailing?: boolean;
  maxNames?: number;
  names?: string[];
  ignoreSuffixes?: string[];
  hide?: { components?: string[]; dot?: boolean };
};
type WatchBatch = { count: number; hidden: number; overflow: boolean; reason: string | null } & (
  | { kind: 'names'; names: Buffer }
  | { kind: 'changed' | 'rescan' | 'stopped'; names: null }
);

interface Native {
  watchOpen(path: string, options: WatchOptions, onBatch: (this: PruvWatch, batch: WatchBatch) => void): PruvWatch;
}

export function watchOpen(...args: Parameters<Native['watchOpen']>): PruvWatch {
  return checkpoints().watchOpen(...args);
}

interface RlFacts {
  busy: boolean; worktree: boolean; locked: boolean; neutral: boolean; given: boolean; badTarget: boolean;
  target: string; current: string; expects: boolean; expected: string;
  undo: boolean; undoOf: string; hasLast: boolean; lastId: string; lastFrom: string; lastTo: string; fromNeutral: boolean;
  inside: boolean; registered: boolean; unusable: boolean; namesProject: boolean; knownProject: boolean;
}

interface Native {
  rlJudge(facts: RlFacts): number;
  relocatePaths(platform: number, from: string, to: string, paths: string[]): string[];
}

export const rlJudgeNative = (facts: RlFacts) => checkpoints().rlJudge(facts);
export const relocatePathsNative = (from: string, to: string, paths: string[]) => checkpoints().relocatePaths(platformCode(process.platform), from, to, paths);

interface TextFindAsk {
  mode: 1 | 2 | 3; path: string; regex: boolean; sensitive: boolean; literal: string;
  room: number; output: number; longest: number; limit: number; version: string; locale: string;
}
interface TextFindResult {
  code: number; error: number; version: string; mixed: boolean; tooLong: boolean; empty: number; count: number;
  output: number; bom: number; data: Uint16Array; values: Float64Array;
}
interface Native {
  taskOutputClip(text: string, end: string, separate: boolean, limit: number, tail: number): {
    head: number;
    tail: number;
    omitted: number;
  };
  textDecode(flag: Stop, data: Buffer): Promise<TextFindResult>;
  textPattern(flag: Stop, query: Uint16Array, global: boolean, sensitive: boolean): Promise<number>;
  textFind(flag: Stop, ask: TextFindAsk, query: Uint16Array, replacement: Uint16Array, wanted: Uint16Array, picks: Float64Array): Promise<TextFindResult>;
}

/** Pruv [u16] views Uint16Array without copying. The buffer pool's 8-byte alignment satisfies the 2-byte requirement. */
export function utf16(text: string) {
  const bytes = Buffer.from(text, 'utf16le');
  return new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2);
}

export function taskOutputClipNative(text: string, end: string | undefined, limit: number, tail: number) {
  return checkpoints().taskOutputClip(text, end ?? '', end !== undefined, limit, tail);
}

/** View UTF-16 data returned by Pruv as bytes without copying. */
function unitBytes(units: Uint16Array) {
  return Buffer.from(units.buffer, units.byteOffset, units.byteLength);
}

export async function textDecodeNative(data: Buffer) {
  const api = checkpoints();
  const out = await api.textDecode(new api.PruvCancel(), data);
  return out.code ? undefined : { text: unitBytes(out.data).toString('utf16le'), mixed: out.mixed };
}

export function textPatternNative(query: string, global: boolean, sensitive: boolean) {
  const api = checkpoints();
  return api.textPattern(new api.PruvCancel(), utf16(query), global, sensitive);
}

/** Match the backend locale previously used by toLocaleLowerCase() for search, including tr, az and lt rules for i. */
const defaultLocale = new Intl.DateTimeFormat().resolvedOptions().locale;

interface FileFindOptions {
  root: string; base: string; path: string; name: string; recursive: boolean; search: boolean; pattern: string; regex: boolean; sensitive: boolean;
}
interface Native {
  findFiles(flag: Stop, ask: FileFindOptions & {
    platform: number; locale: string; limit: number; visits: number; timeMs: number; fileBytes: number;
  }): Promise<{
    status: 'ok' | 'outside' | 'missing' | 'pattern'; truncated: boolean; skipped: boolean;
    paths: string[]; values: Float64Array; data: Uint16Array;
  }>;
}

// Each call holds one libuv pool thread (four by default) for up to its time budget, and every worker shares the pool.
// Run two at a time so the rest of the backend keeps the others.
const FILE_FINDS = 2;
let fileFinds = 0;
const fileFindWaits: Array<() => void> = [];

export async function findFilesNative(options: FileFindOptions, signal: AbortSignal) {
  const api = checkpoints();
  const timeMs = 8_000;
  while (fileFinds >= FILE_FINDS) await new Promise<void>(wake => fileFindWaits.push(wake));
  fileFinds++;
  try {
    // The time budget starts when the search does, not while it waits.
    const { data, ...out } = await limited(api, signal, Date.now() + timeMs, flag => api.findFiles(flag, {
      ...options, platform: platformCode(process.platform), locale: defaultLocale, limit: options.search ? 200 : 500,
      visits: 50_000, timeMs, fileBytes: 1_048_576,
    }));
    return { ...out, text: unitBytes(data).toString('utf16le') };
  } finally {
    fileFinds--;
    fileFindWaits.shift()?.();
  }
}

type FindOptions = Pick<TextFindAsk,'mode' | 'path' | 'regex' | 'sensitive' | 'limit'> &
  Partial<Pick<TextFindAsk, 'room' | 'output' | 'longest'>>;

/** At the optional deadline (Date.now milliseconds), cancel the Pruv loop to receive code 4. */
export async function textFindNative(options: FindOptions, query: string, replacement = '', target?: ProjectReplaceTarget, deadline?: number) {
  const api = checkpoints();
  const flag = new api.PruvCancel();
  const remaining = deadline === undefined ? undefined : deadline - Date.now();
  if (remaining !== undefined && remaining <= 0) flag.cancel();
  const timer = remaining !== undefined && remaining > 0 ? setTimeout(() => flag.cancel(), Math.min(remaining, 2_147_483_647)) : undefined;
  try {
    return await textFindRun(api, flag, options, query, replacement, target);
  } finally {
    clearTimeout(timer);
  }
}

async function textFindRun(api: Native, flag: Stop, options: FindOptions, query: string, replacement: string, target?: ProjectReplaceTarget) {
  const chosen = target?.matches ?? [];
  // Pass n tuples of [line, start, end, text offset, text length] in a Float64Array for zero-copy Pruv reads.
  const picks = new Float64Array(chosen.length * 5), parts: string[] = [];
  let offset = 0;
  let at = 0;
  for (const m of chosen) {
    picks[at++] = m.line; picks[at++] = m.start; picks[at++] = m.end; picks[at++] = offset; picks[at++] = m.text.length;
    parts.push(m.text);
    offset += m.text.length;
  }
  const ask = { room: 0, output: 0, longest: 0, ...options, literal: options.mode === 3 && !options.regex && !options.sensitive ? query : '',
    version: target?.version ?? '', locale: defaultLocale };
  const { data: units, values, ...out } = await api.textFind(flag, ask, utf16(query), utf16(replacement), utf16(parts.join('')), picks);
  // Decode text once and slice per row. Decoding a Buffer per row is slower than TypeScript for many matches.
  const all = unitBytes(units).toString('utf16le');
  const matches: ProjectReplacePreviewFile['matches'] = [];
  const hits: Omit<ProjectSearchHit, 'path'>[] = [];
  const skipped: { line: number; code: number }[] = [];
  let pos = 0;
  function readUnits(n: number) {
    const start = pos;
    pos += n;
    return all.slice(start, pos);
  }
  if (options.mode === 1 && !out.code) {
    // Only the first match per line carries its text (fresh = line length). Slice matches and preview windows from it.
    let text = '';
    for (let i = 0; i < values.length; i += 7) {
      const [line, start, end, length, lineOffset, width, fresh] = values.subarray(i, i + 7);
      if (fresh) text = readUnits(fresh);
      matches.push({ line, start, end, text: text.slice(start, end), after: readUnits(length),
        lineText: text.slice(lineOffset, lineOffset + width), ...(lineOffset ? { lineOffset } : {}) });
    }
  } else if (options.mode === 2) {
    for (let i = 0; i < values.length; i += 2) skipped.push({ line: values[i], code: values[i + 1] });
  } else if (options.mode === 3 && !out.code) {
    for (let i = 0; i < values.length; i += 4) {
      hits.push({ line: values[i], column: values[i + 1], text: readUnits(values[i + 3]) });
    }
  }
  return { ...out, matches, hits, skipped, text: options.mode === 2 && !out.code ? all : '' };
}

interface LairUploads {
  folder: string;
  names: string[];
  turns: number[];
  initial: number[];
  limit: number;
}

interface Native {
  svgImage(bytes: Buffer, limit: number): { width: number; height: number };
  lairUploads(ask: LairUploads): Promise<Buffer>;
}

export function svgImageNative(bytes: Buffer, limit: number) {
  const box = checkpoints().svgImage(bytes, limit);
  return box.width === 0 ? null : box;
}

export const lairUploadsNative = (ask: LairUploads) => checkpoints().lairUploads(ask);
