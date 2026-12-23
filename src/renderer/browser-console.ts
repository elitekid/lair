// Render the browser console list with the same layout as paintConsole in browser-panel.ts.
// Use only supplied values and callbacks, leaving globals untouched. The only change is to skip identical renders (tab, lines, selection and insertion block message).
import type { PreviewConsoleEntry, PreviewTab } from '../shared/contracts.js';
import { closeContextMenuIn } from './context-menu.js';
import { icon } from './icon-render.js';
import { node } from './util.js';
import { t } from '../shared/i18n/browser.js';

/** Console list data and actions */
export interface ConsoleView {
  list: HTMLElement;
  tab: PreviewTab | undefined;
  open: boolean;
  entries: PreviewConsoleEntry[];
  /** Selected line numbers updated here with add and delete */
  picked: Set<number>;
  /** Message disabling insertion, empty when enabled */
  aimBlock: () => string;
  setBlock: (text: string) => void;
  button: (label: string, className?: string) => HTMLButtonElement;
  insert: (opener: HTMLElement) => void;
  repaint: () => void;
  schedule: () => void;
}

/** Last element and content signature. Redraw if either changes. */
let drawn: { list: HTMLElement; sig: string } | null = null;

export function paintConsoleList(view: ConsoleView): void {
  const { list, tab, entries, picked } = view;
  list.hidden = !view.open || !tab;
  if (list.hidden || !tab) { view.schedule(); return; }
  if (!entries.length) {
    const sig = `${tab.id}|empty`;
    if (drawn?.list !== list || drawn.sig !== sig) { closeContextMenuIn(list); list.replaceChildren(node('p', 'browser-console-empty', t('browser.panel.consoleEmpty'))); drawn = { list, sig }; }
    view.schedule();
    return;
  }
  const block = view.aimBlock();
  view.setBlock(block);
  const sig = `${tab.id}|${block}|${entries.map(entry => `${entry.seq}${picked.has(entry.seq) ? '*' : ''}`).join(',')}`;
  if (drawn?.list === list && drawn.sig === sig) { view.schedule(); return; }
  const glyph = { error: 'x', exception: 'x', warning: 'warning', network: 'info' } as const;
  const fixed = entries.filter(entry => entry.level !== 'warning');
  const head = node('div', 'browser-console-head');
  const pickedCount = entries.filter(entry => picked.has(entry.seq)).length;
  const insert = view.button(pickedCount ? t('browser.panel.consoleInsertN', { n: pickedCount }) : t('browser.panel.consoleInsert'), 'lair-handoff-open browser-console-insert');
  insert.disabled = (!pickedCount && !fixed.length) || Boolean(block);
  insert.title = block ? block : pickedCount ? t('browser.panel.consoleInsertHintPicked') : t('browser.panel.consoleInsertHintAll');
  insert.addEventListener('click', () => view.insert(insert));
  head.append(insert);
  const rows = entries.map(entry => {
    const row = node('label', 'browser-console-row');
    row.dataset.level = entry.level;
    const box = node('input', 'browser-console-pick');
    box.type = 'checkbox';
    box.checked = picked.has(entry.seq);
    box.setAttribute('aria-label', t('browser.panel.consolePickLine'));
    box.addEventListener('change', () => { if (box.checked) picked.add(entry.seq); else picked.delete(entry.seq); view.repaint(); });
    const mark = node('span', 'browser-console-level');
    mark.innerHTML = icon(glyph[entry.level], 12);
    const where = entry.url ? `${entry.url}${entry.line ? `:${entry.line}` : ''}` : '';
    const text = node('span', 'browser-console-text', entry.text);
    row.append(box, mark, text);
    if (where) { const place = node('span', 'browser-console-where', where); place.title = where; row.append(place); }
    return row;
  });
  closeContextMenuIn(list);
  list.replaceChildren(head, ...rows);
  drawn = { list, sig };
  view.schedule();
}
