// Shared panel components for navigation bars, list rows, status displays and row reconciliation only.
// Keep no state, document listeners, timers or observers. Avoid global app reads. Use caller text and invoke only supplied callbacks.
import { closeContextMenuIn, contextMenuTarget, openContextMenuFor } from './context-menu.js';
import { icon } from './icon-render.js';
import { node } from './util.js';

export interface PanelSegOption { value: string; label: string; icon?: string; cls?: string; title?: string }
export interface PanelSegOptions { label: string; value: string; options: PanelSegOption[]; onChange: (value: string) => void }
export interface PanelSeg {
  el: HTMLElement;
  /** Sync selection only without callbacks. */
  set(value: string): void;
  /** Update only changed button labels without callbacks. */
  setLabel(value: string, label: string): void;
}

export interface PanelNavOptions {
  search?: { placeholder: string; label: string; value?: string; maxLength?: number; onInput: (query: string) => void };
  seg?: PanelSegOptions;
  trailing?: HTMLElement;
}

export interface PanelNav {
  el: HTMLElement;
  /** Sync search text only without callbacks. */
  setQuery(query: string): void;
  query(): string;
  /** Sync segment selection only without callbacks. */
  setSeg(value: string): void;
  /** Update only changed segment labels without callbacks. */
  setSegLabel(value: string, label: string): void;
}

/** Build navigation from search, segments and trailing content. Omit absent slots. */
export function panelNav(options: PanelNavOptions): PanelNav {
  const el = node('div', 'pk-nav');
  let input: HTMLInputElement | undefined;
  if (options.search) {
    const search = options.search;
    const wrap = node('div', 'fl-search-wrap');
    const mark = node('span', 'fl-search-icon');
    mark.innerHTML = icon('magnifying-glass', 16);
    const field = node('input', 'fl-search') as HTMLInputElement;
    field.type = 'text';
    field.placeholder = search.placeholder;
    field.setAttribute('aria-label', search.label);
    field.value = search.value ?? '';
    field.autocomplete = 'off';
    if (search.maxLength !== undefined) field.maxLength = search.maxLength;
    // Filter on every input even during Korean IME composition.
    field.addEventListener('input', () => search.onInput(field.value));
    field.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || !field.value) return;
      if (event.isComposing || event.keyCode === 229) return;
      field.value = '';
      search.onInput('');
      // Escape that clears input keeps the panel open because wireViewerEscape checks defaultPrevented.
      event.preventDefault();
    });
    wrap.append(mark, field);
    el.append(wrap);
    input = field;
  }
  const seg = options.seg ? panelSeg(options.seg) : null;
  if (seg) el.append(seg.el);
  if (options.trailing) el.append(options.trailing);
  return {
    el,
    setQuery(query) { if (input) input.value = query; },
    query: () => input?.value ?? '',
    setSeg(value) { seg?.set(value); },
    setSegLabel(value, label) { seg?.setLabel(value, label); },
  };
}

/** Stateless segmented pills handle only selection indicators and button labels. */
export function panelSeg(options: PanelSegOptions): PanelSeg {
  const group = node('span', 'ux-seg');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', options.label);
  const buttons = new Map<string, HTMLButtonElement>();
  const paint = (value: string) => {
    for (const [key, button] of buttons) {
      const on = key === value;
      button.classList.toggle('active', on);
      button.setAttribute('aria-pressed', String(on));
    }
  };
  for (const option of options.options) {
    const classes = `${option.icon ? 'se-opt pk-seg-icon' : 'se-opt'}${option.cls ? ` ${option.cls}` : ''}`;
    const button = node('button', classes, option.icon ? undefined : option.label) as HTMLButtonElement;
    button.type = 'button';
    if (option.icon) {
      button.innerHTML = icon(option.icon, 16);
      button.title = option.label;
      button.setAttribute('aria-label', option.label);
    }
    if (option.title) button.title = option.title;
    button.addEventListener('click', () => { paint(option.value); options.onChange(option.value); });
    buttons.set(option.value, button);
    group.append(button);
  }
  paint(options.value);
  return {
    el: group,
    set: paint,
    setLabel(value, label) {
      const button = buttons.get(value);
      if (button && button.textContent !== label) button.textContent = label;
    },
  };
}

export interface PanelRowOptions {
  tag?: 'li' | 'div';
  cls?: string;
  key: string;
  mark?: HTMLElement;
  title: string | HTMLElement;
  sub?: string | HTMLElement;
  meta?: string;
  badges?: HTMLElement[];
  primary?: { icon: string; label: string; run: () => void };
  /** Primary non-button control such as a switch for the primary slot. */
  control?: HTMLElement;
  onOpen?: (row: HTMLElement) => void;
  expanded?: boolean;
  more?: { label: string };
}

function actionButton(className: string, iconName: string, label: string): HTMLButtonElement {
  const button = node('button', className) as HTMLButtonElement;
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.innerHTML = icon(iconName, 16);
  return button;
}

/** Pass a badge and name line as panelRow title so descriptions start at the row's left edge regardless of badge width. */
export function panelRowTitle(mark: HTMLElement, name: string): HTMLElement {
  const line = node('span', 'pk-name-line');
  line.append(mark, node('span', 'pk-name', name));
  return line;
}

/** Preserve semantic cls and data-key on list rows for shared menu registration. */
export function panelRow(options: PanelRowOptions): HTMLElement {
  const row = node(options.tag ?? 'div', `pk-row${options.cls ? ` ${options.cls}` : ''}`);
  row.dataset.key = options.key;
  if (options.mark) {
    const mark = node('span', 'pk-mark');
    mark.append(options.mark);
    row.append(mark);
  }
  const main = node('div', 'pk-main');
  const title = node('div', 'pk-title');
  if (typeof options.title === 'string') title.append(node('span', 'pk-name', options.title));
  else title.append(options.title);
  main.append(title);
  if (options.sub) {
    const sub = node('div', 'pk-sub');
    if (typeof options.sub === 'string') sub.textContent = options.sub;
    else sub.append(options.sub);
    main.append(sub);
  }
  const { onOpen } = options;
  if (onOpen) {
    main.dataset.act = 'open';
    main.setAttribute('role', 'button');
    main.tabIndex = 0;
    main.setAttribute('aria-expanded', String(!!options.expanded));
    main.addEventListener('keydown', event => {
      if (event.target !== main) return;
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      onOpen(row);
    });
    row.addEventListener('click', event => {
      const target = event.target as Element | null;
      if (target?.closest('button, a, input, textarea, select, label, summary, .pk-open')) return;
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) return; // Avoid opening during text selection.
      onOpen(row);
    });
  }
  const end = node('div', 'pk-end');
  if (options.meta) end.append(node('span', 'pk-meta', options.meta));
  if (options.badges) end.append(...options.badges);
  if (options.primary) {
    const { primary } = options;
    const button = actionButton('pk-act', primary.icon, primary.label);
    button.dataset.act = 'primary';
    button.addEventListener('click', event => { event.stopPropagation(); primary.run(); });
    end.append(button);
  }
  if (options.control) end.append(options.control);
  if (options.more) {
    const button = actionButton('pk-act pk-more', 'dots-three', options.more.label);
    button.dataset.act = 'more';
    button.setAttribute('aria-haspopup', 'menu');
    button.addEventListener('click', event => { event.stopPropagation(); openContextMenuFor(row, button); });
    end.append(button);
  }
  row.append(main, end);
  return row;
}

/** Sync row expansion indicator. */
export function setRowOpen(row: HTMLElement, open: boolean): void {
  row.classList.toggle('is-open', open);
  row.querySelector('.pk-main')?.setAttribute('aria-expanded', String(open));
}

/** Place a 28px back row with arrow and list name atop same-pane details. Click invokes the supplied run. */
export function panelBack(label: string, run: () => void): HTMLButtonElement {
  const button = node('button', 'pk-back') as HTMLButtonElement;
  button.type = 'button';
  const mark = node('span', 'pk-back-icon');
  mark.innerHTML = icon('caret-left', 16);
  button.append(mark, node('span', 'pk-back-label', label));
  button.addEventListener('click', () => run());
  return button;
}

export interface PanelStateOptions {
  kind: 'empty' | 'loading' | 'error' | 'no-match';
  title: string;
  body?: string;
  action?: { label: string; run: () => void };
}

/** Show a title, description and one next action for empty, loading, error and no-match states. */
export function panelState(options: PanelStateOptions): HTMLElement {
  const box = node('div', 'pk-state');
  box.dataset.kind = options.kind;
  if (options.kind === 'error') box.setAttribute('role', 'alert');
  else if (options.kind === 'loading') box.setAttribute('role', 'status');
  box.append(node('strong', '', options.title));
  if (options.body) box.append(node('p', '', options.body));
  if (options.action) {
    const { action } = options;
    const button = node('button', 'lair-handoff-open', action.label) as HTMLButtonElement;
    button.type = 'button';
    button.addEventListener('click', action.run);
    box.append(button);
  }
  return box;
}

export interface SyncItem { key: string; sig: string; build: () => HTMLElement }

function makeSynced(item: SyncItem): HTMLElement {
  const element = item.build();
  element.dataset.syncKey = item.key;
  element.dataset.syncSig = item.sig;
  return element;
}

/** Reconcile host children in items order. Preserve matching key and sig, replacing only changed rows. Close menus for changed or removed rows. Restore focus by key and data-act, falling back to row open for missing or disabled actions, a neighboring open action for removed rows, then host. */
export function syncRows(host: HTMLElement, items: readonly SyncItem[]): void {
  // Close only menus on changing or disappearing rows before capturing focus because closing returns focus to More.
  const menuTarget = contextMenuTarget();
  if (menuTarget && host.contains(menuTarget)) {
    let owner: Element = menuTarget;
    while (owner.parentElement && owner.parentElement !== host) owner = owner.parentElement;
    const key = (owner as HTMLElement).dataset.syncKey;
    if (!items.some(item => item.key === key && item.sig === (owner as HTMLElement).dataset.syncSig)) closeContextMenuIn(owner);
  }
  let focusKey: string | undefined;
  let focusAct: string | undefined;
  let focusIndex = 0;
  let focusEl: HTMLElement | null = null;
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== host && host.contains(active)) {
    let child: HTMLElement = active;
    while (child.parentElement && child.parentElement !== host) child = child.parentElement;
    focusEl = active;
    focusKey = child.dataset.syncKey;
    focusAct = active.closest<HTMLElement>('[data-act]')?.dataset.act;
    focusIndex = Array.prototype.indexOf.call(host.children, child);
  }
  const existing = new Map<string, HTMLElement>();
  const wanted = new Set(items.map(item => item.key));
  for (const child of Array.from(host.children) as HTMLElement[]) {
    const key = child.dataset.syncKey;
    if (key !== undefined && wanted.has(key)) existing.set(key, child);
    else child.remove();
  }
  let cursor: Element | null = host.firstElementChild;
  for (const item of items) {
    let element = existing.get(item.key);
    if (element && element.dataset.syncSig !== item.sig) {
      const fresh = makeSynced(item);
      element.replaceWith(fresh);
      if (cursor === element) cursor = fresh;
      element = fresh;
    } else if (!element) {
      element = makeSynced(item);
    }
    if (element === cursor) cursor = element.nextElementSibling;
    else if (cursor && cursor.nextElementSibling === element) {
      host.append(cursor);
      cursor = element.nextElementSibling;
    } else host.insertBefore(element, cursor);
  }
  if (focusKey === undefined || (document.activeElement === focusEl && focusEl?.isConnected)) return;
  const rows = Array.from(host.children) as HTMLElement[];
  let target: HTMLElement | null = null;
  const row = rows.find(child => child.dataset.syncKey === focusKey);
  if (row) {
    if (focusAct) target = row.querySelector<HTMLElement>(`[data-act="${CSS.escape(focusAct)}"]:not(:disabled)`);
    if (!target) target = row.querySelector<HTMLElement>('[data-act="open"]');
  } else if (rows.length) {
    const start = Math.min(focusIndex, rows.length - 1);
    for (let i = start; i >= 0 && !target; i -= 1) target = rows[i]!.querySelector<HTMLElement>('[data-act="open"]');
    for (let i = start + 1; i < rows.length && !target; i += 1) target = rows[i]!.querySelector<HTMLElement>('[data-act="open"]');
  }
  (target ?? host).focus({ preventScroll: true });
}
