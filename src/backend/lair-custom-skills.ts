// User-registered Lair skill directories under project realpaths (.claude/skills and .agents/skills).
// Global skills use Claude homes and $HOME/.agents/skills.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { LairCustomSkillCopy, LairCustomSkillRecord, LairCustomSkillSummary } from '../shared/contracts';
import { wire, WireError } from '../shared/i18n/wire';
import { validAccountId } from './accounts';
import { hasLinkPiece, pathPieces, samePath, withinPath } from './path-compare';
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

function parseFrontmatter(skillMd: string, fallbackFolder: string): SkillFrontmatter {
  const head = skillMd.replace(/^﻿/, '').split(/\r?\n/).slice(0, 80).join('\n');
  if (!head.startsWith('---')) return { displayName: fallbackFolder.slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''), claudeKey: fallbackFolder };
  const end = head.indexOf('\n---', 3);
  const block = end >= 0 ? head.slice(3, end) : head.slice(3);
  let displayName = fallbackFolder;
  let claudeKey = fallbackFolder;
  for (const line of block.split(/\r?\n/)) {
    const nameMatch = /^name:\s*(.*?)\s*$/.exec(line);
    if (nameMatch) {
      const raw = nameMatch[1].trim().replace(/\s+#.*$/, '').replace(/^(['"])(.*)\1$/, '$2').trim();
      if (raw) { displayName = raw.slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''); claudeKey = raw; }
      continue;
    }

  }
  return { displayName: displayName.slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''), claudeKey: claudeKey.slice(0, 200) };
}

async function listFilesRecursive(root: string): Promise<Array<{ rel: string; size: number; mode: number }>> {
  const out: Array<{ rel: string; size: number; mode: number }> = [];
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new WireError(wire('wireRequests.customSkills.symlinkInFolder'), '스킬 폴더에 심볼릭 링크가 있어 등록할 수 없어.');
      if (entry.isDirectory()) await walk(abs);
      else if (entry.isFile()) {
        const info = await lstat(abs);
        out.push({ rel: relative(root, abs).split(sep).join('/'), size: info.size, mode: info.mode });
      } else throw new WireError(wire('wireRequests.customSkills.nonRegularEntry'), '스킬 폴더에 일반 파일이 아닌 항목이 있어 등록할 수 없어.');
    }
  }
  await walk(root);
  return out;
}

async function directoryEntries(root: string): Promise<Array<{ rel: string; mode: number }>> {
  const out: Array<{ rel: string; mode: number }> = [];
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new WireError(wire('wireRequests.customSkills.linkInFolder'), '스킬 폴더에 링크가 있어 등록할 수 없어.');
      if (entry.isDirectory()) { const info = await lstat(abs); out.push({ rel: relative(root, abs).split(sep).join('/'), mode: info.mode & 0o777 }); await walk(abs); }
    }
  }
  await walk(root);
  return out;
}

async function preserveDirectories(source: string, target: string): Promise<void> {
  const dirs = await directoryEntries(source);
  for (const dir of dirs) await mkdir(join(target, dir.rel), { recursive: true, mode: 0o700 });
  for (const dir of [...dirs].reverse()) await chmod(join(target, dir.rel), dir.mode);
}

async function contentHash(root: string, files: Array<{ rel: string; size: number }>): Promise<string> {
  const hash = createHash('sha256');
  for (const dir of await directoryEntries(root)) hash.update('dir\0').update(dir.rel).update('\0').update(String(dir.mode)).update('\0');
  for (const file of files) {
    hash.update(file.rel).update('\0').update(String(file.size)).update('\0');
    const abs = join(root, file.rel);
    const info = await lstat(abs);
    if (!info.isFile() || info.size !== file.size) throw new WireError(wire('wireRequests.customSkills.changedRetry'), '스킬 폴더가 등록 도중 바뀌었어. 다시 시도해 줘.');
    hash.update(String(info.mode & 0o777)).update('\0');
    const data = await readFile(abs);
    hash.update(data);
  }
  return hash.digest('hex');
}

async function copyTreeToStaging(sourceRoot: string, stagingRoot: string, files: Array<{ rel: string; size: number; mode: number }>): Promise<void> {
  await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
  for (const file of files) {
    const from = join(sourceRoot, file.rel);
    const to = join(stagingRoot, file.rel);
    if (await hasLinkPiece(from, sourceRoot)) throw new WireError(wire('wireRequests.customSkills.linkInFolder'), '스킬 폴더에 링크가 있어 등록할 수 없어.');
    const info = await lstat(from);
    if (!info.isFile() || info.size !== file.size) throw new WireError(wire('wireRequests.customSkills.changedDuring'), '스킬 폴더가 등록 도중 바뀌었어.');
    await mkdir(dirname(to), { recursive: true, mode: 0o700 });
    await copyFile(from, to);
    await chmodPreserve(to, file.mode);
  }
  await preserveDirectories(sourceRoot, stagingRoot);
}

async function chmodPreserve(path: string, mode: number): Promise<void> {
  await chmod(path, mode & 0o777);
}

type CopySlot = LairCustomSkillCopy;

async function removeClaimedCopy(dest: string, boundary: string, identity: { dev: number; ino: number }, staging: string): Promise<void> {
  if (await hasLinkPiece(dest, boundary)) throw new WireError(wire('wireRequests.customSkills.copyPathChanged'), '사본 경로가 바뀌어 자동 회수하지 않았어.');
  const current = await lstat(dest).catch(() => null);
  if (!current) return;
  if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) throw new WireError(wire('wireRequests.customSkills.copyOwnerChanged'), '사본 소유가 바뀌어 자동 회수하지 않았어.');
  const sourceFiles = await listFilesRecursive(staging);
  const allowed = new Set(sourceFiles.map(item => item.rel));
  const actual = await listFilesRecursive(dest);
  for (const item of actual) {
    if (!allowed.has(item.rel)) throw new WireError(wire('wireRequests.customSkills.copyHasNewFile'), '사본에 새 파일이 있어 자동 회수하지 않았어.');
    const expected = await readFile(join(staging, item.rel));
    const content = await readFile(join(dest, item.rel));
    if (content.length > expected.length || !content.equals(expected.subarray(0, content.length))) throw new WireError(wire('wireRequests.customSkills.copyModified'), '사본이 수정되어 자동 회수하지 않았어.');
  }
  const again = await lstat(dest);
  if (again.dev !== identity.dev || again.ino !== identity.ino || await hasLinkPiece(dest, boundary)) throw new WireError(wire('wireRequests.customSkills.copyPathChanged'), '사본 경로가 바뀌어 자동 회수하지 않았어.');
  await rm(dest, { recursive: true });
}

async function hasExistingLinkPiece(path: string, boundary: string): Promise<boolean> {
  for (const piece of pathPieces(path, boundary)) {
    try { if ((await lstat(piece)).isSymbolicLink()) return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  }
  return false;
}

async function publishStaging(stagingRoot: string, destRoot: string, boundary: string): Promise<{ dev: number; ino: number }> {
  const parent = dirname(destRoot);
  if (await hasExistingLinkPiece(parent, boundary)) throw new WireError(wire('wireRequests.customSkills.linkAtDest'), '대상 위치에 링크가 있어 등록할 수 없어.');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (await hasExistingLinkPiece(parent, boundary)) throw new WireError(wire('wireRequests.customSkills.linkAtDest'), '대상 위치에 링크가 있어 등록할 수 없어.');
  // Reclaim only destinations created exclusively by this operation. Leave existing directories untouched.
  try { await mkdir(destRoot, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new WireError(wire('wireRequests.customSkills.folderExistsAtDest'), '같은 위치에 폴더가 이미 있어. 덮어쓰지 않았어.'); throw error; }
  const identity = await lstat(destRoot);
  try {
    const files = await listFilesRecursive(stagingRoot);
    // Publish the body last to prevent discovery of incomplete skills.
    files.sort((a, b) => Number(a.rel === 'SKILL.md') - Number(b.rel === 'SKILL.md'));
    for (const file of files) {
      const to = join(destRoot, file.rel);
      await mkdir(dirname(to), { recursive: true, mode: 0o700 });
      if (await hasExistingLinkPiece(to, boundary)) throw new WireError(wire('wireRequests.customSkills.linkAppeared'), '대상 경로에 링크가 생겨 등록을 멈췄어.');
      await copyFile(join(stagingRoot, file.rel), to, constants.COPYFILE_EXCL);
      await chmod(to, file.mode & 0o777);
    }
    await preserveDirectories(stagingRoot, destRoot);
    return { dev: identity.dev, ino: identity.ino };
  } catch (error) {
    await removeClaimedCopy(destRoot, boundary, identity, stagingRoot);
    throw error;
  }
}

/** Project locations for this engine's skill directories. */
export function projectSkillsDir(engine: CustomSkillEngine, projectRoot: string): string {
  return join(projectRoot, engine === 'claude' ? '.claude' : '.agents', 'skills');
}

function destForEngine(engine: CustomSkillEngine, projectRoot: string, folderName: string): string {
  return join(projectSkillsDir(engine, projectRoot), folderName);
}

function withinProject(projectRoot: string, path: string): boolean {
  return withinPath(projectRoot, path, false) || samePath(projectRoot, path);
}

async function rejectSelfCopy(sourceReal: string, dests: string[]): Promise<void> {
  for (const dest of dests) {
    const destReal = await realpath(dest).catch(() => dest);
    if (samePath(sourceReal, destReal) || withinPath(sourceReal, destReal, true) || withinPath(destReal, sourceReal, true)) {
      throw new WireError(wire('wireRequests.customSkills.overlap'), '등록 대상이 원본이거나 서로 겹쳐 등록할 수 없어.');
    }
  }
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

/** One copy location. dest is the copy directory. Check links only below trusted home or project boundary. accountId identifies extra or linked Claude account copies. */
interface PlannedCopy { engine: CustomSkillEngine; dest: string; boundary: string; accountId?: string }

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

async function realFolder(path: string): Promise<string | null> {
  const real = await realpath(path).catch(() => null);
  if (!real) return null;
  return (await lstat(real).catch(() => null))?.isDirectory() ? real : null;
}

/** Only ENOENT and ENOTDIR mean absence. Treat other filesystem errors including permission and I/O failures as transient. */
function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Return null for non-directories. Propagate read and path errors for unmarked retries on later runs. With missingOk only absence errors become null. */
async function realFolderStrict(path: string, missingOk = false): Promise<string | null> {
  try {
    const real = await realpath(path);
    return (await lstat(real)).isDirectory() ? real : null;
  } catch (error) {
    if (missingOk && isMissing(error)) return null;
    throw error;
  }
}

/** Global copies span the default Claude home, all available Claude account homes deduplicated by real path, and Codex $HOME/.agents/skills. */
async function planGlobalCopies(engines: readonly CustomSkillEngine[], folderName: string, input: Pick<RegisterCustomSkillInput, 'claudeAccounts' | 'claudeHome' | 'codexHome'>): Promise<PlannedCopy[]> {
  const planned: PlannedCopy[] = [];
  if (engines.includes('claude')) {
    const home = resolve(input.claudeHome ?? defaultClaudeHome());
    const root = await realFolder(home) ?? home;
    planned.push({ engine: 'claude', dest: join(root, 'skills', folderName), boundary: root });
    for (const account of input.claudeAccounts ?? []) {
      const accountRoot = await realFolder(account.home);
      if (!accountRoot || planned.some(item => item.engine === 'claude' && samePath(item.boundary, accountRoot))) continue;
      planned.push({ engine: 'claude', dest: join(accountRoot, 'skills', folderName), boundary: accountRoot, accountId: account.id });
    }
  }
  if (engines.includes('codex')) {
    const home = resolve(input.codexHome ?? homedir());
    const root = await realFolder(home) ?? home;
    planned.push({ engine: 'codex', dest: join(root, '.agents', 'skills', folderName), boundary: root });
  }
  return planned;
}

export interface RegisterCustomSkillResult {
  record: LairCustomSkillRecord;
  rollback: () => Promise<void>;
}

export async function registerCustomSkill(input: RegisterCustomSkillInput): Promise<RegisterCustomSkillResult> {
  const engines = [...new Set(input.engines.filter((e): e is CustomSkillEngine => e === 'claude' || e === 'codex'))];
  if (!engines.length) throw new WireError(wire('wireRequests.customSkills.pickEngine'), '대상 형식을 하나 이상 골라 줘.');
  assertCustomSkillMetadataLimit(input.existing);
  const global = input.scope === 'global';
  let projectRoot = '';
  if (!global) {
    projectRoot = await realpath(input.projectPath ?? '').catch(() => { throw new WireError(wire('wireRequests.customSkills.projectFolderNotFound'), '프로젝트 폴더를 찾을 수 없어.'); });
    const projectInfo = await lstat(projectRoot);
    if (!projectInfo.isDirectory()) throw new WireError(wire('wireRequests.customSkills.projectFolderNotFound'), '프로젝트 폴더를 찾을 수 없어.');
    if (await hasLinkPiece(projectRoot)) throw new WireError(wire('wireRequests.customSkills.linkInProjectPath'), '프로젝트 경로에 링크가 있어 스킬을 등록할 수 없어.');
  }
  if (await hasLinkPiece(resolve(input.sourceFolder)))throw new WireError(wire('wireRequests.customSkills.linkInSourcePath'), '스킬 폴더 경로에 링크가 있어 등록할 수 없어.');
  const sourceReal = await realpath(input.sourceFolder).catch(() => { throw new WireError(wire('wireRequests.customSkills.sourceNotFound'), '스킬 폴더를 찾을 수 없어.'); });
  const sourceInfo = await lstat(sourceReal);
  if (!sourceInfo.isDirectory()) throw new WireError(wire('wireRequests.customSkills.notFolder'), '스킬 폴더가 아니야.');
  if (await hasLinkPiece(sourceReal)) throw new WireError(wire('wireRequests.customSkills.linkInSourcePath'), '스킬 폴더 경로에 링크가 있어 등록할 수 없어.');
  const skillMd = join(sourceReal, 'SKILL.md');
  const skillMdInfo = await lstat(skillMd).catch(() => null);
  if (!skillMdInfo?.isFile()) throw new WireError(wire('wireRequests.customSkills.needSkillMd'), 'SKILL.md 가 있는 폴더를 골라 줘.');
  const folderName = basename(sourceReal);
  if (!SKILL_FOLDER_NAME.test(folderName)) throw new WireError(wire('wireRequests.customSkills.badFolderName'), '폴더 이름에 쓸 수 없는 글자가 있어.');
  if (global ? input.existing.filter(isGlobalSkill).length >= MAX_REGISTRATIONS_GLOBAL : input.existing.filter(item => item.projectId === input.projectId).length >= MAX_REGISTRATIONS_PER_PROJECT) {
    throw global ? new WireError(wire('wireRequests.customSkills.globalLimit', { max: MAX_REGISTRATIONS_GLOBAL }), `전역으로 등록한 스킬은 ${MAX_REGISTRATIONS_GLOBAL}개까지야.`)
      : new WireError(wire('wireRequests.customSkills.perProjectLimit', { max: MAX_REGISTRATIONS_PER_PROJECT }), `프로젝트에 등록한 스킬은 ${MAX_REGISTRATIONS_PER_PROJECT}개까지야.`);
  }
  // Report same-scope name collisions as nameTaken. Reject cross-scope collisions separately because Claude prioritizes personal over project skills.
  const sameName = input.existing.filter(item => item.folderName === folderName);
  if (sameName.some(item => global ? isGlobalSkill(item) : !isGlobalSkill(item) && item.projectId === input.projectId)) throw new WireError(wire('wireRequests.customSkills.nameTaken'), '같은 이름의 스킬 폴더가 이미 있어. 덮어쓰지 않았어.');
  if (sameName.some(item => global ? !isGlobalSkill(item) : isGlobalSkill(item))) throw new WireError(wire('wireRequests.customSkills.nameTakenOtherScope'), '전역 등록과 프로젝트 등록에 같은 이름의 스킬 폴더가 있으면 안 돼. 덮어쓰지 않았어.');
  const front = parseFrontmatter(await readFile(skillMd, 'utf8'), folderName);
  const files = await listFilesRecursive(sourceReal);
  const hash = await contentHash(sourceReal, files);
  const planned: PlannedCopy[] = global ? await planGlobalCopies(engines, folderName, input)
    : engines.map(engine => ({ engine, dest: destForEngine(engine, projectRoot, folderName), boundary: projectRoot }));
  await rejectSelfCopy(sourceReal, planned.map(item => item.dest));
  for (const item of planned) {
    try {
      const exists = await lstat(item.dest);
      if (exists.isDirectory() || exists.isFile()) throw new Error('already');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        if ((error as Error).message === 'already') throw new WireError(wire('wireRequests.customSkills.engineFolderExists', { engine: item.engine === 'claude' ? 'Claude' : 'Codex' }), `${item.engine === 'claude' ? 'Claude' : 'Codex'} 위치에 같은 폴더가 이미 있어.`);
        throw error;
      }
    }
  }
  const published: Array<{ engine: CustomSkillEngine; dest: string; boundary: string; accountId?: string; slot: CopySlot }> = [];
  const rollback = async () => {
    // Global copies span multiple homes. Attempt every removal despite failures and report all remaining copies together.
    const kept: string[] = [];
    for (const item of [...published].reverse()) {
      try {
        if (await verifyOwnedCopy(item.slot, item.boundary, item.dest) === 'ok') await rm(item.dest, { recursive: true });
        else kept.push(item.dest);
      } catch { kept.push(item.dest); }
    }
    if (kept.length) throw new WireError(wire('wireRequests.customSkills.rollbackKept', { path: kept.join(', ') }), '등록을 마치지 못했고 변경된 사본은 보존했어. ' + kept.join(', '));
  };
  try {
    for (const item of planned) {
      const staging = await mkdtemp(join(input.stagingParent, 'lair-skill-'));
      try {
        await copyTreeToStaging(sourceReal, staging, files);
        const stagedHash = await contentHash(staging, files);
        if (stagedHash !== hash) throw new WireError(wire('wireRequests.customSkills.verifyFailed'), '등록 사본 검증에 실패했어. 다시 시도해 줘.');
        const identity = await publishStaging(staging, item.dest, item.boundary);
        published.push({ ...item, slot: { destPath: item.dest, contentHash: hash, directoryDev: identity.dev, directoryIno: identity.ino } });
        await rm(staging, { recursive: true });
      } catch (error) {
        await rm(staging, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    }
  } catch (error) {
    await rollback();
    throw error;
  }
  const codexSkillPath = planned.find(item => item.engine === 'codex') ? join(planned.find(item => item.engine === 'codex')!.dest, 'SKILL.md') : undefined;
  const record: LairCustomSkillRecord = {
    id: randomUUID(),
    ...(global ? { scope: 'global' as const } : input.projectId ? { projectId: input.projectId } : {}),
    folderName,
    displayName: front.displayName,
    claudeSkillKey: front.claudeKey,
    ...(codexSkillPath ? { codexSkillPath } : {}),
    enabled: true,
    registeredAt: new Date().toISOString(),
    engines: {},
  };
  for (const item of published) {
    if (item.accountId) (record.claudeAccountCopies ??= {})[item.accountId] = item.slot;
    else record.engines[item.engine] = item.slot;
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
  const real = (path: string) => realpath(path).catch((error: unknown) => { if (strict && !isMissing(error)) throw error; return null; });
  const rootReal = await real(projectRoot);
  if (!rootReal) return 'outside';
  if (!samePath(expectedDest, slot.destPath) && resolve(expectedDest) !== resolve(slot.destPath)) return 'path-mismatch';
  if (!withinProject(rootReal, slot.destPath)) return 'outside';
  if (await hasExistingLinkPiece(slot.destPath, rootReal)) return 'link';
  const destReal = await real(slot.destPath);
  if (!destReal) return 'missing';
  if (!samePath(destReal, expectedDest)) return 'path-mismatch';
  const parent = dirname(destReal);
  if (await hasLinkPiece(parent, rootReal)) return 'link';
  try {
    const atPath = await lstat(slot.destPath);
    const atReal = await lstat(destReal);
    if (atPath.ino !== atReal.ino || atPath.dev !== atReal.dev || atPath.dev !== slot.directoryDev || atPath.ino !== slot.directoryIno) return 'modified';
    const files = await listFilesRecursive(destReal);
    const hash = await contentHash(destReal, files);
    return hash === slot.contentHash ? 'ok' : 'modified';
  } catch (error) {
    if (strict && !isMissing(error)) throw error;
    return 'modified';
  }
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
  let preserved = false;
  for (const item of staged) {
    const slot = { ...item.slot, destPath: item.stagedPath };
    if (await verifyOwnedCopy(slot, item.projectRoot, item.stagedPath) !== 'ok') { preserved = true; continue; }
    try { await rm(item.stagedPath, { recursive: true }); } catch { preserved = true; }
  }
  return preserved;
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
  const out: GlobalRemoval[] = [];
  if (record.engines.claude) {
    const root = await realFolder(resolve(homes.claudeHome ?? defaultClaudeHome()));
    if (root) out.push({ engine: 'claude', slot: record.engines.claude, expected: join(root, 'skills', record.folderName), boundary: root });
  }
  for (const [accountId, slot] of Object.entries(record.claudeAccountCopies ?? {})) {
    const root = await realFolder(accountHome(accountId));
    if (root) out.push({ engine: 'claude', slot, expected: join(root, 'skills', record.folderName), boundary: root });
  }
  if (record.engines.codex) {
    const root = await realFolder(resolve(homes.codexHome ?? homedir()));
    if (root) out.push({ engine: 'codex', slot: record.engines.codex, expected: join(root, '.agents', 'skills', record.folderName), boundary: root, stageIn: join(root, '.agents') });
  }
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
  const accountRoot = await realFolderStrict(accountHomePath);
  if (!accountRoot) return null;
  const dest = join(accountRoot, 'skills', record.folderName);
  const taken = await lstat(dest).then(() => true, (error: unknown) => { if (isMissing(error)) return false; throw error; });
  if (taken) return null;
  const candidates = [record.engines.claude, ...Object.values(record.claudeAccountCopies ?? {})].filter((slot): slot is CopySlot => Boolean(slot));
  for (const slot of candidates) {
    const root = await realFolderStrict(dirname(dirname(slot.destPath)), true);
    if (!root || await verifyOwnedCopy(slot, root, slot.destPath, true) !== 'ok') continue;
    const sourceReal = await realpath(slot.destPath);
    const files = await listFilesRecursive(sourceReal);
    const staging = await mkdtemp(join(stagingParent, 'lair-skill-'));
    try {
      await copyTreeToStaging(sourceReal, staging, files);
      if (await contentHash(staging, files) !== slot.contentHash) throw new Error('source changed while copying');
      const identity = await publishStaging(staging, dest, accountRoot);
      return { destPath: dest, contentHash: slot.contentHash, directoryDev: identity.dev, directoryIno: identity.ino };
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  return null;
}

/** Roll back copies after metadata save failure only when ownership remains intact. */
export async function removeGlobalAccountCopy(slot: CopySlot, accountHomePath: string): Promise<void> {
  const root = await realFolder(accountHomePath);
  if (root && await verifyOwnedCopy(slot, root, slot.destPath) === 'ok') await rm(slot.destPath, { recursive: true });
}

/** Asynchronously read the current Claude name from the copy's SKILL.md. Return undefined for unreadable or untrusted files. */
async function readCopyClaudeName(copyPath: string, root: string, folderName: string): Promise<string | undefined> {
  const path = join(copyPath, 'SKILL.md');
  try {
    const info = await lstat(path);
    const real = await realpath(path);
    if (info.isFile() && info.size <= 1024 * 1024 && samePath(real, path) && withinPath(root, real, false)) return parseFrontmatter(await readFile(path, 'utf8'), folderName).claudeKey || undefined;
  } catch { /* Retain the saved key if the copy is unreadable. */ }
  return undefined;
}

/**
 * Read disabled Claude names by copy path for default and global account homes once during asynchronous prepareRun.
 * Cache in memory for synchronous customSkillDisableKeys so disabling survives user edits to a copy's name.
 */
export async function readClaudeCurrentNames(records: readonly LairCustomSkillRecord[], projectPaths: ReadonlyMap<string, string>, scope?: ClaudeNameScope): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const target of claudeNameTargets(records, projectPaths, scope)) {
    const key = await readCopyClaudeName(target.destPath, target.root, target.folderName);
    if (key) out.set(target.destPath, key);
  }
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
