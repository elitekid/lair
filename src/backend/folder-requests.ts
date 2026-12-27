import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { FolderListing } from '../shared/contracts';
import { wire, WireError } from '../shared/i18n/wire';
import { refuseSearchName, SEARCH_NAME_MAX } from './inputs/app-request';
import { SENSITIVE_MESSAGE, sensitivePath } from './sensitive-paths';
import { within } from './workspace';
import { listFolder } from './workspace-files';

/** Service inputs for directory browsing and path lookup. Capture closing when the request arrives. */
export interface FolderRequestDeps {
  closing: boolean;
  dataDir: string;
  base: string | null | undefined;
  outsideProject: (path: string) => { path: string; id?: string } | undefined;
}

/** Other directory listings. Include outside only beyond both the current workspace and trusted registered projects, as in the file library. */
export async function listFolderRequest(request: { root?: unknown; path?: unknown; query?: unknown }, deps: FolderRequestDeps): Promise<FolderListing> {
  if (deps.closing) throw new WireError(wire('wireRequests.service.appClosing'), '앱 종료를 준비하고 있어.');
  const { root, path, query } = request;
  if (typeof root !== 'string' || !isAbsolute(root) || root.length > 32768) throw new WireError(wire('wireRequests.service.rootInvalid'), '고른 폴더를 확인해 줘.');
  if (path !== undefined && (typeof path !== 'string' || !isAbsolute(path) || path.length > 32768)) throw new WireError(wire('wireRequests.service.pathInvalid'), '볼 폴더를 확인해 줘.');
  if (query !== undefined && (typeof query !== 'string' || query.length > SEARCH_NAME_MAX)) refuseSearchName();
  const listing = await listFolder(root, path, query, { sensitive: real => sensitivePath(real, { dataDir: deps.dataDir }) });
  const base = deps.base;
  const inside = base !== null && base !== undefined && (within(base, listing.path) || deps.outsideProject(listing.path) !== undefined);
  return inside ? listing : { ...listing, outside: true };
}

/** Other directory views and external application path checks are reads independent of session scope. */
export function folderRead(kind: 'list-folder' | 'locate-path', value: unknown, deps: FolderRequestDeps): Promise<unknown> {
  const request = value as { root?: unknown; path?: unknown; query?: unknown };
  return kind === 'list-folder' ? listFolderRequest(request, deps) : locatePath(request.path, deps);
}

/** Real path for opening in an external app. Require an absolute path to a nonsensitive regular file without links. */
export async function locatePath(value: unknown, deps: FolderRequestDeps): Promise<{ abs: string; outside?: true }> {
  if (deps.closing) throw new WireError(wire('wireRequests.service.appClosing'), '앱 종료를 준비하고 있어.');
  if (typeof value !== 'string' || !isAbsolute(value) || value.length > 32768) throw new WireError(wire('wireRequests.service.openFilePathInvalid'), '열 파일의 경로를 확인해 줘.');
  const real = await realpath(value);
  if (sensitivePath(real, { dataDir: deps.dataDir }) || sensitivePath(value, { dataDir: deps.dataDir })) throw new WireError(wire('wireWork.fileNote.sensitiveOpen'), SENSITIVE_MESSAGE);
  const [given, actual] = await Promise.all([lstat(value), lstat(real)]);
  if (given.isSymbolicLink() || actual.isSymbolicLink()) throw new WireError(wire('wireWork.file.link'));
  if (!actual.isFile()) throw new WireError(wire('wireWork.file.notFile'));
  const base = deps.base;
  const inside = base !== null && base !== undefined && (within(base, real) || deps.outsideProject(real) !== undefined);
  return inside ? { abs: real } : { abs: real, outside: true };
}
