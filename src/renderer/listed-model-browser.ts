import { bindListedModelIndex, type ListedModelIndex } from '../logic/listed-model.js';

export { displayedModel, engineListedModel, listedModel, modelCompactRange, sameListedModel, withStored } from '../logic/listed-model.js';

function familyOf(id: string): string | undefined {
  return id.startsWith('claude-') ? /^claude-(opus|sonnet|haiku)-\d+(?:-\d+)*$/.exec(id)?.[1] : undefined;
}

// A direct ID may appear later, so retain only the first position of each other candidate type.
export const browserListedModelIndex: ListedModelIndex = (models, engine, id, storedId, baseStoredId, mode) => {
  const capabilities = mode === 1 || mode === 3;
  const base = mode !== 0 && engine === 'claude' && /\[1m\]$/i.test(id) ? id.slice(0, -4) : undefined;
  const familyId = capabilities ? familyOf(base ?? id) : undefined;
  let resolved: number | undefined;
  let stored: number | undefined;
  let family: number | undefined;
  let directBase: number | undefined;
  let resolvedBase: number | undefined;
  let storedBase: number | undefined;
  for (let i = 0; i < models.length; i++) {
    const item = models[i];
    if (item.id === id) return i;
    if (resolved !== undefined) continue;
    if (item.resolvedModel && item.resolvedModel === id) resolved = i;
    if (capabilities && storedId && item.id === storedId) stored ??= i;
    if (item.id === familyId) family ??= i;
    if (base === undefined || directBase !== undefined) continue;
    if (item.id === base) directBase = i;
    if (item.resolvedModel && item.resolvedModel === base) resolvedBase ??= i;
    if (capabilities && baseStoredId && item.id === baseStoredId) storedBase ??= i;
  }
  const sameBase = directBase ?? resolvedBase;
  const choice = mode === 1 ? stored ?? sameBase : sameBase ?? stored;
  return resolved ?? choice ?? storedBase ?? family ?? -1;
};

bindListedModelIndex(browserListedModelIndex);
