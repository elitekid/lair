// Check rule files and personal MCP status for a scan row's folder during migration.
// File reads and verdicts run natively (native/checkpoints/checkup*.pruv); this module passes the tables, homes and
// judgments and shapes the answer. rule() reads individual bodies. Return codes only without running git or producing UI text.
// Verdicts reflect documented behavior in engine-rule-files.ts and current settings. Actual model compliance may vary.
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { EngineId } from '../../shared/core-types';
import type { EngineImportEngine } from '../../shared/engine-import';
import { MCP_SOURCES, type McpServerConfig } from '../../shared/mcp-types';
import type {
  CheckupEngineFileState, CheckupEngineRules, CheckupExtLine, CheckupFileVerdict, CheckupFolderProblem, CheckupMcpLine, CheckupMcpOther, CheckupMemoryMove, CheckupRuleFile, CheckupRuleMove, MigrateCheckupView, MigrateRuleView, WorkScanRow,
} from '../../shared/requests/migrate';
import { importSources, type ImportSourceDeps, qwenGlobalDir } from '../engine-import';
import { readRuleChunkAt, TEXT_LIMIT } from '../files';
import { claudeUserFile, codexTableNames } from '../mcp-registry';
import { opencodeConfigDir, readMcpSourceFiles } from '../mcp-import-sources';
import { withinPath } from '../path-compare';
import { sensitiveKeys, sensitivePath } from '../sensitive-paths';
import { customSkillOffAt, skillsOffFor } from '../skills-off';
import { CODEX_TOML_LIMIT } from './checkup-io';
import { EXT_ENGINE_ORDER, EXT_LOCATIONS, type ExtBase, type ExtShape } from './engine-extension-files';
import { ENGINE_RULE_FILES } from './engine-rule-files';
import { migrateNative, platformCode, type NativeCheckAsk, type NativeCheckEngine, type NativeCheckFile, type NativeCheckOut, type NativeExtLine } from './native';
import { RULE_FILE_LIMIT } from './other-tool-rules';

/** Bytes per body chunk. */
const RULE_CHUNK = 16 * 1024;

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

export type ClaudeRulesMode = 'default' | 'changed' | 'all-unknown';

// Codes of native/checkpoints/checkup*.pruv.
const FILE_STATES: readonly CheckupEngineFileState[] = ['unread', 'reads', 'default', 'shadowed', 'unknown'];
const FILE_VERDICTS: readonly CheckupFileVerdict[] = ['used', 'only', 'shadowed', 'unknown', 'unread'];
const ENGINE_VERDICTS: ReadonlyArray<CheckupEngineRules['verdict']> = ['reads', 'unknown', 'unread', 'none'];
const FOLDER_PROBLEMS: ReadonlyArray<CheckupFolderProblem | undefined> = [undefined, 'missing', 'sensitive', 'unreadable'];
const CLAUDE_MODES: readonly ClaudeRulesMode[] = ['default', 'changed', 'all-unknown'];
const WALKS = { root: 0, git: 1, folder: 2 } as const;
const EXT_BASES: Record<ExtBase, number> = { 'claude-home': 1, 'codex-home': 2, home: 3, 'opencode-config': 4, 'qwen-home': 5 };
const EXT_SHAPES: readonly ExtShape[] = ['skill-dirs', 'md-tree', 'md-flat', 'toml-flat', 'json-flat', 'claude-settings', 'codex-hooks-json', 'codex-config'];
const EXT_WALKS = { repo: 0, folder: 1, 'claude-local': 2 } as const;
const EXT_KINDS = { skill: 0, command: 1, agent: 2, hook: 3 } as const;
const SAFE_ENV = ['CLAUDE_CODE_SAFE_MODE', 'CLAUDE_CODE_SIMPLE'] as const;
/** Modes of cwCheck: the whole check, rule facts and the file list. */
const CHECK_ALL = 0, CHECK_FACTS = 1, CHECK_LIST = 2;

const extLocations = EXT_LOCATIONS.map(loc => ({
  kind: EXT_KINDS[loc.kind], label: loc.kind, rel: loc.rel, user: loc.scope === 'user', base: loc.base ? EXT_BASES[loc.base] : 0,
  shape: EXT_SHAPES.indexOf(loc.shape), walk: EXT_WALKS[loc.walk], account: loc.accountBound ?? '',
}));
const extReaders = EXT_LOCATIONS.flatMap((loc, index) => Object.entries(loc.readers).map(([engine, reader]) => ({
  loc: index, engine, state: reader.state, why: reader.why ?? '', hasParent: !!reader.parent, parentState: reader.parent?.state ?? '', parentWhy: reader.parent?.why ?? '',
})));

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const keyOf = (path: string): string => createHash('sha256').update(path).digest('hex').slice(0, 32);

/** List up to 30 .md files in a rule folder through depth 3. Skip linked directories. */
export async function ruleFolderFiles(folder: string): Promise<Array<{ path: string; rel: string }>> {
  const native = migrateNative();
  const found = await native.cwFolderFiles(new native.PruvCancel(), folder);
  return found.paths.map((path, index) => ({ path, rel: found.rels[index]! }));
}

const fileView = (file: NativeCheckFile, lineEngines: readonly EngineImportEngine[]): CheckupRuleFile => ({
  key: file.key, scope: file.user ? 'user' : 'project', path: file.path, display: file.display,
  ...(file.above ? { above: true as const } : {}), ...(file.inFolder ? { inFolder: true as const } : {}), ...(file.link ? { link: true as const } : {}),
  ...(file.problem ? { problem: file.problem === 1 ? 'broken' as const : 'too-large' as const } : {}), ...(file.hasSize ? { size: file.size } : {}),
  verdict: FILE_VERDICTS[file.verdict]!, engines: lineEngines.map((engine, index) => ({ engine, state: FILE_STATES[file.states[index]!]! })),
});

const extView = (line: NativeExtLine, sortedEngines: readonly EngineImportEngine[]): CheckupExtLine => ({
  key: line.key, kind: line.kind as CheckupExtLine['kind'], scope: line.user ? 'user' : 'project', path: line.path, display: line.display,
  ...(line.above ? { above: true as const } : {}), ...(line.link ? { link: true as const } : {}), count: line.count,
  ...(line.countMore ? { countMore: true as const } : {}), names: line.names,
  ...(line.problem ? { problem: line.problem as NonNullable<CheckupExtLine['problem']> } : {}),
  ...(line.account ? { accountBound: line.account as EngineImportEngine } : {}),
  verdict: line.verdict as CheckupExtLine['verdict'],
  engines: sortedEngines.map((engine, index) => ({ engine, state: line.states[index] as CheckupExtLine['engines'][number]['state'], ...(line.whys[index] ? { why: line.whys[index] as NonNullable<CheckupExtLine['engines'][number]['why']> } : {}) })),
});

export function createWorkCheckup(deps: WorkCheckupDeps) {
  // Cache only parsed Claude user setting names without values. Reuse while modification time and size match.
  let claudeCache: { path: string; mtime: number; size: number; user: string[]; projects: Map<string, string[]> } | undefined;

  const claudeHome = (): string => deps.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude');
  const codexHome = (): string => deps.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
  const sensitiveOptions = (reuse: boolean) => ({ home: homedir(), dataDir: deps.dataDir, ...(reuse ? { reuse: true } : {}) });
  const sensitive = (real: string): boolean => sensitivePath(real, sensitiveOptions(false));

  const flag = () => new (migrateNative().PruvCancel)();

  /** ENGINE_RULE_FILES in table order with the engine homes resolved. */
  function engineTable(): NativeCheckEngine[] {
    const homes: Partial<Record<EngineId, () => string>> = {
      claude: claudeHome, codex: codexHome, opencode: () => opencodeConfigDir(deps.env, homedir()), qwen: () => qwenGlobalDir(deps.env, homedir()),
    };
    return (Object.keys(ENGINE_RULE_FILES) as EngineId[]).map(name => {
      const table = ENGINE_RULE_FILES[name];
      return {
        name, walk: WALKS[table.walk], files: [...table.files], first: table.pick === 'first', fallback: [...table.fallback], folders: [...table.ruleFolders],
        rootOnly: [...table.rootOnly ?? []], hasLimit: table.combinedLimit !== undefined, limit: table.combinedLimit ?? 0,
        hasHome: table.home !== undefined, home: homes[name]?.() ?? '', homeFiles: [...table.home?.files ?? []], homeFolders: [...table.home?.folders ?? []],
        homeFirst: table.home?.pick === 'first',
      };
    });
  }

  function askOf(mode: number, line: WorkScanRow, claude?: { user: string[]; failed: boolean }): NativeCheckAsk {
    const lineEngines = line.engines.map(item => item.engine);
    const sortedLine = [...lineEngines].sort((a, b) => EXT_ENGINE_ORDER[a] - EXT_ENGINE_ORDER[b]);
    return {
      mode, folder: line.folder, platform: platformCode(process.platform), line: lineEngines, engines: engineTable(),
      claudeHome: claudeHome(), codexHome: codexHome(), userHome: homedir(),
      // Briefly reuse the sensitive location list for display and folder checks.
      keys: sensitiveKeys(sensitiveOptions(true)), fresh: [], hasFresh: false,
      textLimit: TEXT_LIMIT, ruleLimit: RULE_FILE_LIMIT, codexLimit: CODEX_TOML_LIMIT,
      claudeNames: claude?.user ?? [], claudeFailed: claude?.failed ?? false,
      opencodeHome: opencodeConfigDir(deps.env, homedir()), qwenHome: qwenGlobalDir(deps.env, homedir()), locs: extLocations, readers: extReaders, sortedLine,
      safe: SAFE_ENV.some(key => (deps.env[key] ?? '') !== ''),
      // The app supports disabling skills only for Claude, Codex and Grok. Exclude OpenCode and Qwen.
      skillsOff: mode === CHECK_ALL ? lineEngines.filter(engine => (engine === 'claude' || engine === 'codex' || engine === 'grok') && (skillsOffFor(engine).length > 0 || (engine !== 'grok' && customSkillOffAt(engine, line.folder)))) : [],
    };
  }

  /** Run the native check, rereading with a fresh sensitive list when a linked rule file must be followed. */
  async function run(ask: NativeCheckAsk): Promise<NativeCheckOut> {
    const native = migrateNative();
    const out = await native.cwCheck(flag(), ask);
    return out.needFresh ? native.cwCheck(flag(), { ...ask, hasFresh: true, fresh: sensitiveKeys(sensitiveOptions(false)) }) : out;
  }

  /** User and project server names from Claude .claude.json, reusing the last parse while modification time and size match. */
  async function claudeUserNames(folder: string): Promise<{ user: string[]; failed: boolean }> {
    const path = claudeUserFile();
    const cached = claudeCache?.path === path ? claudeCache : undefined;
    const read = await migrateNative().cwClaudeNames(flag(), path, cached !== undefined, cached?.mtime ?? 0, cached?.size ?? 0);
    if (read.state !== 0) return { user: [], failed: read.state === 2 };
    let known = read.unchanged ? cached : undefined;
    if (!known) {
      let bytes: Buffer;
      try { bytes = await readFile(read.from); } catch { return { user: [], failed: true }; }
      const parsed = migrateNative().cwClaudeParse(bytes);
      if (parsed.state !== 0) return { user: [], failed: true };
      const projects = new Map(parsed.projects.map((name, index) => [name, parsed.names.slice(index ? parsed.ends[index - 1] : 0, parsed.ends[index])]));
      known = claudeCache = { path, mtime: read.mtime, size: read.size, user: parsed.user, projects };
    }
    return { user: [...known.user, ...known.projects.get(folder) ?? known.projects.get(folder.replace(/\\/g, '/')) ?? []], failed: false };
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

  function factsOf(line: WorkScanRow, lineEngines: readonly EngineImportEngine[], out: NativeCheckOut): CheckupRulesFacts {
    return {
      folder: line.folder, lineEngines: [...lineEngines], claudeMode: CLAUDE_MODES[out.mode]!,
      has: {
        agents: out.agents, override: out.overrideFile, claude: out.claude, claudeNested: out.nested, claudeLocal: out.local, qwen: out.qwen,
        ...(out.opencodeAbove ? { opencodeAbove: out.opencodeAbove === 1 ? 'agents' as const : 'claude' as const } : {}),
      },
      claudeAbove: out.claudeAbove, linked: out.linked, ...(out.agentsClaude >= 0 ? { agentsClaude: FILE_STATES[out.agentsClaude]! } : {}),
      engines: lineEngines.map((engine, index) => ({ engine, verdict: ENGINE_VERDICTS[out.verdicts[index]!]! })), codexAbove: out.codexAbove,
    };
  }

  /** Check inputs for rule migration without MCP or extension reads. Populate only folderProblem for unusable folders. */
  async function rulesFacts(line: WorkScanRow): Promise<CheckupRulesFacts> {
    const lineEngines = line.engines.map(item => item.engine);
    const out = await run(askOf(CHECK_FACTS, line));
    if (out.problem) {
      return {
        folder: line.folder, folderProblem: FOLDER_PROBLEMS[out.problem]!, lineEngines, claudeMode: 'default',
        has: { agents: false, override: false, claude: false, claudeNested: false }, claudeAbove: false, linked: false, engines: [], codexAbove: 0,
      };
    }
    return factsOf(line, lineEngines, out);
  }

  function mcpLines(lineEngines: readonly EngineImportEngine[], out: NativeCheckOut, otherFiles: readonly McpSourceFile[]): CheckupMcpLine[] {
    const settings = deps.settings();
    return lineEngines.map((engine): CheckupMcpLine => {
      if (engine === 'claude') {
        const enabled = settings.claudeUserMcp === true;
        if (out.claudeFailed) return { engine, verdict: 'unknown', enabled };
        return { engine, verdict: out.claudeServers === 0 ? 'none' : enabled ? 'used' : 'off', enabled, servers: out.claudeServers };
      }
      if (engine === 'codex') {
        const enabled = settings.codexUserMcp !== false;
        if (out.codexState === 2) return { engine, verdict: 'unknown', enabled };
        const servers = out.codexState === 0 ? codexTableNames(out.codexText).length : 0;
        return { engine, verdict: servers === 0 ? 'none' : enabled ? 'used' : 'off', enabled, servers };
      }
      if (engine === 'opencode') return opencodeMcp(otherFiles);
      // Tests confirm --allowed-mcp-server-names lair_app hides user servers in Qwen, so report app-only.
      return { engine, verdict: 'app-only' };
    });
  }

  async function checkup(scanId: string, rowId: string): Promise<MigrateCheckupView> {
    const line = deps.lineOf(scanId, rowId);
    if (!line) return { rowId, gone: true, folder: '', files: [], filesMore: 0, engines: [], mcp: [], mcpOther: [], extras: [], extrasMore: 0, extraAccounts: [] };
    const lineEngines = line.engines.map(item => item.engine);
    const base = { rowId, folder: line.folder, extraAccounts: extraAccounts(lineEngines) };
    const unusable = async (problem: number): Promise<MigrateCheckupView> => {
      const userOnly = await readOtherFiles(undefined);
      return { ...base, folderProblem: FOLDER_PROBLEMS[problem]!, files: [], filesMore: 0, engines: [], mcp: [], mcpOther: mcpOtherView(userOnly, line.folder), extras: [], extrasMore: 0 };
    };
    const problem = await migrateNative().cwFolderState(flag(), line.folder, platformCode(process.platform), sensitiveKeys(sensitiveOptions(true)));
    if (problem) return unusable(problem);

    // Read other tools' MCP files alongside the check.
    const claude = lineEngines.includes('claude') ? claudeUserNames(line.folder) : undefined;
    const [out, otherFiles] = await Promise.all([Promise.resolve(claude).then(names => run(askOf(CHECK_ALL, line, names))), readOtherFiles(line.folder)]);
    if (out.problem) return unusable(out.problem);
    const sortedEngines = [...lineEngines].sort((a, b) => EXT_ENGINE_ORDER[a] - EXT_ENGINE_ORDER[b]);
    const mcp = mcpLines(lineEngines, out, otherFiles);
    // Compute the rule migration summary once on expansion. Return the check even if the summary fails.
    let rulesMove: CheckupRuleMove | undefined;
    if (deps.rulesMove) {
      try { rulesMove = await deps.rulesMove(line, factsOf(line, lineEngines, out)); } catch { rulesMove = undefined; }
    }
    // Apply the same timing and failure handling to the memory migration summary.
    let memoryMove: CheckupMemoryMove | undefined;
    if (deps.memoryMove) {
      try { memoryMove = await deps.memoryMove(line); } catch { memoryMove = undefined; }
    }
    return {
      ...base, files: out.files.map(file => fileView(file, lineEngines)), filesMore: out.filesMore,
      engines: lineEngines.map((engine, index) => ({ engine, verdict: ENGINE_VERDICTS[out.verdicts[index]!]! })),
      mcp, mcpOther: mcpOtherView(otherFiles, line.folder), extras: out.extras.map(item => extView(item, sortedEngines)), extrasMore: out.extrasMore,
      ...(rulesMove ? { rulesMove } : {}), ...(memoryMove ? { memoryMove } : {}),
    };
  }

  async function rule(scanId: string, rowId: string, key: string, offset?: number): Promise<MigrateRuleView> {
    // Treat offset as an opaque byte position. Normalize negative and fractional values.
    const at = Math.max(0, Math.floor(typeof offset === 'number' && Number.isFinite(offset) ? offset : 0));
    const gone: MigrateRuleView = { gone: true, key, text: '', nextOffset: at, more: false };
    const line = deps.lineOf(scanId, rowId);
    if (!line) return gone;
    // Body reads need no status, so skip Claude settings.
    const out = await run(askOf(CHECK_LIST, line));
    if (out.problem) return gone;
    const entry = out.files.find(item => item.key === key);
    if (!entry) return gone;
    const refused = (reason: NonNullable<MigrateRuleView['refused']>, size?: number): MigrateRuleView => ({ refused: reason, key, ...(size !== undefined ? { size } : {}), text: '', nextOffset: at, more: false });

    let real: string;
    try { real = await realpath(entry.path); } catch { return refused('missing'); }
    if (sensitive(real)) {
      // In sensitive engine homes allow personal rules only for non-symlink files resolving within the real home path.
      let allowed = false;
      if (entry.user && !entry.link && entry.home) { try { allowed = withinPath(await realpath(entry.home), real); } catch { allowed = false; } }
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
