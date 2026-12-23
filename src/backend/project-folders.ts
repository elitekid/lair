// Validate extra project folders using paths alone, without a service object.
// Use validateProjectFolders before saving the list and checkRunFolders at request startup.
import { realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { WireError, wire, wireOf } from '../shared/i18n/wire';
import { PROJECT_FOLDER_LIMIT } from '../shared/project';
import { withinPath } from './path-compare';
import { sensitiveFolderCheck } from './sensitive-paths';
import { validateOutsideProject } from './workspace';

/** External project validation needs only this value to check for overlap with app data. */
export interface ProjectFolderContext { dataDirectory: string }

const platform = process.platform;
/** Compare lowercase paths on case-insensitive platforms as in workspace.ts. */
const folded = (path: string) => platform === 'darwin' || platform === 'win32' ? path.toLowerCase() : path;
const inside = (root: string, path: string) => withinPath(folded(root), folded(path), true, platform);

/** Treat external project validation's not-found errors and files in place of folders as missing folders. */
function isMissing(error: unknown): boolean {
  return error instanceof Error && (error as { problem?: unknown }).problem === 'missing';
}

/** Map registration-specific rejection keys to additional folder keys, preserving arguments. */
const FOLDER_WORDING: Record<string, string> = {
  'wireWork.folder.project.tooWide': 'wireWork.projectFolders.tooWide',
  'wireWork.folder.project.systemFolder': 'wireWork.projectFolders.systemFolder',
  'wireWork.folder.project.dataFolder': 'wireWork.projectFolders.dataFolder',
  'wireWork.folder.project.denied': 'wireWork.projectFolders.denied',
  'wireWork.folder.project.other': 'wireWork.projectFolders.other',
  'wireWork.folder.project.pseudo': 'wireWork.projectFolders.pseudo',
};

/** Rethrow registration-specific external project errors with additional folder messages and the same code. Preserve missing and other errors unchanged. */
function asFolderError(error: unknown): unknown {
  const text = wireOf(error);
  const key = text && FOLDER_WORDING[text.key];
  const code = (error as { code?: unknown }).code;
  return key ? new WireError({ key, ...(text.args ? { args: text.args } : {}) }, undefined, typeof code === 'string' ? code : undefined) : error;
}

/** Broad scope consent for newly added folders. checkRunFolders uses inherited consent for stored folders. */
export interface FolderConsent { broad?: boolean }

/** Canonicalize and filter one extra folder via checkBroad. Rethrow missing folder errors unchanged for isMissing. */
function canonicalFolder(path: string, context: ProjectFolderContext, secret: (real: string) => boolean, consent: FolderConsent | 'inherited'): string {
  const options = consent === 'inherited' ? { consent: 'inherited' as const } : (consent.broad ? { consent: 'human' as const } : {});
  try { return validateOutsideProject(path, context.dataDirectory, { ...options, secret }); } catch (error) { throw asFolderError(error); }
}

/** Deduplicate canonical paths, check count and check overlap with the base folder and each other. */
function settle(base: string, canonicals: string[]): string[] {
  const seen = new Set<string>();
  const unique = canonicals.filter(path => !seen.has(folded(path)) && Boolean(seen.add(folded(path))));
  if (unique.length > PROJECT_FOLDER_LIMIT) throw new WireError(wire('wireWork.projectFolders.tooMany', { limit: PROJECT_FOLDER_LIMIT }));
  let baseReal = base;
  try { baseReal = realpathSync(base); } catch { /* Compare the supplied path if the base folder is missing. The caller handles base folder problems separately. */ }
  for (const path of unique) {
    if (inside(baseReal, path) || inside(path, baseReal)) throw new WireError(wire('wireWork.projectFolders.sameAsBase', { path }));
  }
  for (const [index, path] of unique.entries()) {
    const other = unique.slice(index + 1).find(next => inside(path, next) || inside(next, path));
    if (other) throw new WireError(wire('wireWork.projectFolders.overlap', { path, other }));
  }
  return unique;
}

/**
 * Before saving, canonicalize via external project validation (checkBroad rejects pseudo-filesystems and app data overlap and requires broad consent for broad scopes).
 * Deduplicate, reject overlaps with the base or each other and reject more than eight folders.
 * Return canonical paths. Reject newly added missing folders.
 * Exact matches in stored skip disk validation so missing folders can be removed individually. Still check count and overlap.
 */
export function validateProjectFolders(base: string, folders: string[], context: ProjectFolderContext, stored: string[] = [], consent: FolderConsent = {}): string[] {
  if (folders.length > PROJECT_FOLDER_LIMIT) throw new WireError(wire('wireWork.projectFolders.tooMany', { limit: PROJECT_FOLDER_LIMIT }));
  const secret = folders.length ? sensitiveFolderCheck() : () => false;
  const canonicals = folders.map(path => {
    if (stored.includes(path)) return path;
    try { return canonicalFolder(path, context, secret, consent); } catch (error) {
      if (isMissing(error)) throw new WireError(wire('wireWork.projectFolders.notFound', { path }));
      throw error;
    }
  });
  return settle(base, canonicals);
}

/**
 * At request startup collect only absent folders and nondirectories in missing using supplied paths. Reject all other errors as above.
 * folders contains canonical paths for the remaining folders.
 */
export function checkRunFolders(base: string, folders: string[], context: ProjectFolderContext): { folders: string[]; missing: string[] } {
  const secret = folders.length ? sensitiveFolderCheck() : () => false;
  const canonicals: string[] = [];
  const missing: string[] = [];
  for (const path of folders) {
    try {
      // Assume consent at save time for stored folders. Keep pseudo-filesystem and data directory checks.
      const canonical = canonicalFolder(path, context, secret, 'inherited');
      // Reject a changed canonical path if a link replaced the folder after saving to avoid pinning a different writable root.
      // Stored paths were canonicalized on save. Compare literally without case folding.
      if (canonical !== path) throw new WireError(wire('wireWork.projectFolders.moved', { path, canonical }));
      canonicals.push(canonical);
    } catch (error) {
      if (!isMissing(error)) throw error;
      missing.push(path);
    }
  }
  return { folders: settle(base, canonicals), missing };
}

/**
 * Engines receiving extra project folders at launch include Claude --add-dir, Codex writableRoots, agy --add-dir, qwen --include-directories,
 * grok --add-dir and opencode external_directory. Kiro lacks an engine option, so use only a request context line and app approval.
 */
export const FOLDER_ENGINES: readonly string[] = ['claude', 'codex', 'agy', 'qwen', 'opencode', 'grok', 'kiro'];

/**
 * Extra folders pinned at request startup. Omit the field (undefined) if unsupported by the engine or none are linked.
 * Block sending for missing folders unless omitMissing is set. Always reject validation failures such as sensitive paths.
 * base is the original project path. Worktree chats also use original extra folder paths.
 */
export function pinRunFolders(engine: string, project: { path: string; folders?: Array<{ path: string }> } | undefined,
  omitMissing: boolean, context: ProjectFolderContext): string[] | undefined {
  if (!FOLDER_ENGINES.includes(engine) || !project?.folders?.length) return undefined;
  const checked = checkRunFolders(project.path, project.folders.map(folder => folder.path), context);
  if (checked.missing.length && !omitMissing) throw projectFoldersMissingError(checked.missing.map(path => basename(path) || path));
  return checked.folders.length ? checked.folders : undefined;
}

/** Missing extra folders block sending. The UI uses the error code to offer sending without them. names lists the folder names. */
export function projectFoldersMissingError(names: string[]): WireError {
  return new WireError(wire('wireWork.projectFolders.missingOnSend', { names: names.join(', ') }), undefined, 'project-folders-missing');
}
