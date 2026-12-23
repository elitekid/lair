// Migration check for folder skills, commands, subagents and hooks. Count candidates by location and evaluate each engine.
// Use narrow dependencies to list names and read small settings files. Return codes only, excluding bodies, commands, settings values and UI text.
// Counts indicate candidates without guaranteeing activation. Exclude plugin contributions and managed settings.
import type { Dirent } from 'node:fs';
import { lstat, opendir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { EngineImportEngine } from '../../shared/engine-import';
import type { CheckupExtKind, CheckupExtLine, CheckupExtState, CheckupExtVerdict, CheckupExtWhy } from '../../shared/requests/migrate';
import { qwenGlobalDir } from '../engine-import';
import { opencodeConfigDir } from '../mcp-import-sources';
import { withinPath } from '../path-compare';
import { sensitivePath } from '../sensitive-paths';
import { customSkillOffAt, skillsOffFor } from '../skills-off';
import { CLAUDE_SETTINGS_LIMIT, CODEX_TOML_LIMIT, errorCode, HOOKS_JSON_LIMIT, isRecord, keyOf, readLimited } from './checkup-io';
import { EXT_ENGINE_ORDER, EXT_LOCATIONS, type ExtLocation, type ExtShape } from './engine-extension-files';

/** Limits on rows, counts per location and names. */
const LINES_LIMIT = 40;
const COUNT_LIMIT = 200;
const NAMES_LIMIT = 8;
const TREE_DEPTH = 6;
/** Inspection limits per location and per check. */
const SCAN_LIMIT = 2000;
const TOTAL_SCAN_LIMIT = 20000;
/** Read limit for .git worktree pointer files. */
const GITDIR_LIMIT = 64 * 1024;
const SAFE_ENV = ['CLAUDE_CODE_SAFE_MODE', 'CLAUDE_CODE_SIMPLE'] as const;
const KIND_ORDER: Record<CheckupExtKind, number> = { skill: 0, command: 1, agent: 2, hook: 3 };

/** One Claude settings layer (only objects qualify as ok). */
export type SettingsRead = { state: 'ok'; json: Record<string, unknown> } | { state: 'missing' } | { state: 'failed' };

/** Facts extracted from Codex config.toml. */
export interface CodexExtFacts {
  /** Found [[skills.config]], top-level skills.config = or config = in [skills]. */
  skillsConfig: boolean;
  /** Found false for enabled in [agents] or [agents.name], or top-level agents.enabled. */
  agentsOff: boolean;
  /** Found false for hooks in [features] or top-level features.hooks. */
  hooksOff: boolean;
  hooks: { count: number; events: string[] };
}

type TomlMulti = '' | "'''" | '"""';

/**
 * Scan left to right, collecting bare text outside comments and single-line or multiline strings.
 * Replace each string with "". Input and output open track the multiline delimiter at line start and end.
 */
function tomlScan(line: string, open: TomlMulti): { bare: string; open: TomlMulti } {
  let mode = open;
  let bare = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (mode === "'''") {
      if (line.startsWith("'''", i)) { mode = ''; i += 3; } else i += 1;
    } else if (mode === '"""') {
      if (ch === '\\') i += 2;
      else if (line.startsWith('"""', i)) { mode = ''; i += 3; }
      else i += 1;
    } else if (ch === '#') {
      break;
    } else if (line.startsWith("'''", i)) {
      mode = "'''"; bare += '""'; i += 3;
    } else if (line.startsWith('"""', i)) {
      mode = '"""'; bare += '""'; i += 3;
    } else if (ch === '"') {
      bare += '""';
      i += 1;
      while (i < line.length && line[i] !== '"') i += line[i] === '\\' ? 2 : 1;
      i += 1;
    } else if (ch === "'") {
      bare += '""';
      const end = line.indexOf("'", i + 1);
      i = end < 0 ? line.length : end + 1;
    } else {
      bare += ch;
      i += 1;
    }
  }
  return { bare, open: mode };
}

interface TomlHookGroup { nested: number; inline: number }
interface TomlHookState { group?: TomlHookGroup; inline?: { depth: number; brace: number }; total: number }

/** Finish a group by summing handler tables and inline elements, counting zero as one. */
function closeHookGroup(state: TomlHookState): void {
  if (state.group) state.total += (state.group.nested + state.group.inline) || 1;
  delete state.group;
}

/** Scan part of inline hooks = [ ... ], adding top-level elements ({) to the group until the closing bracket. */
function feedInlineHooks(state: TomlHookState, bare: string): void {
  const group = state.group;
  const inline = state.inline;
  if (!group || !inline) { delete state.inline; return; }
  for (const ch of bare) {
    if (ch === '[') inline.depth += 1;
    else if (ch === ']') inline.depth -= 1;
    else if (ch === '{') { if (inline.brace === 0) group.inline += 1; inline.brace += 1; }
    else if (ch === '}') inline.brace -= 1;
  }
  if (inline.depth <= 0) delete state.inline;
}

/** Extract only skill configuration presence, agent and hook disable flags, hook event names and counts from Codex config.toml. */
export function codexExtFacts(text: string): CodexExtFacts {
  let skillsConfig = false;
  let agentsOff = false;
  let hooksOff = false;
  const hookState: TomlHookState = { total: 0 };
  const events = new Set<string>();
  // Current table header, empty at top level.
  let table = '';
  let multi: TomlMulti = '';
  for (const raw of text.split(/\r?\n/)) {
    // Ignore apparent headers and keys inside multiline strings.
    const scan = tomlScan(raw, multi);
    const opened = multi;
    multi = scan.open;
    const bare = scan.bare;
    // Include the closing }] line when counting inline hooks.
    if (hookState.inline) { feedInlineHooks(hookState, bare); continue; }
    // Ignore possible headers after a multiline string closes on this line.
    if (opened !== '') continue;
    if (/^\s*\[\[\s*skills\.config\s*\]\]/.test(bare)) { closeHookGroup(hookState); skillsConfig = true; table = 'skills.config'; continue; }
    const hook = /^\s*\[\[\s*hooks\.([A-Za-z]+)(\.hooks)?\s*\]\]/.exec(bare);
    if (hook) {
      const event = hook[1];
      if (event) events.add(event);
      if (hook[2]) {
        hookState.group ??= { nested: 0, inline: 0 };
        hookState.group.nested += 1;
        table = 'hooks.handler';
      } else {
        closeHookGroup(hookState);
        hookState.group = { nested: 0, inline: 0 };
        table = 'hooks.group';
      }
      continue;
    }
    if (/^\s*\[/.test(bare)) {
      closeHookGroup(hookState);
      const head = /^\s*\[\s*([^[\]]*?)\s*\]\s*$/.exec(bare);
      table = head?.[1] ?? 'other';
      continue;
    }
    if (table === 'hooks.group' && hookState.group) {
      const inlineHooks = /^\s*hooks\s*=(.*)$/.exec(bare);
      if (inlineHooks) {
        hookState.inline = { depth: 0, brace: 0 };
        feedInlineHooks(hookState, inlineHooks[1] ?? '');
      }
    }
    if (table === 'features' && /^\s*hooks\s*=\s*false\s*$/.test(bare)) hooksOff = true;
    if (table === '' && /^\s*features\.hooks\s*=\s*false\s*$/.test(bare)) hooksOff = true;
    if (table === 'skills' && /^\s*config\s*=/.test(bare)) skillsConfig = true;
    if (table === '' && /^\s*skills\.config\s*=/.test(bare)) skillsConfig = true;
    if (/^agents(?:\..+)?$/.test(table) && /^\s*enabled\s*=\s*false\s*$/.test(bare)) agentsOff = true;
    if (table === '' && /^\s*agents\.enabled\s*=\s*false\s*$/.test(bare)) agentsOff = true;
  }
  closeHookGroup(hookState);
  return { skillsConfig, agentsOff, hooksOff, hooks: { count: hookState.total, events: [...events].sort() } };
}

/** Dependencies are limited to environment and data directory values. */
export interface WorkCheckupExtrasDeps {
  env: NodeJS.ProcessEnv;
  dataDir: string;
}

export interface WorkCheckupExtrasInput {
  folder: string;
  /** From the folder through the Git root (folder alone outside Git). */
  repo: readonly string[];
  lineEngines: readonly EngineImportEngine[];
  claudeHome: string;
  codexHome: string;
  /** Cached Claude user settings.json result, absent without Claude on the row. */
  claudeSettings?: SettingsRead;
  /** Cached Codex config.toml result, absent without Codex on the row. */
  codex?: { state: 'ok' | 'missing' | 'failed'; facts?: CodexExtFacts };
}

export interface WorkCheckupExtrasResult {
  extras: CheckupExtLine[];
  extrasMore: number;
}

interface Scan {
  link: boolean;
  problem?: 'unreadable' | 'sensitive';
  count: number;
  more: boolean;
  names: string[];
}

interface ClaudeFacts { allUnknown: boolean; hooksOff: boolean; skillUnknown: boolean; agentUnknown: boolean }

interface Judging {
  claude?: ClaudeFacts;
  codexFailed: boolean;
  codexSkillsConfig: boolean;
  codexAgentsOff: boolean;
  codexHooksOff: boolean;
  skillsOff: ReadonlySet<EngineImportEngine>;
}

interface Candidate {
  loc: ExtLocation;
  index: number;
  path: string;
  dir: string;
  rank: number;
}

type Resolved = { state: CheckupExtState; why?: CheckupExtWhy };

const byName = (a: Dirent, b: Dirent): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const at = (dir: string, rel: string): string => join(dir, ...rel.split('/'));
const samePath = (a: string, b: string): boolean => withinPath(a, b) && withinPath(b, a);
const missingCode = (error: unknown): boolean => errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR';

/** Track inspected entries up to limit per location. Mark partial at the limit or on inaccessible subtrees. */
interface ScanBudget { used: number; limit: number; partial: boolean }

/** Check for a regular file. Access errors other than absence may hide entries, so mark partial. */
const isFileAt = async (path: string, budget: ScanBudget): Promise<boolean> => {
  try { return (await stat(path)).isFile(); } catch (error) {
    if (!missingCode(error)) budget.partial = true;
    return false;
  }
};

/** Read direct children with opendir. Stop and mark partial at the budget. for await closes the directory. Sort after collection. */
async function listDir(dir: string, budget: ScanBudget): Promise<Dirent[]> {
  const items: Dirent[] = [];
  for await (const item of await opendir(dir)) {
    if (budget.used >= budget.limit) { budget.partial = true; break; }
    budget.used += 1;
    items.push(item);
  }
  return items.sort(byName);
}

/** Count direct folders or links containing a regular SKILL.md as skills by folder name. Stop one past the cap. */
async function skillDirs(root: string, budget: ScanBudget): Promise<string[]> {
  const items = await listDir(root, budget);
  const out: string[] = [];
  for (const item of items) {
    if (out.length > COUNT_LIMIT) break;
    if (!item.isDirectory() && !item.isSymbolicLink()) continue;
    if (await isFileAt(join(root, item.name, 'SKILL.md'), budget)) out.push(item.name);
  }
  return out;
}

/** Find matching extensions through depthMax. Skip linked subfolders and count file links only to regular files. Strip extensions from relative names. */
async function treeFiles(root: string, ext: RegExp, depthMax: number, budget: ScanBudget): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string, prefix: string, depth: number): Promise<void> {
    let items: Dirent[];
    try { items = await listDir(dir, budget); } catch (error) { if (dir === root) throw error; budget.partial = true; return; }
    for (const item of items) {
      if (out.length > COUNT_LIMIT) return;
      if (item.isDirectory()) {
        // At depthMax 1 the engine also skips subfolders, so coverage is complete.
        if (depth < depthMax) await walk(join(dir, item.name), `${prefix}${item.name}/`, depth + 1);
        else if (depthMax > 1) budget.partial = true;
      } else if ((item.isFile() || item.isSymbolicLink()) && ext.test(item.name) && await isFileAt(join(dir, item.name), budget)) {
        out.push(`${prefix}${item.name.replace(ext, '')}`);
      }
    }
  }
  await walk(root, '', 1);
  return out;
}

/** Cap names and keep a leading sample. Return undefined if empty. */
function packNames(found: string[]): Omit<Scan, 'link'> | undefined {
  if (found.length === 0) return undefined;
  const sorted = [...found].sort();
  return { count: Math.min(sorted.length, COUNT_LIMIT), more: sorted.length > COUNT_LIMIT, names: sorted.slice(0, NAMES_LIMIT) };
}

/** Count hooks[event][].hooks[] and collect event names without inspecting commands, matcher or env. */
function hooksOfJson(json: unknown): { count: number; events: string[] } {
  const hooks = isRecord(json) ? json.hooks : undefined;
  let count = 0;
  const events: string[] = [];
  if (!isRecord(hooks)) return { count, events };
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    let own = 0;
    for (const group of groups) if (isRecord(group) && Array.isArray(group.hooks)) own += group.hooks.length;
    if (own > 0) { count += own; events.push(event); }
  }
  return { count, events };
}

function packHooks(hooks: { count: number; events: string[] }): Omit<Scan, 'link'> | undefined {
  if (hooks.count <= 0) return undefined;
  return { count: Math.min(hooks.count, COUNT_LIMIT), more: hooks.count > COUNT_LIMIT, names: [...new Set(hooks.events)].sort().slice(0, NAMES_LIMIT) };
}

const DIR_SHAPES: readonly ExtShape[] = ['skill-dirs', 'md-tree', 'md-flat', 'toml-flat', 'json-flat'];

function verdictOf(engines: Array<{ state: CheckupExtState }>): CheckupExtVerdict {
  const reads = engines.filter(item => item.state === 'reads').length;
  if (reads > 0) return reads === engines.length ? 'used' : 'only';
  if (engines.some(item => item.state === 'off')) return 'off';
  if (engines.some(item => item.state === 'unknown')) return 'unknown';
  return 'unread';
}

export function createWorkCheckupExtras(deps: WorkCheckupExtrasDeps) {
  // Briefly reuse the sensitive location list for display checks only, independent of body access.
  const sensitive = (real: string): boolean => sensitivePath(real, { home: homedir(), dataDir: deps.dataDir, reuse: true });

  async function build(input: WorkCheckupExtrasInput): Promise<WorkCheckupExtrasResult> {
    const home = homedir();
    // Use the OpenCode config resolver shared with rule and MCP checks, defined in mcp-import-sources.ts.
    const opencodeConfig = opencodeConfigDir(deps.env, home);
    const qwenHome = qwenGlobalDir(deps.env, home);
    const homes = [input.claudeHome, input.codexHome, join(home, '.grok'), opencodeConfig, qwenHome];
    const baseOf = (loc: ExtLocation): string => (loc.base === 'claude-home' ? input.claudeHome : loc.base === 'codex-home' ? input.codexHome : loc.base === 'opencode-config' ? opencodeConfig : loc.base === 'qwen-home' ? qwenHome : home);
    const userPaths = EXT_LOCATIONS.filter(loc => loc.scope === 'user').map(loc => at(baseOf(loc), loc.rel));

    /** Is the real path inside Claude home, Codex home, ~/.grok or the OpenCode config folder? */
    async function inEngineHome(real: string): Promise<boolean> {
      for (const dir of homes) {
        if (withinPath(dir, real)) return true;
        try { if (withinPath(await realpath(dir), real)) return true; } catch { /* This home is absent. */ }
      }
      return false;
    }

    // Evaluate each location once.
    const blockedMemo = new Map<string, Promise<boolean>>();
    /** Return true for sensitive real paths after resolving intermediate links, except inside engine homes. Missing paths return false. */
    function blocked(path: string): Promise<boolean> {
      const cached = blockedMemo.get(path);
      if (cached) return cached;
      const task = (async (): Promise<boolean> => {
        try {
          const real = await realpath(path);
          return sensitive(real) && !(await inEngineHome(real));
        } catch { return false; }
      })();
      blockedMemo.set(path, task);
      return task;
    }

    /** Folders for Claude .claude/settings.local.json in priority order. Return failed if indeterminate. */
    async function localDirsOf(): Promise<{ dirs: string[]; failed: boolean }> {
      const only = { dirs: [input.folder], failed: false };
      const failed = { dirs: [input.folder], failed: true };
      const root = input.repo[input.repo.length - 1] ?? input.folder;
      if (process.platform === 'win32' || samePath(root, home)) return only;
      let info;
      try { info = await lstat(join(root, '.git')); } catch (error) { return missingCode(error) ? only : failed; }
      if (!info.isFile()) return samePath(root, input.folder) ? only : { dirs: [root, input.folder], failed: false };
      // Worktree .git first line uses gitdir: <main>/.git/worktrees/<name>.
      const read = await readLimited(join(root, '.git'), GITDIR_LIMIT);
      if (read.state !== 'ok') return failed;
      const match = /^gitdir:\s*(.+?)\s*$/.exec(read.text.split(/\r?\n/, 1)[0] ?? '');
      if (!match?.[1]) return failed;
      const gitdir = resolve(root, match[1]);
      const worktrees = dirname(gitdir);
      if (basename(worktrees) !== 'worktrees' || basename(dirname(worktrees)) !== '.git') return failed;
      const main = dirname(dirname(worktrees));
      return samePath(main, home) || samePath(main, input.folder) ? only : { dirs: [main, input.folder], failed: false };
    }

    // Read settings files once per check.
    const settingsMemo = new Map<string, Promise<SettingsRead>>();
    const userSettingsPath = at(input.claudeHome, 'settings.json');
    // Apply the same checks to cached rule results. Mark blocked layers failed.
    if (input.claudeSettings) {
      const userRead: SettingsRead = (await blocked(userSettingsPath)) ? { state: 'failed' } : input.claudeSettings;
      settingsMemo.set(userSettingsPath, Promise.resolve(userRead));
    }
    function settingsAt(path: string): Promise<SettingsRead> {
      const cached = settingsMemo.get(path);
      if (cached) return cached;
      const task = (async (): Promise<SettingsRead> => {
        if (await blocked(path)) return { state: 'failed' };
        const read = await readLimited(path, CLAUDE_SETTINGS_LIMIT);
        if (read.state === 'missing') return { state: 'missing' };
        if (read.state !== 'ok') return { state: 'failed' };
        try {
          const json: unknown = JSON.parse(read.text);
          return isRecord(json) ? { state: 'ok', json } : { state: 'failed' };
        } catch { return { state: 'failed' }; }
      })();
      settingsMemo.set(path, task);
      return task;
    }

    const denyHas = (json: Record<string, unknown>, name: string): boolean => {
      const permissions = json.permissions;
      if (!isRecord(permissions) || !Array.isArray(permissions.deny)) return false;
      return permissions.deny.some(value => typeof value === 'string' && (value === name || value.startsWith(`${name}(`)));
    };

    const local = await localDirsOf();

    /** Apply Claude settings in local, project, user priority order. Earlier local entries take precedence. */
    async function claudeFactsOf(): Promise<ClaudeFacts> {
      const facts: ClaudeFacts = { allUnknown: false, hooksOff: false, skillUnknown: false, agentUnknown: false };
      if (SAFE_ENV.some(key => (deps.env[key] ?? '') !== '')) facts.allUnknown = true;
      if (local.failed) facts.allUnknown = true;
      const layers: SettingsRead[] = [
        ...await Promise.all(local.dirs.map(dir => settingsAt(at(dir, '.claude/settings.local.json')))),
        await settingsAt(at(input.folder, '.claude/settings.json')),
        await settingsAt(userSettingsPath),
      ];
      let hooksDecided = false;
      for (const layer of layers) {
        if (layer.state === 'failed') { facts.allUnknown = true; continue; }
        if (layer.state !== 'ok') continue;
        const json = layer.json;
        if (!hooksDecided && typeof json.disableAllHooks === 'boolean') { facts.hooksOff = json.disableAllHooks; hooksDecided = true; }
        if (isRecord(json.skillOverrides) && Object.keys(json.skillOverrides).length > 0) facts.skillUnknown = true;
        if (denyHas(json, 'Skill')) facts.skillUnknown = true;
        if (denyHas(json, 'Agent') || denyHas(json, 'Task')) facts.agentUnknown = true;
      }
      return facts;
    }

    const lineEngines = [...input.lineEngines].sort((a, b) => EXT_ENGINE_ORDER[a] - EXT_ENGINE_ORDER[b]);
    // Share one project Codex config.toml read per check between hook counts and verdicts.
    type CodexRead = NonNullable<WorkCheckupExtrasInput['codex']>;
    const codexProjectMemo = new Map<string, Promise<CodexRead>>();
    function codexProjectAt(path: string): Promise<CodexRead> {
      const cached = codexProjectMemo.get(path);
      if (cached) return cached;
      const task = (async (): Promise<CodexRead> => {
        if (await blocked(path)) return { state: 'failed' };
        const read = await readLimited(path, CODEX_TOML_LIMIT);
        if (read.state !== 'ok') return { state: read.state };
        return { state: 'ok', facts: codexExtFacts(read.text) };
      })();
      codexProjectMemo.set(path, task);
      return task;
    }

    let projectSkillsConfig = false;
    let projectAgentsOff = false;
    if (lineEngines.includes('codex')) {
      const paths = input.repo
        .map(dir => at(dir, '.codex/config.toml'))
        .filter(path => !userPaths.some(user => samePath(user, path)) && !homes.some(dirHome => withinPath(dirHome, path)));
      for (const read of await Promise.all(paths.map(codexProjectAt))) {
        if (read.facts?.skillsConfig) projectSkillsConfig = true;
        if (read.facts?.agentsOff) projectAgentsOff = true;
        // Unreadable files may contain skill or agent settings, so report unknown.
        if (read.state === 'failed') { projectSkillsConfig = true; projectAgentsOff = true; }
      }
    }

    // Also check user Codex settings for sensitivity. Mark blocked reads failed.
    const userCodex: WorkCheckupExtrasInput['codex'] = input.codex && (await blocked(at(input.codexHome, 'config.toml')))
      ? { state: 'failed' }
      : input.codex;

    const judging: Judging = {
      ...(lineEngines.includes('claude') ? { claude: await claudeFactsOf() } : {}),
      codexFailed: userCodex?.state === 'failed',
      codexSkillsConfig: userCodex?.facts?.skillsConfig === true || projectSkillsConfig,
      codexAgentsOff: userCodex?.facts?.agentsOff === true || projectAgentsOff,
      codexHooksOff: userCodex?.facts?.hooksOff === true,
      // The app supports disabling skills only for Claude, Codex and Grok. Exclude OpenCode and Qwen.
      skillsOff: new Set(lineEngines.filter(engine => (engine === 'claude' || engine === 'codex' || engine === 'grok') && (skillsOffFor(engine).length > 0 || (engine !== 'grok' && customSkillOffAt(engine, input.folder))))),
    };

    const problemScan = (link: boolean, problem: 'unreadable' | 'sensitive'): Scan => ({ link, problem, count: 0, more: false, names: [] });

    /** Count one location, adding inspected entries to budget. Return undefined for missing locations or no candidates. */
    async function scanAt(cand: Candidate, budget: ScanBudget): Promise<Scan | undefined> {
      const { loc, path } = cand;
      let info;
      try { info = await lstat(path); } catch (error) { return missingCode(error) ? undefined : problemScan(false, 'unreadable'); }
      const link = info.isSymbolicLink();
      // Resolve all intermediate links before evaluating the actual location.
      if (await blocked(path)) return problemScan(link, 'sensitive');
      let target = info;
      if (link) {
        try { target = await stat(path); } catch (error) { return missingCode(error) ? undefined : problemScan(true, 'unreadable'); }
      }
      const wantDir = DIR_SHAPES.includes(loc.shape);
      if (wantDir ? !target.isDirectory() : !target.isFile()) return undefined;
      try {
        let packed: Omit<Scan, 'link'> | undefined;
        switch (loc.shape) {
          case 'skill-dirs': packed = packNames(await skillDirs(path, budget)); break;
          case 'md-tree': packed = packNames(await treeFiles(path, /\.md$/i, TREE_DEPTH, budget)); break;
          case 'md-flat': packed = packNames(await treeFiles(path, /\.md$/i, 1, budget)); break;
          case 'toml-flat': packed = packNames(await treeFiles(path, /\.toml$/i, 1, budget)); break;
          case 'json-flat': packed = packNames(await treeFiles(path, /\.json$/i, 1, budget)); break;
          case 'claude-settings': {
            const read = await settingsAt(path);
            if (read.state === 'missing') return undefined;
            if (read.state === 'failed') return problemScan(link, 'unreadable');
            packed = packHooks(hooksOfJson(read.json));
            break;
          }
          case 'codex-hooks-json': {
            const read = await readLimited(path, HOOKS_JSON_LIMIT);
            if (read.state === 'missing') return undefined;
            if (read.state === 'failed') return problemScan(link, 'unreadable');
            packed = packHooks(hooksOfJson(JSON.parse(read.text)));
            break;
          }
          case 'codex-config': {
            const userConfig = loc.scope === 'user' ? userCodex : undefined;
            if (userConfig) {
              if (userConfig.state === 'missing') return undefined;
              if (userConfig.state === 'failed' || !userConfig.facts) return problemScan(link, 'unreadable');
              packed = packHooks(userConfig.facts.hooks);
              break;
            }
            const read = await codexProjectAt(path);
            if (read.state === 'missing') return undefined;
            if (read.state === 'failed' || !read.facts) return problemScan(link, 'unreadable');
            packed = packHooks(read.facts.hooks);
            break;
          }
        }
        // Limits or inaccessible subtrees may hide candidates. Treat an empty result in that case as unreadable.
        if (packed) return { link, ...packed, more: packed.more || budget.partial };
        return budget.partial ? problemScan(link, 'unreadable') : undefined;
      } catch (error) { return missingCode(error) ? undefined : problemScan(link, 'unreadable'); }
    }

    /** Override the engine's table verdict with any relevant settings. */
    function resolveFor(engine: EngineImportEngine, loc: ExtLocation, parentDir: boolean): Resolved {
      const reader = loc.readers[engine];
      if (!reader) return { state: 'unread' };
      let state: Resolved = parentDir && reader.parent
        ? { state: reader.parent.state, why: reader.parent.why }
        : { state: reader.state, ...(reader.why ? { why: reader.why } : {}) };
      const unknownSettings: Resolved = { state: 'unknown', why: 'settings' };
      if (state.state === 'reads') {
        if (engine === 'claude' && judging.claude) {
          if (judging.claude.allUnknown) state = unknownSettings;
          else if (loc.kind === 'hook' && judging.claude.hooksOff) state = { state: 'off' };
          else if ((loc.kind === 'skill' || loc.kind === 'command') && judging.claude.skillUnknown) state = unknownSettings;
          else if (loc.kind === 'agent' && judging.claude.agentUnknown) state = unknownSettings;
        }
        if (engine === 'codex' && state.state === 'reads') {
          if (judging.codexFailed) state = unknownSettings;
          else if (loc.kind === 'skill' && judging.codexSkillsConfig) state = unknownSettings;
          else if (loc.kind === 'agent' && judging.codexAgentsOff) state = unknownSettings;
        }
        if (state.state === 'reads' && loc.kind === 'skill' && judging.skillsOff.has(engine)) state = unknownSettings;
      }
      if (engine === 'codex' && loc.kind === 'hook' && judging.codexHooksOff && state.state === 'unknown' && state.why === 'trust') state = { state: 'off' };
      return state;
    }

    const displayOf = (cand: Candidate): { display: string; above: boolean } => {
      if (cand.loc.scope === 'user') {
        const part = relative(home, cand.path);
        const inside = part && part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part);
        return { display: inside ? `~/${part.split(sep).join('/')}` : cand.path, above: false };
      }
      const display = relative(input.folder, cand.path).split(sep).join('/');
      return { display, above: display.split('/')[0] === '..' };
    };

    const candidates: Candidate[] = [];
    EXT_LOCATIONS.forEach((loc, index) => {
      if (loc.scope === 'user') {
        // Check only user locations read by engines on the row.
        if (!lineEngines.some(engine => loc.readers[engine])) return;
        const path = at(baseOf(loc), loc.rel);
        // Merge user locations resolving to one folder into a row combining reader verdicts, e.g. ~/.claude/skills with default Claude home.
        const twin = candidates.find(item => item.loc.scope === 'user' && item.loc.kind === loc.kind && item.loc.shape === loc.shape && samePath(item.path, path));
        if (twin) { twin.loc = { ...twin.loc, readers: { ...loc.readers, ...twin.loc.readers } }; return; }
        candidates.push({ loc, index, path, dir: baseOf(loc), rank: 0 });
        return;
      }
      const dirs = loc.walk === 'repo' ? input.repo : loc.walk === 'claude-local' ? local.dirs : input.repo.slice(0, 1);
      for (const dir of dirs) {
        const path = at(dir, loc.rel);
        // Count paths matching user locations or inside engine homes only under user scope.
        if (userPaths.some(user => samePath(user, path)) || homes.some(dirHome => withinPath(dirHome, path))) continue;
        const rank = input.repo.indexOf(dir);
        candidates.push({ loc, index, path, dir, rank: rank < 0 ? input.repo.length : rank });
      }
    });
    candidates.sort((a, b) => (
      KIND_ORDER[a.loc.kind] - KIND_ORDER[b.loc.kind]
      || (a.loc.scope === b.loc.scope ? 0 : a.loc.scope === 'project' ? -1 : 1)
      || a.rank - b.rank
      || a.index - b.index
    ));

    const lines: CheckupExtLine[] = [];
    // Once the overall inspection budget runs out, count remaining candidate locations without visiting them.
    let totalLeft = TOTAL_SCAN_LIMIT;
    let skipped = 0;
    for (const [position, cand] of candidates.entries()) {
      if (totalLeft <= 0) { skipped = candidates.length - position; break; }
      const budget: ScanBudget = { used: 0, limit: Math.min(SCAN_LIMIT, totalLeft), partial: false };
      const scan = await scanAt(cand, budget);
      totalLeft -= budget.used;
      if (!scan) continue;
      const parentDir = cand.loc.scope === 'project' && cand.dir !== input.folder;
      const engines = lineEngines.map(engine => {
        const resolved: Resolved = scan.problem
          ? (cand.loc.readers[engine] ? { state: 'unknown' } : { state: 'unread' })
          : resolveFor(engine, cand.loc, parentDir);
        return resolved.why ? { engine, state: resolved.state, why: resolved.why } : { engine, state: resolved.state };
      });
      const shown = displayOf(cand);
      lines.push({
        key: keyOf(`${cand.loc.kind}:${cand.path}`),
        kind: cand.loc.kind,
        scope: cand.loc.scope,
        path: cand.path,
        display: shown.display,
        ...(shown.above ? { above: true as const } : {}),
        ...(scan.link ? { link: true as const } : {}),
        count: scan.count,
        ...(scan.more ? { countMore: true as const } : {}),
        names: scan.names,
        ...(scan.problem ? { problem: scan.problem } : {}),
        ...(cand.loc.accountBound ? { accountBound: cand.loc.accountBound } : {}),
        verdict: verdictOf(engines),
        engines,
      });
    }
    return { extras: lines.slice(0, LINES_LIMIT), extrasMore: Math.max(0, lines.length - LINES_LIMIT) + skipped };
  }

  return { build };
}

export type WorkCheckupExtras = ReturnType<typeof createWorkCheckupExtras>;
