// Validate project folder names and destination paths using values only.
// Read disk synchronously via lstat and realpath only during preview and commit.
import { lstatSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Project } from '../../shared/contracts';
import { WireError, wire } from '../../shared/i18n/wire';
import { broadKind, canonicalPath, inside } from '../broad-scope';
import { samePath } from '../path-compare';
import { realFolderName } from '../workspace';

/** UTF-8 folder name limit matching most filesystems. */
const NAME_MAX_BYTES = 255;

/**
 * Normalize to NFC and trim. Reject empty names, '.', '..', path separators, control characters as in store.ts project names,
 * Windows forbidden characters, trailing dots or spaces, reserved names per workspace.ts realFolderName and names exceeding 255 bytes. currentBase is the on-disk basename.
 * Reject identical and case-only names because they refer to one folder on case-insensitive filesystems.
 */
export function validateRenameName(input: string, currentBase: string): string {
  const name = input.normalize('NFC').trim();
  if (name === '') throw new WireError(wire('wireWork.rename.nameEmpty'));
  if (name === '.' || name === '..') throw new WireError(wire('wireWork.rename.nameDot'));
  if (/[/\\]/.test(name)) throw new WireError(wire('wireWork.rename.nameSeparator'));
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name)) throw new WireError(wire('wireWork.rename.nameControl'));
  if (/[<>:"|?*]/.test(name)) throw new WireError(wire('wireWork.rename.nameForbidden'));
  if (/[. ]$/.test(name)) throw new WireError(wire('wireWork.rename.nameTrailing'));
  if (Buffer.byteLength(name, 'utf8') > NAME_MAX_BYTES) throw new WireError(wire('wireWork.rename.nameTooLong'));
  // After character checks, realFolderName changes only reserved names such as CON, NUL or COM1, even with extensions.
  if (realFolderName(name) !== name) throw new WireError(wire('wireWork.rename.nameReserved', { name }));
  const current = currentBase.normalize('NFC');
  if (name === current) throw new WireError(wire('wireWork.rename.same'));
  if (name.toLowerCase() === current.toLowerCase()) throw new WireError(wire('wireWork.rename.caseOnly'));
  return name;
}

/** Inputs for destination checks. */
export interface RenameTargetContext {
  workspaceRoot: string | null | undefined;
  dataDirectory: string;
  /** All registered projects. */
  projects: Iterable<Project>;
}

/**
 * Compute the rename destination and run all possible checks before disk rename without making changes.
 * Require a real non-symlink directory that neither equals nor contains the app workspace or data folder and contains no other registered project paths or additional folders.
 * Require the destination to be absent via lstat, separate from other registered project paths and outside the broad root classification.
 */
export function planRenameTarget(ctx: RenameTargetContext, project: Pick<Project, 'id' | 'path'>, rawName: string): { to: string; fromName: string; toName: string } {
  const from = project.path;
  const fromName = basename(from);
  const toName = validateRenameName(rawName, fromName);
  let real: string | undefined;
  try {
    const info = lstatSync(from, { throwIfNoEntry: false });
    if (info?.isDirectory()) real = canonicalPath(from);
  } catch { real = undefined; }
  if (real === undefined || !samePath(real, from)) throw new WireError(wire('wireWork.rename.notDirectory'));
  for (const root of [ctx.workspaceRoot, ctx.dataDirectory]) {
    if (root && inside(from, root)) throw new WireError(wire('wireWork.rename.appFolder'));
  }
  if (inside(ctx.dataDirectory, from)) throw new WireError(wire('wireWork.rename.appFolder'));
  const to = join(dirname(from), toName);
  for (const other of ctx.projects) {
    if (other.id === project.id) continue;
    const paths = [other.path, ...(other.folders ?? []).map(folder => folder.path)];
    if (paths.some(path => inside(from, path))) throw new WireError(wire('wireWork.rename.containsProject'));
    if (paths.some(path => inside(to, path))) throw new WireError(wire('wireWork.rename.otherProject'));
  }
  if (lstatSync(to, { throwIfNoEntry: false }) !== undefined) throw new WireError(wire('wireWork.rename.exists', { path: to }));
  if (broadKind(to, ctx.dataDirectory) !== null) throw new WireError(wire('wireWork.rename.broad'));
  return { to, fromName, toName };
}
