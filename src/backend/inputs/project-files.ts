// Validate project file requests independently of services, runtime and storage classes.
// Schemas check shape via fits and readers build results. All rejections share one message.
import * as v from 'valibot';
import type { ProjectFilesAction, ProjectReplaceTarget } from '../../shared/contracts';
import { REPLACE_FILES, REPLACE_MATCHES, REPLACE_MATCH_TEXT } from '../replace-limits';
import { WireError, wire } from '../../shared/i18n/wire';
import { fits, idSchema, noNulTextSchema, sha256Schema } from './common';

const reject = () => new WireError(wire('wireWork.request.projectFilesInvalid'), '파일 요청을 확인할 수 없어.');

/** Reader for one kind. undefined means rejection. */
type ProjectFilesReader = (r: Record<string, unknown>) => ProjectFilesAction | undefined;

// NUL-free text. Limit folders and paths to 4096 characters.
const pathSchema = noNulTextSchema(4096);
const emptyPathSchema = noNulTextSchema(4096, true);
const querySchema = noNulTextSchema(1000);
const quickQuerySchema = noNulTextSchema(200, true);
const globSchema = noNulTextSchema(2000, true);
const replacementSchema = noNulTextSchema(10000, true);
/** Remote phone read budget in whole milliseconds (1000–8000) for expensive operations. Drop only the invalid field. */
const budgetSchema = v.pipe(v.number(), v.integer(), v.minValue(1000), v.maxValue(8000));
// Check Array.isArray, length and entries in order. every skips holes.
const existsPathsSchema = v.custom<string[]>(value => Array.isArray(value) && value.length <= 20 && value.every(item => fits(pathSchema, item)));

// Allow an empty path for the open folder itself when locating it for the project view's editor action.
const listDirSchema = v.object({ folder: pathSchema, path: emptyPathSchema });
const readTextSchema = v.object({ folder: pathSchema, path: pathSchema });
const writeTextSchema = v.object({ folder: pathSchema, path: pathSchema, text: v.pipe(v.string(), v.maxLength(2 * 1024 * 1024)), version: sha256Schema });
const searchSchema = v.object({ folder: pathSchema, query: querySchema });
const quickOpenSchema = v.object({ folder: pathSchema, query: quickQuerySchema });
const createSchema = v.object({ folder: pathSchema, path: pathSchema, dir: v.boolean() });
const renameSchema = v.object({ folder: pathSchema, from: pathSchema, to: pathSchema });
const trashSchema = v.object({ folder: pathSchema, path: pathSchema, restoreOp: v.optional(idSchema) });
const replaceSchema = v.object({ folder: pathSchema, mode: v.picklist(['preview', 'apply']), query: querySchema, replacement: replacementSchema });
const existsSchema = v.object({ folder: pathSchema, paths: existsPathsSchema });
const folderSchema = v.object({ folder: pathSchema });

// Replacement entries accept arrays as objects like v.object. Check nested entries individually after the total limit.
const replaceTargetSchema = v.object({ path: pathSchema, version: sha256Schema, matches: v.custom<unknown[]>(value => Array.isArray(value)) });
const replaceMatchSchema = v.pipe(
  v.object({
    line: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
    start: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
    end: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
    text: noNulTextSchema(REPLACE_MATCH_TEXT, true),
  }),
  v.check(match => match.end >= match.start),
);

/** Include and exclude filters are raw comma-separated strings. Empty or omitted means no filtering. Return undefined for invalid fields. */
function globsOf(r: Record<string, unknown>): { include?: string; exclude?: string } | undefined {
  const out: { include?: string; exclude?: string } = {};
  for (const key of ['include', 'exclude'] as const) {
    const item = r[key];
    if (item === undefined) continue;
    if (!fits(globSchema, item)) return undefined;
    if ((item as string).trim()) out[key] = item as string;
  }
  return out;
}

// Expensive remote phone reads include a time budget capped at the app window's 8 seconds.
const budgetOf = (r: Record<string, unknown>): { budgetMs?: number } => fits(budgetSchema, r.budgetMs) ? { budgetMs: r.budgetMs as number } : {};

/** Kind registry. Unknown kinds and undefined reader results share one rejection. */
const PROJECT_FILES_READERS: Record<string, ProjectFilesReader> = {
  'list-dir': r => {
    if (!fits(listDirSchema, r)) return undefined;
    return { kind: 'list-dir', folder: r.folder as string, path: r.path as string };
  },
  'locate': r => {
    if (!fits(listDirSchema, r)) return undefined;
    return { kind: 'locate', folder: r.folder as string, path: r.path as string };
  },
  'read-text': r => {
    if (!fits(readTextSchema, r)) return undefined;
    return { kind: 'read-text', folder: r.folder as string, path: r.path as string };
  },
  'write-text': r => {
    if (!fits(writeTextSchema, r)) return undefined;
    return { kind: 'write-text', folder: r.folder as string, path: r.path as string, text: r.text as string, version: r.version as string };
  },
  'search': r => {
    if (!fits(searchSchema, r)) return undefined;
    const filter = globsOf(r);
    if (!filter) return undefined;
    return { kind: 'search', folder: r.folder as string, query: r.query as string, caseSensitive: r.caseSensitive === true, regex: r.regex === true, ...filter, ...budgetOf(r) };
  },
  'quick-open': r => {
    if (!fits(quickOpenSchema, r)) return undefined;
    return { kind: 'quick-open', folder: r.folder as string, query: r.query as string, ...(r.folders === true ? { folders: true } : {}), ...budgetOf(r) };
  },
  'create': r => {
    if (!fits(createSchema, r)) return undefined;
    return { kind: 'create', folder: r.folder as string, path: r.path as string, dir: r.dir as boolean };
  },
  'rename': r => {
    if (!fits(renameSchema, r)) return undefined;
    return { kind: 'rename', folder: r.folder as string, from: r.from as string, to: r.to as string };
  },
  'trash': r => {
    if (!fits(trashSchema, r)) return undefined;
    return { kind: 'trash', folder: r.folder as string, path: r.path as string, ...(r.restoreOp !== undefined ? { restoreOp: r.restoreOp as string } : {}) };
  },
  'replace': r => {
    if (!fits(replaceSchema, r)) return undefined;
    const filter = globsOf(r);
    if (!filter) return undefined;
    const common = { folder: r.folder as string, query: r.query as string, replacement: r.replacement as string, regex: r.regex === true, caseSensitive: r.caseSensitive === true, ...filter };
    if (r.mode === 'preview') return { kind: 'replace', mode: 'preview', ...common };
    if (!Array.isArray(r.targets) || r.targets.length > REPLACE_FILES) return undefined;
    const targets: ProjectReplaceTarget[] = [];
    let total = 0;
    for (const item of r.targets as unknown[]) {
      if (!fits(replaceTargetSchema, item)) throw reject();
      const t = item as { path: string; version: string; matches: unknown[] };
      total += t.matches.length;
      if (total > REPLACE_MATCHES) throw reject();
      const matches = t.matches.map(entry => {
        if (!fits(replaceMatchSchema, entry)) throw reject();
        const m = entry as { line: number; start: number; end: number; text: string };
        return { line: m.line, start: m.start, end: m.end, text: m.text };
      });
      targets.push({ path: t.path, version: t.version, matches });
    }
    return { kind: 'replace', mode: 'apply', ...common, targets };
  },
  'exists': r => {
    if (!fits(existsSchema, r)) return undefined;
    return { kind: 'exists', folder: r.folder as string, paths: r.paths as string[] };
  },
  'scripts': r => {
    if (!fits(folderSchema, r)) return undefined;
    return { kind: 'scripts', folder: r.folder as string };
  },
};

/** Validate project file requests. The handler rechecks folder and file locations. */
export function projectFilesAction(value: unknown): ProjectFilesAction {
  const r = value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined;
  if (r && typeof r.kind === 'string' && Object.hasOwn(PROJECT_FILES_READERS, r.kind)) {
    const action = PROJECT_FILES_READERS[r.kind](r);
    if (action) return action;
  }
  throw reject();
}
