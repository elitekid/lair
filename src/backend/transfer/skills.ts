// Read skill folders individually on the sender, then assess, extract and register them on the receiver.
// Use a dedicated reader because scanFolder requires paths inside the working root. Copy or skip name collisions without overwrites or undo records.
// Avoid package.ts and requests.ts imports to prevent cycles as in folder.ts. Inject lairCustomSkillRegister from src/backend/requests/skills.ts.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, lstatSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { TransferApplyResult, TransferBlob, TransferChoice, TransferPreviewItem, TransferSelection, TransferSkillCandidate } from '../../shared/requests/transfer';
import type { TransferManifest, TransferSkill, TransferSkillEntry } from '../../shared/requests/transfer-package';
import { claudeConfigDir } from '../claude-config-dir';
import { destForEnginePath, projectSkillsDir, SKILL_FOLDER_NAME } from '../lair-custom-skills';
import { withinPath } from '../path-compare';
import { matchesQuery } from '../requests/ai-result';
import type { SkillRequests } from '../requests/skills';
import { entryPathValid, extractBlob } from './folder';
import { plainFileName, SKILL_ENTRIES_MAX, SKILLS_MAX } from './schema';

export type TransferSkillEngine = 'claude' | 'codex';

/** Only service dependencies needed for skill transfers. */
export interface TransferSkillDeps {
  /** Registered projects identify the skill's source project name and locate its match on the receiver. */
  projects(): ReadonlyArray<{ id: string; name: string; path: string }>;
  /** Receiver engines supporting skill installation. Block every row if none are available. */
  engines(): readonly TransferSkillEngine[];
  /**
   * Reuse custom skill registration for path resolution, link rejection, content hashing and rollback on failure.
   * Optional lairCustomSkillsList and claudeAccounts let previews match registration checks for global and project name conflicts and additional Claude account locations. Skip unavailable checks.
   */
  skills: Pick<SkillRequests, 'lairCustomSkillRegister'> & Partial<Pick<SkillRequests, 'lairCustomSkillsList' | 'claudeAccounts'>>;
  /** Base directories for global skills. Default to the Claude configuration directory and user home as in registration. */
  homes?: { claude: string; codex: string };
}

const PLACEHOLDER_SHA = '0'.repeat(64);
const SKILL_NAME_HEAD = 16 * 1024;

/** Exclude login and secret filenames at every depth. List only names without reading values. */
const SECRET_FILE = /^(?:\.credentials\.json|auth\.json|\.env(?:\..*)?|\.netrc|_netrc|\.npmrc|.*\.(?:pem|key)|id_(?:rsa|dsa|ecdsa|ed25519).*|.*token.*)$/i;
const ENGINE_HOME_DIR = /^\.(?:codex|claude)$/i;
const AUTH_NAME = /auth|credential/i;
function secretFile(rel: string): boolean {
  const parts = rel.split('/');
  const name = parts[parts.length - 1];
  return SECRET_FILE.test(name) || (AUTH_NAME.test(name) && parts.slice(0, -1).some(part => ENGINE_HOME_DIR.test(part)));
}

/* Hashing */

/** Hash entry kind, path, size and file sha256. Omit permissions and modification times so identical content matches across operating systems. */
export function skillContentHash(entries: readonly TransferSkillEntry[], shaOf: (blob: string) => string): string {
  const hash = createHash('sha256');
  for (const entry of [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${entry.type}\0${entry.path}\0${entry.bytes}\0${entry.blob ? shaOf(entry.blob) : ''}\n`);
  }
  return hash.digest('hex');
}

/** Sender render recomputes each skill's contentHash after blob sha256 values are available. */
export function finalizeSkillHashes(skills: readonly TransferSkill[], blobs: readonly TransferBlob[]): void {
  const sha = new Map(blobs.map(blob => [blob.name, blob.sha256]));
  for (const skill of skills) skill.contentHash = skillContentHash(skill.entries, name => sha.get(name) ?? '');
}

async function fileSha(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Hash destination folders, skipping links and special files as on the sender. Return null for oversized folders and treat them as different. */
async function folderHash(root: string, limitBytes: number): Promise<string | null> {
  const entries: TransferSkillEntry[] = [];
  const shas = new Map<string, string>();
  let total = 0;
  const walk = async (rel: string, abs: string): Promise<boolean> => {
    for (const name of await readdir(abs)) {
      const childRel = rel ? `${rel}/${name}` : name;
      const childAbs = join(abs, name);
      const info = await lstat(childAbs).catch(() => null);
      if (!info || info.isSymbolicLink()) continue;
      if (entries.length >= SKILL_ENTRIES_MAX) return false;
      if (info.isDirectory()) {
        entries.push({ path: childRel, type: 'dir', bytes: 0, executable: false });
        if (!await walk(childRel, childAbs)) return false;
      } else if (info.isFile()) {
        total += info.size;
        if (total > limitBytes) return false;
        entries.push({ path: childRel, type: 'file', bytes: info.size, executable: false, blob: childRel });
        shas.set(childRel, await fileSha(childAbs));
      }
    }
    return true;
  };
  try { return await walk('', root) ? skillContentHash(entries, name => shas.get(name) ?? '') : null; } catch { return null; }
}

/* Sender */

export interface CollectedSkills {
  skills: TransferSkill[];
  /** File to include. writeFolderBlobs fills the blob's sha256 placeholder. */
  files: Array<{ abs: string; blob: TransferBlob }>;
  totalBytes: number;
}

/** Read the name line from SKILL.md front matter or use the folder name if missing or unreadable. */
async function skillName(skillMd: string, fallback: string): Promise<string> {
  try {
    const handle = await open(skillMd, 'r');
    try {
      const buffer = Buffer.alloc(SKILL_NAME_HEAD);
      const { bytesRead } = await handle.read(buffer, 0, SKILL_NAME_HEAD, 0);
      const head = buffer.subarray(0, bytesRead).toString('utf8').replace(/^﻿/, '');
      if (!head.startsWith('---')) return fallback;
      const end = head.indexOf('\n---', 3);
      const block = end >= 0 ? head.slice(3, end) : head.slice(3);
      const match = /^name:\s*(.*?)\s*$/m.exec(block);
      const raw = match?.[1].trim().replace(/\s+#.*$/, '').replace(/^(['"])(.*)\1$/, '$2').trim();
      return raw ? raw.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') : fallback;
    } finally { await handle.close(); }
  } catch { return fallback; }
}

/**
 * Recursively read selected skill folders one at a time. Require real directories containing SKILL.md directly under a parent named skills
 * to prevent arbitrary remote folder reads. Exclude links as outside-link and devices or sockets as special. Throw above limitBytes.
 */
export async function collectSkills(deps: Pick<TransferSkillDeps, 'projects'>, selection: Extract<TransferSelection, { kind: 'skills' }>, limitBytes: number): Promise<CollectedSkills> {
  const folders = [...new Set(selection.folders)];
  if (!folders.length || folders.length > SKILLS_MAX) throw new Error('transfer-invalid-skill');
  const skills: TransferSkill[] = [];
  const files: CollectedSkills['files'] = [];
  const names = new Set<string>();
  let offset = 0;
  let total = 0;
  for (const [index, given] of folders.entries()) {
    if (typeof given !== 'string' || given.includes('\0') || !isAbsolute(given)) throw new Error('transfer-invalid-skill');
    const path = resolve(given);
    const folderName = basename(path);
    if (!SKILL_FOLDER_NAME.test(folderName) || basename(dirname(path)).toLowerCase() !== 'skills' || names.has(folderName.toLowerCase())) throw new Error('transfer-invalid-skill');
    names.add(folderName.toLowerCase());
    const root = await lstat(path).catch(() => null);
    if (!root?.isDirectory() || root.isSymbolicLink()) throw new Error('transfer-invalid-skill');
    const entries: TransferSkillEntry[] = [];
    const excluded: TransferSkill['excluded'] = [];
    let count = 0;
    const walk = async (rel: string, abs: string): Promise<void> => {
      for (const name of (await readdir(abs)).sort()) {
        const childRel = rel ? `${rel}/${name}` : name;
        const childAbs = join(abs, name);
        const info = await lstat(childAbs).catch(() => null);
        if (!info) continue;
        if (entries.length + excluded.length >= SKILL_ENTRIES_MAX) throw new Error('transfer-too-large');
        if (info.isSymbolicLink()) excluded.push({ path: childRel, reason: 'outside-link' });
        else if (info.isDirectory()) {
          entries.push({ path: childRel, type: 'dir', bytes: 0, executable: false });
          await walk(childRel, childAbs);
        } else if (info.isFile() && secretFile(childRel)) excluded.push({ path: childRel, reason: 'secret' });
        else if (info.isFile()) {
          total += info.size;
          if (total > limitBytes) throw new Error('transfer-too-large');
          const blob: TransferBlob = { name: `s${index}f${count++}`, offset, bytes: info.size, sha256: PLACEHOLDER_SHA };
          offset += info.size;
          files.push({ abs: childAbs, blob });
          entries.push({ path: childRel, type: 'file', bytes: info.size, executable: process.platform !== 'win32' && (info.mode & 0o111) !== 0, blob: blob.name });
        } else excluded.push({ path: childRel, reason: 'special' });
      }
    };
    await walk('', path);
    if (!entries.some(entry => entry.path === 'SKILL.md' && entry.type === 'file')) throw new Error('transfer-invalid-skill');
    const owner = deps.projects().filter(project => withinPath(project.path, path, false)).sort((a, b) => b.path.length - a.path.length)[0];
    skills.push({ name: await skillName(join(path, 'SKILL.md'), folderName), folderName, ...(owner ? { projectName: owner.name } : {}), contentHash: PLACEHOLDER_SHA, entries, excluded });
  }
  return { skills, files, totalBytes: total };
}

/** Maximum candidate skill folders to read. */
const SKILL_CANDIDATES_MAX = 1000;

/**
 * List exportable local folders without changes. Match collectSkills by requiring valid directory names, real directories and regular SKILL.md files.
 * Search global skills in Claude configuration, $HOME/.agents, Codex home and additional Claude account homes, plus .claude/skills and .agents/skills in registered projects.
 * Skip global copies in account homes when an earlier global location has the same folder name. Enforce size and entry limits at export.
 * Filter query by name and path before applying the count limit. Mark the first item truncated if the limit omitted matches.
 */
export async function listSkillCandidates(deps: Pick<TransferSkillDeps, 'projects' | 'homes'> & { skills?: Partial<Pick<SkillRequests, 'claudeAccounts'>> }, query?: string): Promise<TransferSkillCandidate[]> {
  const out: TransferSkillCandidate[] = [];
  const seen = new Set<string>();
  const globalNames = new Set<string>();
  let truncated = false;
  const scan = async (root: string, scope: TransferSkillCandidate['scope'], projectId?: string, accountCopy = false): Promise<void> => {
    for (const folderName of (await readdir(root).catch(() => [] as string[])).sort()) {
      if (truncated) return;
      if (!SKILL_FOLDER_NAME.test(folderName) || (accountCopy && globalNames.has(folderName.toLowerCase()))) continue;
      const path = resolve(root, folderName);
      if (seen.has(path)) continue;
      if (!(await lstat(path).catch(() => null))?.isDirectory()) continue;
      const skillMd = join(path, 'SKILL.md');
      if (!(await lstat(skillMd).catch(() => null))?.isFile()) continue;
      seen.add(path);
      if (scope === 'global') globalNames.add(folderName.toLowerCase());
      const title = await skillName(skillMd, folderName);
      if (!matchesQuery(query, title, path)) continue;
      if (out.length >= SKILL_CANDIDATES_MAX) { truncated = true; return; }
      out.push({ id: createHash('sha256').update(path).digest('hex').slice(0, 32), title, path, scope, ...(projectId ? { projectId } : {}) });
    }
  };
  const userHome = deps.homes?.codex ?? homedir();
  await scan(join(deps.homes?.claude ?? claudeConfigDir(), 'skills'), 'global');
  await scan(join(userHome, '.agents', 'skills'), 'global');
  await scan(join(deps.homes ? join(userHome, '.codex') : process.env.CODEX_HOME || join(userHome, '.codex'), 'skills'), 'global');
  for (const account of deps.skills?.claudeAccounts?.() ?? []) await scan(join(account.home, 'skills'), 'global', undefined, true);
  for (const project of deps.projects()) {
    for (const engine of ['claude', 'codex'] as const) await scan(projectSkillsDir(engine, project.path), 'project', project.id);
  }
  if (truncated && out[0]) out[0] = { ...out[0], truncated: true };
  return out;
}

/* Receiver package validation */

/** Reject the whole package on invalid paths, case-insensitive duplicates, mismatched blobs, invalid SKILL.md or content hash errors. */
export function validateSkills(skills: readonly TransferSkill[], blobs: readonly TransferBlob[]): void {
  const fail = () => new Error('transfer-invalid-skill');
  const byName = new Map(blobs.map(blob => [blob.name, blob]));
  const used = new Set<string>();
  const folders = new Set<string>();
  for (const [index, skill] of skills.entries()) {
    const key = skill.folderName.toLowerCase();
    if (folders.has(key)) throw fail();
    folders.add(key);
    const types = new Map<string, TransferSkillEntry['type']>();
    const folded = new Set<string>();
    for (const entry of skill.entries) {
      const fold = entry.path.normalize('NFC').toLowerCase();
      if (!entryPathValid(entry.path) || types.has(entry.path) || folded.has(fold)) throw fail();
      folded.add(fold);
      types.set(entry.path, entry.type);
      if (entry.type === 'file') {
        const blob = entry.blob ? byName.get(entry.blob) : undefined;
        if (!blob || blob.bytes !== entry.bytes || used.has(blob.name) || !blob.name.startsWith(`s${index}f`)) throw fail();
        used.add(blob.name);
      } else if (entry.blob || entry.bytes) throw fail();
    }
    for (const entry of skill.entries) {
      const parts = entry.path.split('/');
      for (let k = 1; k < parts.length; k++) { const kind = types.get(parts.slice(0, k).join('/')); if (kind && kind !== 'dir') throw fail(); }
    }
    if (skill.excluded.some(item => !entryPathValid(item.path))) throw fail();
    if (types.get('SKILL.md') !== 'file') throw fail();
    if (skillContentHash(skill.entries, name => byName.get(name)?.sha256 ?? '') !== skill.contentHash) throw fail();
  }
  if (used.size !== blobs.length) throw fail();
}

/* Receiver assessment */

export interface SkillPlanItem {
  index: number; skill: TransferSkill; preview: TransferPreviewItem;
  /** Destination folder name, using the copy name for duplicates. */
  folderName: string;
  /** Register under a matching project name or globally if none exists. */
  project?: { id: string; path: string };
  engines: TransferSkillEngine[];
}

const occupied = (path: string): boolean => { try { lstatSync(path); return true; } catch { return false; } };

/** Match planGlobalCopies in lair-custom-skills.ts. Global Claude uses default, additional and linked account homes. Codex uses $HOME/.agents/skills. */
function locations(deps: Pick<TransferSkillDeps, 'homes'> & Partial<Pick<TransferSkillDeps, 'skills'>>, engines: readonly TransferSkillEngine[], folderName: string, projectPath?: string): string[] {
  return engines.flatMap(engine => projectPath ? [destForEnginePath(engine, projectPath, folderName)]
    : engine === 'claude' ? [join(deps.homes?.claude ?? claudeConfigDir(), 'skills', folderName), ...(deps.skills?.claudeAccounts?.() ?? []).map(account => join(account.home, 'skills', folderName))]
      : [join(deps.homes?.codex ?? homedir(), '.agents', 'skills', folderName)]);
}

/** Check registered folder names as in nameTaken and nameTakenOtherScope. Project installs check that project and global scope. Global installs check all projects too. */
function registeredName(deps: Pick<TransferSkillDeps, 'projects'> & Partial<Pick<TransferSkillDeps, 'skills'>>, folderName: string, projectId?: string): boolean {
  const registry = deps.skills;
  if (!registry?.lairCustomSkillsList) return false;
  const named = (id: string | undefined, includeGlobal: boolean): boolean => {
    try { return registry.lairCustomSkillsList!(id, undefined, includeGlobal).skills.some(item => item.folderName === folderName); } catch { return false; }
  };
  return projectId ? named(projectId, true) : named(undefined, true) || deps.projects().some(project => named(project.id, false));
}

/** Use '<name>-from-<safe sender>' with up to 32 ASCII letters, digits, dots, underscores or hyphens for the sender. Append numbers for collisions and limit the result to 128 characters. */
export function copySkillFolderName(folderName: string, computer: string, taken: (name: string) => boolean): string {
  const safe = computer.normalize('NFKD').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-._]+|[-._]+$/g, '').slice(0, 32).replace(/[-._]+$/, '') || 'computer';
  const suffix = `-from-${safe}`;
  const base = folderName.slice(0, 128 - suffix.length - 4).replace(/[. ]+$/, '');
  let name = `${base}${suffix}`;
  for (let n = 2; taken(name) && n < 100; n++) name = `${base}${suffix}-${n}`;
  return name;
}

/**
 * Assess without writing. Match folder names in receiver engine locations (global Claude configuration and $HOME/.agents, project .claude and .agents).
 * Use new (create or skip) if absent, identical (skip) for matching hashes throughout, otherwise same-name (copy by default or skip).
 */
export async function planSkills(deps: Pick<TransferSkillDeps, 'projects' | 'engines' | 'homes'> & Partial<Pick<TransferSkillDeps, 'skills'>>, manifest: TransferManifest, limitBytes: number, platform: NodeJS.Platform = process.platform): Promise<SkillPlanItem[]> {
  const engines = [...deps.engines()];
  const out: SkillPlanItem[] = [];
  // Reserve all original folder names and previously assigned copy names in this package to avoid collisions across rows.
  const reserved = new Set((manifest.skills ?? []).map(skill => skill.folderName.toLowerCase()));
  for (const [index, skill] of (manifest.skills ?? []).entries()) {
    const project = skill.projectName ? deps.projects().find(item => item.name === skill.projectName) : undefined;
    const bytes = skill.entries.reduce((sum, entry) => sum + entry.bytes, 0);
    const title = skill.name === skill.folderName ? skill.folderName : `${skill.name} (${skill.folderName})`;
    const base: TransferPreviewItem = { key: `skill:${index}`, itemKind: 'skill', title, bytes, updatedAt: manifest.source.sentAt,
      state: 'new', defaultChoice: 'create', choices: ['create', 'skip'], copyTitle: skill.folderName };
    const place = (preview: TransferPreviewItem, folderName = skill.folderName): SkillPlanItem => ({ index, skill, preview, folderName, ...(project ? { project: { id: project.id, path: project.path } } : {}), engines });
    const block = (blocked: NonNullable<TransferPreviewItem['blocked']>): SkillPlanItem => place({ ...base, state: 'blocked', defaultChoice: 'skip', choices: ['skip'], blocked });
    if (!engines.length) { out.push(block('no-engine')); continue; }
    if (platform === 'win32' && (!plainFileName(skill.folderName) || skill.entries.some(entry => entry.path.split('/').some(part => !plainFileName(part))))) { out.push(block('bad-name')); continue; }
    const found = locations(deps, engines, skill.folderName, project?.path);
    const existing = found.filter(occupied);
    const recorded = registeredName(deps, skill.folderName, project?.id);
    if (!existing.length && !recorded) { out.push(place(base)); continue; }
    const hashes = await Promise.all(existing.map(async path => (await lstat(path).catch(() => null))?.isDirectory() ? folderHash(path, limitBytes) : null));
    const stamp = existing.length ? Math.floor((await lstat(existing[0]).catch(() => null))?.mtimeMs ?? 0) : 0;
    const present = { id: skill.folderName, title: skill.folderName, updatedAt: stamp };
    if (existing.length && hashes.every(hash => hash === skill.contentHash)) { out.push(place({ ...base, state: 'identical', defaultChoice: 'skip', choices: ['skip'], existing: present })); continue; }
    const copy = copySkillFolderName(skill.folderName, manifest.source.computerName,
      name => reserved.has(name.toLowerCase()) || locations(deps, engines, name, project?.path).some(occupied) || registeredName(deps, name, project?.id));
    reserved.add(copy.toLowerCase());
    out.push(place({ ...base, state: 'same-name', defaultChoice: 'copy', choices: ['copy', 'skip'], existing: present, copyTitle: copy }, copy));
  }
  return out;
}

/* Import */

export interface SkillApplyInput {
  manifest: TransferManifest; plan: SkillPlanItem[]; selected: Map<string, TransferChoice>;
  /** Received package file and first content offset (12 + header length). */
  packageFile: string; blobStart: number;
  /** Create a fresh staging directory per item under <app data>/transfer/in/stage and remove it on completion. */
  stageRoot(): string;
  deps: Pick<TransferSkillDeps, 'skills'>;
  limitBytes: number;
}
export interface SkillApplyResult { counts: TransferApplyResult['counts']; items: TransferApplyResult['items'] }

/** Apply assessed entries independently. Extract to staging, verify hashes and register. Always remove staging directories even on failure. */
export async function applySkills(input: SkillApplyInput): Promise<SkillApplyResult> {
  const blobs = new Map(input.manifest.blobs.map(blob => [blob.name, blob]));
  const result: SkillApplyResult = { counts: { create: 0, copy: 0, skip: 0, overwrite: 0, append: 0 }, items: [] };
  for (const item of input.plan) {
    const { preview, skill } = item;
    const choice = input.selected.get(preview.key) ?? preview.defaultChoice;
    if (choice === 'skip') { result.counts.skip++; result.items.push({ key: preview.key, choice, localId: null }); continue; }
    let parent: string | undefined;
    try {
      if (choice !== 'create' && choice !== 'copy') throw new Error('write-failed');
      parent = join(input.stageRoot(), randomUUID());
      const folder = join(parent, item.folderName);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      for (const entry of [...skill.entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
        const parts = entry.path.split('/');
        const dest = join(folder, ...parts);
        if (!withinPath(folder, dest, false)) throw new Error('transfer-invalid-skill');
        if (entry.type === 'dir') { await mkdir(dest, { recursive: true, mode: 0o755 }); continue; }
        const blob = blobs.get(entry.blob ?? '');
        if (!blob) throw new Error('missing-file');
        await mkdir(dirname(dest), { recursive: true, mode: 0o755 });
        await extractBlob(input.packageFile, input.blobStart + blob.offset, blob.bytes, blob.sha256, dest);
        if (process.platform !== 'win32') await chmod(dest, entry.executable ? 0o755 : 0o644);
      }
      if (await folderHash(folder, input.limitBytes) !== skill.contentHash) throw new Error('hash-mismatch');
      await input.deps.skills.lairCustomSkillRegister(item.project?.id, folder, item.engines, false, item.project ? 'project' : 'global');
      result.counts[choice]++;
      result.items.push({ key: preview.key, choice, localId: item.folderName });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      result.items.push({ key: preview.key, choice, localId: null, errorCode: code === 'hash-mismatch' || code === 'missing-file' ? code : 'write-failed' });
    } finally {
      if (parent) await rm(parent, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  return result;
}
