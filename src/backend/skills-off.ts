// Centralize passing skills disabled in Lair chats to each engine run.
// The service calls setSkillsOff at startup and save. Claude claudeArgs, Codex runCodexAppServer and Grok prepareGrokHome read it.
// Listing operations (Claude initialize, Codex skills/list and Grok inspect) ignore this value.
import type { LairCustomSkillRecord, SkillEngine, SkillOff } from '../shared/contracts';
import { customSkillDisableKeys } from './lair-custom-skills';
import { resolve } from 'node:path';
import { withinPath } from './path-compare';

let current: Record<SkillEngine, string[]> = { claude: [], codex: [], grok: [] };
let customRecords: readonly LairCustomSkillRecord[] = [];
let customProjectPaths = new Map<string, string>();
let customNames: ReadonlyMap<string, string> = new Map();

export function setSkillsOff(list: readonly SkillOff[]): void {
  const next: Record<SkillEngine, string[]> = { claude: [], codex: [], grok: [] };
  for (const item of list) if (!next[item.engine].includes(item.key)) next[item.engine].push(item.key);
  current = next;
}

export function setLairCustomSkillContext(records: readonly LairCustomSkillRecord[], projectPaths: ReadonlyMap<string, string>): void {
  customRecords = records;
  customProjectPaths = new Map(projectPaths);
}

/** Current disabled Claude copy names by copy path. Populate asynchronously just before launch. Synchronous argument construction reads only this cache. */
export function setLairCustomSkillNames(names: ReadonlyMap<string, string>): void { customNames = names; }

/** Copy of disabled keys per engine. Claude and Grok use skill names, Codex uses absolute SKILL.md paths. */
export function skillsOffFor(engine: SkillEngine): string[] { return [...current[engine]]; }

/** Check in-memory records alone for disabled manually registered skills in this folder. */
export function customSkillOffAt(engine: 'claude' | 'codex', projectPath: string): boolean {
  const run = resolve(projectPath);
  for (const record of customRecords) {
    if (record.enabled) continue;
    // Global disables apply regardless of the run directory.
    if (record.scope !== 'global') {
      const root = customProjectPaths.get(record.projectId ?? '');
      if (!root) continue;
      if (!withinPath(resolve(root), run)) continue;
    }
    if (record.engines[engine]) return true;
  }
  return false;
}

function mergedKeys(engine: 'claude' | 'codex', projectPath?: string, claudeHome?: string): string[] {
  const base = current[engine];
  // Apply global disables even without a run directory. Compute only the necessary engine keys.
  const custom = customSkillDisableKeys(customRecords, customProjectPaths, projectPath ? resolve(projectPath) : undefined, { engine, names: customNames, ...(claudeHome ? { claudeHome } : {}) });
  const extra = custom[engine];
  if (!extra.length) return base;
  const out = [...base];
  for (const key of extra) if (!out.includes(key)) out.push(key);
  return out;
}

/** TOML basic string for Codex -c values with escaped backslashes, quotes and control characters. */
export function tomlString(value: string): string {
  let out = '"';
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

/** Codex launch -c arguments, empty if none disabled. Merge with [[skills.config]] in the user's config.toml. */
export function codexSkillsOffArgs(projectPath?: string): string[] {
  const paths = mergedKeys('codex', projectPath);
  if (!paths.length) return [];
  return ['-c', `skills.config=[${paths.map(path => `{path=${tomlString(path)},enabled=false}`).join(',')}]`];
}

/** Fields for Claude --settings, empty if none disabled. Reenable by omission without forcing "on". claudeHome identifies an additional account home and is absent for the default. */
export function claudeSkillOverrides(projectPath?: string, claudeHome?: string): { skillOverrides?: Record<string, 'off'> } {
  const names = mergedKeys('claude', projectPath, claudeHome);
  return names.length ? { skillOverrides: Object.fromEntries(names.map(name => [name, 'off' as const])) } : {};
}

/** Append this [skills] section to Grok config.toml. Empty string if none disabled. */
export function grokSkillsOffToml(): string {
  const names = current.grok;
  return names.length ? `\n[skills]\ndisabled = [${names.map(tomlString).join(', ')}]\n` : '';
}
