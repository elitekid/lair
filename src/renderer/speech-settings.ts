// Dictation model list, filler removal and word list on the Voice settings page. Hosts that report no model list
// keep the single row drawn by dictation.ts. Model rows are kept by model id because progress arrives every 250ms.
import { t as commonText } from '../shared/i18n/common.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { SPEECH_MAX_WORDS, SPEECH_WORD_LENGTH, type SpeechModelId, type SpeechModelInfo, type SpeechStatus, type SpeechWord } from '../shared/speech-types.js';
import { registerContextMenu } from './context-menu.js';
import { icon } from './icon-render.js';
import { confirmDialog, toast } from './modals.js';
import { messageOf } from './util.js';

export const selectedModelId = (status: SpeechStatus | null): SpeechModelId | undefined => status?.model;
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
let models: SpeechModelInfo[] = [];
/** Models with a request in flight. */
const pending = new Set<SpeechModelId>();
const rows = new Map<SpeechModelId, HTMLElement>();

const modelOf = (id: SpeechModelId) => models.find(model => model.id === id);
const percentOf = (model: SpeechModelInfo) => model.bytes > 0 ? Math.floor(model.received / model.bytes * 100) : 0;
const setText = (element: Element, text: string): void => { if (element.textContent !== text) element.textContent = text; };
const part = <T extends HTMLElement = HTMLElement>(row: HTMLElement, name: string) => row.querySelector<T>(`[data-part="${name}"]`)!;

function span(name: string, className: string): HTMLSpanElement {
  const element = document.createElement('span');
  element.className = className;
  element.dataset.part = name;
  return element;
}

async function request(id: SpeechModelId, run: () => Promise<SpeechStatus>, failed: (reason: string) => string, done?: string): Promise<void> {
  if (pending.has(id)) return;
  pending.add(id);
  deps?.redraw();
  try {
    deps?.apply(await run());
    if (done) toast(done);
  } catch (reason) { toast(failed(messageOf(reason))); }
  finally { pending.delete(id); deps?.redraw(); }
}

async function remove(id: SpeechModelId): Promise<void> {
  const model = modelOf(id);
  if (!model) return;
  const web = window.lair.appInfo.version === 'web';
  const ok = await confirmDialog({ title: composerText('composer.dict.deleteTitle'),
    body: composerText(web ? 'composer.dict.webDeleteModelBody' : 'composer.dict.deleteModelBody', { name: model.name, size: megabytes(model.bytes) }),
    confirmLabel: commonText('common.delete'), danger: true });
  if (!ok) return;
  if (modelOf(id)?.selected) deps?.cancelRecording();
  await request(id, () => window.lair.speechDelete(id), reason => composerText('composer.dict.deleteFailed', { reason }), composerText('composer.dict.deleted'));
}

function act(id: SpeechModelId, action: Action): void {
  const api = window.lair;
  if (action === 'delete') void remove(id);
  else if (action === 'download') void request(id, () => api.speechDownload(id), reason => composerText('composer.dict.downloadStartFailed', { reason }));
  else if (action === 'cancel') void request(id, () => api.speechCancelDownload(id), reason => composerText('composer.dict.cancelDownloadFailed', { reason }));
  else void request(id, () => api.speechSetModel(id), reason => composerText('composer.dict.modelUseFailed', { reason }));
}

function buildRow(id: SpeechModelId): HTMLElement {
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

function paintRow(row: HTMLElement, model: SpeechModelInfo, lock: SpeechModelLock): void {
  const { state } = model;
  const paused = state === 'missing' && model.received > 0;
  setText(part(row, 'name'), model.name);
  setText(part(row, 'selected'), model.selected && state === 'ready' ? composerText('composer.dict.modelSelected') : '');
  setText(part(row, 'recommended'), model.recommended ? composerText('composer.dict.modelRecommended') : '');
  setText(part(row, 'experimental'), model.experimental ? composerText('composer.dict.modelExperimental') : '');
  const note = NOTES[model.id];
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
  models = status?.available ? status.models ?? [] : [];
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

// ---- Filler removal and word list ----

interface WordRow {
  element: HTMLElement;
  heard: HTMLInputElement;
  written: HTMLInputElement;
  remove: HTMLButtonElement;
  /** Pair confirmed as stored. Absent for a row that exists only on screen. */
  saved?: SpeechWord;
  /** Pair in the last queued save. A half-cleared row keeps it instead of losing the stored word. */
  sent?: SpeechWord;
}
interface CleanupView {
  tidyRow: HTMLElement; on: HTMLButtonElement; off: HTMLButtonElement;
  wordsRow: HTMLElement; add: HTMLButtonElement; list: HTMLElement;
}

let cleanup: CleanupView | null = null;
let wordRows: WordRow[] = [];
/** Stored list the rows were last matched with, as JSON. null forces another match. */
let knownWords: string | null = null;
/** Last queued list as JSON, so change, blur and Enter save once. */
let queuedWords: string | null = null;
let savingWords = 0;
let wordSaves: Promise<void> = Promise.resolve();
/** Removing a focused row blurs it. Do not save while rows are being matched. */
let matchingWords = false;
let tidySaving = false;
let cleanupLocked = '';

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ''): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  if (text) element.textContent = text;
  return element;
}

function button(className: string, text: string, run: () => void): HTMLButtonElement {
  const element = node('button', className, text);
  element.type = 'button';
  element.addEventListener('click', run);
  return element;
}

const saveFailed = (reason: unknown): void => toast(shellText('shell.speechCleanup.failed', { reason: messageOf(reason) }));

function filledPair(row: WordRow): SpeechWord | undefined {
  const heard = row.heard.value.trim();
  const written = row.written.value.trim();
  return heard && written ? { heard, written } : undefined;
}

/** Save the rows with both sides filled. New half-filled rows stay on screen only. */
function commitWords(): void {
  if (cleanupLocked || matchingWords) return;
  const sent = wordRows.map(row => ({ row, pair: filledPair(row) ?? row.sent }));
  const words = sent.flatMap(item => item.pair ? [item.pair] : []);
  const json = JSON.stringify(words);
  if (json === (queuedWords ?? knownWords)) return;
  queuedWords = json;
  for (const item of sent) item.row.sent = item.pair;
  savingWords++;
  wordSaves = wordSaves.then(async () => {
    try {
      const status = await window.lair.speechSetWords(words);
      for (const item of sent) item.row.saved = item.pair;
      knownWords = json;
      savingWords--;
      deps?.apply(status);
    } catch (reason) {
      savingWords--;
      // Match again so a word whose removal failed comes back. Typed text stays in its row.
      knownWords = queuedWords = null;
      for (const row of wordRows) row.sent = row.saved;
      saveFailed(reason);
      deps?.redraw();
    }
  });
}

function buildWordRow(word?: SpeechWord): WordRow {
  const element = node('div', 'speech-word-row');
  const input = (value: string, label: string): HTMLInputElement => {
    const field = node('input', 'lair-input');
    field.type = 'text';
    field.maxLength = SPEECH_WORD_LENGTH;
    field.value = value;
    field.placeholder = label;
    field.setAttribute('aria-label', label);
    field.autocomplete = 'off';
    field.spellcheck = false;
    field.addEventListener('change', commitWords);
    field.addEventListener('blur', commitWords);
    field.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      commitWords();
    });
    return field;
  };
  const heard = input(word?.heard ?? '', shellText('shell.speechWords.heard'));
  const written = input(word?.written ?? '', shellText('shell.speechWords.written'));
  const arrow = node('span', 'speech-word-arrow', '→');
  arrow.setAttribute('aria-hidden', 'true');
  const remove = button('btn-icon speech-word-remove', '', () => {
    wordRows = wordRows.filter(other => other !== row);
    element.remove();
    commitWords();
    deps?.redraw();
  });
  remove.innerHTML = icon('x', 12);
  remove.setAttribute('aria-label', commonText('common.delete'));
  element.append(heard, arrow, written, remove);
  const row: WordRow = { element, heard, written, remove, ...(word ? { saved: word, sent: word } : {}) };
  return row;
}

/** Follow changes to the stored list while keeping existing rows, so typing and focus survive redraws. */
function matchWordRows(words: SpeechWord[], list: HTMLElement): void {
  const json = JSON.stringify(words);
  if (savingWords || json === knownWords) return;
  matchingWords = true;
  const rest = [...wordRows];
  const next = words.map(word => {
    const at = rest.findIndex(row => row.saved?.heard === word.heard && row.saved.written === word.written);
    return at >= 0 ? rest.splice(at, 1)[0] : buildWordRow(word);
  });
  for (const row of rest) {
    if (row.saved) row.element.remove();
    else next.push(row);
  }
  wordRows = next;
  wordRows.forEach((row, index) => { if (list.children[index] !== row.element) list.insertBefore(row.element, list.children[index] ?? null); });
  knownWords = json;
  queuedWords = null;
  matchingWords = false;
}

async function saveTidy(value: boolean): Promise<void> {
  if (tidySaving || cleanupLocked || (value ? cleanup?.on : cleanup?.off)?.getAttribute('aria-pressed') === 'true') return;
  tidySaving = true;
  try { deps?.apply(await window.lair.speechSetTidy(value)); }
  catch (reason) { saveFailed(reason); }
  finally { tidySaving = false; }
}

function buildCleanup(): CleanupView {
  const row = (id: string, title: string, about: string) => {
    const element = node('div', 'sp-row');
    element.id = id;
    const label = node('div', 'sp-label');
    label.append(node('span', 'cv-name', title), node('span', 'cv-desc', about));
    const side = node('div', 'cv-side');
    element.append(label, side);
    return { element, side };
  };
  const tidy = row('speech-tidy-row', shellText('shell.speechTidy.label'), shellText('shell.speechTidy.desc'));
  const group = node('div', 'sp-seg ux-seg');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', shellText('shell.speechTidy.label'));
  const on = button('se-opt', shellText('shell.speechTidy.on'), () => { void saveTidy(true); });
  const off = button('se-opt', shellText('shell.speechTidy.off'), () => { void saveTidy(false); });
  group.append(on, off);
  tidy.side.append(group);
  const words = row('speech-words-row', shellText('shell.speechWords.label'), shellText('shell.speechWords.desc'));
  const list = node('div', 'cv-below speech-words');
  const add = button('btn btn-ghost lair-engine-recheck', shellText('shell.speechWords.add'), () => {
    const added = buildWordRow();
    wordRows.push(added);
    list.append(added.element);
    added.heard.focus();
    deps?.redraw();
  });
  words.side.append(add);
  words.element.append(list);
  document.getElementById('speech-card')!.append(tidy.element, words.element);
  return { tidyRow: tidy.element, on, off, wordsRow: words.element, add, list };
}

/** Draw both cleanup rows under the language row. Hidden for a peer that reports no word list. */
export function renderSpeechCleanup(status: SpeechStatus | null, locked: string): void {
  // A connected computer that transcribes applies its own list, and this window cannot change it.
  const theirs = status?.runner?.where === 'host' && window.lair.appInfo.version !== 'web';
  const supported = Boolean(status?.available && !theirs && Array.isArray(status.words));
  if (!supported && !cleanup) return;
  const view = cleanup ??= buildCleanup();
  view.tidyRow.hidden = view.wordsRow.hidden = !supported;
  // Set before disabling: a disabled field blurs, and a locked window must not save.
  cleanupLocked = locked;
  if (!status || !supported) return;
  matchWordRows(status.words, view.list);
  for (const [element, value] of [[view.on, true], [view.off, false]] as const) {
    element.classList.toggle('active', status.tidy === value);
    element.setAttribute('aria-pressed', String(status.tidy === value));
    element.disabled = Boolean(locked);
    element.title = locked;
  }
  view.add.disabled = Boolean(locked) || wordRows.length >= SPEECH_MAX_WORDS;
  view.add.title = locked;
  for (const row of wordRows) {
    row.heard.disabled = row.written.disabled = row.remove.disabled = Boolean(locked);
    row.remove.title = locked || commonText('common.delete');
  }
}

export function wireSpeechModels(wired: SpeechModelDeps): void {
  deps = wired;
  const unregisterWords = registerContextMenu({
    selector: '.speech-word-row', longPress: true,
    build: row => {
      const remove = row.querySelector<HTMLButtonElement>('.speech-word-remove')!;
      return [[{ label: commonText('common.delete'), danger: true, ...(remove.disabled ? { disabled: remove.title } : {}), run: () => remove.click() }]];
    },
  });
  window.addEventListener('pagehide', unregisterWords, { once: true });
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
