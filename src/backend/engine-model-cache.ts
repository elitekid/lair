// Cache reported models per engine and account in engine_models for checks that cannot retrieve a list.
// Read the DB once at startup via load, then use memory. Write only when list contents change, ignoring timestamps.
import type { EngineId, EngineInfo, EngineModel } from '../shared/contracts';
import { bindListedSelection } from '../logic/listed-model';
import { decisionListedModel, registeredSelection } from './process-decision-state';
import { processes } from './process-native';

export { processes as modelProcesses };

interface ModelColumns {
  ids: string[];
  aliases: string[];
  last?: {
    engine: string;
    id: string;
    mode: 0 | 1 | 2 | 3;
    index: number;
  };
}
const modelColumns = new WeakMap<readonly EngineModel[], ModelColumns>();
const fallbackColumns = new WeakMap<readonly string[], ModelColumns>();

// Even when fallback lists share columns, compare against the current list once per lookup and update only changed fields.
function syncColumns(models: readonly EngineModel[], columns: ModelColumns): void {
  const { ids, aliases } = columns;
  if (ids.length !== models.length) {
    columns.last = undefined;
    ids.length = models.length;
  }
  let aliasEnd = 0;
  for (let i = 0; i < models.length; i++) {
    const { id, resolvedModel } = models[i];
    if (id !== ids[i]) {
      columns.last = undefined;
      ids[i] = id;
    }
    const alias = typeof resolvedModel === 'string' ? resolvedModel : '';
    if (alias) aliasEnd = i + 1;
    if (alias === (aliases[i] ?? '')) continue;
    columns.last = undefined;
    while (aliases.length < i) aliases.push('');
    aliases[i] = alias;
  }
  if (aliases.length > aliasEnd) aliases.length = aliasEnd;
}

/** Share only lookup columns and the previous index. Rebuild models and translation keys on each call. */
export function fallbackModels(ids: readonly string[], create: (id: string) => EngineModel): EngineModel[] {
  const models = ids.map(create);
  let columns = fallbackColumns.get(ids);
  if (!columns) {
    columns = { ids: [], aliases: [] };
    fallbackColumns.set(ids, columns);
  }
  modelColumns.set(models, columns);
  return models;
}

bindListedSelection((models, engine, id, mode) => {
  const known = registeredSelection(models, engine, id, mode);
  if (known !== undefined) return known;
  let columns = modelColumns.get(models);
  if (!columns) {
    columns = { ids: [], aliases: [] };
    modelColumns.set(models, columns);
  }
  syncColumns(models, columns);
  const last = columns.last;
  if (last && last.engine === engine && last.id === id && last.mode === mode) return last.index;
  const index = decisionListedModel(engine, id, mode, columns.ids, columns.aliases, !last);
  columns.last = { engine, id, mode, index };
  return index;
});

/** Only the three SessionStore methods needed here. */
export interface EngineModelStore {
  readEngineModels(): Map<string, unknown>;
  saveEngineModels(key: string, value: unknown): void;
  removeEngineModels(key: string): void;
}

interface SavedModels { models: EngineModel[]; version?: string; checkedAt: string }

/** Model source for ai_targets. saved means the current status list came from storage. */
export type EngineModelsSource = 'reported' | 'saved' | 'fallback';

/** Storage key is the engine ID for the default account and `${engine}:${accountId}` for additional accounts. */
export function modelKey(engine: EngineId, accountId?: string): string {
  return accountId ? `${engine}:${accountId}` : engine;
}

/** Carry saved compaction ranges over to a list reported without them by the same engine version. A name that fell back to the ID is still the same model. */
function withRanges(models: EngineModel[], saved: { models: EngineModel[]; version?: string } | undefined, version: string | undefined): EngineModel[] {
  if (!saved || !version || saved.version !== version || models.every(model => model.compact)) return models;
  return models.map(model => {
    const compact = model.compact ? undefined : saved.models.find(item => item.id === model.id && (item.label === model.label || model.label === model.id) && item.resolvedModel === model.resolvedModel)?.compact;
    return compact ? { ...model, compact } : model;
  });
}

function readSavedModels(value: unknown): EngineModel[] | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { models } = value as Record<string, unknown>;
  if (!Array.isArray(models) || !models.length) return undefined;
  for (let i = 0; i < models.length; i++) {
    const item = models[i];
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || typeof item.label !== 'string') return undefined;
  }
  return models;
}

export function createEngineModelCache(store: EngineModelStore) {
  // Only stored rows need the timestamp.
  const saved = new Map<string, { models: EngineModel[]; version?: string; fingerprint?: string }>();
  /** Keys using saved lists in current status. Remove when a reported list takes effect. */
  const showingSaved = new Set<string>();
  let loaded = false;

  /** Persist changed reported lists only. On write failure leave memory unchanged so the next check retries. */
  function remember(key: string, models: EngineModel[], version?: string): void {
    showingSaved.delete(key);
    const before = saved.get(key);
    if (before?.models === models) return;
    // Serialize once as in the DB to avoid enumerating the previous list again on the next check.
    const fingerprint = JSON.stringify(models);
    if (before && processes().sameModels(before.fingerprint ??= JSON.stringify(before.models),
      fingerprint, before.models.length, models.length) && before.version === version) return;
    const checkedAt = new Date().toISOString();
    const row: SavedModels = version ? { models, version, checkedAt } : { models, checkedAt };
    try {
      store.saveEngineModels(key, row);
      saved.set(key, { models, version, fingerprint });
    } catch (error) { console.error(`[lair-engine] 모델 목록을 저장하지 못했어(${key}). ${error instanceof Error ? error.message : String(error)}`); }
  }

  /** Fill an empty list from storage without changing status. If unavailable leave it alone (engine-views supplies UI fallbacks). */
  function restoreMissing(key: string, info: EngineInfo): EngineInfo {
    const models = saved.get(key)?.models;
    if (!models) { showingSaved.delete(key); return info; }
    showingSaved.add(key);
    return { ...info, models };
  }

  return {
    /** Load stored rows into memory once at startup. Delete rows for additional accounts removed outside the app. */
    load(accountIds: readonly string[]): void {
      if (loaded) return;
      loaded = true;
      let rows: Map<string, unknown>;
      try { rows = store.readEngineModels(); } catch (error) {
        console.error(`[lair-engine] 저장된 모델 목록을 읽지 못했어. ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      let known: Set<string> | undefined;
      // Validate the list directly from storage without allocating a [key, value] array per row.
      rows.forEach((value, key) => {
        const at = key.indexOf(':');
        if (at >= 0) {
          if (accountIds.length) known ??= new Set(accountIds);
          if (!known?.has(key.slice(at + 1))) {
            try { store.removeEngineModels(key); } catch { /* Retry at next startup. */ }
            return;
          }
        }
        const models = readSavedModels(value);
        const version = (value as Partial<SavedModels>)?.version;
        if (models) saved.set(key, { models, ...(typeof version === 'string' ? { version } : {}) });
      });
    },
    /** Prefill at startup and reuse when checks fail. */
    withSaved(key: string, info: EngineInfo): EngineInfo {
      return info.models?.length ? info : restoreMissing(key, info);
    },
    /**
     * For a check result that passed the generation check and will be applied, persist any reported list or supply the saved one.
     * Call synchronously just before applying. Filter deleted accounts and late results first to avoid reviving rows.
     */
    applied(key: string, info: EngineInfo): EngineInfo {
      if (!info.models?.length) return restoreMissing(key, info);
      const models = withRanges(info.models, saved.get(key), info.version);
      remember(key, models, info.version);
      return models === info.models ? info : { ...info, models };
    },
    remember,
    /** Delete the saved row on account removal, locating it by account ID even without the engine. */
    forgetAccount(accountId: string): void {
      for (const key of saved.keys()) {
        const at = key.indexOf(':');
        if (at < 0 || key.length !== at + 1 + accountId.length || !key.endsWith(accountId)) continue;
        saved.delete(key);
        showingSaved.delete(key);
        try { store.removeEngineModels(key); } catch (error) { console.error(`[lair-engine] 지운 계정의 모델 목록을 지우지 못했어. ${error instanceof Error ? error.message : String(error)}`); }
      }
    },
    /**
     * ai_targets source is fallback (UI defaults) without a status list, saved for a stored list, otherwise reported.
     * savedAccounts lists additional account IDs using stored lists for this engine.
     */
    aiSource(engine: EngineId, models: readonly EngineModel[] | undefined): { modelsSource: EngineModelsSource; savedAccounts?: string[] } {
      const modelsSource: EngineModelsSource = !models?.length ? 'fallback' : showingSaved.has(engine) ? 'saved' : 'reported';
      if (!showingSaved.size) return { modelsSource };
      let savedAccounts: string[] | undefined;
      for (const key of showingSaved) {
        if (key[engine.length] !== ':' || !key.startsWith(engine)) continue;
        savedAccounts ??= [];
        savedAccounts.push(key.slice(engine.length + 1));
      }
      return savedAccounts ? { modelsSource, savedAccounts } : { modelsSource };
    },
  };
}

export type EngineModelCache = ReturnType<typeof createEngineModelCache>;
