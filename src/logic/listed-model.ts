import type { EngineId } from '../shared/contracts';
import type { ModelCompactRange } from '../shared/context-limits';
import { STORED_MODEL_FALLBACKS, type EngineModel } from '../shared/engine-model';

export type ListedModelIndex = (models: readonly EngineModel[], engine: string, id: string,
  fallback: string, baseFallback: string, mode: 0 | 1 | 2 | 3) => number | undefined;

type Selection = (models: readonly EngineModel[], engine: string, id: string, mode: 0 | 1 | 2 | 3) => number;
let select: Selection | undefined;

export function bindListedSelection(selection: Selection): void {
  select = selection;
}

// Existing index contract bound only in renderer and web bundles.
export function bindListedModelIndex(find: ListedModelIndex): void {
  select = (models, engine, id, mode) => {
    if (mode === 0) return (find(models, engine, id, '', '', mode) ?? -1) * 3;
    return screenSelection(find, models, engine, id, mode);
  };
}

function screenSelection(find: ListedModelIndex, models: readonly EngineModel[], engine: string, id: string,
  mode: 1 | 2 | 3): number {
  const base = engine === 'claude' && /\[1m\]$/i.test(id) ? id.slice(0, -4) : undefined;
  const capabilities = mode !== 2;
  const storedId = capabilities && Object.hasOwn(STORED_MODEL_FALLBACKS, id) ? STORED_MODEL_FALLBACKS[id] : undefined;
  const baseStoredId = capabilities && base !== undefined && Object.hasOwn(STORED_MODEL_FALLBACKS, base)
    ? STORED_MODEL_FALLBACKS[base] : undefined;
  const index = find(models, engine, id, storedId ?? '', baseStoredId ?? '', mode);
  if (index === undefined || index < 0) return -1;
  const item = models[index];
  if (!item || mode === 1 || item.id === id || item.resolvedModel === id) return index * 3;
  const sameBase = base !== undefined && (item.id === base || item.resolvedModel === base);
  return index * 3 + (sameBase ? 1 : 2);
}

export function sameListedModel(models: readonly EngineModel[] | undefined, id: string): EngineModel | undefined {
  return lookup(models, id, undefined, 0);
}

function lookup(models: readonly EngineModel[] | undefined, id: string, engine: EngineId | undefined,
  mode: 0 | 1 | 2 | 3): EngineModel | undefined {
  if (!models?.length) return undefined;
  if (!select) throw new Error('listedModelIndex is not bound');
  const selection = select(models, engine ?? '', id, mode);
  if (selection < 0) return undefined;
  const item = models[Math.floor(selection / 3)];
  const style = selection % 3;
  if (!style) return item;
  const label = style === 1 ? `${item.label} [1m]` : id;
  return { ...item, id, label, labelI18n: undefined, note: undefined, noteI18n: undefined };
}

/** Allow stored ID fallbacks and Claude family aliases only for capability checks. */
export function listedModel(models: readonly EngineModel[] | undefined, id: string): EngineModel | undefined {
  return lookup(models, id, undefined, 1);
}

/** Prefer the requested ID. Strip context markers only for Claude because brackets are part of custom Codex connection names. */
export function engineListedModel(engine: EngineId, models: readonly EngineModel[] | undefined, id: string): EngineModel | undefined {
  return lookup(models, id, engine, 1);
}

/** Display-only labels preserve the model version and explicit context option. */
export function displayedModel(engine: EngineId, models: readonly EngineModel[] | undefined, id: string): EngineModel | undefined {
  return lookup(models, id, engine, 2);
}

/** Show the stored ID in place for the same model. Keep distinct versions and context options as separate choices. */
export function withStored(models: EngineModel[], current: string | undefined, engine: EngineId): EngineModel[] {
  if (!current) return models;
  const entry = lookup(models, current, engine, 3);
  if (!entry) return models;
  if (entry.id !== current) return models.map(item => item === entry ? { ...item, id: current } : item);
  const resolved = entry.resolvedModel ?? current;
  let present = false;
  let unique: EngineModel[] | undefined;
  for (let i = 0; i < models.length; i++) {
    const item = models[i];
    if (item === entry) present = true;
    else if ((item.resolvedModel ?? item.id) === resolved) {
      unique ??= models.slice(0, i);
      continue;
    }
    unique?.push(item);
  }
  return present ? unique ?? models : [...models, entry];
}

/** Threshold range of a model in the engine's list, or undefined if unknown. A 1M variant matched to its base entry has a different window. */
export function modelCompactRange(engine: EngineId, models: readonly EngineModel[] | undefined, model: string): ModelCompactRange | undefined {
  const listed = engineListedModel(engine, models, model);
  if (engine === 'claude' && /\[1m\]$/i.test(model) && listed && !/\[1m\]$/i.test(listed.resolvedModel ?? listed.id)) return undefined;
  return listed?.compact;
}
