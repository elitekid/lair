// Shared memory requests.
// Access service state only through narrow deps callbacks. The runtime dispatches via commonMemoryHandlers.
import type { Session, CommonMemoryResult, CommonMemory, SentFrom, RuleScope, CommonMemoryLogEntry, Project } from '../../shared/contracts';
import type { CommonMemoryTables } from '../common-memory-store';
import type { CommonMemoryOrigin } from '../../shared/common-memory-types';
import { ENGINE_IDS } from '../../shared/contracts';
import { COMMON_RULE_TITLE_LIMIT } from '../../shared/rules-types';
import type { RuleRequests } from './rules';
import { COMMON_MEMORY_LIMITS, SENSITIVE_PATTERNS, SENSITIVE_REASONS, SHORT_MEMORY_LIMIT } from '../../shared/common-memory';
import { WireError, wire, type WireKey } from '../../shared/i18n/wire';
import { randomUUID } from 'node:crypto';
import type { DomainHandlers } from './types';
import { AI_RESULT_BYTES } from './ai-result';
import type { MemoryTurnFacts } from '../store-native';
import { decode } from '../store-native-settings-calls';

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

// Older clients display these original fallback strings verbatim.
const fallback: Partial<Record<WireKey, string>> = {
  'wireWork.memory.sessionNotFound': /* i18n-keep: fallback for older clients */ '그 대화를 찾을 수 없어.',
  'wireWork.memory.sessionTemporary': /* i18n-keep: fallback for older clients */ '임시 대화는 기억을 쓰지 않아.',
  'wireWork.memory.sensitive': /* i18n-keep: fallback for older clients */ '민감한 정보처럼 보여. 기억은 매 요청 엔진에 실려 모델 공급자에게 가.',
  'wireWork.memory.badExpiresAt': /* i18n-keep: fallback for older clients */ '끝나는 시각을 확인해 줘.',
  'wireWork.memory.expiresPast': /* i18n-keep: fallback for older clients */ '끝나는 시각이 이미 지났어. 앞으로의 시각을 골라 줘.',
  'wireWork.memory.badOptions': /* i18n-keep: fallback for older clients */ '엔진과 이름을 확인해 줘.',
  'wireWork.memory.badSessionId': /* i18n-keep: fallback for older clients */ '대화 번호를 확인해 줘.',
  'wireWork.memory.badLimit': /* i18n-keep: fallback for older clients */ '내역 개수를 확인해 줘.',
  'wireWork.memory.badItems': /* i18n-keep: fallback for older clients */ '읽을 버전 목록을 확인해 줘.',
  'wireWork.memory.badTextScope': /* i18n-keep: fallback for older clients */ '기억할 글과 범위를 확인해 줘.',
  'wireWork.memory.projectNotRegistered': /* i18n-keep: fallback for older clients */ '등록한 프로젝트가 아니야.',
  'wireWork.memory.alreadyExists': /* i18n-keep: fallback for older clients */ '이미 있는 기억이야.',
  'wireWork.memory.gone': /* i18n-keep: fallback for older clients */ '그 기억은 이미 지워졌어.',
  'wireWork.memory.badEdit': /* i18n-keep: fallback for older clients */ '고칠 기억과 글을 확인해 줘.',
  'wireWork.memory.badExpire': /* i18n-keep: fallback for older clients */ '끝낼 기억을 확인해 줘.',
  'wireWork.memory.badExtend': /* i18n-keep: fallback for older clients */ '연장할 기억과 끝나는 시각을 확인해 줘.',
  'wireWork.memory.badMove': /* i18n-keep: fallback for older clients */ '옮길 기억과 범위를 확인해 줘.',
  'wireWork.memory.badDelete': /* i18n-keep: fallback for older clients */ '지울 기억을 확인해 줘.',
  'wireWork.memory.badRequest': /* i18n-keep: fallback for older clients */ '공통 기억 요청을 확인할 수 없어.',
  'wireWork.memory.sessionOff': /* i18n-keep: fallback for older clients */ '이 대화는 기억을 꺼 뒀어.',
  'wireWork.memory.userOnly': /* i18n-keep: fallback for older clients */ '사용자가 직접 보낸 요청에서만 기억에 저장할 수 있어.',
};

function words(text: string, from: SentFrom | undefined, message: unknown, delivery = false) {
  return { text, via: from?.via ?? '', scheduled: !!(from && 'scheduled' in from && from.scheduled),
    ai: !!(from && 'ai' in from && from.ai), message: !!message, delivery };
}

// Collect only the referenced turns. The native consent check decides which ancestors matter.
function sourceFacts(deps: CommonMemoryDeps, source?: { sessionId?: unknown; turnId?: unknown }): MemoryTurnFacts[] {
  const turns: MemoryTurnFacts[] = [];
  const seen = new Set<string>();
  let id = source?.sessionId;
  let turnId = source?.turnId;
  while (typeof id === 'string' && !seen.has(id)) {
    seen.add(id);
    const session = deps.session(id);
    if (!session) break;
    const turn = session.turns.find(item => item.id === turnId);
    const branch = session.branch;
    turns.push({
      found: !!turn, temporary: !!session.temporary, off: !!session.memoryOff, continuation: !!turn?.continuation,
      recovery: !!turn?.recovery, automatic: !!turn?.autoContinue, first: branch?.first?.id === turnId, branch: branch?.kind ?? '',
      prompt: words(turn?.prompt ?? '', turn?.sentFrom, turn?.requestSource?.message),
      merged: turn?.merged?.map(part => words(part.text, turn?.sentFrom, part.requestSource?.message)) ?? [],
      steers: turn?.steers?.map(part => words(part.text, part.sentFrom, part.requestSource?.message, !!part.delivery?.length)) ?? [],
    });
    id = branch?.fromSessionId;
    turnId = branch?.atTurnId;
  }
  return turns;
}

type Reply = CommonMemoryResult | CommonMemoryAiResult;
type NativeReply = (Reply & { places?: RuleScope[] }) | { throw: 'wireWork.aiResult.offsetInvalid' };

export function createCommonMemoryRequests(deps: CommonMemoryDeps) {
  async function commonMemory(value: unknown): Promise<Reply> {
    const action = value as { kind?: unknown; sessionId?: unknown; projectId?: unknown; aiSource?: Parameters<typeof sourceFacts>[1] } | null;
    const current = typeof action?.sessionId === 'string' ? deps.session(action.sessionId) : undefined;
    const { active, config } = deps.rules.memoryView();
    const projects = action?.kind === 'list' ? Array.from(deps.projectList(), ({ id, name }) => ({ id, name })) : [];
    const turns = sourceFacts(deps, action?.aiSource);
    const now = Date.now();
    const response = deps.tables.request(config, active, {
      now, iso: new Date(now).toISOString(), uuid: action?.kind === 'add' ? randomUUID() : '',
      session: current?.id ?? '', temporary: !!current?.temporary,
      project: current?.projectId && deps.hasProject(current.projectId) ? current.projectId : '',
      registered: typeof action?.projectId === 'string' && deps.hasProject(action.projectId),
      projects, turns, engines: ENGINE_IDS, ...COMMON_MEMORY_LIMITS, short: SHORT_MEMORY_LIMIT, title: COMMON_RULE_TITLE_LIMIT, bytes: AI_RESULT_BYTES,
      patterns: SENSITIVE_PATTERNS,
    }, JSON.stringify(value ?? {}, (_key, field) => typeof field === 'number' && !Number.isFinite(field) ? {} : field));
    const result = decode<NativeReply>(response);
    if ('throw' in result) throw new WireError(wire(result.throw), 'offset 은 0 이상의 정수여야 합니다.');
    if (!result.ok) {
      result.error ||= fallback[result.errorI18n?.key as WireKey] ?? '';
      if (result.sensitive) result.sensitive = SENSITIVE_REASONS[result.sensitive as keyof typeof SENSITIVE_REASONS];
    } else if (result.kind === 'changed') {
      const { places = [], ...reply } = result;
      // Preserve the former async boundary after the synchronous commit.
      await Promise.resolve();
      for (const place of places) deps.rules.ruleEdited(place);
      deps.memoryChanged();
      return reply;
    }
    return result;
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
