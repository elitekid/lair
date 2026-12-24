// Validate 11 conversation creation and settings requests. Schemas check shape via fits and readers build results.
import * as v from 'valibot';
import { type AppRequest, type EngineId, type SessionWebPolicy } from '../../shared/contracts';
import { WireError, wire, type WireText } from '../../shared/i18n/wire';
import { parseSites } from '../../shared/web-sources';
import { assertEngineOn } from '../engine-switch';
import { autoCompactTokensSchema } from './auto-compact';
import { CONTROL_CHARS, defaultOrAccountSchema, effortSchema, engineSchema, fits, idSchema, modelSchema, optionalAccountSchema, optionalEffortSchema, parentUnavailable, pathTextSchema, rejectInput, sessionSchema, validEffort, type InputReaders } from './common';

type SessionsInputKind = 'create-session' | 'set-session-model' | 'set-session-sources' | 'set-session-web' | 'set-session-memory'
  | 'set-session-effort' | 'set-session-speed' | 'rename-session' | 'set-session-pinned';

// Speed tier IDs follow effort format (1–40 characters). The handler verifies that the model advertises the tier.
const speedSchema = v.custom<string>(validEffort);

// Reject arrays. copy accepts only kind. worktree also accepts optional base of 1–255 characters.
// Separate schemas identify isolation.kind or isolation.base in errors.
const isolationSchema = v.variant('kind', [
  v.strictObject({ kind: v.literal('copy') }),
  v.strictObject({ kind: v.literal('worktree'), base: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(255))) }),
]);
/** Trimmed title limit shared by rename-session and the AI create-session title. */
export const SESSION_TITLE_MAX = 80;
/** True for titles containing controls or newlines or trimmed lengths outside 1–SESSION_TITLE_MAX. */
export function sessionTitleProblem(title: string): boolean {
  return CONTROL_CHARS.test(title) || title.trim().length < 1 || title.trim().length > SESSION_TITLE_MAX;
}

const createSessionSchema = v.object({
  // createFolderOf rejects missing projectPath unless noFolder is set, in which case projectPath is ignored.
  projectPath: v.optional(pathTextSchema),
  noFolder: v.optional(v.literal(true)),
  isolation: v.optional(isolationSchema),
  folderId: v.optional(idSchema),
  projectId: v.optional(idSchema),
  engine: v.optional(engineSchema),
  model: modelSchema,
  account: v.optional(defaultOrAccountSchema),
  accountAuto: v.optional(v.literal(true)),
  terminal: v.optional(v.boolean()),
  temporary: v.optional(v.literal(true)),
  place: v.optional(v.picklist(['chat-folder', 'here'])),
  memoryOff: v.optional(v.boolean()),
  autoCompactTokens: v.optional(v.nullable(autoCompactTokensSchema)),
  effort: optionalEffortSchema,
  effortStrict: v.optional(v.literal(true)),
  speed: v.optional(v.nullable(speedSchema)),
  parentSessionId: v.optional(idSchema),
  parentBy: v.optional(v.literal('ai')),
  parentRole: v.optional(v.literal('screen')),
  brief: v.optional(v.literal(true)),
});

/** First creation request shape issue or undefined. Safe for AI actions before approval cards because this has no side effects. */
export function createSessionIssue(r: unknown): v.BaseIssue<unknown> | undefined {
  const parsed = v.safeParse(createSessionSchema, r);
  return parsed.success ? undefined : parsed.issues[0];
}
const setSessionModelSchema = v.object({
  sessionId: idSchema,
  model: modelSchema,
  engine: v.optional(engineSchema),
  account: optionalAccountSchema,
  effort: optionalEffortSchema,
});
const sessionOffSchema = v.object({ sessionId: idSchema, off: v.boolean() });
const setSessionEffortSchema = v.object({ sessionId: idSchema, effort: v.nullable(effortSchema) });
const setSessionSpeedSchema = v.object({ sessionId: idSchema, speed: v.nullable(speedSchema) });
const setSessionPinnedSchema = v.object({ sessionId: idSchema, pinned: v.boolean() });

/** Validate and normalize web policy for create-session, set-session-web and AI creation before approval. Throw specific rejection or site list errors. */
export function cleanWebPolicy(value: unknown): SessionWebPolicy {
  const raw = value as Record<string, unknown> | null | undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new WireError(wire('wireWork.request.webInvalid'), '웹 검색 설정이 올바르지 않아.');
  if (raw.off !== undefined && raw.off !== true) throw new WireError(wire('wireWork.request.webOffInvalid'), '웹 검색 끔 값이 올바르지 않아.');
  const parsed = parseSites(raw.sites);
  if (parsed.error) throw siteRefusal(parsed.error);
  const web: SessionWebPolicy = { ...(raw.off === true ? { off: true as const } : {}), ...(parsed.sites ? { sites: parsed.sites } : {}) };
  return web;
}

/** Attach current text to site scope errors with keys and arguments. Unknown keys retain fixed Korean fallback text. */
function siteRefusal(error: WireText): WireError {
  const site = String(error.args?.site ?? '');
  switch (error.key) {
    case 'wireWork.request.site.notText': return new WireError(error, '사이트는 글이어야 해.');
    case 'wireWork.request.site.empty': return new WireError(error, '빈 사이트는 쓸 수 없어.');
    case 'wireWork.request.site.tooLong': return new WireError(error, `사이트 이름이 253자를 넘어: ${site}`);
    case 'wireWork.request.site.notHost': return new WireError(error, `사이트는 호스트 이름만 적어 줘(스킴·포트·경로·와일드카드 없이): ${site}`);
    case 'wireWork.request.site.badName': return new WireError(error, `사이트 이름이 올바르지 않아: ${site}`);
    case 'wireWork.request.site.ip': return new WireError(error, `IP 주소는 사이트 범위로 쓸 수 없어: ${site}`);
    case 'wireWork.request.site.notList': return new WireError(error, '사이트 범위는 목록이어야 해.');
    case 'wireWork.request.site.tooMany': return new WireError(error, `사이트는 ${String(error.args?.max ?? '')}개까지 쓸 수 있어.`);
    default: return new WireError(error);
  }
}

export const SESSIONS_INPUTS = {
  'create-session': (r, input) => {
    // Explicitly reject obsolete approval fields because validation returns the original object.
    if ('approval' in r) throw new WireError(wire('wireWork.request.approvalField'), '새 대화 요청에 approval 칸을 둘 수 없어. 승인 방식은 설정에서 정해.');
    const issue = createSessionIssue(r);
    if (issue) rejectInput(r, issue);
    // Require an enabled engine. Omission defaults to Codex with a Codex model. Reject with engine-off if Codex is disabled.
    assertEngineOn((r.engine ?? 'codex') as EngineId, input.engineEnabled());
    // Temporary conversations cannot be children. The handler checks parent eligibility.
    if (r.parentSessionId !== undefined && (r.temporary)) throw parentUnavailable();
    if (r.web === undefined) return r as unknown as Extract<AppRequest, { kind: 'create-session' }>;
    // Check preselected web policy as for set-session-web and omit empty values.
    const web = cleanWebPolicy(r.web);
    const { web: _drop, ...rest } = r;
    return { ...rest, ...(Object.keys(web).length ? { web } : {}) } as unknown as Extract<AppRequest, { kind: 'create-session' }>;
  },
  'set-session-model': r => {
    if (!fits(setSessionModelSchema, r)) return undefined;
    return { kind: 'set-session-model', sessionId: r.sessionId as string, model: r.model as string, ...(r.engine ? { engine: r.engine as EngineId } : {}),
      ...(r.account !== undefined ? { account: r.account as string | null } : {}), ...(r.effort !== undefined ? { effort: r.effort as string | null } : {}) };
  },
  // The document processing handler rechecks target file boundaries.
  'set-session-sources': r => {
    if (!fits(sessionOffSchema, r)) return undefined;
    return { kind: 'set-session-sources', sessionId: r.sessionId as string, off: r.off as boolean };
  },
  // Report site list errors to the user because invalid entries can remove Codex web search restrictions.
  'set-session-web': r => {
    if (!fits(sessionSchema, r)) return undefined;
    if (r.web === null) return { kind: 'set-session-web', sessionId: r.sessionId as string, web: null };
    const web = cleanWebPolicy(r.web);
    return { kind: 'set-session-web', sessionId: r.sessionId as string, web: Object.keys(web).length ? web : null };
  },
  // Disable shared memory.
  'set-session-memory': r => {
    if (!fits(sessionOffSchema, r)) return undefined;
    return { kind: 'set-session-memory', sessionId: r.sessionId as string, off: r.off as boolean };
  },
  'set-session-effort': r => {
    if (!fits(setSessionEffortSchema, r)) return undefined;
    return { kind: 'set-session-effort', sessionId: r.sessionId as string, effort: r.effort as string | null };
  },
  'set-session-speed': r => {
    if (!fits(setSessionSpeedSchema, r)) return undefined;
    return { kind: 'set-session-speed', sessionId: r.sessionId as string, speed: r.speed as string | null };
  },
  'rename-session': r => {
    if (!fits(sessionSchema, r)) return undefined;
    if (typeof r.title !== 'string' || sessionTitleProblem(r.title)) {
      throw new WireError(wire('wireWork.request.sessionTitle'), '대화 이름은 앞뒤 공백을 제외한 1~80자로 입력해 줘. 줄바꿈이나 제어 문자는 사용할 수 없어.');
    }
    return { kind: 'rename-session', sessionId: r.sessionId as string, title: r.title.trim() };
  },
  'set-session-pinned': r => {
    if (!fits(setSessionPinnedSchema, r)) return undefined;
    return r as unknown as Extract<AppRequest, { kind: 'set-session-pinned' }>;
  },
} satisfies InputReaders<SessionsInputKind>;
