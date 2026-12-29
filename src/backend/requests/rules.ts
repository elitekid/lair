// Rule files, project instructions, shared rules and engine file memory.
// Avoid service and runtime imports. Read only commonRules and update it via commitSettings. The runtime calls ruleHandlers.
import { randomUUID } from 'node:crypto';
import { platformCode, utf16 } from '../checkpoint-native';
import { fileError } from '../files-native';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ENGINE_IDS, type EngineId, type RuleFileSave, type RuleFileView, type CommonRulesAction, type CommonRulesView, type CommonRulesTarget, type RuleScope, type SentFrom, type MemoryResult, PROJECT_RULE_NAMES, type Project, type ProjectRuleItem, type ProjectRulesResult, type Session } from '../../shared/contracts';
import { message } from './common';
import { wire, wireOf, WireError, type WireKey } from '../../shared/i18n/wire';
import { wireReason } from '../wire-reason';
import type { ProviderLink } from '../local-context';
import { engineRequestText, type EngineInputDeps, type EngineInputRequest } from '../engine-input';
import type { createOutputResolver } from '../output-folder';
import { pinRunFolders } from '../project-folders';
import { pickContextBlocks } from '../sent-context';
import type { MemoryContext } from '../memory-context';
import { CREATABLE_PROJECT_RULES, COMMON_RULE_TITLE_LIMIT, COMMON_RULE_FILE_TEXT_LIMIT, type InstructionPreview, type NewChatPreview } from '../../shared/rules-types';
import type { AppSettings } from '../store';
import { previousAnswerLanguage } from '../../logic/answer-language';
import { answerLanguageLine, resolveAnswerLanguage } from '../../shared/engine-text';
import { appInstructionsInfo, appRulesPending, codexRulesBody, appRulesText } from '../app-rules-delivery';
import { canReadMoreOn } from '../delivery-queue';
import { resolvedNames, rulePlan, saveRuleRows, type RulePlan } from '../rule-rows';
import type { CommonMemoryTables } from '../common-memory-store';
import { storeNative, type MemoryNative, type RuleViewConfig, type RuleViewState, type RuleIssue, type RuleReply, type RulePage, type RuleRequestFacts, type CommonRulePaths, type CommonRuleFacts, type CommonRuleChecked, type MemoryTurnFacts } from '../store-native';
import { COMMON_MEMORY_LIMITS, SHORT_MEMORY_LIMIT, SENSITIVE_PATTERNS } from '../../shared/common-memory';
import type { AppRulesDelivery } from '../engine-contract';
import { RULE_PLACES, userBase } from '../migrate/other-tool-rules';
import { ENGINE_RULE_FILES } from '../migrate/engine-rule-files';
import { opencodeConfigDir } from '../mcp-import-sources';
import type { FileAccess } from '../files';
import { outsideFolder, type FileTargetDeps } from '../file-targets';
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
const isForAi = (value: unknown): boolean => (value as { forAi?: unknown } | null | undefined)?.forAi === true;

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

type RuleRead = Extract<CommonRulesAction, { kind: 'read' }>;
type RuleSave = Extract<CommonRulesAction, { kind: 'save' }>;
type RuleSource = { sessionId?: string; turnId?: string };
type Assembled = Pick<InstructionPreview, 'defaultPath' | 'globalPath' | 'link' | 'linkEngines' | 'creationPath' | 'text' | 'included' | 'duplicates' | 'files' | 'sources' | 'ruleText'> & {
  common?: string; versions: { path: string; realPath: string; version: string }[];
};

/** Settings accessed by rule requests. */
type RuleSettingKey = 'commonRules' | 'appActionsEnabled' | 'answerLanguage';

/** The service wraps these dependencies in arrow functions at construction. Call them at point of use. */
export interface RuleRequestDeps {
  /** Use only the required file methods. Call deps.files.<name>(…) on the original service object to preserve method binding. */
  files: Pick<FileAccess, 'readRuleTarget' | 'replaceRuleFile' | 'removeRuleFile'>;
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
function engineHomes(): Partial<Record<EngineId, string>> {
  const home = homedir();
  const env = process.env;
  return {
    claude: env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude'),
    codex: env.CODEX_HOME?.trim() || join(home, '.codex'),
    opencode: opencodeConfigDir(env, home),
    kiro: env.KIRO_HOME?.trim() || join(home, '.kiro'),
    qwen: env.QWEN_HOME?.trim() || join(home, '.qwen'),
  };
}

const startupHomes = engineHomes();
const config: RuleViewConfig = {
  home: toolRoots.home, win: toolRoots.platform === 'win32',
  homes: (['codex', 'claude', 'opencode', 'kiro', 'qwen'] as const).map(id => ({ id, root: startupHomes[id]! })),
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

function requireTarget(allowed: unknown): asserts allowed {
  if (!allowed) throw new WireError(wire('wireWork.rules.reqCommonEngines'));
}

export function createRuleRequests(deps: RuleRequestDeps, activeAccounts: () => Accounts, worktreeAt: WorktreeAt) {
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

  const memoryView = () => ({ config, active: accountsOf(activeAccounts()) });

  function paths(active: Accounts, memory?: RulePreview, root = deps.targets.workspacePath() ?? ''): CommonRulePaths {
    const roots = engineHomes();
    const engines = ENGINE_IDS.map(name => {
      const table = ENGINE_RULE_FILES[name];
      return {
        name, walk: { root: 0, git: 1, folder: 2 }[table.walk], files: table.files, first: table.pick === 'first',
        fallback: table.fallback, folders: table.ruleFolders, rootOnly: table.rootOnly ?? [],
        hasLimit: table.combinedLimit !== undefined, limit: table.combinedLimit ?? 0,
        hasHome: !!table.home, home: roots[name] ?? '', homeFiles: table.home?.files ?? [],
        homeFolders: table.home?.folders ?? [], homeFirst: table.home?.pick === 'first',
      };
    });
    const homes = Array.from(active, ([id, [account]]) => ({
      id, root: (account && account !== 'default' ? memory?.accountHome(account) : undefined) ?? roots[id] ?? '',
    }));
    const links = Object.entries(deps.rulesSettings().commonRules?.user?.links ?? {}).map(([id, path]) => ({ id, root: path ?? '' }));
    return { platform: platformCode(process.platform), engines, active: accountsOf(active), homes, links, root, names: PROJECT_RULE_NAMES, foreign: [] };
  }

  // Supply the same conversation facts as the shared-memory request. cm_consent
  // decides which of the source turns must contain a person's own words.
  function sourceTurns(source?: RuleSource): MemoryTurnFacts[] {
    const words = (text: string, from: SentFrom | undefined, message: unknown, delivery = false) => ({
      text, via: from?.via ?? '', scheduled: !!(from && 'scheduled' in from && from.scheduled),
      ai: !!(from && 'ai' in from && from.ai), message: !!message, delivery,
    });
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

  function plan(mode: CommonRuleFacts['mode'], q: CommonRulePaths, filter: boolean, ai: boolean, input: {
    action?: unknown; checked?: Omit<CommonRuleChecked, 'replacement'>; place?: RuleScope;
    engine?: EngineId; account?: string; session?: Session; projectPath?: string; linked?: boolean;
  }): RulePlan {
    const { session, action, checked, projectPath, place } = input;
    const facts: CommonRuleFacts = {
      mode, filter, ai, at: new Date().toISOString(), engines: ENGINE_IDS, closing: deps.closing(), storage: deps.storageError(),
      ...COMMON_MEMORY_LIMITS, short: SHORT_MEMORY_LIMIT, title: COMMON_RULE_TITLE_LIMIT, fileLimit: COMMON_RULE_FILE_TEXT_LIMIT,
      patterns: SENSITIVE_PATTERNS, turns: ai ? sourceTurns((action as { aiSource?: RuleSource } | null)?.aiSource) : [],
      engine: input.engine ?? '', found: !!session, sessionEngine: session?.engine ?? '',
      account: input.account ?? session?.account ?? 'default', busy: !!checked && ruleWrites.has(checked.real), linked: !!input.linked,
    };
    const result = rulePlan(deps.memories, config, q, facts, {
      settings: deps.rulesSettings().commonRules, action, checked, place, projectPath,
      session: session && { projectPath: session.projectPath, temporary: session.temporary, memoryOff: session.memoryOff,
        webOff: session.web?.off === true, settingsAssistant: !!session.settingsAssistant },
    });
    const { key } = result;
    if (key === 'wireWork.rules.revisionRequired') {
      throw new WireError(wire(key), /* i18n-keep: for AI */ 'expectedRevision 이 없어. common-rules.read 로 그 범위의 revision 을 읽고 expectedRevision 으로 보내.', 'rules-revision-required');
    }
    if (key === 'wireWork.rules.conflict') throw conflict(result);
    if (key === 'wireWork.rules.storageStopped') throw new WireError(wire(key, { detail: facts.storage }));
    if (key === 'wireWork.memory.itemLimit') throw new WireError(wire(key, { limit: SHORT_MEMORY_LIMIT, chars: result.chars! }));
    if (key) throw new WireError({ key });
    return result;
  }

  function conflict(result: RulePlan) {
    return new WireError(wire('wireWork.rules.conflict', { scope: result.scope!, revision: result.revision! }), undefined, 'rules-conflict');
  }

  // Keep this synchronous from the revision check through both writes.
  function commit(result: RulePlan, touch: () => void) {
    if (!result.setting) return;
    const { scope, setting } = result;
    deps.commitSettings(draft => { draft.commonRules = { ...draft.commonRules, [scope!]: setting }; });
    if (result.change) saveRuleRows(deps.memories, result.change);
    touch();
  }

  // Rule file lookups run off the backend thread. Names only Node can spell go back with its spelling.
  async function looked<T>(q: CommonRulePaths, run: (lent: RuleViewState, paths: CommonRulePaths) => Promise<string>): Promise<T> {
    for (let paths = q;;) {
      const data = JSON.parse(await borrowView(lent => run(lent, paths))) as T & { foreign?: string[] };
      if (!data.foreign) return data;
      paths = { ...paths, foreign: [...paths.foreign, ...await resolvedNames(data.foreign)] };
    }
  }

  // The plan leaves the settings list empty. Fill it after the save has been committed.
  async function listed(result: RulePlan, q: CommonRulePaths, filter: boolean): Promise<RulePlan['answer']> {
    if (result.list) {
      const found = await looked<Record<RuleScope, CommonRulesTarget[]>>(q, (lent, paths) => native().ruTargetLists(lent, new (native().PruvCancel)(), paths, filter));
      const { scopes } = result.answer as CommonRulesView;
      scopes.user.targets = found.user;
      scopes.workspace.targets = found.workspace;
    }
    return result.answer;
  }

  async function assemble(q: CommonRulePaths, result: RulePlan, folder: string, accountHome: string | undefined, worker: boolean,
    off: boolean, preview?: { base: string; memory?: string; answer: string; ai?: boolean }): Promise<Assembled> {
    const api = native();
    const engine = result.engine!;
    const origin = originPath(folder, worktreeAt, id => deps.project(id)?.path);
    const parts = result.parts!.map(({ projectId, ...part }) => ({
      ...part, project: !!projectId, root: projectId ? deps.project(projectId)?.path ?? '' : '',
    }));
    const ask = {
      engine, account: result.account!, folder, origin, workspace: deps.targets.workspacePath() ?? '',
      home: accountHome ?? '', custom: accountHome !== undefined, worker, preview: !!preview, ai: !!preview?.ai,
      hasLinks: !!deps.rulesSettings().commonRules?.user?.links, off, parts,
      base: preview?.base ?? '', memory: preview?.memory ?? '', answer: preview?.answer ?? '',
    };
    const read = (paths: CommonRulePaths) => borrowView(lent => api.ruText(lent, new api.PruvCancel(), paths, ask));
    const data = JSON.parse(await read(q)) as Assembled & { foreign?: string[] };
    return data.foreign ? JSON.parse(await read({ ...q, foreign: await resolvedNames(data.foreign) })) as Assembled : data;
  }

  async function commonRulesText(engine: EngineId, folder: string, preview?: InstructionPreview, accountHome?: string,
    worker = false, account = 'default', selection?: Accounts, memoryOff = false): Promise<string | undefined> {
    const q = paths(selection ?? activeAccounts());
    const result = plan('text', q, true, false, { engine, account });
    const data = await assemble(q, result, folder, accountHome, worker, memoryOff,
      preview && { base: preview.base, memory: preview.memoryText, answer: preview.answer ?? '' });
    if (preview && data.sources) {
      const { included, duplicates, files, sources, ruleText } = data;
      Object.assign(preview, { included, duplicates, files, sources, ruleText });
    }
    return data.common;
  }

  async function instructions(result: RulePlan, q: CommonRulePaths, session: Session | undefined, memory: RulePreview,
    newChat: NewChatPreview | undefined, active: Accounts, ai: boolean, offset: unknown) {
    const engine = result.engine!;
    const account = result.account === 'default' ? undefined : result.account;
    const folder = result.check ? deps.checkedProject(result.folder!) : result.folder!;
    const { language, binding, light, text, run, accountHome, delivery, noActions, full, locale, ...details } = memory.preview(session, engine, { ...newChat, account });
    const on = deps.rulesSettings().appActionsEnabled !== false;
    const source = session ?? newChat;
    const sections = {
      engine, memory: !light && result.memory, web: result.web,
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
    const project = source?.projectId ? deps.project(source.projectId) : undefined;
    const data = await assemble({ ...q, root: project?.path ?? q.root }, result, folder, accountHome, false, !!result.off, { base, memory: text, answer, ai });
    const { common, defaultPath, globalPath, link, included, duplicates, files, sources, linkEngines, ruleText, creationPath, versions } = data;
    // Preserve insertion order of optional properties for the UI and the AI byte budget.
    const preview: InstructionPreview = { ...details, base, answer, memoryText: text, defaultPath, globalPath,
      link, text: data.text, included, duplicates, files, sources,
      ...(linkEngines ? { linkEngines } : {}), ruleText, ...(creationPath ? { creationPath } : {}) };
    const head = ai ? { engine, included, files, reused: preview.reused, link, globalPath, defaultPath, creationPath, duplicates, versions } : undefined;
    if (result.run && session) {
      const prepared = await run.input.output(session, engine, true);
      const turn: EngineInputRequest['turn'] = {
        id: '', prompt: '', status: 'running', reply: '', progress: '', usage: null, createdAt: session.createdAt, answerLanguage,
        execution: { engine, model: session.model, projectPath: folder, approvalPolicy: 'on-request', sandbox: 'read-only',
          account: account ? { id: account, name: '' } : undefined, outputFolder: 'path' in prepared ? prepared.path : undefined,
          folders: session.noFolder ? undefined : pinRunFolders(engine, project, true, { dataDirectory: run.dataDirectory }) },
      };
      // Preserve runtime memory and delivery fingerprints. Reuse previously collected file contents.
      let tail: string[] = [];
      const delivered = await engineRequestText({ ...run.input, commonRules: async () => ({ text: common, active }), memoryText: () => text,
        pickBlocks: (_, __, thread, blocks) => pickContextBlocks(engine, thread, binding, blocks).send,
      }, { session, turn, language, reattached: [], resumeThreadId: binding?.threadId,
        appTools: run.tools(session, turn), preview(_before, after) {
          tail = after.map(field);
        } });
      const { forms, lengths } = masks(ai);
      const final = native().ruDelivered(base, delivered.context ?? '', tail, head ? JSON.stringify(head) : '', pageOffset(offset), AI_RESULT_BYTES, forms, lengths);
      if (head) return paged(head, final);
      preview.text = final.text;
      preview.answer = final.answer;
    } else if (head) return textPage(head, preview.text, offset);
    return { ...result.answer, preview };
  }

  async function saveGlobal(action: RuleSave, first: RulePlan, q: CommonRulePaths, memory: RulePreview | undefined,
    ai: boolean, touch: () => void) {
    const file = action.file!;
    const accountHome = first.account !== 'default' ? memory?.accountHome(first.account!) : undefined;
    const project = file.keep && file.projectId ? deps.project(file.projectId) : undefined;
    const root = project ? deps.checkedProject(project.path) : q.root;
    const api = native();
    const stop = new api.PruvCancel();
    const checked = await borrowView(lent => api.ruGlobal(lent, stop, { ...q, root }, {
      engine: file.engine, home: accountHome ?? '', custom: accountHome !== undefined, path: file.path, keep: file.keep || '',
    }));
    const error = requestError(checked);
    if (error) {
      // The shared-file reader surfaced the wire text without editor fallback strings.
      const problem = wireOf(error);
      throw problem ? new WireError(problem) : error;
    }
    const { replacement, ...read } = checked;
    const result = plan('checked', q, !!memory, ai, { action, checked: read });
    if (!result.write) {
      commit(result, touch);
      return listed(result, q, !!memory);
    }
    ruleWrites.add(read.real);
    try {
      const write = { domain: 'common', kind: result.kind!, path: file.path, real: read.real, name: '',
        version: file.version ?? '', busy: '', display: '', quoted: '' };
      const pending = borrowView(lent => api.rrCommit(lent, stop, q.active, write, q.platform, randomUUID(), result.replace ? replacement : file.text!));
      const saved = await pending;
      const failure = requestError(saved);
      if (failure) throw failure;
      if (saved.answer === 'conflict') throw conflict(result);
      touch();
    } finally { ruleWrites.delete(read.real); }
    const after = paths(activeAccounts(), memory);
    return listed(plan('after', after, !!memory, ai, { action: { scope: action.scope } }), after, !!memory);
  }

  function commonRequest(value: unknown, memory: RulePreview | undefined, ai: boolean): Promise<unknown> {
    return tracked(async touch => {
      let active = activeAccounts();
      let q = paths(active, memory);
      const read = value as RuleRead | null;
      const session = typeof read?.sessionId === 'string' ? deps.session(read.sessionId) : undefined;
      const chat = read?.newChat;
      const projectPath = typeof chat?.projectId === 'string' ? deps.project(chat.projectId)?.path : undefined;
      let result = plan('request', q, !!memory, ai, { action: value, session, projectPath });
      if (result.links) {
        const links = result.links;
        requireTarget((await looked<{ ok: boolean }>(q, (lent, paths) => native().ruLinkCheck(lent, new (native().PruvCancel)(), paths, links))).ok);
        // Another save may have landed during the check. Plan again from the current accounts and links.
        active = activeAccounts();
        q = paths(active, memory);
        result = plan('request', q, !!memory, ai, { action: value, session, projectPath, linked: true });
      }
      if (result.file) return saveGlobal(value as RuleSave, result, q, memory, ai, touch);
      commit(result, touch);
      if (result.engine && memory) return instructions(result, q, session, memory, chat, active, ai, read?.offset);
      if (result.page !== undefined) return textPage(result.answer as Record<string, unknown>, result.page, result.restart ? undefined : read?.offset);
      return listed(result, q, !!memory);
    });
  }

  const commonRules = (value: unknown, memory?: RulePreview) => commonRequest(value, memory, false) as Promise<CommonRulesView>;
  const commonRulesForAi = (value: unknown, memory: RulePreview) => commonRequest(value, memory, true);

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
    ruleEdited(place: RuleScope) { commit(plan('bump', paths(new Map(), undefined, ''), false, false, { place }), deps.rulesChanged); },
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
