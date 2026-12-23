// Shared memory requests and candidate lookup.
// Access service state only through narrow deps callbacks. The runtime dispatches via commonMemoryHandlers.
import type { Session, Turn, MemoryCandidateView, MemoryCandidate, CommonMemoryResult, CommonMemory, CommonMemoryAction, CommonMemoryLogEntry, Project } from '../../shared/contracts';
import type { MemoryDecision, CommonMemoryTables } from '../common-memory-store';
import type { CommonMemoryOrigin } from '../../shared/common-memory-types';
import type { CandidateRuleResult } from '../candidate-rule';
import { normalizeMemoryText, memoryChars, COMMON_MEMORY_LIMITS, CANDIDATE_TURNS_MAX, sensitiveReason } from '../../shared/common-memory';
import { memoryComparison } from '../memory-similarity';
import { wire, type WireText } from '../../shared/i18n/wire';
import { identifier } from './common';
import type { AppSettings } from '../store';
import type { DomainHandlers } from './types';
import { clipChars, offsetOf, pageOf } from './ai-result';
import { isExpired, parseExpiry } from '../expiry';

/** AI items omit source and createdAt and include projectName for registered projects. */
type CommonMemoryAiItem = Omit<CommonMemory, 'source' | 'createdAt'> & { projectName?: string; /** Imported items only. One line identifying the tool, app and display path without content. */ origin?: Omit<CommonMemoryOrigin, 'at'> };
type CommonMemoryAiLogEntry = Omit<CommonMemoryLogEntry, 'source'> & { source?: CommonMemoryLogEntry['source'] };
/** Page AI lists within the result limit while preserving CommonMemoryResult for the UI. */
type CommonMemoryAiResult =
  | { ok: true; kind: 'list'; memories: CommonMemoryAiItem[]; total: number; offset: number; nextOffset?: number; usage: { global: number }; session?: { id: string; usage: number }; limits: { item: number; scope: number }; autoSave: boolean; currentProjectId?: string }
  | { ok: true; kind: 'list-log'; entries: CommonMemoryAiLogEntry[]; total: number; offset: number; nextOffset?: number };

/** Call narrow service-supplied arrow functions on demand. */
export interface CommonMemoryDeps {
  /** Shared memory tables (store.commonMemory). */
  tables: CommonMemoryTables;
  /** Conversation lookup (sessions.get). */
  session(id: string): Session | undefined;
  /** Project registration check (projects.has). */
  hasProject(id: string): boolean;
  /** Iterate registered projects via projects.values for IDs and names only. */
  projectList(): Iterable<Pick<Project, 'id' | 'name'>>;
  /** Current settings.commonMemoryAutoSave value. */
  autoSave(): AppSettings['commonMemoryAutoSave'];
  /** Save a modified copy of current settings before replacing memory. Preserve memory on failure. */
  commitSettings(edit: (draft: Pick<AppSettings, 'commonMemoryAutoSave'>) => void): void;
  /** Whether unsavedCandidates or pendingResults still holds this request's result. */
  resultUnsaved(sessionId: string, turnId: string): boolean;
  /** Increment memoryStamp and call changed. */
  /** edge indicates an expiration boundary change without a write. Only older windows and phones refetch. */
  memoryChanged(edge?: boolean): void;
  /** Append one rule to workspace AGENTS.md or CLAUDE.md via candidate-rule.ts. */
  appendRule(folderPath: string, text: string): Promise<CandidateRuleResult>;
}

/** Compute expired for memories returned by listings and changes. */
function markExpired(memory: CommonMemory, now = Date.now()): CommonMemory & { expired: boolean } {
  return { ...memory, expired: isExpired(memory.expiresAt, now) };
}

const SIMILAR_CLIP = 120;
/** Cache comparison memories once per scope during a candidate listing. */
type SimilarPool = Map<string, ReturnType<typeof memoryComparison>>;
/** Cache character counts per scope and owner during lookup or autosave. Invalidate only the saved scope. */
type UsagePool = Map<string, number>;
/** Use the project at candidate creation or the conversation owning its request as the scope owner. */
const candidateOwner = (sessionId: string, candidate: Pick<MemoryCandidate, 'scope' | 'projectId'>): string | undefined =>
  candidate.scope === 'session' ? sessionId : candidate.scope === 'project' ? candidate.projectId : undefined;
/** UsagePool key for scoped character counts, shared with autosave. */
export const candidateUsageKey = (sessionId: string, candidate: Pick<MemoryCandidate, 'scope' | 'projectId'>): string => `${candidate.scope}:${candidateOwner(sessionId, candidate) ?? ''}`;

/** Return the last expiry of identical memories when the candidate becomes eligible again, or undefined if any never expire. */
function lastEnd(rows: CommonMemory[]): string | undefined {
  let last: string | undefined;
  for (const row of rows) { if (!row.expiresAt) return undefined; if (!last || Date.parse(row.expiresAt) > Date.parse(last)) last = row.expiresAt; }
  return last;
}

/** Earlier of the defined expiration times. */
const earlier = (a: string | undefined, b: string | undefined): string | undefined => !a ? b : !b ? a : Date.parse(b) < Date.parse(a) ? b : a;

/** One existing memory on a similar topic, limited to 120 characters. */
function similarOf(found: CommonMemory): MemoryCandidateView['similar'] {
  const chars = [...found.text];
  return { id: found.id, scope: found.scope, text: chars.length > SIMILAR_CLIP ? `${chars.slice(0, SIMILAR_CLIP).join('')}…` : found.text,
    ...(found.scope === 'session' && found.sessionId ? { ownerSessionId: found.sessionId } : {}) };
}

export function createCommonMemoryRequests(deps: CommonMemoryDeps) {
  /** Lock candidate keys from rule file write through decision recording to prevent concurrent save, dismissal or undo. */
  const ruleWriting = new Set<string>();
  function candidateBlocked(session: Session, turn: Turn): MemoryCandidateView['blocked'] {
    if (deps.resultUnsaved(session.id, turn.id) || turn.persistenceError) return 'unsaved-result';
    if (session.temporary) return 'temporary';
    if (session.memoryOff) return 'session-off';
    return undefined;
  }

  /** Current candidate state with decisions read from storage. */
  function candidateView(session: Session, turn: Turn, candidate: MemoryCandidate, decision: MemoryDecision | undefined, similarPool?: SimilarPool, usagePool?: UsagePool): MemoryCandidateView {
    const blocked = candidateBlocked(session, turn);
    const base = { turnId: turn.id, key: candidate.key, ...(blocked ? { blocked } : {}) };
    if (decision?.state === 'saved' && decision.how === 'rules') {
      // Show the actual rule on the card if edited before saving.
      const edited = decision.text !== undefined && normalizeMemoryText(decision.text) !== normalizeMemoryText(candidate.text);
      return { ...base, state: 'saved', how: 'rules', undoable: false, ...(edited ? { shownText: decision.text, edited: 'at-save' as const } : {}) };
    }
    if (decision?.state === 'saved') {
      const current = decision.memoryId ? deps.tables.get(decision.memoryId) : undefined;
      // Include changed text and time when it differs from the proposal. Compare saved text because scope moves also increment revisions.
      let shown: Pick<MemoryCandidateView, 'shownText' | 'edited'> = {};
      if (current && normalizeMemoryText(current.text) !== normalizeMemoryText(candidate.text)) {
        const savedText = decision.rev !== undefined ? deps.tables.revisionText(current.id, decision.rev)?.text : undefined;
        const later = savedText !== undefined && normalizeMemoryText(savedText) !== normalizeMemoryText(current.text);
        shown = { shownText: current.text, edited: later ? 'later' : 'at-save' };
      }
      return { ...base, state: 'saved', ...(decision.memoryId ? { memoryId: decision.memoryId } : {}), ...(decision.rev !== undefined ? { rev: decision.rev } : {}),
        how: decision.how, undoable: decision.how === 'auto' && Boolean(current) && current!.rev === decision.rev, ...(current ? {} : { removed: true as const }), ...shown,
        ...(current && isExpired(current.expiresAt, Date.now()) ? { expired: true as const } : current?.expiresAt ? { changesAt: current.expiresAt } : {}),
        ...(current?.scope === 'session' && current.sessionId ? { ownerSessionId: current.sessionId } : {}) };
    }
    if (decision) return { ...base, state: 'dismissed' };
    // Show expired candidates as expired only and block saving. Skip duplicate and similarity checks to avoid suggesting surviving memories.
    if (isExpired(candidate.expiresAt, Date.now())) return { ...base, state: 'pending', expired: true };
    // Rule candidates can still go to files despite identical memories. Check duplicates at save time when missing files require a memory fallback.
    // With similarPool, read active memories once per scope for both duplicate and similarity checks.
    const owner = ownerOfCandidate(session, candidate);
    let found: CommonMemory | undefined;
    if (!candidate.rule && similarPool) {
      const key = candidateUsageKey(session.id, candidate);
      let comparison = similarPool.get(key);
      if (!comparison) {
        comparison = memoryComparison(deps.tables.listComparable(candidate.scope, owner), candidate.scope, owner);
        similarPool.set(key, comparison);
      }
      const text = normalizeMemoryText(candidate.text);
      const same = comparison.same.get(text);
      if (same) {
        // Duplicate status changes when all matches expire or the candidate expires, whichever comes first.
        const until = earlier(lastEnd(same), candidate.expiresAt);
        return { ...base, state: 'duplicate', ...(until ? { changesAt: until } : {}) };
      }
      found = comparison.similar(text);
    } else if (!candidate.rule && deps.tables.findSame(candidate.scope, owner, candidate.text)) return { ...base, state: 'duplicate', ...(candidate.expiresAt ? { changesAt: candidate.expiresAt } : {}) };
    const view: MemoryCandidateView = { ...base, state: 'pending', ...(candidate.expiresAt ? { changesAt: candidate.expiresAt } : {}) };
    if (found) {
      view.similar = similarOf(found);
      // Use the earlier changesAt so the card refreshes and removes a similar memory if it expires first.
      const similarEnd = found.expiresAt;
      if (similarEnd && (!view.changesAt || Date.parse(similarEnd) < Date.parse(view.changesAt))) view.changesAt = similarEnd;
    }
    if (deps.autoSave() && !blocked) {
      const skipped = autoSkip(session, candidate, usagePool);
      if (skipped) view.autoSkipped = skipped;
      // Expiry can lower scoped usage. Query the next boundary once for limit-blocked candidates so cards refresh then.
      if (skipped === 'limit') view.changesAt = earlier(view.changesAt, deps.tables.nextExpiry());
    }
    return view;
  }

  function ownerOfCandidate(session: Session, candidate: Pick<MemoryCandidate, 'scope' | 'projectId'>): string | undefined {
    return candidateOwner(session.id, candidate);
  }

  /** Reason to skip autosave, if any. */
  function autoSkip(session: Session, candidate: MemoryCandidate, usagePool?: UsagePool): MemoryCandidateView['autoSkipped'] {
    if (candidate.sensitive) return 'sensitive';
    if (candidate.scope === 'project' && (!candidate.projectId || !deps.hasProject(candidate.projectId))) return 'scope';
    const owner = ownerOfCandidate(session, candidate);
    const key = candidateUsageKey(session.id, candidate);
    let used = usagePool?.get(key);
    if (used === undefined) { used = deps.tables.usage(candidate.scope, owner); usagePool?.set(key, used); } // usage already excludes expired memories
    const chars = memoryChars(candidate.text);
    if (chars > COMMON_MEMORY_LIMITS.item || used + chars > COMMON_MEMORY_LIMITS.scope) return 'limit';
    return undefined;
  }

  /** Validate shape, scope, limits and revision here. store.commonMemory persists changes in one transaction. */
  async function commonMemory(value: unknown): Promise<CommonMemoryResult | CommonMemoryAiResult> {
    const result = await commonMemoryRun(value);
    // Increment the snapshot counter on changes to refresh candidate states and the panel.
    if (result.ok && result.kind === 'changed') deps.memoryChanged();
    return result;
  }

  async function commonMemoryRun(value: unknown): Promise<CommonMemoryResult | CommonMemoryAiResult> {
    const fail = (code: 'invalid' | 'not-found' | 'blocked', error: string, errorI18n?: WireText): CommonMemoryResult => ({ ok: false, code, error, ...(errorI18n ? { errorI18n } : {}) });
    const action = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
    const tables = deps.tables;
    const isId = (v: unknown): v is string => typeof v === 'string' && identifier.test(v);
    const isRev = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
    const scopeOf = (v: unknown): 'global' | 'project' | 'session' | undefined => (v === 'global' || v === 'project' || v === 'session' ? v : undefined);
    const textOf = (v: unknown): string | undefined => (typeof v === 'string' && v.length <= 20_000 ? normalizeMemoryText(v) : undefined);
    const failed = (result: { ok: false; code: string; error: string; errorI18n?: WireText; current?: CommonMemory; usage?: number }): CommonMemoryResult =>
      ({ ok: false, code: result.code as 'stale' | 'limit' | 'not-found' | 'invalid', error: result.error, ...(result.errorI18n ? { errorI18n: result.errorI18n } : {}), ...(result.current ? { current: result.current } : {}),
        ...(result.usage !== undefined ? { usage: result.usage } : {}) });
    /** Require a valid ID for an existing, non-temporary conversation before writing conversation memory. */
    const sessionOwner = (v: unknown): { sessionId: string } | CommonMemoryResult => {
      if (!isId(v) || !deps.session(v)) return { ok: false, code: 'not-found', error: /* i18n-keep: Fallback for older clients without errorI18n */ '그 대화를 찾을 수 없어.', errorI18n: wire('wireWork.memory.sessionNotFound') };
      if (deps.session(v)!.temporary) return { ok: false, code: 'blocked', error: /* i18n-keep: Fallback for older clients without errorI18n */ '임시 대화는 기억을 쓰지 않아.', errorI18n: wire('wireWork.memory.sessionTemporary') };
      return { sessionId: v };
    };
    const sensitiveStop = (text: string, confirmed: unknown): CommonMemoryResult | undefined => {
      const reason = sensitiveReason(text);
      return reason && confirmed !== true ? { ok: false, code: 'sensitive', error: /* i18n-keep: Fallback for older clients without errorI18n */ '민감한 정보처럼 보여. 기억은 매 요청 엔진에 실려 모델 공급자에게 가.', errorI18n: wire('wireWork.memory.sensitive'), sensitive: reason } : undefined;
    };
    /** Omitted expiry yields undefined, null clears it and strings normalize to UTC ISO. Reject invalid or past times. */
    const expiryOf = (v: unknown): { expiresAt: string | null | undefined } | CommonMemoryResult => {
      if (v === undefined || v === null) return { expiresAt: v };
      const parsed = typeof v === 'string' ? parseExpiry(v) : undefined;
      if (!parsed) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '끝나는 시각을 확인해 줘.', wire('wireWork.memory.badExpiresAt'));
      if (isExpired(parsed, Date.now())) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '끝나는 시각이 이미 지났어. 앞으로의 시각을 골라 줘.', wire('wireWork.memory.expiresPast'));
      return { expiresAt: parsed };
    };
    const kind = action.kind as CommonMemoryAction['kind'];
    if (kind === 'list') {
      let currentProjectId: string | undefined;
      let current: Session | undefined;
      if (action.sessionId !== undefined) {
        if (!isId(action.sessionId)) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '대화 번호를 확인해 줘.', wire('wireWork.memory.badSessionId'));
        current = deps.session(action.sessionId);
        const owner = current?.projectId;
        if (owner && deps.hasProject(owner)) currentProjectId = owner;
      }
      const own = current && !current.temporary ? tables.listSession(current.id) : undefined;
      // Mark expired rows and exclude them from usage. Evaluate once per request and count from those same rows.
      const at = Date.now();
      const memories = (own ? [...tables.list(), ...own] : tables.list()).map(item => markExpired(item, at));
      const usage: { global: number; projects: Record<string, number> } = { global: 0, projects: {} };
      let sessionTotal = 0;
      for (const item of memories) {
        if (item.expired) continue;
        if (item.scope === 'global') usage.global += memoryChars(item.text);
        else if (item.scope === 'project' && item.projectId) usage.projects[item.projectId] = (usage.projects[item.projectId] ?? 0) + memoryChars(item.text);
        else if (item.scope === 'session' && item.sessionId === current?.id) sessionTotal += memoryChars(item.text);
      }
      const sessionUsage = current && own ? { session: { id: current.id, usage: sessionTotal } } : {};
      const limits = { item: COMMON_MEMORY_LIMITS.item, scope: COMMON_MEMORY_LIMITS.scope };
      // Read the import ledger once for UI and AI only when imported memories are present.
      const importedIds = new Set(memories.filter(item => item.how === 'imported').map(item => item.id));
      const origins = importedIds.size ? tables.origins(importedIds) : undefined;
      if (action.forAi === true) {
        // Resolve project names in one pass for AI and omit full projects and usage.projects to fit the result limit.
        const names = new Map<string, string>();
        for (const project of deps.projectList()) names.set(project.id, project.name);
        const items: CommonMemoryAiItem[] = memories.map(item => {
          const projectName = item.scope === 'project' && item.projectId ? names.get(item.projectId) : undefined;
          const found = origins?.get(item.id);
          const origin: CommonMemoryAiItem['origin'] | undefined = found ? { ...(found.tool ? { tool: found.tool } : {}), ...(found.app ? { app: found.app } : {}), ...(found.display ? { display: found.display } : {}) } : undefined;
          return { id: item.id, scope: item.scope, ...(item.projectId ? { projectId: item.projectId } : {}), ...(item.sessionId ? { sessionId: item.sessionId } : {}),
            text: item.text, rev: item.rev, updatedAt: item.updatedAt, how: item.how, ...(item.expiresAt ? { expiresAt: item.expiresAt } : {}), expired: item.expired, ...(projectName !== undefined ? { projectName } : {}), ...(origin && Object.keys(origin).length ? { origin } : {}) };
        });
        const page = pageOf(items, offsetOf(action.offset), (item, chars) => ({ ...item, text: clipChars(item.text, chars) }));
        return { ok: true, kind: 'list', memories: page.items, total: page.total, offset: page.offset, ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}),
          usage: { global: usage.global }, ...sessionUsage, limits, autoSave: deps.autoSave() === true, ...(currentProjectId ? { currentProjectId } : {}) };
      }
      const projects = [...deps.projectList()].map(project => ({ id: project.id, name: project.name, registered: true }));
      for (const id of tables.projectIdsWithMemory()) if (!deps.hasProject(id)) projects.push({ id, name: '', registered: false });
      return { ok: true, kind: 'list', memories, projects, usage, ...sessionUsage, now: at,
        limits, autoSave: deps.autoSave() === true, ...(currentProjectId ? { currentProjectId } : {}), ...(origins && origins.size ? { origins: Object.fromEntries(origins) } : {}) };
    }
    if (kind === 'list-log') {
      const limit = action.limit === undefined ? 200 : action.limit;
      if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 5000) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '내역 개수를 확인해 줘.', wire('wireWork.memory.badLimit'));
      if (action.forAi === true) {
        // Page the latest limit history entries for AI and omit source.
        const entries: CommonMemoryAiLogEntry[] = tables.logs(limit).map(entry => { const item: CommonMemoryAiLogEntry = { ...entry }; delete item.source; return item; });
        const page = pageOf(entries, offsetOf(action.offset), (item, chars) => (item.text === undefined ? item : { ...item, text: clipChars(item.text, chars) }));
        return { ok: true, kind: 'list-log', entries: page.items, total: page.total, offset: page.offset, ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}) };
      }
      return { ok: true, kind: 'list-log', entries: tables.logs(limit) };
    }
    if (kind === 'read-revisions') {
      if (!Array.isArray(action.items) || action.items.length > 500) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '읽을 버전 목록을 확인해 줘.', wire('wireWork.memory.badItems'));
      const items = [];
      for (const item of action.items as Array<Record<string, unknown>>) {
        if (!item || !isId(item.id) || !isRev(item.rev)) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '읽을 버전 목록을 확인해 줘.', wire('wireWork.memory.badItems'));
        items.push(tables.revision(item.id, item.rev));
      }
      return { ok: true, kind: 'read-revisions', items };
    }
    if (kind === 'list-candidates') {
      if (!isId(action.sessionId)) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '대화 번호를 확인해 줘.', wire('wireWork.memory.badSessionId'));
      const session = deps.session(action.sessionId);
      if (!session) return fail('not-found', /* i18n-keep: Fallback for older clients without errorI18n */ '대화를 찾을 수 없어.', wire('wireWork.memory.sessionNotFound'));
      if (action.turnIds !== undefined && (!Array.isArray(action.turnIds) || action.turnIds.length > CANDIDATE_TURNS_MAX || !action.turnIds.every(isId))) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '대화 번호를 확인해 줘.', wire('wireWork.memory.badSessionId'));
      // Scan newest first until all selected turns are found. Recent candidates rarely require scanning the entire conversation.
      const only = action.turnIds ? new Set(action.turnIds) : undefined;
      let turns: Turn[];
      if (!only) turns = session.turns.filter(turn => turn.memoryCandidates?.length);
      else {
        turns = [];
        for (let at = session.turns.length - 1, left = only.size; at >= 0 && left > 0; at -= 1) {
          const turn = session.turns[at];
          if (!only.has(turn.id)) continue;
          left -= 1;
          if (turn.memoryCandidates?.length) turns.unshift(turn);
        }
      }
      const decisions = tables.decisionsFor(turns.map(turn => turn.id));
      const pool: SimilarPool = new Map();
      const usage: UsagePool = new Map();
      // Older clients refresh only on boundary counter changes. Track visible pending expiries and advance the counter for earlier boundaries to reset timers without refreshing newer clients.
      let earliest = false;
      const items = turns.flatMap(turn => turn.memoryCandidates!.map(candidate => {
        const view = candidateView(session, turn, candidate, decisions.get(`${turn.id}:${candidate.key}`), pool, usage);
        if ((view.state === 'pending' || view.state === 'duplicate') && !view.expired && tables.noteCandidateExpiry(candidate.expiresAt)) earliest = true;
        return view;
      }));
      if (earliest) deps.memoryChanged(true);
      return { ok: true, kind: 'list-candidates', now: Date.now(), items };
    }
    if (kind === 'add') {
      const scope = scopeOf(action.scope);
      const text = textOf(action.text);
      if (!scope || !text) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '기억할 글과 범위를 확인해 줘.', wire('wireWork.memory.badTextScope'));
      if (scope === 'project' && (!isId(action.projectId) || !deps.hasProject(action.projectId))) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '등록한 프로젝트가 아니야.', wire('wireWork.memory.projectNotRegistered'));
      const owner = scope === 'session' ? sessionOwner(action.sessionId) : undefined;
      if (owner && !('sessionId' in owner)) return owner;
      const stop = sensitiveStop(text, action.confirmSensitive);
      if (stop) return stop;
      const expiry = expiryOf(action.expiresAt);
      if ('ok' in expiry) return expiry;
      const written = tables.add({ scope, ...(scope === 'project' ? { projectId: action.projectId as string } : {}), ...(owner && 'sessionId' in owner ? { sessionId: owner.sessionId } : {}), text, how: 'manual',
        ...(action.forAi === true && action.aiSource && typeof action.aiSource === 'object' && 'sessionId' in action.aiSource && typeof action.aiSource.sessionId === 'string'
          ? { source: { sessionId: action.aiSource.sessionId, turnId: 'turnId' in action.aiSource && typeof action.aiSource.turnId === 'string' ? action.aiSource.turnId : undefined } } : {}),
        ...(expiry.expiresAt ? { expiresAt: expiry.expiresAt } : {}) });
      return written.ok ? { ok: true, kind: 'changed', memory: markExpired(written.memory) } : failed(written);
    }
    // Older clients may edit, move or delete expired rows as active. With gateway liveOnly, report missing to force a refresh.
    if ((kind === 'edit' || kind === 'move' || kind === 'delete') && action.liveOnly === true && isId(action.id) && isExpired(tables.get(action.id)?.expiresAt, Date.now())) {
      return fail('not-found', /* i18n-keep: Fallback for older clients without errorI18n */ '그 기억은 이미 지워졌어.', wire('wireWork.memory.gone'));
    }
    if (kind === 'edit') {
      const text = textOf(action.text);
      if (!isId(action.id) || !isRev(action.rev) || !text) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '고칠 기억과 글을 확인해 줘.', wire('wireWork.memory.badEdit'));
      const stop = sensitiveStop(text, action.confirmSensitive);
      if (stop) return stop;
      const expiry = expiryOf(action.expiresAt);
      if ('ok' in expiry) return expiry;
      const written = tables.edit(action.id, action.rev, text, expiry.expiresAt);
      return written.ok ? { ok: true, kind: 'changed', memory: markExpired(written.memory) } : failed(written);
    }
    if (kind === 'expire') {
      if (!isId(action.id) || !isRev(action.rev)) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '끝낼 기억을 확인해 줘.', wire('wireWork.memory.badExpire'));
      const written = tables.expire(action.id, action.rev);
      return written.ok ? { ok: true, kind: 'changed', memory: markExpired(written.memory) } : failed(written);
    }
    if (kind === 'extend') {
      // Require explicit expiry. Null clears it.
      if (!isId(action.id) || !isRev(action.rev) || action.expiresAt === undefined) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '연장할 기억과 끝나는 시각을 확인해 줘.', wire('wireWork.memory.badExtend'));
      const expiry = expiryOf(action.expiresAt);
      if ('ok' in expiry) return expiry;
      const written = tables.extend(action.id, action.rev, expiry.expiresAt ?? null);
      return written.ok ? { ok: true, kind: 'changed', memory: markExpired(written.memory) } : failed(written);
    }
    if (kind === 'move') {
      const scope = scopeOf(action.scope);
      if (!isId(action.id) || !isRev(action.rev) || !scope) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '옮길 기억과 범위를 확인해 줘.', wire('wireWork.memory.badMove'));
      if (scope === 'project' && (!isId(action.projectId) || !deps.hasProject(action.projectId))) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '등록한 프로젝트가 아니야.', wire('wireWork.memory.projectNotRegistered'));
      const owner = scope === 'session' ? sessionOwner(action.sessionId) : undefined;
      if (owner && !('sessionId' in owner)) return owner;
      const written = tables.move(action.id, action.rev, scope, scope === 'project' ? action.projectId as string : owner && 'sessionId' in owner ? owner.sessionId : undefined);
      return written.ok ? { ok: true, kind: 'changed', memory: markExpired(written.memory) } : failed(written);
    }
    if (kind === 'delete') {
      if (!isId(action.id) || !isRev(action.rev)) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '지울 기억을 확인해 줘.', wire('wireWork.memory.badDelete'));
      const removed = tables.remove(action.id, action.rev);
      return removed.ok ? { ok: true, kind: 'changed', removedId: removed.removedId } : failed(removed);
    }
    if (kind === 'set-auto-save') {
      if (typeof action.on !== 'boolean') return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '자동 저장 값을 확인해 줘.', wire('wireWork.memory.badAutoSave'));
      deps.commitSettings(next => { if (action.on) next.commonMemoryAutoSave = true; else delete next.commonMemoryAutoSave; });
      return { ok: true, kind: 'changed' };
    }
    if (kind === 'candidate-save' || kind === 'candidate-dismiss' || kind === 'candidate-undo') {
      if (!isId(action.sessionId) || !isId(action.turnId) || typeof action.key !== 'string') return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '후보를 확인해 줘.', wire('wireWork.memory.badCandidate'));
      const session = deps.session(action.sessionId);
      const turn = session?.turns.find(item => item.id === action.turnId);
      const candidate = turn?.memoryCandidates?.find(item => item.key === action.key);
      if (!session || !turn || !candidate) return fail('not-found', /* i18n-keep: Fallback for older clients without errorI18n */ '그 기억 후보를 찾을 수 없어.', wire('wireWork.memory.candidateNotFound'));
      const blocked = candidateBlocked(session, turn);
      // Allow dismissal and undo with memory disabled. Block all actions in temporary conversations or before result persistence.
      if (blocked && (kind === 'candidate-save' || blocked !== 'session-off')) {
        return blocked === 'temporary' ? fail('blocked', /* i18n-keep: Fallback for older clients without errorI18n */ '임시 대화는 기억을 쓰지 않아.', wire('wireWork.memory.sessionTemporary'))
          : blocked === 'session-off' ? fail('blocked', /* i18n-keep: Fallback for older clients without errorI18n */ '이 대화는 공통 기억을 꺼 뒀어.', wire('wireWork.memory.sessionOff'))
          : fail('blocked', /* i18n-keep: Fallback for older clients without errorI18n */ '이 요청의 결과 저장이 끝나지 않았어. 저장을 다시 시도한 뒤에 해 줘.', wire('wireWork.memory.resultUnsaved'));
      }
      const candidateKey = `${turn.id}:${candidate.key}`;
      if (ruleWriting.has(candidateKey)) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '이미 처리한 후보야.', wire('wireWork.memory.candidateDecided'));
      if (kind === 'candidate-dismiss') {
        const dismissed = tables.dismissCandidate(turn.id, candidate.key);
        return dismissed.created || dismissed.decision.state === 'dismissed' ? { ok: true, kind: 'changed' } : fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '이미 기억에 저장한 후보야.', wire('wireWork.memory.candidateAlreadySaved'));
      }
      if (kind === 'candidate-undo') {
        const undone = tables.undoCandidate(turn.id, candidate.key);
        if (undone.ok) return { ok: true, kind: 'changed', removedId: undone.removedId };
        if (undone.code === 'stale') return { ok: false, code: 'stale', error: /* i18n-keep: Fallback for older clients without errorI18n */ '그 사이에 기억이 바뀌었어. 되돌리지 않았어.', errorI18n: wire('wireWork.memory.undoStale'), ...(undone.current ? { current: undone.current } : {}) };
        return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '되돌릴 수 있는 자동 저장이 아니야.', wire('wireWork.memory.notUndoable'));
      }
      // Before writing files or tables, reject expired candidates regardless of overrides and separately validate new expiry values (null clears).
      if (isExpired(candidate.expiresAt, Date.now())) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '끝나는 시각이 이미 지났어. 앞으로의 시각을 골라 줘.', wire('wireWork.memory.expiresPast'));
      const requested = action.expiresAt === undefined ? undefined : expiryOf(action.expiresAt);
      if (requested && 'ok' in requested) return requested;
      // Omission inherits candidate expiry and null clears it. Rule files cannot represent expiry, so reject candidate or requested times, including empty strings.
      const wantedExpiry = requested === undefined ? candidate.expiresAt : requested.expiresAt ?? undefined;
      if (action.rules === true && (candidate.expiresAt || (action.expiresAt !== undefined && action.expiresAt !== null))) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '끝나는 시각이 있는 기억은 규칙 파일에 넣을 수 없어. 기억으로 저장해 줘.', wire('wireWork.memory.ruleNoExpiry'));
      // Append project rules to workspace AGENTS.md or CLAUDE.md. If neither exists, save project memory without creating files.
      let noRuleFile = false;
      if (action.rules === true) {
        const ruleText = action.text === undefined ? candidate.text : textOf(action.text);
        if (!ruleText) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '기억할 글과 범위를 확인해 줘.', wire('wireWork.memory.badTextScope'));
        if (tables.decision(turn.id, candidate.key)) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '이미 처리한 후보야.', wire('wireWork.memory.candidateDecided'));
        const stopped = sensitiveStop(ruleText, action.confirmSensitive);
        if (stopped) return stopped;
        ruleWriting.add(candidateKey);
        try {
          const written = await deps.appendRule(session.projectPath, ruleText);
          if (!written.ok) return { ok: false, code: written.code, error: written.error, errorI18n: written.errorI18n };
          if (written.file) {
            if (!tables.saveRuleCandidate(turn.id, candidate.key, ruleText).ok) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '이미 처리한 후보야.', wire('wireWork.memory.candidateDecided'));
            return { ok: true, kind: 'changed' };
          }
        } finally { ruleWriting.delete(candidateKey); }
        noRuleFile = true;
      }
      const scope = noRuleFile ? 'project' : scopeOf(action.scope);
      const text = action.text === undefined ? candidate.text : textOf(action.text);
      if (!scope || !text) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '기억할 글과 범위를 확인해 줘.', wire('wireWork.memory.badTextScope'));
      // Require the candidate's original project to remain registered. Ignore later conversation moves.
      if (scope === 'project' && (!candidate.projectId || !deps.hasProject(candidate.projectId))) {
        return candidate.projectId ? fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '그 프로젝트는 이제 등록돼 있지 않아.', wire('wireWork.memory.projectUnregistered'))
          : fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '등록한 프로젝트의 대화가 아니라 프로젝트로 저장할 수 없어. 전역으로 저장해 줘.', wire('wireWork.memory.projectNeedsGlobal'));
      }
      const decided = tables.decision(turn.id, candidate.key);
      if (decided) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '이미 처리한 후보야.', wire('wireWork.memory.candidateDecided'));
      const stop = sensitiveStop(text, action.confirmSensitive);
      if (stop) return stop;
      // The requesting conversation owns conversation memory. blocked already excludes temporary conversations.
      const projectId = scope === 'project' ? candidate.projectId : undefined;
      const ownerId = scope === 'session' ? session.id : projectId;
      if (tables.findSame(scope, ownerId, text)) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '이미 있는 기억이야.', wire('wireWork.memory.alreadyExists'));
      const saved = tables.saveCandidate(turn.id, candidate.key, { scope, ...(projectId ? { projectId } : {}), ...(scope === 'session' ? { sessionId: session.id } : {}), text, how: 'candidate',
        source: { sessionId: session.id, turnId: turn.id }, ...(wantedExpiry ? { expiresAt: wantedExpiry } : {}) }, candidate.expiresAt);
      if (saved.ok) return { ok: true, kind: 'changed', memory: markExpired(saved.memory) };
      if (saved.code === 'expired') return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '끝나는 시각이 이미 지났어. 앞으로의 시각을 골라 줘.', wire('wireWork.memory.expiresPast'));
      return saved.code === 'limit' ? { ok: false, code: 'limit', error: saved.error, errorI18n: saved.errorI18n, usage: saved.usage } : fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '이미 처리한 후보야.', wire('wireWork.memory.candidateDecided'));
    }
    return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '공통 기억 요청을 확인할 수 없어.', wire('wireWork.memory.badRequest'));
  }

  return { candidateBlocked, candidateView, commonMemory };
}

export type CommonMemoryRequests = ReturnType<typeof createCommonMemoryRequests>;

export type CommonMemoryKind = 'common-memory';

/** Handlers by kind preserve runtime.ts arguments and returns. The runtime awaits promises. */
export function commonMemoryHandlers(x: CommonMemoryRequests): DomainHandlers<CommonMemoryKind> {
  return {
    'common-memory': request => x.commonMemory(request.action),
  };
}
