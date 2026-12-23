// Provide empty neutral working directories for folderless chats. Register a single no-folder-chats root under app data as broad scope.
// Give each chat a separate direct child directory. Everything under the root automatically inherits broad scope.
// Recognize only the exact legacy shared path (no-folder-cwd). Never create chat directories under it to avoid inheriting legacy rules.
// Accept only the data path and required functions. Import broad-scope in this direction only.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { WireError, wire } from '../shared/i18n/wire';
import { NO_FOLDER_CHATS_DIR, NO_FOLDER_LEGACY_DIR } from '../shared/no-folder-names';
import { canonicalPath, folded, inside, registerNeutralFolder, resolved } from './broad-scope';

/** Chat ID format safe for direct directory names. Hash other IDs. */
const FOLDER_NAME = /^[A-Za-z0-9_-]{1,128}$/;

/** Canonical root per data directory. Synchronous chat creation and moves reuse it without disk access. */
const prepared = new Map<string, string>();

/** Prepared chat paths keyed by canonical root and directory name. Avoid repeat disk access for the same chat. */
const chats = new Map<string, string>();

function remember(dataDirectory: string, made: string): string {
  const canonical = resolved(made);
  prepared.set(dataDirectory, canonical);
  registerNeutralFolder(canonical);
  // Always treat the legacy shared folder as broad scope without creating it.
  registerNeutralFolder(resolved(join(dataDirectory, NO_FOLDER_LEGACY_DIR)));
  return canonical;
}

/** Use valid chat IDs directly. For invalid or reserved names (root or legacy shared folder), use the first 32 SHA-256 hex digits. */
export function noFolderName(sessionId: string): string {
  const lower = sessionId.toLowerCase();
  if (FOLDER_NAME.test(sessionId) && lower !== NO_FOLDER_CHATS_DIR && lower !== NO_FOLDER_LEGACY_DIR) return sessionId;
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 32);
}

function chatKey(root: string, name: string): string {
  return `${root}\0${name}`;
}

/** Synchronously create the neutral root once and cache its canonical path. Call at startup to register broad scope. */
export function noFolderRoot(dataDirectory: string): string {
  const known = prepared.get(dataDirectory);
  if (known) return known;
  const path = join(dataDirectory, NO_FOLDER_CHATS_DIR);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return remember(dataDirectory, path);
}

/** Synchronously create the chat directory under the root once and reuse the cached path. */
function chatFolder(root: string, name: string): string {
  const key = chatKey(root, name);
  const known = chats.get(key);
  if (known) return known;
  const path = join(root, name);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chats.set(key, path);
  return path;
}

/** Synchronous canonical neutral path for this chat, combining the canonical root and chat directory name. */
export function noFolderPath(dataDirectory: string, sessionId: string): string {
  return chatFolder(noFolderRoot(dataDirectory), noFolderName(sessionId));
}

/** Create or restore this chat's neutral directory and return its canonical path. Recreate it on every request intake if deleted. */
export async function prepareNoFolder(dataDirectory: string, sessionId: string): Promise<string> {
  const name = noFolderName(sessionId);
  // Create the directory and its parents in one call. Resolve the canonical root afterward so symlinks identify the same directory.
  await mkdir(join(prepared.get(dataDirectory) ?? join(dataDirectory, NO_FOLDER_CHATS_DIR), name), { recursive: true, mode: 0o700 });
  const root = prepared.get(dataDirectory) ?? remember(dataDirectory, join(dataDirectory, NO_FOLDER_CHATS_DIR));
  const path = join(root, name);
  chats.set(chatKey(root, name), path);
  return path;
}

/** Restore missing chat directories under the new root only. Call before intake for paths requiring an existing folder, such as schedule preflight. */
export async function restoreNoFolder(dataDirectory: string, path: string): Promise<void> {
  const name = rootCandidate(path)?.name;
  if (name !== undefined && isNoFolderPath(dataDirectory, path)) await prepareNoFolder(dataDirectory, name);
}

/**
 * Parse a neutral path candidate. Return the path itself for the new root (chats) or exact legacy folder (legacy, excluding descendants).
 * For a valid chat name under the new root return its parent and name, otherwise undefined. No disk access. dir denotes the root or legacy folder.
 */
function rootCandidate(path: string): { kind: 'chats' | 'legacy'; dir: string; name?: string } | undefined {
  // Accept Windows separators too. Compare lowercase names for case-insensitive filesystems.
  const trimmed = path.replace(/[\\/]+$/, '');
  const parts = trimmed.split(/[\\/]+/);
  const last = parts.at(-1) ?? '';
  const lower = last.toLowerCase();
  if (lower === NO_FOLDER_CHATS_DIR) return { kind: 'chats', dir: trimmed };
  if (lower === NO_FOLDER_LEGACY_DIR) return { kind: 'legacy', dir: trimmed };
  if (parts.length < 2 || parts.at(-2)!.toLowerCase() !== NO_FOLDER_CHATS_DIR || !FOLDER_NAME.test(last)) return undefined;
  return { kind: 'chats', dir: trimmed.slice(0, trimmed.length - last.length).replace(/[\\/]+$/, ''), name: last };
}

/**
 * Match the data directory's no-folder-chats root, its immediate chat directories and exactly no-folder-cwd, excluding legacy descendants.
 * Called on every scope check. Reject unrelated leaf and parent names before disk access. Use broad-scope's inside to compare paths.
 */
export function isNoFolderPath(dataDirectory: string, path: string): boolean {
  const candidate = rootCandidate(path);
  if (!candidate) return false;
  const own = join(dataDirectory, candidate.kind === 'legacy' ? NO_FOLDER_LEGACY_DIR : NO_FOLDER_CHATS_DIR);
  const same = (left: string, right: string) => inside(left, right) && inside(right, left);
  return same(own, candidate.dir) || same(resolved(own), resolved(candidate.dir));
}

/** Canonical path for an isNoFolderPath match. Return the canonical root, that root plus the chat name, or the canonical legacy folder. Defer creation to prepareNoFolder at intake. */
export function noFolderCanonical(dataDirectory: string, path: string): string {
  const root = noFolderRoot(dataDirectory);
  const candidate = rootCandidate(path);
  if (candidate?.kind === 'legacy') return resolved(join(dataDirectory, NO_FOLDER_LEGACY_DIR));
  const name = candidate?.name;
  return name === undefined ? root : chats.get(chatKey(root, name)) ?? join(root, name);
}

/**
 * Once at startup, migrate folderless chats in memory after a data directory move or legacy shared folder use. Update matching move history paths too for undo.
 * A folderless chat's projectPath is always neutral. Treat it as the old neutral path to replace.
 */
export function rebaseNoFolder(session: { noFolder?: true; projectPath: string; relocations?: Array<{ from: string; to: string }>; delegations?: Array<{ directory: string }> }, current: string, legacy?: string): void {
  if (!session.noFolder) return;
  // A previous version may have saved only the new projectPath. Correct delegation folders still pointing to the legacy shared path too.
  if (session.projectPath === current) {
    if (legacy) for (const item of session.delegations ?? []) if (item.directory === legacy) item.directory = current;
    return;
  }
  const old = session.projectPath;
  session.projectPath = current;
  for (const record of session.relocations ?? []) {
    if (record.from === old) record.from = current;
    if (record.to === old) record.to = current;
  }
  // Update this chat's delegation records using the old neutral path to avoid stale result paths and out-of-scope follow-up rejections.
  for (const item of session.delegations ?? []) if (item.directory === old || item.directory === legacy) item.directory = current;
}

/**
 * Once at startup, prepare the neutral root, register broad scope and assign each folderless chat its own directory path.
 * Compute paths synchronously without a mkdir per chat. prepareNoFolder creates directories on demand at request intake.
 * Also migrate chats using the shared no-folder-cwd path to individual chat paths here.
 * Leave deleted chats' directories under the root because they may overlap undo targets or other paths.
 */
export function setupNoFolder(dataDirectory: string, sessions: Iterable<{ id: string } & Parameters<typeof rebaseNoFolder>[0]>): void {
  const root = noFolderRoot(dataDirectory);
  const legacy = resolved(join(dataDirectory, NO_FOLDER_LEGACY_DIR));
  for (const session of sessions) {
    if (!session.noFolder) continue;
    rebaseNoFolder(session, join(root, noFolderName(session.id)), legacy);
  }
}

/**
 * For forks, infer the data directory from the source neutral path (chat, new root or legacy folder). Create a chat folder under the new root and return its path without a data directory parameter.
 * For unrecognized paths use the source's parent as root.
 */
export async function noFolderBesides(sourcePath: string, sessionId: string): Promise<string> {
  const candidate = rootCandidate(sourcePath);
  const root = candidate ? join(dirname(candidate.dir), NO_FOLDER_CHATS_DIR) : dirname(sourcePath);
  const name = noFolderName(sessionId);
  const path = join(root, name);
  await mkdir(path, { recursive: true, mode: 0o700 });
  chats.set(chatKey(root, name), path);
  return path;
}

/** On deletion remove the computed chat directory only if directly under the root. Never delete the root or anything outside it. Ignore missing directories. */
export async function removeNoFolder(dataDirectory: string, sessionId: string): Promise<void> {
  const root = prepared.get(dataDirectory) ?? join(dataDirectory, NO_FOLDER_CHATS_DIR);
  const name = noFolderName(sessionId);
  const path = join(root, name);
  if (dirname(path) !== root || basename(path) !== name || !FOLDER_NAME.test(name)) return;
  // Evict all cache entries for this name across root spellings because forks and moves may have used alternate spellings.
  for (const key of [...chats.keys()]) if (key.endsWith(`\0${name}`)) chats.delete(key);
  await rm(path, { recursive: true, force: true });
}

/** Copy folderless chat requests without unused worktree and chat directory reservation fields. Return other requests unchanged. */
export function withoutFolderPlace<T extends { isolation?: unknown; place?: unknown }>(request: T, noFolder: boolean): T {
  if (!noFolder) return request;
  const copy = { ...request };
  delete copy.isolation;
  delete copy.place;
  return copy;
}

/**
 * Choose the new chat's working directory and ID. Use a supplied ID (preassigned by a scheduled run) or generate one.
 * For noFolder or neutral projectPath, assign a private neutral directory and noFolder true without calling checked. This also covers children, scheduled runs and cross-machine sends inheriting a neutral parent path.
 * Otherwise validate projectPath with checked. Reject missing projectPath unless noFolder is set.
 */
export function createFolderOf(dataDirectory: string, request: { noFolder?: true; projectPath?: string }, sessionId: string | undefined, checked: (path: string) => string): { path: string; noFolder: boolean; id: string } {
  if (request.noFolder === true || (request.projectPath !== undefined && isNoFolderPath(dataDirectory, request.projectPath))) {
    const id = sessionId ?? randomUUID();
    return { path: noFolderPath(dataDirectory, id), noFolder: true, id };
  }
  assertFolderChoice(request);
  return { path: checked(request.projectPath!), noFolder: false, id: sessionId ?? randomUUID() };
}

/** Reject missing projectPath unless noFolder is set. Shared by createFolderOf and AI creation checks before showing the card. */
export function assertFolderChoice(request: { noFolder?: unknown; projectPath?: unknown }): void {
  if (request.noFolder !== true && request.projectPath === undefined) throw new WireError(wire('wireWork.request.projectPathRequired'), '작업 폴더 경로(projectPath)가 없어. 폴더 없는 대화는 noFolder 를 함께 보내.');
}

/**
 * Is the approval cwd a real subdirectory of this folderless chat's validated projectPath? Codex sends a subdirectory as cwd for command approvals with workdir.
 * Compare resolved paths. Missing paths and links outside return false, deferring to normal scope checks. Also reject a chat directory replaced by a link.
 */
export function insideNoFolderChat(chatFolder: string, cwd: unknown): boolean {
  if (typeof cwd !== 'string') return false;
  if (cwd === chatFolder) return true;
  try {
    const real = canonicalPath(chatFolder);
    return folded(real) === folded(chatFolder) && inside(real, canonicalPath(cwd));
  } catch { return false; }
}
