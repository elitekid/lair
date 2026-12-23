// Pure identity functions give importSets, pane-sets.ts and pane-sets-sync.ts the same pane set keys.
// The backend compares keys atomically in a transaction to prevent duplicate imports from concurrent windows.
import { t as panesText } from '../shared/i18n/panes';
import { PANE_SET_NAME_MAX } from '../shared/pane-sets-policy';
import type { PaneSetRecord } from '../shared/requests/pane-sets';

interface ShapeLayout { tree: unknown; panes: Record<string, unknown> }

/** Collapse whitespace, trim and truncate set names to the limit. Return an empty string for non-strings. */
export function cleanSetName(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, PANE_SET_NAME_MAX).replace(/[\uD800-\uDBFF]$/, '') : '';
}

/** For legacy saves without auto, read trailing digits N and return N only for an exact Korean or English default name generated with t.in. */
export function legacyAuto(name: string): number | undefined {
  const digits = /(\d+)$/.exec(name)?.[1];
  const n = digits ? Number(digits) : 0;
  if (!Number.isSafeInteger(n) || n < 1) return undefined;
  return name === panesText.in('ko', 'panes.sets.defaultName', { n }) || name === panesText.in('en', 'panes.sets.defaultName', { n }) ? n : undefined;
}

/** Serialize the tree and each pane's sessionId and terminal independently of key order and pane IDs. Throw on malformed layouts. */
function layoutShape(layout: ShapeLayout): string {
  const node = (tree: unknown): string => {
    const item = tree as { type?: unknown; dir?: unknown; sizeA?: unknown; a?: unknown; b?: unknown; paneId?: unknown } | null;
    if (!item || typeof item !== 'object') throw new Error('tree');
    if (item.type === 'split') return `[${String(item.dir)},${String(item.sizeA)},${node(item.a)},${node(item.b)}]`;
    if (item.type !== 'leaf' || typeof item.paneId !== 'string') throw new Error('tree');
    return JSON.stringify(layout.panes[item.paneId] ?? null, (_key, value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value);
  };
  return node(layout.tree);
}

/**
 * Ignore set IDs. Return null to skip copies, empty names and unreadable layouts, even when named.
 * Default names (auto ≥ 1) must match both name and layout. Custom names need only match after normalization.
 */
export function setIdentity(record: PaneSetRecord): string | null {
  try {
    if (typeof record.id !== 'string' || !record.id || record.copy) return null;
    const name = cleanSetName(record.name);
    const layout = record.layout as Partial<ShapeLayout> | null;
    if (!name || !layout || typeof layout.panes !== 'object' || !layout.panes) return null;
    const auto = typeof record.auto === 'number' && Number.isSafeInteger(record.auto) && record.auto >= 0 ? record.auto : legacyAuto(name) ?? 0;
    const shape = layoutShape({ tree: layout.tree, panes: layout.panes });
    return auto >= 1 ? `auto:${name}:${shape}` : `name:${name}`;
  } catch { return null; }
}
