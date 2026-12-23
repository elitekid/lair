// Shared computer picker components extracted from send-to-computer.ts include modal shells, sections, list rows and radio rows.
// The chat transfer dialog (send-to-computer.ts) and copy preview (transfer-preview.ts) share the original stc-* classes and appearance.
// Build stateless UI only. Invoke caller callbacks on selection.
import { node } from './util.js';

/** Modal shell elements. The caller fills body and buttons and appends overlay to document.body. */
export interface PickModal { overlay: HTMLElement; modal: HTMLElement; title: HTMLElement; body: HTMLElement; buttons: HTMLElement }

/** mark names the overlay data attribute (e.g. 'sendToComputer'). modalClass adds a modal class (e.g. 'stc-modal'). */
export function pickModal(mark: string, modalClass: string, bodyClass: string, titleText: string): PickModal {
  const overlay = node('div', 'modal-overlay');
  overlay.dataset[mark] = '';
  const modal = node('div', `modal ${modalClass}`);
  modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); modal.setAttribute('aria-label', titleText);
  overlay.append(modal);
  const title = node('div', 'modal-title', titleText);
  const body = node('div', `modal-body ${bodyClass}`);
  const buttons = node('div', 'modal-buttons');
  return { overlay, modal, title, body, buttons };
}

/** Labeled section. */
export function pickSection(label: string, ...children: HTMLElement[]): HTMLElement {
  const block = node('div', 'stc-section');
  block.append(node('div', 'stc-label', label), ...children);
  return block;
}

/** Remember focus before rendering and restore it to the same item by data-key. */
export function keepFocus(container: HTMLElement, rebuild: () => void): void {
  const focused = document.activeElement;
  const key = focused instanceof HTMLElement && container.contains(focused) ? focused.dataset.key : undefined;
  rebuild();
  if (key === undefined) return;
  const again = Array.from(container.querySelectorAll<HTMLElement>('[data-key]')).find(element => element.dataset.key === key);
  again?.focus();
}

/** List row selection button. key restores focus after rendering and detail supplies secondary text. */
export function pickListRow(options: { key: string; label: string; detail?: string; selected: boolean; disabled: boolean; onPick: () => void }): HTMLButtonElement {
  const item = node('button', `stc-row${options.selected ? ' is-selected' : ''}`);
  item.type = 'button'; item.disabled = options.disabled; item.dataset.key = options.key;
  item.setAttribute('aria-pressed', options.selected ? 'true' : 'false');
  item.append(node('span', 'stc-row-name', options.label));
  if (options.detail) item.append(node('span', 'stc-row-detail', options.detail));
  item.addEventListener('click', options.onPick);
  return item;
}

/** Radio row. group names the radio group, key supplies its value and focus key, and hint provides secondary text. Call onPick when selected. */
export function pickRadioRow(options: { group: string; key: string; label: string; hint?: string; selected: boolean; disabled: boolean; onPick: () => void }): HTMLLabelElement {
  const item = node('label', `stc-radio${options.selected ? ' is-selected' : ''}`);
  const input = node('input'); input.type = 'radio'; input.name = options.group;
  input.checked = options.selected; input.disabled = options.disabled; input.dataset.key = options.key;
  input.addEventListener('change', () => { if (input.checked) options.onPick(); });
  const text = node('span', 'stc-radio-text');
  text.append(node('span', 'stc-radio-label', options.label));
  if (options.hint) text.append(node('span', 'stc-radio-hint', options.hint));
  item.append(input, text);
  return item;
}
