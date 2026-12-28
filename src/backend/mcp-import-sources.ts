// Other tools' MCP settings. Locations, JSONC, entry parsing and import candidates live in native/agent-tools/mcp-import.pruv.
// This file passes it the facts only Node knows. Env and header values stay in the scan and the registry, never in responses.
import { isAbsolute, join } from 'node:path';
import type { McpSourceKind } from '../shared/mcp-types';
import { agentTools, type McpScanAsk, type McpScanState } from './agent-tools-native';
import { qwenGlobalDir } from './engine-import';
import { CODEX_TOML_LIMIT } from './migrate/checkup-io';
import { platformCode } from './migrate/native';
import { sensitiveKeys } from './sensitive-paths';

export interface McpSourceReadInput { folder?: string; env: NodeJS.ProcessEnv; home: string; platform: NodeJS.Platform; dataDir?: string }

export interface McpSourceFile {
  kind: McpSourceKind;
  path: string;
  /** Folder for this project source. */
  base?: string;
  link: boolean;
  problem?: 'unreadable' | 'sensitive';
  /** live is set for OpenCode files: an enabled server that names a command or an address. */
  entries: Array<{ name: string; live: boolean }>;
}

/** Files of the Claude settings, the project and Codex that an import scan also reads. */
export interface McpImportFiles { claudeFile: string; sharedFile: string; codexConfig: string }

/** Use opencode under absolute XDG_CONFIG_HOME, otherwise <home>/.config/opencode, including on Windows. Inspections use this base for rules and related files too. */
export function opencodeConfigDir(env: NodeJS.ProcessEnv, home: string): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return xdg && isAbsolute(xdg) ? join(xdg, 'opencode') : join(home, '.config', 'opencode');
}

function askOf(input: McpSourceReadInput, files: McpImportFiles | undefined): McpScanAsk {
  const { env, home, platform } = input;
  return {
    folder: input.folder ?? '', home, platform: platformCode(platform), appData: env.APPDATA ?? '', xdg: env.XDG_CONFIG_HOME ?? '',
    copilot: env.COPILOT_HOME ?? '', cline: env.CLINE_MCP_SETTINGS_PATH ?? '', kiro: env.KIRO_HOME ?? '',
    opencodeDir: opencodeConfigDir(env, home), qwenDir: qwenGlobalDir(env, home),
    sensitive: sensitiveKeys({ home, ...(input.dataDir ? { dataDir: input.dataDir } : {}), reuse: true }),
    claudeFile: files?.claudeFile ?? '', sharedFile: files?.sharedFile ?? '', codexConfig: files?.codexConfig ?? '',
    fileLimit: CODEX_TOML_LIMIT, import: files !== undefined,
  };
}

/** Read the files of scan. With files, every server is also parsed into it and the Claude entries come first. Missing files are omitted. */
export async function scanMcpSourceFiles(scan: McpScanState, input: McpSourceReadInput, files?: McpImportFiles): Promise<McpSourceFile[]> {
  const native = agentTools();
  const rows = await native.mcpScanFiles(scan, new native.PruvCancel(), askOf(input, files));
  return rows.map(row => ({
    kind: row.kind as McpSourceKind, path: row.path, ...(row.base ? { base: row.base } : {}), link: row.link,
    ...(row.problem ? { problem: row.problem === 2 ? 'sensitive' as const : 'unreadable' as const } : {}),
    entries: row.names.map((name, index) => ({ name, live: row.live[index] === true })),
  }));
}

/** Omit missing files. */
export function readMcpSourceFiles(input: McpSourceReadInput): Promise<McpSourceFile[]> {
  return scanMcpSourceFiles(agentTools().mcpScanNew(), input);
}
