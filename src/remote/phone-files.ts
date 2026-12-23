/**
 * Phone adapter for file rename, trash, project replacement, document viewing and host editors.
 * Route actions through lair:project-files, lair:request source-view, remote:editors and remote:open-in-editor.
 * The PC validates folders and paths, rechecks trash approvals and replacement versions, and controls remote access outside the workspace.
 * Inject request functions to avoid a circular import with phone.ts.
 */
import type { DocumentView, ExternalEditor, ProjectFilesResult } from '../shared/contracts';
import type { ProjectReplaceTarget } from '../shared/project-files-types';
import { documentViewOf, replacePreviewOf, replacedOf, scrub } from './phone-shapes';

type Json = Record<string, unknown>;

/** File operations use lair:project-files. The main process returns the outcome of moving files to trash. */
export interface ProjectFilesHost { files(action: Json): Promise<ProjectFilesResult> }
/** Document viewing uses read access through lair:request. */
export interface DocumentHost { view(request: Json): Promise<unknown> }
/** Host editor endpoints are remote:editors and remote:open-in-editor. */
export interface EditorHost { remote(channel: 'remote:editors' | 'remote:open-in-editor', ...args: unknown[]): Promise<unknown> }

/** Pass optional comma-separated include and exclude strings unchanged for project.search, replacePreview and replaceApply. */
export function filterFields(args: { include?: unknown; exclude?: unknown }): Json {
  return { ...(args.include !== undefined ? { include: args.include } : {}), ...(args.exclude !== undefined ? { exclude: args.exclude } : {}) };
}

/** file.rename → PC project-files rename. */
export async function fileRename(args: { folder: string; from: string; to: string }, host: ProjectFilesHost): Promise<Json> {
  const result = await host.files({ kind: 'rename', folder: args.folder, from: args.from, to: args.to });
  return { renamed: { from: result.renamed?.from ?? args.from, to: result.renamed?.to ?? args.to } };
}

/**
 * file.trash calls project-files trash. The main process revalidates backend approval data and returns only trashed and reason.
 * Without confirmation of the move, report failure and omit any remaining approval data (abs, ino, etc.).
 */
export async function fileTrash(args: { folder: string; path: string }, host: ProjectFilesHost): Promise<Json> {
  const result = await host.files({ kind: 'trash', folder: args.folder, path: args.path });
  if (typeof result.trashed !== 'boolean') return { trashed: false };
  return result.reason ? { trashed: result.trashed, reason: scrub(result.reason) } : { trashed: result.trashed };
}

export interface ReplaceArgs { folder: string; query: string; replacement: string; regex?: boolean; caseSensitive?: boolean; include?: string; exclude?: string }
const replaceFields = (args: ReplaceArgs): Json => ({ folder: args.folder, query: args.query, replacement: args.replacement,
  ...(args.regex !== undefined ? { regex: args.regex } : {}), ...(args.caseSensitive !== undefined ? { caseSensitive: args.caseSensitive } : {}), ...filterFields(args) });

/** project.replacePreview → PC project-files replace preview. */
export async function replacePreview(args: ReplaceArgs, host: ProjectFilesHost): Promise<Json> {
  const result = await host.files({ kind: 'replace', mode: 'preview', ...replaceFields(args) });
  // Preserve {disabled:'broad'} to distinguish a folder the PC disabled due to scope from an empty result.
  return { ...replacePreviewOf(result.replacePreview ?? { files: [], skipped: [], truncated: false }), ...(result.disabled !== undefined ? { disabled: result.disabled } : {}) };
}

/** project.replaceApply calls project-files replace apply. Select only accepted fields from the preview's per-file versions and matches for targets. */
export async function replaceApply(args: ReplaceArgs & { targets: ProjectReplaceTarget[] }, host: ProjectFilesHost): Promise<Json> {
  const targets = args.targets.map(item => ({ path: item.path, version: item.version, matches: item.matches.map(match => ({ line: match.line, start: match.start, end: match.end, text: match.text })) }));
  const result = await host.files({ kind: 'replace', mode: 'apply', ...replaceFields(args), targets });
  return { ...replacedOf(result.replaced ?? { files: [], skipped: [] }), ...(result.disabled !== undefined ? { disabled: result.disabled } : {}) };
}

/** file.document calls source-view document. The PC checks remote access outside the workspace. */
export async function fileDocument(args: { target: unknown; view: unknown; expectSource?: string }, host: DocumentHost): Promise<Json> {
  const view = await host.view({ kind: 'source-view', action: 'document', target: args.target, view: args.view, ...(args.expectSource ? { expectSource: args.expectSource } : {}) }) as DocumentView;
  return documentViewOf(view);
}

/** host.editors calls remote:editors. Only include id, name and line for display. */
export async function hostEditors(host: EditorHost): Promise<Json> {
  const list = await host.remote('remote:editors');
  return { editors: (Array.isArray(list) ? list as ExternalEditor[] : []).map(item => ({ id: item.id, name: item.name, line: item.line })) };
}

/** file.openOnPc calls remote:open-in-editor on the PC screen. The PC rejects 'choose'. */
export async function openOnPc(args: { folder: string; path: string; editor: string; source?: string; line?: number }, host: EditorHost): Promise<undefined> {
  await host.remote('remote:open-in-editor', { folder: args.folder, path: args.path, editor: args.editor,
    ...(args.source !== undefined ? { source: args.source } : {}), ...(args.line !== undefined ? { line: args.line } : {}) });
  return undefined;
}
