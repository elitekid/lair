// Text heard by composer dictation, shown above the input box. The box itself is filled once, after the final check.
// dictation.ts decides what to show. This module only draws it.
import { t as composerText } from '../shared/i18n/composer.js';
import { registerContextMenu } from './context-menu.js';

export type DictationPreview =
  /** Recording or transcribing. solid is confirmed and faint may still change. */
  | { kind: 'live'; solid: string; faint: string; finishing: boolean }
  /** The final check failed, so the user decides what happens to the heard text. */
  | { kind: 'kept'; text: string; insert: () => void; discard: () => void };

let box: HTMLElement | null = null;
let actions: Extract<DictationPreview, { kind: 'kept' }> | null = null;

function node(tag: 'div' | 'span', className: string, text = ''): HTMLElement {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

function button(label: string, run: () => void): HTMLButtonElement {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = 'lair-dict-btn';
  element.textContent = label;
  element.addEventListener('click', run);
  return element;
}

function build(kind: DictationPreview['kind']): HTMLElement {
  const element = node('div', 'lair-dict-preview');
  element.dataset.kind = kind;
  const text = node('div', 'lair-dict-preview-text');
  text.append(node('span', ''), node('span', 'lair-dict-preview-faint'));
  if (kind === 'live') { element.append(text); return element; }
  element.setAttribute('role', 'status');
  const row = node('div', 'lair-dict-preview-actions');
  row.append(button(composerText('composer.dict.keptInsert'), () => actions?.insert()), button(composerText('composer.dict.keptDiscard'), () => actions?.discard()));
  element.append(node('div', 'lair-dict-preview-title', composerText('composer.dict.keptTitle')), text, row);
  return element;
}

export function paintDictationPreview(preview: DictationPreview | null): void {
  actions = preview?.kind === 'kept' ? preview : null;
  const wrapper = preview ? document.querySelector('#input-area > .input-wrapper') : null;
  if (!preview || !wrapper) { box?.remove(); box = null; return; }
  if (box?.dataset.kind !== preview.kind) { box?.remove(); box = build(preview.kind); }
  if (box.nextElementSibling !== wrapper) wrapper.before(box);
  const [solid, faint] = box.querySelector<HTMLElement>('.lair-dict-preview-text')!.children as unknown as HTMLElement[];
  const idle = preview.kind === 'live' && !preview.solid && !preview.faint
    ? composerText(preview.finishing ? 'composer.dict.waiting' : 'composer.dict.previewIdle') : '';
  const first = preview.kind === 'kept' ? preview.text : preview.solid;
  const rest = preview.kind === 'kept' ? '' : idle || (preview.faint && preview.solid ? ` ${preview.faint}` : preview.faint);
  if (solid.textContent === first && faint.textContent === rest) return;
  solid.textContent = first;
  faint.textContent = rest;
  // Keep the newest words visible in long dictation.
  const text = solid.parentElement!;
  text.scrollTop = text.scrollHeight;
}

registerContextMenu({
  selector: '.lair-dict-preview[data-kind="kept"]',
  build: () => actions ? [[
    { label: composerText('composer.dict.keptInsert'), run: actions.insert },
    { label: composerText('composer.dict.keptDiscard'), run: actions.discard },
  ]] : null,
});
