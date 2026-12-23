import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

/**
 * Avoid keeping engines alive with user SessionEnd hooks because they could run outside the request.
 * Read asynchronously. Skip missing files and assume hooks exist on other read or parse errors. Any disableAllHooks setting overrides detection.
 */
type RecordValue = Record<string, unknown>;

const MANAGED_SETTINGS = process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode/managed-settings.json'
  : process.platform === 'win32' ? 'C:\\Program Files\\ClaudeCode\\managed-settings.json' : '/etc/claude-code/managed-settings.json';

function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}

/** Return undefined for a missing JSON file and throw on read or parse errors. */
async function readJson(path: string): Promise<unknown> {
  let raw: string;
  try { raw = await readFile(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
    throw error;
  }
  return JSON.parse(raw);
}

/** Check for a nonempty hooks.SessionEnd array. hooks.json may wrap definitions in hooks or supply them directly. */
function declaresSessionEnd(value: unknown): boolean {
  const body = object(value);
  const hooks = object(body?.hooks) ?? body;
  const list = hooks?.SessionEnd;
  return Array.isArray(list) && list.length > 0;
}

/** Resolve absolute paths from installed_plugins.json only for names enabled in enabledPlugins. */
async function enabledPluginPaths(settings: RecordValue[], configDir: string): Promise<string[]> {
  const enabled = new Set<string>();
  for (const setting of settings) {
    for (const [id, on] of Object.entries(object(setting.enabledPlugins) ?? {})) {
      if (on === true) enabled.add(id); else if (on === false) enabled.delete(id);
    }
  }
  if (!enabled.size) return [];
  const list = object(await readJson(join(configDir, 'plugins', 'installed_plugins.json')));
  const paths: string[] = [];
  for (const [id, installs] of Object.entries(object(list?.plugins) ?? {})) {
    if (!enabled.has(id) || !Array.isArray(installs)) continue;
    for (const item of installs) {
      const path = object(item)?.installPath;
      if (typeof path === 'string' && isAbsolute(path)) paths.push(path);
    }
  }
  return paths;
}

export async function claudeHasSessionEndHook(configDir: string | undefined, projectPath: string): Promise<boolean> {
  try {
    const home = configDir?.trim() || join(homedir(), '.claude');
    const files = [join(home, 'settings.json'), join(projectPath, '.claude', 'settings.json'), join(projectPath, '.claude', 'settings.local.json'), MANAGED_SETTINGS];
    const settings: RecordValue[] = [];
    for (const value of await Promise.all(files.map(readJson))) {
      const body = object(value);
      if (body) settings.push(body);
    }
    if (settings.some(setting => setting.disableAllHooks === true)) return false;
    if (settings.some(declaresSessionEnd)) return true;
    for (const path of await enabledPluginPaths(settings, home)) {
      const hooksFile = await readJson(join(path, 'hooks', 'hooks.json'));
      if (declaresSessionEnd(hooksFile)) return true;
      const manifest = object(await readJson(join(path, '.claude-plugin', 'plugin.json')));
      // Manifest hooks may be inline definitions or a path relative to the plugin directory. Read the referenced file for strings.
      const declared = manifest?.hooks;
      if (typeof declared === 'string') {
        if (declaresSessionEnd(await readJson(join(path, declared)))) return true;
      } else if (declaresSessionEnd(declared !== undefined ? { hooks: declared } : undefined)) return true;
    }
    return false;
  } catch { return true; }
}
