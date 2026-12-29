// The planner reads the same connection used by CommonMemoryTables.saveRules.
// Only Node generates row ids. Numeric order entries refer to new rows by index.
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { ENGINE_IDS, type EngineId, type RuleScope, type CommonRulesView } from '../shared/contracts';
import type { CommonMemoryTables } from './common-memory-store';
import type { AppSettings, CommonRulesSetting } from './store-types';
import { storeNative, type CommonRuleFacts, type CommonRulePaths, type MemoryNative, type RuleViewConfig } from './store-native';
import { decode } from './store-native-settings-calls';

type Change = Parameters<CommonMemoryTables['saveRules']>[0];
type PlannedChange = Omit<Change, 'order'> & { order: (string | number)[] };
export interface RulePlan {
  foreign?: string[]; key?: string; revision?: number; chars?: number; scope?: RuleScope; setting?: CommonRulesSetting; change?: PlannedChange;
  file?: true; write?: true; kind?: 'create' | 'write'; replace?: boolean;
  folder?: string; check?: true; off?: boolean; memory?: boolean; web?: boolean; run?: boolean; engine?: EngineId; account?: string;
  parts?: { scope: RuleScope; index: number; projectId: string; text: string }[];
  answer?: CommonRulesView | Record<string, unknown>; page?: string; restart?: boolean;
}

// The filesystem bridge can't represent a resolved name with non-UTF-8 bytes.
// Return Node's spelling to the planner for the same account and precedence checks.
export function resolvedNames(paths: string[]) {
  return [...new Set(paths)].map(id => {
    try { return { id, root: realpathSync.native(id) }; }
    catch { return { id, root: '' }; }
  });
}

export function rulePlan(tables: CommonMemoryTables, config: RuleViewConfig, paths: CommonRulePaths, facts: CommonRuleFacts, input: unknown): RulePlan {
  const raw = JSON.stringify(input, (_key, value) => typeof value === 'number' && !Number.isFinite(value) ? {} : value);
  const api = storeNative<MemoryNative>();
  let q = paths;
  for (;;) {
    const result = decode<RulePlan>(api.ruSavePlan(tables['db'], config, q, facts, raw));
    if (!result.foreign) return result;
    q = { ...q, foreign: [...q.foreign, ...resolvedNames(result.foreign)] };
  }
}

export function saveRuleRows(tables: CommonMemoryTables, change: PlannedChange): void {
  const adds = change.adds.map(row => ({ ...row, id: randomUUID() }));
  const order = change.order.map(id => typeof id === 'number' ? adds[id]!.id : id);
  tables.saveRules({ ...change, adds, order });
}

export function adoptRules<T extends Pick<AppSettings, 'commonRules'>>(settings: T, tables: CommonMemoryTables): T {
  const result = storeNative<MemoryNative>().ruAdopt(JSON.stringify(settings.commonRules ?? {}), new Date().toISOString(), ENGINE_IDS);
  const plan = JSON.parse(result) as { change?: PlannedChange; settings?: AppSettings['commonRules'] };
  if (!plan.change) return settings;
  saveRuleRows(tables, plan.change);
  return { ...settings, commonRules: plan.settings };
}
