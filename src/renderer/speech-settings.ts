// Dictation model list on the Voice settings page. Hosts that report no model list keep the single row
// drawn by dictation.ts. Rows are kept by model id because progress arrives every 250ms.
import { t as commonText } from '../shared/i18n/common.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t as shellText } from '../shared/i18n/shell.js';
import type { SpeechStatus } from '../shared/contracts.js';
import { registerContextMenu } from './context-menu.js';
import { confirmDialog, toast } from './modals.js';
import { messageOf } from './util.js';

export interface SpeechModel {
  id: string;
  name: string;
  bytes: number;
  experimental?: boolean;
  state: SpeechStatus['state'];
  received: number;
  selected: boolean;
  recommended: boolean;
  error?: string;
}
type ListedStatus = SpeechStatus & { model?: string; models?: SpeechModel[] };

/** Without an id the request targets the selected model, which is all an older host knows. */
interface SpeechModelApi {
  speechDownload(id?: string): Promise<SpeechStatus>;
  speechCancelDownload(id?: string): Promise<SpeechStatus>;
  speechDelete(id?: string): Promise<SpeechStatus>;
  speechSetModel(id: string): Promise<SpeechStatus>;
}
export const speechModelApi = (): SpeechModelApi => window.lair as unknown as SpeechModelApi;
export const selectedModelId = (status: SpeechStatus | null): string | undefined => (status as ListedStatus | null)?.model;
export const megabytes = (bytes: number) => `${Math.round(bytes / 1_000_000).toLocaleString(uiLocale())}MB`;

const NOTES = {
  'whisper-turbo': 'composer.dict.modelNote.whisperTurbo',
  'cohere-nano': 'composer.dict.modelNote.cohereNano',
  'cohere-2b': 'composer.dict.modelNote.cohere2b',
  'koasr-nano': 'composer.dict.modelNote.koasrNano',
} as const;
const ACTIONS = ['download', 'cancel', 'use', 'delete'] as const;
type Action = typeof ACTIONS[number];

export interface SpeechModelDeps {
  /** Store a returned status and redraw. */
  apply: (status: SpeechStatus) => void;
  redraw: () => void;
  /** Discard a running recording before its model is removed. */
  cancelRecording: () => void;
}
export interface SpeechModelLock {
  /** Non-empty when this window may not change the host. */
  locked: string;
  /** A recording or another speech setting save is in progress, so the model cannot be switched. */
  busy: boolean;
}

let deps: SpeechModelDeps | null = null;
let models: SpeechModel[] = [];
/** Models with a request in flight. */
const pending = new Set<string>();
const rows = new Map<string, HTMLElement>();

const modelOf = (id: string) => models.find(model => model.id === id);
const percentOf = (model: SpeechModel) => model.bytes > 0 ? Math.floor(model.received / model.bytes * 100) : 0;
const setText = (element: Element, text: string): void => { if (element.textContent !== text) element.textContent = text; };
const part = <T extends HTMLElement = HTMLElement>(row: HTMLElement, name: string) => row.querySelector<T>(`[data-part="${name}"]`)!;

function span(name: string, className: string): HTMLSpanElement {
  const element = document.createElement('span');
  element.className = className;
  element.dataset.part = name;
  return element;
}

async function request(id: string, run: () => Promise<SpeechStatus>, failed: (reason: string) => string, done?: string): Promise<void> {
  if (pending.has(id)) return;
  pending.add(id);
  deps?.redraw();
  try {
    deps?.apply(await run());
    if (done) toast(done);
  } catch (reason) { toast(failed(messageOf(reason))); }
  finally { pending.delete(id); deps?.redraw(); }
}

async function remove(id: string): Promise<void> {
  const model = modelOf(id);
  if (!model) return;
  const web = window.lair.appInfo.version === 'web';
  const ok = await confirmDialog({ title: composerText('composer.dict.deleteTitle'),
    body: composerText(web ? 'composer.dict.webDeleteModelBody' : 'composer.dict.deleteModelBody', { name: model.name, size: megabytes(model.bytes) }),
    confirmLabel: commonText('common.delete'), danger: true });
  if (!ok) return;
  if (modelOf(id)?.selected) deps?.cancelRecording();
  await request(id, () => speechModelApi().speechDelete(id), reason => composerText('composer.dict.deleteFailed', { reason }), composerText('composer.dict.deleted'));
}

function act(id: string, action: Action): void {
  const api = speechModelApi();
  if (action === 'delete') void remove(id);
  else if (action === 'download') void request(id, () => api.speechDownload(id), reason => composerText('composer.dict.downloadStartFailed', { reason }));
  else if (action === 'cancel') void request(id, () => api.speechCancelDownload(id), reason => composerText('composer.dict.cancelDownloadFailed', { reason }));
  else void request(id, () => api.speechSetModel(id), reason => composerText('composer.dict.modelUseFailed', { reason }));
}

function buildRow(id: string): HTMLElement {
  const row = document.createElement('div');
  row.className = 'sp-row speech-model-row';
  row.dataset.speechModel = id;
  const label = document.createElement('div');
  label.className = 'sp-label';
  const name = span('title', 'cv-name');
  name.append(span('name', ''), span('selected', 'speech-model-tag is-selected'), span('recommended', 'speech-model-tag'), span('experimental', 'speech-model-tag is-experimental'));
  label.append(name, span('about', 'cv-desc'), span('note', 'cv-desc'));
  const side = document.createElement('div');
  side.className = 'cv-side';
  side.append(span('percent', 'speech-model-percent'));
  for (const action of ACTIONS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-ghost lair-engine-recheck';
    button.dataset.part = action;
    button.addEventListener('click', () => act(id, action));
    side.append(button);
  }
  row.append(label, side);
  return row;
}

function paintRow(row: HTMLElement, model: SpeechModel, lock: SpeechModelLock): void {
  const { state } = model;
  const paused = state === 'missing' && model.received > 0;
  setText(part(row, 'name'), model.name);
  setText(part(row, 'selected'), model.selected && state === 'ready' ? composerText('composer.dict.modelSelected') : '');
  setText(part(row, 'recommended'), model.recommended ? composerText('composer.dict.modelRecommended') : '');
  setText(part(row, 'experimental'), model.experimental ? composerText('composer.dict.modelExperimental') : '');
  const note = NOTES[model.id as keyof typeof NOTES];
  setText(part(row, 'about'), note ? `${megabytes(model.bytes)} · ${composerText(note)}` : megabytes(model.bytes));
  const progress = state === 'verifying' ? composerText('composer.dict.stateVerifying') : paused ? composerText('composer.dict.statePaused', { percent: percentOf(model) }) : '';
  const noteLine = part(row, 'note');
  setText(noteLine, model.error ? composerText('composer.dict.stateLastError', { state: progress, error: model.error }).trim() : progress);
  noteLine.classList.toggle('is-bad', Boolean(model.error));
  const percent = part(row, 'percent');
  setText(percent, state === 'downloading' ? `${percentOf(model)}%` : '');
  percent.hidden = state !== 'downloading';
  const shown: Record<Action, boolean> = {
    download: state === 'missing', cancel: state === 'downloading',
    use: state === 'ready' && !model.selected, delete: state === 'ready' || paused,
  };
  const labels: Record<Action, string> = {
    download: shellText(paused ? 'shell.speechResume' : 'shell.speechDownload'), cancel: commonText('common.cancel'),
    use: composerText('composer.dict.modelUse'), delete: composerText('composer.dict.modelRemove'),
  };
  for (const action of ACTIONS) {
    const button = part<HTMLButtonElement>(row, action);
    setText(button, labels[action]);
    button.hidden = !shown[action];
    button.disabled = Boolean(lock.locked) || pending.has(model.id) || (action === 'use' && lock.busy);
    if (button.title !== lock.locked) button.title = lock.locked;
  }
}

/** Draw one row per model under #row-speech-model. Return false to keep the single row. */
export function renderSpeechModels(status: SpeechStatus | null, lock: SpeechModelLock): boolean {
  const holder = document.getElementById('row-speech-model')!;
  models = status?.available ? (status as ListedStatus).models ?? [] : [];
  for (const [id, row] of rows) {
    if (modelOf(id)) continue;
    row.remove();
    rows.delete(id);
  }
  models.forEach((model, index) => {
    let row = rows.get(model.id);
    if (!row) rows.set(model.id, row = buildRow(model.id));
    // The single row stays first in the holder. Move a row only when the order differs, to keep focus.
    if (holder.children[index + 1] !== row) holder.insertBefore(row, holder.children[index + 1] ?? null);
    paintRow(row, model, lock);
  });
  return models.length > 0;
}

export function wireSpeechModels(wired: SpeechModelDeps): void {
  deps = wired;
  const unregister = registerContextMenu({
    selector: '.speech-model-row', longPress: true,
    build: row => [Array.from(row.querySelectorAll<HTMLButtonElement>('button')).filter(button => !button.hidden).map(button => ({
      label: button.textContent ?? '',
      danger: button.dataset.part === 'delete',
      ...(button.disabled ? { disabled: button.title || composerText('composer.dict.modelBusy') } : {}),
      run: () => button.click(),
    }))],
  });
  window.addEventListener('pagehide', unregister, { once: true });
}
