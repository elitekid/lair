// Evaluate persistent command approvals per conversation. Pure functions take narrow inputs without importing service or storage classes.
// Match engine, tool type, command text and working directory literally. No prefixes or patterns.
import { ENGINE_IDS } from '../shared/contracts';
import { COMMAND_ALLOWS_MAX, COMMAND_ALLOWS_PAGE, COMMAND_ALLOW_COMMAND_MAX, type CommandAllow, type CommandAllowList } from '../shared/requests/command-allows';
import { COMMAND_ALLOW_TOOLS as TOOLS } from '../shared/schedule-lists';
import { PATH_MAX } from './input-limits';

/** Approval entry without id, at or from. */
export type CommandAllowKey = Pick<CommandAllow, 'engine' | 'tool' | 'command' | 'cwd'>;

/** Do the keys match exactly? */
export function sameCommandAllowKey(a: CommandAllowKey, b: CommandAllowKey): boolean {
  return a.engine === b.engine && a.tool === b.tool && a.command === b.command && a.cwd === b.cwd;
}

/** Only mark repeat if the adapter submits the original command within the length limit, without redaction or truncation. */
export function repeatableCommand(shown: string, original: string): boolean {
  return shown === original && shown.length > 0 && shown.length <= COMMAND_ALLOW_COMMAND_MAX;
}

/** Is the key listed? */
export function findCommandAllow(list: readonly CommandAllow[] | undefined, key: CommandAllowKey): CommandAllow | undefined {
  return list?.find(item => sameCommandAllowKey(item, key));
}

/**
 * Return a new list. Update only at and from for an existing key, preserving position and id, or append a new entry.
 * Above COMMAND_ALLOWS_MAX, evict the oldest by at first. Leave the input unchanged.
 */
export function addCommandAllow(list: readonly CommandAllow[] | undefined, next: CommandAllow): CommandAllow[] {
  const items = (list ?? []).map(item => ({ ...item }));
  const same = items.find(item => sameCommandAllowKey(item, next));
  if (same) {
    same.at = next.at;
    if (next.from) same.from = next.from; else delete same.from;
  } else items.push({ ...next });
  while (items.length > COMMAND_ALLOWS_MAX) {
    let oldest = 0;
    items.forEach((item, index) => { if (item.at < items[oldest].at) oldest = index; });
    items.splice(oldest, 1);
  }
  return items;
}

/** Remove by id without mutating the input. Return removed as false for an unknown id. */
export function removeCommandAllow(list: readonly CommandAllow[] | undefined, allowId: string): { items: CommandAllow[]; removed: boolean } {
  const items = (list ?? []).filter(item => item.id !== allowId);
  return { items, removed: items.length !== (list ?? []).length };
}

/** Return COMMAND_ALLOWS_PAGE entries from offset or the start if invalid. Include nextOffset if more remain. */
export function commandAllowPage(list: readonly CommandAllow[] | undefined, offset: unknown): CommandAllowList {
  const all = list ?? [];
  const from = typeof offset === 'number' && Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
  const items = all.slice(from, from + COMMAND_ALLOWS_PAGE).map(item => ({ ...item }));
  const end = from + items.length;
  return { items, total: all.length, ...(end < all.length ? { nextOffset: end } : {}) };
}

/** Does a stored entry have the expected shape? */
function validCommandAllow(value: unknown): value is CommandAllow {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return typeof item.id === 'string' && item.id.length > 0 && item.id.length <= 128
    && typeof item.engine === 'string' && (ENGINE_IDS as readonly string[]).includes(item.engine)
    && typeof item.tool === 'string' && (TOOLS as readonly string[]).includes(item.tool)
    && typeof item.command === 'string' && item.command.trim().length > 0 && item.command.length <= COMMAND_ALLOW_COMMAND_MAX
    && typeof item.cwd === 'string' && item.cwd.length > 0 && item.cwd.length <= PATH_MAX
    && typeof item.at === 'string' && item.at.length <= 40 && !Number.isNaN(Date.parse(item.at))
    && (item.from === undefined || item.from === 'local' || item.from === 'device');
}

/**
 * Validate stored commandAllows. Drop malformed entries and duplicate ids or keys, keeping only the last 50 additions if over the limit.
 * Copy known fields into fresh objects. Return an empty array if none survive.
 */
export function readCommandAllows(value: unknown): CommandAllow[] {
  if (!Array.isArray(value)) return [];
  const kept: CommandAllow[] = [];
  for (const item of value) {
    if (!validCommandAllow(item)) continue;
    if (kept.some(known => known.id === item.id || sameCommandAllowKey(known, item))) continue;
    kept.push({ id: item.id, engine: item.engine, tool: item.tool, command: item.command, cwd: item.cwd, at: item.at, ...(item.from ? { from: item.from } : {}) });
  }
  return kept.slice(-COMMAND_ALLOWS_MAX);
}
