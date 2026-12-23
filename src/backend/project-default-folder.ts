// Choose the default organizational folder for a new conversation opened from a project.
// Decide only the folder and project link. The caller updates storage and the Map.
import { randomUUID } from 'node:crypto';
import type { Project, SessionFolder } from '../shared/contracts';
import { canonicalPath } from './broad-scope';
import { samePath } from './path-compare';

export interface DefaultFolderPick {
  folder: SessionFolder;
  /** Whether the folder is new and must be added to the list. */
  created: boolean;
  /** Project copy with updated defaultFolderId, or null if already linked correctly. */
  linked: Project | null;
}

// Construct the two line separators by code value because literal regex characters may be parsed as line breaks.
const LINE_SEPARATORS = [String.fromCharCode(0x2028), String.fromCharCode(0x2029)];

/** Name for a new default folder. Undo uses this to compare against the original name. */
export function defaultFolderName(projectName: string): string {
  let text = projectName.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
  for (const separator of LINE_SEPARATORS) text = text.split(separator).join(' ');
  return text.trim().slice(0, 60).replace(/[\uD800-\uDBFF]$/, '').trim() || '프로젝트';
}

/** Compare path strings first, then real paths only on a miss. Resolution failure does not establish equality. */
function sameReal(candidate: string, ownerReal: () => string | null): boolean {
  const owner = ownerReal();
  if (owner === null) return false;
  try { return samePath(canonicalPath(candidate), owner); } catch { return false; }
}

/**
 * Use the existing folder referenced by defaultFolderId without changing the link if possible.
 * Otherwise link the first matching project path by ascending createdAt then id. Preserve name, path and auto.
 * Only if no candidate exists, create a folder with the project name and path without creating a disk directory.
 */
export function defaultFolderFor(owner: Project, folders: ReadonlyMap<string, SessionFolder> | Iterable<SessionFolder>, now: string, projects: ReadonlyMap<string, Project>): DefaultFolderPick {
  const isMap = folders instanceof Map;
  // Materialize non-Map inputs once because they may be single-use iterables. Keep Maps intact.
  const list: readonly SessionFolder[] | null = isMap ? null : [...folders as Iterable<SessionFolder>];
  const each = (): Iterable<SessionFolder> => isMap ? (folders as ReadonlyMap<string, SessionFolder>).values() : list as readonly SessionFolder[];
  if (owner.defaultFolderId !== undefined) {
    const existing = isMap ? (folders as ReadonlyMap<string, SessionFolder>).get(owner.defaultFolderId) : (list as readonly SessionFolder[]).find(item => item.id === owner.defaultFolderId);
    if (existing) return { folder: existing, created: false, linked: null };
  }
  // Exclude other projects' default folders. Scan only if the first step failed.
  const taken = new Set<string>();
  for (const project of projects.values()) if (project.id !== owner.id && project.defaultFolderId !== undefined) taken.add(project.defaultFolderId);
  const earlier = (a: SessionFolder, b: SessionFolder | null): boolean => b === null || a.createdAt < b.createdAt || (a.createdAt === b.createdAt && a.id < b.id);
  let exact: SessionFolder | null = null;
  for (const item of each()) {
    if (item.path === undefined || taken.has(item.id)) continue;
    if (samePath(item.path, owner.path) && earlier(item, exact)) exact = item;
  }
  let real: string | null | undefined;
  const ownerReal = (): string | null => {
    if (real === undefined) { try { real = canonicalPath(owner.path); } catch { real = null; } }
    return real;
  };
  let byReal: SessionFolder | null = null;
  // Compare real paths only if no candidate matched by string.
  if (exact === null) {
    for (const item of each()) {
      if (item.path === undefined || taken.has(item.id)) continue;
      if (earlier(item, byReal) && sameReal(item.path, ownerReal)) byReal = item;
    }
  }
  const found = exact ?? byReal;
  if (found) return { folder: found, created: false, linked: { ...owner, defaultFolderId: found.id } };
  const name = defaultFolderName(owner.name);
  const folder: SessionFolder = { id: randomUUID(), name, path: owner.path, auto: true, createdAt: now };
  return { folder, created: true, linked: { ...owner, defaultFolderId: folder.id } };
}
