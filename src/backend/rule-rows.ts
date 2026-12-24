// Keep shared rules as rows in the shared memory table. Settings hold only the linked files, the save time and the revision.
import { randomUUID } from 'node:crypto';
import type { CommonMemory } from '../shared/common-memory-types';
import type { CommonRuleBlock, RuleScope } from '../shared/rules-types';
import { ENGINE_IDS } from '../shared/contracts';
import type { CommonMemoryTables, RuleRow } from './common-memory-store';
import type { AppSettings } from './store-types';

/** id is the row the block came from. It stays in the backend and is removed from every view. */
export type RuleBlock = CommonRuleBlock & { id?: string };
type RulesSetting = Pick<AppSettings, 'commonRules'>;
const PLACES: readonly RuleScope[] = ['user', 'workspace'];

const blockOf = (row: CommonMemory): RuleBlock => ({ id: row.id, ...(row.projectId ? { projectId: row.projectId } : {}), ...(row.how === 'imported' ? { imported: true } : {}),
  ...(row.source ? { sourceSessionId: row.source.sessionId } : {}), ...(row.title ? { title: row.title } : {}), text: row.text, engines: row.engines ?? [...ENGINE_IDS], enabled: row.enabled !== false });
const contentOf = (block: CommonRuleBlock) => JSON.stringify([block.text, block.projectId, block.title, block.engines, block.enabled, Boolean(block.imported), block.sourceSessionId]);
const columnsOf = (block: CommonRuleBlock) => ({ scope: block.projectId ? 'project' as const : 'global' as const, projectId: block.projectId, text: block.text, engines: block.engines,
  enabled: block.enabled, title: block.title, how: block.imported ? 'imported' as const : 'manual' as const, sourceSessionId: block.sourceSessionId });

/** Settings with the stored rule rows as their blocks. Expired rows count in the revision, so a screen that still shows one cannot save it back. */
export function settingsWithRules<T extends RulesSetting>(settings: T, tables: CommonMemoryTables): T {
  const rows = tables.list().filter(row => row.place);
  if (!rows.length) return settings;
  const now = new Date().toISOString();
  const commonRules = { ...settings.commonRules };
  for (const place of PLACES) {
    const all = rows.filter(row => row.place === place);
    const live = all.filter(row => !row.expiresAt || row.expiresAt > now);
    const setting = commonRules[place];
    if (!setting && !all.length) continue;
    commonRules[place] = { ...setting, updatedAt: setting?.updatedAt ?? all[0].updatedAt, revision: (setting?.revision ?? 0) + all.length - live.length, blocks: live.map(blockOf) };
  }
  return { ...settings, commonRules };
}

/** Save one scope's rules in order. Match each block to its row first, then to equal content, then to what is left, so edits keep the row's history and end time. */
export function saveRuleRows(tables: CommonMemoryTables, place: RuleScope, blocks: readonly RuleBlock[]): void {
  const rows = tables.list(Date.now()).filter(row => row.place === place);
  const left = new Map(rows.map(row => [row.id, row]));
  const picked: Array<CommonMemory | undefined> = blocks.map(() => undefined);
  const claim = (match: (block: RuleBlock) => CommonMemory | undefined) => blocks.forEach((block, index) => {
    if (picked[index]) return;
    const row = match(block);
    if (row && left.delete(row.id)) picked[index] = row;
  });
  claim(block => block.id ? left.get(block.id) : undefined);
  claim(block => [...left.values()].find(row => contentOf(blockOf(row)) === contentOf(block)));
  claim(block => block.id ? undefined : left.values().next().value);
  const at = new Date().toISOString();
  const adds: RuleRow[] = [];
  const edits: Array<Omit<RuleRow, 'place' | 'at' | 'expiresAt'>> = [];
  const order = blocks.map((block, index) => {
    const row = picked[index];
    if (row) {
      if (contentOf(blockOf(row)) !== contentOf(block)) edits.push({ id: row.id, ...columnsOf(block) });
      return row.id;
    }
    // A block split from an existing row keeps that row's end time.
    const id = randomUUID();
    adds.push({ id, place, at, ...columnsOf(block), expiresAt: rows.find(item => item.id === block.id)?.expiresAt });
    return id;
  });
  tables.saveRules({ at, remove: [...left.keys()], edits, adds, order });
}

/** Move rules that older versions kept in settings into the memory table, keeping order, targets, on or off state and source. Runs again after a crash or an older backup. */
export function adoptRules<T extends RulesSetting>(settings: T, tables: CommonMemoryTables): T {
  const old = PLACES.flatMap(place => (settings.commonRules?.[place]?.blocks ?? []).map(block => ({ id: randomUUID(), place, at: settings.commonRules![place]!.updatedAt, ...columnsOf(block) })));
  if (!old.length) return settings;
  tables.saveRules({ at: new Date().toISOString(), remove: [], edits: [], adds: old, order: old.map(row => row.id), adopt: true });
  const commonRules = { ...settings.commonRules };
  for (const place of PLACES) if (commonRules[place]) commonRules[place] = { ...commonRules[place], blocks: [] };
  return { ...settings, commonRules };
}
