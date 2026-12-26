// Rule locations for other tools. Front matter parsing, the walk, the reads and the condition checks are in
// native/checkpoints/other_tool.pruv and work_rules.pruv. The walk skips linked directories and marks file links resolving to sensitive locations without reading them.
// Keep UI wording elsewhere.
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
import { isAbsolute, join, resolve } from 'node:path';
import type { RuleToolId } from '../../shared/requests/migrate';
import { migrateNative, platformCode, type NativeRulePlace, type NativeRulesStep } from './native';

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
export const GIT_ROOT_DEPTH = 32;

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

// Path names that mark another tool's rules

const lowerLast = (path: string): string => path.split('/').pop()!.toLowerCase();

/**
 * Lowercase names that mark a real path as another tool's rule file or folder, without reading files or depending on capped listings.
 * Exclude Devin's common AGENTS.md name. A /.roo/rules prefix suffices for mode-tree. Fragments also catch .clinerules folders.
 */
export const TOOL_RULE_NAMES = {
  fileNames: RULE_PLACES.filter(place => (place.shape === 'file' || place.shape === 'file-or-tree' || place.shape === 'mode-file') && place.path !== 'AGENTS.md')
    .map(place => lowerLast(place.path)),
  // File name prefixes followed by mode names, such as .roorules-
  filePrefixes: RULE_PLACES.filter(place => place.shape === 'mode-file').map(place => lowerLast(place.path)),
  dirFragments: RULE_PLACES.filter(place => (place.shape === 'tree' || place.shape === 'file-or-tree') && place.path.startsWith('.')).map(place => `/${place.path.toLowerCase()}/`),
  dirPrefixes: RULE_PLACES.filter(place => place.shape === 'mode-tree' && place.path.startsWith('.')).map(place => `/${place.path.toLowerCase()}`),
};

// Enumerate locations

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

const foldPath = (path: string, platform: NodeJS.Platform): string => (platform === 'darwin' || platform === 'win32' ? path.toLowerCase() : path);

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

/** Codes of native rule shapes. */
const SHAPES: readonly RuleShape[] = ['file', 'tree', 'file-or-tree', 'mode-tree', 'mode-file', 'aider'];

/** Location rows in search order: user locations, OneDrive Cline folders on Windows, then project locations (base empty). */
function searchPlaces(input: CollectInput): NativeRulePlace[] {
  const row = (place: RulePlace, base: string): NativeRulePlace => ({
    tool: place.tool, judge: place.judge, shape: SHAPES.indexOf(place.shape), suffix: [...(place.suffix ?? MD)], depth: place.depth ?? 1, base, path: place.path,
  });
  const places: NativeRulePlace[] = [];
  for (const place of RULE_PLACES) {
    if (place.base === 'project' || input.enabled && !input.enabled(place.tool)) continue;
    const base = userBase(place.base, input);
    if (base) places.push(row(place, base));
  }
  if (input.platform === 'win32' && (!input.enabled || input.enabled('cline'))) {
    const doneBases = new Set<string>([foldPath(resolve(input.home), input.platform)]);
    for (const name of ONEDRIVE_ENV) {
      const given = input.env[name]?.trim();
      if (!given || !isAbsolute(given)) continue;
      const key = foldPath(resolve(given), input.platform);
      if (doneBases.has(key)) continue;
      doneBases.add(key);
      places.push(row(CLINE_ONEDRIVE_PLACE, given));
    }
  }
  for (const place of RULE_PLACES) {
    if (place.base === 'project' && (!input.enabled || input.enabled(place.tool))) places.push(row(place, ''));
  }
  return places;
}

/**
 * List and read other tools' rules in the folder, Git root and user locations. Limits are 40 files per tool, depth 3, 2,000 inspected entries and 8 MiB total.
 * Mark files over 256 KiB too-large without reading them. Set more on overflow. Deduplicate paths with user locations taking precedence when the folder is home.
 * The walk and reads run natively and stop to ask for allowed and sensitive judgments. The planner orders project files first.
 */
export async function collectToolRules(input: CollectInput): Promise<NativeRulesStep> {
  const native = migrateNative();
  const flag = new native.PruvCancel();
  const state = native.otRulesNew({
    folder: input.folder, home: input.home, platform: platformCode(input.platform), places: searchPlaces(input), hasAllowed: input.allowed !== undefined,
    fileLimit: RULE_FILE_LIMIT, toolLimit: TOOL_FILES_LIMIT, entryLimit: ENTRY_LIMIT, totalLimit: READ_TOTAL_LIMIT, gitDepth: GIT_ROOT_DEPTH,
  });
  let step = await native.otRulesStep(state, flag, [], []);
  while (!step.done) {
    const allowed = step.paths.map(path => input.allowed === undefined || input.allowed(path));
    const sensitive = step.paths.map((path, at) => allowed[at] === true && step.checks[at] === true && input.sensitive(path));
    step = await native.otRulesStep(state, flag, allowed, sensitive);
  }
  return step;
}
