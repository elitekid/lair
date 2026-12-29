// Public history API. Git reads and result construction run in checkpoints/git_history.pruv.
// The caller side supplies discovery, the sanitized environment and snapshots of pending reads;
// all Git decisions, including cache misses and fallbacks, belong to gl_history.
import type { ChangesResult, HistoryAction } from '../shared/contracts.js';
import { wire, WireError, type WireText } from '../shared/i18n/wire.js';
import { checkpoints } from './checkpoint-native.js';
import { findGit, gitEnvironment } from './git-changes.js';
import { toolCall, withStop, type Stop, type ToolCall } from './github-native.js';

type Upstream = { ref: string; full?: string; remote: string; exists: boolean; oid?: string };

/** All remote-tracking refs and the current branch row from one for-each-ref. byRef indexes by ref name. */
export interface BranchRefs {
  remoteRefs: Array<{ ref: string; oid: string; type: string; symref: string }>;
  byRef: Map<string, { oid: string; type: string; symref: string }>;
  /** Lowercase byRef keys for rev-parse parity on case-insensitive filesystems. */
  lower: Set<string>;
  upstream: string; upstreamTrack: string; push: string; pushTrack: string;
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

export interface PushDestination {
  remote: string; branch: string; source: 'branch.pushRemote' | 'remote.pushDefault' | 'upstream' | 'single-remote' | 'origin' | 'none';
  exists: boolean; oid?: string;
}

export interface SyncSets {
  upstream?: { ref: string; remote: string; exists: boolean; oid?: string };
  push: PushDestination;
  ahead?: number; behind?: number; unpushed?: number;
  marks: { unpushed: string[]; incoming: string[]; truncated?: boolean };
}

type Op = HistoryAction['kind'] | 'refs' | 'config' | 'upstream' | 'push' | 'badge' | 'sets' | 'summary';
interface Input {
  op: Op; branch?: string; pushFull?: string; oid?: string; parent?: string;
  path?: string; oldPath?: string; skip?: number; scope?: string; base?: string; probe?: boolean; tips?: string[];
}
type Message = [string, number, string];
type RawRefs = Pick<BranchRefs, 'upstream' | 'upstreamTrack' | 'push' | 'pushTrack'> & { rows: string[]; lower: string[] };
interface Reply {
  error?: Message;
  refs?: RawRefs;
  config?: string[];
  remotes?: string[];
  upstream?: Upstream;
  push?: PushDestination;
  sets?: SyncSets & { truncated?: boolean };
  badge?: number;
}

interface HistoryNative {
  glIsHistory(kind: string): boolean;
  glHistory(flag: Stop, call: ToolCall, ask: ReturnType<typeof request>, cache: Awaited<ReturnType<typeof snapshot>>): Promise<string>;
}

const native = (): HistoryNative => checkpoints() as unknown as HistoryNative;
export function isHistoryAction(action: { kind: string }): action is HistoryAction {
  return native().glIsHistory(action.kind);
}

function request(input: Input) {
  const text = (v: unknown) => typeof v === 'string' ? v : '';
  return {
    op: input.op, branch: input.branch ?? '', pushFull: input.pushFull ?? '',
    oid: text(input.oid), hasOid: input.oid !== undefined, parent: text(input.parent), hasParent: input.parent !== undefined,
    path: text(input.path), oldPath: text(input.oldPath), hasOld: input.oldPath !== undefined,
    skip: typeof input.skip === 'number' ? String(input.skip) : '',
    scope: input.scope ?? '', base: input.base ?? '', probe: input.probe ?? false,
    hasTips: input.tips !== undefined, tips: input.tips?.map(text) ?? [],
  };
}

async function snapshot(known: SyncKnown) {
  const [refs, config, remotes, upstream, push] = await Promise.all([
    known.refs, known.config, known.remotes, known.upstream, known.push,
  ]);
  const rows: string[] = [];
  if (refs) for (const [name, row] of refs.byRef) rows.push(name, row.oid, row.type, row.symref);
  return {
    tried: known.refs !== undefined, refs: !!refs, rows, lower: refs ? [...refs.lower] : [],
    upstream: refs?.upstream ?? '', upstreamTrack: refs?.upstreamTrack ?? '',
    push: refs?.push ?? '', pushTrack: refs?.pushTrack ?? '',
    configured: !!config, config: config ? [...config].flat() : [], listed: !!remotes, remotes: remotes ?? [],
    hasUp: known.upstream !== undefined, upRef: upstream?.ref ?? '', upRemote: upstream?.remote ?? '',
    full: upstream?.full ?? '', upOid: upstream?.oid ?? '', upExists: upstream?.exists ?? false,
    hasPush: known.push !== undefined, remote: push?.remote ?? '', target: push?.branch ?? '',
    source: push?.source ?? '', pushOid: push?.oid ?? '', pushExists: push?.exists ?? false,
  };
}

function branchRefs(reply: Reply): BranchRefs | undefined {
  if (!reply.refs) return undefined;
  const { rows, lower, ...tracking } = reply.refs;
  const remoteRefs: BranchRefs['remoteRefs'] = [];
  const byRef: BranchRefs['byRef'] = new Map();
  for (let i = 0; i < rows.length; i += 4) {
    const ref = rows[i];
    const item = { oid: rows[i + 1], type: rows[i + 2], symref: rows[i + 3] };
    remoteRefs.push({ ref, ...item });
    byRef.set(ref, item);
  }
  return { ...tracking, remoteRefs, byRef, lower: new Set(lower) };
}

function configMap(reply: Reply): Map<string, string> {
  const map = new Map<string, string>();
  const pairs = reply.config ?? [];
  for (let i = 0; i < pairs.length; i += 2) map.set(pairs[i], pairs[i + 1]);
  return map;
}

function message([key, code, detail]: Message): [WireText | undefined, string] {
  const why = detail || `종료 코드 ${code}`;
  switch (key) {
    case 'missing': return [wire('wireWork.git.missing'), 'Git 을 찾을 수 없어. Git 을 설치한 뒤 다시 해 줘.'];
    case 'notRepo': return [wire('wireWork.git.notRepo'), 'Git 저장소가 아닌 폴더야.'];
    case 'dubiousOwner': return [wire('wireWork.git.dubiousOwner'), '다른 사용자 소유 저장소라 Git 이 거절했어(safe.directory 설정이 필요해).'];
    case 'empty': return [wire('wireWork.git.history.empty'), '아직 커밋이 없어.'];
    case 'timeout': return [wire('wireWork.git.history.timeout', { seconds: code }), `${code}초 안에 다 읽지 못했어.`];
    case 'outputLimit': return [wire('wireWork.git.history.outputLimit', { mb: code }), `출력이 한도(${code} MB)를 넘어 다 읽지 못했어.`];
    case 'filesLimit': return [wire('wireWork.git.history.filesLimit', { count: code }), `파일이 ${code}개를 넘어 앞의 ${code}개만 보여.`];
    case 'relativePathInvalid': return [wire('wireWork.git.history.relativePathInvalid'), '폴더 안 상대 경로가 아니야.'];
    case 'commitIdInvalid': return [wire('wireWork.git.history.commitIdInvalid'), '커밋 번호를 확인할 수 없어.'];
    case 'parentIdInvalid': return [wire('wireWork.git.history.parentIdInvalid'), '견줄 부모 번호를 확인할 수 없어.'];
    case 'notParent': return [wire('wireWork.git.history.notParent'), '그 커밋의 부모가 아니야.'];
    case 'positionInvalid': return [wire('wireWork.git.history.positionInvalid'), '목록 위치를 확인할 수 없어.'];
    case 'startIdInvalid': return [wire('wireWork.git.history.startIdInvalid'), '시작 커밋 번호를 확인할 수 없어.'];
    case 'startInvalid': return [wire('wireWork.git.history.startInvalid'), '시작 커밋을 확인할 수 없어.'];
    case 'startMissingReopen': return [wire('wireWork.git.history.startMissingReopen'), '시작 커밋을 찾지 못했어. 다시 열어 줘.'];
    case 'startMissing': return [wire('wireWork.git.history.startMissing'), '시작 커밋을 찾지 못했어.'];
    case 'commitMissing': return [wire('wireWork.git.history.commitMissing'), '그 커밋을 찾지 못했어.'];
    case 'readFailed': return [detail ? wire('wireWork.git.history.readFailed', { detail }) : wire('wireWork.git.history.readFailedCode', { code }), `기록을 읽지 못했어. Git: ${why}`];
    case 'fileReadFailed': return [detail ? wire('wireWork.git.history.fileReadFailed', { detail }) : wire('wireWork.git.history.fileReadFailedCode', { code }), `파일 기록을 읽지 못했어. Git: ${why}`];
    case 'commitMissingGit': return [detail ? wire('wireWork.git.history.commitMissingGit', { detail }) : wire('wireWork.git.history.commitMissingCode', { code }), `그 커밋을 찾지 못했어. Git: ${why}`];
    case 'commitReadFailed': return [detail ? wire('wireWork.git.history.commitReadFailed', { detail }) : wire('wireWork.git.history.commitReadFailedCode', { code }), `커밋을 읽지 못했어. Git: ${why}`];
    case 'changedFilesFailed': return [detail ? wire('wireWork.git.history.changedFilesFailed', { detail }) : wire('wireWork.git.history.changedFilesFailedCode', { code }), `바뀐 파일 목록을 읽지 못했어. Git: ${why}`];
    case 'info': return [undefined, '파일 정보를 읽지 못했습니다.'];
    case 'submodule': return [undefined, '하위 모듈이라 비교를 표시할 수 없습니다.'];
    case 'notFile': return [undefined, '파일이 아니라 비교를 표시할 수 없습니다.'];
    case 'large': return [undefined, `파일이 ${code} MiB를 넘어 비교를 표시할 수 없습니다.`];
    case 'blob': return [undefined, `파일을 읽지 못했습니다. Git: ${detail}`];
    case 'binary': return [undefined, '이진 파일이라 비교를 표시할 수 없습니다.'];
    case 'utf8': return [undefined, 'UTF-8 텍스트가 아니라 비교를 표시할 수 없습니다.'];
    default: throw new Error(`Unknown history message ${key}`);
  }
}

async function readNative(folder: string, input: Input, known: SyncKnown = {}): Promise<Reply> {
  const [git, values] = await Promise.all([findGit(), snapshot(known)]);
  const call = toolCall(git ?? '', folder, gitEnvironment(true));
  const reply: Reply = JSON.parse(await withStop(undefined, flag => native().glHistory(flag, call, request(input), values)));
  if (reply.error) {
    const [i18n, sentence] = message(reply.error);
    throw new WireError(i18n!, sentence);
  }
  return reply;
}

// Publish promises before yielding so concurrent callers share the same missing values.
// Snapshot first to avoid awaiting our own promises. Ignore unrelated pending reads.
function readSync(folder: string, branch: string, known: SyncKnown, op: 'upstream' | 'push' | 'sets' | 'summary') {
  const up = op !== 'push';
  const push = op !== 'upstream';
  const sets = up && push;
  const config = (up && !known.upstream) || (push && !known.push);
  const remotes = push && !known.push;
  const result = readNative(folder, { op, branch }, {
    refs: sets || config ? known.refs : undefined, config: config ? known.config : undefined,
    remotes: remotes ? known.remotes : undefined, upstream: up ? known.upstream : undefined, push: push ? known.push : undefined,
  });
  function shared<T>(pick: (value: Reply) => T) {
    const value = result.then(pick);
    // A cache entry may never be awaited. Its original rejection remains observable.
    void value.catch(() => undefined);
    return value;
  }
  if (sets) known.refs ??= shared(branchRefs).catch(() => undefined);
  if (config) known.config ??= shared(configMap);
  if (remotes) known.remotes ??= shared(reply => reply.remotes!);
  if (up) known.upstream ??= shared(reply => reply.upstream);
  if (push) known.push ??= shared(reply => reply.push!);
  return result;
}

async function historyResult(folder: string, action: HistoryAction): Promise<ChangesResult> {
  const reply = await readNative(folder, { ...action, op: action.kind });
  for (const row of Object.values(reply) as Record<string, Message | string | WireText>[]) {
    for (const field of ['note', 'incomplete', 'reason']) {
      const value = row[field];
      if (!Array.isArray(value)) continue;
      const [i18n, sentence] = message(value);
      row[field] = sentence;
      if (i18n) row[field + 'I18n'] = i18n;
    }
  }
  return reply as ChangesResult;
}

export async function readBranchRefs(folder: string, branch?: string): Promise<BranchRefs | undefined> {
  return branchRefs(await readNative(folder, { op: 'refs', branch }));
}

export async function gitConfig(folder: string): Promise<Map<string, string>> {
  return configMap(await readNative(folder, { op: 'config' }));
}

export function upstreamOf(folder: string, branch: string, known: SyncKnown = {}): Promise<Upstream | undefined> {
  return readSync(folder, branch, known, 'upstream').then(reply => reply.upstream);
}

export function resolvePushTarget(folder: string, branch: string, known: SyncKnown = {}): Promise<PushDestination> {
  return readSync(folder, branch, known, 'push').then(reply => reply.push!);
}

export async function badgeUnpushed(folder: string, branch: string, pushFull: string | undefined): Promise<number | undefined> {
  return (await readNative(folder, { op: 'badge', branch, pushFull })).badge;
}

export async function syncSets(folder: string, branch: string, known: SyncKnown = {}): Promise<SyncSets> {
  return (await readSync(folder, branch, known, 'sets')).sets!;
}

export async function syncSummary(folder: string, branch: string, known: SyncKnown): Promise<{ upstream?: SyncSets['upstream']; push: PushDestination; ahead?: number; behind?: number; unpushed?: number; truncated?: boolean }> {
  return (await readSync(folder, branch, known, 'summary')).sets!;
}

/** History actions for the changes API. The caller (service.changes) verified that the resolved directory is inside the app working directory. */
export async function handleHistory(action: HistoryAction, folder: string): Promise<ChangesResult> {
  return historyResult(folder, action);
}
