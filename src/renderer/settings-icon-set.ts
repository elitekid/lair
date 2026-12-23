// Icon picker under advanced general settings.
// Match the theme radio list with six weights (regular, thin, light, bold, fill, duotone) and four preview icons per row.
// Send icons.set through theme customization. The main process creates a numbered custom theme if needed. Theme broadcast listeners update
// screen icons, so skip applyIconSet here. update renders selection from the snapshot received by settings-theme-list.ts.
// Fetch preview sets once on first visibility. Skip retrieval if settings stay closed.
// Expose only the existing Apply action in each row's context menu for right-click, Shift+F10 and long press.
// Show imported icon count, sources and removal below the list only when present. Skip confirmation because removal supports undo.
import { THEME_ICON_SETS, type ThemeIconsRef, type ThemeSnapshot } from '../shared/theme-catalog.js';
import { t } from '../shared/i18n/settings.js';
import { t as commonText } from '../shared/i18n/common.js';
import { closeContextMenuIn, registerContextMenu, type MenuGroup } from './context-menu.js';
import { iconSetPreview } from './icon-render.js';
import { toast } from './modals.js';
import { sendTheme, themeErrorText } from './theme-actions.js';
import { node } from './util.js';

type IconSetName = (typeof THEME_ICON_SETS)[number];

/** Use preview keys without state pairs such as star and star-fill so fill previews appear filled. */
const PREVIEW_KEYS = ['file-text', 'magnifying-glass', 'trash', 'clock'];
const PREVIEW_SIZE = 16;

function labelOf(name: IconSetName): string {
  switch (name) {
    case 'regular': return t('settings.iconSet.regular');
    case 'thin': return t('settings.iconSet.thin');
    case 'light': return t('settings.iconSet.light');
    case 'bold': return t('settings.iconSet.bold');
    case 'fill': return t('settings.iconSet.fill');
    case 'duotone': return t('settings.iconSet.duotone');
  }
}

const setNameOf = (value: unknown): IconSetName | undefined => THEME_ICON_SETS.find(name => name === value);

/** Selected set in the snapshot's current theme. Default to regular for uncustomized or missing values. */
const chosenOf = (snapshot: ThemeSnapshot): IconSetName => setNameOf(snapshot.current?.values['icons.set']) ?? 'regular';

/** Join unique license (source) labels with commas. Use readable names for user and own. */
function sourcesText(ref: ThemeIconsRef): string {
  // Display each license and source combination once. Limit source text to the first 60 characters.
  const label = (license: string): string => (license === 'user' ? t('settings.iconSet.license.user') : license === 'own' ? t('settings.iconSet.license.own') : license);
  const parts = ref.sources.map(item => (item.source ? `${label(item.license)} (${item.source.length > 60 ? `${item.source.slice(0, 59).replace(/[\uD800-\uDBFF]$/, '')}…` : item.source})` : label(item.license)));
  return [...new Set(parts)].join(', ');
}

function rowNode(name: IconSetName, checked: boolean, preview: SVGSVGElement[] | undefined): HTMLElement {
  const row = node('div', 'sv-theme-row');
  row.dataset.iconSet = name;
  const pick = node('button', 'sv-theme-pick');
  pick.type = 'button';
  pick.setAttribute('role', 'radio');
  pick.setAttribute('aria-checked', String(checked));
  pick.tabIndex = checked ? 0 : -1;
  const dot = node('span', 'sv-theme-dot');
  dot.setAttribute('aria-hidden', 'true');
  const icons = node('span');
  icons.setAttribute('aria-hidden', 'true');
  icons.style.display = 'inline-flex';
  icons.style.flex = 'none';
  icons.style.gap = '6px';
  icons.style.minWidth = `${PREVIEW_KEYS.length * PREVIEW_SIZE + (PREVIEW_KEYS.length - 1) * 6}px`;
  if (preview) icons.append(...preview.map(svg => svg.cloneNode(true)));
  pick.append(dot, icons, node('span', 'sv-theme-label', labelOf(name)));
  row.append(pick);
  return row;
}

export interface IconSetList {
  /** Refresh selection from the theme list snapshot. */
  update(snapshot: ThemeSnapshot): void;
  /** Release menu registrations, handlers and visibility observers. */
  dispose(): void;
}

/** Mount the picker in the advanced general settings icon row and reveal it. */
export function wireIconSetList(row: HTMLElement): IconSetList {
  const block = node('div', 'sv-icon-set');
  const title = node('div', 'sp-label');
  title.append(node('span', 'cv-name', t('settings.iconSet.title')));
  const host = node('div', 'sv-theme-list');
  host.id = 'icon-set-list';
  host.setAttribute('role', 'radiogroup');
  host.setAttribute('aria-label', t('settings.iconSet.title'));
  // Show imported count and sources as plain borderless text without background beside a standard remove button. Hide when empty.
  const imported = node('div', 'sv-icon-imported');
  imported.hidden = true;
  const importedText = node('span');
  const clear = node('button', 'btn btn-ghost', t('settings.iconSet.clear'));
  clear.type = 'button';
  clear.setAttribute('aria-label', t('settings.iconSet.clearLabel'));
  imported.append(importedText, clear);
  block.append(title, host, imported);
  row.append(block);
  row.hidden = false;

  let alive = true;
  let chosen: IconSetName | null = null;
  let drawn = '';
  let importedDrawn = '';
  let clearing = false;
  const previews = new Map<IconSetName, SVGSVGElement[]>();

  /** Sync imported icons with the snapshot only when text changes. */
  const renderImported = (ref: ThemeIconsRef | undefined): void => {
    const text = ref ? t('settings.iconSet.imported', { count: ref.count, sources: sourcesText(ref) }) : '';
    if (text === importedDrawn) return;
    importedDrawn = text;
    importedText.textContent = text;
    imported.hidden = !text;
  };

  /** Remove all imported icons. Refresh icons and this row on theme broadcast. Notify on failure. */
  const onClear = (): void => {
    if (clearing) return;
    clearing = true;
    clear.disabled = true;
    void sendTheme({ op: 'icons', remove: 'all' }).then(result => {
      toast(result.ok ? t('settings.iconSet.cleared') : themeErrorText(result.code, result.limit), 4000);
    }).finally(() => {
      clearing = false;
      if (alive) clear.disabled = false;
    });
  };
  clear.addEventListener('click', onClear);

  const render = (): void => {
    if (chosen === null) return;
    const signature = JSON.stringify([chosen, previews.size]);
    if (signature === drawn) return;
    drawn = signature;
    closeContextMenuIn(host);
    const keepFocus = host.contains(document.activeElement);
    const focused = setNameOf((document.activeElement as HTMLElement | null)?.closest<HTMLElement>('#icon-set-list .sv-theme-row')?.dataset.iconSet) ?? chosen;
    host.replaceChildren(...THEME_ICON_SETS.map(name => rowNode(name, name === chosen, previews.get(name))));
    if (keepFocus) host.querySelector<HTMLElement>(`.sv-theme-row[data-icon-set="${focused}"] .sv-theme-pick`)?.focus({ preventScroll: true });
  };

  // Fetch preview sets once on first visibility. iconSetPreview falls back to regular for unavailable sets.
  const observer = new IntersectionObserver(entries => {
    if (!entries.some(entry => entry.isIntersecting)) return;
    observer.disconnect();
    void Promise.all(THEME_ICON_SETS.map(async name => { previews.set(name, await iconSetPreview(name, PREVIEW_KEYS, PREVIEW_SIZE)); }))
      .then(() => { if (alive) render(); });
  });
  observer.observe(host);

  /** Ignore the current selection. On rejection or failure notify and redraw from current state. */
  const choose = async (row: HTMLElement): Promise<void> => {
    const name = setNameOf(row.dataset.iconSet);
    if (!name || row.querySelector('.sv-theme-pick')?.getAttribute('aria-checked') === 'true') return;
    const result = await sendTheme({ op: 'set', values: { 'icons.set': name } });
    const refused = result.rejected?.find(item => item.key === 'icons.set');
    if (result.ok && !refused) return;
    toast(themeErrorText(result.ok ? refused?.code : result.code, result.ok ? undefined : result.limit), 4000);
    if (!alive) return;
    drawn = '';
    render();
  };

  const onClick = (event: MouseEvent): void => {
    const row = (event.target as Element | null)?.closest<HTMLElement>('.sv-theme-pick')?.closest<HTMLElement>('.sv-theme-row');
    if (row) void choose(row);
  };
  // Arrow keys move focus and selection together. Only the selected radio row participates in tab order.
  const onKey = (event: KeyboardEvent): void => {
    const step = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 0;
    const current = (event.target as Element | null)?.closest<HTMLElement>('.sv-theme-pick');
    if (!step || !current) return;
    const picks = Array.from(host.querySelectorAll<HTMLElement>('.sv-theme-pick'));
    const next = picks[(picks.indexOf(current) + step + picks.length) % picks.length];
    if (!next) return;
    event.preventDefault();
    next.focus();
    next.click();
  };
  host.addEventListener('click', onClick);
  host.addEventListener('keydown', onKey);

  const stopMenu = registerContextMenu({
    selector: '#icon-set-list .sv-theme-row[data-icon-set]',
    longPress: true,
    build: (el): MenuGroup[] | null => {
      const row = el as HTMLElement;
      if (!setNameOf(row.dataset.iconSet)) return null;
      return [[{ label: commonText('common.apply'), icon: 'check', run: () => { void choose(row); } }]];
    },
  });

  return {
    update: snapshot => {
      if (!alive) return;
      chosen = chosenOf(snapshot);
      render();
      renderImported(snapshot.current?.icons);
    },
    dispose: () => {
      if (!alive) return;
      alive = false;
      observer.disconnect();
      stopMenu();
      host.removeEventListener('click', onClick);
      host.removeEventListener('keydown', onKey);
      clear.removeEventListener('click', onClear);
    },
  };
}
