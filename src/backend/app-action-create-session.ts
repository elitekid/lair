// request.create-session creates, names, tags and sends the first message in one AI action call.
// App processing takes only milliseconds. Avoid costly tool round trips with AI-only title, tag, text and parentSessionId "this".
// stripCreateExtras removes non-AppRequest fields before backend dispatch. Keep the dependency one-way from app-actions.ts to this module.
import { wire, wireLocal, wireOf, type WireText } from '../shared/i18n/wire';
import type { EngineLanguage } from '../shared/engine-text';
import type { EngineId, EngineInfo } from '../shared/contracts';
import { agentTools } from './agent-tools-native';
import { decisionLimit } from './process-decision-state';
import { REQUEST_TITLE_MAX } from '../shared/request-source';
import { TEXT_MAX } from './inputs/common';
import { cleanWebPolicy, createSessionIssue, SESSION_TITLE_MAX, sessionTitleProblem } from './inputs/sessions';
import { assertFolderChoice } from './no-folder';

export const CREATE_SESSION = 'request.create-session';
/** Post-creation arguments in execution order (name, tag, first message). */
const EXTRA_KEYS = ['title', 'tag', 'text'] as const;
export type ExtraKey = typeof EXTRA_KEYS[number];

const TAG_MAX = 200;
const CARD_TEXT_MAX = 300;

const tx = (language: EngineLanguage, ko: string, en: string): string => language === 'ko' ? ko : en;
const clip = (value: string, max: number): string => value.length > max ? `${value.slice(0, Math.max(0, max - 1)).replace(/[\uD800-\uDBFF]$/, '')}…` : value;

export function createInput(args: Record<string, unknown>) {
  const { title, text, tag, requestTitle } = args;
  const preview = (value: unknown, max: number) => typeof value === 'string' && value.trim() ? JSON.stringify(clip(value.trim(), max)) : '';
  return {
    title: typeof title, badTitle: typeof title === 'string' && sessionTitleProblem(title),
    text: typeof text, textLength: typeof text === 'string' ? text.length : 0,
    textTrimmed: typeof text === 'string' ? text.trim().length : 0, textMax: TEXT_MAX,
    tag: typeof tag, tagLength: typeof tag === 'string' ? tag.length : 0,
    tagTrimmed: typeof tag === 'string' ? tag.trim().length : 0, tagMax: TAG_MAX,
    request: typeof requestTitle, requestLength: typeof requestTitle === 'string' ? requestTitle.length : 0, requestMax: REQUEST_TITLE_MAX,
    titleValue: preview(title, 120), tagValue: preview(tag, 120), textValue: preview(text, CARD_TEXT_MAX),
  };
}

export type CreateCheck = '' | 'title' | 'text' | 'tag' | 'lookup' | 'ready';
interface CreateNative {
  ajEngine(explicit: boolean, engine: string, model: boolean, parent: string, hasParent: boolean, fallback: string, owners: string[]): number;
  ajAccount(uses: AccountUse[], login: AccountUse): number;
  ajTag(id: string, folded: string, tags: { id: string; name: string; display: string }[]): number;
  ajFollow(input: ReturnType<typeof createInput>): ExtraKey[];
  ajCreateCheck(input: ReturnType<typeof createInput>): CreateCheck;
  ajRequestTitle(input: ReturnType<typeof createInput>): boolean;
}
const createNative = () => agentTools() as unknown as CreateNative;

/** Extra AI-only argument schemas and short descriptions for find_app_action, absent from the catalog file. */
export function createSessionParams(language: EngineLanguage): Record<string, unknown> {
  return {
    account: { type: 'string', description: tx(language, /* i18n-keep: AI tool description hidden from the UI. */ '계정 번호 또는 엔진 로그인(default). 생략하면 부모 대화 계정이나 새 대화 기본 계정을 우선합니다.', 'Account ID or engine login (default). Omit to prefer the parent chat account or the new chat default.') },
    title: { type: 'string', maxLength: SESSION_TITLE_MAX, description: tx(language, /* i18n-keep: AI tool description hidden from the UI. */ '만든 뒤 붙일 대화 이름(rename-session 과 같은 규칙)', 'conversation name to set after creating (same rules as rename-session)') },
    tag: { type: 'string', maxLength: TAG_MAX, description: tx(language, /* i18n-keep: AI tool description hidden from the UI. */ '이미 있는 태그의 번호나 이름. 없으면 만들기 전에 거절하니 create-tag 로 먼저 만든다', 'id or name of an existing tag; refused before creating if missing, so create it first with create-tag') },
    requestTitle: { type: 'string', maxLength: REQUEST_TITLE_MAX, description: tx(language, /* i18n-keep: AI tool description. */ '첫 글을 보낼 때 반드시 넣습니다. 비어 있으면 첫 문장을 제목으로 씁니다.', 'Always provide a one-line title when sending the first message. If blank, the first sentence is used.') },
    text: { type: 'string', maxLength: TEXT_MAX, description: tx(language, /* i18n-keep: AI tool description hidden from the UI. */ '만든 뒤 보낼 첫 글(request.send 와 같은 경로·한도, 따로 send 하지 않는다)', 'first message to send after creating (same path and limits as request.send; do not call send separately)') },
  };
}

/**
 * Infer an omitted engine before fillCreateAccount to avoid defaulting every model to Codex.
 * Reject an explicit engine mismatch before creation if another enabled engine lists the model. Allow unknown aliases and custom IDs.
 * For a model alone, prefer a matching enabled parent engine, then the new chat default, then the first match in ENGINE_IDS order.
 * Reject models with no matching engine to avoid creating incompatible chats via the backend Codex default.
 * Without model, try the parent then the new chat default, otherwise leave engine unset. Later validation requires model.
 * Return model text and a UI key on rejection. The UI always sends a selected engine and skips this path. Resolve parentSessionId before looking up the parent.
 */
export function fillCreateEngine(name: string, args: Record<string, unknown>, language: EngineLanguage, deps: {
  parent: (id: string) => { engine?: string } | undefined;
  enginesWithModel: (model: string) => EngineId[];
  newChatEngine: () => EngineId | undefined;
}): { message: string; i18n: WireText } | undefined {
  if (name !== CREATE_SESSION) return undefined;
  const facts = createEngineFacts(args, deps);
  const choice = createNative().ajEngine(facts.explicit, facts.engine, facts.hasModel, facts.parent ?? '', facts.parent !== undefined,
    facts.fallback ?? '', facts.owners);
  return applyCreateEngine(args, language, facts, choice);
}

export function createEngineFacts(args: Record<string, unknown>, deps: {
  parent: (id: string) => { engine?: string } | undefined;
  enginesWithModel: (model: string) => EngineId[];
  newChatEngine: () => EngineId | undefined;
}) {
  const model = typeof args.model === 'string' && args.model !== '' ? args.model : undefined;
  const explicit = args.engine !== undefined;
  const parent = !explicit && typeof args.parentSessionId === 'string' ? deps.parent(args.parentSessionId)?.engine : undefined;
  const fallback = explicit ? undefined : deps.newChatEngine();
  const owners = model === undefined || (explicit && typeof args.engine !== 'string') ? [] : deps.enginesWithModel(model);
  return { model, explicit, engine: typeof args.engine === 'string' ? args.engine : '', hasModel: model !== undefined, parent, fallback, owners };
}

export function applyCreateEngine(args: Record<string, unknown>, language: EngineLanguage, facts: ReturnType<typeof createEngineFacts>, choice: number) {
  const { model, parent, fallback, owners } = facts;
  if (choice === -4) {
    return { message: tx(language, /* i18n-keep: App action result for the model only. */ `모델 ${model} 은 ${owners.join(', ')} 엔진의 모델이라 engine ${String(args.engine)} 와 맞지 않습니다. 대화를 만들지 않았습니다. engine 을 맞추거나 ai_targets 목록에서 그 엔진의 모델 id 를 고르세요.`,
      `Model ${model} belongs to the ${owners.join(', ')} engine, not engine ${String(args.engine)}. No conversation was created. Match engine to the model or pick that engine's model id from ai_targets.`),
      i18n: wire('wireWork.appAction.createModelMismatch', { model: model ?? '', engine: String(args.engine) }) };
  }
  if (choice !== -5) {
    const chosen = choice === -2 ? parent : choice === -3 ? fallback : owners[choice];
    if (chosen) args.engine = chosen;
    return undefined;
  }
  return { message: tx(language, /* i18n-keep: App action result for the model only. */ `켜진 엔진의 모델 목록에 ${model} 이 없어 엔진을 고르지 못했습니다. 대화를 만들지 않았습니다. engine 을 함께 주거나 ai_targets 목록의 모델 id(예: Claude 는 opus 같은 별칭)를 쓰세요.`,
    `No enabled engine lists model ${model}, so no engine could be chosen. No conversation was created. Pass engine too, or use a model id from ai_targets (for Claude, aliases such as opus).`),
    i18n: wire('wireWork.appAction.createModelUnknown', { model: model! }) };
}

/**
 * Before building the card, fill accountAuto and the preferred account for AI requests that omit account so approval shows the selection.
 * Prefer the same-engine parent's account (keep omitted for engine login), then the new chat default for that engine, then engine login.
 * Keep limited candidates for quota comparison and recorded switches at creation. Skip signed-out, blocked or missing candidates, omitting account if exhausted.
 * If the fallback engine login is removed or signed out, use the first signed-out candidate so creation can still proceed.
 * Chat creation compares quotas, switches accounts and records the selection. The UI bypasses this helper.
 */
export function fillCreateAccount(name: string, args: Record<string, unknown>, deps: {
  parent: (id: string) => { engine?: string; account?: string } | undefined;
  newChatAccount: (engine: EngineId) => string | null | undefined;
  use: (engine: EngineId, account: string | undefined) => AccountUse;
}): void {
  if (name !== CREATE_SESSION) return;
  const facts = createAccountFacts(args, deps);
  if (facts.uses.length) {
    const choice = createNative().ajAccount(facts.uses, facts.loginUse);
    if (choice >= 0) args.account = facts.candidates[choice];
  }
}

export function createAccountFacts(args: Record<string, unknown>, deps: {
  parent: (id: string) => { engine?: string; account?: string } | undefined;
  newChatAccount: (engine: EngineId) => string | null | undefined;
  use: (engine: EngineId, account: string | undefined) => AccountUse;
}): {
  candidates: string[]; uses: AccountUse[]; loginUse: AccountUse;
} {
  const none = { candidates: [], uses: [], loginUse: 'unusable' as const };
  delete args.accountAuto;
  if (args.account !== undefined) return none;
  args.accountAuto = true;
  const engine = (typeof args.engine === 'string' ? args.engine : 'codex') as EngineId;
  const parent = typeof args.parentSessionId === 'string' ? deps.parent(args.parentSessionId) : undefined;
  const parentSame = parent && parent.engine === engine;
  if (parentSame && !parent.account) return none;
  const fallback = deps.newChatAccount(engine);
  const candidates = [parentSame ? parent.account : undefined, fallback].filter((id): id is string => typeof id === 'string' && id !== '');
  const uses = candidates.map(id => deps.use(engine, id));
  const loginUse = deps.use(engine, undefined);
  return { candidates, uses, loginUse };
}

/**
 * Check known sign-in and quota state for an account or the engine login, ignoring launch readiness such as installation and updates.
 * 'ok' includes pending or unchecked accounts, 'limited' means quota reached and 'logged-out' means login-required (creation allowed, sending blocked).
 * 'unusable' covers missing accounts, engine mismatches, blocked logins that prevent creation and removed engine logins.
 */
export type AccountUse = 'ok' | 'limited' | 'logged-out' | 'unusable';

/** Only the service and settings fields needed by accountUse. */
export interface AccountUseDeps {
  find: (id: string) => { engine: string; creditUse?: boolean } | undefined;
  info: (engine: EngineId, account: string | undefined) => EngineInfo;
  authBlocked: (id: string) => boolean;
  /** Engine login removal and credit settings only. */
  login: (engine: EngineId) => { removed?: boolean; creditUse?: boolean } | undefined;
}

export function accountUse(engine: EngineId, account: string | undefined, deps: AccountUseDeps): AccountUse {
  if (!account) {
    const login = deps.login(engine);
    const info = deps.info(engine, undefined);
    if (login?.removed === true) return 'unusable';
    if (info.state === 'login-required') return 'logged-out';
    return decisionLimit(engine, undefined, info, 'blocksPicked', login?.creditUse === true)
      && decisionLimit(engine, undefined, info, 'limitedNow') ? 'limited' : 'ok';
  }
  const found = deps.find(account);
  if (!found || found.engine !== engine || deps.authBlocked(account)) return 'unusable';
  const info = deps.info(engine, account);
  if (info.state === 'login-required') return 'logged-out';
  // blocksPicked blocks Codex during readiness checks. Reserve 'limited' for actual limits to avoid false warnings.
  return decisionLimit(engine, account, info, 'blocksPicked', found.creditUse === true)
    && decisionLimit(engine, account, info, 'limitedNow') ? 'limited' : 'ok';
}

/** Append a warning after creation only when the final account is currently limited. Still allow creation. */
export function createSessionLimitWarning(name: string, args: Record<string, unknown>, language: EngineLanguage, use: (engine: EngineId, account: string | undefined) => AccountUse): string | undefined {
  if (name !== CREATE_SESSION) return undefined;
  const engine = (typeof args.engine === 'string' ? args.engine : 'codex') as EngineId;
  const account = typeof args.account === 'string' && args.account !== 'default' ? args.account : undefined;
  if (use(engine, account) !== 'limited') return undefined;
  return tx(language, /* i18n-keep: App action result for the model only. */ '이 계정은 사용 한도에 걸려 있어 첫 요청이 실패할 수 있습니다. account 로 다른 계정을 지정하세요.',
    'This account is at its usage limit, so the first request may fail. Pass account to choose a different account.');
}

/** Copy arguments without module-specific fields for backend dispatch. Return other actions unchanged. */
export function stripCreateExtras(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name !== CREATE_SESSION) return args;
  return Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'requestTitle' && !(EXTRA_KEYS as readonly string[]).includes(key)));
}

/** One entry from tags in history.list-tags. */
export interface CreateTagRow { id: string; name?: string; displayName?: string }

const foldedTag = (name?: string) => name === undefined ? '' : JSON.stringify(name.trim().toLowerCase());

/** Precheck success (tagId only when tag was supplied) or reason to reject before creation. */
export type CreatePrecheck = { ok: true; tagId?: string } | { ok: false; message: string; i18n: WireText };

/**
 * Validate title, tag and text before creation, matching rename-session and send limits and checking that the tag exists.
 * Reject invalid input to avoid partial creation. Call the supplied readTags function only for a supplied tag.
 */
export async function createSessionPrecheck(args: Record<string, unknown>, language: EngineLanguage, readTags: () => Promise<readonly CreateTagRow[] | undefined>, check: CreateCheck = createNative().ajCreateCheck(createInput(args))): Promise<CreatePrecheck> {
  if (check === 'lookup') {
    const tags = await readTags();
    if (!tags) return createProblem('tagUnreadable', language);
    const facts = tagFacts(args.tag as string, tags);
    const found = createNative().ajTag(facts.tag, facts.folded, facts.tags);
    return found >= 0 ? { ok: true, tagId: tags[found].id } : createProblem(found === -2 ? 'tagAmbiguous' : 'tagMissing', language);
  }
  return !check || check === 'ready' ? { ok: true } : createProblem(check, language);
}

export function tagFacts(tag: string, rows: readonly CreateTagRow[]) {
  return { tag: JSON.stringify(tag), folded: foldedTag(tag), tags: rows.map(item => ({
    id: JSON.stringify(item.id), name: foldedTag(item.name), display: foldedTag(item.displayName),
  })) };
}

export function createProblem(check: CreateCheck | 'tagUnreadable' | 'tagMissing' | 'tagAmbiguous', language: EngineLanguage): Extract<CreatePrecheck, { ok: false }> {
  // message goes to the model. i18n is the wire key for the localized activity row.
  const bad = (ko: string, en: string, i18n: WireText): Extract<CreatePrecheck, { ok: false }> => ({ ok: false, message: tx(language, ko, en), i18n });
  if (check === 'title') {
    return bad(/* i18n-keep: App action result for the model only. */ `title 은 앞뒤 공백을 뺀 1~${SESSION_TITLE_MAX}자 글이어야 하고 줄바꿈·제어 문자는 쓸 수 없습니다. 대화를 만들지 않았습니다.`,
      `title must be 1 to ${SESSION_TITLE_MAX} characters after trimming, with no line breaks or control characters. No conversation was created.`, wire('wireWork.appAction.createTitleInvalid', { max: SESSION_TITLE_MAX }));
  }
  if (check === 'text') {
    return bad(/* i18n-keep: App action result for the model only. */ `text 는 비어 있지 않은 ${TEXT_MAX}자 이하 글이어야 합니다. 대화를 만들지 않았습니다.`,
      `text must be non-empty and at most ${TEXT_MAX} characters. No conversation was created.`, wire('wireWork.appAction.createTextInvalid', { max: TEXT_MAX }));
  }
  if (check === 'tag') {
    return bad(/* i18n-keep: App action result for the model only. */ 'tag 는 이미 있는 태그의 번호나 이름(글)이어야 합니다(history.list-tags). 대화를 만들지 않았습니다.', 'tag must be the id or name of an existing tag (a string; see history.list-tags). No conversation was created.', wire('wireWork.appAction.createTagInvalid'));
  }
  if (check === 'tagUnreadable') {
    return bad(/* i18n-keep: App action result for the model only. */ '태그 목록을 읽지 못해 대화를 만들지 않았습니다. 다시 부르세요.', 'Could not read the tag list, so no conversation was created. Call again.', wire('wireWork.appAction.createTagUnreadable'));
  }
  if (check === 'tagAmbiguous') {
    return bad(/* i18n-keep: App action result for the model only. */ `이름이 같은 태그가 여러 개라 번호로 줘야 합니다(history.list-tags). 대화를 만들지 않았습니다.`,
      'Several tags share that name; pass the tag id instead (history.list-tags). No conversation was created.', wire('wireWork.appAction.createTagAmbiguous'));
  }
  return bad(/* i18n-keep: App action result for the model only. */ `그런 태그가 없어 대화를 만들지 않았습니다. 먼저 request.create-tag 로 태그를 만들거나 history.list-tags 의 번호·이름을 쓰세요.`,
    'No such tag, so no conversation was created. Create it first with request.create-tag, or use an id or name from history.list-tags.', wire('wireWork.appAction.createTagMissing'));
}

/**
 * Run one follow-up through the normal app action path and return a reason on failure.
 * unknown indicates uncertain execution such as a timeout. i18n is the optional UI key from the main process.
 */
export type CreateStepRunner = (name: string, args: Record<string, unknown>) => Promise<{ ok: true; result: unknown } | { ok: false; message: string; unknown?: true; i18n?: WireText }>;

/** Pre-approval validation failure with a field path inside args, e.g. isolation.base. */
export interface CreateShapeProblem { path: string; expected: string; message: string; i18n: WireText }

/**
 * Validate AI creation arguments without side effects before approval using the backend schema. Leave title, tag and text to createSessionPrecheck.
 * Call after filling engine, account and parentBy. Backend validation still runs immediately before execution.
 */
export function createSessionShapeProblem(name: string, args: Record<string, unknown>, language: EngineLanguage, redact: (text: string) => string, titleIssue?: boolean): CreateShapeProblem | undefined {
  if (name !== CREATE_SESSION) return undefined;
  if (titleIssue ?? createNative().ajRequestTitle(createInput(args))) {
    const path = 'requestTitle';
    const expected = `string (≤ ${REQUEST_TITLE_MAX})`;
    const i18n = wire('wireWork.request.inputField', { field: path, expected, received: typeof args.requestTitle });
    return { path, expected, message: wireLocal(i18n, '', language === 'ko' ? 'ko' : 'en'), i18n };
  }
  const issue = createSessionIssue(stripCreateExtras(name, args));
  if (!issue) return createSessionValueProblem(args, language, redact);
  const path = issue.path?.map(item => String(item.key)).join('.') ?? '';
  const expected = clip(issue.expected ?? '', 300);
  const received = clip(redact(issue.received ?? ''), 80);
  const hint = path === 'model' ? tx(language, /* i18n-keep: App action result for the model only. */ ' model 은 ai_targets 목록의 실제 model id 를 쓰세요.', ' Use an actual model id from ai_targets for model.') : '';
  const message = tx(language, /* i18n-keep: App action result for the model only. */ `args.${path} 칸이 맞지 않습니다(필요: ${expected || '-'}, 받은 값: ${received}). 대화를 만들지 않았습니다.`,
    `args.${path} is invalid (expected ${expected || '-'}, received ${received}). No conversation was created.`) + hint;
  const i18n = expected ? wire('wireWork.request.inputField', { field: path, expected, received }) : wire('wireWork.request.inputFieldNoExpect', { field: path, received });
  return { path, expected, message, i18n };
}

/** Use backend checks for web policy values and projectPath/noFolder combinations outside the schema. */
function createSessionValueProblem(args: Record<string, unknown>, language: EngineLanguage, redact: (text: string) => string): CreateShapeProblem | undefined {
  const checks: Array<[string, string, () => void]> = [
    ['web', '{ off?: true, sites?: string[] }', () => { if (args.web !== undefined) cleanWebPolicy(args.web); }],
    ['projectPath', 'projectPath | noFolder: true', () => assertFolderChoice(args)],
  ];
  for (const [path, expected, check] of checks) {
    try { check(); } catch (error) {
      const i18n = wireOf(error);
      if (!i18n) throw error;
      const reason = redact(wireLocal(i18n, '', language === 'ko' ? 'ko' : 'en'));
      return { path, expected, i18n, message: `${reason} ${tx(language, /* i18n-keep: App action result for the model only. */ '대화를 만들지 않았습니다.', 'No conversation was created.')}` };
    }
  }
  return undefined;
}

/**
 * Add available projectId, folderId, parentSessionId and actual workFolder from the Session returned by backend create-session to the AI result.
 * Use only workFolderPending for reserved directories or pending worktree or copy isolation that can change the path at first launch. Omit workspace details for folderless chats.
 */
export function createSessionPlace(created: { projectId?: string; folderId?: string; parent?: { sessionId: string }; projectPath?: string; noFolder?: true; chatFolder?: { made?: true; fallback?: string }; isolation?: object } | undefined): Record<string, string | true> {
  if (!created) return {};
  const pending = (!!created.chatFolder && !created.chatFolder.made && !created.chatFolder.fallback) || (!!created.isolation && !created.noFolder);
  return {
    ...(pending ? { workFolderPending: true as const } : created.projectPath && !created.noFolder ? { workFolder: created.projectPath } : {}),
    ...(created.projectId ? { projectId: created.projectId } : {}),
    ...(created.folderId ? { folderId: created.folderId } : {}),
    ...(created.parent ? { parentSessionId: created.parent.sessionId } : {}),
  };
}

/** Caller-only data for partial or unknown outcomes and activity rows when a follow-up stops. Never sent to the model. */
export interface CreateFollowFailure { unknown: boolean; i18n: WireText }

/**
 * After creation, apply the name, tag and first message in order. Stop on failure and keep the new conversation.
 * Report the failed step, reason and remaining steps (notRun). On timeout (unknown), advise checking status before any retry.
 * On success, return a brief summary of completed steps.
 */
export async function createSessionFollow(sessionId: string, args: Record<string, unknown>, tagId: string | undefined, language: EngineLanguage, run: CreateStepRunner,
  plan: readonly ExtraKey[] = createNative().ajFollow(createInput({ ...args, tag: tagId }))): Promise<{ result: Record<string, unknown>; failure?: CreateFollowFailure }> {
  const did: ExtraKey[] = [];
  const extra: Record<string, unknown> = {};
  for (const [index, step] of plan.entries()) {
    const [name, stepArgs] = createFollowCall(sessionId, args, tagId, step);
    const done = await run(name, stepArgs);
    if (!done.ok) return createFollowError(sessionId, language, plan, index, name, done);
    did.push(step);
    if (step === 'text' && typeof (done.result as { status?: unknown } | null)?.status === 'string') extra.sent = (done.result as { status: string }).status;
  }
  return { result: { did, ...extra } };
}

export function createFollowCall(sessionId: string, args: Record<string, unknown>, tagId: string | undefined, step: ExtraKey) {
  const calls: Record<ExtraKey, [string, Record<string, unknown>]> = {
    title: ['request.rename-session', { sessionId, title: args.title }],
    tag: ['request.set-session-tag', { sessionId, tagId }],
    text: ['request.send', { sessionId, text: args.text, requestTitle: args.requestTitle ?? '' }],
  };
  return calls[step];
}

export function createFollowError(sessionId: string, language: EngineLanguage, plan: readonly ExtraKey[], index: number, name: string,
  done: Extract<Awaited<ReturnType<CreateStepRunner>>, { ok: false }>) {
  const step = plan[index];
  const did = plan.slice(0, index);
  const notRun = plan.slice(index + 1);
  const unknown = done.unknown === true;
  const message = unknown
    ? tx(language, /* i18n-keep: App action result for the model only. */ `대화(${sessionId})는 만들어졌습니다. ${step} 단계가 실행됐는지 알 수 없습니다. 상태(history.session-state)를 확인한 뒤 필요할 때만 ${name} 로 하세요. 그 뒤 단계는 실행하지 않았습니다.`,
      `The conversation (${sessionId}) was created. It is unknown whether the ${step} step ran. Check the state (history.session-state) and only then, if needed, use ${name}. Later steps were not run.`)
    : tx(language, /* i18n-keep: App action result for the model only. */ `대화(${sessionId})는 만들어졌습니다. ${step} 단계만 ${name} 로 다시 하세요. 앞 단계는 이미 끝났고 뒤 단계는 실행하지 않았습니다.`,
      `The conversation (${sessionId}) was created. Redo only the ${step} step with ${name}; earlier steps are done and later steps were not run.`);
  return {
    result: { did, step, stepError: done.message, ...(unknown ? { unknown: true } : {}), notRun, message },
    failure: { unknown, i18n: done.i18n ?? wire(unknown ? 'wireWork.appAction.createFollowUnknown' : 'wireWork.appAction.createFollowFailed') },
  };
}
