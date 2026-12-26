// Conversation settings select a quick reply summary model per engine.
// Read models only from existing app.snapshot.engines[engine].models without new requests.
// Reload via reply-summary-settings on each settings opening (onSettingsOpen). Save the full table via reply-summary-settings-set on change.
import { ENGINE_IDS, ENGINE_LABELS, type EngineId } from '../shared/contracts.js';
import { isPublicEngine, visibleEngineIds } from '../logic/engines.js';
import { t } from '../shared/i18n/reply-summary.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { app } from './state.js';
import { inputBlockReason, inputOpen } from './view-only.js';
import { messageOf, node } from './util.js';

type ModelMap = Partial<Record<EngineId, string>>;

let models: ModelMap = {};
let loaded = false;
let loading = false;
/** Hide the row when the runtime host rejects this unsupported request. */
let unsupported = false;
let saving = false;
let status = '';
let signature = '';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;
type Ask = (request: object) => Promise<unknown>;
const ask: Ask = request => (window.lair as unknown as { request: Ask }).request(request);

/** Force refetches on each settings opening even after loading. Skip during saves because the save result is newer. */
async function load(force = false): Promise<void> {
  if ((loaded && !force) || loading || saving) return;
  loading = true;
  try {
    const result = await ask({ kind: 'reply-summary-settings' }) as { models?: ModelMap };
    if (!saving) models = result.models ?? {};
    loaded = true;
    unsupported = false;
    status = '';
  } catch {
    unsupported = true;
  } finally {
    loading = false;
    renderReplySummarySettings();
  }
}

async function save(next: ModelMap): Promise<void> {
  if (saving) return;
  saving = true;
  status = '';
  renderReplySummarySettings();
  try {
    const result = await ask({ kind: 'reply-summary-settings-set', models: next }) as { models?: ModelMap };
    models = result.models ?? next;
  } catch (reason) {
    status = `${t('replySummary.settings.saveFailed')}: ${messageOf(reason)}`;
  } finally {
    saving = false;
    renderReplySummarySettings();
  }
}

/** Called on every render while settings are open. Fetch current values on first call. */
export function renderReplySummarySettings(): void {
  const row = $('row-reply-summary-model');
  const list = $('reply-summary-models');
  if (!row || !list) return;
  // Include enabled engines with model lists. Also show disabled engines with saved overrides so users can reset them.
  const shown = visibleEngineIds(app.snapshot?.engines, app.snapshot?.newChatDefault?.engine, app.snapshot?.engineEnabled);
  const engines = ENGINE_IDS.filter(id => ((app.snapshot?.engines?.[id]?.models?.length ?? 0) > 0 && shown.includes(id)) || (isPublicEngine(id) && Boolean(models[id])));
  row.hidden = unsupported || !app.snapshot || engines.length === 0;
  if (row.hidden) return;
  void load();
  const name = $('rs-model-name');
  const nameText = t('replySummary.settings.label');
  if (name && name.textContent !== nameText) name.textContent = nameText;
  const setCount = ENGINE_IDS.filter(id => isPublicEngine(id) && Boolean(models[id])).length;
  const state = $('rs-model-state');
  const stateText = setCount ? t('replySummary.settings.someSet', { n: setCount }) : t('replySummary.settings.allAuto');
  if (state && state.textContent !== stateText) state.textContent = stateText;
  const expand = $('rs-model-expand');
  const expandText = t('replySummary.settings.expand');
  if (expand && expand.textContent !== expandText) expand.textContent = expandText;
  const disabled = !loaded || saving || app.backendUnavailable || !inputOpen();
  const why = !inputOpen() ? inputBlockReason() : '';
  const rows = engines.map(id => {
    const listed = app.snapshot?.engines?.[id]?.models ?? [];
    const chosen = models[id] ?? '';
    const options: Array<[string, string]> = [['', t('replySummary.settings.auto')], ...listed.map((model): [string, string] => [model.id, wireLocal(model.labelI18n, model.label)])];
    // Keep the saved selection visible even if the model disappears from the list.
    if (chosen && !listed.some(model => model.id === chosen)) options.push([chosen, chosen]);
    return { id, chosen, options };
  });
  const next = JSON.stringify([rows, disabled, why, status, models]);
  if (next === signature) return;
  signature = next;
  list.replaceChildren(...rows.map(({ id, chosen, options }) => {
    const line = node('label', 'rs-model-row');
    line.append(node('span', 'rs-model-engine', ENGINE_LABELS[id]));
    const select = node('select', 'lair-input lair-auto-compact');
    select.dataset.engine = id;
    select.setAttribute('aria-label', t('replySummary.settings.engineLabel', { engine: ENGINE_LABELS[id] }));
    select.replaceChildren(...options.map(([value, label]) => { const option = node('option', '', label); option.value = value; return option; }));
    select.value = chosen;
    select.disabled = disabled;
    if (why) select.title = why;
    line.append(select);
    return line;
  }));
  const note = $('rs-model-status');
  if (note) { note.textContent = status; note.hidden = !status; }
}

/**
 * panels/settings.ts calls this on every opening to reflect other windows or AI changes. Wire from that side to avoid importing settings-view.ts cyclically.
 * Skip requests when the row is hidden because there is no engine list.
 */
export function reloadReplySummarySettings(): void { if (!$('row-reply-summary-model')?.hidden || !loaded) void load(true); }

/** Lay the row out as name, current state with one button, and the per-engine selectors that the button opens below. */
function buildRow(): void {
  const row = $('row-reply-summary-model');
  const label = $('rs-model-name')?.closest<HTMLElement>('.sp-label');
  const list = $('reply-summary-models');
  const state = $('rs-model-state');
  const note = $('rs-model-status');
  if (!row || !label || !list || !state || !note) return;
  const below = node('div', 'cv-below');
  below.hidden = true;
  const expand = node('button', 'btn btn-ghost');
  expand.type = 'button';
  expand.id = 'rs-model-expand';
  expand.setAttribute('aria-controls', 'reply-summary-models');
  expand.setAttribute('aria-expanded', 'false');
  expand.addEventListener('click', () => {
    below.hidden = !below.hidden;
    expand.setAttribute('aria-expanded', String(!below.hidden));
  });
  state.classList.add('cv-value');
  const side = node('div', 'cv-side');
  side.append(state, expand);
  below.append(list, note);
  row.replaceChildren(label, side, below);
}

/** Bind events once on the list container so selection row rerenders cannot accumulate listeners. */
export function wireReplySummarySettings(): void {
  buildRow();
  $('reply-summary-models')?.addEventListener('change', event => {
    const select = event.target;
    if (!(select instanceof HTMLSelectElement) || !select.dataset.engine) return;
    if (saving || app.backendUnavailable || !inputOpen()) return;
    const engine = select.dataset.engine as EngineId;
    const next: ModelMap = { ...models };
    if (select.value) next[engine] = select.value; else delete next[engine];
    void save(next);
  });
}
