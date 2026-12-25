// Shared memory requests.
// Access service state only through narrow deps callbacks. The runtime dispatches via commonMemoryHandlers.
import type { Session, CommonMemoryResult, CommonMemory, CommonMemoryAction, CommonMemoryLogEntry, Project } from '../../shared/contracts';
import type { CommonMemoryTables, MemoryEdit } from '../common-memory-store';
import type { CommonMemoryOrigin } from '../../shared/common-memory-types';
import { ENGINE_IDS, type EngineId } from '../../shared/contracts';
import { COMMON_RULE_TITLE_LIMIT } from '../../shared/rules-types';
import type { RuleRequests } from './rules';
import { normalizeMemoryText, memoryChars, COMMON_MEMORY_LIMITS, SHORT_MEMORY_LIMIT, sensitiveReason } from '../../shared/common-memory';
import { wire, type WireText } from '../../shared/i18n/wire';
import { identifier } from './common';
import type { DomainHandlers } from './types';
import { clipChars, offsetOf, pageOf } from './ai-result';
import { isExpired, parseExpiry } from '../expiry';
import { memoryWriteStop } from '../memory-consent';

/** AI items omit source and createdAt and include projectName for registered projects. */
type CommonMemoryAiItem = Omit<CommonMemory, 'source' | 'createdAt'> & { projectName?: string; /** Imported items only. One line identifying the tool, app and display path without content. */ origin?: Omit<CommonMemoryOrigin, 'at'> };
type CommonMemoryAiLogEntry = Omit<CommonMemoryLogEntry, 'source'> & { source?: CommonMemoryLogEntry['source'] };
/** Page AI lists within the result limit while preserving CommonMemoryResult for the UI. */
type CommonMemoryAiResult =
  | { ok: true; kind: 'list'; memories: CommonMemoryAiItem[]; total: number; offset: number; nextOffset?: number; usage: { global: number }; session?: { id: string; usage: number }; limits: { item: number; scope: number }; currentProjectId?: string }
  | { ok: true; kind: 'list-log'; entries: CommonMemoryAiLogEntry[]; total: number; offset: number; nextOffset?: number };

/** Call narrow service-supplied arrow functions on demand. */
export interface CommonMemoryDeps {
  /** Shared memory tables (store.commonMemory). */
  tables: CommonMemoryTables;
  /** Hides engines the user is not signed in to and tells the rule list about changed rules. */
  rules: Pick<RuleRequests, 'memoryView' | 'ruleEdited'>;
  /** Conversation lookup (sessions.get). */
  session(id: string): Session | undefined;
  /** Project registration check (projects.has). */
  hasProject(id: string): boolean;
  /** Iterate registered projects via projects.values for IDs and names only. */
  projectList(): Iterable<Pick<Project, 'id' | 'name'>>;
  /** Increment memoryStamp and call changed. */
  memoryChanged(): void;
}

/** Compute expired for memories returned by listings and changes. */
function markExpired(memory: CommonMemory, now = Date.now()): CommonMemory & { expired: boolean } {
  return { ...memory, expired: isExpired(memory.expiresAt, now) };
}

export function createCommonMemoryRequests(deps: CommonMemoryDeps) {
  /** Validate shape, scope, limits and revision here. store.commonMemory persists changes in one transaction. */
  async function commonMemory(value: unknown): Promise<CommonMemoryResult | CommonMemoryAiResult> {
    // Changes return a memory without place or delete it, so read the place first.
    const id = (value as { id?: unknown } | null | undefined)?.id;
    const place = typeof id === 'string' ? deps.tables.get(id)?.place : undefined;
    const result = await commonMemoryRun(value);
    if (place && result.ok && result.kind === 'changed') {
      deps.rules.ruleEdited(place);
      // A move can put a rule in the other rule list, whose open screens must refresh too.
      const now = deps.tables.get(id as string)?.place;
      if (now && now !== place) deps.rules.ruleEdited(now);
    }
    // Increment the snapshot counter on changes to refresh saved lines and the panel.
    if (result.ok && result.kind === 'changed') deps.memoryChanged();
    return result;
  }

  async function commonMemoryRun(value: unknown): Promise<CommonMemoryResult | CommonMemoryAiResult> {
    const fail = (code: 'invalid' | 'not-found' | 'blocked', error: string, errorI18n?: WireText): CommonMemoryResult => ({ ok: false, code, error, ...(errorI18n ? { errorI18n } : {}) });
    const action = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
    const tables = deps.tables;
    const view = deps.rules.memoryView();
    const itemLimit = action.forAi === true ? SHORT_MEMORY_LIMIT : COMMON_MEMORY_LIMITS.item;
    const isId = (v: unknown): v is string => typeof v === 'string' && identifier.test(v);
    const isRev = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
    const scopeOf = (v: unknown): 'global' | 'project' | 'session' | undefined => (v === 'global' || v === 'project' || v === 'session' ? v : undefined);
    const textOf = (v: unknown): string | undefined => (typeof v === 'string' && v.length <= 2 * COMMON_MEMORY_LIMITS.item ? normalizeMemoryText(v) : undefined);
    const failed = (result: { ok: false; code: string; error: string; errorI18n?: WireText; current?: CommonMemory; usage?: number }): CommonMemoryResult =>
      ({ ok: false, code: result.code as 'stale' | 'limit' | 'not-found' | 'invalid', error: result.error, ...(result.errorI18n ? { errorI18n: result.errorI18n } : {}), ...(result.current ? { current: view.show(result.current) } : {}),
        ...(result.usage !== undefined ? { usage: result.usage } : {}) });
    /** Require a valid ID for an existing, non-temporary conversation before writing conversation memory. */
    const sessionOwner = (v: unknown): { sessionId: string } | CommonMemoryResult => {
      if (!isId(v) || !deps.session(v)) return { ok: false, code: 'not-found', error: /* i18n-keep: Fallback for older clients without errorI18n */ '그 대화를 찾을 수 없어.', errorI18n: wire('wireWork.memory.sessionNotFound') };
      if (deps.session(v)!.temporary) return { ok: false, code: 'blocked', error: /* i18n-keep: Fallback for older clients without errorI18n */ '임시 대화는 기억을 쓰지 않아.', errorI18n: wire('wireWork.memory.sessionTemporary') };
      return { sessionId: v };
    };
    const sensitiveStop = (text: string): CommonMemoryResult | undefined => {
      const reason = sensitiveReason(text);
      // Only a person can confirm sensitive text, so ignore a confirmation written by the model.
      return reason && (action.forAi === true || action.confirmSensitive !== true) ? { ok: false, code: 'sensitive', error: /* i18n-keep: Fallback for older clients without errorI18n */ '민감한 정보처럼 보여. 기억은 매 요청 엔진에 실려 모델 공급자에게 가.', errorI18n: wire('wireWork.memory.sensitive'), sensitive: reason } : undefined;
    };
    /** An AI may write memory only while a person is speaking in a conversation that uses memory. */
    const aiStop = (): CommonMemoryResult | undefined => {
      if (action.forAi !== true) return undefined;
      const source = (action.aiSource && typeof action.aiSource === 'object' ? action.aiSource : {}) as { sessionId?: unknown; turnId?: unknown };
      const session = isId(source.sessionId) ? deps.session(source.sessionId) : undefined;
      const stop = memoryWriteStop(session, session?.turns.find(item => item.id === source.turnId), id => deps.session(id));
      return stop && fail('blocked', stop.error, stop.errorI18n);
    };
    /** Omitted expiry yields undefined, null clears it and strings normalize to UTC ISO. Reject invalid or past times. */
    const expiryOf = (v: unknown): { expiresAt: string | null | undefined } | CommonMemoryResult => {
      if (v === undefined || v === null) return { expiresAt: v };
      const parsed = typeof v === 'string' ? parseExpiry(v) : undefined;
      if (!parsed) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '끝나는 시각을 확인해 줘.', wire('wireWork.memory.badExpiresAt'));
      if (isExpired(parsed, Date.now())) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '끝나는 시각이 이미 지났어. 앞으로의 시각을 골라 줘.', wire('wireWork.memory.expiresPast'));
      return { expiresAt: parsed };
    };
    /** Optional engines, on or off state and title shared by add and edit. */
    const optionsOf = (): Pick<MemoryEdit, 'engines' | 'enabled' | 'title'> | CommonMemoryResult => {
      const { engines, enabled, title } = action;
      const known = engines === undefined || engines === null || (Array.isArray(engines) && engines.length <= ENGINE_IDS.length && new Set(engines).size === engines.length && engines.every(id => ENGINE_IDS.includes(id)) && view.allowed(engines));
      if (!known || (enabled !== undefined && typeof enabled !== 'boolean') || (title !== undefined && (typeof title !== 'string' || memoryChars(title) > COMMON_RULE_TITLE_LIMIT || /[\r\n]/.test(title)))) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '엔진과 이름을 확인해 줘.', wire('wireWork.memory.badOptions'));
      return { ...(engines === undefined ? {} : { engines: engines as EngineId[] | null }), ...(enabled === undefined ? {} : { enabled }), ...(title === undefined ? {} : { title: title.trim() }) };
    };
    const changed = (memory: CommonMemory): CommonMemoryResult => ({ ok: true, kind: 'changed', memory: markExpired(view.show(memory) ?? memory) });
    const kind = action.kind as CommonMemoryAction['kind'];
    // Windows of older versions still ask for the removed suggestions of past requests.
    if (action.kind === 'list-candidates') return { ok: true, kind: 'list-candidates', now: Date.now(), items: [] } as unknown as CommonMemoryResult;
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
      const memories = (own ? [...tables.list(), ...own] : tables.list()).flatMap(item => view.show(item) ?? []).map(item => markExpired(item, at));
      const usage: { global: number; projects: Record<string, number> } = { global: 0, projects: {} };
      let sessionTotal = 0;
      for (const item of memories) {
        // Rules have their own size limit.
        if (item.expired || item.place) continue;
        if (item.scope === 'global') usage.global += memoryChars(item.text);
        else if (item.scope === 'project' && item.projectId) usage.projects[item.projectId] = (usage.projects[item.projectId] ?? 0) + memoryChars(item.text);
        else if (item.scope === 'session' && item.sessionId === current?.id) sessionTotal += memoryChars(item.text);
      }
      const sessionUsage = current && own ? { session: { id: current.id, usage: sessionTotal } } : {};
      const limits = { item: itemLimit, scope: COMMON_MEMORY_LIMITS.scope };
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
            text: item.text, rev: item.rev, updatedAt: item.updatedAt, how: item.how, ...(item.expiresAt ? { expiresAt: item.expiresAt } : {}), expired: item.expired,
            ...(item.engines ? { engines: item.engines } : {}), ...(item.enabled === false ? { enabled: item.enabled } : {}), ...(item.title ? { title: item.title } : {}), ...(item.place ? { place: item.place } : {}), ...(projectName !== undefined ? { projectName } : {}), ...(origin && Object.keys(origin).length ? { origin } : {}) };
        });
        const page = pageOf(items, offsetOf(action.offset), (item, chars) => ({ ...item, text: clipChars(item.text, chars) }));
        return { ok: true, kind: 'list', memories: page.items, total: page.total, offset: page.offset, ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}),
          usage: { global: usage.global }, ...sessionUsage, limits, ...(currentProjectId ? { currentProjectId } : {}) };
      }
      const projects = [...deps.projectList()].map(project => ({ id: project.id, name: project.name, registered: true }));
      for (const id of tables.projectIdsWithMemory()) if (!deps.hasProject(id)) projects.push({ id, name: '', registered: false });
      return { ok: true, kind: 'list', memories, projects, usage, ...sessionUsage, now: at,
        limits, ...(currentProjectId ? { currentProjectId } : {}), ...(origins && origins.size ? { origins: Object.fromEntries(origins) } : {}) };
    }
    if (kind === 'list-log') {
      const limit = action.limit === undefined ? 200 : action.limit;
      if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 5000) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '내역 개수를 확인해 줘.', wire('wireWork.memory.badLimit'));
      const logs = tables.logs(limit).flatMap(entry => view.show(entry) ?? []);
      if (action.forAi === true) {
        // Page the latest limit history entries for AI and omit source.
        const entries: CommonMemoryAiLogEntry[] = logs.map(entry => { const item: CommonMemoryAiLogEntry = { ...entry }; delete item.source; return item; });
        const page = pageOf(entries, offsetOf(action.offset), (item, chars) => (item.text === undefined ? item : { ...item, text: clipChars(item.text, chars) }));
        return { ok: true, kind: 'list-log', entries: page.items, total: page.total, offset: page.offset, ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}) };
      }
      return { ok: true, kind: 'list-log', entries: logs };
    }
    if (kind === 'read-revisions') {
      if (!Array.isArray(action.items) || action.items.length > 500) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '읽을 버전 목록을 확인해 줘.', wire('wireWork.memory.badItems'));
      const asked: Array<{ id: string; rev: number }> = [];
      for (const item of action.items as Array<Record<string, unknown>>) {
        if (!item || !isId(item.id) || !isRev(item.rev)) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '읽을 버전 목록을 확인해 줘.', wire('wireWork.memory.badItems'));
        asked.push({ id: item.id, rev: item.rev });
      }
      const items = tables.revisions(asked).map(found => view.show(found) ?? { id: found.id, rev: found.rev, ...(found.latest ? { latest: found.latest } : {}) });
      return { ok: true, kind: 'read-revisions', items };
    }
    if (kind === 'add') {
      const scope = scopeOf(action.scope);
      const text = textOf(action.text);
      if (!scope || !text) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '기억할 글과 범위를 확인해 줘.', wire('wireWork.memory.badTextScope'));
      if (scope === 'project' && (!isId(action.projectId) || !deps.hasProject(action.projectId))) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '등록한 프로젝트가 아니야.', wire('wireWork.memory.projectNotRegistered'));
      const owner = scope === 'session' ? sessionOwner(action.sessionId) : undefined;
      if (owner && !('sessionId' in owner)) return owner;
      const stop = aiStop() ?? sensitiveStop(text) ?? (typeof action.title === 'string' ? sensitiveStop(action.title) : undefined);
      if (stop) return stop;
      if (action.forAi === true && tables.findSame(scope, scope === 'project' ? action.projectId as string : owner?.sessionId, text)) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '이미 있는 기억이야.', wire('wireWork.memory.alreadyExists'));
      const expiry = expiryOf(action.expiresAt);
      if ('ok' in expiry) return expiry;
      const options = optionsOf();
      if ('ok' in options) return options;
      const written = tables.add({ scope, ...(scope === 'project' ? { projectId: action.projectId as string } : {}), ...(owner && 'sessionId' in owner ? { sessionId: owner.sessionId } : {}), text, how: 'manual',
        ...(action.forAi === true && action.aiSource && typeof action.aiSource === 'object' && 'sessionId' in action.aiSource && typeof action.aiSource.sessionId === 'string'
          ? { source: { sessionId: action.aiSource.sessionId, turnId: 'turnId' in action.aiSource && typeof action.aiSource.turnId === 'string' ? action.aiSource.turnId : undefined } } : {}),
        ...(expiry.expiresAt ? { expiresAt: expiry.expiresAt } : {}), ...options, engines: options.engines ?? undefined }, itemLimit);
      return written.ok ? changed(written.memory) : failed(written);
    }
    // Older clients may edit, move or delete expired rows as active. With gateway liveOnly, report missing to force a refresh.
    if ((kind === 'edit' || kind === 'move' || kind === 'delete') && action.liveOnly === true && isId(action.id) && isExpired(tables.get(action.id)?.expiresAt, Date.now())) {
      return fail('not-found', /* i18n-keep: Fallback for older clients without errorI18n */ '그 기억은 이미 지워졌어.', wire('wireWork.memory.gone'));
    }
    const row = (kind === 'edit' || kind === 'expire' || kind === 'extend' || kind === 'move' || kind === 'delete') && isId(action.id) ? tables.get(action.id) : undefined;
    const shown = row && view.show(row);
    if (row && !shown) return fail('not-found', /* i18n-keep: Fallback for older clients without errorI18n */ '그 기억은 이미 지워졌어.', wire('wireWork.memory.gone'));
    if (kind === 'edit') {
      // Keep the stored text when only other fields change.
      const text = action.text === undefined ? shown?.text : textOf(action.text);
      if (!isId(action.id) || !isRev(action.rev) || !text) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '고칠 기억과 글을 확인해 줘.', wire('wireWork.memory.badEdit'));
      const title = typeof action.title === 'string' && action.title.trim() !== (shown?.title ?? '') ? action.title : undefined;
      const stop = aiStop() ?? (text === shown?.text ? undefined : sensitiveStop(text)) ?? (title === undefined ? undefined : sensitiveStop(title));
      if (stop) return stop;
      const expiry = expiryOf(action.expiresAt);
      if ('ok' in expiry) return expiry;
      const options = optionsOf();
      if ('ok' in options) return options;
      const change: MemoryEdit = { ...options, text, expiresAt: expiry.expiresAt };
      const written = tables.edit(action.id, action.rev, row ? view.merge(row, change) : change, itemLimit);
      return written.ok ? changed(written.memory) : failed(written);
    }
    if (kind === 'expire') {
      if (!isId(action.id) || !isRev(action.rev)) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '끝낼 기억을 확인해 줘.', wire('wireWork.memory.badExpire'));
      const written = tables.expire(action.id, action.rev);
      return written.ok ? changed(written.memory) : failed(written);
    }
    if (kind === 'extend') {
      // Require explicit expiry. Null clears it.
      if (!isId(action.id) || !isRev(action.rev) || action.expiresAt === undefined) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '연장할 기억과 끝나는 시각을 확인해 줘.', wire('wireWork.memory.badExtend'));
      const expiry = expiryOf(action.expiresAt);
      if ('ok' in expiry) return expiry;
      const written = tables.extend(action.id, action.rev, expiry.expiresAt ?? null);
      return written.ok ? changed(written.memory) : failed(written);
    }
    if (kind === 'move') {
      const scope = scopeOf(action.scope);
      if (!isId(action.id) || !isRev(action.rev) || !scope) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '옮길 기억과 범위를 확인해 줘.', wire('wireWork.memory.badMove'));
      if (scope === 'project' && (!isId(action.projectId) || !deps.hasProject(action.projectId))) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '등록한 프로젝트가 아니야.', wire('wireWork.memory.projectNotRegistered'));
      const owner = scope === 'session' ? sessionOwner(action.sessionId) : undefined;
      if (owner && !('sessionId' in owner)) return owner;
      const written = tables.move(action.id, action.rev, scope, scope === 'project' ? action.projectId as string : owner && 'sessionId' in owner ? owner.sessionId : undefined);
      return written.ok ? changed(written.memory) : failed(written);
    }
    if (kind === 'delete') {
      if (!isId(action.id) || !isRev(action.rev)) return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '지울 기억을 확인해 줘.', wire('wireWork.memory.badDelete'));
      const rest = row && view.rest(row);
      if (rest) {
        const kept = tables.edit(action.id, action.rev, rest);
        return kept.ok ? { ok: true, kind: 'changed', removedId: action.id } : failed(kept);
      }
      const removed = tables.remove(action.id, action.rev);
      return removed.ok ? { ok: true, kind: 'changed', removedId: removed.removedId } : failed(removed);
    }
    return fail('invalid', /* i18n-keep: Fallback for older clients without errorI18n */ '공통 기억 요청을 확인할 수 없어.', wire('wireWork.memory.badRequest'));
  }

  return { commonMemory };
}

export type CommonMemoryRequests = ReturnType<typeof createCommonMemoryRequests>;

export type CommonMemoryKind = 'common-memory';

/** Handlers by kind preserve runtime.ts arguments and returns. The runtime awaits promises. */
export function commonMemoryHandlers(x: CommonMemoryRequests): DomainHandlers<CommonMemoryKind> {
  return {
    'common-memory': request => x.commonMemory(request.action),
  };
}
