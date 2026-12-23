// Validate 18 folder, project and working directory requests. Schemas check shape via fits and readers build results.
import * as v from 'valibot';
import type { AppRequest, FolderPlace } from '../../shared/contracts';
import { WireError, wire } from '../../shared/i18n/wire';
import { PROJECT_FOLDER_LIMIT } from '../../shared/project';
import { CONTROL_CHARS, absolutePathSchema, fits, idSchema, pathTextSchema, validId, type InputReaders } from './common';

type FoldersInputKind = 'create-session-folder' | 'set-session-folder-path' | 'set-folder-root' | 'rename-session-folder' | 'remove-session-folder'
  | 'move-session-folder' | 'reorder-session-folders' | 'add-project' | 'inspect-imported-folders' | 'list-chat-folder-projects' | 'map-imported-folders' | 'remove-project'
  | 'set-project-folders' | 'relocate-project' | 'rename-project' | 'inspect-folder-scope' | 'set-session-project' | 'relocate-session' | 'folder-status' | 'set-workspace';

function sessionFolderName(value: unknown): string {
  if (typeof value !== 'string' || CONTROL_CHARS.test(value)) {
    throw new WireError(wire('wireWork.request.folderNameControl'), '대화 폴더 이름에 줄바꿈이나 제어 문자는 사용할 수 없어.');
  }
  const name = value.normalize('NFC').trim();
  if (name.length < 1 || name.length > 60) throw new WireError(wire('wireWork.request.folderNameLength'), '대화 폴더 이름은 앞뒤 공백을 제외한 1~60자로 입력해 줘.');
  return name;
}

/** Physical folder location given as 'new' or {path, trust}. */
function folderPlace(value: unknown): FolderPlace {
  if (value === 'new') return 'new';
  const place = value as { path?: unknown; trust?: unknown; broad?: unknown } | null;
  if (place && typeof place === 'object' && fits(absolutePathSchema, place.path)
    && (place.trust === undefined || typeof place.trust === 'boolean')) {
    return { path: place.path as string, ...(place.trust === true ? { trust: true } : {}), ...(place.broad === true ? { broad: true } : {}) };
  }
  throw new WireError(wire('wireWork.request.folderPlace'), '폴더에 이을 실제 폴더를 확인해 줘.');
}

const folderIdSchema = v.object({ folderId: idSchema });
const nullableIdSchema = v.nullable(idSchema);
const pathSchema = v.object({ path: absolutePathSchema });
const addProjectSchema = v.object({ path: absolutePathSchema, trust: v.optional(v.boolean()) });
// The broad scope confirmation dialog reads one absolute path string.
const inspectFolderScopeSchema = v.object({ path: absolutePathSchema });
// Check length before entries using every to skip sparse holes. Accept arrays as object entries.
// Reject legacy create entries.
const mapImportedFoldersSchema = v.object({
  trust: v.boolean(),
  items: v.custom<Array<{ folderId: string; path: string }>>(value => Array.isArray(value) && value.length <= 100
    && value.every(item => item && typeof item === 'object' && validId((item as { folderId?: unknown }).folderId)
      && (item as { create?: unknown }).create === undefined
      && fits(absolutePathSchema, (item as { path?: unknown }).path))),
});
const removeProjectSchema = v.object({ projectId: idSchema });
const setProjectFoldersSchema = v.object({
  projectId: idSchema,
  folders: v.custom<string[]>(value => Array.isArray(value) && value.length <= PROJECT_FOLDER_LIMIT
    && value.every(item => fits(absolutePathSchema, item))),
});
// Relocation accepts only true for trust, broad and dryRun. expectFrom and planId are optional strings.
const relocateProjectSchema = v.object({
  projectId: idSchema,
  path: absolutePathSchema,
  expectFrom: v.optional(v.string()),
  planId: v.optional(v.string()),
});
// Rename requires a name string bounded by PATH_MAX like relocation paths. rename.ts validates content at confirmation.
const renameProjectSchema = v.object({
  projectId: idSchema,
  name: pathTextSchema,
  expectFrom: v.optional(v.string()),
  planId: v.optional(v.string()),
});
const moveSessionFolderSchema = v.object({ sessionId: idSchema, folderId: nullableIdSchema });
const reorderSessionFoldersSchema = v.object({ folderIds: v.pipe(v.array(idSchema), v.maxLength(1000)) });
const setSessionProjectSchema = v.object({ sessionId: idSchema, projectId: nullableIdSchema });
// Omitted projectId infers membership from the destination. Null means no project.
const relocateSessionSchema = v.object({ sessionId: idSchema, projectPath: v.optional(absolutePathSchema), noFolder: v.optional(v.literal(true)), expectFrom: v.optional(absolutePathSchema), projectId: v.optional(nullableIdSchema), undoOf: v.optional(idSchema) });
const folderStatusSchema = v.object({ path: v.pipe(absolutePathSchema, v.minLength(1), v.check(value => !value.includes('\0'))) });
const setWorkspaceSchema = v.object({ path: pathTextSchema });

export const FOLDERS_INPUTS = {
  // Validation throws for place before name.
  'create-session-folder': r => {
    const place = r.place === undefined ? undefined : folderPlace(r.place);
    return { kind: 'create-session-folder', name: sessionFolderName(r.name), ...(place !== undefined ? { place } : {}) };
  },
  'set-session-folder-path': r => {
    if (!fits(folderIdSchema, r)) return undefined;
    return { kind: 'set-session-folder-path', folderId: r.folderId as string, place: folderPlace(r.place) };
  },
  'set-folder-root': r => {
    if (!fits(pathSchema, r)) return undefined;
    return { kind: 'set-folder-root', path: r.path as string };
  },
  'rename-session-folder': r => {
    if (!fits(folderIdSchema, r)) return undefined;
    return { kind: 'rename-session-folder', folderId: r.folderId as string, name: sessionFolderName(r.name) };
  },
  'remove-session-folder': r => {
    if (!fits(folderIdSchema, r)) return undefined;
    return r as unknown as Extract<AppRequest, { kind: 'remove-session-folder' }>;
  },
  'reorder-session-folders': r => {
    if (!fits(reorderSessionFoldersSchema, r)) return undefined;
    return { kind: 'reorder-session-folders', folderIds: [...(r.folderIds as string[])] };
  },
  'add-project': r => {
    if (!fits(addProjectSchema, r)) return undefined;
    return { kind: 'add-project', path: r.path as string, ...(r.trust === true ? { trust: true } : {}), ...(r.broad === true ? { broad: true } : {}) };
  },
  'inspect-folder-scope': r => {
    if (!fits(inspectFolderScopeSchema, r)) return undefined;
    return { kind: 'inspect-folder-scope', path: r.path as string };
  },
  'inspect-imported-folders': () => ({ kind: 'inspect-imported-folders' }),
  'list-chat-folder-projects': () => ({ kind: 'list-chat-folder-projects' }),
  'map-imported-folders': r => {
    if (!fits(mapImportedFoldersSchema, r)) return undefined;
    return { kind: 'map-imported-folders', trust: r.trust as boolean, items: (r.items as Array<{ folderId: string; path: string }>).map(item => ({ folderId: item.folderId, path: item.path })) };
  },
  'remove-project': r => {
    if (!fits(removeProjectSchema, r)) return undefined;
    return { kind: 'remove-project', projectId: r.projectId as string };
  },
  'set-project-folders': r => {
    if (!fits(setProjectFoldersSchema, r)) return undefined;
    return { kind: 'set-project-folders', projectId: r.projectId as string, folders: [...(r.folders as string[])], ...(r.broad === true ? { broad: true } : {}) };
  },
  'relocate-project': r => {
    if (!fits(relocateProjectSchema, r)) return undefined;
    // If present, trust, broad and dryRun must be true. False or strings invalidate the request.
    if ([r.trust, r.broad, r.dryRun].some(flag => flag !== undefined && flag !== true)) return undefined;
    return { kind: 'relocate-project', projectId: r.projectId as string, path: r.path as string,
      ...(r.trust === true ? { trust: true } : {}), ...(r.broad === true ? { broad: true } : {}), ...(r.dryRun === true ? { dryRun: true } : {}),
      ...(r.expectFrom !== undefined ? { expectFrom: r.expectFrom as string } : {}), ...(r.planId !== undefined ? { planId: r.planId as string } : {}) };
  },
  'rename-project': r => {
    if (!fits(renameProjectSchema, r)) return undefined;
    if (r.dryRun !== undefined && r.dryRun !== true) return undefined;
    return { kind: 'rename-project', projectId: r.projectId as string, name: r.name as string,
      ...(r.dryRun === true ? { dryRun: true } : {}),
      ...(r.expectFrom !== undefined ? { expectFrom: r.expectFrom as string } : {}), ...(r.planId !== undefined ? { planId: r.planId as string } : {}) };
  },
  'move-session-folder': r => {
    if (!fits(moveSessionFolderSchema, r)) return undefined;
    return r as unknown as Extract<AppRequest, { kind: 'move-session-folder' }>;
  },
  'set-session-project': r => {
    if (!fits(setSessionProjectSchema, r)) return undefined;
    return { kind: 'set-session-project', sessionId: r.sessionId as string, projectId: r.projectId as string | null };
  },
  'relocate-session': r => {
    if (!fits(relocateSessionSchema, r)) return undefined;
    // Omit projectPath for noFolder targets and require it otherwise.
    if (r.noFolder !== true && r.projectPath === undefined) return undefined;
    return { kind: 'relocate-session', sessionId: r.sessionId as string, ...(r.noFolder === true ? { noFolder: true as const } : { projectPath: r.projectPath as string }),
      ...(r.expectFrom !== undefined ? { expectFrom: r.expectFrom as string } : {}), ...(r.projectId !== undefined ? { projectId: r.projectId as string | null } : {}),
      ...(r.undoOf !== undefined ? { undoOf: r.undoOf as string } : {}) };
  },
  'folder-status': r => {
    if (!fits(folderStatusSchema, r)) return undefined;
    return { kind: 'folder-status', path: r.path as string };
  },
  'set-workspace': r => {
    if (!fits(setWorkspaceSchema, r)) return undefined;
    return r as unknown as Extract<AppRequest, { kind: 'set-workspace' }>;
  },
} satisfies InputReaders<FoldersInputKind>;
