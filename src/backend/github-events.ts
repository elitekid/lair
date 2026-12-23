import type { ScheduleEventInfo, ScheduleGithubEvent, ScheduleGithubState, ScheduleRepeat, ScheduleSkipReason } from '../shared/contracts';
import { wire, type WireText } from '../shared/i18n/wire';
import { classify, ghRun, githubPausedUntil, pauseGithub, rateLimitPause, type GhFailure } from './github';

/**
 * Poll and match scheduled GitHub events.
 * pollRepo and permission invoke gh. matchEvents is pure and independent of storage and timers.
 */

type GithubRepeat = Extract<ScheduleRepeat, { kind: 'github' }>;

/** Log one too-old entry without waking for events older than this. */
export const EVENT_OLD_MS = 7 * 24 * 60 * 60_000;
/** Silently ignore older events. Retain processing history for the same period. */
export const EVENT_FORGET_MS = 90 * 24 * 60 * 60_000;
export const SEEN_MAX = 2000;
export const PENDING_MAX = 20;
/** Polling interval per repository. */
export const POLL_EVERY_MS = 2 * 60_000;
/** Per-repository backoff after transient errors (1, 2, 4, 8, 10 minutes). */
export const POLL_BACKOFF_MS = [60_000, 120_000, 240_000, 480_000, 600_000];
const PERMISSION_CACHE_MS = 60 * 60_000;
const PR_WINDOW_CREATED = 30;
const PR_WINDOW_UPDATED = 50;
const ISSUE_WINDOW = 30;
const LABEL_WINDOW = 10;
const LOGIN = /^[A-Za-z0-9-]{1,39}(\[bot\])?$/;
const NAME_PART = /^[A-Za-z0-9._-]{1,100}$/;

// ---------------------------------------------------------------- Polling

export interface PollNeeds { opened: boolean; updated: boolean; labels: boolean }

/** Query components for this schedule. pr-opened also checks update order to detect drafts becoming ready. */
export function needsOf(repeat: GithubRepeat): PollNeeds {
  if (repeat.event === 'pr-opened') return { opened: true, updated: !repeat.drafts, labels: false };
  if (repeat.event === 'checks-failed') return { opened: false, updated: true, labels: false };
  return { opened: false, updated: false, labels: true };
}

export function mergeNeeds(list: PollNeeds[]): PollNeeds {
  return { opened: list.some(item => item.opened), updated: list.some(item => item.updated), labels: list.some(item => item.labels) };
}

export interface PolledPr {
  number: number; title: string; url: string; isDraft: boolean; createdAt: string; updatedAt: string; author?: string;
  baseRefName: string; headRefName: string; headOid: string;
  /** Head commit statusCheckRollup.state and commit ID. */
  rollup?: string; rollupOid?: string;
}
export interface PolledLabel { id: string; createdAt: string; label: string; actor?: string; number: number; title: string; url: string }
export interface PollResult {
  opened?: PolledPr[];
  updated?: PolledPr[];
  labels?: PolledLabel[];
  /** matchEvents separately checks whether a full issue window ends after the cutoff by update time and whether all label events in an issue window are after it. */
  issueLastUpdated?: string;
  issueCount?: number;
  labelWindowFullAt?: string[];
}

const PR_FIELDS = 'number title url isDraft createdAt updatedAt author{login} baseRefName headRefName headRefOid commits(last:1){nodes{commit{oid statusCheckRollup{state}}}}';

export function pollQuery(needs: PollNeeds): string {
  const parts: string[] = [];
  if (needs.opened) parts.push(`opened:pullRequests(states:OPEN,first:${PR_WINDOW_CREATED},orderBy:{field:CREATED_AT,direction:DESC}){nodes{${PR_FIELDS}}}`);
  if (needs.updated) parts.push(`updated:pullRequests(states:OPEN,first:${PR_WINDOW_UPDATED},orderBy:{field:UPDATED_AT,direction:DESC}){nodes{${PR_FIELDS}}}`);
  if (needs.labels) {
    parts.push(`issues(first:${ISSUE_WINDOW},orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number title url updatedAt timelineItems(last:${LABEL_WINDOW},itemTypes:[LABELED_EVENT]){nodes{... on LabeledEvent{id createdAt label{name} actor{login}}}}}}`);
  }
  return `query($owner:String!,$name:String!){rateLimit{cost remaining resetAt} repository(owner:$owner,name:$name){${parts.join(' ')}}}`;
}

/** Split 'github.com/owner/repo'. Return undefined for invalid input. */
export function repoParts(repo: string): { host: string; owner: string; name: string } | undefined {
  const [host, owner, name, ...extra] = repo.split('/');
  if (!host || !owner || !name || extra.length || !/^[A-Za-z0-9.-]{1,253}$/.test(host) || !NAME_PART.test(owner) || !NAME_PART.test(name)) return undefined;
  return { host, owner, name };
}

const str = (value: unknown): string => typeof value === 'string' ? value : '';
const rec = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

function readPr(raw: unknown): PolledPr | undefined {
  const value = rec(raw);
  if (!value || typeof value.number !== 'number' || !Number.isInteger(value.number)) return undefined;
  const commit = rec(rec(list(rec(value.commits)?.nodes)[0])?.commit);
  const rollup = str(rec(commit?.statusCheckRollup)?.state);
  const author = str(rec(value.author)?.login);
  return { number: value.number, title: str(value.title), url: str(value.url), isDraft: value.isDraft === true, createdAt: str(value.createdAt), updatedAt: str(value.updatedAt),
    ...(author ? { author } : {}), baseRefName: str(value.baseRefName), headRefName: str(value.headRefName), headOid: str(value.headRefOid),
    ...(rollup ? { rollup } : {}), ...(commit && str(commit.oid) ? { rollupOid: str(commit.oid) } : {}) };
}

/** Make one gh api graphql call (cost 1) with only required connections. Classify failures as in github.ts and pause module-wide on rate limits. */
export async function pollRepo(host: string, owner: string, name: string, needs: PollNeeds, signal?: AbortSignal): Promise<{ ok: true; result: PollResult } | GhFailure> {
  if (!NAME_PART.test(owner) || !NAME_PART.test(name)) return { ok: false, kind: 'other', reason: '저장소 이름을 확인해 줘.', reasonI18n: wire('wireGithub.schedule.repoNameInvalid') };
  let ran: Awaited<ReturnType<typeof ghRun>>;
  try { ran = await ghRun(['api', 'graphql', '--hostname', host, '-f', `query=${pollQuery(needs)}`, '-f', `owner=${owner}`, '-f', `name=${name}`], { signal }); }
  catch { return { ok: false, kind: 'missing', reason: 'gh 를 찾을 수 없어.', reasonI18n: wire('wireGithub.gh.notFound') }; }
  if (signal?.aborted) return { ok: false, kind: 'other', reason: '조회를 멈췄어.', reasonI18n: wire('wireGithub.schedule.pollStopped') };
  if (ran.timedOut) return { ok: false, kind: 'other', reason: 'gh 가 제때 끝나지 않았어.', reasonI18n: wire('wireGithub.gh.timeoutPlain') };
  if (ran.overflow) return { ok: false, kind: 'other', reason: 'gh 출력이 한도를 넘어 다 읽지 못했어.', reasonI18n: wire('wireGithub.gh.outputLimit') };
  if (ran.code !== 0) {
    const failure = classify(`${ran.stderr}\n${ran.stdout}`);
    if (failure.kind === 'rate-limit') pauseGithub(rateLimitPause(failure.reason, Date.now()));
    // Retrying persistent 403 responses due to permissions or SSO will not help.
    if (failure.kind === 'other' && /HTTP 403|Forbidden|Resource not accessible/i.test(`${ran.stderr}\n${ran.stdout}`)) return { ok: false, kind: 'no-access', reason: failure.reason, ...(failure.reasonI18n ? { reasonI18n: failure.reasonI18n } : {}) };
    return { ok: false, ...failure };
  }
  let data: Record<string, unknown> | undefined;
  try { data = rec(JSON.parse(ran.stdout)); } catch { /* Handled below. */ }
  const repository = rec(rec(data?.data)?.repository);
  if (!repository) return { ok: false, kind: 'other', reason: 'gh 출력을 읽지 못했어.', reasonI18n: wire('wireGithub.gh.outputUnreadablePlain') };
  const result: PollResult = {};
  const prs = (key: string): PolledPr[] => list(rec(repository[key])?.nodes).flatMap(item => { const pr = readPr(item); return pr ? [pr] : []; });
  if (needs.opened) result.opened = prs('opened');
  if (needs.updated) result.updated = prs('updated');
  if (needs.labels) {
    const issues = list(rec(repository.issues)?.nodes).flatMap(item => rec(item) ? [rec(item)!] : []);
    result.issueCount = issues.length;
    result.issueLastUpdated = str(issues.at(-1)?.updatedAt) || undefined;
    result.labels = [];
    result.labelWindowFullAt = [];
    for (const issue of issues) {
      const nodes = list(rec(issue.timelineItems)?.nodes).flatMap(item => rec(item) ? [rec(item)!] : []);
      if (typeof issue.number !== 'number') continue;
      if (nodes.length >= LABEL_WINDOW) {
        const oldest = str(nodes[0].createdAt);
        if (oldest) result.labelWindowFullAt.push(oldest);
      }
      for (const node of nodes) {
        const id = str(node.id);
        const label = str(rec(node.label)?.name);
        if (!id || !label) continue;
        const actor = str(rec(node.actor)?.login);
        result.labels.push({ id, createdAt: str(node.createdAt), label, ...(actor ? { actor } : {}), number: issue.number, title: str(issue.title), url: str(issue.url) });
      }
    }
  }
  return { ok: true, result };
}

// ---------------------------------------------------------------- Permissions

export type PermissionResult = { kind: 'ok'; permission: string } | { kind: 'denied' } | { kind: 'retry'; reason: string; reasonI18n?: WireText };
const permissions = new Map<string, { value: PermissionResult; at: number }>();
const permissionKey = (host: string, repo: string, login: string): string => `${host}/${repo}/${login}`.toLowerCase();

/** Whether the value grants write access. */
export function writesAllowed(permissionValue: string): boolean { return ['write', 'maintain', 'admin'].includes(permissionValue); }

/** Cached permission result (one hour), or undefined on a miss. */
export function cachedPermission(host: string, repo: string, login: string): PermissionResult | undefined {
  const entry = permissions.get(permissionKey(host, repo, login));
  return entry && Date.now() - entry.at < PERMISSION_CACHE_MS ? entry.value : undefined;
}

/**
 * Cache repository permissions per user for one hour. Cache indeterminate cases such as 403, 404 or bots as denied.
 * Return retry without caching for rate limits, timeouts or gh problems. Revisit the event on the next poll.
 */
export async function permission(host: string, repo: string, login: string, signal?: AbortSignal): Promise<PermissionResult> {
  const cached = cachedPermission(host, repo, login);
  if (cached) return cached;
  const keep = (value: PermissionResult): PermissionResult => { permissions.set(permissionKey(host, repo, login), { value, at: Date.now() }); return value; };
  if (!LOGIN.test(login)) return keep({ kind: 'denied' });
  // Skip calls during rate-limit pauses. Revisit the event on the next poll.
  if (githubPausedUntil() > Date.now()) return { kind: 'retry', reason: 'GitHub 호출 한도 쉼 중이야.', reasonI18n: wire('wireGithub.schedule.rateLimitPaused') };
  let ran: Awaited<ReturnType<typeof ghRun>>;
  try { ran = await ghRun(['api', '--hostname', host, `repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`], { signal }); }
  catch { return { kind: 'retry', reason: 'gh 를 찾을 수 없어.', reasonI18n: wire('wireGithub.gh.notFound') }; }
  if (signal?.aborted) return { kind: 'retry', reason: '조회를 멈췄어.', reasonI18n: wire('wireGithub.schedule.pollStopped') };
  if (ran.timedOut || ran.overflow) return { kind: 'retry', reason: 'gh 가 제때 끝나지 않았어.', reasonI18n: wire('wireGithub.gh.timeoutPlain') };
  if (ran.code !== 0) {
    const text = `${ran.stderr}\n${ran.stdout}`;
    const failure = classify(text);
    if (failure.kind === 'rate-limit') { pauseGithub(rateLimitPause(failure.reason, Date.now())); return { kind: 'retry', reason: failure.reason, ...(failure.reasonI18n ? { reasonI18n: failure.reasonI18n } : {}) }; }
    if (/HTTP 40[34]|Not Found|Forbidden/i.test(text)) return keep({ kind: 'denied' });
    return { kind: 'retry', reason: failure.reason, ...(failure.reasonI18n ? { reasonI18n: failure.reasonI18n } : {}) };
  }
  try {
    const value = rec(JSON.parse(ran.stdout))?.permission;
    return typeof value === 'string' ? keep({ kind: 'ok', permission: value }) : keep({ kind: 'denied' });
  } catch { return { kind: 'retry', reason: 'gh 출력을 읽지 못했어.', reasonI18n: wire('wireGithub.gh.outputUnreadablePlain') }; }
}

// ---------------------------------------------------------------- Pure matching

export type PermissionVerdict = 'allow' | 'deny' | 'retry';

export interface SkipLine { skip: ScheduleSkipReason; count?: number; event?: ScheduleEventInfo }

export interface MatchInput {
  repeat: GithubRepeat;
  /** 'github.com/owner/repo' */
  repo: string;
  state: ScheduleGithubState;
  poll: PollResult;
  now: number;
  /** Previous successful poll time in ms. Skip window saturation checks if absent. */
  since?: number;
  /** Actor's write permission. Return undefined if unknown to include the actor in needPermission. */
  verdict?: (login: string) => PermissionVerdict | undefined;
}

export interface MatchOutput {
  /** Newly queued events, oldest first. */
  add: ScheduleEventInfo[];
  /** Updated queue, oldest first, up to 20 events. */
  pending: ScheduleEventInfo[];
  /** Newly processed keys (priming, permission denial, too-old, eviction and draft markers). The caller adds processing times. */
  seen: string[];
  /** Skipped entries to log. */
  skipped: SkipLine[];
  partial: boolean;
  latest?: ScheduleEventInfo;
  /** Actors among new candidates with unknown permissions. If any, check permissions and call again. */
  needPermission: string[];
}

/** Keep a draft PR marker in seen to detect transitions to ready. */
export const draftKey = (repo: string, number: number): string => `draft:${repo}#${number}`;

const lower = (value: string | undefined): string => (value ?? '').toLowerCase();
const isoOrUndefined = (value: string): number | undefined => { const at = Date.parse(value); return Number.isFinite(at) ? at : undefined; };

/**
 * Select events matching this schedule from the poll results.
 * - pr-opened filters open PRs by draft status, base branch and author, keyed by pr:<repo>#<n>. Queue PRs created after armedAt even during priming.
 *   Wake when a draft becomes ready, marking it ready at detection time. Mark pre-armedAt creations seen only during priming and ignore them thereafter.
 * - checks-failed matches FAILURE or ERROR on a non-draft PR's head rollup. Without timestamps, mark seen during priming and wake only for new keys thereafter.
 * - issue-labeled matches only label events after armedAt.
 * For timestamped events older than seven days, log one too-old entry and mark seen. Silently ignore events older than 90 days.
 */
export function matchEvents(input: MatchInput): MatchOutput {
  const { repeat, repo, state, poll, now } = input;
  const armed = Date.parse(state.armedAt) || 0;
  const primed = state.primed === true;
  const nowIso = new Date(now).toISOString();
  const known = new Set<string>([...state.seen.map(([key]) => key), ...state.pending.map(item => item.key)]);
  const authors = (repeat.authors ?? []).map(lower);
  const labels = (repeat.labels ?? []).map(lower);
  const seen: string[] = [];
  const skipped: SkipLine[] = [];
  const needPermission = new Set<string>();
  const old: ScheduleEventInfo[] = [];
  const fresh: ScheduleEventInfo[] = [];

  const prInfo = (pr: PolledPr, kind: ScheduleGithubEvent, key: string, at: string): ScheduleEventInfo => ({
    kind, repo, key, number: pr.number, title: pr.title, url: pr.url, ...(pr.author ? { actor: pr.author } : {}), at,
    baseBranch: pr.baseRefName, headBranch: pr.headRefName, ...(pr.headOid ? { headOid: pr.headOid } : {}) });

  if (repeat.event === 'pr-opened' || repeat.event === 'checks-failed') {
    const byNumber = new Map<number, PolledPr>();
    for (const pr of [...(poll.opened ?? []), ...(poll.updated ?? [])]) byNumber.set(pr.number, pr);
    for (const pr of [...byNumber.values()].sort((a, b) => a.number - b.number)) {
      if (repeat.branch && pr.baseRefName !== repeat.branch) continue;
      if (authors.length && !authors.includes(lower(pr.author))) continue;
      if (repeat.event === 'pr-opened') {
        if (pr.isDraft && !repeat.drafts) {
          if (!known.has(draftKey(repo, pr.number))) seen.push(draftKey(repo, pr.number));
          continue;
        }
        const key = `pr:${repo}#${pr.number}`;
        if (known.has(key)) { old.push(prInfo(pr, 'pr-opened', key, pr.createdAt)); continue; }
        const created = isoOrUndefined(pr.createdAt);
        if (!repeat.drafts && known.has(draftKey(repo, pr.number))) {
          // During priming after resume, suppress ready transitions on PRs created before armedAt because they occurred during the pause.
          if (!primed && created !== undefined && created <= armed) { seen.push(key); continue; }
          fresh.push({ ...prInfo(pr, 'pr-opened', key, nowIso), ready: true });
          continue;
        }
        if (created !== undefined && created > armed) fresh.push(prInfo(pr, 'pr-opened', key, pr.createdAt));
        else if (!primed) seen.push(key);
      } else {
        if (pr.isDraft) continue;
        if (!(pr.rollup === 'FAILURE' || pr.rollup === 'ERROR') || !pr.headOid || pr.rollupOid !== pr.headOid) continue;
        const key = `checks:${repo}#${pr.number}@${pr.headOid}`;
        if (known.has(key)) old.push(prInfo(pr, 'checks-failed', key, nowIso));
        else if (!primed) seen.push(key);
        else fresh.push(prInfo(pr, 'checks-failed', key, nowIso));
      }
    }
  } else {
    for (const item of poll.labels ?? []) {
      if (!labels.includes(lower(item.label))) continue;
      if (authors.length && !authors.includes(lower(item.actor))) continue;
      const key = `label:${item.id}`;
      const info: ScheduleEventInfo = { kind: 'issue-labeled', repo, key, number: item.number, title: item.title, url: item.url,
        ...(item.actor ? { actor: item.actor } : {}), at: item.createdAt, label: item.label };
      if (known.has(key)) { old.push(info); continue; }
      const at = isoOrUndefined(item.createdAt);
      if (at === undefined || at <= armed) continue;
      fresh.push(info);
    }
  }

  // Age of new timestamped events. Ready transitions and check failures use detection time and escape this filter.
  const timed = (info: ScheduleEventInfo): boolean => info.kind !== 'checks-failed' && info.ready !== true;
  const aged: ScheduleEventInfo[] = [];
  for (const info of fresh) {
    const at = Date.parse(info.at);
    if (timed(info) && Number.isFinite(at) && now - at > EVENT_FORGET_MS) continue;
    if (timed(info) && Number.isFinite(at) && now - at > EVENT_OLD_MS) { skipped.push({ skip: 'too-old', event: info }); seen.push(info.key); continue; }
    aged.push(info);
  }

  // Allow anyone mode or explicitly listed users. Otherwise require repository write permission.
  const allowed = (info: ScheduleEventInfo): PermissionVerdict | undefined => {
    if (repeat.anyone || authors.length) return 'allow';
    if (!info.actor) return 'deny';
    const verdict = input.verdict?.(info.actor);
    if (verdict === undefined) needPermission.add(info.actor);
    return verdict;
  };
  const add: ScheduleEventInfo[] = [];
  for (const info of aged) {
    const verdict = allowed(info);
    if (verdict === 'allow') add.push(info);
    else if (verdict === 'deny') { skipped.push({ skip: 'no-permission', event: info }); seen.push(info.key); }
  }

  const byTime = (a: ScheduleEventInfo, b: ScheduleEventInfo): number => Date.parse(a.at) - Date.parse(b.at) || a.number - b.number || a.key.localeCompare(b.key);
  add.sort(byTime);
  let pending = [...state.pending, ...add].sort(byTime);
  if (pending.length > PENDING_MAX) {
    const dropped = pending.slice(0, pending.length - PENDING_MAX);
    pending = pending.slice(dropped.length);
    skipped.push({ skip: 'too-many', count: dropped.length });
    for (const item of dropped) seen.push(item.key);
  }

  // Latest match from the last poll with known permissions. Retain the previous value for the same key to avoid unnecessary writes.
  // Seen events skip permission checks, so request any missing permission for the newest candidate's actor to compute latest on the next pass.
  const candidates = [...old, ...add].sort((a, b) => byTime(b, a));
  const top = candidates[0];
  if (top?.actor && !repeat.anyone && !authors.length && input.verdict?.(top.actor) === undefined) needPermission.add(top.actor);
  const eligible = candidates.filter(info => repeat.anyone || authors.length || (info.actor !== undefined && input.verdict?.(info.actor) === 'allow'));
  const best = eligible[0];
  const latest = best ? (state.latest?.key === best.key ? state.latest : best) : state.latest;

  // A window filled by changes since the previous successful poll may indicate missed events.
  let partial = false;
  if (input.since !== undefined) {
    const since = input.since;
    const after = (value: string | undefined): boolean => { const at = value ? Date.parse(value) : NaN; return Number.isFinite(at) && at > since; };
    const opened = poll.opened ?? [];
    const updated = poll.updated ?? [];
    if (opened.length >= PR_WINDOW_CREATED && after(opened.at(-1)?.createdAt)) partial = true;
    if (updated.length >= PR_WINDOW_UPDATED && after(updated.at(-1)?.updatedAt)) partial = true;
    if ((poll.issueCount ?? 0) >= ISSUE_WINDOW && after(poll.issueLastUpdated)) partial = true;
    if ((poll.labelWindowFullAt ?? []).some(after)) partial = true;
  }
  if (partial && !state.partial) skipped.push({ skip: 'partial' });

  return { add, pending, seen, skipped, partial, ...(latest ? { latest } : {}), needPermission: [...needPermission] };
}

/** Merge processing history by dropping entries older than 90 days, adding new keys and evicting oldest entries beyond 2000. */
export function mergeSeen(current: Array<[string, string]>, keys: string[], now: number): { seen: Array<[string, string]>; overflow: number } {
  const stamp = new Date(now).toISOString();
  const have = new Set(current.map(([key]) => key));
  const fresh = current.filter(([, at]) => { const time = Date.parse(at); return !Number.isFinite(time) || now - time <= EVENT_FORGET_MS; });
  for (const key of keys) if (!have.has(key)) { fresh.push([key, stamp]); have.add(key); }
  const overflow = Math.max(0, fresh.length - SEEN_MAX);
  return { seen: overflow ? fresh.slice(overflow) : fresh, overflow };
}
