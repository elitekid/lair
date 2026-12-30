import type { ScheduleEventInfo, ScheduleGithubState, ScheduleRepeat, ScheduleSkipReason } from '../shared/contracts';
import { wire } from '../shared/i18n/wire';
import { ghReadRaw, githubPausedUntil, pauseGithub, rateLimitPause, said, type GhFailure } from './github';
import { GH_FAIL, GH_READ, ghMatchNative, ghMergeSeenNative, type GhReply } from './github-native';

type GithubRepeat = Extract<ScheduleRepeat, { kind: 'github' }>;
export type PermissionVerdict = 'allow' | 'deny' | 'retry';

export const POLL_EVERY_MS = 2 * 60_000;
export const POLL_BACKOFF_MS = [60_000, 120_000, 240_000, 480_000, 600_000];
const PERMISSION_CACHE_MS = 60 * 60_000;
const permissions = new Map<string, Map<string, { value: 'allow' | 'deny'; at: number }>>();
const locale = Intl.Collator().resolvedOptions().locale;

function failure(read: GhReply): GhFailure {
  const detail = said(read);
  if (detail.kind === 'rate-limit') pauseGithub(rateLimitPause(detail.reason, Date.now()));
  return { ok: false, ...detail };
}

export async function pollRepo(repo: string, repeats: GithubRepeat[], signal?: AbortSignal): Promise<{ ok: true; poll: string } | GhFailure | undefined> {
  const branch = repeats.map(item => item.event + (item.drafts ? '1' : '0')).join(',');
  let read: GhReply | undefined;
  try { read = await ghReadRaw({ op: GH_READ.poll, host: repo, branch }, undefined, signal); }
  catch { return { ok: false, kind: 'missing', reason: 'gh 를 찾을 수 없어.', reasonI18n: wire('wireGithub.gh.notFound') }; }
  if (read?.fail === GH_FAIL.invalidRepo) return undefined;
  if (read?.fail === GH_FAIL.start) return { ok: false, kind: 'missing', reason: 'gh 를 찾을 수 없어.', reasonI18n: wire('wireGithub.gh.notFound') };
  if (!read || signal?.aborted) return { ok: false, kind: 'other', reason: '조회를 멈췄어.', reasonI18n: wire('wireGithub.schedule.pollStopped') };
  switch (read.fail) {
    case GH_FAIL.none: return { ok: true, poll: read.text };
    case GH_FAIL.late: return { ok: false, kind: 'other', reason: 'gh 가 제때 끝나지 않았어.', reasonI18n: wire('wireGithub.gh.timeoutPlain') };
    case GH_FAIL.full: return { ok: false, kind: 'other', reason: 'gh 출력이 한도를 넘어 다 읽지 못했어.', reasonI18n: wire('wireGithub.gh.outputLimit') };
    case GH_FAIL.json: return { ok: false, kind: 'other', reason: 'gh 출력을 읽지 못했어.', reasonI18n: wire('wireGithub.gh.outputUnreadablePlain') };
    default: return failure(read);
  }
}

export async function permission({ host, baseRepo }: { host: string; baseRepo: string }, login: string, signal?: AbortSignal): Promise<PermissionVerdict> {
  const repo = `${host}/${baseRepo}`.toLowerCase();
  const key = login.toLowerCase();
  const cached = permissions.get(repo)?.get(key);
  if (cached && Date.now() - cached.at < PERMISSION_CACHE_MS) return cached.value;
  let read: GhReply | undefined;
  try {
    read = await ghReadRaw({ op: GH_READ.permission, host, head: baseRepo, search: login, number: githubPausedUntil() > Date.now() ? 1 : 0 }, undefined, signal);
  } catch { return 'retry'; }
  if (!read || signal?.aborted) return 'retry';
  if (read.fail === GH_FAIL.said) failure(read);
  if (read.text !== 'allow' && read.text !== 'deny') return 'retry';
  let entries = permissions.get(repo);
  if (!entries) { entries = new Map(); permissions.set(repo, entries); }
  entries.set(key, { value: read.text, at: Date.now() });
  return read.text;
}

interface MatchInput {
  repeat: GithubRepeat;
  repo: string;
  state: ScheduleGithubState;
  poll: string;
  now: number;
  since?: number;
  granted: ReadonlyMap<string, PermissionVerdict>;
}

interface MatchOutput {
  pending: ScheduleEventInfo[];
  seen: string[];
  skipped: Array<{ skip: ScheduleSkipReason; count?: number; event?: ScheduleEventInfo }>;
  partial: boolean;
  latest?: ScheduleEventInfo;
  needPermission: string[];
}

export function matchEvents({ poll, granted, ...input }: MatchInput): MatchOutput {
  const verdicts: Record<string, PermissionVerdict> = Object.create(null);
  const at = Date.now();
  for (const [login, entry] of permissions.get(input.repo.toLowerCase()) ?? []) {
    if (at - entry.at < PERMISSION_CACHE_MS) verdicts[login] = entry.value;
  }
  for (const [login, verdict] of granted) verdicts[login.toLowerCase()] = verdict;
  const nowIso = new Date(input.now).toISOString();
  return JSON.parse(ghMatchNative(JSON.stringify({ ...input, nowIso, locale, verdicts }), poll));
}

export function mergeSeen(current: Array<[string, string]>, keys: string[], now: number): { seen: Array<[string, string]>; overflow: number } {
  const stamp = new Date(now).toISOString();
  const { drop, add, overflow } = JSON.parse(ghMergeSeenNative(JSON.stringify({ seen: current, keys, now }))) as { drop: number[]; add: number[]; overflow: number };
  const gone = new Set(drop);
  const seen = current.filter((_, index) => !gone.has(index)).concat(add.map(index => [keys[index]!, stamp]));
  return { seen: overflow ? seen.slice(overflow) : seen, overflow };
}
