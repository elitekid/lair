// Compare and synchronize settings via settings-read and settings-write.
// Expose only public keys. Validate all keys before committing settings once.
// Inject only required functions without importing the service or runtime.
import { ENGINE_IDS, type EngineId } from '../../shared/contracts';
import { WireError, wire } from '../../shared/i18n/wire';
import { LEGACY_COMPACT_VALUES } from '../../shared/requests/settings-compare';
import { SUB_SESSION_LIMITS } from '../../shared/sub-session-types';
import type { SettingsApplyItem, SettingsRequest, SettingsRow, SettingsSnapshot, SettingsValue } from '../../shared/requests/settings-compare';
import type { AppRequestHandlers } from '../requests/types';
import type { AppSettings } from '../store';
import { type SettingsReadView, mapEngines, parseReplySummaryModels, REPLY_SUMMARY_MODELS_KEY, sameValue, savedMap, SETTING_KEYS } from './keys';

export type SettingsCompareKind = SettingsRequest['kind'];

export interface SettingsCompareDeps {
  /** Current read-only settings. */
  settings(): SettingsReadView;
  /** Commit settings once via commitSettings. Preserve memory if saving throws. */
  commitSettings(edit: (draft: AppSettings) => void): void;
  /** Whether the engine is enabled and ready on this computer. */
  engineReady(engine: EngineId): boolean;
  /** Engine ID to model ID map in reply summary storage, separate from the settings file. */
  replySummaryModels(): Record<string, string>;
  setReplySummaryModels(models: Record<string, string>): void;
  /** Reevaluate queued requests after a concurrency limit change. */
  subSessionLimitChanged(): void;
  changed(): void;
}

const refuse = (): WireError => new WireError(wire('wireWork.request.inputShape'), '설정 키나 값이 올바르지 않아.');

export function createSettingsCompareRequests(deps: SettingsCompareDeps) {
  const ready = (): string[] => ENGINE_IDS.filter(engine => deps.engineReady(engine));

  function read(autoCompactFree = false, subSessionFree = false): SettingsSnapshot {
    const settings = deps.settings();
    const rows: SettingsRow[] = Object.entries(SETTING_KEYS).map(([key, spec]) => {
      const value = spec.read(settings);
      const needs = spec.needs?.(value) ?? [];
      return { key, group: spec.group, value, ...(needs.length ? { needsEngine: needs } : {}) };
    });
    const models = savedMap(deps.replySummaryModels());
    rows.push({ key: REPLY_SUMMARY_MODELS_KEY, group: 'replySummary', value: models, ...(Object.keys(models).length ? { needsEngine: mapEngines(models) } : {}) });
    // Older readers reject the entire write if they pull an unsupported threshold or sub-chat limit.
    const readable = (row: SettingsRow): boolean => (autoCompactFree || row.key !== 'autoCompactTokens' || LEGACY_COMPACT_VALUES.includes(row.value))
      && (subSessionFree || row.key !== 'subSessionRunning' || (typeof row.value === 'number' && row.value <= SUB_SESSION_LIMITS.legacyRunningMax));
    return {
      rows: rows.filter(readable),
      engines: ready(),
    };
  }

  function write(request: Extract<SettingsRequest, { kind: 'settings-write' }>): SettingsApplyItem[] {
    if (request.confirmed !== true || !Array.isArray(request.changes)) throw refuse();
    // 1) Reject the entire request for unknown or excluded keys, duplicates or out-of-range values.
    const seen = new Set<string>();
    const parsed: { key: string; value: SettingsValue }[] = [];
    for (const { key, value } of request.changes) {
      const isModels = key === REPLY_SUMMARY_MODELS_KEY;
      const spec = Object.hasOwn(SETTING_KEYS, key) ? SETTING_KEYS[key] : undefined;
      if ((!spec && !isModels) || seen.has(key)) throw refuse();
      seen.add(key);
      const next = isModels ? parseReplySummaryModels(value) : spec!.parse(value);
      if (next === undefined) throw refuse();
      parsed.push({ key, value: next });
    }
    // 2) Check engine readiness per key. Report identical values as unchanged without writing.
    const settings = deps.settings();
    const items: SettingsApplyItem[] = [];
    const todo: { key: string; value: SettingsValue }[] = [];
    let models: Record<string, string> | undefined;
    for (const { key, value } of parsed) {
      const isModels = key === REPLY_SUMMARY_MODELS_KEY;
      const needs = isModels ? mapEngines(value) : SETTING_KEYS[key].needs?.(value) ?? [];
      if (needs.some(engine => !deps.engineReady(engine as EngineId))) { items.push({ key, status: 'rejected', reason: 'engine-missing' }); continue; }
      if (isModels) {
        const current = savedMap(deps.replySummaryModels());
        const merged = { ...current, ...value as Record<string, string> };
        if (sameValue(current, merged)) { items.push({ key, status: 'unchanged' }); continue; }
        models = merged;
        items.push({ key, status: 'applied' });
        continue;
      }
      if (sameValue(SETTING_KEYS[key].read(settings), value)) { items.push({ key, status: 'unchanged' }); continue; }
      todo.push({ key, value });
      items.push({ key, status: 'applied' });
    }
    // 3) Commit settings once, then write summary models once to their table. Skip the second write if the first throws.
    if (todo.length) deps.commitSettings(draft => { for (const { key, value } of todo) SETTING_KEYS[key].write(draft, value); });
    // If summary model storage fails, report only that row as failed because settings already persisted.
    if (models) try { deps.setReplySummaryModels(models); } catch { for (const item of items) if (item.key === REPLY_SUMMARY_MODELS_KEY) { item.status = 'rejected'; item.reason = 'failed'; } models = undefined; }
    if (todo.some(item => item.key === 'subSessionRunning')) deps.subSessionLimitChanged();
    if (todo.length || models) deps.changed();
    return items;
  }

  return { read, write };
}

export function settingsCompareHandlers(a: ReturnType<typeof createSettingsCompareRequests>): AppRequestHandlers<SettingsCompareKind> {
  return {
    'settings-read': request => a.read(request.autoCompactFree, request.subSessionFree),
    'settings-write': request => a.write(request),
  };
}
