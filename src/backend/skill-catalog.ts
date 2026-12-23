// Official skill description translations (src/shared/skill-catalog.json). Generated during development by scripts/skill-catalog.mjs and read-only in the app.
// Load only in the backend. Keep the potentially large catalog out of the UI bundle.
import { createHash } from 'node:crypto';
import catalogFile from '../shared/skill-catalog.json';
import type { UiLanguage } from '../shared/i18n/core';

interface CatalogEntry { engine: string; name: string; source: string; descHash: string; description: string; ko: string; en: string }

const entries = ((catalogFile as { entries?: CatalogEntry[] }).entries ?? []);
const byHash = new Map<string, CatalogEntry[]>();
for (const entry of entries) {
  const key = `${entry.engine}|${entry.descHash}`;
  const list = byHash.get(key);
  if (list) list.push(entry); else byHash.set(key, [entry]);
}

export function skillDescriptionHash(text: string): string { return createHash('sha256').update(text).digest('hex'); }

/** Look up a UI translation by engine and description hash, preferring a matching name. Return undefined if absent. */
export function catalogTranslation(engine: string, names: readonly string[], text: string, language: UiLanguage): string | undefined {
  const list = byHash.get(`${engine}|${skillDescriptionHash(text)}`);
  if (!list?.length) return undefined;
  const entry = list.find(item => names.includes(item.name)) ?? list[0]!;
  return entry[language] || undefined;
}

/**
 * Exclude official skills from user translation even without a catalog translation. Match directories and types from scripts/skill-catalog.mjs.
 * Identify official Claude marketplace plugins, Codex system skills, bundled Grok skills and built-in agy skills by path or system type.
 */
export function isOfficialSkillSource(engine: string, kind: string, path?: string): boolean {
  const p = (path ?? '').replace(/\\/g, '/');
  // Additional app accounts use account folders in place of .claude or .codex. Match relative paths, including Claude plugin installations under plugins/cache/<marketplace>/….
  if (engine === 'claude') return kind === 'plugin' && /\/plugins\/(cache|marketplaces)\/claude-plugins-official\//.test(p);
  if (engine === 'codex') return kind === 'system' || p.includes('/skills/.system/');
  // Grok bundles default to ~/.grok/bundled/skills. Installed app accounts use engine-homes/grok/<account>/bundled/skills.
  if (engine === 'grok') return /\/bundled\/skills\//.test(p) && (p.includes('/.grok/') || /\/engine-homes\/grok\//.test(p));
  if (engine === 'agy') return p.includes('/.gemini/antigravity-cli/builtin/skills/');
  return false;
}
