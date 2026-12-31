// The reading voice and speech server of this computer: their state and their rows on the Voice settings page.
// Web windows have no voice channel, so they draw nothing and read with the browser voice.
import { t as commonText } from '../shared/i18n/common.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { OPENAI_API_HOST, OPENAI_REALTIME_SPEECH_MODEL, OPENAI_RETIRED_SPEECH_MODEL, OPENAI_RETIRED_TRANSCRIBE_MODEL, OPENAI_TRANSCRIBE_MODEL,
  type ReaderKind, type VoiceServerDraft, type VoiceState, type VoiceTarget } from '../shared/voice-types.js';
import { confirmDialog, toast } from './modals.js';
import { megabytes } from './speech-settings.js';
import { messageOf } from './util.js';

let voice: VoiceState | null = null;
let noComputerVoice = '';
const listeners = new Set<() => void>();
const cards = new Map<VoiceTarget, Card>();

/** Why the computer voice cannot read right now, or ''. The reading code knows which voices there are. */
export function setComputerVoiceNote(note: string): void {
  if (note === noComputerVoice) return;
  noComputerVoice = note;
  renderVoiceSettings();
}

export const readerNow = (): ReaderKind => window.lair?.voice ? voice?.reader ?? 'os' : 'os';

export function onVoiceChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function apply(next: VoiceState): void {
  voice = next;
  renderVoiceSettings();
  for (const listener of [...listeners]) listener();
}

async function refresh(): Promise<void> {
  try { apply(await window.lair.voice!.status()); } catch { /* Keep the last known state. */ }
}

interface Row { element: HTMLElement; label: HTMLElement; name: HTMLElement; side: HTMLElement }
const BEST_ACTIONS = ['download', 'cancel', 'use', 'delete'] as const;
interface Best {
  element: HTMLElement;
  tag: HTMLElement;
  fit: HTMLElement;
  about: HTMLElement;
  note: HTMLElement;
  percent: HTMLElement;
  buttons: Record<typeof BEST_ACTIONS[number], HTMLButtonElement>;
}
interface Card {
  computer?: { use: HTMLButtonElement; tag: HTMLElement; about: HTMLElement };
  best?: Best;
  customTag: HTMLElement;
  toggle: HTMLButtonElement;
  fields: HTMLElement;
  url: HTMLInputElement;
  model: HTMLInputElement;
  name?: HTMLInputElement;
  key: HTMLInputElement;
  warn: HTMLElement;
  /** Which model really runs, when OpenAI has ended the one named. */
  replaced: HTMLElement;
  state: HTMLElement;
  check: HTMLButtonElement;
  use: HTMLButtonElement;
  open: boolean;
  /** Typed since the saved values were filled in. */
  dirty: boolean;
  /** Draft that passed the connection test. */
  checked: string;
  checking: boolean;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ''): HTMLElementTagNameMap[K] {
  const made = document.createElement(tag);
  made.className = className;
  if (text) made.textContent = text;
  return made;
}

function button(text: string, run: () => void): HTMLButtonElement {
  const made = element('button', 'btn btn-ghost lair-engine-recheck', text);
  made.type = 'button';
  made.addEventListener('click', run);
  return made;
}

function row(title: string, about = '', className = ''): Row {
  const made = element('div', `sp-row ${className}`.trim());
  const label = element('div', 'sp-label');
  const name = element('span', 'cv-name', title);
  label.append(name);
  if (about) label.append(element('span', 'cv-desc', about));
  const side = element('div', 'cv-side');
  made.append(label, side);
  return { element: made, label, name, side };
}

const tag = () => element('span', 'speech-model-tag is-selected');
const inUse = () => ` ${composerText('composer.dict.modelSelected')}`;

/** Speech sent anywhere but this computer leaves it, so say so under the address. */
function elsewhere(url: string): boolean {
  let host = '';
  try { host = new URL(url).hostname; } catch { return false; }
  return Boolean(host) && host !== 'localhost' && !host.endsWith('.localhost') && !/^127\./.test(host) && host !== '[::1]';
}

/** Whether another model really runs, as voice-server.ts decides it. */
function replacedModel(target: VoiceTarget, url: string, model: string): boolean {
  const retired = target === 'tts' ? !model || OPENAI_RETIRED_SPEECH_MODEL.test(model) : OPENAI_RETIRED_TRANSCRIBE_MODEL.test(model);
  try { return retired && OPENAI_API_HOST.test(new URL(url).hostname); } catch { return false; }
}

const draftOf = (card: Card): VoiceServerDraft => ({ url: card.url.value.trim(), model: card.model.value.trim(),
  ...(card.name ? { voice: card.name.value.trim() } : {}), ...(card.key.value ? { key: card.key.value } : {}) });

async function check(target: VoiceTarget, card: Card): Promise<void> {
  const draft = draftOf(card);
  const sent = JSON.stringify(draft);
  card.checking = true;
  card.checked = '';
  card.state.textContent = '';
  paint(target, card);
  let error = '';
  try {
    const result = await window.lair.voice!.check(target, draft);
    if (!result.ok) error = result.error;
  } catch (reason) { error = messageOf(reason); }
  card.checking = false;
  // The fields may have changed while the server was answering.
  if (JSON.stringify(draftOf(card)) === sent) {
    card.checked = error ? '' : sent;
    card.state.textContent = error || composerText('composer.voice.connected');
    card.state.classList.toggle('is-bad', Boolean(error));
  }
  paint(target, card);
}

async function use(target: VoiceTarget, card: Card): Promise<void> {
  try {
    const next = await window.lair.voice!.use(target, draftOf(card));
    card.key.value = '';
    card.dirty = false;
    card.checked = '';
    card.state.textContent = '';
    apply(next);
  } catch (reason) { toast(messageOf(reason)); }
}

const run = (made: Promise<VoiceState>) => { void made.then(apply, reason => toast(messageOf(reason))); };

async function removeVoice(): Promise<void> {
  const size = megabytes(voice!.best!.bytes);
  const ok = await confirmDialog({ title: composerText('composer.voice.deleteTitle'), body: composerText('composer.voice.deleteBody', { size }),
    confirmLabel: commonText('common.delete'), danger: true });
  if (ok) run(window.lair.voice!.best('delete'));
}

function buildBest(holder: HTMLElement): Best {
  const made = row(composerText('composer.voice.best'), '', 'speech-model-row');
  const state = tag();
  const fit = element('span', 'speech-model-tag');
  made.name.append(state, fit);
  const about = element('span', 'cv-desc');
  const note = element('span', 'cv-desc');
  made.label.append(about, note);
  const percent = element('span', 'speech-model-percent');
  made.side.append(percent);
  const act = {
    download: () => run(window.lair.voice!.best('download')), cancel: () => run(window.lair.voice!.best('cancel')),
    use: () => run(window.lair.voice!.read('best')), delete: () => { void removeVoice(); },
  };
  const buttons = Object.fromEntries(BEST_ACTIONS.map(action => {
    const control = button('', act[action]);
    control.dataset.part = action;
    made.side.append(control);
    return [action, control];
  })) as Best['buttons'];
  holder.append(made.element);
  return { element: made.element, tag: state, fit, about, note, percent, buttons };
}

function paintBest(view: Best): void {
  const best = voice!.best;
  view.element.hidden = !best;
  if (!best) return;
  const selected = voice!.reader === 'best';
  const percent = best.bytes > 0 ? Math.floor(best.received / best.bytes * 100) : 0;
  const paused = best.state === 'missing' && best.received > 0;
  setText(view.tag, selected ? inUse() : '');
  setText(view.fit, ` ${composerText('composer.dict.modelRecommended')}`);
  setText(view.about, composerText('composer.voice.bestDesc', { size: megabytes(best.bytes) }));
  const progress = best.state === 'verifying' ? composerText('composer.dict.stateVerifying') : paused ? composerText('composer.dict.statePaused', { percent }) : '';
  setText(view.note, best.error ? composerText('composer.dict.stateLastError', { state: progress, error: best.error }).trim() : progress);
  view.note.classList.toggle('is-bad', Boolean(best.error));
  setText(view.percent, best.state === 'downloading' ? `${percent}%` : '');
  view.percent.hidden = best.state !== 'downloading';
  setText(view.buttons.download, shellText(paused ? 'shell.speechResume' : 'shell.speechDownload'));
  setText(view.buttons.cancel, commonText('common.cancel'));
  setText(view.buttons.use, composerText('composer.dict.modelUse'));
  setText(view.buttons.delete, composerText('composer.dict.modelRemove'));
  view.buttons.download.hidden = best.state !== 'missing';
  view.buttons.cancel.hidden = best.state !== 'downloading';
  view.buttons.use.hidden = best.state !== 'ready' || selected;
  view.buttons.delete.hidden = best.state !== 'ready' && !paused;
}

function build(target: VoiceTarget, holder: HTMLElement): Card {
  const reading = target === 'tts';
  let computer: Card['computer'];
  if (reading) {
    const made = row(composerText('composer.voice.computer'), composerText('composer.voice.computerDesc'), 'speech-model-row');
    computer = { tag: tag(), use: button(composerText('composer.dict.modelUse'), () => run(window.lair.voice!.read('os'))),
      about: made.label.querySelector<HTMLElement>('.cv-desc')! };
    made.name.append(computer.tag);
    made.side.append(computer.use);
    holder.append(made.element);
  }
  const best = reading ? buildBest(holder) : undefined;
  const custom = row(composerText('composer.voice.custom'), composerText('composer.voice.customDesc'), 'speech-model-row');
  const customTag = tag();
  custom.name.append(customTag);
  const toggle = button('', () => { card.open = !card.open; paint(target, card); });
  custom.side.append(toggle);
  const fields = element('div', 'voice-server-fields');

  const field = (title: string, about: string, placeholder: string, type = 'text') => {
    const made = row(title, about);
    const input = element('input', 'lair-input voice-field');
    input.type = type;
    input.placeholder = placeholder;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.setAttribute('aria-label', title);
    input.addEventListener('input', () => {
      card.dirty = true;
      card.checked = '';
      card.state.textContent = '';
      paint(target, card);
    });
    made.side.append(input);
    fields.append(made.element);
    return { input, label: made.label };
  };
  const address = field(composerText('composer.voice.address'), composerText('composer.voice.addressDesc'), 'http://localhost:8000/v1');
  const warn = element('span', 'cv-desc is-bad', composerText(reading ? 'composer.voice.textLeaves' : 'composer.voice.audioLeaves'));
  address.label.append(warn);
  const modelField = field(composerText('composer.voice.model'), '', composerText('composer.voice.example', { name: reading ? 'kokoro' : 'whisper-large-v3' }));
  const model = modelField.input;
  const replaced = element('span', 'cv-desc', reading ? composerText('composer.voice.realtimeRead', { model: OPENAI_REALTIME_SPEECH_MODEL })
    : composerText('composer.voice.transcribeReplaced', { model: OPENAI_TRANSCRIBE_MODEL }));
  modelField.label.append(replaced);
  const name = reading ? field(composerText('composer.voice.voiceName'), composerText('composer.voice.optionalDesc'), composerText('composer.voice.keyEmpty')).input : undefined;
  const key = field(composerText('composer.voice.key'), composerText('composer.voice.optionalDesc'), '', 'password').input;
  const connection = row(composerText('composer.voice.connection'));
  const state = element('span', 'voice-check-state');
  state.setAttribute('role', 'status');
  connection.label.append(state);
  const checkButton = button(composerText('composer.voice.check'), () => { void check(target, card); });
  const useButton = button(composerText('composer.dict.modelUse'), () => { void use(target, card); });
  connection.side.append(checkButton, useButton);
  fields.append(connection.element);
  holder.append(custom.element, fields);
  const card: Card = { computer, best, customTag, toggle, fields, url: address.input, model, name, key, warn, replaced, state,
    check: checkButton, use: useButton, open: false, dirty: false, checked: '', checking: false };
  return card;
}

const setText = (target: HTMLElement, text: string) => { if (target.textContent !== text) target.textContent = text; };

function paint(target: VoiceTarget, card: Card): void {
  const saved = voice![target];
  if (card.computer) {
    setText(card.computer.tag, voice!.reader === 'os' && !noComputerVoice ? inUse() : '');
    setText(card.computer.about, noComputerVoice || composerText('composer.voice.computerDesc'));
    card.computer.use.hidden = voice!.reader === 'os';
  }
  if (card.best) paintBest(card.best);
  setText(card.customTag, saved.inUse ? inUse() : '');
  setText(card.toggle, card.open ? commonText('common.close') : composerText('composer.voice.setUp'));
  card.toggle.setAttribute('aria-expanded', String(card.open));
  card.fields.hidden = !card.open;
  if (!card.dirty) {
    if (card.url.value !== saved.url) card.url.value = saved.url;
    if (card.model.value !== saved.model) card.model.value = saved.model;
    if (card.name && card.name.value !== saved.voice) card.name.value = saved.voice;
  }
  card.key.placeholder = composerText(saved.hasKey ? 'composer.voice.keySaved' : 'composer.voice.keyEmpty');
  card.warn.hidden = !elsewhere(card.url.value.trim());
  card.replaced.hidden = !replacedModel(target, card.url.value.trim(), card.model.value.trim());
  card.check.disabled = card.checking || !card.url.value.trim();
  setText(card.check, composerText(card.checking ? 'composer.voice.checking' : 'composer.voice.check'));
  card.use.disabled = !card.checked || card.checked !== JSON.stringify(draftOf(card));
}

export function renderVoiceSettings(): void {
  if (!voice || !window.lair.voice) return;
  for (const [target, id] of [['stt', 'row-speech-server'], ['tts', 'row-read-server']] as const) {
    const holder = document.getElementById(id);
    if (!holder) continue;
    let card = cards.get(target);
    if (!card) cards.set(target, card = build(target, holder));
    paint(target, card);
  }
}

/** Load the state once and follow the dictation status, which changes with it. */
export function wireVoiceSettings(): void {
  if (!window.lair.voice) return;
  const unsubscribe = window.lair.onSpeechStatus(() => { void refresh(); });
  window.addEventListener('pagehide', unsubscribe, { once: true });
  void refresh();
}
