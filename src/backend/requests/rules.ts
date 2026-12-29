// Rule files, project instructions, shared rules and engine file memory.
// Avoid service and runtime imports. Read only commonRules and update it via commitSettings. The runtime calls ruleHandlers.
import { randomUUID } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { agentTools } from '../agent-tools-native';
import { platformCode, utf16 } from '../checkpoint-native';
import { fileError } from '../files-native';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { ENGINE_IDS, type EngineId, type RuleFileSave, type RuleFileView, type CommonRulesAction, type CommonRulesTarget, type CommonRulesView, type RuleScope, RULE_SCOPES, type MemoryResult, PROJECT_RULE_NAMES, type Project, type ProjectRuleItem, type ProjectRulesResult, type Session } from '../../shared/contracts';
import { message, identifier } from './common';
import { wire, wireOf, WireError, type WireKey } from '../../shared/i18n/wire';
import { wireReason } from '../wire-reason';
import type { ProviderLink } from '../local-context';
import { engineRequestText, type EngineInputDeps, type EngineInputRequest } from '../engine-input';
import type { createOutputResolver } from '../output-folder';
import { pinRunFolders } from '../project-folders';
import { pickContextBlocks } from '../sent-context';
import type { MemoryContext } from '../memory-context';
import { CREATABLE_PROJECT_RULES, COMMON_RULE_TITLE_LIMIT, COMMON_RULE_FILE_TEXT_LIMIT, type CommonRuleBlock, type InstructionPreview, type NewChatPreview } from '../../shared/rules-types';
import type { AppSettings } from '../store';
import { previousAnswerLanguage } from '../../logic/answer-language';
import { answerLanguageLine, resolveAnswerLanguage } from '../../shared/engine-text';
import { appInstructionsInfo, appRulesPending, codexRulesBody, appRulesText } from '../app-rules-delivery';
import { canReadMoreOn } from '../delivery-queue';
import { saveRuleRows, settingsWithRules, type RuleBlock } from '../rule-rows';
import type { CommonMemoryTables } from '../common-memory-store';
import { storeNative, type MemoryNative, type RuleViewConfig, type RuleViewState, type RuleIssue, type RuleReply, type RulePage, type RuleRequestFacts, type RuleSpot } from '../store-native';
import { RULES_END, findBlock, removeBlock, rulesOverLimit } from '../common-rules';
import { SHORT_MEMORY_LIMIT, memoryChars, sensitiveReason } from '../../shared/common-memory';
import { memoryWriteStop } from '../memory-consent';
import type { AppRulesDelivery } from '../engine-contract';
import { hasAgentsLink, outsideFences } from '../migrate/rule-targets';
import { ruleFolderFiles } from '../migrate/work-checkup';
import { instructionKey as ruleKey } from '../../logic/app-instructions';
import { RULE_PLACES, userBase } from '../migrate/other-tool-rules';
import { ENGINE_RULE_FILES } from '../migrate/engine-rule-files';
import { opencodeConfigDir } from '../mcp-import-sources';
import { within } from '../workspace';
import type { FileAccess } from '../files';
import { outsideFolder, type FileTargetDeps } from '../file-targets';
import { samePath } from '../path-compare';
import type { DomainHandlers } from './types';
import { originPath, type WorktreeAt } from '../worktree-origin';
import { AI_RESULT_BYTES } from './ai-result';
import { providerRedactionForms, redactedValueCount } from '../provider-accounts';

/** AI action read fields. The main process bridge sets forAi. */
interface PreviewRun {
  input: EngineInputDeps & { output: ReturnType<typeof createOutputResolver> };
  tools(session: Session, turn: EngineInputRequest['turn']): EngineInputRequest['appTools'];
  dataDirectory: string;
}
interface RulePreview {
  accountHome(account: string): string | undefined;
  preview(...args: Parameters<MemoryContext['previewMemory']>): ReturnType<MemoryContext['previewMemory']> & {
    run: PreviewRun; accountHome?: string; delivery?: AppRulesDelivery; noActions?: boolean; full?: boolean; locale?: string;
  };
}
type AiReadArgs = { forAi?: true; offset?: number };
const isForAi = (value: unknown): boolean => (value as { forAi?: unknown } | null | undefined)?.forAi === true;
const aiReadArgs = (v: Record<string, unknown>): AiReadArgs => v.forAi === true ? { forAi: true, ...(v.offset !== undefined ? { offset: v.offset as number } : {}) } : {};

// Include legacy notice and lock strings in the native page's JSON byte budget.
const viewLabels = {
  'wireWork.rules.lockNotShown': /* i18n-keep: fallback for older clients */ '내용을 보일 수 없는 파일이라 고치지 않아.',
  'wireWork.rules.lockNoWrite': /* i18n-keep: fallback for older clients */ '쓰기 권한이 없는 파일이라 고치지 않아.',
  'wireWork.rules.newFile': /* i18n-keep: fallback for older clients */ '아직 없는 파일이야. 저장하면 새로 만들어.',
  'wireWork.rules.lockOutsideProject': /* i18n-keep: fallback for older clients */ '프로젝트 폴더 밖 파일을 가리키는 링크라 읽기만 해.',
  'wireWork.rules.lockUserRule': /* i18n-keep: fallback for older clients */ '다른 앱과 CLI도 같이 읽는 사용자 규칙이라 여기서는 읽기만 해.',
  'wireWork.rules.lockManaged': /* i18n-keep: fallback for older clients */ '관리 정책 파일은 앱이 고치지 않아.',
  'wireWork.rules.lockMemory': /* i18n-keep: fallback for older clients */ '자동 기억은 적용된 규칙 아래 "기억 열기"에서 고쳐.',
  'wireWork.rules.lockUnknownKind': /* i18n-keep: fallback for older clients */ '엔진이 알린 종류를 앱이 몰라서 읽기만 해.',
  'wireWork.rules.lockNoFolder': /* i18n-keep: fallback for older clients */ '이 대화의 작업 폴더를 확인할 수 없어서 읽기만 해.',
  'wireWork.rules.lockOutsideWorkspace': /* i18n-keep: fallback for older clients */ '이 대화의 작업 폴더 밖 파일이라 읽기만 해.',
  'wireWork.rules.tooLarge': /* i18n-keep: fallback for older clients */ '2 MiB를 넘는 파일은 내용을 보이지 않아.',
  'wireWork.rules.notUtf8': /* i18n-keep: fallback for older clients */ 'UTF-8 텍스트가 아니어서 내용을 보이지 않아.',
} satisfies Partial<Record<WireKey, string>>;
const labels = Object.entries(viewLabels).map(([key, text]) => ({ key, text }));
const fallback: Partial<Record<WireKey, string>> = {
  ...viewLabels,
  'wireWork.rules.reqMemory': /* i18n-keep: fallback for older clients */ '기억 요청을 확인할 수 없어.',
  'wireWork.rules.reqMemoryName': /* i18n-keep: fallback for older clients */ '기억 파일 이름을 확인할 수 없어.',
  'wireWork.rules.reqMemoryVersion': /* i18n-keep: fallback for older clients */ '기억 파일의 버전을 확인할 수 없어.',
  'wireWork.rules.reqProject': /* i18n-keep: fallback for older clients */ '프로젝트 지시 요청을 확인할 수 없어.',
  'wireWork.rules.reqProjectName': /* i18n-keep: fallback for older clients */ '지시 파일 이름을 확인할 수 없어.',
  'wireWork.edit.invalidTextRule': /* i18n-keep: fallback for older clients */ '저장할 규칙 글을 확인할 수 없어.',
  'wireWork.rules.closing': /* i18n-keep: fallback for older clients */ '앱 종료 중이야.',
  'wireWork.rules.fileMissing': /* i18n-keep: fallback for older clients */ '규칙 파일이 옮겨졌거나 없어졌어.',
  'wireWork.rules.savingRule': /* i18n-keep: fallback for older clients */ '같은 규칙 파일을 저장하고 있어. 끝난 뒤 다시 해 줘.',
  'wireWork.rules.projectNotFound': /* i18n-keep: fallback for older clients */ '프로젝트를 찾을 수 없어. 목록을 다시 열어 줘.',
  'wireWork.rules.projectFileMissing': /* i18n-keep: fallback for older clients */ '지시 파일이 옮겨졌거나 없어졌어.',
  'wireWork.rules.outsideCreate': /* i18n-keep: fallback for older clients */ '프로젝트 폴더 밖이라 만들지 않아.',
  'wireWork.rules.savingProject': /* i18n-keep: fallback for older clients */ '같은 지시 파일을 저장하고 있어. 끝난 뒤 다시 해 줘.',
  'wireWork.rules.memoryNotReported': /* i18n-keep: fallback for older clients */ '이 요청에 Claude가 알린 기억 폴더가 아니야.',
  'wireWork.rules.memoryDirGone': /* i18n-keep: fallback for older clients */ '기억 폴더가 없어졌어.',
  'wireWork.rules.memoryFileNotFound': /* i18n-keep: fallback for older clients */ '기억 파일을 찾지 못했어. 목록을 다시 열어 줘.',
  'wireWork.rules.savingMemory': /* i18n-keep: fallback for older clients */ '같은 기억 파일을 저장하고 있어. 끝난 뒤 다시 해 줘.',
  'wireWork.rules.memoryIndexKeep': /* i18n-keep: fallback for older clients */ 'MEMORY.md는 잊을 수 없어.',
  'wireWork.rules.memoryIndexChanged': /* i18n-keep: fallback for older clients */ '색인(MEMORY.md)이 방금 바뀌어 잊지 않았어. 다시 해 줘.',
  'wireWork.rules.reqRuleFile': /* i18n-keep: fallback for older clients */ '열 규칙 파일을 확인할 수 없어.',
  'wireWork.rules.ruleFileNotReported': /* i18n-keep: fallback for older clients */ '이 요청에 엔진이 알린 규칙 파일이 아니야.',
  'wireWork.aiResult.offsetInvalid': /* i18n-keep: fallback for older clients */ 'offset 은 0 이상의 정수여야 합니다.',
  'wireWork.rules.memoryForgetConflict': /* i18n-keep: fallback for older clients */ '파일이 방금 바뀌어 지우지 않았어. 목록을 다시 열어 확인해 줘.',
  'wireWork.rules.memoryForgetConflictIndexed': /* i18n-keep: fallback for older clients */ '색인 줄은 뺐지만 파일이 방금 바뀌어 지우지 않았어. 목록을 다시 열어 확인해 줘.',
  'wireWork.rules.memoryFolderNotReal': /* i18n-keep: fallback for older clients */ '기억 폴더가 실제 폴더가 아니야.',
  'wireWork.rules.targetNoFolder': /* i18n-keep: fallback for older clients */ '파일을 둘 폴더가 없어.',
  'wireWork.rules.targetLinkBroken': /* i18n-keep: fallback for older clients */ '링크가 가리키는 파일이 없어.',
  'wireWork.rules.targetTooLarge': /* i18n-keep: fallback for older clients */ '2 MiB를 넘는 파일이야.',
  'wireWork.rules.targetNotUtf8': /* i18n-keep: fallback for older clients */ 'UTF-8 텍스트가 아니야.',
  'wireWork.rules.removeNoPermission': /* i18n-keep: fallback for older clients */ '이 폴더에서 지울 권한이 없어.',
  'wireWork.rules.removeTooLarge': /* i18n-keep: fallback for older clients */ '2 MiB를 넘는 파일은 지우지 않아.',
  'wireWork.rules.createLimit': /* i18n-keep: fallback for older clients */ '규칙 파일은 2 MiB까지만 저장해.',
  'wireWork.rules.createExistingTooLarge': /* i18n-keep: fallback for older clients */ '2 MiB를 넘는 규칙 파일은 고치지 않아.',
  'wireWork.rules.createFolderChanged': /* i18n-keep: fallback for older clients */ '규칙 파일을 둘 폴더가 바뀌었어.',
  'wireWork.rules.createNoWrite': /* i18n-keep: fallback for older clients */ '이 폴더에 쓸 권한이 없어서 규칙 파일을 만들지 않았어.',
  'wireWork.edit.tooLargeRule': /* i18n-keep: fallback for older clients */ '2 MiB를 넘는 규칙 파일은 고치지 않아.',
  'wireWork.edit.notUtf8Rule': /* i18n-keep: fallback for older clients */ 'UTF-8 텍스트가 아닌 규칙 파일은 고치지 않아.',
  'wireWork.edit.saveLimitRule': /* i18n-keep: fallback for older clients */ '규칙 파일은 2 MiB까지만 저장해.',
  'wireWork.edit.noWrite': /* i18n-keep: fallback for older clients */ '쓰기 권한이 없는 파일이라 고치지 않았어.',
  'wireWork.edit.tempNotFile': /* i18n-keep: fallback for older clients */ '저장할 임시 파일이 일반 파일이 아니야.',
  'wireWork.edit.folderChangedRule': /* i18n-keep: fallback for older clients */ '규칙 파일이 있는 폴더가 바뀌었어. 다시 열어 줘.',
  'wireWork.edit.folderNoWriteRule': /* i18n-keep: fallback for older clients */ '이 폴더에 쓸 권한이 없어서 규칙 파일을 고치지 않았어.',
  'wireWork.edit.keepChangingRule': /* i18n-keep: fallback for older clients */ '저장하는 동안 규칙 파일이 계속 바뀌었어. 잠시 뒤 다시 저장해 줘.',
};

const ruleError = (key: string) => new WireError({ key }, fallback[key as WireKey]);
function requestError(issue: RuleIssue) {
  if (issue.key === 'URIError') return new URIError('URI malformed');
  if (issue.key) return ruleError(issue.key);
  if (issue.code) return fileError({ code: issue.code, why: { call: issue.call, at: issue.at } });
}

const locale = new Intl.DateTimeFormat().resolvedOptions().locale;
const field = (value: unknown) => typeof value === 'string' ? value : '';
const pageOffset = (value: unknown) => value == null ? 0 : typeof value === 'number' ? value : -1;
function masks(enabled: boolean) {
  const keys = enabled ? providerRedactionForms() : [];
  return { forms: utf16(keys.join('')), lengths: keys.map(key => key.length) };
}

function paged(head: Record<string, unknown>, { offset, end, total, next, body }: RulePage) {
  if (offset < 0) throw ruleError('wireWork.aiResult.offsetInvalid');
  return { ...head, offset, end, total, ...(next >= 0 ? { nextOffset: next } : {}),
    text: Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf16le') };
}

// Common rule previews still supply the head from the engine and settings.
function textPage(head: Record<string, unknown>, raw: string, offset: unknown) {
  const { forms, lengths } = masks(true);
  return paged(head, native().rrPage(utf16(raw), JSON.stringify(head), pageOffset(offset), AI_RESULT_BYTES, forms, lengths));
}

function ruleReply(result: RuleReply): unknown {
  const error = requestError(result);
  if (error) throw error;
  if (result.dir) {
    return { folder: { dir: result.dir, exists: result.present, files: result.names.map((name, i) => ({
      name, size: result.sizes[i], modifiedAt: new Date(result.times[i]!).toISOString(),
      ...(result.kinds[i] ? { type: result.kinds[i] } : {}), ...(result.notes[i] ? { description: result.notes[i] } : {}),
    })) } };
  }
  if (!result.answer) return { files: result.items.map((item, i) => {
    const row = JSON.parse(item) as ProjectRuleItem;
    const problem = requestError({ key: result.itemKeys[i]!, code: result.itemCodes[i]!, call: result.itemCalls[i]!, at: result.itemAts[i]! });
    if (!problem) return row;
    const problemI18n = wireOf(problem);
    return { ...row, problem: problem.message, ...(problemI18n ? { problemI18n } : {}) };
  }) };
  const answer = JSON.parse(result.answer);
  // An unreadable conflict originally carried own properties with undefined values.
  if (answer.conflict && !('version' in answer.conflict)) answer.conflict = { version: undefined, ...answer.conflict, text: undefined };
  if (answer.save && !('text' in answer.save.view)) answer.save.view.text = undefined;
  return result.offset < 0 ? answer : paged(answer, result);
}

/** The 32 KiB per-scope limit covers combined body text including disabled blocks. */
function ruleBlock(value: unknown): CommonRuleBlock {
  const block = value as Partial<CommonRuleBlock> | null;
  if (typeof block?.text !== 'string' || (block.enabled !== undefined && typeof block.enabled !== 'boolean')) throw new WireError(wire('wireWork.rules.reqCommon'));
  if (block.text.includes(RULES_END) || /<!--\s*lair:rules:start/.test(block.text)) throw new WireError(wire('wireWork.rules.reqCommonMarker'));
  const engines = block.engines === undefined ? ENGINE_IDS : block.engines;
  if (!Array.isArray(engines) || engines.some(engine => !ENGINE_IDS.includes(engine))) throw new WireError(wire('wireWork.rules.reqCommonEngines'));
  if (block.title !== undefined && (typeof block.title !== 'string' || block.title.length > COMMON_RULE_TITLE_LIMIT)) throw new WireError(wire('wireWork.rules.reqCommon'));
  if (block.projectId !== undefined && (typeof block.projectId !== 'string' || !identifier.test(block.projectId))) throw new WireError(wire('wireWork.rules.reqCommon'));
  return { ...(block.projectId ? { projectId: block.projectId } : {}), ...(typeof block.imported === 'boolean' ? { imported: block.imported } : {}),
    ...(typeof block.sourceSessionId === 'string' && identifier.test(block.sourceSessionId) ? { sourceSessionId: block.sourceSessionId } : {}),
    ...(block.title?.trim() ? { title: block.title.trim() } : {}), text: block.text, engines: ENGINE_IDS.filter(engine => engines.includes(engine)), enabled: block.enabled !== false };
}

type RuleSave = Extract<CommonRulesAction, { kind: 'save' }>;
type ParsedRulesAction = Extract<CommonRulesAction, { kind: 'read' }> |
  { kind: 'file'; scope: RuleScope; file: NonNullable<RuleSave['file']>; expectedRevision: number } |
  ({ kind: 'save'; scope: RuleScope; expectedRevision: number | null; link?: RuleSave['link'] } & ({ blocks: CommonRuleBlock[] } | { text: string; engines: EngineId[] }));

function commonRulesAction(value: unknown): ParsedRulesAction {
  const v = value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined;
  if (!v || (v.scope !== undefined && !RULE_SCOPES.includes(v.scope as RuleScope))) throw new WireError(wire('wireWork.rules.reqCommon'));
  const scope = v.scope as RuleScope | undefined;
  if (v.kind === 'read') {
    if (v.engine !== undefined) {
      if (!ENGINE_IDS.includes(v.engine as EngineId) || (v.sessionId !== undefined && (typeof v.sessionId !== 'string' || !identifier.test(v.sessionId)))) {
        throw new WireError(wire('wireWork.rules.reqCommon'));
      }
      const newChat = v.newChat as NewChatPreview | undefined;
      if (newChat !== undefined && (v.sessionId !== undefined || !newChat || typeof newChat !== 'object' || Array.isArray(newChat)
        || [newChat.projectPath, newChat.projectId, newChat.model, newChat.account].some(item => item !== undefined && typeof item !== 'string')
        || [newChat.temporary, newChat.memoryOff, newChat.webOff].some(item => item !== undefined && typeof item !== 'boolean'))) {
        throw new WireError(wire('wireWork.rules.reqCommon'));
      }
      return { kind: 'read', engine: v.engine as EngineId, ...(v.sessionId ? { sessionId: v.sessionId } : { newChat }), ...aiReadArgs(v) };
    }
    if (v.forAi !== true) return { kind: 'read' };
    const index = v.blockIndex ?? 0;
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) throw new WireError(wire('wireWork.rules.reqCommon'));
    return { kind: 'read', scope, blockIndex: index, ...aiReadArgs(v),
      ...(typeof v.revision === 'number' && Number.isSafeInteger(v.revision) && v.revision >= 0 ? { revision: v.revision } : {}) };
  }
  if (v.kind !== 'save' || !scope) throw new WireError(wire('wireWork.rules.reqCommon'));
  const expectedRevision = expectedRevisionOf(v.expectedRevision);
  if (v.file || v.link) {
    if (expectedRevision === null || v.blocks !== undefined || v.text !== undefined || (v.file && v.link)) throw new WireError(wire('wireWork.rules.reqCommon'));
    const { file, link } = v as RuleSave;
    if (file && (scope === 'user' || file.keep) && (file.account === undefined || typeof file.account === 'string') && ENGINE_IDS.includes(file.engine) && typeof file.path === 'string' && (file.version === null || (typeof file.version === 'string' && /^[a-f0-9]{64}$/.test(file.version)))
      && (file.keep ? (file.keep === 'rule' || file.keep === 'file') && Number.isSafeInteger(file.blockIndex) && !!file.version : typeof file.text === 'string' && file.text.length <= COMMON_RULE_FILE_TEXT_LIMIT)) {
      return { kind: 'file', file, scope, expectedRevision };
    }
    if (scope === 'user' && link && Array.isArray(link.engines) && link.engines.length && link.engines.every(engine => ENGINE_IDS.includes(engine))
      && typeof link.path === 'string' && (!link.path || isAbsolute(link.path) && /\.md$/i.test(link.path))) {
      return { kind: 'save', link, scope, blocks: [], expectedRevision };
    }
    throw new WireError(wire('wireWork.rules.reqCommon'));
  }
  if (v.blocks !== undefined) {
    if (!Array.isArray(v.blocks) || v.text !== undefined || v.engines !== undefined || expectedRevision === null) throw new WireError(wire('wireWork.rules.reqCommon'));
    return { kind: 'save', scope, blocks: v.blocks.map(ruleBlock), expectedRevision };
  }
  if (!Array.isArray(v.engines)) throw new WireError(wire('wireWork.rules.reqCommonEngines'));
  const { text, engines } = ruleBlock(v);
  return { kind: 'save', scope, text, engines, expectedRevision };
}

/** Revision read before save or undo. Reject missing revisions from older clients with an error code. Explicit null bypasses checking for phone protocol v1. */
function expectedRevisionOf(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  throw new WireError(wire('wireWork.rules.revisionRequired'), /* i18n-keep: for AI */ 'expectedRevision 이 없어. common-rules.read 로 그 범위의 revision 을 읽고 expectedRevision 으로 보내.', 'rules-revision-required');
}

/** Settings accessed by rule requests. */
type RuleSettingKey = 'commonRules' | 'appActionsEnabled' | 'answerLanguage';

/** The service wraps these dependencies in arrow functions at construction. Call them at point of use. */
export interface RuleRequestDeps {
  /** Use only the required file methods. Call deps.files.<name>(…) on the original service object to preserve method binding. */
  files: Pick<FileAccess, 'readRuleTarget' | 'writeRuleFile' | 'replaceRuleFile' | 'removeRuleFile'>;
  /** Look up a session by ID (sessions.get). */
  session(id: string): Session | undefined;
  /** Look up a project by ID (projects.get). */
  project(id: string): Project | undefined;
  /** Validate the project folder and return its real path (checkedProject with original arguments). */
  checkedProject(path: string, name?: string): string;
  /** Read the service closing flag. */
  closing(): boolean;
  /** Read storageError or an empty string. */
  storageError(): string;
  /** App workspace and the boundary used for opening files. */
  targets: Pick<FileTargetDeps, 'workspacePath' | 'fileRoot'>;
  /** Shared memory tables, which also hold the rules. */
  memories: CommonMemoryTables;
  /** Read current settings. Their commonRules hold only links and the revision. */
  rulesSettings(): Readonly<Pick<AppSettings, RuleSettingKey>>;
  /** Copy the latest settings, edit only this field and save before updating memory (src/backend/settings-commit.ts). Preserve memory on failure. */
  commitSettings(edit: (draft: Pick<AppSettings, RuleSettingKey>) => void): void;
  /** Report actual rule, instruction or memory changes once per request. The service increments the change counter and calls changed. */
  rulesChanged(): void;
}

type Accounts = ReadonlyMap<EngineId, string[]>;

// Reuse the import table for tool rule locations. AGENTS.md is shared across tools.
const toolRoots = { home: homedir(), env: process.env, platform: process.platform };
function homeFor(engine: EngineId): string | undefined {
  const home = homedir();
  const env = process.env;
  const homes: Partial<Record<EngineId, string>> = {
    claude: env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude'),
    codex: env.CODEX_HOME?.trim() || join(home, '.codex'),
    opencode: opencodeConfigDir(env, home),
    kiro: env.KIRO_HOME?.trim() || join(home, '.kiro'),
    qwen: env.QWEN_HOME?.trim() || join(home, '.qwen'),
  };
  return homes[engine];
}

const config: RuleViewConfig = {
  home: toolRoots.home, win: toolRoots.platform === 'win32',
  homes: (['codex', 'claude', 'opencode', 'kiro', 'qwen'] as const).map(id => ({ id, root: homeFor(id)! })),
  places: RULE_PLACES.map(({ base, path, shape, tool, suffix }) => ({ path, root: userBase(base, toolRoots) ?? '', shape, tool, suffix: suffix ?? [] })),
};
const accountsOf = (active?: Accounts) => Array.from(active ?? [], ([id, accounts]) => ({ id, accounts }));
const native = () => storeNative<MemoryNative>();
let state: RuleViewState | undefined;
const view = () => state ??= native().rvOpen(config);
// An async entry holds its state until it settles, so it borrows one no synchronous check uses.
const spareViews: RuleViewState[] = [];
async function borrowView<T>(run: (lent: RuleViewState) => Promise<T>): Promise<T> {
  const lent = spareViews.pop() ?? native().rvOpen(config);
  const result = await run(lent);
  spareViews.push(lent);
  return result;
}
const allowedPath = (path: string, active: Accounts) => native().rvAllowed(view(), accountsOf(active), path);
const allowedPaths = (paths: string[], active: Accounts) => native().rvPaths(view(), accountsOf(active), paths);
const instructionFileText = (text: string, active: Accounts) => native().rvText(view(), accountsOf(active), text) ?? text;

function projectBlocks(blocks: CommonRuleBlock[], active?: Accounts, revision = 0, expected: number | null = null, split = -1, legacy = false, targets: EngineId[] = [], paths: string[] = []) {
  return native().rvScope(view(), accountsOf(active), !!active, revision,
    blocks.map(({ text, engines, projectId, title, enabled }) => ({ text, engines, meta: split < 0 ? '' : JSON.stringify([projectId, title, enabled]) })),
    targets, paths, split, legacy, expected ?? -1);
}

async function ruleSpots(paths: string[], active: Accounts) {
  const api = native();
  const spots = await borrowView(lent => api.rrSpots(lent, new api.PruvCancel(), accountsOf(active), paths));
  // Only Node can spell a resolved filename that is not UTF-8.
  const foreign = spots.filter(spot => spot.foreign);
  if (foreign.length) {
    const names = await Promise.all(foreign.map(spot => realpath(paths[spot.index]).catch(() => '')));
    const allowed = allowedPaths(names, active);
    foreign.forEach((spot, i) => { spot.real = names[i]; spot.blocked = !!names[i] && !allowed[i]; });
  }
  return new Map(spots.map(spot => [paths[spot.index], spot]));
}

function requireTarget(allowed: unknown): asserts allowed {
  if (!allowed) throw new WireError(wire('wireWork.rules.reqCommonEngines'));
}

export function createRuleRequests(deps: RuleRequestDeps, activeAccounts: () => Accounts, worktreeAt: WorktreeAt) {
  /** Linked files and revisions from settings with the rules stored in the memory table. */
  const rulesNow = () => settingsWithRules(deps.rulesSettings(), deps.memories).commonRules;
  /** Track real paths of rule files being saved to prevent concurrent saves to one file. */
  const ruleWrites = new Set<string>();
  /** insideOnly marks a connected device that may not open files outside the workspace. */
  function requireInside(folder: string, insideOnly: boolean): void {
    if (insideOnly && outsideFolder(deps.targets, folder)) throw new WireError(wire('wireRemote.refuse.outsideFilesOff'), '원격에서 작업 폴더 밖 파일 보기가 꺼져 있어.');
  }
  /**
   * Use touch to flag actual rule, instruction or memory changes and notify once at the end, even on failure.
   * Keep flags per request because requests can overlap.
   */
  async function tracked<T>(run: (touch: () => void) => Promise<T>): Promise<T> {
    let touched = false;
    try { return await run(() => { touched = true; }); }
    finally { if (touched) deps.rulesChanged(); }
  }

  function fileRequest<T>(domain: RuleRequestFacts['domain'], value: unknown, inside: boolean, page = false): Promise<T> {
    return tracked(async touch => {
      const action = value && typeof value === 'object' ? value as Record<string, unknown> : {};
      const { kind, sessionId, turnId, projectId, path, name, version, text, offset, forAi } = action;
      const session = domain !== 'project' && typeof sessionId === 'string' ? deps.session(sessionId) : undefined;
      const turn = session?.turns.find(item => item.id === turnId);
      const file = domain === 'rule' ? turn?.rules?.files?.find(item => item.path === path) : undefined;
      const account = turn?.execution ? turn.execution.account?.id : session?.account;
      const active = accountsOf(activeAccounts());
      const project = domain === 'project' && typeof projectId === 'string' ? deps.project(projectId) : undefined;
      let folder = domain === 'memory' ? turn?.rules?.memoryDir ?? '' : '';
      let folderError: unknown;
      try {
        if (project) folder = deps.checkedProject(project.path, '프로젝트 폴더');
        else if (session && (file?.kind === 'project' || file?.kind === 'local')) folder = deps.checkedProject(session.projectPath);
      } catch (error) { folderError = error; }

      const api = native();
      const stop = new api.PruvCancel();
      const facts: RuleRequestFacts = {
        domain, kind: field(kind), session: field(sessionId), turn: field(turnId), project: field(projectId),
        path: field(path), name: field(name), quoted: JSON.stringify(field(domain === 'rule' ? path : name)),
        version: field(version), hasVersion: typeof version === 'string',
        units: typeof text === 'string' ? text.length : -1, ai: forAi === true, page: page && kind === 'read',
        offset: pageOffset(offset), bytes: AI_RESULT_BYTES, lengths: [], labels, platform: platformCode(process.platform),
        locale, active, account: account ?? 'default', engine: turn?.execution?.engine ?? session?.engine ?? 'codex',
        reported: !!(file || project), category: file?.kind ?? '', folder, closing: deps.closing(), inside,
        names: PROJECT_RULE_NAMES, creatable: CREATABLE_PROJECT_RULES,
        specs: project ? active.map(({ id }) => {
          const spec = ENGINE_RULE_FILES[id as EngineId];
          return { engine: id, files: [...spec.files, ...spec.fallback] };
        }) : [],
      };
      // A connected device's file root depends on the resolved directory. Do not enumerate it until allowed.
      let checked = '';
      let result: RuleReply;
      for (;;) {
        const count = redactedValueCount();
        const { forms, lengths } = masks(facts.page);
        result = await borrowView(lent => api.rrRequest(lent, stop, { ...facts, lengths }, forms, checked));
        if (result.resolved) {
          const latest = activeAccounts();
          if (JSON.stringify(active) !== JSON.stringify(accountsOf(latest))) requireTarget(allowedPath(result.resolved, latest));
        }
        if (result.inside) {
          requireInside(result.inside, inside);
          if (domain === 'memory') { checked = result.inside; continue; }
        }
        // A provider may have registered another secret while the file was open.
        if (result.offset >= 0 && count !== redactedValueCount()) continue;
        break;
      }
      if (result.key === 'wireWork.rules.projectFolder') {
        const { reason, reasonEn } = wireReason(folderError);
        const details = { detail: reason, detailEn: reasonEn };
        throw new WireError(wire('wireWork.rules.projectFolder', details), `프로젝트 폴더를 확인할 수 없어. ${message(folderError)}`);
      }
      if (result.closing && deps.closing()) throw ruleError('wireWork.rules.closing');
      const plan = { domain: result.planDomain, kind: result.planKind, path: result.planPath, real: result.planReal, name: result.planName,
        version: result.planVersion, busy: result.planBusy, display: result.planDisplay, quoted: result.planQuoted };
      if (!plan.real) return ruleReply(result) as T;
      if (ruleWrites.has(plan.real)) throw ruleError(plan.busy);
      ruleWrites.add(plan.real);
      try {
        const saved = await borrowView(lent => api.rrCommit(lent, stop, active, plan, facts.platform, randomUUID(), field(text)));
        if (saved.touched) touch();
        return ruleReply(saved) as T;
      } finally { ruleWrites.delete(plan.real); }
    });
  }

  function readRuleFile(sessionId: unknown, turnId: unknown, path: unknown, insideOnly = false) {
    return fileRequest<RuleFileView>('rule', { kind: 'read', sessionId, turnId, path }, insideOnly);
  }
  function writeRuleFile(sessionId: unknown, turnId: unknown, path: unknown, version: unknown, text: unknown, insideOnly = false) {
    return fileRequest<RuleFileSave>('rule', { kind: 'write', sessionId, turnId, path, version, text }, insideOnly);
  }
  const projectRules = (value: unknown, insideOnly = false) => fileRequest<ProjectRulesResult>('project', value, insideOnly);
  const projectRulesForAi = (value: unknown, insideOnly = false) => fileRequest<unknown>('project', value, insideOnly, true);
  const memory = (value: unknown, insideOnly = false) => fileRequest<MemoryResult>('memory', value, insideOnly);
  const memoryForAi = (value: unknown, insideOnly = false) => fileRequest<unknown>('memory', value, insideOnly, true);

  const defaultPath = join(homedir(), 'AGENTS.md');
  function globalPath(engine: EngineId, accountHome?: string) {
    const home = accountHome ?? homeFor(engine);
    const name = ENGINE_RULE_FILES[engine].home?.files.find(file => !file.includes('.override.'));
    return home && name ? join(home, name) : defaultPath;
  }

  // Avoid rereading and hashing during transmission. Reflect replacements, link changes and content edits on the next request.
  type RuleRead = Awaited<ReturnType<FileAccess['readRuleTarget']>>;
  const copies = new Map<string, { stamp: string; read: RuleRead }>();
  async function readSource({ real: path, file, size, stamp }: RuleSpot) {
    if (!file) return;
    const copy = copies.get(path);
    if (copy?.stamp === stamp) return copy.read;
    const read = await deps.files.readRuleTarget(path).catch(() => undefined);
    if (read?.version && size <= 2 * 1024 * 1024) {
      if (copies.size >= 16 && !copy) copies.delete(copies.keys().next().value!);
      copies.set(path, { stamp, read });
    }
    return read;
  }

  // Use current file contents for runs and previews. Skip file access for runs without settings.
  async function commonRulesText(engine: EngineId, folder: string, preview?: InstructionPreview, accountHome?: string, worker = false, account?: string, selection?: Accounts, memoryOff = false): Promise<string | undefined> {
    const settings = rulesNow();
    if (!settings && !preview) return undefined;
    const active = selection ?? activeAccounts();
    if (!active.get(engine)?.includes(account ?? 'default')) return undefined;
    const link = settings?.user?.links?.[engine];
    const root = deps.targets.workspacePath();
    // A managed worktree or copy stands for the folder it was made from, so the rules of that folder follow it.
    const origin = originPath(folder, worktreeAt, id => deps.project(id)?.path);
    const parts: { scope: RuleScope; index: number; text: string }[] = [];
    for (const scope of RULE_SCOPES) {
      const setting = settings?.[scope];
      if (memoryOff || !setting || (scope === 'workspace' && (!folder || !root || !(within(root, folder) || within(root, origin))))) continue;
      const { rows } = projectBlocks(setting.blocks, active);
      let index = -1;
      setting.blocks.forEach((block, i) => {
        if (!rows[i].visible) return;
        index++;
        if (block.projectId) {
          const project = deps.project(block.projectId);
          if (!project || !folder || !(within(project.path, folder) || within(project.path, origin))) return;
        }
        if (!block.enabled || !block.engines.includes(engine)) return;
        const text = rows[i].same ? block.text : rows[i].text;
        if (text.trim()) parts.push({ scope, index, text });
      });
    }
    if (!parts.length && !link && !preview) return undefined;
    const targets = await Promise.all([
      commonRuleTargets('user', active, engine, undefined, accountHome),
      ...(folder && !(worker && engine === 'codex') ? [commonRuleTargets('workspace', active, engine, folder)] : []),
    ]);
    const seen = new Set<string>();
    const texts = new Set<string>();
    const sources: InstructionPreview['sources'] = [];
    let remaining = ENGINE_RULE_FILES[engine].combinedLimit;
    // Resolve every listed file in one call. Imports found while reading are looked up one at a time.
    const listed = [...targets[0], ...targets[1] ?? []].map(target => target.path).concat(link ? [link] : []);
    const spots = await ruleSpots(listed, active);
    const known = new Set(listed);
    async function include(path: string, scope: RuleScope, linked = false) {
      const spot = (known.has(path) ? spots : await ruleSpots([path], active)).get(path);
      if (!spot) return;
      const real = spot.real;
      if (spot.blocked) {
        if (preview && linked) delete preview.link;
        return;
      }
      if (!real || (!linked && seen.has(real))) return;
      const read = await readSource(spot);
      if (!read?.version || read.text === undefined) return;
      let text = instructionFileText(read.text, active);
      // Exclude path-specific and manual rules from always-on rules.
      const header = !linked && text.startsWith('---') && text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
      if (header && /^(?:paths:|inclusion:\s*(?:manual|fileMatch))/m.test(header)) return;
      if (scope === 'workspace' && remaining !== undefined) {
        if (!remaining) return;
        const bytes = Buffer.from(text);
        if (bytes.length > remaining) text = bytes.subarray(0, remaining).toString('utf8');
        remaining = Math.max(0, remaining - bytes.length);
      }
      const body = ruleKey(text);
      const marked = findBlock(text).block?.body;
      if (linked && (seen.has(read.realPath) || texts.has(body))) {
        if (preview) sources.push({ path, realPath: read.realPath, text, scope, version: read.version, linked, omitted: true, fileText: text !== read.text ? read.text : undefined });
        return;
      }
      seen.add(read.realPath);
      const outside = marked ? removeBlock(text).replace(/^(?:[ \t]*\r?\n)+/, '') : undefined;
      if (outside) texts.add(ruleKey(outside));
      if (marked) texts.add(ruleKey(marked));
      texts.add(body);
      sources.push({ path, realPath: read.realPath, text, scope, version: read.version, marked, outside, linked,
        fileText: preview && text !== read.text ? read.text : undefined, ...(preview && !(folder && within(folder, read.realPath)) ? { outsideFolder: true as const } : {}) });
      if (engine === 'claude' && !linked && /CLAUDE\.md$/i.test(path)) {
        const visible = outsideFences(text);
        if (hasAgentsLink(visible, 'CLAUDE.md')) await include(join(dirname(path), 'AGENTS.md'), scope);
        if (hasAgentsLink(visible, '.claude/CLAUDE.md')) await include(join(dirname(path), '..', 'AGENTS.md'), scope);
        if (visible.split(/\r?\n/).some(line => ['@~/AGENTS.md', '@' + defaultPath].includes(line.trim()))) await include(defaultPath, scope);
      }
    }
    for (const target of targets[0]) await include(target.path, 'user');
    for (const target of targets[1] ?? []) await include(target.path, 'workspace');
    if (link) await include(link, 'user', true);
    const rules: string[] = [];
    for (const { scope, index, text } of parts) {
      const key = ruleKey(text);
      if (texts.has(key)) { preview?.duplicates[scope].push(index); continue; }
      texts.add(key);
      preview?.included[scope].push(index);
      rules.push(text);
    }
    if (preview) {
      preview.files = sources.map(item => item.path);
      preview.sources = sources;
      preview.ruleText = rules.join('\n\n');
    }
    return [...sources.filter(item => item.linked && !item.omitted).map(item => item.text), ...rules].filter(Boolean).join('\n\n') || undefined;
  }

  function projectRuleTarget(root: string, path: string) {
    return PROJECT_RULE_NAMES.some(name => samePath(path, join(root, name)));
  }

  async function instructions(engine: EngineId, sessionId: string | undefined, memory: RulePreview, newChat?: NewChatPreview, active = activeAccounts()) {
    const session = sessionId ? deps.session(sessionId) : undefined;
    if (sessionId && !session) throw new WireError(wire('wireWork.rules.reqCommon'));
    const selected = session?.engine === engine ? session.account ?? 'default' : newChat?.account;
    const accountId = selected ?? active.get(engine)?.[0];
    requireTarget(accountId && active.get(engine)?.includes(accountId));
    const account = accountId === 'default' ? undefined : accountId;
    const path = newChat?.projectPath ?? (newChat?.projectId ? deps.project(newChat.projectId)?.path : undefined);
    const folder = session?.projectPath ?? (path ? deps.checkedProject(path) : newChat ? '' : deps.targets.workspacePath() ?? '');
    const { language, binding, light, text, run, accountHome, delivery, noActions, full, locale, ...details } = memory.preview(session, engine, { ...newChat, account });
    const on = deps.rulesSettings().appActionsEnabled !== false;
    const source = session ?? newChat;
    const sections = {
      engine, memory: !light && !source?.temporary && !source?.memoryOff, web: session ? session.web?.off !== true : !newChat?.webOff,
      guides: canReadMoreOn(on, session ?? { temporary: newChat?.temporary || undefined }, engine, { threadId: binding?.threadId }),
    };
    const version = appInstructionsInfo(language, on && !noActions, sections).version;
    const pending = delivery && appRulesPending(delivery, binding, session?.turns ?? [], version);
    let base = binding?.threadId && pending === false ? '' : appRulesText(language, on && !noActions, sections);
    if (base && engine === 'codex') {
      base = codexRulesBody(base, language, Boolean(full), false, !accountHome)!;
    }
    const answerLanguage = resolveAnswerLanguage({ locale, setting: deps.rulesSettings().answerLanguage ?? 'screen',
      previous: session ? previousAnswerLanguage(session) : undefined });
    const answer = answerLanguageLine(answerLanguage, language);
    const preview: InstructionPreview = { ...details, base, answer, memoryText: text, defaultPath, globalPath: globalPath(engine, accountHome),
      link: deps.rulesSettings().commonRules?.user?.links?.[engine], text: '', included: { user: [], workspace: [] },
      duplicates: { user: [], workspace: [] }, files: [], sources: [] };
    const links = deps.rulesSettings().commonRules?.user?.links;
    if (links) {
      const ids = [...active.keys()];
      const allowed = await linksAvailable(ids.map(id => links[id]), active);
      preview.linkEngines = ids.filter((_, index) => allowed[index]);
      if (!preview.linkEngines.includes(engine)) delete preview.link;
    }
    const common = await commonRulesText(engine, folder, preview, accountHome, false, accountId, active, source?.memoryOff);
    const pathToCreate = preview.link ?? preview.globalPath;
    const parent = await realpath(dirname(pathToCreate)).catch(() => undefined);
    if (parent) preview.creationPath = join(parent, basename(pathToCreate));
    const project = source?.projectId ? deps.project(source.projectId) : undefined;
    const root = project?.path ?? deps.targets.workspacePath();
    for (const file of preview.sources) {
      // Other engines also read linked shared files, so Lair leaves them untouched.
      if (file.marked) file.canTidy = file.scope === 'user' ? !await sharedRule(engine, file.path, file.realPath) : Boolean(root && projectRuleTarget(root, file.path) && within(root, file.realPath));
    }
    let context = [common, text, answer].filter(Boolean).join('\n\n');
    if (session && !session.settingsAssistant) {
      const prepared = await run.input.output(session, engine, true);
      const turn: EngineInputRequest['turn'] = {
        id: '', prompt: '', status: 'running', reply: '', progress: '', usage: null, createdAt: session.createdAt, answerLanguage,
        execution: { engine, model: session.model, projectPath: folder, approvalPolicy: 'on-request', sandbox: 'read-only',
          account: account ? { id: account, name: '' } : undefined, outputFolder: 'path' in prepared ? prepared.path : undefined,
          folders: session.noFolder ? undefined : pinRunFolders(engine, project, true, { dataDirectory: run.dataDirectory }) },
      };
      // Preserve runtime memory and delivery fingerprints. Reuse previously collected file contents.
      const result = await engineRequestText({ ...run.input, commonRules: async () => ({ text: common, active }), memoryText: () => text,
        pickBlocks: (_, __, thread, blocks) => pickContextBlocks(engine, thread, binding, blocks).send,
      }, { session, turn, language, reattached: [], resumeThreadId: binding?.threadId,
        appTools: run.tools(session, turn), preview(_before, after) {
          preview.answer = after.filter(Boolean).join('\n\n');
        } });
      context = result.context ?? '';
    }
    preview.text = [base, context].filter(Boolean).join('\n\n');
    return preview;
  }

  async function saveGlobal(action: Extract<ParsedRulesAction, { kind: 'file' }>, touch: () => void, memory?: RulePreview) {
    const { file, expectedRevision } = action;
    const { engine, version, path, keep, blockIndex } = file;
    const active = activeAccounts();
    const account = file.account ?? active.get(engine)?.[0];
    requireTarget(account && active.get(engine)?.includes(account) && allowedPath(path, active));
    const accountHome = account !== 'default' && memory ? memory.accountHome(account) : undefined;
    const targets = await commonRuleTargets('user', active, engine, undefined, accountHome);
    const link = deps.rulesSettings().commonRules?.user?.links?.[engine];
    const project = keep && file.projectId && deps.project(file.projectId);
    const root = project ? deps.checkedProject(project.path) : keep && deps.targets.workspacePath();
    const projectTarget = root && projectRuleTarget(root, path);
    const userTarget = path === link || path === globalPath(engine, accountHome) || targets.some(target => target.path === path)
      || (engine === 'claude' && (path === defaultPath || targets.some(target => path === join(dirname(target.path), 'AGENTS.md') || path === join(dirname(target.path), '..', 'AGENTS.md'))));
    if (!projectTarget && !userTarget) throw new WireError(wire('wireWork.rules.reqCommon'));
    const read = await deps.files.readRuleTarget(path);
    requireTarget(allowedPath(read.realPath, active));
    if (read.problemI18n) throw new WireError(read.problemI18n);
    if (projectTarget && root && !within(root, read.realPath)) throw new WireError(wire('wireWork.rules.lockOutsideProject'));
    const { scope } = action;
    const { setting: { blocks, revision }, changed } = commonScopeSetting(scope, active, expectedRevision);
    const conflict = () => new WireError(wire('wireWork.rules.conflict', { scope, revision }), undefined, 'rules-conflict');
    if (changed || read.realPath !== (file.realPath ?? (version === null ? path : undefined)) || (read.exists ? read.version : null) !== version) throw conflict();
    if (deps.closing()) throw new WireError(wire('wireWork.rules.closing'));
    if (ruleWrites.has(read.realPath)) throw new WireError(wire('wireWork.rules.savingRule'));
    if (keep) {
      // When the workspace is home, a project-like path such as ~/AGENTS.md may have user scope.
      if ((!projectTarget || userTarget) && await sharedRule(engine, path, read.realPath)) throw new WireError(wire('wireWork.rules.linkedCopy'));
      const index = blockIndex!;
      const block = blocks[index];
      const marked = findBlock(read.text ?? '').block;
      if (!marked || !block || !block.enabled || !block.engines.includes(engine) || ruleKey(marked.body) !== ruleKey(block.text)) throw conflict();
      if (keep === 'file') {
        saveRules({ kind: 'save', scope, blocks: blocks.filter((_, i) => i !== index), expectedRevision }, touch, active);
        return;
      }
    }
    ruleWrites.add(read.realPath);
    try {
      const result = version === null
        ? await deps.files.replaceRuleFile(read.realPath, null, () => Buffer.from(file.text!))
        : await deps.files.writeRuleFile(read.realPath, version, keep ? removeBlock(read.text!) : file.text!);
      if (result.conflict) throw conflict();
      touch();
    } finally { ruleWrites.delete(read.realPath); }
  }

  /** Lair skips user rule files that are links or resolve to the same file as another engine's rules or a linked shared file. */
  async function sharedRule(engine: EngineId, path: string, real: string) {
    if ((await lstat(path).catch(() => undefined))?.isSymbolicLink()) return true;
    const others = new Set(Object.values(deps.rulesSettings().commonRules?.user?.links ?? {}).filter((item): item is string => Boolean(item)));
    // Collect all user-scoped files read by other engines, including home files, rules directories and AGENTS.md followed by Claude.
    await Promise.all(ENGINE_IDS.filter(id => id !== engine).map(async id => {
      const home = homeFor(id);
      const table = ENGINE_RULE_FILES[id].home;
      if (!home || !table) { others.add(defaultPath); return; }
      for (const name of table.files) others.add(join(home, name));
      if (id === 'claude') others.add(join(home, 'AGENTS.md')).add(defaultPath);
      await Promise.all(table.folders.map(async folder => {
        for (const name of await readdir(join(home, folder)).catch(() => [])) others.add(join(home, folder, name));
      }));
    }));
    const reals = await Promise.all([...others].map(other => realpath(other).catch(() => other)));
    return reals.some(other => samePath(other, real));
  }

  async function linksAvailable(paths: (string | undefined)[], active: Accounts) {
    const allowed = allowedPaths(paths.map(path => path ?? ''), active);
    const resolved = await Promise.all(paths.map((path, i) => path && allowed[i] ? realpath(path).catch(() => '') : ''));
    const real = allowedPaths(resolved, active);
    return paths.map((path, i) => !path || allowed[i] && (!resolved[i] || real[i]));
  }

  async function checkLink(link: NonNullable<RuleSave['link']>) {
    const active = activeAccounts();
    const saved = deps.rulesSettings().commonRules?.user?.links;
    const paths = [link.path, ...link.engines.map(engine => saved?.[engine])];
    requireTarget((await linksAvailable(paths, active)).every(Boolean));
  }

  function commonRules(value: unknown, memory?: RulePreview): Promise<CommonRulesView> {
    return tracked(async touch => {
      const action = commonRulesAction(value);
      if (action.kind === 'save' && action.link) await checkLink(action.link);
      if (action.kind === 'file') await saveGlobal(action, touch, memory);
      // Internal import and undo read the entire stored list and actual revision.
      const accounts = activeAccounts();
      const active = memory ? accounts : undefined;
      if (action.kind === 'save') saveRules(action, touch, active);
      const scopes = {} as CommonRulesView['scopes'];
      if (action.kind === 'read' && action.engine && memory && active) {
        for (const scope of RULE_SCOPES) scopes[scope] = { ...commonScopeSetting(scope, active).setting, targets: [] };
        return { scopes, preview: await instructions(action.engine, action.sessionId, memory, action.newChat, active) };
      }
      for (const scope of RULE_SCOPES) {
        const targets = (await Promise.all([...accounts].map(([id, ids]) => {
          const account = ids[0];
          if (!memory && account !== 'default') return [];
          const home = scope === 'user' && account !== 'default' && memory ? memory.accountHome(account) : undefined;
          return commonRuleTargets(scope, accounts, id, undefined, home, false);
        }))).flat();
        scopes[scope] = { ...commonScopeSetting(scope, active).setting, targets };
      }
      return { scopes };
    });
  }

  /** No await between revision check and save. Older UIs change only the first block's text and targets. */
  function saveRules(action: Extract<ParsedRulesAction, { kind: 'save' }>, touch: () => void, active: Accounts | undefined, source?: string): void {
    if (deps.closing()) throw new WireError(wire('wireWork.rules.closing'));
    if (deps.storageError()) throw new WireError(wire('wireWork.rules.storageStopped', { detail: deps.storageError() }));
    const { scope, expectedRevision } = action;
    const current = rulesNow()?.[scope];
    const saved = current?.revision ?? 0;
    const originals: RuleBlock[] = current?.blocks ?? [];
    const links = { ...current?.links };
    const legacy = !('blocks' in action);
    const input: RuleBlock[] = legacy ? [{ text: action.text, engines: action.engines, enabled: true }] : action.blocks;
    const all = [...originals, ...input];
    const link = action.link;
    const { rows, picks, first, revision, allowed, changed } = projectBlocks(all, active, saved, expectedRevision, link ? -1 : originals.length, legacy, link?.engines,
      link ? [link.path, ...link.engines.map(id => links[id] ?? '')] : []);
    if (changed) {
      throw new WireError(wire('wireWork.rules.conflict', { scope, revision }), undefined, 'rules-conflict');
    }
    requireTarget(allowed);
    if (link) {
      for (const engine of link.engines) {
        if (link.path) links[engine] = link.path;
        else delete links[engine];
      }
    }
    // Native picks reference the original or proposed block, preserving its other metadata.
    const blocks: RuleBlock[] = picks.map(({ index, part, keep }) => {
      const block = all[index];
      const row = rows[index];
      if (part === -3) return block;
      if (part === -1) return { ...block, engines: row.hidden };
      if (part >= 0) return { ...block, text: row.pieces[part], engines: row.engines };
      const next = legacy && index === originals.length
        ? { ...originals[first], text: block.text, engines: block.engines, enabled: originals[first]?.enabled ?? true } : block;
      return { ...next, ...(keep >= 0 ? { id: originals[keep].id } : {}), engines: row.engines,
        ...(active && source ? { sourceSessionId: source, imported: undefined } : {}) };
    });
    if (!action.link && rulesOverLimit(blocks)) throw new WireError(wire('wireWork.rules.reqCommonSize'));
    bumpRules(scope, 1, links);
    if (!action.link) saveRuleRows(deps.memories, scope, blocks);
    touch();
  }

  /** Raise a scope's revision so a screen that read the old rules cannot save over the new ones. */
  function bumpRules(scope: RuleScope, by: number, links = deps.rulesSettings().commonRules?.[scope]?.links): void {
    const setting = { blocks: [], ...(Object.keys(links ?? {}).length ? { links } : {}), updatedAt: new Date().toISOString(), revision: (deps.rulesSettings().commonRules?.[scope]?.revision ?? 0) + by };
    deps.commitSettings(draft => { draft.commonRules = { ...draft.commonRules, [scope]: setting }; });
  }

  function memoryView() {
    return { config, active: accountsOf(activeAccounts()) };
  }

  function commonScopeSetting(scope: RuleScope, active?: Accounts, expected?: number) {
    const setting = rulesNow()?.[scope];
    const stored: RuleBlock[] = setting?.blocks ?? [];
    const { rows, revision, changed } = projectBlocks(stored, active, setting?.revision, expected);
    const blocks: CommonRuleBlock[] = stored.flatMap(({ id: _id, ...block }, i) => {
      const row = rows[i];
      return row.visible ? [{ ...block, text: row.same ? block.text : row.text, engines: row.engines, ...(row.imported ? { imported: true } : {}) }] : [];
    });
    const result: Omit<CommonRulesView['scopes'][RuleScope], 'targets'> = { blocks, text: blocks[0]?.text ?? '', engines: blocks[0]?.engines ?? (active ? [...active.keys()] : [...ENGINE_IDS]),
      ...(setting ? { updatedAt: setting.updatedAt } : {}), revision };
    return { setting: result, changed };
  }

  /** AI reads one block at a time. Avoid copying the full text into responses even after saving. */
  async function commonRulesForAi(value: unknown, memory: RulePreview): Promise<unknown> {
    const action = commonRulesAction(value);
    if (action.kind === 'save' && action.link) await checkLink(action.link);
    const active = activeAccounts();
    const summary = (scope: RuleScope) => {
      const { revision, blocks, engines } = commonScopeSetting(scope, active).setting;
      return { revision, blockCount: blocks.length, size: blocks.reduce((sum, block) => sum + Buffer.byteLength(block.text), 0), engines };
    };
    if (action.kind === 'file') {
      await tracked(touch => saveGlobal(action, touch, memory));
      return { scope: action.scope, ...summary(action.scope) };
    }
    if (action.kind === 'save') {
      const { sessionId: id, turnId } = (value as { aiSource?: { sessionId?: string; turnId?: string } }).aiSource ?? {};
      if (!action.link) {
        const session = id ? deps.session(id) : undefined;
        const stop = memoryWriteStop(session, session?.turns.find(turn => turn.id === turnId), other => deps.session(other));
        if (stop) throw new WireError(stop.errorI18n);
        const current = commonScopeSetting(action.scope, active).setting.blocks;
        const kept = new Set(current.flatMap(block => [block.text, block.title]));
        const written = 'blocks' in action ? action.blocks.flatMap(block => [block.text, block.title]) : [action.text];
        if (written.some(text => text && !kept.has(text) && sensitiveReason(text))) throw new WireError(wire('wireWork.memory.sensitive'));
        // An AI writes short items. It may still shorten a long item that a person wrote.
        const texts = 'blocks' in action ? action.blocks.map(block => block.text) : [action.text];
        const limit = Math.max(SHORT_MEMORY_LIMIT, ...current.filter(block => !texts.includes(block.text)).map(block => memoryChars(block.text)));
        const long = texts.find(text => !kept.has(text) && memoryChars(text) > limit);
        if (long !== undefined) throw new WireError(wire('wireWork.memory.itemLimit', { limit: SHORT_MEMORY_LIMIT, chars: memoryChars(long) }));
      }
      saveRules(action, deps.rulesChanged, active, id);
      return { scope: action.scope, ...summary(action.scope) };
    }
    if (action.engine) {
      const { text, included, files, reused, link, globalPath, defaultPath, creationPath, sources, duplicates } = await instructions(action.engine, action.sessionId, memory, action.newChat, active);
      return textPage({ engine: action.engine, included, files, reused, link, globalPath, defaultPath, creationPath, duplicates,
        versions: sources.filter(item => item.scope === 'user').map(({ path, realPath, version }) => ({ path, realPath, version })) }, text, action.offset);
    }
    if (!action.scope) return { scopes: Object.fromEntries(RULE_SCOPES.map(scope => [scope, summary(scope)])) };
    const { setting: { revision, blocks }, changed } = commonScopeSetting(action.scope, active, action.revision);
    const blockIndex = changed ? 0 : action.blockIndex ?? 0;
    const head = { revision, ...(changed ? { changed: true } : {}), scope: action.scope, blockCount: blocks.length, blockIndex };
    if (!blocks.length) return head;
    const block = blocks[blockIndex];
    if (!block) throw new WireError(wire('wireWork.rules.reqCommon'));
    return textPage({ ...head, title: block.title, engines: block.engines, enabled: block.enabled, projectId: block.projectId, sourceSessionId: block.sourceSessionId, imported: block.imported }, block.text, changed ? undefined : action.offset);
  }

  /** Apply per-engine file precedence and Git boundaries. */
  async function commonRuleTargets(scope: RuleScope, active: Accounts, only?: EngineId, root = deps.targets.workspacePath(), accountHome?: string, detailed = true): Promise<CommonRulesTarget[]> {
    if (scope === 'workspace' && !root) return [];
    const groups = await Promise.all((only ? [only] : [...active.keys()]).map(async engine => {
      const table = ENGINE_RULE_FILES[engine];
      const folder = scope === 'user' ? accountHome ?? homeFor(engine) : root;
      const names = scope === 'user' ? table.home : table;
      const targets: CommonRulesTarget[] = [];
      if (!folder || !names) return targets;
      const folders = [folder];
      const gitAt = (dirs: readonly string[]) => agentTools().ruleMarked(dirs.map(dir => join(dir, '.git')));
      if (scope === 'workspace' && detailed && table.walk !== 'folder') {
        const above: string[] = [];
        for (let cursor = folder; dirname(cursor) !== cursor; cursor = dirname(cursor)) above.push(dirname(cursor));
        // A git walk ends at the nearest repository below the file system root, and stays in the folder without one.
        const end = table.walk === 'git' ? await gitAt([folder, ...above].slice(0, above.length)) : above.length;
        if (end > 0) folders.unshift(...above.slice(0, end).reverse());
      }
      const collect = async (candidates: readonly string[]) => {
        const listed = folders.map(dir => candidates.flatMap(name => {
          if (scope === 'workspace' && table.rootOnly?.includes(name) && dir !== folders[0]) return [];
          const path = join(dir, name);
          if (scope === 'workspace' && engine === 'claude' && samePath(path, join(homedir(), '.claude', 'CLAUDE.md'))) return [];
          return [path];
        }));
        const spots = await ruleSpots(listed.flat(), active);
        for (const paths of listed) {
          let taken = false;
          for (const path of paths) {
            const spot = spots.get(path);
            if (!spot || spot.blocked) continue;
            const { real, file, size } = spot;
            if (taken || !real || names.pick === 'first' && !(file && size > 0)) continue;
            targets.push({ engine, path, realPath: real, exists: true, state: 'plain', consented: false });
            taken = names.pick === 'first';
          }
        }
      };
      await collect(names.files);
      if (!targets.length && scope === 'workspace') await collect(table.fallback);
      if (!targets.length && engine === 'opencode' && scope === 'user' && active.get('claude')?.includes('default')) {
        const path = join(homedir(), '.claude', 'CLAUDE.md');
        const spot = (await ruleSpots([path], active)).get(path);
        if (spot?.real && !spot.blocked) targets.push({ engine, path, realPath: spot.real, exists: true, state: 'plain', consented: false });
      }
      if (detailed) {
        const near = new Set([folder]);
        if (scope === 'workspace' && table.ruleFolders.length) {
          const nearest = [...folders].reverse();
          const at = await gitAt(nearest);
          if (at >= 0) near.add(nearest[at]);
        }
        for (const dir of near) {
          for (const sub of scope === 'user' ? table.home?.folders ?? [] : table.ruleFolders) {
            if (table.rootOnly?.includes(sub) && dir !== folders[0]) continue;
            const files = await ruleFolderFiles(join(dir, sub));
            const allowed = allowedPaths(files.map(file => file.path), active);
            for (const [i, { path }] of files.entries()) {
              if (!allowed[i]) continue;
              targets.push({ engine, path, realPath: path, exists: true, state: 'plain', consented: false });
            }
          }
        }
      }
      return targets;
    }));
    return groups.flat();
  }

  // The runtime calls five handlers via ruleHandlers and three AI variants (forAi). Keep remaining functions private.
  return {
    activeAccounts,
    async requestRules(engine: EngineId, folder: string, home?: string, account?: string, memoryOff?: boolean) {
      if (!deps.rulesSettings().commonRules) return undefined;
      const active = activeAccounts();
      const text = await commonRulesText(engine, folder, undefined, home, false, account, active, memoryOff);
      return { text, active };
    },
    migration: { files: deps.files, commonRules, selection() {
      const active = activeAccounts();
      return { enabled: (id: string) => active.has(id as EngineId), allowed: (path: string) => allowedPath(path, active) };
    } },
    readRuleFile,
    writeRuleFile,
    commonRules,
    memoryView,
    /** The memory list changed a rule. An expired rule also counts in the revision, so step past it. */
    ruleEdited(place: RuleScope) { bumpRules(place, 2); deps.rulesChanged(); },
    memory,
    projectRules,
    commonRulesForAi,
    commonRulesText,
    memoryForAi,
    projectRulesForAi,
  };
}

export type RuleRequests = ReturnType<typeof createRuleRequests>;

export type RuleKind = 'read-rule-file' | 'write-rule-file' | 'common-rules' | 'memory' | 'project-rules';

/** Handlers by kind preserve runtime.ts arguments and return values. The runtime awaits promises. */
export function ruleHandlers(rules: RuleRequests, preview: MemoryContext['previewMemory'], provider: (id: string) => { home: string; provider?: ProviderLink } | undefined, run: PreviewRun, policy: (engine: EngineId, session?: Session) => { delivery: AppRulesDelivery; noActions?: boolean; full: boolean; locale?: string }): DomainHandlers<RuleKind> {
  const memory: RulePreview = {
    accountHome: id => provider(id)?.home,
    preview(session, engine, newChat) {
      const account = session?.engine === engine ? session.account : newChat?.account;
      const ref = account && account !== 'default' ? provider(account) : undefined;
      return { ...preview(session, engine, newChat, ref?.provider?.config), ...policy(engine, session), run, accountHome: ref?.home };
    },
  };
  return {
    'read-rule-file': request => rules.readRuleFile(request.sessionId, request.turnId, request.path, request.insideOnly === true),
    'write-rule-file': request => rules.writeRuleFile(request.sessionId, request.turnId, request.path, request.version, request.text, request.insideOnly === true),
    'common-rules': request => isForAi(request.action) ? rules.commonRulesForAi(request.action, memory) : rules.commonRules(request.action, memory),
    'memory': request => (isForAi(request.action) ? rules.memoryForAi : rules.memory)(request.action, request.insideOnly === true),
    'project-rules': request => (isForAi(request.action) ? rules.projectRulesForAi : rules.projectRules)(request.action, request.insideOnly === true),
  };
}
