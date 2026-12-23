// Check rule files and personal MCP status for a scan row's folder during migration.
// Use narrow dependencies and lstat for file checks. rule() reads individual bodies. Return codes only without running git or producing UI text.
// Verdicts reflect documented behavior in engine-rule-files.ts and current settings. Actual model compliance may vary.
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { EngineId } from '../../shared/core-types';
import type { EngineImportEngine } from '../../shared/engine-import';
import { MCP_SOURCES, type McpServerConfig } from '../../shared/mcp-types';
import type {
  CheckupEngineFileState, CheckupEngineRules, CheckupFileVerdict, CheckupFolderProblem, CheckupMcpLine, CheckupMcpOther, CheckupMemoryMove, CheckupRuleFile, CheckupRuleMove, MigrateCheckupView, MigrateRuleView, WorkScanRow,
} from '../../shared/requests/migrate';
import { importSources, type ImportSourceDeps, qwenGlobalDir } from '../engine-import';
import { readRuleChunkAt, TEXT_LIMIT } from '../files';
import { claudeUserFile, codexTableNames } from '../mcp-registry';
import { opencodeConfigDir, readMcpSourceFiles } from '../mcp-import-sources';
import { withinPath } from '../path-compare';
import { sensitivePath } from '../sensitive-paths';
import { CLAUDE_SETTINGS_LIMIT, CODEX_TOML_LIMIT, errorCode, isRecord, keyOf, readLimited } from './checkup-io';
import { ENGINE_RULE_FILES, type EngineRuleFiles } from './engine-rule-files';
import { RULE_FILE_LIMIT } from './other-tool-rules';
import { hasAgentsLink } from './rule-targets';
import { codexExtFacts, createWorkCheckupExtras, type CodexExtFacts, type SettingsRead } from './work-checkup-extras';

/** File limit per check row. */
const FILES_LIMIT = 40;
/** File and recursion limits per rule folder. */
const RULE_FOLDER_FILES = 30;
const RULE_FOLDER_DEPTH = 3;
/** Bytes per body chunk. */
const RULE_CHUNK = 16 * 1024;
/** Maximum ancestor levels. */
const WALK_LIMIT = 64;
const CLAUDE_JSON_LIMIT = 16 * 1024 * 1024;
const MCP_JSON_LIMIT = 16 * 1024 * 1024;
/** Built-in plugin ID controlling Claude's AGENTS.md loading. */
const AGENTS_MD_PLUGINS = ['cc-plugin-agents-md@builtin', 'agents-md@builtin'] as const;
const AGENTS_MD_DEFAULT = 'claude-md-or-agents-md';
const AGENTS_MD_MANAGED_ONLY = 'managed-only';

/** Dependencies for row lookup, source listing and personal MCP switches. */
export interface WorkCheckupDeps extends ImportSourceDeps {
  /** Look up a row by scan and row IDs, returning undefined if absent. */
  lineOf(scanId: string, rowId: string): WorkScanRow | undefined;
  settings(): { claudeUserMcp?: boolean; codexUserMcp?: boolean };
  /** Lair MCP servers used to count previous imports. */
  mcpServers(): readonly McpServerConfig[];
  /** Call work-rules.ts once on expansion. Return undefined without candidates. Summary errors leave the check intact. */
  rulesMove?(line: WorkScanRow, facts: CheckupRulesFacts): Promise<CheckupRuleMove | undefined>;
  /** Call work-memory.ts once on expansion. Return undefined without importable or active memories. Summary errors leave the check intact. */
  memoryMove?(line: WorkScanRow): Promise<CheckupMemoryMove | undefined>;
}

/** Local rule file presence includes broken links. */
export interface CheckupFolderFiles { agents: boolean; override: boolean; claude: boolean; claudeNested: boolean; qwen?: boolean; /** Claude reads CLAUDE.local.md but migration never writes it. */ claudeLocal?: boolean; /** OpenCode ancestor lookup through the Git root excludes this folder. Prefer agents for AGENTS.md, then claude for CLAUDE.md. */ opencodeAbove?: 'agents' | 'claude' }

/**
 * work-rules.ts uses these check results to classify migration candidates. Evaluate once as in the check and retain no text.
 * engines matches per-engine row verdicts. agentsClaude reports whether Claude reads local AGENTS.md (reads when a Claude import was found).
 */
export interface CheckupRulesFacts {
  folder: string;
  folderProblem?: CheckupFolderProblem;
  lineEngines: EngineImportEngine[];
  claudeMode: ClaudeRulesMode;
  has: CheckupFolderFiles;
  /** An ancestor contains CLAUDE.md or .claude/CLAUDE.md. */
  claudeAbove: boolean;
  /** Local Claude rules import AGENTS.md. */
  linked: boolean;
  agentsClaude?: CheckupEngineFileState;
  engines: CheckupEngineRules[];
  /** Ancestor bytes in Codex's sum of first files from the Git root. */
  codexAbove: number;
}

/** One other-tool MCP file result from readMcpSourceFiles. */
type McpSourceFile = Awaited<ReturnType<typeof readMcpSourceFiles>>[number];

/** Server names per row. */
const MCP_NAMES_LIMIT = 8;

type FileState = CheckupEngineFileState;
type EngineStates = Array<{ engine: EngineImportEngine; state: FileState }>;

/** One candidate file. Collect names sharing dev:ino in the same folder in rels, first seen first. */
interface Entry {
  scope: 'project' | 'user';
  path: string;
  dir: string;
  rels: string[];
  /** Rule directory name from the table for files inside one. */
  folder?: string;
  link: boolean;
  size?: number;
  problem?: 'broken' | 'too-large';
  id?: string;
  /** Personal rules with home and per-engine reader status. Two engines can read one file. */
  homeDir?: string;
  userStates?: Map<EngineImportEngine, FileState>;
}

interface Probe { link: boolean; size?: number; problem?: 'broken' | 'too-large'; id?: string }

interface Collected {
  problem?: CheckupFolderProblem;
  chain: string[];
  /** Folder and Git root (folder alone outside Git). */
  near: string[];
  /** Folders from here through the Git root (folder alone outside Git). */
  repo: string[];
  dirsOf: Map<EngineId, string[]>;
  project: Entry[];
}

export type ClaudeRulesMode = 'default' | 'changed' | 'all-unknown';
interface CodexConfig {
  state: 'ok' | 'missing' | 'failed';
  servers: number;
  fallbackNames: boolean;
  maxBytes: boolean;
  /** Facts passed to extension checks without retaining text. */
  facts?: CodexExtFacts;
}

/** Describe regular files or regular link targets. Return undefined for directories, missing paths and special files. */
async function probe(path: string): Promise<Probe | undefined> {
  let info;
  try { info = await lstat(path, { bigint: true }); } catch { return undefined; }
  const link = info.isSymbolicLink();
  const id = info.ino === 0n ? undefined : `${info.dev}:${info.ino}`;
  let target = info;
  if (link) {
    try { target = await stat(path, { bigint: true }); } catch { return { link, problem: 'broken', ...(id ? { id } : {}) }; }
    if (target.isDirectory()) return undefined;
  }
  if (!target.isFile()) return undefined;
  const size = Number(target.size);
  return { link, size, ...(size > TEXT_LIMIT ? { problem: 'too-large' as const } : {}), ...(id ? { id } : {}) };
}

/** List up to 30 .md files in a rule folder through depth 3. Skip linked directories. */
export async function ruleFolderFiles(folder: string): Promise<Array<{ path: string; rel: string }>> {
  const out: Array<{ path: string; rel: string }> = [];
  try { if (!(await lstat(folder)).isDirectory()) return out; } catch { return out; }
  async function walk(dir: string, prefix: string, depth: number): Promise<void> {
    let items;
    try { items = await readdir(dir, { withFileTypes: true }); } catch { return; }
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of items) {
      if (out.length >= RULE_FOLDER_FILES) return;
      if (item.isDirectory()) { if (depth < RULE_FOLDER_DEPTH) await walk(join(dir, item.name), `${prefix}${item.name}/`, depth + 1); }
      else if ((item.isFile() || item.isSymbolicLink()) && /\.md$/i.test(item.name)) out.push({ path: join(dir, item.name), rel: `${prefix}${item.name}` });
    }
  }
  await walk(folder, '', 1);
  return out;
}

const underFolder = (dir: string, rel: string): string => join(dir, ...rel.split('/'));

function addTo(map: Map<string, string[]>, dir: string, items: readonly string[]): void {
  const list = map.get(dir) ?? [];
  for (const item of items) if (!list.includes(item)) list.push(item);
  map.set(dir, list);
}

/** Append a name for matching folder and dev:ino, otherwise add a candidate. */
function mergeEntry(entries: Entry[], base: Pick<Entry, 'dir' | 'folder'>, rel: string, path: string, found: Probe): void {
  const same = found.id === undefined ? undefined : entries.find(item => item.dir === base.dir && item.id === found.id && item.folder === base.folder);
  if (same) { if (!same.rels.includes(rel)) same.rels.push(rel); return; }
  entries.push({
    scope: 'project', path, dir: base.dir, rels: [rel], ...(base.folder ? { folder: base.folder } : {}), link: found.link,
    ...(found.size !== undefined ? { size: found.size } : {}), ...(found.problem ? { problem: found.problem } : {}), ...(found.id ? { id: found.id } : {}),
  });
}

function verdictOf(states: EngineStates): CheckupFileVerdict {
  const ok = states.filter(item => item.state === 'reads' || item.state === 'default').length;
  if (ok > 0) return ok === states.length ? 'used' : 'only';
  if (states.some(item => item.state === 'shadowed')) return 'shadowed';
  if (states.some(item => item.state === 'unknown')) return 'unknown';
  return 'unread';
}

export function createWorkCheckup(deps: WorkCheckupDeps) {
  // Cache only parsed Claude user setting names without values. Reuse while modification time and size match.
  let claudeCache: { path: string; mtimeMs: number; size: number; user: string[]; projects: Map<string, string[]> } | undefined;

  const extrasOf = createWorkCheckupExtras({ env: deps.env, dataDir: deps.dataDir });
  const claudeHome = (): string => deps.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude');
  const codexHome = (): string => deps.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
  const sensitive = (real: string, reuse = false): boolean => sensitivePath(real, { home: homedir(), dataDir: deps.dataDir, ...(reuse ? { reuse: true } : {}) });
  const underEngineHome = (path: string): boolean => withinPath(claudeHome(), path) || withinPath(codexHome(), path);

  async function checkFolder(folder: string): Promise<CheckupFolderProblem | undefined> {
    if (!isAbsolute(folder)) return 'missing';
    try {
      if (!(await stat(folder)).isDirectory()) return 'missing';
      // Briefly reuse the sensitive location list for folder display checks.
      return sensitive(await realpath(folder), true) ? 'sensitive' : undefined;
    } catch (error) { return errorCode(error) === 'ENOENT' ? 'missing' : 'unreadable'; }
  }

  /** Ancestor chain starting here and Git root index (-1 if absent). Accept .git directories and files. */
  async function climb(folder: string): Promise<{ chain: string[]; gitIndex: number }> {
    const chain: string[] = [];
    let gitIndex = -1;
    let dir = folder;
    for (let step = 0; step < WALK_LIMIT; step += 1) {
      chain.push(dir);
      if (gitIndex < 0) { try { await lstat(join(dir, '.git')); gitIndex = chain.length - 1; } catch { /* This folder is outside the set of repository roots. */ } }
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
    return { chain, gitIndex };
  }

  const scopeDirs = (table: EngineRuleFiles, chain: string[], gitIndex: number): string[] => {
    if (table.walk === 'root') return chain;
    if (table.walk === 'git') return chain.slice(0, (gitIndex < 0 ? 0 : gitIndex) + 1);
    return chain.slice(0, 1);
  };

  async function collect(line: WorkScanRow): Promise<Collected> {
    const empty: Collected = { chain: [], near: [], repo: [], dirsOf: new Map(), project: [] };
    const problem = await checkFolder(line.folder);
    if (problem) return { ...empty, problem };
    const { chain, gitIndex } = await climb(line.folder);
    const near = gitIndex > 0 ? [chain[0], chain[gitIndex]] : chain.slice(0, 1);
    const repo = chain.slice(0, (gitIndex < 0 ? 0 : gitIndex) + 1);
    const lineEngines: EngineId[] = line.engines.map(item => item.engine);
    const others = (Object.keys(ENGINE_RULE_FILES) as EngineId[]).filter(engine => !lineEngines.includes(engine));
    const dirsOf = new Map<EngineId, string[]>();
    const relsAt = new Map<string, string[]>();
    const foldersAt = new Map<string, string[]>();
    for (const engine of [...lineEngines, ...others]) {
      const table = ENGINE_RULE_FILES[engine];
      // For engines absent from the row, search only the folder and Git root.
      const dirs = lineEngines.includes(engine) ? scopeDirs(table, chain, gitIndex) : near;
      dirsOf.set(engine, dirs);
      for (const dir of dirs) addTo(relsAt, dir, [...table.files, ...table.fallback]);
      for (const dir of near) addTo(foldersAt, dir, table.ruleFolders);
    }
    const project: Entry[] = [];
    for (const dir of chain) {
      const rels = relsAt.get(dir) ?? [];
      const found = await Promise.all(rels.map(rel => probe(underFolder(dir, rel))));
      // Treat ~/.claude/CLAUDE.md found during ascent as a user rule. Per documentation it does not shadow AGENTS.md.
      rels.forEach((rel, index) => { const item = found[index]; if (item && !underEngineHome(underFolder(dir, rel))) mergeEntry(project, { dir }, rel, underFolder(dir, rel), item); });
      for (const folder of foldersAt.get(dir) ?? []) {
        if (underEngineHome(underFolder(dir, folder))) continue;
        for (const item of await ruleFolderFiles(underFolder(dir, folder))) {
          const found = await probe(item.path);
          if (found) mergeEntry(project, { dir, folder }, `${folder}/${item.rel}`, item.path, found);
        }
      }
    }
    return { chain, near, repo, dirsOf, project };
  }

  /** Personal rules for row engines only, including Claude home CLAUDE.md and rules, and Codex home AGENTS.override.md and AGENTS.md. */
  async function collectUser(lineEngines: readonly EngineImportEngine[], claudeMode: ClaudeRulesMode): Promise<Entry[]> {
    const out: Entry[] = [];
    const push = (engine: EngineImportEngine, homeDir: string, path: string, rel: string, found: Probe, state: FileState, folder?: string): void => {
      // If another engine already listed this path or dev:ino, append only this engine's status.
      const same = out.find(item => !item.userStates?.has(engine) && (item.path === path || (item.id !== undefined && item.id === found.id)));
      if (same) { same.userStates?.set(engine, state); return; }
      out.push({
        scope: 'user', path, dir: homeDir, rels: [rel], ...(folder ? { folder } : {}), link: found.link,
        ...(found.size !== undefined ? { size: found.size } : {}), ...(found.problem ? { problem: found.problem } : {}), ...(found.id ? { id: found.id } : {}),
        homeDir, userStates: new Map<EngineImportEngine, FileState>([[engine, state]]),
      });
    };
    for (const engine of lineEngines) {
      const home = engine === 'claude' ? claudeHome() : engine === 'codex' ? codexHome() : engine === 'opencode' ? opencodeConfigDir(deps.env, homedir()) : engine === 'qwen' ? qwenGlobalDir(deps.env, homedir()) : undefined;
      const table = ENGINE_RULE_FILES[engine].home;
      if (!home || !table) continue;
      // Unreadable or managed-only Claude settings leave personal rule loading uncertain.
      const reading: FileState = engine === 'claude' && claudeMode === 'all-unknown' ? 'unknown' : 'reads';
      let taken = false;
      let configFile = false;
      for (const file of table.files) {
        const path = underFolder(home, file);
        const found = await probe(path);
        if (!found) continue;
        configFile = true;
        if (found.problem === 'broken') { push(engine, home, path, file, found, 'unread'); continue; }
        // Engines taking only the first file skip zero-byte files.
        if (table.pick === 'first' && found.size === 0) { push(engine, home, path, file, found, 'unread'); continue; }
        push(engine, home, path, file, found, table.pick === 'first' && taken ? 'shadowed' : reading);
        taken = true;
      }
      for (const folder of table.folders) {
        for (const item of await ruleFolderFiles(underFolder(home, folder))) {
          const found = await probe(item.path);
          if (found) push(engine, home, item.path, `${folder}/${item.rel}`, found, found.problem === 'broken' ? 'unread' : reading, folder);
        }
      }
      // OpenCode 1.19.5 falls back to ~/.claude/CLAUDE.md for global rules when config lacks AGENTS.md, regardless of CLAUDE_CONFIG_DIR.
      if (engine === 'opencode' && !configFile) {
        const claudeDir = join(homedir(), '.claude');
        const path = underFolder(claudeDir, 'CLAUDE.md');
        const found = await probe(path);
        if (found) push(engine, claudeDir, path, 'CLAUDE.md', found, found.problem === 'broken' || found.size === 0 ? 'unread' : 'reads');
      }
    }
    return out;
  }

  /** Display files sharing dev:ino with personal rules only under personal rules. */
  const listed = (project: Entry[], user: Entry[]): Entry[] => {
    const userIds = new Set(user.flatMap(item => (item.id ? [item.id] : [])));
    return [...project.filter(item => !(item.id && userIds.has(item.id))), ...user];
  };

  /** Share one Claude user settings.json read between rule and extension checks. */
  async function readClaudeSettings(): Promise<SettingsRead> {
    const read = await readLimited(join(claudeHome(), 'settings.json'), CLAUDE_SETTINGS_LIMIT);
    if (read.state === 'missing') return { state: 'missing' };
    if (read.state !== 'ok') return { state: 'failed' };
    let json: unknown;
    try { json = JSON.parse(read.text); } catch { return { state: 'failed' }; }
    return isRecord(json) ? { state: 'ok', json } : { state: 'failed' };
  }

  /**
   * Claude settings.json yields default if missing and all-unknown for read failures (including oversize), invalid JSON or managed-only settings.
   * Nondefault AGENTS.md settings or a disabled plugin yield changed (only fallback files are uncertain).
   */
  function claudeRulesMode(settings: SettingsRead): ClaudeRulesMode {
    if (settings.state === 'missing') return 'default';
    if (settings.state !== 'ok') return 'all-unknown';
    const json = settings.json;
    let changed = false;
    for (const id of AGENTS_MD_PLUGINS) {
      const configs = isRecord(json.pluginConfigs) ? json.pluginConfigs : {};
      const config = Object.hasOwn(configs, id) ? configs[id] : undefined;
      const options = isRecord(config) && isRecord(config.options) ? config.options : undefined;
      if (options && Object.hasOwn(options, 'instructionFiles')) {
        if (options.instructionFiles === AGENTS_MD_MANAGED_ONLY) return 'all-unknown';
        if (options.instructionFiles !== AGENTS_MD_DEFAULT) changed = true;
      }
      const enabled = isRecord(json.enabledPlugins) ? json.enabledPlugins : {};
      if (Object.hasOwn(enabled, id) && enabled[id] === false) changed = true;
    }
    return changed ? 'changed' : 'default';
  }

  /** Status per row engine for each project candidate. */
  async function projectStates(
    collected: Collected, lineEngines: readonly EngineImportEngine[], claudeMode: ClaudeRulesMode, codexConfig: CodexConfig | undefined,
  ): Promise<Map<Entry, Map<EngineImportEngine, FileState>>> {
    const { project, dirsOf } = collected;
    const result = new Map<Entry, Map<EngineImportEngine, FileState>>(project.map(entry => [entry, new Map()]));
    for (const engine of lineEngines) {
      const table = ENGINE_RULE_FILES[engine];
      const dirs = dirsOf.get(engine) ?? [];
      // Exclude broken links because engines cannot read them.
      const inScope = project.filter(entry => dirs.includes(entry.dir) && entry.problem !== 'broken');
      const primary = (entry: Entry): boolean => !entry.folder && entry.rels.some(rel => table.files.includes(rel));
      const fallback = (entry: Entry): boolean => !entry.folder && !primary(entry) && entry.rels.some(rel => table.fallback.includes(rel));
      // For engines reading one file per folder, choose the first existing nonempty file in table order.
      const firstAt = new Map<string, Entry>();
      if (table.pick === 'first') {
        for (const dir of dirs) {
          for (const name of table.files) {
            const hit = inScope.find(entry => entry.dir === dir && !entry.folder && entry.size !== 0 && entry.rels.includes(name));
            if (hit) { firstAt.set(dir, hit); break; }
          }
        }
      }
      // Sum first-file sizes from the Git root down. Mark files unknown if the cumulative limit is already reached or adding them would exceed it.
      const overLimit = new Set<Entry>();
      const limit = table.combinedLimit;
      if (limit !== undefined) {
        let sum = 0;
        for (const dir of [...dirs].reverse()) {
          const first = firstAt.get(dir);
          if (!first) continue;
          const size = first.size ?? 0;
          if (sum >= limit || sum + size > limit) overLimit.add(first);
          sum += size;
        }
      }
      // A configured Codex combined read limit makes the effective limit unknown.
      const limitUnknown = engine === 'codex' && codexConfig?.maxBytes === true;
      const hasPrimary = inScope.some(primary);
      for (const entry of project) {
        let state: FileState = 'unread';
        const mine = entry.folder ? table.ruleFolders.includes(entry.folder) : primary(entry) || fallback(entry);
        // Skip root-only entries in subfolders. The Git root is last in dirs.
        const rootOnly = table.rootOnly ?? [];
        // Count merged hard links as read if any name is read here.
        const offRoot = rootOnly.length > 0 && entry.dir !== dirs[dirs.length - 1] && (entry.folder ? rootOnly.includes(entry.folder) : entry.rels.every(rel => rootOnly.includes(rel) || !table.files.includes(rel)));
        if (!dirs.includes(entry.dir) || entry.problem === 'broken' || !mine || offRoot) state = 'unread';
        else if (engine === 'claude' && claudeMode === 'all-unknown') state = 'unknown';
        else if (entry.folder) state = 'reads';
        else if (primary(entry)) {
          if (table.pick === 'first' && entry.size === 0) state = 'unread';
          else if (table.pick === 'first' && firstAt.get(entry.dir) !== entry) state = 'shadowed';
          else state = overLimit.has(entry) || limitUnknown ? 'unknown' : 'reads';
        } else if (engine === 'claude' && claudeMode === 'changed') state = 'unknown';
        else state = hasPrimary ? 'shadowed' : 'default';
        result.get(entry)?.set(engine, state);
      }
    }
    return result;
  }

  /** Read Codex config.toml once for MCP headers and fallback file names. Keep text only for this call. */
  async function readCodexConfig(): Promise<CodexConfig> {
    const read = await readLimited(join(codexHome(), 'config.toml'), CODEX_TOML_LIMIT);
    if (read.state !== 'ok') return { state: read.state, servers: 0, fallbackNames: false, maxBytes: false };
    return {
      state: 'ok', servers: codexTableNames(read.text).length,
      fallbackNames: /^\s*project_doc_fallback_filenames\s*=/m.test(read.text),
      maxBytes: /^\s*project_doc_max_bytes\s*=/m.test(read.text),
      facts: codexExtFacts(read.text),
    };
  }

  const namesOf = (value: unknown): string[] => (isRecord(value) && isRecord(value.mcpServers) ? Object.keys(value.mcpServers) : []);

  /** Cache user and project server names from Claude .claude.json while modification time and size match. */
  async function claudeUserNames(): Promise<{ state: 'ok'; user: string[]; projects: Map<string, string[]> } | { state: 'missing' | 'failed' }> {
    const path = claudeUserFile();
    let info;
    try { info = await stat(path); } catch (error) { return { state: errorCode(error) === 'ENOENT' ? 'missing' : 'failed' }; }
    if (!info.isFile() || info.size > CLAUDE_JSON_LIMIT) return { state: 'failed' };
    if (claudeCache && claudeCache.path === path && claudeCache.mtimeMs === info.mtimeMs && claudeCache.size === info.size) return { state: 'ok', user: claudeCache.user, projects: claudeCache.projects };
    let json: unknown;
    try { json = JSON.parse(await readFile(path, 'utf8')); } catch { return { state: 'failed' }; }
    const projects = new Map<string, string[]>();
    if (isRecord(json) && isRecord(json.projects)) {
      for (const [folder, value] of Object.entries(json.projects)) { const names = namesOf(value); if (names.length) projects.set(folder, names); }
    }
    const user = namesOf(json);
    claudeCache = { path, mtimeMs: info.mtimeMs, size: info.size, user, projects };
    return { state: 'ok', user, projects };
  }

  async function claudeMcp(folder: string, near: readonly string[], enabled: boolean): Promise<CheckupMcpLine> {
    const names = new Set<string>();
    let failed = false;
    const user = await claudeUserNames();
    if (user.state === 'failed') failed = true;
    else if (user.state === 'ok') {
      for (const name of user.user) names.add(name);
      for (const name of user.projects.get(folder) ?? user.projects.get(folder.replace(/\\/g, '/')) ?? []) names.add(name);
    }
    for (const dir of near) {
      const read = await readLimited(join(dir, '.mcp.json'), MCP_JSON_LIMIT);
      if (read.state === 'failed') { failed = true; continue; }
      if (read.state !== 'ok') continue;
      try { for (const name of namesOf(JSON.parse(read.text))) names.add(name); } catch { failed = true; }
    }
    if (failed) return { engine: 'claude', verdict: 'unknown', enabled };
    return { engine: 'claude', verdict: names.size === 0 ? 'none' : enabled ? 'used' : 'off', enabled, servers: names.size };
  }

  /**
   * Derive OpenCode MCP counts from previously read opencode-user and opencode-project files. Omit enabled because there is no switch.
   * Sensitive files or read errors yield unknown. Later project files override matching names. Exclude enabled:false servers.
   */
  function opencodeMcp(files: readonly McpSourceFile[]): CheckupMcpLine {
    const mine = files.filter(file => file.kind === 'opencode-user' || file.kind === 'opencode-project');
    if (mine.some(file => file.problem)) return { engine: 'opencode', verdict: 'unknown' };
    // After overrides by name, count only enabled server objects with command or url.
    const live = new Map<string, boolean>();
    for (const file of mine) {
      for (const entry of file.entries) {
        const raw = entry.raw;
        live.set(entry.name, isRecord(raw) && raw.enabled !== false && (typeof raw.command === 'string' || typeof raw.url === 'string'));
      }
    }
    const servers = [...live.values()].filter(Boolean).length;
    return { engine: 'opencode', verdict: servers === 0 ? 'none' : 'used', servers };
  }

  function extraAccounts(lineEngines: readonly EngineImportEngine[]): EngineImportEngine[] {
    try {
      const withAccount = new Set(importSources(deps).filter(source => source.accountName !== undefined).map(source => source.engine));
      return lineEngines.filter(engine => withAccount.has(engine));
    } catch { return []; }
  }

  function fileView(entry: Entry, states: EngineStates, folder: string): CheckupRuleFile {
    let display: string;
    let above = false;
    if (entry.scope === 'user') {
      const part = relative(homedir(), entry.path);
      display = part && part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part) ? `~/${part.split(sep).join('/')}` : entry.path;
    } else {
      display = relative(folder, entry.path).split(sep).join('/');
      above = display.split('/')[0] === '..';
    }
    return {
      key: keyOf(entry.path), scope: entry.scope, path: entry.path, display,
      ...(above ? { above: true as const } : {}), ...(entry.folder ? { inFolder: true as const } : {}), ...(entry.link ? { link: true as const } : {}),
      ...(entry.problem ? { problem: entry.problem } : {}), ...(entry.size !== undefined ? { size: entry.size } : {}),
      verdict: verdictOf(states), engines: states,
    };
  }

  /** Read other tools' MCP files. Limit to user scope when no trusted folder is available. */
  const readOtherFiles = (folder: string | undefined): Promise<McpSourceFile[]> => readMcpSourceFiles({
    ...(folder !== undefined ? { folder } : {}), env: deps.env, home: homedir(), platform: process.platform, dataDir: deps.dataDir,
  });

  /** List project files before user files, one row per file with server names only. Omit commands, addresses, values and files with neither servers nor issues. */
  function mcpOtherView(files: readonly McpSourceFile[], folder: string): CheckupMcpOther[] {
    const servers = deps.mcpServers();
    const imported = new Set<string>();
    for (const server of servers) if (server.source) imported.add(`${server.source.kind}\n${server.source.path ?? ''}\n${server.source.name}`);
    const lines = files.flatMap((file): Array<{ scope: 'project' | 'user'; line: CheckupMcpOther }> => {
      // Count Claude project .mcp.json under personal MCP instead of other tools.
      if (file.kind === 'claude-project') return [];
      if (file.entries.length === 0 && !file.problem) return [];
      const scope = MCP_SOURCES[file.kind].scope;
      let display: string;
      if (scope === 'user') {
        const part = relative(homedir(), file.path);
        display = part && part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part) ? `~/${part.split(sep).join('/')}` : file.path;
      } else display = relative(folder, file.path).split(sep).join('/');
      return [{
        scope,
        line: {
          key: `${file.kind}:${keyOf(file.path)}`, sourceKind: file.kind, path: file.path, display, count: file.entries.length,
          names: file.entries.slice(0, MCP_NAMES_LIMIT).map(entry => entry.name),
          imported: file.entries.filter(entry => imported.has(`${file.kind}\n${file.path}\n${entry.name}`)).length,
          ...(file.problem ? { problem: file.problem } : {}),
        },
      }];
    });
    return [...lines.filter(item => item.scope === 'project'), ...lines.filter(item => item.scope === 'user')].map(item => item.line);
  }

  /**
   * Read local Claude rules only when Claude marks local AGENTS.md shadowed or unknown due to changed settings (exclude all-unknown).
   * If hasAgentsLink finds @AGENTS.md, mark the file reads for Claude. Recompute group status later and return whether the link was found.
   */
  async function applyAgentsLink(
    collected: Collected, states: Map<Entry, Map<EngineImportEngine, FileState>>, folder: string, lineEngines: readonly EngineImportEngine[], claudeMode: ClaudeRulesMode,
  ): Promise<boolean> {
    if (!lineEngines.includes('claude')) return false;
    const agents = collected.project.find(entry => entry.dir === folder && !entry.folder && entry.problem !== 'broken' && entry.rels.includes('AGENTS.md'));
    const own = agents ? states.get(agents) : undefined;
    const state = own?.get('claude');
    if (!own || !(state === 'shadowed' || (state === 'unknown' && claudeMode === 'changed'))) return false;
    for (const entry of collected.project) {
      if (entry.dir !== folder || entry.folder || entry.problem) continue;
      const declaring = entry.rels.find(rel => rel === 'CLAUDE.md' || rel === '.claude/CLAUDE.md');
      if (!declaring) continue;
      if (entry.link) {
        // Skip linked files resolving to sensitive locations.
        try { if (sensitive(await realpath(entry.path))) continue; } catch { continue; }
      }
      const read = await readLimited(entry.path, RULE_FILE_LIMIT);
      if (read.state === 'ok' && hasAgentsLink(read.text, declaring)) { own.set('claude', 'reads'); return true; }
    }
    return false;
  }

  /** Checks and rule migration share row engine settings, project file status, import handling and per-engine verdicts. */
  async function judge(line: WorkScanRow, collected: Collected, lineEngines: readonly EngineImportEngine[]) {
    // Read settings once per check for engines on the row only.
    const [claudeSettings, codexConfig] = await Promise.all([
      lineEngines.includes('claude') ? readClaudeSettings() : undefined,
      lineEngines.includes('codex') ? readCodexConfig() : undefined,
    ]);
    const claudeMode: ClaudeRulesMode = claudeSettings ? claudeRulesMode(claudeSettings) : 'default';
    const states = await projectStates(collected, lineEngines, claudeMode, codexConfig);
    const linked = await applyAgentsLink(collected, states, line.folder, lineEngines, claudeMode);
    // Evaluate project files only, excluding personal rules.
    const engines: CheckupEngineRules[] = lineEngines.map(engine => {
      const own = collected.project.map(entry => states.get(entry)?.get(engine) ?? 'unread');
      if (own.some(state => state === 'reads' || state === 'default')) return { engine, verdict: 'reads' };
      if ((engine === 'codex' && codexConfig?.fallbackNames) || own.includes('unknown')) return { engine, verdict: 'unknown' };
      return { engine, verdict: collected.project.length > 0 ? 'unread' : 'none' };
    });
    return { claudeSettings, codexConfig, claudeMode, states, linked, engines };
  }

  type Judged = Awaited<ReturnType<typeof judge>>;

  function factsOf(line: WorkScanRow, lineEngines: readonly EngineImportEngine[], collected: Collected, judged: Judged): CheckupRulesFacts {
    const here = collected.project.filter(entry => entry.dir === line.folder && !entry.folder);
    const named = (name: string): boolean => here.some(entry => entry.rels.includes(name));
    const agents = here.find(entry => entry.rels.includes('AGENTS.md'));
    // Sum first-file sizes Codex reads in ancestors through the Git root.
    let codexAbove = 0;
    if (lineEngines.includes('codex')) {
      for (const dir of collected.dirsOf.get('codex') ?? []) {
        if (dir === line.folder) continue;
        const hit = ENGINE_RULE_FILES.codex.files.map(name => collected.project.find(entry => entry.dir === dir && !entry.folder && entry.problem !== 'broken' && entry.size !== 0 && entry.rels.includes(name))).find(Boolean);
        codexAbove += hit?.size ?? 0;
      }
    }
    const agentsClaude = agents ? judged.states.get(agents)?.get('claude') : undefined;
    // Ancestor AGENTS.md and CLAUDE.md files read by OpenCode through the Git root.
    const opencodeDirs = lineEngines.includes('opencode') ? collected.dirsOf.get('opencode') ?? [] : [];
    const aboveOf = (name: string): boolean => collected.project.some(entry => entry.dir !== line.folder && !entry.folder && opencodeDirs.includes(entry.dir) && entry.rels.includes(name));
    const opencodeAbove = aboveOf('AGENTS.md') ? 'agents' as const : aboveOf('CLAUDE.md') ? 'claude' as const : undefined;
    return {
      folder: line.folder, lineEngines: [...lineEngines], claudeMode: judged.claudeMode,
      has: { agents: named('AGENTS.md'), override: named('AGENTS.override.md'), claude: named('CLAUDE.md'), claudeNested: named('.claude/CLAUDE.md'), claudeLocal: named('CLAUDE.local.md'), qwen: named('QWEN.md'), ...(opencodeAbove ? { opencodeAbove } : {}) },
      claudeAbove: collected.project.some(entry => entry.dir !== line.folder && !entry.folder && (entry.rels.includes('CLAUDE.md') || entry.rels.includes('.claude/CLAUDE.md') || entry.rels.includes('CLAUDE.local.md'))),
      linked: judged.linked, ...(agentsClaude ? { agentsClaude } : {}), engines: judged.engines, codexAbove,
    };
  }

  /** Check inputs for rule migration without MCP or extension reads. Populate only folderProblem for unusable folders. */
  async function rulesFacts(line: WorkScanRow): Promise<CheckupRulesFacts> {
    const lineEngines = line.engines.map(item => item.engine);
    const collected = await collect(line);
    if (collected.problem) {
      return {
        folder: line.folder, folderProblem: collected.problem, lineEngines, claudeMode: 'default',
        has: { agents: false, override: false, claude: false, claudeNested: false }, claudeAbove: false, linked: false, engines: [], codexAbove: 0,
      };
    }
    return factsOf(line, lineEngines, collected, await judge(line, collected, lineEngines));
  }

  async function checkup(scanId: string, rowId: string): Promise<MigrateCheckupView> {
    const line = deps.lineOf(scanId, rowId);
    if (!line) return { rowId, gone: true, folder: '', files: [], filesMore: 0, engines: [], mcp: [], mcpOther: [], extras: [], extrasMore: 0, extraAccounts: [] };
    const lineEngines = line.engines.map(item => item.engine);
    const base = { rowId, folder: line.folder, extraAccounts: extraAccounts(lineEngines) };
    const collected = await collect(line);
    if (collected.problem) {
      const userOnly = await readOtherFiles(undefined);
      return { ...base, folderProblem: collected.problem, files: [], filesMore: 0, engines: [], mcp: [], mcpOther: mcpOtherView(userOnly, line.folder), extras: [], extrasMore: 0 };
    }

    // Read other tools' MCP files alongside evaluation.
    const [judged, otherFiles] = await Promise.all([judge(line, collected, lineEngines), readOtherFiles(line.folder)]);
    const { claudeSettings, codexConfig, claudeMode, states, engines } = judged;
    const user = await collectUser(lineEngines, claudeMode);
    const all = listed(collected.project, user);
    const rows = all.map(entry => {
      const engines: EngineStates = lineEngines.map(engine => ({
        engine,
        state: entry.scope === 'user' ? (entry.userStates?.get(engine) ?? 'unread') : states.get(entry)?.get(engine) ?? 'unread',
      }));
      return fileView(entry, engines, line.folder);
    });

    const settings = deps.settings();
    const mcp: CheckupMcpLine[] = [];
    for (const engine of lineEngines) {
      if (engine === 'claude') mcp.push(await claudeMcp(line.folder, collected.near, settings.claudeUserMcp === true));
      else if (engine === 'codex') {
        const enabled = settings.codexUserMcp !== false;
        const config = codexConfig ?? await readCodexConfig();
        if (config.state === 'failed') mcp.push({ engine, verdict: 'unknown', enabled });
        else mcp.push({ engine, verdict: config.servers === 0 ? 'none' : enabled ? 'used' : 'off', enabled, servers: config.servers });
      } else if (engine === 'opencode') mcp.push(opencodeMcp(otherFiles));
      // Tests confirm --allowed-mcp-server-names lair_app hides user servers in Qwen, so report app-only.
      else mcp.push({ engine, verdict: 'app-only' });
    }
    const { extras, extrasMore } = await extrasOf.build({
      folder: line.folder, repo: collected.repo, lineEngines, claudeHome: claudeHome(), codexHome: codexHome(),
      ...(claudeSettings ? { claudeSettings } : {}), ...(codexConfig ? { codex: codexConfig } : {}),
    });
    // Compute the rule migration summary once on expansion. Return the check even if the summary fails.
    let rulesMove: CheckupRuleMove | undefined;
    if (deps.rulesMove) {
      try { rulesMove = await deps.rulesMove(line, factsOf(line, lineEngines, collected, judged)); } catch { rulesMove = undefined; }
    }
    // Apply the same timing and failure handling to the memory migration summary.
    let memoryMove: CheckupMemoryMove | undefined;
    if (deps.memoryMove) {
      try { memoryMove = await deps.memoryMove(line); } catch { memoryMove = undefined; }
    }
    return {
      ...base, files: rows.slice(0, FILES_LIMIT), filesMore: Math.max(0, rows.length - FILES_LIMIT), engines, mcp, mcpOther: mcpOtherView(otherFiles, line.folder), extras, extrasMore,
      ...(rulesMove ? { rulesMove } : {}), ...(memoryMove ? { memoryMove } : {}),
    };
  }

  async function rule(scanId: string, rowId: string, key: string, offset?: number): Promise<MigrateRuleView> {
    // Treat offset as an opaque byte position. Normalize negative and fractional values.
    const at = Math.max(0, Math.floor(typeof offset === 'number' && Number.isFinite(offset) ? offset : 0));
    const gone: MigrateRuleView = { gone: true, key, text: '', nextOffset: at, more: false };
    const line = deps.lineOf(scanId, rowId);
    if (!line) return gone;
    const collected = await collect(line);
    if (collected.problem) return gone;
    // Body reads need no status, so skip Claude settings.
    const entry = listed(collected.project, await collectUser(line.engines.map(item => item.engine), 'default')).find(item => keyOf(item.path) === key);
    if (!entry) return gone;
    const refused = (reason: NonNullable<MigrateRuleView['refused']>, size?: number): MigrateRuleView => ({ refused: reason, key, ...(size !== undefined ? { size } : {}), text: '', nextOffset: at, more: false });

    let real: string;
    try { real = await realpath(entry.path); } catch { return refused('missing'); }
    if (sensitive(real)) {
      // In sensitive engine homes allow personal rules only for non-symlink files resolving within the real home path.
      let allowed = false;
      if (entry.scope === 'user' && !entry.link && entry.homeDir) { try { allowed = withinPath(await realpath(entry.homeDir), real); } catch { allowed = false; } }
      if (!allowed) return refused('sensitive');
    }
    let chunk;
    try { chunk = await readRuleChunkAt(real, at, RULE_CHUNK); } catch { return refused('missing'); }
    // Discard contents if a link changed after validation and redirected the read.
    if (chunk.realPath !== real) return refused('sensitive');
    if ('problem' in chunk) return refused(chunk.problem, chunk.size);
    return { key, size: chunk.size, text: chunk.text, nextOffset: chunk.nextOffset, more: chunk.more };
  }

  return { checkup, rule, rulesFacts };
}

export type WorkCheckup = ReturnType<typeof createWorkCheckup>;
