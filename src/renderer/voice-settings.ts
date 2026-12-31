// The reading voice and speech server of this computer: their state and their rows on the Voice settings page.
// Web windows have no voice channel, so they draw nothing and read with the browser voice.
import { t as commonText } from '../shared/i18n/common.js';
import { t as composerText } from '../shared/i18n/composer.js';
import type { ReaderKind, VoiceServerDraft, VoiceState, VoiceTarget } from '../shared/voice-types.js';
import { toast } from './modals.js';
import { messageOf } from './util.js';

let voice: VoiceState | null = null;
const listeners = new Set<() => void>();
const cards = new Map<VoiceTarget, Card>();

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
interface Card {
  computer?: { use: HTMLButtonElement; tag: HTMLElement };
  customTag: HTMLElement;
  toggle: HTMLButtonElement;
  fields: HTMLElement;
  url: HTMLInputElement;
  model: HTMLInputElement;
  name?: HTMLInputElement;
  key: HTMLInputElement;
  warn: HTMLElement;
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

function build(target: VoiceTarget, holder: HTMLElement): Card {
  const reading = target === 'tts';
  let computer: Card['computer'];
  if (reading) {
    const made = row(composerText('composer.voice.computer'), composerText('composer.voice.computerDesc'), 'speech-model-row');
    computer = { tag: tag(), use: button(composerText('composer.dict.modelUse'), () => {
      void window.lair.voice!.readOs().then(apply, reason => toast(messageOf(reason)));
    }) };
    made.name.append(computer.tag);
    made.side.append(computer.use);
    holder.append(made.element);
  }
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
  const model = field(composerText('composer.voice.model'), '', composerText('composer.voice.example', { name: reading ? 'kokoro' : 'whisper-1' })).input;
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
  const card: Card = { computer, customTag, toggle, fields, url: address.input, model, name, key, warn, state,
    check: checkButton, use: useButton, open: false, dirty: false, checked: '', checking: false };
  return card;
}

const setText = (target: HTMLElement, text: string) => { if (target.textContent !== text) target.textContent = text; };

function paint(target: VoiceTarget, card: Card): void {
  const saved = voice![target];
  if (card.computer) {
    setText(card.computer.tag, voice!.reader === 'os' ? inUse() : '');
    card.computer.use.hidden = voice!.reader === 'os';
  }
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
