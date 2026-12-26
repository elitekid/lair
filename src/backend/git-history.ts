// Read-only Git history backend for logs, commit details, single-file commit diffs and file history.
// Share gitRunBytes with the changes view for discovery, sanitized environment and argument arrays without a shell. Report time or output limits via incomplete instead of empty results.
import type { BaseFileView, ChangesResult, CommitDetail, CommitFile, FileHistory, FileHistoryItem, HistoryAction, HistoryCommit, HistoryList, HistoryRef } from '../shared/contracts.js';
import { gitRunBytes } from './git-changes.js';
import { wire, WireError, type WireText } from '../shared/i18n/wire.js';

/** Page size, file history limit and file count limit per commit. */
const PAGE = 100;
const FOLLOW_MAX = 200;
const FILES_MAX = 2000;
const BODY_MAX = 20_000;
/** Match the changes view's 2 MiB per-file diff limit. */
const TEXT_LIMIT = 2 * 1024 * 1024;
const TIME_MS = 20_000;
const OUTPUT_LIMIT = 4 * 1024 * 1024;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const FS = '\x1f';
const RS = '\x1e';

export function isHistoryAction(action: { kind: string }): action is HistoryAction {
  return action.kind === 'list-history' || action.kind === 'read-commit' || action.kind === 'read-commit-file' || action.kind === 'list-file-history';
}

interface Ran { code: number; out: string; bytes: Buffer; err: string; incomplete?: string; incompleteI18n?: WireText }

/** Run Git once. Report timeout or output limits via incomplete. gitRunBytes throws if Git is missing. */
async function run(folder: string, args: string[], options: { timeoutMs?: number; limit?: number; input?: Buffer } = {}): Promise<Ran> {
  const timeoutMs = options.timeoutMs ?? TIME_MS;
  const limit = options.limit ?? OUTPUT_LIMIT;
  const result = await gitRunBytes(folder, args, { timeoutMs, limit, input: options.input });
  const incomplete = result.timedOut ? `${Math.round(timeoutMs / 1000)}초 안에 다 읽지 못했어.`
    : result.overflow ? `출력이 한도(${Math.round(limit / 1024 / 1024)} MB)를 넘어 다 읽지 못했어.` : undefined;
  const incompleteI18n = result.timedOut ? wire('wireWork.git.history.timeout', { seconds: Math.round(timeoutMs / 1000) })
    : result.overflow ? wire('wireWork.git.history.outputLimit', { mb: Math.round(limit / 1024 / 1024) }) : undefined;
  return { code: result.code, out: result.stdout.toString('utf8'), bytes: result.stdout, err: result.err, ...(incomplete ? { incomplete } : {}), ...(incompleteI18n ? { incompleteI18n } : {}) };
}

const firstLine = (text: string) => (text.split('\n').find(line => line.trim()) ?? '').trim().slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');

/** Require a relative path with '/' separators. Reject empty, . or .. components, absolute paths, drives, backslashes and NUL. */
function checkedPath(value: string): string {
  if (!value || value.length > 4096 || value.includes('\0') || value.includes('\\') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) throw new WireError(wire('wireWork.git.history.relativePathInvalid'), '폴더 안 상대 경로가 아니야.');
  if (value.split('/').some(part => part === '' || part === '.' || part === '..')) throw new WireError(wire('wireWork.git.history.relativePathInvalid'), '폴더 안 상대 경로가 아니야.');
  return value;
}

function checkedOid(value: unknown, label = '커밋', i18n: WireText = wire('wireWork.git.history.commitIdInvalid')): string {
  if (typeof value !== 'string' || !OID.test(value)) throw new WireError(i18n, `${label} 번호를 확인할 수 없어.`);
  return value;
}

type RepoState = { git: 'ok'; prefix: string } | { git: 'none' | 'missing'; note: string; noteI18n: WireText };

/** Determine whether the directory is in a Git worktree and get its prefix from the repository root. */
async function repoState(folder: string): Promise<RepoState> {
  let result: Ran;
  try { result = await run(folder, ['rev-parse', '--is-inside-work-tree', '--show-prefix'], { timeoutMs: 10_000, limit: 64 * 1024 }); }
  catch { return { git: 'missing', note: 'Git 을 찾을 수 없어. Git 을 설치한 뒤 다시 해 줘.', noteI18n: wire('wireWork.git.missing') }; }
  const lines = result.out.split('\n');
  if (result.code === 0 && lines[0] === 'true') return { git: 'ok', prefix: lines[1] ?? '' };
  if (/dubious ownership/i.test(result.err)) return { git: 'none', note: '다른 사용자 소유 저장소라 Git 이 거절했어(safe.directory 설정이 필요해).', noteI18n: wire('wireWork.git.dubiousOwner') };
  return { git: 'none', note: 'Git 저장소가 아닌 폴더야.', noteI18n: wire('wireWork.git.notRepo') };
}

/** HEAD commit ID or undefined if there are no commits. */
async function headOid(folder: string): Promise<string | undefined> {
  const result = await run(folder, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { timeoutMs: 10_000, limit: 4096 });
  const oid = result.out.trim();
  return result.code === 0 && OID.test(oid) ? oid : undefined;
}

/** Convert %D (--decorate=full) to labels, omitting stash and remote HEAD entries unrelated to local HEAD. */
function parseRefs(decoration: string): HistoryRef[] {
  const refs: HistoryRef[] = [];
  for (const raw of decoration.split(', ')) {
    const token = raw.trim();
    if (!token) continue;
    const arrow = /^HEAD -> (refs\/heads\/.+)$/.exec(token);
    if (arrow) { refs.push({ name: arrow[1].slice('refs/heads/'.length), kind: 'branch', head: true }); continue; }
    if (token === 'HEAD') { refs.push({ name: 'HEAD', kind: 'head', head: true }); continue; }
    if (token.startsWith('tag: refs/tags/')) refs.push({ name: token.slice('tag: refs/tags/'.length), kind: 'tag' });
    else if (token.startsWith('refs/heads/')) refs.push({ name: token.slice('refs/heads/'.length), kind: 'branch' });
    else if (token.startsWith('refs/remotes/') && !token.endsWith('/HEAD')) refs.push({ name: token.slice('refs/remotes/'.length), kind: 'remote' });
  }
  return refs;
}

/** Split only RS-terminated records. Drop the unfinished tail to avoid partial records in truncated output. */
function records(out: string): string[] {
  const pieces = out.split(RS);
  pieces.pop();
  return pieces.map(piece => piece.replace(/^\n+/, ''));
}

/** One output line or undefined on failure, empty output or exceeded limits. */
async function gitLine(folder: string, args: string[]): Promise<string | undefined> {
  const result = await run(folder, args, { timeoutMs: 10_000, limit: 64 * 1024 });
  const text = result.out.trim();
  return result.code === 0 && !result.incomplete && text ? text : undefined;
}

/** Commit ID for a ref or undefined if absent. */
async function refOid(folder: string, ref: string): Promise<string | undefined> {
  const oid = await gitLine(folder, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return oid && OID.test(oid) ? oid : undefined;
}

/** Limit unpushed and incoming sets. Count separately above this limit. */
const SET_MAX = 2000;
/** Starting ref limit matching request validation. */
const TIPS_MAX = 2000;

type Upstream = { ref: string; full?: string; remote: string; exists: boolean; oid?: string };

/** All remote-tracking refs and the current branch row from one for-each-ref. byRef indexes by ref name. */
export interface BranchRefs {
  remoteRefs: Array<{ ref: string; oid: string; type: string; symref: string }>;
  byRef: Map<string, { oid: string; type: string; symref: string }>;
  /** Lowercase byRef keys for rev-parse parity on case-insensitive filesystems. */
  lower: Set<string>;
  upstream: string; upstreamTrack: string; push: string; pushTrack: string;
}

/** Read remote-tracking refs and the optional branch's upstream and push refs together. Return undefined on failure for the caller's legacy fallback. */
export async function readBranchRefs(folder: string, branch?: string): Promise<BranchRefs | undefined> {
  const format = '%(refname)%00%(objectname)%00%(objecttype)%00%(symref)%00%(upstream)%00%(upstream:track,nobracket)%00%(push)%00%(push:track,nobracket)';
  const result = await run(folder, ['for-each-ref', `--format=${format}`, 'refs/remotes', ...(branch ? [`refs/heads/${branch}`] : [])], { timeoutMs: 30_000, limit: 8 * 1024 * 1024 });
  if (result.code !== 0 || result.incomplete) return undefined;
  const refs: BranchRefs = { remoteRefs: [], byRef: new Map(), lower: new Set(), upstream: '', upstreamTrack: '', push: '', pushTrack: '' };
  for (const line of result.out.split('\n')) {
    const [ref = '', oid = '', type = '', symref = '', upstream = '', upstreamTrack = '', push = '', pushTrack = ''] = line.split('\0');
    if (branch && ref === `refs/heads/${branch}`) Object.assign(refs, { upstream, upstreamTrack, push, pushTrack });
    else if (ref.startsWith('refs/remotes/') && OID.test(oid)) {
      refs.remoteRefs.push({ ref, oid, type, symref });
      refs.byRef.set(ref, { oid, type, symref });
      refs.lower.add(ref.toLowerCase());
    }
  }
  // Resolve symbolic refs (origin/HEAD) to their final targets like rev-parse.
  const resolveSymref = (name: string): string => {
    for (let step = 0; step < 4; step++) {
      const next = refs.byRef.get(name)?.symref;
      if (!next) break;
      name = next;
    }
    return name;
  };
  refs.upstream = resolveSymref(refs.upstream);
  refs.push = resolveSymref(refs.push);
  return refs;
}

/** Look up cached remote-tracking commit IDs without spawning Git (undefined if missing). Use refOid for other refs or non-commit objects such as tags. */
async function commitOidOf(folder: string, ref: string, refs: BranchRefs | undefined): Promise<string | undefined> {
  if (!refs || !ref.startsWith('refs/remotes/')) return refOid(folder, ref);
  const found = refs.byRef.get(ref);
  // rev-parse accepts case differences on case-insensitive filesystems.
  if (!found) return refs.lower.has(ref.toLowerCase()) ? refOid(folder, ref) : undefined;
  return found.type === 'commit' ? found.oid : refOid(folder, ref);
}

/** Share computed values within a request. The cache may be empty and defaults to a fresh one per call. */
export interface SyncKnown {
  refs?: Promise<BranchRefs | undefined>;
  config?: Promise<Map<string, string>>;
  remotes?: string[] | Promise<string[]>;
  upstream?: Promise<Upstream | undefined>;
  push?: Promise<PushDestination>;
  branch?: Promise<string | undefined>;
}

/** Lowercase the section before the first dot and variable after the last dot. Preserve subsection case. */
function configKey(key: string): string {
  const first = key.indexOf('.');
  const last = key.lastIndexOf('.');
  if (first < 0) return key.toLowerCase();
  if (first === last) return key.toLowerCase();
  return `${key.slice(0, first).toLowerCase()}${key.slice(first, last)}.${key.slice(last + 1).toLowerCase()}`;
}

/** Read only tracking and push keys together because many aliases can overflow --list and hide tracking settings. Map normalized keys to last values like git config --get. Return an empty Map for no matches (exit 1) or failure. */
export async function gitConfig(folder: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const result = await run(folder, ['config', '--null', '--get-regexp', '^(branch\\..*\\.(remote|merge|pushremote)|remote\\.pushdefault|push\\.default)$'], { timeoutMs: 10_000 });
  if ((result.code !== 0 && result.code !== 1) || result.incomplete) return map;
  for (const entry of result.out.split('\0')) {
    if (!entry) continue;
    const newline = entry.indexOf('\n');
    // Valueless keys appear as the key alone.
    if (newline < 0) map.set(configKey(entry), '');
    else map.set(configKey(entry.slice(0, newline)), entry.slice(newline + 1));
  }
  return map;
}

/** Trim one setting like gitLine. Return undefined if missing or empty. */
function cfg(map: Map<string, string>, ...parts: string[]): string | undefined {
  return map.get(configKey(parts.join('.')))?.trim() || undefined;
}

/** Remote names or an empty list on failure. */
async function listRemotes(folder: string): Promise<string[]> {
  const listed = await run(folder, ['remote'], { timeoutMs: 10_000, limit: 64 * 1024 });
  return listed.out.split('\n').map(name => name.trim()).filter(Boolean);
}

/** Current branch name or undefined for detached HEAD. */
function currentBranch(folder: string, known: SyncKnown): Promise<string | undefined> {
  return known.branch ??= gitLine(folder, ['symbolic-ref', '-q', '--short', 'HEAD']);
}

/** Upstream in origin/main form. Return undefined if unconfigured and set exists to false if the remote-tracking ref is absent. */
export function upstreamOf(folder: string, branch: string, known: SyncKnown = {}): Promise<Upstream | undefined> {
  return known.upstream ??= (async () => {
    const configRead = known.config ??= gitConfig(folder);
    const refs = await known.refs;
    // Skip rev-parse for cached refs. Treat gone tracking refs as unresolved, matching rev-parse.
    const [config, full] = await Promise.all([
      configRead,
      refs ? Promise.resolve(refs.upstream && refs.upstreamTrack !== 'gone' ? refs.upstream : undefined) : gitLine(folder, ['rev-parse', '--symbolic-full-name', '@{upstream}']),
    ]);
    const remote = cfg(config, 'branch', branch, 'remote');
    const merge = cfg(config, 'branch', branch, 'merge');
    if (!remote || !merge) return undefined;
    const short = full?.startsWith('refs/remotes/') ? full.slice('refs/remotes/'.length) : `${remote}/${merge.replace(/^refs\/heads\//, '')}`;
    const oid = full ? await commitOidOf(folder, full, refs) : undefined;
    return { ref: short, ...(full ? { full } : {}), remote, exists: oid !== undefined, ...(oid ? { oid } : {}) };
  })();
}

export interface PushDestination {
  remote: string; branch: string; source: 'branch.pushRemote' | 'remote.pushDefault' | 'upstream' | 'single-remote' | 'origin' | 'none';
  exists: boolean; oid?: string;
}

/**
 * Prefer a resolved @{push}. Otherwise choose the remote via branch.<b>.pushRemote, remote.pushDefault, branch.<b>.remote, the sole remote, then origin.
 * Use the upstream branch name for push.default=upstream and the same branch name otherwise. If unresolved, use source 'none' and an empty remote.
 */
export function resolvePushTarget(folder: string, branch: string, known: SyncKnown = {}): Promise<PushDestination> {
  return known.push ??= (async () => {
    const configRead = known.config ??= gitConfig(folder);
    const remotesRead = known.remotes ??= listRemotes(folder);
    const refs = await known.refs;
    const [config, remotes, full] = await Promise.all([
      configRead,
      remotesRead,
      refs ? Promise.resolve(refs.push && refs.pushTrack !== 'gone' ? refs.push : undefined) : gitLine(folder, ['rev-parse', '--symbolic-full-name', '@{push}']),
    ]);
    return pushTargetFrom(folder, branch, config, remotes, full, refs);
  })();
}

async function pushTargetFrom(folder: string, branch: string, config: Map<string, string>, remotes: string[], full: string | undefined, refs?: BranchRefs): Promise<PushDestination> {
  const pushRemote = cfg(config, 'branch', branch, 'pushRemote');
  const pushDefault = cfg(config, 'remote', 'pushDefault');
  const upstreamRemote = cfg(config, 'branch', branch, 'remote');
  const merge = cfg(config, 'branch', branch, 'merge');
  const mode = cfg(config, 'push', 'default');
  let remote = '';
  let source: PushDestination['source'] = 'none';
  if (pushRemote) { remote = pushRemote; source = 'branch.pushRemote'; }
  else if (pushDefault) { remote = pushDefault; source = 'remote.pushDefault'; }
  else if (upstreamRemote && upstreamRemote !== '.') { remote = upstreamRemote; source = 'upstream'; }
  else if (remotes.length === 1) { remote = remotes[0]; source = 'single-remote'; }
  else if (remotes.includes('origin')) { remote = 'origin'; source = 'origin'; }
  let target = mode === 'upstream' && merge ? merge.replace(/^refs\/heads\//, '') : branch;
  if (full?.startsWith('refs/remotes/')) {
    const name = full.slice('refs/remotes/'.length);
    const owner = remotes.filter(item => name.startsWith(`${item}/`)).sort((a, b) => b.length - a.length)[0];
    if (owner) {
      if (source === 'none') source = 'upstream';
      remote = owner;
      target = name.slice(owner.length + 1);
    }
  }
  if (!remote) return { remote: '', branch: target, source: 'none', exists: false };
  const oid = await commitOidOf(folder, `refs/remotes/${remote}/${target}`, refs);
  return { remote, branch: target, source, exists: oid !== undefined, ...(oid ? { oid } : {}) };
}

/** Read hashes up to the limit with one rev-list. Above it, fetch only the count separately via --count. Return undefined on failure. */
async function revSet(folder: string, args: string[]): Promise<{ oids: string[]; count: number; cut: boolean } | undefined> {
  const result = await run(folder, ['rev-list', '-n', String(SET_MAX + 1), ...args, '--'], { timeoutMs: 10_000, limit: 256 * 1024 });
  if (result.code !== 0 || result.incomplete) return undefined;
  const oids = result.out.split('\n').filter(line => OID.test(line));
  if (oids.length <= SET_MAX) return { oids, count: oids.length, cut: false };
  const total = await run(folder, ['rev-list', '--count', ...args, '--'], { timeoutMs: 10_000, limit: 4096 });
  const count = Number(total.out.trim());
  return { oids: oids.slice(0, SET_MAX), count: total.code === 0 && Number.isInteger(count) ? count : oids.length, cut: true };
}

/**
 * Count unpushed commits for the header badge with the same semantics as syncSets, without listing hashes.
 * pushFull is the full push ref already obtained via for-each-ref %(push). Skip another @{push} lookup. Return undefined on unknown remote or read failure.
 */
export async function badgeUnpushed(folder: string, branch: string, pushFull: string | undefined): Promise<number | undefined> {
  const [config, remotes] = await Promise.all([gitConfig(folder), listRemotes(folder)]);
  const push = await pushTargetFrom(folder, branch, config, remotes, pushFull);
  if (!push.remote) return undefined;
  const base = push.exists ? `refs/remotes/${push.remote}/${push.branch}` : `--remotes=${push.remote}`;
  const result = await run(folder, ['rev-list', '--count', 'HEAD', '--not', base, '--'], { timeoutMs: 10_000, limit: 4096 });
  const count = Number(result.out.trim());
  return result.code === 0 && !result.incomplete && Number.isInteger(count) ? count : undefined;
}

export interface SyncSets {
  upstream?: { ref: string; remote: string; exists: boolean; oid?: string };
  push: PushDestination;
  ahead?: number; behind?: number; unpushed?: number;
  marks: { unpushed: string[]; incoming: string[]; truncated?: boolean };
}

/**
 * Incoming commits are reachable from upstream but absent from HEAD. Unpushed commits are reachable from HEAD but absent from the push target
 * (or from all tracking refs for that remote if the target is missing). Return sets and counts. Never call for detached HEAD.
 */
export async function syncSets(folder: string, branch: string, known: SyncKnown = {}): Promise<SyncSets> {
  known.refs ??= readBranchRefs(folder, branch).catch(() => undefined);
  const [upstream, push] = await Promise.all([upstreamOf(folder, branch, known), resolvePushTarget(folder, branch, known)]);
  const refs = await known.refs;
  const marks: SyncSets['marks'] = { unpushed: [], incoming: [] };
  const sets: SyncSets = { push, marks };
  if (upstream) sets.upstream = upstreamView(upstream);
  let cut = false;
  if (upstream?.full && upstream.exists) {
    if (refs) {
      // Extract ahead and behind counts from cached tracking info to skip rev-list --count.
      Object.assign(sets, trackCounts(refs.upstreamTrack));
      // Skip rev-list when cached behind is zero since the incoming set is empty.
      const incoming = sets.behind === 0 ? undefined : await revSet(folder, [upstream.full, '--not', 'HEAD']);
      if (incoming) { marks.incoming = incoming.oids; cut = cut || incoming.cut; }
    } else {
      const [counts, incoming] = await Promise.all([
        run(folder, ['rev-list', '--left-right', '--count', `HEAD...${upstream.full}`, '--'], { timeoutMs: 10_000, limit: 4096 }),
        revSet(folder, [upstream.full, '--not', 'HEAD']),
      ]);
      const match = /^(\d+)\s+(\d+)$/.exec(counts.out.trim());
      if (counts.code === 0 && match) { sets.ahead = Number(match[1]); sets.behind = Number(match[2]); }
      if (incoming) { marks.incoming = incoming.oids; cut = cut || incoming.cut; }
    }
  }
  if (push.remote) {
    // Skip rev-list when valid cached push tracking reports zero ahead since the unpushed set is empty.
    const settled = !!refs && push.exists && refs.push === `refs/remotes/${push.remote}/${push.branch}` && refs.pushTrack !== 'gone' && trackCounts(refs.pushTrack).ahead === 0;
    if (settled) sets.unpushed = 0;
    const unpushed = settled ? undefined : await revSet(folder, push.exists ? ['HEAD', '--not', `refs/remotes/${push.remote}/${push.branch}`] : ['HEAD', '--not', `--remotes=${push.remote}`]);
    if (unpushed) { marks.unpushed = unpushed.oids; sets.unpushed = unpushed.count; cut = cut || unpushed.cut; }
  }
  if (cut) marks.truncated = true;
  return sets;
}

/** Parse ahead and behind from tracking text ("ahead 2, behind 1"). Missing counts default to zero. */
function trackCounts(track: string): { ahead: number; behind: number } {
  return { ahead: Number(/ahead (\d+)/.exec(track)?.[1] ?? 0), behind: Number(/behind (\d+)/.exec(track)?.[1] ?? 0) };
}

function upstreamView(upstream: Upstream): NonNullable<SyncSets['upstream']> {
  return { ref: upstream.ref, remote: upstream.remote, exists: upstream.exists, ...(upstream.oid ? { oid: upstream.oid } : {}) };
}

/**
 * Return syncSets counts without hash lists for remote status. Fall back to syncSets when refs are uncached.
 * truncated matches syncSets marks.truncated (incoming count equals behind).
 */
export async function syncSummary(folder: string, branch: string, known: SyncKnown): Promise<{ upstream?: SyncSets['upstream']; push: PushDestination; ahead?: number; behind?: number; unpushed?: number; truncated?: boolean }> {
  const refs = await known.refs;
  if (!refs) {
    const sets = await syncSets(folder, branch, known);
    return { ...(sets.upstream ? { upstream: sets.upstream } : {}), push: sets.push, ...(sets.ahead !== undefined ? { ahead: sets.ahead } : {}), ...(sets.behind !== undefined ? { behind: sets.behind } : {}),
      ...(sets.unpushed !== undefined ? { unpushed: sets.unpushed } : {}), ...(sets.marks.truncated ? { truncated: true } : {}) };
  }
  const [upstream, push] = await Promise.all([upstreamOf(folder, branch, known), resolvePushTarget(folder, branch, known)]);
  const summary: Awaited<ReturnType<typeof syncSummary>> = { push };
  if (upstream) summary.upstream = upstreamView(upstream);
  if (upstream?.full && upstream.exists) Object.assign(summary, trackCounts(refs.upstreamTrack));
  if (push.remote) {
    if (push.exists && refs.push === `refs/remotes/${push.remote}/${push.branch}` && refs.pushTrack !== 'gone') summary.unpushed = trackCounts(refs.pushTrack).ahead;
    else {
      const base = push.exists ? `refs/remotes/${push.remote}/${push.branch}` : `--remotes=${push.remote}`;
      const result = await run(folder, ['rev-list', '--count', 'HEAD', '--not', base, '--'], { timeoutMs: 10_000, limit: 4096 });
      const count = Number(result.out.trim());
      if (result.code === 0 && !result.incomplete && Number.isInteger(count)) summary.unpushed = count;
    }
  }
  if ((summary.unpushed ?? 0) > SET_MAX || (summary.behind ?? 0) > SET_MAX) summary.truncated = true;
  return summary;
}

/** Resolve starting refs for the selected scope to unique hashes with HEAD first. */
async function resolveTips(folder: string, scope: 'head' | 'related' | 'all', head: string, baseName: string | undefined, known: SyncKnown): Promise<Array<{ name: string; oid: string }>> {
  const tips = [{ name: 'HEAD', oid: head }];
  const seen = new Set([head]);
  const add = (name: string, oid: string | undefined) => {
    if (!oid || !OID.test(oid) || seen.has(oid) || tips.length >= TIPS_MAX) return;
    seen.add(oid);
    tips.push({ name, oid });
  };
  if (scope === 'related') {
    const branch = await currentBranch(folder, known);
    if (branch) {
      const [upstream, push] = await Promise.all([upstreamOf(folder, branch, known), resolvePushTarget(folder, branch, known)]);
      // Match git.list's upstream format (branch.upstream in status) so the mobile app can look it up by name.
      add(upstream?.full ? upstream.full.replace(/^refs\/(?:remotes|heads)\//, '') : (upstream?.ref ?? ''), upstream?.oid);
      add(`${push.remote}/${push.branch}`, push.oid);
    }
    if (baseName) {
      // show-ref --verify matches exact ref names without revision syntax.
      const shown = await gitLine(folder, ['show-ref', '--verify', '--hash', `refs/heads/${baseName}`]);
      add(baseName, shown);
    }
  } else if (scope === 'all') {
    const result = await run(folder, ['for-each-ref', '--format=%(objectname) %(objecttype) %(*objectname) %(*objecttype) %(refname)', 'refs/heads', 'refs/remotes', 'refs/tags']);
    for (const line of result.out.split('\n')) {
      const [oid, type, peeled, peeledType, ref] = line.split(' ');
      if (!ref || (ref.startsWith('refs/remotes/') && ref.endsWith('/HEAD'))) continue;
      const commit = type === 'commit' ? oid : type === 'tag' && peeledType === 'commit' ? peeled : undefined;
      add(ref.replace(/^refs\/(?:heads|remotes|tags)\//, ''), commit);
    }
  }
  return tips;
}

/** Page history from the starting OID in groups of 100. With scope and tips, read multiple starting refs in topological order. */
async function list(folder: string, input: { oid?: string; skip: number; scope?: 'head' | 'related' | 'all'; tips?: string[]; base?: string; probe?: boolean }): Promise<HistoryList> {
  const { skip } = input;
  if (!Number.isInteger(skip) || skip < 0 || skip > 10_000_000) throw new WireError(wire('wireWork.git.history.positionInvalid'), '목록 위치를 확인할 수 없어.');
  const repo = await repoState(folder);
  if (repo.git !== 'ok') return { git: repo.git, note: repo.note, noteI18n: repo.noteI18n, newer: 0, commits: [], more: false };
  const head = await headOid(folder);
  if (!head) return { git: 'empty', note: '아직 커밋이 없어.', noteI18n: wire('wireWork.git.history.empty'), newer: 0, commits: [], more: false };
  const multi = input.scope !== undefined || input.tips !== undefined;
  // Compute settings, remotes, upstream, push target and current branch once per request and share them.
  const known: SyncKnown = {};
  // Start prefetching tracking counts without waiting only on the first page. Checks and later pages need no counts.
  if (multi && skip === 0 && !input.probe) {
    const branch = await currentBranch(folder, known);
    if (branch) known.refs ??= readBranchRefs(folder, branch).catch(() => undefined);
  }
  const resolved = multi && input.tips === undefined ? await resolveTips(folder, input.scope ?? 'head', head, input.base, known) : undefined;
  const tips = multi ? (input.tips ?? resolved?.map(tip => tip.oid) ?? []).map(oid => checkedOid(oid, '시작 커밋', wire('wireWork.git.history.startIdInvalid'))) : undefined;
  if (tips && (!tips.length || tips.length > TIPS_MAX)) throw new WireError(wire('wireWork.git.history.startInvalid'), '시작 커밋을 확인할 수 없어.');
  const start = tips ? tips[0] : input.oid === undefined ? head : checkedOid(input.oid, '시작 커밋', wire('wireWork.git.history.startIdInvalid'));
  const base: HistoryList = { git: 'ok', start, head, newer: 0, commits: [], more: false, ...(resolved ? { tips: resolved } : {}) };
  const exists = await run(folder, ['cat-file', '-t', start], { timeoutMs: 10_000, limit: 4096 });
  if (exists.code !== 0 || exists.out.trim() !== 'commit') return { ...base, note: '시작 커밋을 찾지 못했어. 다시 열어 줘.', noteI18n: wire('wireWork.git.history.startMissingReopen'), incomplete: '시작 커밋을 찾지 못했어.', incompleteI18n: wire('wireWork.git.history.startMissing') };
  if (head !== start) {
    const count = await run(folder, ['rev-list', '--count', `${start}..${head}`], { timeoutMs: 10_000, limit: 4096 });
    if (count.code === 0 && /^\d+$/.test(count.out.trim())) base.newer = Number(count.out.trim());
  }
  // Resolve supplied tips again in the same scope to detect set changes. Skip comparison without a scope.
  let refsMoved: boolean | undefined;
  if (input.tips && input.scope) {
    const again = await resolveTips(folder, input.scope, head, input.base, known);
    const key = (oids: string[]) => [...new Set(oids)].sort().join(',');
    refsMoved = key(again.map(tip => tip.oid)) !== key(input.tips);
  }
  // For checks, return only newer and refsMoved without reading the list or marks.
  if (input.probe) return { ...base, ...(refsMoved !== undefined ? { refsMoved } : {}) };
  const format = ['%H', '%P', '%an', '%at', '%s', '%D'].join(FS) + RS;
  // Pass multiple starting hashes via --stdin to avoid command-line length limits.
  const paging = ['--decorate=full', ...(tips ? ['--topo-order'] : []), '--skip', String(skip), '-n', String(PAGE + 1)];
  const result = tips
    ? await run(folder, ['log', `--format=${format}`, ...paging, '--stdin', '--'], { input: Buffer.from(`${tips.join('\n')}\n`, 'utf8') })
    : await run(folder, ['log', `--format=${format}`, ...paging, start, '--']);
  if (result.code !== 0 && !result.incomplete) {
    const detail = firstLine(result.err);
    return { ...base, incomplete: `기록을 읽지 못했어. Git: ${detail || `종료 코드 ${result.code}`}`,
      incompleteI18n: detail ? wire('wireWork.git.history.readFailed', { detail }) : wire('wireWork.git.history.readFailedCode', { code: result.code }) };
  }
  // Compute unpushed and incoming sets only on the first page and never for detached HEAD.
  let sync: SyncSets | undefined;
  if (multi && skip === 0) {
    const branch = await currentBranch(folder, known);
    if (branch) sync = await syncSets(folder, branch, known).catch(() => undefined);
  }
  const commits: HistoryCommit[] = [];
  for (const record of records(result.out)) {
    const [oid, parents, author, at, subject, decoration] = record.split(FS);
    if (!OID.test(oid ?? '')) continue;
    commits.push({ oid, short: oid.slice(0, 7), parents: (parents ?? '').split(' ').filter(Boolean), author: author ?? '', at: Number(at) || 0, subject: subject ?? '', refs: parseRefs(decoration ?? '') });
  }
  const more = commits.length > PAGE || Boolean(result.incomplete);
  return {
    ...base, commits: commits.slice(0, PAGE), more, ...(result.incomplete ? { incomplete: result.incomplete, ...(result.incompleteI18n ? { incompleteI18n: result.incompleteI18n } : {}) } : {}),
    ...(refsMoved !== undefined ? { refsMoved } : {}),
    ...(sync ? { marks: sync.marks, ...(sync.ahead !== undefined ? { ahead: sync.ahead } : {}), ...(sync.behind !== undefined ? { behind: sync.behind } : {}), ...(sync.unpushed !== undefined ? { unpushed: sync.unpushed } : {}) } : {}),
  };
}

/** Convert git diff-tree -z name-status output to a file list. Drop the last line if truncated. */
function parseNameStatus(out: string, cut: boolean): CommitFile[] {
  const files: CommitFile[] = [];
  // Read one extra record to detect overflow and decide whether to drop a truncated final entry.
  for (let i = 0; i < out.length && files.length <= FILES_MAX;) {
    const code = out[i];
    const statusEnd = out.indexOf('\0', i);
    if (statusEnd < 0) break;
    i = statusEnd + 1;
    let oldPath = '';
    if (code === 'R' || code === 'C') {
      const end = out.indexOf('\0', i);
      if (end < 0) break;
      if (code === 'R') oldPath = out.slice(i, end);
      i = end + 1;
    }
    if (i >= out.length) break;
    const end = out.indexOf('\0', i);
    const path = out.slice(i, end < 0 ? out.length : end);
    if (code === 'R') files.push({ path, oldPath, kind: 'renamed' });
    else files.push({ path, kind: code === 'A' || code === 'C' ? 'added' : code === 'D' ? 'deleted' : 'modified' });
    if (end < 0) break;
    i = end + 1;
  }
  if (cut) files.pop();
  return files;
}

/** A specified comparison parent must be a parent of this commit. Default to the first parent or undefined (empty tree) for the initial commit. */
function pickParent(parents: string[], wanted: unknown): string | undefined {
  if (wanted === undefined) return parents[0];
  const parent = checkedOid(wanted, '견줄 부모', wire('wireWork.git.history.parentIdInvalid'));
  if (!parents.includes(parent)) throw new WireError(wire('wireWork.git.history.notParent'), '그 커밋의 부모가 아니야.');
  return parent;
}

async function parentsOf(folder: string, oid: string): Promise<string[]> {
  const result = await run(folder, ['rev-list', '--parents', '-n', '1', oid, '--'], { timeoutMs: 10_000, limit: 64 * 1024 });
  if (result.code !== 0) { const detail = firstLine(result.err); throw new WireError(detail ? wire('wireWork.git.history.commitMissingGit', { detail }) : wire('wireWork.git.history.commitMissingCode', { code: result.code }), `그 커밋을 찾지 못했어. Git: ${detail || `종료 코드 ${result.code}`}`); }
  const [self, ...parents] = result.out.trim().split(' ');
  if (self !== oid) throw new WireError(wire('wireWork.git.history.commitMissing'), '그 커밋을 찾지 못했어.');
  return parents;
}

/** Commit title, body, author, committer, time, parents and files changed relative to the selected parent. */
async function detail(folder: string, oidIn: string, parentIn: string | undefined): Promise<CommitDetail> {
  const oid = checkedOid(oidIn);
  const repo = await repoState(folder);
  if (repo.git !== 'ok') throw new WireError(repo.noteI18n, repo.note);
  const parents = await parentsOf(folder, oid);
  const parent = pickParent(parents, parentIn);
  const format = ['%an', '%at', '%cn', '%ct', '%s', '%b'].join(FS);
  const meta = await run(folder, ['log', '-1', `--format=${format}`, oid, '--'], { limit: 1024 * 1024 });
  if (meta.code !== 0 && !meta.incomplete) { const detail = firstLine(meta.err); throw new WireError(detail ? wire('wireWork.git.history.commitReadFailed', { detail }) : wire('wireWork.git.history.commitReadFailedCode', { code: meta.code }), `커밋을 읽지 못했어. Git: ${detail || `종료 코드 ${meta.code}`}`); }
  const [author, authorAt, committer, committerAt, subject, ...bodyParts] = meta.out.split(FS);
  const bodyFull = bodyParts.join(FS).trim();
  const diffArgs = parent ? ['diff-tree', '-r', '-M', '--name-status', '-z', parent, oid, '--'] : ['diff-tree', '--root', '--no-commit-id', '-r', '-M', '--name-status', '-z', oid, '--'];
  const changed = await run(folder, diffArgs);
  if (changed.code !== 0 && !changed.incomplete) { const detail = firstLine(changed.err); throw new WireError(detail ? wire('wireWork.git.history.changedFilesFailed', { detail }) : wire('wireWork.git.history.changedFilesFailedCode', { code: changed.code }), `바뀐 파일 목록을 읽지 못했어. Git: ${detail || `종료 코드 ${changed.code}`}`); }
  const all = parseNameStatus(changed.out, Boolean(changed.incomplete));
  const files = all.slice(0, FILES_MAX);
  const [incomplete, incompleteI18n] = changed.incomplete !== undefined ? [changed.incomplete, changed.incompleteI18n]
    : meta.incomplete !== undefined ? [meta.incomplete, meta.incompleteI18n]
      : all.length > FILES_MAX ? [`파일이 ${FILES_MAX}개를 넘어 앞의 ${FILES_MAX}개만 보여.`, wire('wireWork.git.history.filesLimit', { count: FILES_MAX })] : [undefined, undefined];
  return {
    oid, short: oid.slice(0, 7), parents, subject: subject ?? '', body: bodyFull.slice(0, BODY_MAX).replace(/[\uD800-\uDBFF]$/, ''), ...(bodyFull.length > BODY_MAX || meta.incomplete ? { bodyTruncated: true } : {}),
    author: author ?? '', authorAt: Number(authorAt) || 0, committer: committer ?? '', committerAt: Number(committerAt) || 0,
    ...(parent ? { parent } : {}), files, ...(incomplete ? { incomplete, ...(incompleteI18n ? { incompleteI18n } : {}) } : {}),
  };
}

/** Content for one side (oid:path). Return missing if absent or reason for non-files, oversized files or binary data. */
interface Side { missing?: boolean; text?: string; reason?: string; reasonI18n?: WireText }
async function blobSide(folder: string, oid: string, path: string): Promise<Side> {
  const spec = `${oid}:${path}`;
  const info = await run(folder, ['cat-file', '--batch-check'], { timeoutMs: 10_000, limit: 64 * 1024, input: Buffer.from(`${spec}\n`, 'utf8') });
  const line = info.out.trim();
  if (info.incomplete) return { reason: info.incomplete, ...(info.incompleteI18n ? { reasonI18n: info.incompleteI18n } : {}) };
  if (!line || /\bmissing$/.test(line)) return { missing: true };
  const match = /^[0-9a-f]+ (\w+) (\d+)$/.exec(line);
  if (!match) return { reason: '파일 정보를 읽지 못했습니다.' };
  if (match[1] !== 'blob') return { reason: match[1] === 'commit' ? '하위 모듈이라 비교를 표시할 수 없습니다.' : '파일이 아니라 비교를 표시할 수 없습니다.' };
  if (Number(match[2]) > TEXT_LIMIT) return { reason: `파일이 ${Math.round(TEXT_LIMIT / 1024 / 1024)} MiB를 넘어 비교를 표시할 수 없습니다.` };
  const blob = await run(folder, ['cat-file', 'blob', spec], { limit: TEXT_LIMIT + 1 });
  if (blob.incomplete || blob.code !== 0) return { reason: blob.incomplete ?? `파일을 읽지 못했습니다. Git: ${firstLine(blob.err)}`, ...(blob.incomplete && blob.incompleteI18n ? { reasonI18n: blob.incompleteI18n } : {}) };
  if (blob.bytes.subarray(0, 8000).includes(0)) return { reason: '이진 파일이라 비교를 표시할 수 없습니다.' };
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(blob.bytes); } catch { return { reason: 'UTF-8 텍스트가 아니라 비교를 표시할 수 없습니다.' }; }
  return { text: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text };
}

/** Compare the old path in the parent with the new path in this commit for a single file. */
async function commitFile(folder: string, oidIn: string, parentIn: string | undefined, pathIn: string, oldPathIn: string | undefined): Promise<ChangesResult['commitFile']> {
  const oid = checkedOid(oidIn);
  const path = checkedPath(pathIn);
  const oldPath = oldPathIn === undefined ? undefined : checkedPath(oldPathIn);
  const repo = await repoState(folder);
  if (repo.git !== 'ok') throw new WireError(repo.noteI18n, repo.note);
  const parent = pickParent(await parentsOf(folder, oid), parentIn);
  const [before, after] = await Promise.all([parent ? blobSide(folder, parent, oldPath ?? path) : Promise.resolve<Side>({ missing: true }), blobSide(folder, oid, path)]);
  const kind: BaseFileView['kind'] = before.missing ? 'added' : after.missing ? 'deleted' : 'modified';
  const picked = before.reason !== undefined ? before : after;
  const reason = picked.reason;
  return {
    path, ...(oldPath && oldPath !== path ? { oldPath } : {}), kind, before: before.text ?? '', after: after.text ?? '', viewable: !reason, ...(reason ? { reason, ...(picked.reasonI18n ? { reasonI18n: picked.reasonI18n } : {}) } : {}),
  };
}

/** Decode Git paths quoted as `"..."` for tabs, newlines or quotes. Decode escaped bytes (\ooo) together as UTF-8. */
function unquote(value: string): string {
  if (!value.startsWith('"') || !value.endsWith('"')) return value;
  const bytes: number[] = [];
  const body = Buffer.from(value.slice(1, -1), 'utf8');
  const simple: Record<string, number> = { t: 9, n: 10, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, '\\': 92 };
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== 0x5c) { bytes.push(body[i]); continue; }
    const next = String.fromCharCode(body[i + 1] ?? 0);
    if (next in simple) { bytes.push(simple[next]); i += 1; continue; }
    const octal = /^[0-3][0-7]{2}/.exec(body.subarray(i + 1, i + 4).toString('latin1'));
    if (octal) { bytes.push(parseInt(octal[0], 8)); i += 3; continue; }
    bytes.push(body[i]);
  }
  return Buffer.from(bytes).toString('utf8');
}

/** Follow up to 200 entries with git log --follow, preserving historical paths across renames. path is relative to the directory. */
async function fileHistory(folder: string, pathIn: string): Promise<FileHistory> {
  const rel = checkedPath(pathIn);
  const repo = await repoState(folder);
  if (repo.git !== 'ok') return { path: rel, items: [], more: false, note: repo.note, noteI18n: repo.noteI18n };
  if (!await headOid(folder)) return { path: rel, items: [], more: false, note: '아직 커밋이 없어.', noteI18n: wire('wireWork.git.history.empty') };
  // Pass the path filter relative to cwd. Use the prefixed repository-relative path for display and as the starting point for tracking renames.
  const path = `${repo.prefix}${rel}`;
  const format = RS + ['%H', '%an', '%at', '%s'].join(FS);
  const result = await run(folder, ['log', '--follow', '-n', String(FOLLOW_MAX), '--name-status', `--format=${format}`, 'HEAD', '--', rel]);
  if (result.code !== 0 && !result.incomplete) {
    const detail = firstLine(result.err);
    return { path, items: [], more: false, incomplete: `파일 기록을 읽지 못했어. Git: ${detail || `종료 코드 ${result.code}`}`,
      incompleteI18n: detail ? wire('wireWork.git.history.fileReadFailed', { detail }) : wire('wireWork.git.history.fileReadFailedCode', { code: result.code }) };
  }
  const items: FileHistoryItem[] = [];
  // Follow the path from newest to oldest. After a rename, use the old path for earlier commits.
  let tracking = path;
  const pieces = result.out.split(RS).slice(1);
  // Drop the final record of truncated output because it may lack status lines.
  if (result.incomplete) pieces.pop();
  for (const piece of pieces) {
    const [header, ...rest] = piece.split('\n');
    const [oid, author, at, subject] = header.split(FS);
    if (!OID.test(oid ?? '')) continue;
    const line = rest.find(item => /^[AMDRTC]\d*\t/.test(item));
    let where = tracking;
    let oldPath: string | undefined;
    let kind: CommitFile['kind'] = 'modified';
    if (line) {
      const parts = line.split('\t').slice(1).map(unquote);
      if (/^R/.test(line) && parts.length >= 2) { oldPath = parts[0]; where = parts[1]; kind = 'renamed'; tracking = parts[0]; }
      else { where = parts[0] ?? tracking; kind = line.startsWith('A') ? 'added' : line.startsWith('D') ? 'deleted' : 'modified'; }
    }
    items.push({ oid, short: oid.slice(0, 7), author: author ?? '', at: Number(at) || 0, subject: subject ?? '', path: where, ...(oldPath ? { oldPath } : {}), kind });
  }
  return { path, items, more: items.length >= FOLLOW_MAX || Boolean(result.incomplete), ...(result.incomplete ? { incomplete: result.incomplete, ...(result.incompleteI18n ? { incompleteI18n: result.incompleteI18n } : {}) } : {}) };
}

/** History actions for the changes API. The caller (service.changes) verified that the resolved directory is inside the app working directory. */
export async function handleHistory(action: HistoryAction, folder: string): Promise<ChangesResult> {
  switch (action.kind) {
    case 'list-history': return { history: await list(folder, action) };
    case 'read-commit': return { commit: await detail(folder, action.oid, action.parent) };
    case 'read-commit-file': return { commitFile: await commitFile(folder, action.oid, action.parent, action.path, action.oldPath) };
    case 'list-file-history': return { fileHistory: await fileHistory(folder, action.path) };
  }
}
