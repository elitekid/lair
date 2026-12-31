// The voice chat line above the input box. voice-chat.ts decides what to show. This module only draws it.
// Its height never changes while voice chat runs, so the conversation above does not move: a state row and one
// fixed row that holds the heard text with its buttons, or the other details when there is none.
import { t as composerText } from '../shared/i18n/composer.js';
import { registerContextMenu } from './context-menu.js';
import { icon } from './icon-render.js';

export interface VoiceBarAction { label: string; run: () => void; primary?: boolean }
export interface VoiceBarView {
  state: string;
  hint: string;
  /** Animate the wave while sound is being heard or played. */
  live: boolean;
  muted: boolean;
  /** A realtime connection billed to the user's key is open. */
  paid: boolean;
  /** Title of the bound conversation while another one is shown. */
  away: string;
  /** Heard text waiting to be sent. */
  text: string;
  actions: VoiceBarAction[];
  toggleMute: () => void;
  /** Present while a reply is being read. */
  stopReading?: () => void;
  end: () => void;
}

let box: HTMLElement | null = null;
let view: VoiceBarView | null = null;
let actionKey = '';

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  return element;
}

function round(name: string, glyph: string, run: () => void): HTMLButtonElement {
  const element = node('button', `lair-voice-round is-${name}`);
  element.type = 'button';
  element.innerHTML = icon(glyph, 18);
  element.addEventListener('click', run);
  return element;
}

const part = <T extends HTMLElement = HTMLElement>(name: string) => box!.querySelector<T>(`[data-part="${name}"]`)!;

function build(): HTMLElement {
  const element = node('div', 'lair-voice-bar');
  element.setAttribute('role', 'group');
  const wave = node('span', 'lair-voice-wave');
  wave.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 5; i++) wave.append(node('i', ''));
  const label = node('div', 'lair-voice-label');
  label.setAttribute('role', 'status');
  for (const name of ['state', 'reason']) {
    const line = node('span', `lair-voice-${name}`);
    line.dataset.part = name;
    label.append(line);
  }
  const mute = round('mute', 'microphone', () => view?.toggleMute());
  mute.dataset.part = 'mute';
  const stop = round('stop', 'stop', () => view?.stopReading?.());
  stop.dataset.part = 'stop';
  const end = round('end', 'x', () => view?.end());
  end.dataset.part = 'end';
  const head = node('div', 'lair-voice-head');
  head.append(wave, label, mute, stop, end);
  const detail = node('div', 'lair-voice-detail');
  detail.dataset.part = 'detail';
  detail.setAttribute('aria-live', 'polite');
  const actions = node('div', 'lair-voice-actions');
  actions.dataset.part = 'actions';
  const body = node('div', 'lair-voice-body');
  body.append(detail, actions);
  element.append(head, body);
  return element;
}

function setText(name: string, value: string): void {
  const element = part(name);
  if (element.textContent !== value) element.textContent = element.title = value;
}

function name(button: HTMLButtonElement, label: string): void {
  if (button.title === label) return;
  button.title = label;
  button.setAttribute('aria-label', label);
}

export function paintVoiceBar(next: VoiceBarView | null): void {
  view = next;
  const wrapper = next ? document.querySelector('#input-area > .input-wrapper') : null;
  if (!next || !wrapper) { box?.remove(); box = null; actionKey = ''; return; }
  box ??= build();
  if (box.nextElementSibling !== wrapper) wrapper.before(box);
  box.setAttribute('aria-label', composerText('composer.voice.name'));
  box.classList.toggle('is-live', next.live);
  box.classList.toggle('is-paid', next.paid);
  setText('state', next.state);
  // Heard text takes the lower row, so where it goes and why it is held move up under the state.
  setText('reason', next.text ? [next.away, next.hint].filter(Boolean).join(' · ') : '');
  setText('detail', next.text || [next.away, next.hint].filter(Boolean).join(' · '));
  part('detail').classList.toggle('is-heard', Boolean(next.text));
  const mute = part<HTMLButtonElement>('mute');
  mute.setAttribute('aria-pressed', String(next.muted));
  name(mute, composerText(next.muted ? 'composer.voice.unmute' : 'composer.voice.mute'));
  const stop = part<HTMLButtonElement>('stop');
  stop.disabled = !next.stopReading;
  name(stop, composerText('composer.voice.stopReading'));
  name(part<HTMLButtonElement>('end'), composerText('composer.voice.end'));
  // Rebuild only when the set changes so a press is not lost to the countdown repaint.
  const key = next.actions.map(action => action.label).join('\n');
  const holder = part('actions');
  if (key === actionKey) return;
  actionKey = key;
  holder.replaceChildren(...next.actions.map((action, index) => {
    const button = node('button', action.primary ? 'lair-dict-btn is-primary' : 'lair-dict-btn');
    button.type = 'button';
    button.textContent = action.label;
    button.addEventListener('click', () => view?.actions[index]?.run());
    return button;
  }));
}

export function wireVoiceBar(): () => void {
  return registerContextMenu({
    selector: '.lair-voice-bar', longPress: true,
    build: () => view ? [[
      { label: composerText(view.muted ? 'composer.voice.unmute' : 'composer.voice.mute'), icon: 'microphone', run: () => view?.toggleMute() },
      ...(view.stopReading ? [{ label: composerText('composer.voice.stopReading'), icon: 'stop', run: () => view?.stopReading?.() }] : []),
      { label: composerText('composer.voice.end'), icon: 'x', run: () => view?.end() },
    ], view.actions.map((action, index) => ({ label: action.label, run: () => view?.actions[index]?.run() }))] : null,
  });
}
