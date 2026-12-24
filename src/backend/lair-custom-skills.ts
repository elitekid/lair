// User-registered Lair skill directories under project realpaths (.claude/skills and .agents/skills).
// Global skills use Claude homes and $HOME/.agents/skills.
import { randomUUID } from 'node:crypto';
import { agentTools, checkFileError, type FileFailure, type SkillSlot } from './agent-tools-native';
import { lstat, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { LairCustomSkillCopy, LairCustomSkillRecord, LairCustomSkillSummary } from '../shared/contracts';
import { wire, WireError } from '../shared/i18n/wire';
import { validAccountId } from './accounts';
import { hasLinkPiece, samePath, withinPath } from './path-compare';
import { CUSTOM_SKILL_ID } from './input-limits';
import { claudeConfigDir } from './claude-config-dir';

const MAX_REGISTRATIONS_PER_PROJECT = 64;
const MAX_REGISTRATIONS_GLOBAL = 64;
const MAX_REGISTRATIONS_TOTAL = 64 * 32;
/** Accepted skill directory names shared by registration, the bundle schema (transfer/schema.ts) and skill transfer. */
export const SKILL_FOLDER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export type CustomSkillEngine = 'claude' | 'codex';

export type OwnedCopyState = 'ok' | 'missing' | 'modified' | 'outside' | 'link' | 'path-mismatch';

export interface SkillFrontmatter {
  displayName: string;
  claudeKey: string;
}

/** Read one copy metadata entry. Return undefined for invalid shapes. */
function readCopy(slot: unknown): LairCustomSkillCopy | undefined {
  if (!slot || typeof slot !== 'object') return undefined;
  const { destPath, contentHash, directoryDev, directoryIno } = slot as Record<string, unknown>;
  if (typeof destPath !== 'string' || destPath.length < 1 || destPath.length > 4096) return undefined;
  if (typeof contentHash !== 'string' || !/^[a-f0-9]{64}$/i.test(contentHash)) return undefined;
  return { destPath, contentHash,
    ...(typeof directoryDev === 'number' && Number.isSafeInteger(directoryDev) ? { directoryDev } : {}),
    ...(typeof directoryIno === 'number' && Number.isSafeInteger(directoryIno) ? { directoryIno } : {}),
  };
}

/** Is this global? Older records without scope belong to projects. */
export function isGlobalSkill(record: Pick<LairCustomSkillRecord, 'scope'>): boolean { return record.scope === 'global'; }

export function readLairCustomSkills(value: unknown): LairCustomSkillRecord[] {
  if (!Array.isArray(value)) return [];
  const out: LairCustomSkillRecord[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (typeof row.id !== 'string' || !CUSTOM_SKILL_ID.test(row.id)) continue;
    const global = row.scope === 'global';
    if (!global && (typeof row.projectId !== 'string' || row.projectId.length < 1 || row.projectId.length > 64)) continue;
    if (typeof row.folderName !== 'string' || !SKILL_FOLDER_NAME.test(row.folderName)) continue;
    if (typeof row.displayName !== 'string' || row.displayName.length < 1 || row.displayName.length > 200) continue;
    if (row.enabled !== undefined && row.enabled !== true && row.enabled !== false) continue;
    if (typeof row.registeredAt !== 'string') continue;
    const engines: LairCustomSkillRecord['engines'] = {};
    for (const eng of ['claude', 'codex'] as const) {
      const copy = readCopy(row.engines && typeof row.engines === 'object' ? (row.engines as Record<string, unknown>)[eng] : undefined);
      if (copy) engines[eng] = copy;
    }
    if (!engines.claude && !engines.codex) continue;
    const accountCopies: Record<string, LairCustomSkillCopy> = {};
    if (global && engines.claude && row.claudeAccountCopies && typeof row.claudeAccountCopies === 'object') {
      for (const [accountId, slot] of Object.entries(row.claudeAccountCopies as Record<string, unknown>).slice(0, 64)) {
        const copy = validAccountId(accountId) ? readCopy(slot) : undefined;
        if (copy) accountCopies[accountId] = copy;
      }
    }
    const claudeSkillKey = row.claudeSkillKey;
    const codexSkillPath = row.codexSkillPath;
    out.push({
      id: row.id, ...(global ? { scope: 'global' as const } : { projectId: row.projectId as string }), folderName: row.folderName, displayName: row.displayName,
      enabled: row.enabled !== false, registeredAt: row.registeredAt, engines,
      ...(Object.keys(accountCopies).length ? { claudeAccountCopies: accountCopies } : {}),
      ...(typeof claudeSkillKey === 'string' && claudeSkillKey.length >= 1 && claudeSkillKey.length <= 200 ? { claudeSkillKey } : {}),
      ...(typeof codexSkillPath === 'string' && codexSkillPath.length >= 1 && codexSkillPath.length <= 4096 ? { codexSkillPath } : {}),
    });
  }
  return out;
}

export function assertCustomSkillMetadataLimit(records: readonly LairCustomSkillRecord[]): void {
  if (records.length > MAX_REGISTRATIONS_TOTAL) {
    throw new WireError(wire('wireRequests.customSkills.tooMany', { perProject: MAX_REGISTRATIONS_PER_PROJECT, total: MAX_REGISTRATIONS_TOTAL }),
      `등록한 스킬이 너무 많아. 프로젝트마다 ${MAX_REGISTRATIONS_PER_PROJECT}개까지, 전체 ${MAX_REGISTRATIONS_TOTAL}개까지 등록할 수 있어.`);
  }
}

type CopySlot = LairCustomSkillCopy;

const skillEnv = {
  locale: new Intl.Collator().resolvedOptions().locale,
  platform: process.platform === 'win32' ? 2 : process.platform === 'darwin' ? 1 : 0,
};

function nativeSlot(slot: CopySlot, boundary: string): SkillSlot {
  return { dest: slot.destPath, boundary, hash: slot.contentHash, dev: slot.directoryDev ?? -1, ino: slot.directoryIno ?? -1, account: '', codex: false };
}

function savedSlot(slot: SkillSlot): CopySlot {
  return { destPath: slot.dest, contentHash: slot.hash, directoryDev: slot.dev, directoryIno: slot.ino };
}

function checkSkill(issue: FileFailure, dest?: string): void {
  const { code, path } = issue;
  switch (code) {
    case 0: return;
    case 20: throw new WireError(wire('wireRequests.customSkills.symlinkInFolder'), '스킬 폴더에 심볼릭 링크가 있어 등록할 수 없어.');
    case 21: throw new WireError(wire('wireRequests.customSkills.nonRegularEntry'), '스킬 폴더에 일반 파일이 아닌 항목이 있어 등록할 수 없어.');
    case 22: throw new WireError(wire('wireRequests.customSkills.changedRetry'), '스킬 폴더가 등록 도중 바뀌었어. 다시 시도해 줘.');
    case 23: throw new WireError(wire('wireRequests.customSkills.linkInFolder'), '스킬 폴더에 링크가 있어 등록할 수 없어.');
    case 24: throw new WireError(wire('wireRequests.customSkills.changedDuring'), '스킬 폴더가 등록 도중 바뀌었어.');
    case 25: throw new WireError(wire('wireRequests.customSkills.linkAppeared'), '대상 경로에 링크가 생겨 등록을 멈췄어.');
    case 26: throw new WireError(wire('wireRequests.customSkills.copyPathChanged'), '사본 경로가 바뀌어 자동 회수하지 않았어.');
    case 27: throw new WireError(wire('wireRequests.customSkills.copyOwnerChanged'), '사본 소유가 바뀌어 자동 회수하지 않았어.');
    case 28: throw new WireError(wire('wireRequests.customSkills.copyHasNewFile'), '사본에 새 파일이 있어 자동 회수하지 않았어.');
    case 29: throw new WireError(wire('wireRequests.customSkills.copyModified'), '사본이 수정되어 자동 회수하지 않았어.');
    case 30: throw new WireError(wire('wireRequests.customSkills.linkAtDest'), '대상 위치에 링크가 있어 등록할 수 없어.');
    case 31: throw new WireError(wire('wireRequests.customSkills.folderExistsAtDest'), '같은 위치에 폴더가 이미 있어. 덮어쓰지 않았어.');
    case 32: throw new WireError(wire('wireRequests.customSkills.verifyFailed'), '등록 사본 검증에 실패했어. 다시 시도해 줘.');
    case 33: throw new WireError(wire('wireRequests.customSkills.rollbackKept', { path }), '등록을 마치지 못했고 변경된 사본은 보존했어. ' + path);
    case 44: throw new WireError(wire('wireRequests.customSkills.projectFolderNotFound'), '프로젝트 폴더를 찾을 수 없어.');
    case 45: throw new WireError(wire('wireRequests.customSkills.linkInProjectPath'), '프로젝트 경로에 링크가 있어 스킬을 등록할 수 없어.');
    case 46: throw new WireError(wire('wireRequests.customSkills.linkInSourcePath'), '스킬 폴더 경로에 링크가 있어 등록할 수 없어.');
    case 47: throw new WireError(wire('wireRequests.customSkills.sourceNotFound'), '스킬 폴더를 찾을 수 없어.');
    case 48: throw new WireError(wire('wireRequests.customSkills.notFolder'), '스킬 폴더가 아니야.');
    case 49: throw new WireError(wire('wireRequests.customSkills.needSkillMd'), 'SKILL.md 가 있는 폴더를 골라 줘.');
    case 50: throw new WireError(wire('wireRequests.customSkills.badFolderName'), '폴더 이름에 쓸 수 없는 글자가 있어.');
    case 51: throw new WireError(wire('wireRequests.customSkills.globalLimit', { max: MAX_REGISTRATIONS_GLOBAL }), `전역으로 등록한 스킬은 ${MAX_REGISTRATIONS_GLOBAL}개까지야.`);
    case 52: throw new WireError(wire('wireRequests.customSkills.perProjectLimit', { max: MAX_REGISTRATIONS_PER_PROJECT }), `프로젝트에 등록한 스킬은 ${MAX_REGISTRATIONS_PER_PROJECT}개까지야.`);
    case 53: throw new WireError(wire('wireRequests.customSkills.nameTaken'), '같은 이름의 스킬 폴더가 이미 있어. 덮어쓰지 않았어.');
    case 54: throw new WireError(wire('wireRequests.customSkills.nameTakenOtherScope'), '전역 등록과 프로젝트 등록에 같은 이름의 스킬 폴더가 있으면 안 돼. 덮어쓰지 않았어.');
    case 55: throw new WireError(wire('wireRequests.customSkills.overlap'), '등록 대상이 원본이거나 서로 겹쳐 등록할 수 없어.');
    case 43: throw new Error('source changed while copying');
    case 56:
    case 57: {
      const engine = code === 56 ? 'Claude' : 'Codex';
      throw new WireError(wire('wireRequests.customSkills.engineFolderExists', { engine }), `${engine} 위치에 같은 폴더가 이미 있어.`);
    }
    default: checkFileError(issue, dest);
  }
}

/** Project locations for this engine's skill directories. */
export function projectSkillsDir(engine: CustomSkillEngine, projectRoot: string): string {
  return join(projectRoot, engine === 'claude' ? '.claude' : '.agents', 'skills');
}

function destForEngine(engine: CustomSkillEngine, projectRoot: string, folderName: string): string {
  return join(projectSkillsDir(engine, projectRoot), folderName);
}

/** Filter memory only for global records if includeGlobal and project records if projectId is supplied. */
export function summarizeCustomSkills(records: readonly LairCustomSkillRecord[], projectId?: string, includeGlobal = true): LairCustomSkillSummary[] {
  return records.filter(item => isGlobalSkill(item) ? includeGlobal : projectId !== undefined && item.projectId === projectId).map(item => ({
    id: item.id,
    displayName: item.displayName,
    folderName: item.folderName,
    engines: (['claude', 'codex'] as const).filter(eng => Boolean(item.engines[eng])),
    enabled: item.enabled,
    scope: isGlobalSkill(item) ? 'global' as const : 'project' as const,
  }));
}

export interface RegisterCustomSkillInput {
  /** Defaults to project. */
  scope?: 'global' | 'project';
  projectId?: string;
  projectPath?: string;
  sourceFolder: string;
  engines: CustomSkillEngine[];
  existing: readonly LairCustomSkillRecord[];
  stagingParent: string;
  /** Global IDs and homes for extra or linked Claude accounts. */
  claudeAccounts?: ReadonlyArray<{ id: string; home: string }>;
  /** Test-only global overrides for default Claude home and $HOME. Otherwise resolve as the engine does. */
  claudeHome?: string;
  codexHome?: string;
}

/** Resolve the default Claude home via claude-config-dir.ts like the engine, using CLAUDE_CONFIG_DIR or ~/.claude. */
const defaultClaudeHome = claudeConfigDir;

export interface RegisterCustomSkillResult {
  record: LairCustomSkillRecord;
  rollback: () => Promise<void>;
}

export async function registerCustomSkill(input: RegisterCustomSkillInput): Promise<RegisterCustomSkillResult> {
  const engines = [...new Set(input.engines.filter((e): e is CustomSkillEngine => e === 'claude' || e === 'codex'))];
  if (!engines.length) throw new WireError(wire('wireRequests.customSkills.pickEngine'), '대상 형식을 하나 이상 골라 줘.');
  assertCustomSkillMetadataLimit(input.existing);
  const global = input.scope === 'global';
  const homes = [];
  for (const engine of global ? (['claude', 'codex'] as const).filter(e => engines.includes(e)) : engines) {
    const codex = engine === 'codex';
    const home = global ? resolve(codex ? input.codexHome ?? homedir() : input.claudeHome ?? defaultClaudeHome()) : '';
    homes.push({ home, codex, account: '', extra: false });
    if (global && !codex) for (const { id, home } of input.claudeAccounts ?? []) homes.push({ home, account: id, extra: true, codex });
  }
  const same = input.existing.filter(item => global ? isGlobalSkill(item) : !isGlobalSkill(item) && item.projectId === input.projectId);
  const other = input.existing.filter(item => global !== isGlobalSkill(item));
  const full = global ? same.length >= MAX_REGISTRATIONS_GLOBAL
    : input.existing.filter(item => item.projectId === input.projectId).length >= MAX_REGISTRATIONS_PER_PROJECT;
  const { issue, folder: folderName, title, slots } = await agentTools().skillRegister(skillEnv, {
    global, project: input.projectPath ?? '', source: input.sourceFolder, absolute: resolve(input.sourceFolder), staging: input.stagingParent,
    full, same: same.map(item => item.folderName), other: other.map(item => item.folderName), homes,
  });
  checkSkill(issue);
  const rollback = async () => checkSkill(await agentTools().skillRollback(skillEnv, slots));
  const codex = slots.find(item => item.codex);
  const codexSkillPath = codex && join(codex.dest, 'SKILL.md');
  const claudeKey = title.slice(0, 200);
  const record: LairCustomSkillRecord = {
    id: randomUUID(),
    ...(global ? { scope: 'global' as const } : input.projectId ? { projectId: input.projectId } : {}),
    folderName,
    displayName: claudeKey.replace(/[\uD800-\uDBFF]$/, ''),
    claudeSkillKey: claudeKey,
    ...(codexSkillPath ? { codexSkillPath } : {}),
    enabled: true,
    registeredAt: new Date().toISOString(),
    engines: {},
  };
  for (const item of slots) {
    if (item.account) (record.claudeAccountCopies ??= {})[item.account] = savedSlot(item);
    else record.engines[item.codex ? 'codex' : 'claude'] = savedSlot(item);
  }
  return { record, rollback };
}

export async function verifyOwnedCopy(
  slot: CopySlot,
  projectRoot: string,
  expectedDest: string,
  /** For backfill throw non-absence read errors when true. Registration and removal default to false, preserving unreadable copies as modified. */
  strict = false,
): Promise<OwnedCopyState> {
  const reply = await agentTools().skillVerify(skillEnv, nativeSlot(slot, projectRoot), expectedDest, strict);
  checkSkill(reply.issue);
  return (['ok', 'missing', 'modified', 'outside', 'link', 'path-mismatch'] as const)[reply.state];
}

/** Stage removal on the same device in stageIn or projectRoot by default. Global Codex copies use $HOME/.agents instead of the home root. */
export async function stageOwnedCopy(slot: CopySlot, projectRoot: string, expectedDest: string, stagingParent: string, stageIn?: string): Promise<string | null> {
  const state = await verifyOwnedCopy(slot, projectRoot, expectedDest);
  if (state !== 'ok') return null;
  const staged = join(stageIn ?? projectRoot, `.lair-skill-unlink-${randomUUID()}`);
  const before = await lstat(slot.destPath);
  if (before.dev !== slot.directoryDev || before.ino !== slot.directoryIno || await hasLinkPiece(slot.destPath, projectRoot)) return null;
  await rename(slot.destPath, staged);
  const moved = await lstat(staged);
  if (moved.dev !== slot.directoryDev || moved.ino !== slot.directoryIno) { await rename(staged, slot.destPath); throw new WireError(wire('wireRequests.customSkills.unregisterPathChanged'), '사본 경로가 변경되어 해제를 멈췄어.'); }
  return staged;
}

export async function commitStagedRemovals(staged: ReadonlyArray<{ stagedPath: string; slot: CopySlot; projectRoot: string }>): Promise<boolean> {
  const reply = await agentTools().skillCommit(skillEnv, staged.map(item => nativeSlot({ ...item.slot, destPath: item.stagedPath }, item.projectRoot)));
  checkSkill(reply.issue);
  return reply.state !== 0;
}

export async function restoreStagedCopies(staged: ReadonlyArray<{ engine: CustomSkillEngine; stagedPath: string; destPath: string }>): Promise<void> {
  for (const item of staged) {
    if (await lstat(item.destPath).catch(() => null)) throw new WireError(wire('wireRequests.customSkills.restoreKept', { path: item.stagedPath }), '원래 위치에 새 폴더가 있어 복구 사본은 보존했어. ' + item.stagedPath);
    await rename(item.stagedPath, item.destPath);
  }
}

export function destForEnginePath(engine: CustomSkillEngine, projectPath: string, folderName: string): string {
  return destForEngine(engine, resolve(projectPath), folderName);
}

/** One global copy to reclaim on removal. boundary is the trusted real home and stageIn holds temporary removal directories. */
export interface GlobalRemoval { engine: CustomSkillEngine; slot: CopySlot; expected: string; boundary: string; stageIn?: string }

/**
 * Resolve all global copies for removal across default Claude home, account homes and Codex. Omit copies whose homes disappeared as already absent.
 * accountHome resolves an account ID using accounts.ts accountHome bound to dataDir.
 */
export async function planGlobalRemovals(record: LairCustomSkillRecord, accountHome: (id: string) => string, homes: { claudeHome?: string; codexHome?: string } = {}): Promise<GlobalRemoval[]> {
  const entries: Array<{ engine: CustomSkillEngine; slot: CopySlot; home: string }> = [];
  if (record.engines.claude) entries.push({ engine: 'claude', slot: record.engines.claude, home: resolve(homes.claudeHome ?? defaultClaudeHome()) });
  for (const [id, slot] of Object.entries(record.claudeAccountCopies ?? {})) entries.push({ engine: 'claude', slot, home: accountHome(id) });
  if (record.engines.codex) entries.push({ engine: 'codex', slot: record.engines.codex, home: resolve(homes.codexHome ?? homedir()) });
  const roots = await agentTools().skillRoots(entries.map(item => item.home));
  const out: GlobalRemoval[] = [];
  entries.forEach(({ engine, slot }, i) => {
    const boundary = roots[i];
    if (!boundary) return;
    const stageIn = engine === 'codex' ? join(boundary, '.agents') : undefined;
    out.push({ engine, slot, expected: join(stageIn ?? boundary, 'skills', record.folderName), boundary, ...(stageIn ? { stageIn } : {}) });
  });
  return out;
}

/** Track successful or intentionally skipped account and record pairs in memory for this run. Leave transient failures unmarked for retry on later runs. */
const handledAccountCopies = new Set<string>();

/** In-memory preflight finds unprocessed global records without copy metadata for this Claude home. An empty array avoids disk access. */
export function pendingGlobalAccountCopies(records: readonly LairCustomSkillRecord[], accountId: string): LairCustomSkillRecord[] {
  return records.filter(item => isGlobalSkill(item) && item.engines.claude && !item.claudeAccountCopies?.[accountId] && !handledAccountCopies.has(`${item.id}|${accountId}`));
}

export function markGlobalAccountCopyHandled(recordId: string, accountId: string): void { handledAccountCopies.add(`${recordId}|${accountId}`); }

/**
 * Populate new Claude homes only from existing copies with unchanged content hashes. Prefer the default home then other accounts.
 * Return null only for intentional skips due to existing names or no trusted source. Throw on unreadable homes or sources and changes during copying
 * so the caller can continue execution without marking completion and retry next run.
 */
export async function copyGlobalSkillToAccount(record: LairCustomSkillRecord, accountHomePath: string, stagingParent: string): Promise<CopySlot | null> {
  const candidates = [record.engines.claude, ...Object.values(record.claudeAccountCopies ?? {})].filter((slot): slot is CopySlot => Boolean(slot));
  const reply = await agentTools().skillAccountCopy(skillEnv, accountHomePath, record.folderName, stagingParent,
    candidates.map(slot => nativeSlot(slot, dirname(dirname(slot.destPath)))));
  checkSkill(reply.issue);
  return reply.slots.length ? savedSlot(reply.slots[0]) : null;
}

/** Roll back copies after metadata save failure only when ownership remains intact. */
export async function removeGlobalAccountCopy(slot: CopySlot, accountHomePath: string): Promise<void> {
  checkSkill(await agentTools().skillRemove(skillEnv, nativeSlot(slot, accountHomePath)));
}

/**
 * Read disabled Claude names by copy path for default and global account homes once during asynchronous prepareRun.
 * Cache in memory for synchronous customSkillDisableKeys so disabling survives user edits to a copy's name.
 */
export async function readClaudeCurrentNames(records: readonly LairCustomSkillRecord[], projectPaths: ReadonlyMap<string, string>, scope?: ClaudeNameScope): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const targets = claudeNameTargets(records, projectPaths, scope);
  const api = agentTools();
  const names = await api.skillNames(new api.PruvCancel(), targets, skillEnv.platform);
  names.forEach((name, i) => { if (name) out.set(targets[i].destPath, name.slice(0, 200)); });
  return out;
}

/** Read all names by default. With a scope read only global default copies, accountId copies and project records containing runDir. */
export interface ClaudeNameScope { runDir?: string; accountId?: string }

/** Compute in-scope disabled Claude copy locations for name lookup from memory only. */
export function claudeNameTargets(records: readonly LairCustomSkillRecord[], projectPaths: ReadonlyMap<string, string>, scope?: ClaudeNameScope): Array<{ destPath: string; root: string; folderName: string }> {
  const out: Array<{ destPath: string; root: string; folderName: string }> = [];
  const runReal = scope?.runDir === undefined ? undefined : resolve(scope.runDir);
  for (const record of records) {
    if (record.enabled || !record.engines.claude) continue;
    const global = isGlobalSkill(record);
    const projectPath = global ? undefined : projectPaths.get(record.projectId ?? '');
    if (!global && !projectPath) continue;
    if (!global && scope) {
      const root = resolve(projectPath!);
      if (runReal === undefined || (!withinPath(root, runReal, true) && !samePath(root, runReal))) continue;
    }
    const accountCopy = global && scope?.accountId && validAccountId(scope.accountId) ? record.claudeAccountCopies?.[scope.accountId] : undefined;
    const slots = global ? [record.engines.claude, ...(scope ? (accountCopy ? [accountCopy] : []) : Object.values(record.claudeAccountCopies ?? {}))] : [record.engines.claude];
    for (const slot of slots) out.push({ destPath: slot.destPath, root: global ? dirname(dirname(slot.destPath)) : resolve(projectPath!), folderName: record.folderName });
  }
  return out;
}

export interface DisableKeyOptions {
  /** Compute only the requested engine or both by default. */
  engine?: CustomSkillEngine;
  /** Current copy names preloaded by readClaudeCurrentNames. Fall back to registration keys alone if absent. */
  names?: ReadonlyMap<string, string>;
  /** Claude configuration home for this run (account home for extra accounts). Include current names from that account's copies in disable keys. */
  claudeHome?: string;
}

/** Use only memory records and preloaded names without reading files. */
export function customSkillDisableKeys(
  records: readonly LairCustomSkillRecord[],
  projectPaths: ReadonlyMap<string, string>,
  runProjectPath: string | undefined,
  options: DisableKeyOptions = {},
): { claude: string[]; codex: string[] } {
  const claude: string[] = [];
  const codex: string[] = [];
  const allowed = new Map<string, boolean>();
  const runReal = resolve(runProjectPath ?? '');
  const accountId = options.claudeHome ? basename(options.claudeHome) : undefined;
  for (const record of records) {
    if (record.enabled) continue;
    // Apply global disables on every run regardless of directory.
    const global = isGlobalSkill(record);
    if (!global) {
      const projectPath = runProjectPath === undefined ? undefined : projectPaths.get(record.projectId ?? '');
      if (!projectPath) continue;
      if (!allowed.has(projectPath)) {
        const root = resolve(projectPath);
        allowed.set(projectPath, withinPath(root, runReal, true) || samePath(root, runReal));
      }
      if (!allowed.get(projectPath)) continue;
    }
    if (record.engines.claude && options.engine !== 'codex') {
      if (record.claudeSkillKey) claude.push(record.claudeSkillKey);
      // Disable current names even after edits for default home and current account copies. Retain registration keys too.
      const accountCopy = global && accountId && validAccountId(accountId) ? record.claudeAccountCopies?.[accountId] : undefined;
      for (const slot of [record.engines.claude, ...(accountCopy ? [accountCopy] : [])]) {
        const key = options.names?.get(slot.destPath);
        if (key && !claude.includes(key)) claude.push(key);
      }
    }
    if (record.codexSkillPath && record.engines.codex && options.engine !== 'claude') codex.push(record.codexSkillPath);
  }
  return { claude, codex };
}
