// Rule locations for other tools, with front matter parsing, condition checks and location enumeration.
// Use async I/O and skip linked directories. Mark file links resolving to sensitive locations as sensitive without reading them. Keep UI wording elsewhere.
// Check listed tools only at the folder and Git root, matching project sources. Skip nested projects.
// Official sources for rule locations
//   Cursor   https://cursor.com/docs/rules , https://prod.cursor.com/help/customization/rules
//   Windsurf https://docs.windsurf.com/de/windsurf/cascade/memories
//   Devin    https://docs.devin.ai/cli/extensibility/rules
//   Gemini   https://geminicli.com/docs/cli/gemini-md/
//   Copilot  https://docs.github.com/en/copilot/how-tos/configure-custom-instructions/add-repository-instructions , https://code.visualstudio.com/docs/agent-customization/custom-instructions
//   Aider    https://aider.chat/docs/usage/conventions.html
//   Cline    https://docs.cline.bot/customization/cline-rules
//   Roo      https://docs.roocode.com/features/custom-instructions
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { RuleCondition, RuleToolId } from '../../shared/requests/migrate';
import { samePath, withinPath } from '../path-compare';

/** Mark larger files too-large without reading the body. */
export const RULE_FILE_LIMIT = 256 * 1024;
/** File limit per tool. */
export const TOOL_FILES_LIMIT = 40;
/** Recursion depth under a rule directory (direct children are level 1). */
export const TREE_DEPTH = 3;
/** Entries inspected per listing. */
export const ENTRY_LIMIT = 2000;
/** Total bytes read per listing. */
export const READ_TOTAL_LIMIT = 8 * 1024 * 1024;
/** Condition text length. */
export const DETAIL_LIMIT = 200;
/** Maximum levels to climb looking for the Git root. */
const GIT_ROOT_DEPTH = 32;

// Location table

/**
 * always applies unconditionally. cursor, windsurf, devin, copilot and cline use tool-specific front matter checks. roo covers ordinary folders (always).
 * mode covers mode-specific folders and files with the mode name as condition text.
 */
export type RuleJudge = 'always' | 'cursor' | 'windsurf' | 'devin' | 'copilot' | 'cline' | 'roo' | 'mode';

/** project covers folder and Git root, home the user home, copilot-home COPILOT_HOME or ~/.copilot, and devin-config ~/.config/devin (%APPDATA%\devin on Windows). */
export type RuleBase = 'project' | 'home' | 'copilot-home' | 'devin-config';

/**
 * file names one file, tree filters a folder by suffix and file-or-tree accepts either (.clinerules).
 * mode-tree matches folders prefixed by path (.roo/rules-{mode}), mode-file matches files (.roorules-{mode}), and aider follows read: in settings.
 */
export type RuleShape = 'file' | 'tree' | 'file-or-tree' | 'mode-tree' | 'mode-file' | 'aider';

export interface RulePlace {
  tool: RuleToolId;
  base: RuleBase;
  /** Path relative to the base folder using / separators. */
  path: string;
  shape: RuleShape;
  /** Accepted lowercase file suffixes in a tree. */
  suffix?: readonly string[];
  /** Tree recursion depth (default 1). */
  depth?: number;
  judge: RuleJudge;
}

const MD = ['.md'] as const;
const MD_TXT = ['.md', '.txt'] as const;

/**
 * On Windows, Cline user rules may be in Documents redirected to OneDrive. On win32, for each defined OneDrive, OneDriveConsumer or OneDriveCommercial variable,
 * collectToolRules adds <value>\Documents\Cline\Rules to user locations and deduplicates by path.
 */
const ONEDRIVE_ENV = ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'] as const;
const CLINE_ONEDRIVE_PLACE: RulePlace = { tool: 'cline', base: 'home', path: 'Documents/Cline/Rules', shape: 'tree', suffix: MD_TXT, depth: TREE_DEPTH, judge: 'cline' };

export const RULE_PLACES: readonly RulePlace[] = [
  { tool: 'cursor', base: 'project', path: '.cursor/rules', shape: 'tree', suffix: ['.mdc'], depth: TREE_DEPTH, judge: 'cursor' },
  { tool: 'cursor', base: 'project', path: '.cursorrules', shape: 'file', judge: 'always' },
  { tool: 'cursor', base: 'home', path: '.cursor/rules', shape: 'tree', suffix: ['.mdc'], depth: TREE_DEPTH, judge: 'cursor' },
  { tool: 'windsurf', base: 'project', path: '.windsurf/rules', shape: 'tree', suffix: MD, judge: 'windsurf' },
  { tool: 'windsurf', base: 'project', path: '.windsurfrules', shape: 'file', judge: 'always' },
  { tool: 'windsurf', base: 'home', path: '.codeium/windsurf/memories/global_rules.md', shape: 'file', judge: 'always' },
  { tool: 'devin', base: 'project', path: '.devin/rules', shape: 'tree', suffix: MD, judge: 'devin' },
  { tool: 'devin', base: 'project', path: '.devin/global_rules.md', shape: 'file', judge: 'always' },
  { tool: 'devin', base: 'home', path: '.devin/rules', shape: 'tree', suffix: MD, judge: 'devin' },
  { tool: 'devin', base: 'home', path: '.devin/global_rules.md', shape: 'file', judge: 'always' },
  { tool: 'devin', base: 'devin-config', path: 'AGENTS.md', shape: 'file', judge: 'always' },
  { tool: 'gemini', base: 'project', path: 'GEMINI.md', shape: 'file', judge: 'always' },
  { tool: 'gemini', base: 'home', path: '.gemini/GEMINI.md', shape: 'file', judge: 'always' },
  { tool: 'copilot', base: 'project', path: '.github/copilot-instructions.md', shape: 'file', judge: 'always' },
  { tool: 'copilot', base: 'project', path: '.github/instructions', shape: 'tree', suffix: ['.instructions.md'], depth: TREE_DEPTH, judge: 'copilot' },
  { tool: 'copilot', base: 'copilot-home', path: 'copilot-instructions.md', shape: 'file', judge: 'always' },
  { tool: 'copilot', base: 'copilot-home', path: 'instructions', shape: 'tree', suffix: ['.instructions.md'], depth: TREE_DEPTH, judge: 'copilot' },
  { tool: 'aider', base: 'project', path: '.aider.conf.yml', shape: 'aider', judge: 'always' },
  { tool: 'aider', base: 'home', path: '.aider.conf.yml', shape: 'aider', judge: 'always' },
  { tool: 'cline', base: 'project', path: '.clinerules', shape: 'file-or-tree', suffix: MD_TXT, depth: TREE_DEPTH, judge: 'cline' },
  { tool: 'cline', base: 'project', path: '.cline/rules', shape: 'tree', suffix: MD_TXT, depth: TREE_DEPTH, judge: 'cline' },
  { tool: 'cline', base: 'home', path: 'Documents/Cline/Rules', shape: 'tree', suffix: MD_TXT, depth: TREE_DEPTH, judge: 'cline' },
  { tool: 'cline', base: 'home', path: '.cline/rules', shape: 'tree', suffix: MD_TXT, depth: TREE_DEPTH, judge: 'cline' },
  { tool: 'cline', base: 'home', path: 'Cline/Rules', shape: 'tree', suffix: MD_TXT, depth: TREE_DEPTH, judge: 'cline' },
  { tool: 'roo', base: 'project', path: '.roo/rules', shape: 'tree', suffix: MD_TXT, depth: TREE_DEPTH, judge: 'roo' },
  { tool: 'roo', base: 'project', path: '.roorules', shape: 'file', judge: 'always' },
  { tool: 'roo', base: 'project', path: '.roo/rules-', shape: 'mode-tree', suffix: MD_TXT, depth: TREE_DEPTH, judge: 'mode' },
  { tool: 'roo', base: 'project', path: '.roorules-', shape: 'mode-file', judge: 'mode' },
  { tool: 'roo', base: 'home', path: '.roo/rules', shape: 'tree', suffix: MD_TXT, depth: TREE_DEPTH, judge: 'roo' },
  { tool: 'roo', base: 'home', path: '.roo/rules-', shape: 'mode-tree', suffix: MD_TXT, depth: TREE_DEPTH, judge: 'mode' },
];

// Match path components

const lowerLast = (path: string): string => path.split('/').pop()!.toLowerCase();
// File names for file, file-or-tree and mode-file. Exclude Devin's common AGENTS.md name.
const RULE_FILE_NAMES: ReadonlySet<string> = new Set(
  RULE_PLACES.filter(place => (place.shape === 'file' || place.shape === 'file-or-tree' || place.shape === 'mode-file') && place.path !== 'AGENTS.md')
    .map(place => lowerLast(place.path)),
);
// File name prefixes followed by mode names, such as .roorules-
const RULE_FILE_PREFIXES: readonly string[] = RULE_PLACES.filter(place => place.shape === 'mode-file').map(place => lowerLast(place.path));
// Rule paths in dot folders (/.cursor/rules/). A /.roo/rules prefix suffices for mode-tree. This also catches .clinerules folders.
const RULE_DIR_FRAGMENTS: readonly string[] = RULE_PLACES.filter(place => (place.shape === 'tree' || place.shape === 'file-or-tree') && place.path.startsWith('.')).map(place => `/${place.path.toLowerCase()}/`);
const RULE_DIR_PREFIXES: readonly string[] = RULE_PLACES.filter(place => place.shape === 'mode-tree' && place.path.startsWith('.')).map(place => `/${place.path.toLowerCase()}`);

/** Match real path components against other tools' rule files and folders, including Windows separators, without reading files or depending on capped listings. */
export function pointsAtToolRule(realPath: string): boolean {
  const path = `/${realPath.replace(/\\/g, '/').toLowerCase()}`;
  const name = lowerLast(path);
  if (RULE_FILE_NAMES.has(name) || RULE_FILE_PREFIXES.some(prefix => name.startsWith(prefix))) return true;
  return RULE_DIR_FRAGMENTS.some(fragment => path.includes(fragment)) || RULE_DIR_PREFIXES.some(prefix => path.includes(prefix));
}

// Parse front matter

export type FrontValue = string | string[];

/**
 * Flat key: value front matter. broken indicates unrecognized lines, including indentation or multiline [ lists.
 */
export interface Frontmatter { values: Record<string, FrontValue>; broken: boolean }

/** Split at commas outside quotes. */
function splitInline(text: string): string[] {
  const out: string[] = [];
  let quote = '';
  let current = '';
  for (const char of text) {
    if (quote) { current += char; if (char === quote) quote = ''; }
    else if (char === '"' || char === "'") { quote = char; current += char; }
    else if (char === ',') { out.push(current); current = ''; }
    else current += char;
  }
  out.push(current);
  return out;
}

/** Strip comments after an unquoted space and #. Open quotes only at value starts (line start, after [ or after a comma). */
function stripComment(raw: string): string {
  if (!raw.includes('#')) return raw;
  let quote = '';
  let last = '';
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]!;
    if (quote) {
      if (char === '\\' && quote === '"') index += 1;
      else if (char === quote) quote = '';
    } else if ((char === '"' || char === "'") && (last === '' || last === '[' || last === ',')) quote = char;
    else if (char === '#' && (index === 0 || /\s/.test(raw[index - 1]!))) return raw.slice(0, index);
    if (!/\s/.test(char)) last = char;
  }
  return raw;
}

/** Strip unquoted space-# comments, surrounding whitespace and matching quotes from one value. */
function scalar(raw: string): string {
  let text = raw.trim();
  const first = text[0];
  if (first === '"' || first === "'") {
    const end = text.indexOf(first, 1);
    if (end > 0) return first === '"' ? text.slice(1, end).replace(/\\"/g, '"') : text.slice(1, end);
  }
  if (!text.includes('#')) return text;
  const hash = text.search(/\s#/);
  if (hash >= 0) text = text.slice(0, hash).trim();
  return text;
}

/**
 * Parse flat YAML key: value pairs, inline [a, b] and block - x lists, quotes and CRLF. Join | and > block lines into one string.
 * Mark unsupported forms such as nested maps broken and retain partial results. This dependency-free parser is separate from SKILL's parseFrontmatter.
 */
export function parseFlatYaml(text: string): Frontmatter {
  const values: Record<string, FrontValue> = {};
  let broken = false;
  const lines = text.replace(/^﻿/, '').split(/\r\n|\n|\r/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const match = /^([A-Za-z_][\w.\- ]*?)\s*:(?:[ \t]+(.*))?$/.exec(line);
    if (!match) {
      broken = true;
      continue;
    }
    const key = match[1]!;
    const rest = stripComment(match[2] ?? '').trim();
    if (rest === '' || rest.startsWith('#')) {
      // Collect subsequent - x lines as a list when the value is empty.
      const items: string[] = [];
      let cursor = index + 1;
      for (; cursor < lines.length; cursor += 1) {
        const next = lines[cursor]!;
        if (!next.trim() || next.trimStart().startsWith('#')) continue;
        const item = /^\s*-(?:\s+(.*))?$/.exec(next);
        if (!item) break;
        items.push(scalar(item[1] ?? ''));
      }
      if (items.length) { values[key] = items; index = cursor - 1; } else values[key] = '';
      continue;
    }
    if (/^[|>][+-]?\d?$/.test(rest)) {
      const parts: string[] = [];
      let cursor = index + 1;
      for (; cursor < lines.length; cursor += 1) {
        const next = lines[cursor]!;
        if (next.trim() && !/^\s/.test(next)) break;
        parts.push(next.trim());
      }
      values[key] = parts.join('\n').trim();
      index = cursor - 1;
      continue;
    }
    if (rest.startsWith('[')) {
      if (!rest.endsWith(']')) { broken = true; values[key] = ''; continue; }
      const inner = rest.slice(1, -1);
      values[key] = inner.trim() ? splitInline(inner).map(scalar).filter(item => item !== '') : [];
      continue;
    }
    values[key] = scalar(rest);
  }
  return { values, broken };
}

/** Strip a leading BOM. Parse front matter from an initial --- through the next --- or ... line. Return the rest as body, or the entire text for missing or unclosed headers. */
export function splitFrontmatter(raw: string): { front?: Frontmatter; body: string } {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const open = /^---[ \t]*(?:\r\n|\n|\r)/.exec(text);
  if (!open) return { body: text };
  const rest = text.slice(open[0].length);
  const close = /(?:^|\r\n|\n|\r)(?:---|\.\.\.)[ \t]*(?:\r\n|\n|\r|$)/.exec(rest);
  if (!close) return { body: text };
  return { front: parseFlatYaml(rest.slice(0, close.index)), body: rest.slice(close.index + close[0].length) };
}

// Evaluate conditions

export interface RuleClass { condition: 'always' | RuleCondition; detail?: string }

const textOf = (value: FrontValue | undefined): string => (typeof value === 'string' ? value.trim() : '');
const listOf = (value: FrontValue | undefined): string[] => (Array.isArray(value) ? value.filter(item => item !== '') : textOf(value) ? [textOf(value)] : []);
const flagOf = (value: FrontValue | undefined): boolean => textOf(value).toLowerCase() === 'true';

/** Replace control characters with spaces and cap condition text at 200 characters. */
function detailOf(value: string | string[] | undefined): string | undefined {
  const joined = Array.isArray(value) ? value.join(', ') : value ?? '';
  // eslint-disable-next-line no-control-regex
  const clean = joined.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return clean ? [...clean].slice(0, DETAIL_LIMIT).join('') : undefined;
}

const result = (condition: RuleClass['condition'], detail?: string | string[]): RuleClass => {
  const text = detailOf(detail);
  return text ? { condition, detail: text } : { condition };
};

/** Windsurf and Devin trigger values. Count Devin's agent as model because the model decides. */
function triggerClass(front: Frontmatter | undefined, agentIsModel: boolean): RuleClass {
  if (!front || front.broken) return { condition: 'unknown' };
  const trigger = textOf(front.values.trigger).toLowerCase();
  if (trigger === 'always_on') return { condition: 'always' };
  if (trigger === 'glob') return result('glob', front.values.globs);
  if (trigger === 'model_decision' || (agentIsModel && trigger === 'agent')) return result('model', front.values.description);
  if (trigger === 'manual') return { condition: 'manual' };
  return { condition: 'unknown' };
}

/**
 * Use the location's front matter policy to determine unconditional or conditional application.
 * always is unconditional. Cursor maps missing or broken headers to unknown, alwaysApply true to always, then globs to glob, description to model and neither to manual.
 * Windsurf and Devin use trigger. Copilot uses glob for applyTo (including **) or manual otherwise. Cline uses always without headers or paths, unknown on parse errors, glob for paths and off for paths: [].
 * Ordinary Roo folders always apply. mode uses the mode name as condition text.
 */
export function classify(place: { judge: RuleJudge; mode?: string }, front: Frontmatter | undefined): RuleClass {
  switch (place.judge) {
    case 'always':
    case 'roo':
      return { condition: 'always' };
    case 'mode':
      return result('mode', place.mode);
    case 'cursor': {
      if (!front || front.broken) return { condition: 'unknown' };
      if (flagOf(front.values.alwaysApply)) return { condition: 'always' };
      const globs = listOf(front.values.globs);
      if (globs.length) return result('glob', globs);
      if (textOf(front.values.description)) return result('model', front.values.description);
      return { condition: 'manual' };
    }
    case 'windsurf':
      return triggerClass(front, false);
    case 'devin':
      return triggerClass(front, true);
    case 'copilot': {
      const apply = listOf(front?.values.applyTo);
      return apply.length ? result('glob', apply) : { condition: 'manual' };
    }
    case 'cline': {
      // Missing headers (including unclosed ones left in the body) always apply. Unsupported syntax in a present header gives unknown.
      if (!front) return { condition: 'always' };
      if (front.broken) return { condition: 'unknown' };
      if (!Object.hasOwn(front.values, 'paths')) return { condition: 'always' };
      const value = front.values.paths!;
      if (Array.isArray(value)) return value.length ? result('glob', value) : { condition: 'off' };
      return textOf(value) ? result('glob', value) : { condition: 'unknown' };
    }
  }
}

// Enumerate locations

export type ToolRuleProblem = 'too-large' | 'not-utf8' | 'unreadable' | 'sensitive';

export interface ToolRuleFile {
  tool: RuleToolId;
  scope: 'project' | 'user';
  /** Location (the link's own path for symlinks). */
  path: string;
  /** Base folder where the file was found (folder, Git root, home, etc.) and its relative path with / separators. */
  base: string;
  rel: string;
  judge: RuleJudge;
  /** Mode name for mode evaluation. */
  mode?: string;
  link: boolean;
  size: number;
  problem?: ToolRuleProblem;
  /** Original text including front matter without BOM. Absent on problem. */
  text?: string;
}

export interface ToolRulesFound {
  files: ToolRuleFile[];
  /** Unreadable folders. */
  problems: Array<{ tool: RuleToolId; path: string }>;
  /** A limit was reached and more may exist. */
  more: boolean;
}

export interface CollectInput {
  enabled?(tool: RuleToolId): boolean;
  allowed?(path: string): boolean;
  folder: string;
  home: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  /** Check real path sensitivity when a linked file or intermediate directory redirects a listed location. */
  sensitive(realPath: string): boolean;
}

interface Ctx {
  input: CollectInput;
  files: ToolRuleFile[];
  problems: ToolRulesFound['problems'];
  more: boolean;
  examined: number;
  read: number;
  perTool: Map<RuleToolId, number>;
  seen: Set<string>;
}

const foldPath = (path: string, platform: NodeJS.Platform): string => (platform === 'darwin' || platform === 'win32' ? path.toLowerCase() : path);
const slash = (path: string): string => path.split(sep).join('/');
const errorCodeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;

/** Find the nearest folder containing .git starting at folder. Exclude home to avoid counting user files again as project files. */
export async function gitRootOf(folder: string, home: string, platform: NodeJS.Platform): Promise<string | undefined> {
  let current = resolve(folder);
  for (let depth = 0; depth < GIT_ROOT_DEPTH; depth += 1) {
    if (samePath(current, resolve(home), platform)) return undefined;
    try { await stat(join(current, '.git')); return current; } catch { /* Continue upward if absent. */ }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

export function userBase(base: RuleBase, input: Pick<CollectInput, 'home' | 'env' | 'platform'>): string | undefined {
  if (base === 'home') return input.home;
  if (base === 'copilot-home') {
    const given = input.env.COPILOT_HOME?.trim();
    return given && isAbsolute(given) ? given : join(input.home, '.copilot');
  }
  if (base === 'devin-config') {
    const appData = input.env.APPDATA?.trim();
    return input.platform === 'win32' ? join(appData && isAbsolute(appData) ? appData : join(input.home, 'AppData', 'Roaming'), 'devin') : join(input.home, '.config', 'devin');
  }
  return undefined;
}

/** Read one file using base to identify listed locations. Return undefined for absent paths, directories or special files and 'budget' at the total byte limit. */
async function readFileEntry(ctx: Ctx, tool: RuleToolId, base: string, path: string): Promise<Pick<ToolRuleFile, 'link' | 'size' | 'problem' | 'text'> | 'budget' | undefined> {
  let info;
  try { info = await lstat(path); } catch { return undefined; }
  const link = info.isSymbolicLink();
  if (!link && !info.isFile()) return undefined;
  let real: string;
  let found;
  try { real = await realpath(path); found = await stat(real); } catch { return { link, size: 0, problem: 'unreadable' }; }
  if (!found.isFile() || ctx.input.allowed && !ctx.input.allowed(real)) return undefined;
  let own: string | undefined;
  try { own = join(await realpath(base), relative(base, path)); } catch { own = undefined; }
  // Read exact listed locations even inside sensitive areas, ignoring case differences. For linked files or ancestors check the real location as in mcp-import-sources.
  if ((link || !own || foldPath(real, ctx.input.platform) !== foldPath(own, ctx.input.platform)) && ctx.input.sensitive(real)) return { link, size: found.size, problem: 'sensitive' };
  const target = real;
  const size = found.size;
  if (size > RULE_FILE_LIMIT) return { link, size, problem: 'too-large' };
  if ((ctx.perTool.get(tool) ?? 0) >= TOOL_FILES_LIMIT || ctx.read + size > READ_TOTAL_LIMIT) { ctx.more = true; return 'budget'; }
  ctx.read += size;
  let bytes: Buffer;
  try { bytes = await readFile(target); } catch { return { link, size, problem: 'unreadable' }; }
  if (bytes.length > RULE_FILE_LIMIT) return { link, size: bytes.length, problem: 'too-large' };
  try { return { link, size: bytes.length, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }; } catch { return { link, size: bytes.length, problem: 'not-utf8' }; }
}

/** Collect each rule file path once. */
async function addFile(ctx: Ctx, place: { tool: RuleToolId; judge: RuleJudge }, scope: 'project' | 'user', base: string, path: string, mode?: string): Promise<void> {
  const key = foldPath(resolve(path), ctx.input.platform);
  if (ctx.seen.has(key)) return;
  if ((ctx.perTool.get(place.tool) ?? 0) >= TOOL_FILES_LIMIT) {
    // After the limit, only check whether additional files exist.
    try { const info = await lstat(path); if (info.isFile() || info.isSymbolicLink()) ctx.more = true; } catch { /* Absent. */ }
    return;
  }
  const got = await readFileEntry(ctx, place.tool, base, path);
  if (!got || got === 'budget') return;
  ctx.seen.add(key);
  ctx.perTool.set(place.tool, (ctx.perTool.get(place.tool) ?? 0) + 1);
  ctx.files.push({
    tool: place.tool, scope, path, base, rel: slash(relative(base, path)), judge: place.judge, ...(mode ? { mode } : {}),
    link: got.link, size: got.size, ...(got.problem ? { problem: got.problem } : {}), ...(got.text !== undefined ? { text: got.text } : {}),
  });
}

/** Scan rule files in name order. Treat symlink Dirents as non-directories to avoid following linked folders. */
async function walkTree(ctx: Ctx, place: RulePlace, scope: 'project' | 'user', base: string, root: string, mode?: string): Promise<void> {
  try { if (!(await lstat(root)).isDirectory()) return; } catch { return; }
  const suffix = place.suffix ?? MD;
  const maxDepth = place.depth ?? 1;
  async function walk(dir: string, depth: number): Promise<boolean> {
    let items;
    try { items = await readdir(dir, { withFileTypes: true }); } catch (error) {
      if (errorCodeOf(error) !== 'ENOENT' && errorCodeOf(error) !== 'ENOTDIR') ctx.problems.push({ tool: place.tool, path: dir });
      return true;
    }
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of items) {
      ctx.examined += 1;
      if (ctx.examined > ENTRY_LIMIT) { ctx.more = true; return false; }
      if (item.isDirectory()) {
        if (depth < maxDepth && !(await walk(join(dir, item.name), depth + 1))) return false;
      } else if ((item.isFile() || item.isSymbolicLink()) && suffix.some(end => item.name.toLowerCase().endsWith(end))) {
        await addFile(ctx, place, scope, base, join(dir, item.name), mode);
      }
    }
    return true;
  }
  await walk(root, 1);
}

/** Aider read: setting (string or list). */
function aiderReads(text: string): string[] {
  const value = parseFlatYaml(text).values.read;
  return (Array.isArray(value) ? value : value ? [value] : []).filter(item => item !== '');
}

async function collectPlace(ctx: Ctx, place: RulePlace, scope: 'project' | 'user', base: string): Promise<void> {
  const path = join(base, ...place.path.split('/'));
  switch (place.shape) {
    case 'file':
      await addFile(ctx, place, scope, base, path);
      return;
    case 'tree':
      await walkTree(ctx, place, scope, base, path);
      return;
    case 'file-or-tree': {
      let info;
      try { info = await lstat(path); } catch { return; }
      if (info.isDirectory()) await walkTree(ctx, place, scope, base, path);
      else await addFile(ctx, place, scope, base, path);
      return;
    }
    case 'mode-tree': {
      const parent = dirname(path);
      const prefix = path.slice(parent.length + 1);
      let items;
      try { items = await readdir(parent, { withFileTypes: true }); } catch { return; }
      for (const item of items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        if (!item.isDirectory() || !item.name.startsWith(prefix) || item.name.length === prefix.length) continue;
        await walkTree(ctx, place, scope, base, join(parent, item.name), item.name.slice(prefix.length));
      }
      return;
    }
    case 'mode-file': {
      let items;
      try { items = await readdir(base, { withFileTypes: true }); } catch { return; }
      // Count only matching names in the folder.
      for (const item of items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        if (!(item.isFile() || item.isSymbolicLink()) || !item.name.startsWith(place.path) || item.name.length === place.path.length) continue;
        ctx.examined += 1;
        if (ctx.examined > ENTRY_LIMIT) { ctx.more = true; return; }
        await addFile(ctx, place, scope, base, join(base, item.name), item.name.slice(place.path.length));
      }
      return;
    }
    case 'aider': {
      const config = await readFileEntry(ctx, place.tool, base, path);
      if (!config || config === 'budget' || config.text === undefined) return;
      for (const entry of aiderReads(config.text)) {
        const expanded = entry.startsWith('~/') ? join(ctx.input.home, entry.slice(2)) : entry;
        const target = resolve(dirname(path), expanded);
        // Skip files outside the folder (home for user rules).
        if (!withinPath(base, target, false, ctx.input.platform)) continue;
        await addFile(ctx, { tool: place.tool, judge: 'always' }, scope, base, target);
      }
    }
  }
}

/**
 * List and read other tools' rules in the folder, Git root and user locations. Limits are 40 files per tool, depth 3, 2,000 inspected entries and 8 MiB total.
 * Mark files over 256 KiB too-large without reading them. Set more on overflow. Deduplicate paths with user locations taking precedence when the folder is home.
 * Return project files before user files.
 */
export async function collectToolRules(input: CollectInput): Promise<ToolRulesFound> {
  const ctx: Ctx = { input, files: [], problems: [], more: false, examined: 0, read: 0, perTool: new Map(), seen: new Set() };
  const bases = [resolve(input.folder)];
  const root = await gitRootOf(input.folder, input.home, input.platform);
  if (root && !samePath(root, bases[0]!, input.platform)) bases.push(root);
  for (const place of RULE_PLACES) {
    if (input.enabled && !input.enabled(place.tool)) continue;
    if (place.base === 'project') continue;
    const base = userBase(place.base, input);
    if (base) await collectPlace(ctx, place, 'user', base);
  }
  if (input.platform === 'win32' && (!input.enabled || input.enabled('cline'))) {
    const doneBases = new Set<string>([foldPath(resolve(input.home), input.platform)]);
    for (const name of ONEDRIVE_ENV) {
      const given = input.env[name]?.trim();
      if (!given || !isAbsolute(given)) continue;
      const key = foldPath(resolve(given), input.platform);
      if (doneBases.has(key)) continue;
      doneBases.add(key);
      await collectPlace(ctx, CLINE_ONEDRIVE_PLACE, 'user', given);
    }
  }
  for (const place of RULE_PLACES) {
    if (input.enabled && !input.enabled(place.tool)) continue;
    if (place.base !== 'project') continue;
    for (const base of bases) await collectPlace(ctx, place, 'project', base);
  }
  ctx.files.sort((a, b) => (a.scope === b.scope ? 0 : a.scope === 'project' ? -1 : 1));
  return { files: ctx.files, problems: ctx.problems, more: ctx.more };
}
