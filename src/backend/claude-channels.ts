import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';

/**
 * Always disable Claude channel servers because starting them can divert messages from other listeners.
 * Manifests lack a channel flag, so check server code for the 'claude/channel' capability. Disable plugins by name via enabledPlugins
 * and project .mcp.json servers via disabledMcpjsonServers. Empty objects disable nothing.
 */
const OFFICIAL = ['telegram', 'discord', 'imessage', 'fakechat'].map(name => `${name}@claude-plugins-official`);
const CODE = new Set(['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.py']);
const MAX_FILES = 200;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_NAMES = 100;
const PLUGIN_ID = /^[\w.-]{1,100}@[\w.-]{1,100}$/;
const SERVER_NAME = /^[\w.@ -]{1,100}$/;
/** Cache disabled plugin names per configuration directory across account switches. */
const pluginsByList = new Map<string, { key: string; ids: string[] }>();
const mcpFiles = new Map<string, { key: string; names: string[] }>();

/** Read installed plugins from the selected account's configuration directory. */
function configDirectory(account?: string): string {
  return account || process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude');
}

function stamp(path: string): string | undefined {
  try { const info = statSync(path); return info.isFile() ? `${info.mtimeMs}:${info.size}` : undefined; } catch { return undefined; }
}

function declares(path: string): boolean {
  try { return statSync(path).size <= MAX_BYTES && readFileSync(path, 'utf8').includes('claude/channel'); } catch { return false; }
}

/** Check source files here and one level down for channel declarations, skipping node_modules and hidden directories. */
function folderDeclares(root: string): boolean {
  let seen = 0;
  const visit = (directory: string, depth: number): boolean => {
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return false; }
    for (const entry of entries) {
      if (seen >= MAX_FILES) return false;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (depth < 1 && entry.name !== 'node_modules' && !entry.name.startsWith('.') && visit(path, depth + 1)) return true;
        continue;
      }
      if (!entry.isFile() || !CODE.has(extname(entry.name).toLowerCase())) continue;
      seen++;
      if (declares(path)) return true;
    }
    return false;
  };
  return visit(root, 0);
}

/** Check code at absolute file or directory paths in MCP server commands and arguments for channel capability declarations. */
function serverDeclares(config: unknown): boolean {
  const value = config as { command?: unknown; args?: unknown } | null;
  if (!value || typeof value.command !== 'string') return false;
  const words = [value.command, ...(Array.isArray(value.args) ? value.args.filter((item): item is string => typeof item === 'string') : [])];
  return words.slice(0, 40).some(word => {
    if (!isAbsolute(word)) return false;
    try {
      const info = statSync(word);
      if (info.isDirectory()) return folderDeclares(word);
      return info.isFile() && CODE.has(extname(word).toLowerCase()) && declares(word);
    } catch { return false; }
  });
}

/** Disable the four official channel plugins and installed plugins declaring channel support. Rescan only when the installed list changes. */
export function channelPluginIds(configDir?: string): string[] {
  const list = join(configDirectory(configDir), 'plugins', 'installed_plugins.json');
  const key = `${list}:${stamp(list) ?? 'none'}`;
  const cached = pluginsByList.get(list);
  if (cached?.key === key) return cached.ids;
  const ids = new Set(OFFICIAL);
  try {
    const value = JSON.parse(readFileSync(list, 'utf8')) as { plugins?: Record<string, unknown> };
    for (const [id, installs] of Object.entries(value.plugins ?? {})) {
      if (ids.size >= MAX_NAMES) break;
      if (ids.has(id) || !PLUGIN_ID.test(id) || !Array.isArray(installs)) continue;
      const paths = installs.map(item => (item as { installPath?: unknown } | null)?.installPath)
        .filter((path): path is string => typeof path === 'string' && isAbsolute(path));
      if (paths.some(folderDeclares)) ids.add(id);
    }
  } catch { /* Use the official four if the list is missing or malformed. */ }
  const entry = { key, ids: [...ids] };
  pluginsByList.set(list, entry);
  return entry.ids;
}

/** Find channel servers in .mcp.json files from the working directory upwards. Rescan only changed files. */
export function channelMcpjsonServers(projectPath: string): string[] {
  const names = new Set<string>();
  let directory = resolve(projectPath);
  for (let depth = 0; depth < 32; depth++) {
    const file = join(directory, '.mcp.json');
    const key = stamp(file);
    if (key) {
      let entry = mcpFiles.get(file);
      if (entry?.key !== key) {
        const found: string[] = [];
        try {
          const value = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers?: Record<string, unknown> };
          for (const [name, config] of Object.entries(value.mcpServers ?? {}).slice(0, MAX_NAMES)) {
            if (SERVER_NAME.test(name) && serverDeclares(config)) found.push(name);
          }
        } catch { /* Skip malformed files. */ }
        entry = { key, names: found };
        mcpFiles.set(file, entry);
      }
      for (const name of entry.names) names.add(name);
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return [...names].slice(0, MAX_NAMES);
}

/** Merge channel overrides into --settings by name. Lists extend those from other settings. */
export function channelSettings(projectPath?: string, configDir?: string): { enabledPlugins: Record<string, false>; disabledMcpjsonServers?: string[] } {
  const servers = projectPath ? channelMcpjsonServers(projectPath) : [];
  return { enabledPlugins: Object.fromEntries(channelPluginIds(configDir).map(id => [id, false])), ...(servers.length ? { disabledMcpjsonServers: servers } : {}) };
}
