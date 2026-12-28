// Rule files, project instructions, shared rules and engine file memory.
// Avoid service and runtime imports. Read only commonRules and update it via commitSettings. The runtime calls ruleHandlers.
import { createHash } from 'node:crypto';
import { access, lstat, readdir, realpath } from 'node:fs/promises';
import { agentTools, type RuleSpot } from '../agent-tools-native';
import { constants as fsConstants } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { ENGINE_IDS, type EngineId, type RuleFile, type RuleFileSave, type RuleFileView, type CommonRulesAction, type CommonRulesTarget, type CommonRulesView, type RuleScope, RULE_SCOPES, type MemoryAction, type MemoryResult, PROJECT_RULE_NAMES, type Project, type ProjectRuleItem, type ProjectRuleName, type ProjectRulesAction, type ProjectRulesResult, type Session } from '../../shared/contracts';
import { message, identifier } from './common';
import { wire, wireOf, WireError, type WireText } from '../../shared/i18n/wire';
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
import type { CommonMemoryTables, MemoryEdit } from '../common-memory-store';
import type { CommonMemory } from '../../shared/common-memory-types';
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
import { type FileAccess, memoryFileName } from '../files';
import { outsideFolder, type FileTargetDeps } from '../file-targets';
import { samePath } from '../path-compare';
import type { DomainHandlers } from './types';
import { originPath, type WorktreeAt } from '../worktree-origin';
import { alignOffset, fitSlice, offsetOf } from './ai-result';
import { redactProviderKeys } from '../provider-accounts';

/** AI action read fields. The main process bridge sets forAi and offsetOf validates offset on use. */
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

/**
 * Return the revision first in head and a page of text. Mask linked account keys before slicing to avoid exposing fragments across pages.
 * offset, end, total and nextOffset are UTF-16 positions in the masked text.
 */
function textPage(head: Record<string, unknown>, raw: string, offset: unknown): Record<string, unknown> {
  const text = redactProviderKeys(raw);
  const total = text.length;
  const start = alignOffset(text, Math.min(offsetOf(offset), total));
  const build = (body: string, end: number) => ({ ...head, offset: start, end, total, ...(end < total ? { nextOffset: end } : {}), text: body });
  const { body, end } = fitSlice(text, start, build);
  return build(body, end);
}

/**
 * AI instruction or memory file with revision first and UI wire text omitted. Leave files without text unpaged.
 * If expected from the previous page differs from the current revision, set changed and restart at the first page regardless of offset.
 */
function ruleViewPage(view: RuleFileView, offset: unknown, expected?: string): Record<string, unknown> {
  const { version, text, noticeI18n: _noticeI18n, lockI18n: _lockI18n, ...rest } = view;
  const changed = expected !== undefined && expected !== version;
  const head = { ...(version !== undefined ? { version } : {}), ...(changed ? { changed: true } : {}), ...rest };
  return text === undefined ? head : textPage(head, text, changed ? undefined : offset);
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/** Editing restriction with legacy text (lock) and a localized UI wire key (lockI18n). */
type RuleLock = { lock: string; lockI18n: WireText };
const NOT_SHOWN_LOCK: RuleLock = { lock: /* i18n-keep: fallback for older clients without lockI18n */ '내용을 보일 수 없는 파일이라 고치지 않아.', lockI18n: wire('wireWork.rules.lockNotShown') };
const NO_WRITE_LOCK: RuleLock = { lock: /* i18n-keep: fallback for older clients without lockI18n */ '쓰기 권한이 없는 파일이라 고치지 않아.', lockI18n: wire('wireWork.rules.lockNoWrite') };

/** Memory requests require a nonhidden .md filename without path separators. */
function memoryAction(value: unknown): MemoryAction {
  const v = value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined;
  if (!v || typeof v.sessionId !== 'string' || !identifier.test(v.sessionId) || typeof v.turnId !== 'string' || !identifier.test(v.turnId)) {
    throw new WireError(wire('wireWork.rules.reqMemory'), '기억 요청을 확인할 수 없어.');
  }
  const base = { sessionId: v.sessionId, turnId: v.turnId };
  if (v.kind === 'list') return { kind: 'list', ...base };
  if (typeof v.name !== 'string' || !memoryFileName(v.name)) throw new WireError(wire('wireWork.rules.reqMemoryName'), '기억 파일 이름을 확인할 수 없어.');
  if (v.kind === 'read') return { kind: 'read', ...base, name: v.name, ...aiReadArgs(v), ...(v.forAi === true && typeof v.version === 'string' ? { version: v.version } : {}) };
  if (typeof v.version !== 'string' || !/^[a-f\d]{64}$/.test(v.version)) throw new WireError(wire('wireWork.rules.reqMemoryVersion'), '기억 파일의 버전을 확인할 수 없어.');
  if (v.kind === 'forget') return { kind: 'forget', ...base, name: v.name, version: v.version };
  if (v.kind === 'write' && typeof v.text === 'string' && v.text.length <= 2 * 1024 * 1024) return { kind: 'write', ...base, name: v.name, version: v.version, text: v.text };
  throw new WireError(wire('wireWork.rules.reqMemory'), '기억 요청을 확인할 수 없어.');
}

/** Project instruction requests accept only predefined filenames. */
function projectRulesAction(value: unknown): ProjectRulesAction & AiReadArgs {
  const v = value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined;
  if (!v || typeof v.projectId !== 'string' || !identifier.test(v.projectId)) throw new WireError(wire('wireWork.rules.reqProject'), '프로젝트 지시 요청을 확인할 수 없어.');
  if (v.kind === 'list') return { kind: 'list', projectId: v.projectId, ...aiReadArgs(v) };
  if (!PROJECT_RULE_NAMES.includes(v.name as ProjectRuleName)) throw new WireError(wire('wireWork.rules.reqProjectName'), '지시 파일 이름을 확인할 수 없어.');
  const name = v.name as ProjectRuleName;
  if (v.kind === 'read') return { kind: 'read', projectId: v.projectId, name, ...aiReadArgs(v), ...(v.forAi === true && typeof v.version === 'string' ? { version: v.version } : {}) };
  if (v.kind === 'write' && typeof v.version === 'string' && /^[a-f\d]{64}$/.test(v.version) && typeof v.text === 'string' && v.text.length <= 2 * 1024 * 1024) {
    return { kind: 'write', projectId: v.projectId, name, version: v.version, text: v.text };
  }
  throw new WireError(wire('wireWork.rules.reqProject'), '프로젝트 지시 요청을 확인할 수 없어.');
}

/** Return the empty file revision for missing instructions. Saving with this revision creates a file only if absent. */
const EMPTY_RULE_VERSION = createHash('sha256').update(Buffer.alloc(0)).digest('hex');

/** Instruction files that can be created when missing. Show others only when present. */
const CREATABLE_RULES: ReadonlySet<ProjectRuleName> = new Set<ProjectRuleName>(CREATABLE_PROJECT_RULES);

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
  files: Pick<FileAccess, 'readRuleFile' | 'readRuleTarget' | 'writeRuleFile' | 'replaceRuleFile' | 'removeRuleFile' | 'listMemoryFolder'>;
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
const pathKey = (path: string) => '/' + path.replace(/\\/g, '/').toLowerCase().replace(/^\/+/, '');
const toolRoots = { home: homedir(), env: process.env, platform: process.platform };
const toolPaths = RULE_PLACES.map(({ base, path, shape, tool, suffix }) => {
  const root = userBase(base, toolRoots);
  return { path: pathKey(root ? join(root, path) : path), anchored: Boolean(root), shape, tool, suffix };
});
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

const homePaths = (['codex', 'claude', 'opencode', 'kiro', 'qwen'] as const).map(id => ({
  id, root: pathKey(homeFor(id)!).replace(/\/+$/, ''),
}));

function allowedPath(path: string, active: Accounts) {
  if (!active.size) return false;
  const key = pathKey(path.startsWith('~/') ? join(toolRoots.home, path.slice(2)) : path);
  const account = /\/engine-homes\/([^/]+)\/([^/]+)(?:\/|$)/.exec(key);
  if (account && !active.get(account[1] as EngineId)?.includes(account[2])) return false;
  for (const { id, root } of homePaths) {
    if ((key === root || key.startsWith(root + '/')) && !active.get(id)?.includes('default')) return false;
  }
  if (key.endsWith('/agent.md')) return active.has('grok');
  if (key.endsWith('/agents.override.md') || key.endsWith('/.codex/agents.md')) return active.has('codex');
  if (/\/claude(?:\.local)?\.md$/.test(key) || key.endsWith('/.claude/agents.md') || key.includes('/.claude/rules/')) return active.has('claude');
  if (key.includes('/.agents/rules/') || key.endsWith('/.agents/agents.md')) return active.has('agy');
  if (key.includes('/.kiro/steering/') || key.endsWith('/.kiro/agents.md')) return active.has('kiro');
  if (/\/qwen(?:\.local)?\.md$/.test(key) || key.endsWith('/.qwen/agents.md') || key.includes('/.qwen/rules/')) return active.has('qwen');
  if (key.endsWith('/.config/opencode/agents.md')) return active.has('opencode');
  for (const item of toolPaths) {
    if (item.anchored && !key.startsWith(item.path)) continue;
    const file = item.anchored ? key === item.path : key.endsWith(item.path);
    const tree = item.shape === 'tree' || item.shape === 'file-or-tree';
    const suffix = !item.suffix || item.suffix.some(ext => key.endsWith(ext));
    if (item.shape === 'mode-file' || item.shape === 'mode-tree') {
      const at = key.lastIndexOf(item.path);
      if (at < 0 || !suffix) continue;
      const rest = key.slice(at + item.path.length);
      if (!rest || rest.startsWith('/') || rest.includes('/') !== (item.shape === 'mode-tree')) continue;
    } else if (!file && !(tree && suffix && key.includes(item.path + '/'))) continue;
    return active.has(item.tool as EngineId);
  }
  return true;
}

async function ruleSpots(paths: string[]): Promise<RuleSpot[]> {
  const spots = await agentTools().ruleSpots(paths);
  // Node spells a target whose name is not text with replacement characters. The path rules must see where it points.
  await Promise.all(spots.map(async (spot, index) => { if (spot.foreign) spot.real = await realpath(paths[index]).catch(() => ''); }));
  return spots;
}

// Imported fragments appended to a file end just before the next source line. Open and edit the original text.
function instructionPieces(text: string, active: Accounts, hidden: boolean) {
  if (hidden && !text.includes('<!-- from ')) return [];
  return text.split(/(?=^<!-- from [^\r\n]+ -->\r?$)/m).filter(piece => {
    const source = /^<!-- from ([^\r\n]+) -->\r?$/m.exec(piece)?.[1];
    const visible = !source || allowedPath(source, active);
    return hidden ? !visible : visible;
  });
}

function instructionFileText(text: string, active: Accounts) {
  return text.includes('<!-- from ') ? instructionPieces(text, active, false).join('') : text;
}

function visibleBlock(block: CommonRuleBlock, active: Accounts) {
  // Blocks without targets do not belong to hidden engines. Preserve them in saves and listings.
  if (block.engines.length && !block.engines.some(id => active.has(id))) return false;
  const source = /^<!-- from ([^\n]+) -->\r?\n/.exec(block.text)?.[1];
  return !source || allowedPath(source, active);
}

// Visible block IDs depend on active engines and signed-in accounts. Include targets only in UI and AI optimistic locks, leaving stored revisions unchanged.
function viewRevision(revision: number, active?: Accounts) {
  return active ? createHash('sha256').update(JSON.stringify([revision, ...active])).digest().readUIntBE(0, 6) : revision;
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

  /**
   * Open only rule files the engine reported for this request. Reject unrecorded paths.
   * Allow reads outside the workspace because the engine read the file, unless insideOnly. Return editability and any restriction.
   */
  async function readRuleFile(sessionId: unknown, turnId: unknown, path: unknown, insideOnly = false): Promise<RuleFileView> {
    const { session, file } = reportedRuleFile(sessionId, turnId, path);
    const view = await deps.files.readRuleFile(file.path);
    requireTarget(allowedPath(view.realPath, activeAccounts()));
    requireInside(dirname(view.realPath), insideOnly);
    const lock = view.text === undefined ? NOT_SHOWN_LOCK : await ruleLock(session, file, view.realPath);
    return { ...view, editable: !lock, ...(lock ?? {}) };
  }

  /**
   * Write only engine-reported project or personal rule files whose resolved paths lie inside this session's workspace.
   * If the revision changed, return the current content without writing. That reply reads the file, so insideOnly applies here too.
   */
  function writeRuleFile(sessionId: unknown, turnId: unknown, path: unknown, version: unknown, text: unknown, insideOnly = false): Promise<RuleFileSave> {
    return tracked(touch => writeRuleFileRun(sessionId, turnId, path, version, text, touch, insideOnly));
  }

  async function writeRuleFileRun(sessionId: unknown, turnId: unknown, path: unknown, version: unknown, text: unknown, touch: () => void, insideOnly: boolean): Promise<RuleFileSave> {
    const { session, file } = reportedRuleFile(sessionId, turnId, path);
    if (typeof version !== 'string' || !/^[a-f\d]{64}$/.test(version) || typeof text !== 'string' || text.length > 2 * 1024 * 1024) {
      throw new WireError(wire('wireWork.edit.invalidTextRule'), '저장할 규칙 글을 확인할 수 없어.');
    }
    if (deps.closing()) throw new WireError(wire('wireWork.rules.closing'), '앱 종료 중이야.');
    let realPath: string;
    try { realPath = await realpath(file.path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new WireError(wire('wireWork.rules.fileMissing'), '규칙 파일이 옮겨졌거나 없어졌어.');
      throw error;
    }
    requireTarget(allowedPath(realPath, activeAccounts()));
    requireInside(dirname(realPath), insideOnly);
    const lock = await ruleLock(session, file, realPath);
    if (lock) throw new WireError(lock.lockI18n, lock.lock);
    // Serialize saves per file. Revision checks prevent later saves from overwriting earlier changes.
    if (ruleWrites.has(realPath)) throw new WireError(wire('wireWork.rules.savingRule'), '같은 규칙 파일을 저장하고 있어. 끝난 뒤 다시 해 줘.');
    ruleWrites.add(realPath);
    try {
      // Mark every write attempt because directory sync may throw after the write succeeds.
      try {
        const result = await deps.files.writeRuleFile(realPath, version, text);
        return { kind: result.conflict ? 'conflict' : 'saved', view: { ...result.view, path: file.path, realPath, editable: true } };
      } finally { touch(); }
    } finally { ruleWrites.delete(realPath); }
  }

  /**
   * List, read and edit only designated instruction filenames directly under the project root.
   * Edit symlinks only if their targets are writable and inside the project. Missing CLAUDE.md and AGENTS.md use the empty file revision for creation.
   */
  async function projectRules(value: unknown, insideOnly = false): Promise<ProjectRulesResult> {
    return tracked(touch => projectRulesRun(value, touch, insideOnly));
  }

  async function projectRulesRun(value: unknown, touch: () => void, insideOnly: boolean): Promise<ProjectRulesResult> {
    const action = projectRulesAction(value);
    const active = activeAccounts();
    const project = deps.project(action.projectId);
    if (!project) throw new WireError(wire('wireWork.rules.projectNotFound'), '프로젝트를 찾을 수 없어. 목록을 다시 열어 줘.');
    let folder: string;
    try { folder = deps.checkedProject(project.path, '프로젝트 폴더'); }
    catch (error) { throw new WireError(wire('wireWork.rules.projectFolder', { detail: wireReason(error).reason, ...{ detailEn: wireReason(error).reasonEn } }), `프로젝트 폴더를 확인할 수 없어. ${message(error)}`); }
    if (action.kind === 'list') {
      const files: Array<ProjectRuleItem & { version?: string }> = [];
      for (const name of PROJECT_RULE_NAMES) {
        const engine = [...active.keys()].find(id => {
          const spec = ENGINE_RULE_FILES[id];
          return spec.files.includes(name) || spec.fallback.includes(name);
        });
        const path = join(folder, name);
        if (!engine || !allowedPath(path, active)) continue;
        const read = await deps.files.readRuleTarget(path);
        if (!allowedPath(read.realPath, active)) continue;
        if (!read.exists && !CREATABLE_RULES.has(name)) continue;
        const linked = read.exists && !samePath(read.realPath, path);
        // Include the same revisions in AI listings as in individual reads.
        const version = !action.forAi ? undefined : read.exists ? read.version : read.problem ? undefined : EMPTY_RULE_VERSION;
        files.push({ ...(version !== undefined ? { version } : {}), name, engine, exists: read.exists,
          ...(read.size !== undefined ? { size: read.size } : {}),
          ...(linked ? { link: read.realPath } : {}),
            ...(read.problem ? { problem: read.problem, ...(read.problemI18n ? { problemI18n: read.problemI18n } : {}) } : {}) });
      }
      return { files };
    }
    const path = join(folder, action.name);
    requireTarget(allowedPath(path, active) && [...active.keys()].some(id =>
      ENGINE_RULE_FILES[id].files.includes(action.name) || ENGINE_RULE_FILES[id].fallback.includes(action.name)));
    const target = await deps.files.readRuleTarget(path);
    requireTarget(allowedPath(target.realPath, active));
    // A link under the project root can lead anywhere.
    requireInside(dirname(target.realPath), insideOnly);
    if (action.kind === 'read') {
      if (!target.exists) {
        if (target.problem && target.problemI18n) throw new WireError(target.problemI18n, target.problem);
        if (target.problem) throw new Error(target.problem);
        if (!CREATABLE_RULES.has(action.name)) throw new WireError(wire('wireWork.rules.projectFileMissing'), '지시 파일이 옮겨졌거나 없어졌어.');
        return { view: { path, realPath: target.realPath, size: 0, text: '', version: EMPTY_RULE_VERSION, editable: true,
          notice: '아직 없는 파일이야. 저장하면 새로 만들어.', noticeI18n: wire('wireWork.rules.newFile') } };
      }
      // Reuse target text and revision for AI to avoid reading and hashing twice. Reread for UI and rare missing-text cases to include guidance.
      const view: RuleFileView = action.forAi && target.text !== undefined && target.version !== undefined
        ? { path, realPath: target.realPath, size: target.size ?? Buffer.byteLength(target.text, 'utf8'), text: target.text, version: target.version }
        : await deps.files.readRuleFile(path);
      const lock = view.text === undefined ? NOT_SHOWN_LOCK : await projectRuleLock(folder, view.realPath);
      return { view: { ...view, editable: !lock, ...(lock ?? {}) } };
    }
    if (deps.closing()) throw new WireError(wire('wireWork.rules.closing'), '앱 종료 중이야.');
    if (target.problem) throw target.problemI18n ? new WireError(target.problemI18n, target.problem) : new Error(target.problem);
    const realPath = target.realPath;
    if (!target.exists) {
      if (!CREATABLE_RULES.has(action.name)) throw new WireError(wire('wireWork.rules.projectFileMissing'), '지시 파일이 옮겨졌거나 없어졌어.');
      // Deletion after reading invalidates a nonempty revision. Preserve edits and report the missing file as a conflict.
      if (action.version !== EMPTY_RULE_VERSION) {
        return { save: { kind: 'conflict', view: { version: EMPTY_RULE_VERSION, path, realPath, size: 0, text: '', editable: true } } };
      }
      if (!within(folder, realPath)) throw new WireError(wire('wireWork.rules.outsideCreate'), '프로젝트 폴더 밖이라 만들지 않아.');
    } else {
      const lock = await projectRuleLock(folder, realPath);
      if (lock) throw new WireError(lock.lockI18n, lock.lock);
    }
    if (ruleWrites.has(realPath)) throw new WireError(wire('wireWork.rules.savingProject'), '같은 지시 파일을 저장하고 있어. 끝난 뒤 다시 해 줘.');
    ruleWrites.add(realPath);
    try {
      // Mark every write attempt regardless of outcome.
      try {
        if (!target.exists) {
          const created = await deps.files.replaceRuleFile(realPath, null, () => Buffer.from(action.text, 'utf8'));
          return { save: { kind: created.conflict ? 'conflict' : 'saved',
            view: { version: created.version, path, realPath, size: created.size, text: created.text, editable: true } } };
        }
        const result = await deps.files.writeRuleFile(realPath, action.version, action.text);
        // Put version before the body on saves and conflicts so truncated AI previews retain the revision for resubmission.
        return { save: { kind: result.conflict ? 'conflict' : 'saved', view: { version: result.view.version, ...result.view, path, realPath, editable: true } } };
      } finally { touch(); }
    } finally { ruleWrites.delete(realPath); }
  }

  /** Project instructions are read-only when the resolved file is outside the project or unwritable. */
  async function projectRuleLock(folder: string, realPath: string): Promise<RuleLock | undefined> {
    if (!within(folder, realPath)) return { lock: /* i18n-keep: fallback for older clients without lockI18n */ '프로젝트 폴더 밖 파일을 가리키는 링크라 읽기만 해.', lockI18n: wire('wireWork.rules.lockOutsideProject') };
    if (!await access(realPath, fsConstants.W_OK).then(() => true, () => false)) return NO_WRITE_LOCK;
    return undefined;
  }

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
      setting.blocks.filter(block => visibleBlock(block, active)).forEach((block, index) => {
        if (block.projectId) {
          const project = deps.project(block.projectId);
          if (!project || !folder || !(within(project.path, folder) || within(project.path, origin))) return;
        }
        if (!block.enabled || !block.engines.includes(engine)) return;
        const text = instructionFileText(block.text, active);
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
    const listed = [...targets[0], ...targets[1] ?? []].map(target => target.path).concat(link ? [link] : []).filter(path => allowedPath(path, active));
    const spots = new Map<string, RuleSpot>((await ruleSpots(listed)).map((spot, index) => [listed[index], spot]));
    async function include(path: string, scope: RuleScope, linked = false) {
      if (!allowedPath(path, active)) return;
      const spot = spots.get(path) ?? (await ruleSpots([path]))[0];
      const real = spot.real;
      if (real && !allowedPath(real, active)) {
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
      const allowed = await Promise.all(ids.map(id => linkAvailable(links[id], active)));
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
    const { blocks, revision } = commonScopeSetting(scope, active);
    const conflict = () => new WireError(wire('wireWork.rules.conflict', { scope, revision }), undefined, 'rules-conflict');
    if (revision !== expectedRevision || read.realPath !== (file.realPath ?? (version === null ? path : undefined)) || (read.exists ? read.version : null) !== version) throw conflict();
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

  async function linkAvailable(path: string | undefined, active: Accounts) {
    if (!path) return true;
    if (!allowedPath(path, active)) return false;
    const resolved = await realpath(path).catch(() => undefined);
    return !resolved || allowedPath(resolved, active);
  }

  async function checkLink(link: NonNullable<RuleSave['link']>) {
    const active = activeAccounts();
    const saved = deps.rulesSettings().commonRules?.user?.links;
    const paths = [link.path, ...link.engines.map(engine => saved?.[engine])];
    requireTarget((await Promise.all(paths.map(path => linkAvailable(path, active)))).every(Boolean));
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
        for (const scope of RULE_SCOPES) scopes[scope] = { ...commonScopeSetting(scope, active), targets: [] };
        return { scopes, preview: await instructions(action.engine, action.sessionId, memory, action.newChat, active) };
      }
      for (const scope of RULE_SCOPES) {
        const targets = (await Promise.all([...accounts].map(([id, ids]) => {
          const account = ids[0];
          if (!memory && account !== 'default') return [];
          const home = scope === 'user' && account !== 'default' && memory ? memory.accountHome(account) : undefined;
          return commonRuleTargets(scope, accounts, id, undefined, home, false);
        }))).flat();
        scopes[scope] = { ...commonScopeSetting(scope, active), targets };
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
    const revision = viewRevision(saved, active);
    if (expectedRevision !== null && expectedRevision !== revision) {
      throw new WireError(wire('wireWork.rules.conflict', { scope, revision }), undefined, 'rules-conflict');
    }
    const links = { ...current?.links };
    if (active) requireTarget(active.size);
    if (action.link) {
      for (const engine of action.link.engines) {
        if (active) requireTarget(active.has(engine) && (!links[engine] || allowedPath(links[engine]!, active)) && (!action.link.path || allowedPath(action.link.path, active)));
        if (action.link.path) links[engine] = action.link.path;
        else delete links[engine];
      }
    }
    const originals: RuleBlock[] = current?.blocks ?? [];
    let blocks = originals;
    if (!action.link) {
      const visible = active ? originals.filter(block => visibleBlock(block, active)) : originals;
      const input = 'blocks' in action ? action.blocks : [
        { ...visible[0], text: action.text, engines: action.engines, enabled: visible[0]?.enabled ?? true },
        ...visible.slice(1),
      ];
      if (!active) blocks = input;
      else {
        // Match unchanged rows first so deletion or reordering cannot move hidden engines between rows.
        const previous = new Set(visible);
        const key = (block: CommonRuleBlock) => JSON.stringify([instructionFileText(block.text, active), block.projectId, block.title, block.enabled, block.engines.filter(id => active.has(id))]);
        const matched = new Map<string, CommonRuleBlock[]>();
        for (const item of [...visible].reverse()) {
          const id = key(item);
          const group = matched.get(id) ?? [];
          group.push(item);
          matched.set(id, group);
        }
        const rows = input.map(block => {
          const engines = block.engines.filter(id => active.has(id));
          requireTarget(visibleBlock(block, active));
          const prior = matched.get(key(block))?.pop();
          if (prior) previous.delete(prior);
          return { block, engines, prior };
        });
        // With the same number of rows, an edited row keeps the identity, and so the end time, of the row it replaced.
        const replaced = (index: number): Pick<RuleBlock, 'id'> => rows.length === visible.length && previous.has(visible[index]) ? { id: visible[index].id } : {};
        const next = rows.map(({ block, engines, prior }, index) => prior ?? {
          ...block, ...replaced(index), engines, ...(source ? { sourceSessionId: source, imported: undefined } : {}),
        });
        const onlyRemoved = rows.length < visible.length && rows.every(row => row.prior);
        let index = 0;
        blocks = [];
        for (const block of originals) {
          if (!visibleBlock(block, active)) { blocks.push(block); continue; }
          // Apply edits, deletions and deduplication only to visible targets. Preserve hidden text and sources.
          if (previous.has(block)) {
            const hidden = block.engines.filter(id => !active.has(id));
            if (hidden.length) blocks.push({ ...block, engines: hidden });
            for (const text of instructionPieces(block.text, active, true)) {
              blocks.push({ ...block, text, engines: block.engines.filter(id => active.has(id)) });
            }
            if (onlyRemoved) continue;
          }
          if (index < next.length) blocks.push(next[index++]);
        }
        for (; index < next.length; index++) blocks.push(next[index]);
      }
    }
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

  /** How the memory list treats entries limited to some engines. Engines the user is not signed in to stay hidden, as in the rule list. */
  function memoryView() {
    const active = activeAccounts();
    const hiddenOf = (row: { engines?: EngineId[] }) => (row.engines ?? []).filter(id => !active.has(id));
    return {
      /** The entry without hidden engines and text, or undefined when all of it is hidden. */
      show<T extends { text?: string; engines?: EngineId[] }>(row: T): T | undefined {
        if (!row.engines) return row;
        const text = row.text ?? '';
        if (!visibleBlock({ text, engines: row.engines, enabled: true }, active)) return undefined;
        return { ...row, ...(row.text === undefined ? {} : { text: instructionFileText(text, active) }), engines: row.engines.filter(id => active.has(id)) };
      },
      /** Only engines the user can see may be chosen. */
      allowed: (engines: readonly EngineId[]) => engines.every(id => active.has(id)),
      /** Put the hidden engines and text of the stored entry back into an edit. */
      merge(row: CommonMemory, change: MemoryEdit): MemoryEdit {
        if (!row.engines) return change;
        const pieces = instructionPieces(row.text, active, true);
        return { ...change, text: change.text === instructionFileText(row.text, active) ? row.text : pieces.length ? [change.text, ...pieces].join('\n') : change.text,
          ...(change.engines ? { engines: [...change.engines, ...hiddenOf(row)] } : {}) };
      },
      /** What must stay after the visible part is deleted. */
      rest(row: CommonMemory): Pick<MemoryEdit, 'text' | 'engines'> | undefined {
        const hidden = hiddenOf(row);
        if (hidden.length) return { text: row.text, engines: hidden };
        const pieces = row.engines ? instructionPieces(row.text, active, true) : [];
        return pieces.length ? { text: pieces.join('') } : undefined;
      },
    };
  }

  function commonScopeSetting(scope: RuleScope, active?: Accounts): Omit<CommonRulesView['scopes'][RuleScope], 'targets'> {
    const setting = rulesNow()?.[scope];
    const stored = (setting?.blocks ?? []).map(({ id: _id, ...block }: RuleBlock): CommonRuleBlock => block);
    const blocks = !active ? stored : stored.filter(block => visibleBlock(block, active))
      .map(block => ({ ...block, text: instructionFileText(block.text, active), engines: block.engines.filter(id => active.has(id)) }));
    return { blocks: blocks.map(block => !block.imported && /^<!-- from [^\n]+ -->\r?\n/.test(block.text) ? { ...block, imported: true } : block), text: blocks[0]?.text ?? '', engines: blocks[0]?.engines ?? (active ? [...active.keys()] : [...ENGINE_IDS]),
      ...(setting ? { updatedAt: setting.updatedAt } : {}), revision: viewRevision(setting?.revision ?? 0, active) };
  }

  /** AI reads one block at a time. Avoid copying the full text into responses even after saving. */
  async function commonRulesForAi(value: unknown, memory: RulePreview): Promise<unknown> {
    const action = commonRulesAction(value);
    if (action.kind === 'save' && action.link) await checkLink(action.link);
    const active = activeAccounts();
    const summary = (scope: RuleScope) => {
      const { revision, blocks, engines } = commonScopeSetting(scope, active);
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
        const current = commonScopeSetting(action.scope, active).blocks;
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
    const { revision, blocks } = commonScopeSetting(action.scope, active);
    const changed = action.revision !== undefined && action.revision !== revision;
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
          if (!allowedPath(path, active)) return [];
          if (scope === 'workspace' && engine === 'claude' && samePath(path, join(homedir(), '.claude', 'CLAUDE.md'))) return [];
          return [path];
        }));
        const spots = await ruleSpots(listed.flat());
        let at = 0;
        for (const paths of listed) {
          let taken = false;
          for (const path of paths) {
            const { real, file, size } = spots[at++];
            if (taken || !real || !allowedPath(real, active) || names.pick === 'first' && !(file && size > 0)) continue;
            targets.push({ engine, path, realPath: real, exists: true, state: 'plain', consented: false });
            taken = names.pick === 'first';
          }
        }
      };
      await collect(names.files);
      if (!targets.length && scope === 'workspace') await collect(table.fallback);
      if (!targets.length && engine === 'opencode' && scope === 'user' && active.get('claude')?.includes('default')) {
        const path = join(homedir(), '.claude', 'CLAUDE.md');
        const [{ real }] = await ruleSpots([path]);
        if (real && allowedPath(real, active)) targets.push({ engine, path, realPath: real, exists: true, state: 'plain', consented: false });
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
            for (const { path } of await ruleFolderFiles(join(dir, sub))) {
              if (!allowedPath(path, active)) continue;
              targets.push({ engine, path, realPath: path, exists: true, state: 'plain', consented: false });
            }
          }
        }
      }
      return targets;
    }));
    return groups.flat();
  }

  /**
   * List, read, edit and forget only regular .md files directly in the automatic memory folder Claude reported for this request.
   * Use revision-checked replacement as for rule files. When forgetting an unchanged file, remove index entries before deleting it.
   */
  function memory(value: unknown, insideOnly = false): Promise<MemoryResult> {
    return tracked(touch => memoryRun(value, touch, insideOnly));
  }

  /** Limit AI memory reads to revision and paged text. Leave other actions unchanged. */
  async function memoryForAi(value: unknown, insideOnly = false): Promise<unknown> {
    const action = memoryAction(value);
    const result = await memory(value, insideOnly);
    return action.kind === 'read' && result.view ? ruleViewPage(result.view, action.offset, action.version) : result;
  }

  /** Limit AI project instruction reads to revision and paged text. projectRulesRun supplies listing revisions. */
  async function projectRulesForAi(value: unknown, insideOnly = false): Promise<unknown> {
    const action = projectRulesAction(value);
    const result = await projectRules(value, insideOnly);
    return action.kind === 'read' && result.view ? ruleViewPage(result.view, action.offset, action.version) : result;
  }

  async function memoryRun(value: unknown, touch: () => void, insideOnly: boolean): Promise<MemoryResult> {
    const action = memoryAction(value);
    const session = deps.session(action.sessionId);
    const turn = session?.turns.find(item => item.id === action.turnId);
    const account = turn?.execution ? turn.execution.account?.id : session?.account;
    const active = activeAccounts();
    requireTarget(active.get('claude')?.includes(account ?? 'default'));
    const reported = turn?.rules?.memoryDir;
    if (!reported) throw new WireError(wire('wireWork.rules.memoryNotReported'), '이 요청에 Claude가 알린 기억 폴더가 아니야.');
    let dir: string;
    try { dir = await realpath(reported); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (action.kind === 'list') return { folder: { dir: reported, exists: false, files: [] } };
      throw new WireError(wire('wireWork.rules.memoryDirGone'), '기억 폴더가 없어졌어.');
    }
    requireTarget(allowedPath(dir, active));
    requireInside(dir, insideOnly);
    if (action.kind === 'list') return { folder: { dir, ...(await deps.files.listMemoryFolder(dir)) } };
    const path = join(dir, action.name);
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isFile() || info.isSymbolicLink()) throw new WireError(wire('wireWork.rules.memoryFileNotFound'), '기억 파일을 찾지 못했어. 목록을 다시 열어 줘.');
    if (action.kind === 'read') {
      const view = await deps.files.readRuleFile(path);
      return { view: { ...view, editable: view.text !== undefined, ...(view.text === undefined ? NOT_SHOWN_LOCK : {}) } };
    }
    if (deps.closing()) throw new WireError(wire('wireWork.rules.closing'), '앱 종료 중이야.');
    if (ruleWrites.has(path)) throw new WireError(wire('wireWork.rules.savingMemory'), '같은 기억 파일을 저장하고 있어. 끝난 뒤 다시 해 줘.');
    ruleWrites.add(path);
    try {
      if (action.kind === 'write') {
        try {
          const result = await deps.files.writeRuleFile(path, action.version, action.text);
          return { save: { kind: result.conflict ? 'conflict' : 'saved', view: { version: result.view.version, ...result.view, path, realPath: path, editable: true } } };
        } finally { touch(); }
      }
      if (action.name === 'MEMORY.md') throw new WireError(wire('wireWork.rules.memoryIndexKeep'), 'MEMORY.md는 잊을 수 없어.');
      const current = await deps.files.readRuleTarget(path);
      const conflict = () => ({ conflict: { version: current.version, path, realPath: path, size: current.size ?? 0, text: current.text, editable: true } });
      if (current.version !== action.version) return conflict();
      // Remove references from the index (MEMORY.md) before deleting the file.
      let indexLines = 0;
      const index = await deps.files.readRuleTarget(join(dir, 'MEMORY.md'), path => allowedPath(path, active));
      requireTarget(allowedPath(index.realPath, active));
      if (index.exists && index.text !== undefined && index.version) {
        const targets = [`](${action.name})`, `](./${action.name})`, `](${encodeURI(action.name)})`];
        const refers = (line: string) => targets.some(target => line.includes(target));
        indexLines = index.text.split(/\r?\n/).filter(refers).length;
        if (indexLines) {
          let written: Awaited<ReturnType<typeof deps.files.replaceRuleFile>>;
          try {
            written = await deps.files.replaceRuleFile(index.realPath, index.version, (before, bytes) => {
              const nl = before.includes('\r\n') ? '\r\n' : '\n';
              const next = before.split(/\r?\n/).filter(line => !refers(line)).join(nl);
              return bytes.subarray(0, 3).equals(UTF8_BOM) ? Buffer.concat([UTF8_BOM, Buffer.from(next, 'utf8')]) : Buffer.from(next, 'utf8');
            });
          } finally { touch(); }
          if (written.conflict) throw new WireError(wire('wireWork.rules.memoryIndexChanged'), '색인(MEMORY.md)이 방금 바뀌어 잊지 않았어. 다시 해 줘.');
        }
      }
      let removed: Awaited<ReturnType<typeof deps.files.removeRuleFile>>;
      try { removed = await deps.files.removeRuleFile(path, action.version); } finally { touch(); }
      if (removed.conflict) throw new WireError(wire(indexLines ? 'wireWork.rules.memoryForgetConflictIndexed' : 'wireWork.rules.memoryForgetConflict'),
        `${indexLines ? '색인 줄은 뺐지만 ' : ''}파일이 방금 바뀌어 지우지 않았어. 목록을 다시 열어 확인해 줘.`);
      return { forgot: { name: action.name, indexLines } };
    } finally { ruleWrites.delete(path); }
  }

  /** Rule files reported by the engine for this request. Never open or write unrecorded paths. */
  function reportedRuleFile(sessionId: unknown, turnId: unknown, path: unknown): { session: Session; file: RuleFile } {
    if (typeof sessionId !== 'string' || !identifier.test(sessionId) || typeof turnId !== 'string' || !identifier.test(turnId)
      || typeof path !== 'string' || !isAbsolute(path) || path.length > 4096) throw new WireError(wire('wireWork.rules.reqRuleFile'), '열 규칙 파일을 확인할 수 없어.');
    const session = deps.session(sessionId);
    const turn = session?.turns.find(item => item.id === turnId);
    const file = turn?.rules?.files?.find(item => item.path === path);
    const active = activeAccounts();
    const account = turn?.execution ? turn.execution.account?.id : session?.account;
    requireTarget(active.get(turn?.execution?.engine ?? session?.engine ?? 'codex')?.includes(account ?? 'default') && allowedPath(path, active));
    if (!session || !file) throw new WireError(wire('wireWork.rules.ruleFileNotReported'), '이 요청에 엔진이 알린 규칙 파일이 아니야.');
    return { session, file };
  }

  /** Editing restriction, absent for editable files. realPath resolves symlinks. */
  async function ruleLock(session: Session, file: RuleFile, realPath: string): Promise<RuleLock | undefined> {
    // lock provides fallback text for older clients without lockI18n.
    if (file.kind === 'user') return { lock: '다른 앱과 CLI도 같이 읽는 사용자 규칙이라 여기서는 읽기만 해.', lockI18n: wire('wireWork.rules.lockUserRule') };
    if (file.kind === 'managed') return { lock: '관리 정책 파일은 앱이 고치지 않아.', lockI18n: wire('wireWork.rules.lockManaged') };
    if (file.kind === 'memory') return { lock: '자동 기억은 적용된 규칙 아래 "기억 열기"에서 고쳐.', lockI18n: wire('wireWork.rules.lockMemory') };
    if (file.kind !== 'project' && file.kind !== 'local') return { lock: '엔진이 알린 종류를 앱이 몰라서 읽기만 해.', lockI18n: wire('wireWork.rules.lockUnknownKind') };
    let folder: string;
    try { folder = deps.checkedProject(session.projectPath); }
    catch { return { lock: '이 대화의 작업 폴더를 확인할 수 없어서 읽기만 해.', lockI18n: wire('wireWork.rules.lockNoFolder') }; }
    if (!within(folder, realPath)) return { lock: '이 대화의 작업 폴더 밖 파일이라 읽기만 해.', lockI18n: wire('wireWork.rules.lockOutsideWorkspace') };
    if (!await access(realPath, fsConstants.W_OK).then(() => true, () => false)) return NO_WRITE_LOCK;
    return undefined;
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
