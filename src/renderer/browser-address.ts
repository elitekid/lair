// Wire browser address focus, blur, outside presses, input and keydown, formerly in browser-panel.ts render.
// Change editing and localNotice only via setters. Use supplied render and scheduling callbacks.
import { displayUrl } from './browser-url-display.js';
import { askSuggest, chooseSuggest, closeSuggest, scheduleSuggest, setSuggestIndex, suggestActiveIndex, suggestBlurred, suggestInputChanged, suggestItemCount, suggestPicked } from './browser-suggest.js';

export interface AddressDeps {
  address: HTMLInputElement;
  /** Compare render roots so stale handlers cannot affect newer renders. */
  root: HTMLElement;
  ui(): { root: HTMLElement; suggest: HTMLElement; address: HTMLElement } | null;
  drawDoc(): Document;
  schedule(): void;
  paint(): void;
  setEditing(value: boolean): void;
  clearNotice(): void;
  submit(text: string): Promise<void>;
  /** Caller supplies the Korean IME composition check to avoid a right-panels import cycle. */
  composing(event: KeyboardEvent): boolean;
}

/** Bind events and return cleanup for render teardown. */
export function wireAddress(deps: AddressDeps): () => void {
  const { address, root, ui, drawDoc, schedule, paint, setEditing, clearNotice, submit } = deps;
  address.addEventListener('focus', () => {
    address.select();
    askSuggest(true);
  });
  address.addEventListener('blur', () => {
    setEditing(false);
    // Advance generation on blur to discard pending suggestions.
    suggestBlurred();
    if (address.dataset.chromeUrl) paintAddressValue(address, address.dataset.chromeUrl);
    schedule();
  });
  // Close before an outside press can select a suggestion, letting the original target receive it. Listen on the rendering document until redraw.
  const outsideDown = (event: Event) => {
    const now = ui();
    if (!now || now.root !== root || now.suggest.hidden) return;
    const target = event.target as Node;
    if (now.suggest.contains(target) || now.address.contains(target)) return;
    closeSuggest();
    schedule();
  };
  const downDoc = drawDoc();
  downDoc.addEventListener('pointerdown', outsideDown, true);
  // Raw text for an unedited display value, otherwise null.
  const untouchedRaw = (): string | null => {
    const raw = address.dataset.raw;
    return raw && address.value === displayUrl(raw) ? raw : null;
  };
  // Copy or cut raw text on full selection. Preserve default behavior for partial selections.
  const copyRaw = (event: ClipboardEvent) => {
    const raw = untouchedRaw();
    if (raw === null || address.selectionStart !== 0 || address.selectionEnd !== address.value.length || !event.clipboardData) return;
    event.clipboardData.setData('text/plain', raw);
    event.preventDefault();
    // Only copy readOnly fields without clearing them.
    if (event.type === 'cut' && !address.readOnly) {
      address.value = '';
      setEditing(true);
      paint();
    }
  };
  address.addEventListener('copy', copyRaw);
  address.addEventListener('cut', copyRaw);
  // Query once after 80ms of inactivity. Discard stale replies by generation.
  address.addEventListener('input', () => {
    setEditing(true);
    clearNotice();
    suggestInputChanged();
    paint();
    scheduleSuggest();
  });
  address.addEventListener('keydown', event => {
    // During Korean composition Enter and arrows finish composition. Never use them to select suggestions or navigate.
    if ((event.key === 'Enter' || event.key === 'ArrowDown' || event.key === 'ArrowUp') && deps.composing(event)) return;
    const now = ui();
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!suggestItemCount() || !now || now.suggest.hidden) { askSuggest(); return; }
      const last = suggestItemCount() - 1;
      setSuggestIndex(event.key === 'ArrowDown' ? (suggestActiveIndex() >= last ? 0 : suggestActiveIndex() + 1) : (suggestActiveIndex() <= 0 ? last : suggestActiveIndex() - 1), true);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const picked = now && !now.suggest.hidden ? suggestPicked() : undefined;
      if (picked) chooseSuggest(picked);
      else { void submit(untouchedRaw() ?? address.value); address.blur(); }
    } else if (event.key === 'Escape' && !deps.composing(event)) {
      // Escape cancels composition without ending address editing. With suggestions open, the first Escape closes only the list.
      if (now && !now.suggest.hidden) { event.preventDefault(); event.stopPropagation(); closeSuggest(); schedule(); return; }
      setEditing(false);
      paint();
      address.blur();
    }
  });
  return () => downDoc.removeEventListener('pointerdown', outsideDown, true);
}

/** Outside editing show a readable address and keep the original in data-raw. */
export function paintAddressValue(address: HTMLInputElement, raw: string): void {
  // Skip writes if both original and displayed value match. Decode only changed originals. Restore edited fields to the original display.
  const shown = shownByAddress.get(address);
  if (shown !== undefined && address.dataset.raw === raw && address.value === shown) return;
  const display = displayUrl(raw);
  address.value = display;
  address.dataset.raw = raw;
  shownByAddress.set(address, display);
}

/** Last display value written per address field. */
const shownByAddress = new WeakMap<HTMLInputElement, string>();
