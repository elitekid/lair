// Name, target engines and on/off state of one memory in the settings list. Expiration fields live in expiry-ui.ts.
import { ENGINE_LABELS, type CommonMemory, type EngineId } from '../shared/contracts.js';
import { PUBLIC_ENGINE_IDS } from '../shared/engine-release-data.js';
import { COMMON_RULE_TITLE_LIMIT } from '../shared/rules-types.js';
import { GUEST_FEATURE_MEMORY_OPTIONS } from '../remote/shared.js';
import { instructionAccounts, isPublicEngine } from '../logic/engines.js';
import { t as settingsText } from '../shared/i18n/settings.js';
import { t as startText } from '../shared/i18n/start.js';
import { waitFeatures } from './expiry-ui.js';
import { hostFeaturesKnown, hostSupports } from './host-features.js';
import { app } from './state.js';
import { node } from './util.js';

/** Older hosts drop these fields and would send the memory to every engine, so hide the controls there. */
export const memoryOptionsSupported = (): boolean => hostSupports(GUEST_FEATURE_MEMORY_OPTIONS);

/** Form selection kept across redraws. engines null means every engine, including ones added later. */
export interface MemoryOptions { title: string; engines: EngineId[] | null }
export const newMemoryOptions = (item?: CommonMemory): MemoryOptions => ({ title: item?.title ?? '', engines: item?.engines ? [...item.engines] : null });

export const sameEngines = (a: readonly EngineId[] | null | undefined, b: readonly EngineId[] | null | undefined): boolean =>
  a && b ? a.length === b.length && a.every(id => b.includes(id)) : !a === !b;

/** Engine names for a memory limited to some engines, null when it goes to every public engine. */
export function engineNames(engines: readonly EngineId[] | undefined): string | null {
  if (!engines) return null;
  const shown = engines.filter(isPublicEngine);
  if (shown.length === PUBLIC_ENGINE_IDS.length) return null;
  return shown.map(id => ENGINE_LABELS[id]).join(', ') || settingsText('settings.ai.none');
}

export interface MemoryOptionFields { title: HTMLElement; engines: HTMLElement; valid: () => boolean; refresh: () => void }

/** Name input and engine picker writing into the given state. saved holds the stored engines so an untouched selection stays valid. */
export function memoryOptionFields(state: MemoryOptions, opts: { saved?: readonly EngineId[]; onChange: () => void }): MemoryOptionFields {
  const title = node('input', 'lair-input lair-cm-name') as HTMLInputElement;
  title.type = 'text';
  title.maxLength = COMMON_RULE_TITLE_LIMIT;
  title.placeholder = startText('start.memory.name');
  title.setAttribute('aria-label', title.placeholder);
  title.addEventListener('input', () => { state.title = title.value; opts.onChange(); });

  const box = node('div', 'lair-cm-engines');
  const pick = node('select', 'lair-cm-scope') as HTMLSelectElement;
  pick.setAttribute('aria-label', startText('start.memory.engines'));
  pick.add(new Option(settingsText('settings.ai.allEngines'), 'all'));
  pick.add(new Option(startText('start.memory.enginesSome'), 'some'));
  const checks = node('div', 'ai-checks');
  const snapshot = app.snapshot;
  const active = snapshot ? [...instructionAccounts(snapshot.engines, snapshot).keys()] : [];
  const ids = PUBLIC_ENGINE_IDS.filter(id => active.includes(id) || opts.saved?.includes(id));
  const inputs = ids.map(id => {
    const label = node('label', 'sp-check');
    const input = node('input') as HTMLInputElement;
    input.type = 'checkbox';
    input.addEventListener('change', () => {
      state.engines = ids.filter(other => other === id ? input.checked : state.engines?.includes(other));
      opts.onChange();
    });
    label.append(input, ' ', ENGINE_LABELS[id]);
    checks.append(label);
    return { id, input };
  });
  pick.addEventListener('change', () => { state.engines = pick.value === 'all' ? null : [...(opts.saved ?? [])]; refresh(); opts.onChange(); });
  box.append(pick, checks);

  function refresh() {
    title.value = state.title;
    pick.value = state.engines ? 'some' : 'all';
    checks.hidden = !state.engines;
    for (const { id, input } of inputs) input.checked = state.engines?.includes(id) ?? false;
  }
  refresh();
  const show = () => { title.hidden = box.hidden = !memoryOptionsSupported(); };
  show();
  if (box.hidden && !hostFeaturesKnown()) waitFeatures(box, () => { show(); opts.onChange(); });
  return { title, engines: box, valid: () => !memoryOptionsSupported() || !state.engines || state.engines.length > 0 || sameEngines(state.engines, opts.saved), refresh };
}
