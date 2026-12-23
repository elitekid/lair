// Custom themes under General settings.
// One radio row per theme with no customization first, color swatches and a trailing menu for rename and delete.
// Register rows with context-menu.ts for right-click, Shift+F10 and mobile long press. Avoid pills and chips.
// Use theme.custom bridge requests via theme-actions.ts for reads, switching, renaming and deletion. Redraw on lair:theme-custom broadcasts.
// Customize via chat without a value editor. Rows lack values, so leave swatches blank unless activated in this window.
import { openTransferPreview } from './transfer-preview.js';
import { isWebClient } from './web-notify.js';
import { transferAvailable } from './transfer-menu.js';
import { t as transferText } from '../shared/i18n/transfer.js';
import { cleanThemeName, themeImportName } from '../logic/theme-values.js';
import { THEME_LIMITS, THEME_TOKENS, type ThemeFile, type ThemeSnapshot } from '../shared/theme-catalog.js';
import { t } from '../shared/i18n/settings.js';
import { t as commonText } from '../shared/i18n/common.js';
import { closeContextMenuIn, openContextMenuFor, registerContextMenu, type MenuGroup } from './context-menu.js';
import { icon } from './icon-render.js';
import { confirmDialog, promptModal, toast } from './modals.js';
import { wireIconSetList } from './settings-icon-set.js';
import { wireThemeVideoRow } from './settings-theme-video.js';
import { deleteTheme, readThemes, renameTheme, sendTheme, switchTheme, themeApi } from './theme-actions.js';
import { showThemeImportModal, themePackageError } from './theme-import-card.js';
import { node } from './util.js';

const HEX_COLOR = /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i;
/** Paper background, text and accent swatches. Try successive keys for missing values in each. */
const SWATCH_KEYS: ReadonlyArray<readonly string[]> = [['surface.paper'], ['text.primary'], ['accent.brand', 'accent.action', 'link']];

type SwatchColors = { light: string[]; dark: string[] };
/** Cache colors for themes activated here since list rows lack values. */
const swatches = new Map<string, SwatchColors>();

function swatchOf(file: ThemeFile): SwatchColors {
  const pick = (scheme: 'light' | 'dark'): string[] => {
    const values = { ...file.values, ...file[scheme] };
    return SWATCH_KEYS.map(keys => {
      const found = keys.map(key => values[key]).find(value => typeof value === 'string' && HEX_COLOR.test(value));
      return typeof found === 'string' ? found : '';
    });
  };
  return { light: pick('light'), dark: pick('dark') };
}

const lightNow = (): boolean => document.documentElement.dataset.theme === 'light';

function swatchNode(colors: string[] | undefined): HTMLElement {
  const box = node('span', 'sv-theme-swatch');
  box.setAttribute('aria-hidden', 'true');
  for (let index = 0; index < SWATCH_KEYS.length; index += 1) {
    const cell = node('span');
    const color = colors?.[index];
    if (color) cell.style.backgroundColor = color;
    box.append(cell);
  }
  return box;
}

function rowNode(id: string | null, name: string, checked: boolean, colors: string[] | undefined): HTMLElement {
  const row = node('div', 'sv-theme-row');
  if (id) row.dataset.themeId = id; else row.dataset.themeNone = '';
  const pick = node('button', 'sv-theme-pick');
  pick.type = 'button';
  pick.setAttribute('role', 'radio');
  pick.setAttribute('aria-checked', String(checked));
  pick.tabIndex = checked ? 0 : -1;
  const dot = node('span', 'sv-theme-dot');
  dot.setAttribute('aria-hidden', 'true');
  pick.append(dot);
  if (id) pick.append(swatchNode(colors));
  pick.append(node('span', 'sv-theme-label', name));
  row.append(pick);
  if (id) {
    const more = node('button', 'icon-btn sv-theme-more');
    more.type = 'button';
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', 'false');
    const label = t('settings.themeList.more', { name });
    more.title = label;
    more.setAttribute('aria-label', label);
    more.innerHTML = icon('dots-three', 16);
    row.append(more);
  }
  return row;
}

/** Submit names from a rename modal. The main process rejects duplicate or invalid names and reports why. */
/** Noninteractive group heading for this computer or the connected computer's name with a connected computer note. */
function groupNode(name: string, note?: string): HTMLElement {
  const group = node('div', 'sv-theme-group');
  group.append(node('b', '', name));
  if (note) group.append(node('span', '', note));
  return group;
}

async function rename(entry: { id: string; name: string }): Promise<void> {
  const name = await promptModal({
    title: t('settings.themeList.renameTitle'), value: entry.name, maxLength: THEME_LIMITS.nameMax,
    validate: raw => (cleanThemeName(raw) === null ? t('settings.themeList.err.badName') : ''),
  });
  if (name === null || name === entry.name) return;
  const outcome = await renameTheme(entry.id, name);
  toast(outcome.ok ? t('settings.themeList.toast.renamed', { name }) : outcome.message, 4000);
}

/** Confirm deletion with Cancel as default. Deleted folders remain in trash for seven days. */
async function remove(entry: { id: string; name: string }): Promise<void> {
  const sure = await confirmDialog({
    title: t('settings.themeList.deleteTitle'), body: t('settings.themeList.deleteBody', { name: entry.name }),
    confirmLabel: commonText('common.delete'), danger: true, defaultCancel: true,
  });
  if (!sure) return;
  const outcome = await deleteTheme(entry.id, entry.name);
  toast(outcome.ok ? t('settings.themeList.toast.deleted', { name: entry.name }) : outcome.message, 4000);
}

/** Mount in settings. Call the returned cleanup on pagehide to remove broadcast subscriptions, menu registrations and event handlers. */
export function wireThemeList(): () => void {
  const host = document.getElementById('theme-list');
  const section = document.getElementById('row-theme-custom');
  const api = themeApi();
  if (!host || !section || !api) return () => undefined;
  const label = document.getElementById('theme-list-label');
  const desc = document.getElementById('theme-list-desc');
  const state = document.getElementById('theme-list-state');
  if (label) label.textContent = t('settings.themeList.label');
  if (desc) {
    const key = isWebClient() ? 'webDesc' : window.lair.remote.mode === 'remote' ? 'remoteDesc' : 'localDesc';
    desc.textContent = t(`settings.themeList.${key}`);
  }
  host.setAttribute('aria-label', t('settings.themeList.label'));
  section.hidden = false;
  // Render advanced background video (settings-theme-video.ts) and icon weight (settings-icon-set.ts) from the same snapshot and dispose together.
  const videoHost = document.getElementById('row-theme-video');
  const videoRow = videoHost ? wireThemeVideoRow(videoHost) : null;
  const iconHost = document.getElementById('row-icon-set');
  const iconSets = iconHost ? wireIconSetList(iconHost) : null;

  let latest: ThemeSnapshot | null = null;
  let drawn = '';
  let alive = true;

  const speed = document.getElementById('ui-motion-speed') as HTMLInputElement;
  const motion = THEME_TOKENS.find(row => row.key === 'motion.speed')!;
  speed.min = String(motion.min);
  speed.max = String(motion.max);
  speed.step = String(motion.step);
  speed.onchange = async () => {
    const value = speed.valueAsNumber;
    const saved = Number(latest?.current?.values[motion.key] ?? 1);
    if (!Number.isFinite(value) || !speed.validity.valid || value === saved) {
      speed.valueAsNumber = saved;
      return;
    }
    const result = await sendTheme({ op: 'set', values: { [motion.key]: value } });
    if (alive && (!result.ok || result.rejected?.length) && speed.valueAsNumber === value) {
      speed.valueAsNumber = Number(latest?.current?.values[motion.key] ?? 1);
    }
  };

  let closeImportCard: (() => void) | undefined;
  let exporting = false;
  const exportFile = async (id: string, source: 'local' | 'host'): Promise<void> => {
    const exportThemeFile = api.exportThemeFile;
    if (!exportThemeFile || exporting) return;
    exporting = true;
    try {
      const result = await exportThemeFile(id, source);
      if (!alive) return;
      if (result.ok) toast(t('settings.themePackage.exported'), 4000);
      else if (result.code !== 'cancelled') toast(themePackageError(result.code), 4000);
    } catch {
      if (alive) toast(themePackageError('internal'), 4000);
    } finally {
      exporting = false;
    }
  };

  const fileActions = node('div', 'sv-theme-file-actions');
  const importButton = node('button', 'btn btn-ghost', t('settings.themePackage.pick'));
  importButton.type = 'button';
  fileActions.append(importButton);
  const importFile = async (): Promise<void> => {
    const { inspectThemeFile, importThemeFile, discardThemeImport } = api;
    if (!inspectThemeFile || !importThemeFile || !discardThemeImport || importButton.disabled) return;
    importButton.disabled = true;
    let discard: (() => void) | undefined;
    try {
      const result = await inspectThemeFile();
      if (!result.ok) {
        if (alive && result.code !== 'cancelled') toast(themePackageError(result.code), 4000);
        return;
      }
      const { preview } = result;
      discard = () => { void discardThemeImport(preview.packageId).catch(() => undefined); };
      if (!alive) {
        discard();
        return;
      }
      closeImportCard = showThemeImportModal({
        preview,
        suggestedName: themeImportName(preview.name, (latest?.themes ?? [])
          .filter(entry => !latest?.remoteHost || !entry.remote).map(entry => entry.name)),
        commit: name => importThemeFile(preview.packageId, name),
        discard,
        onClose: () => {
          closeImportCard = undefined;
          importButton.disabled = false;
        },
      });
    } catch {
      discard?.();
      if (alive) toast(themePackageError('internal'), 4000);
    } finally {
      if (!closeImportCard) importButton.disabled = false;
    }
  };
  const onImportClick = (): void => { void importFile(); };
  const updateFileActions = (): void => {
    fileActions.hidden = !(api.inspectThemeFile && api.importThemeFile && api.discardThemeImport);
  };
  updateFileActions();
  host.after(fileActions);
  importButton.addEventListener('click', onImportClick);
  const stopConnection = window.lair.remote.onConnection(updateFileActions);

  const render = (snapshot: ThemeSnapshot | null): void => {
    latest = snapshot;
    updateFileActions();
    if (!snapshot) return;
    // Both rows independently check changes even when list redraw is skipped below.
    document.getElementById('row-ui-motion')!.hidden = false;
    const factor = Number(snapshot.current?.values[motion.key] ?? 1);
    if (speed.valueAsNumber !== factor) speed.valueAsNumber = factor;
    videoRow?.update(snapshot);
    iconSets?.update(snapshot);
    if (snapshot.current) swatches.set(snapshot.current.id, swatchOf(snapshot.current));
    // Discard swatches for deleted themes missing from the list.
    for (const id of swatches.keys()) if (!snapshot.themes.some(item => item.id === id)) swatches.delete(id);
    const light = lightNow();
    const colorsOf = (id: string): string[] | undefined => { const found = swatches.get(id); return found ? (light ? found.light : found.dark) : undefined; };
    const active = snapshot.themes.some(item => item.id === snapshot.active) ? snapshot.active : null;
    const remoteHost = snapshot.remoteHost ?? null;
    // Include snapshot.active in the signature since both hidden disconnected themes and no customization have null active.
    const signature = JSON.stringify([snapshot.status, active, snapshot.active, light, remoteHost, snapshot.themes.map(item => [item.id, item.name, item.remote === true, colorsOf(item.id)])]);
    if (signature === drawn) return;
    drawn = signature;
    // Close menus opened here before replacing the entire list.
    closeContextMenuIn(host);
    const focusedId = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('#theme-list .sv-theme-row')?.dataset.themeId ?? null;
    const keepFocus = host.contains(document.activeElement);
    const rowOf = (item: ThemeSnapshot['themes'][number]): HTMLElement => rowNode(item.id, item.name, item.id === active, colorsOf(item.id));
    // Connected windows group local and connected computer themes separately. Show only guidance in the remote group while disconnected.
    host.replaceChildren(
      // A selected remote theme remains applied while disconnected despite being absent from the list. Leave no customization unchecked too.
      rowNode(null, t('settings.themeList.none'), active === null && !(remoteHost && !remoteHost.reachable && snapshot.active), undefined),
      ...(remoteHost ? [
        groupNode(t('settings.themeList.groupLocal')),
        ...snapshot.themes.filter(item => !item.remote).map(rowOf),
        groupNode(remoteHost.name, t('settings.themeList.groupRemote')),
        ...(remoteHost.reachable ? snapshot.themes.filter(item => item.remote).map(rowOf) : [node('div', 'sv-theme-group-note', t('settings.themeList.remoteOffline'))]),
      ] : snapshot.themes.map(rowOf)),
    );
    // When disconnection hides the selected row and no radio is checked, make the first visible radio the Tab entry.
    const first = host.querySelector<HTMLElement>('.sv-theme-pick');
    if (first && !host.querySelector('.sv-theme-pick[tabindex="0"]')) first.tabIndex = 0;
    if (keepFocus) host.querySelector<HTMLElement>(focusedId ? `.sv-theme-row[data-theme-id="${focusedId}"] .sv-theme-pick` : '.sv-theme-row[data-theme-none] .sv-theme-pick')?.focus({ preventScroll: true });
    if (state) {
      state.textContent = snapshot.status === 'format-newer' ? t('settings.themeList.status.newer')
        : snapshot.status === 'load-failed' ? t('settings.themeList.status.loadFailed')
          : snapshot.themes.length ? '' : t('settings.themeList.empty');
    }
  };

  /** Save an explicit choice for that computer even when selecting the already displayed row in a connected window. */
  const choose = async (row: HTMLElement): Promise<void> => {
    const id = row.dataset.themeId ?? null;
    if (window.lair.remote.mode !== 'remote' && row.querySelector('.sv-theme-pick')?.getAttribute('aria-checked') === 'true') return;
    const outcome = await switchTheme(id);
    if (outcome.ok) return;
    toast(outcome.message, 4000);
    drawn = '';
    render(await readThemes());
  };

  const onClick = (event: MouseEvent): void => {
    const target = event.target as Element | null;
    const more = target?.closest<HTMLElement>('.sv-theme-more');
    if (more) {
      const row = more.closest<HTMLElement>('.sv-theme-row');
      if (row && openContextMenuFor(row, more)) more.setAttribute('aria-expanded', 'true');
      return;
    }
    const row = target?.closest<HTMLElement>('.sv-theme-pick')?.closest<HTMLElement>('.sv-theme-row');
    if (row) void choose(row);
  };
  // Radio group arrows move focus and selection between rows. Only the selected row enters tab order.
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

  // Each row shares one menu across overflow, right-click, Shift+F10 and long press. Read only the in-memory list for lightweight synchronous handling.
  const stopMenu = registerContextMenu({
    selector: '#theme-list .sv-theme-row[data-theme-id]',
    longPress: true,
    build: (el): MenuGroup[] | null => {
      const id = (el as HTMLElement).dataset.themeId;
      const entry = id ? latest?.themes.find(item => item.id === id) : undefined;
      if (!entry) return null;
      return [[
        { label: `${commonText('common.rename')}…`, icon: 'pencil-simple', run: () => { void rename(entry); } },
        ...(api.exportThemeFile ? [{
          label: t('settings.themePackage.export'),
          icon: 'export' as const,
          run: () => { void exportFile(entry.id, entry.remote ? 'host' : 'local'); },
        }] : []),
        ...(transferAvailable() ? [{
          label: transferText(entry.remote ? 'transfer.title.import' : 'transfer.menu.send'),
          icon: entry.remote ? 'download-simple' as const : 'paper-plane-tilt' as const,
          run: () => openTransferPreview({ direction: entry.remote ? 'import' : 'send', selection: { kind: 'themes', ids: [entry.id] } }),
        }] : []),
        { label: `${commonText('common.delete')}…`, icon: 'trash', danger: true, run: () => { void remove(entry); } },
      ]];
    },
    onClose: () => host.querySelectorAll('.sv-theme-more[aria-expanded="true"]').forEach(button => button.setAttribute('aria-expanded', 'false')),
  });

  const stopBroadcast = api.onChange(snapshot => { if (alive) render(snapshot); });
  // Redraw swatches using the new brightness colors.
  const stopBrightness = window.lair.theme.onChange(() => { if (alive) render(latest); });
  void readThemes().then(snapshot => { if (alive) render(snapshot); });

  const stop = (): void => {
    if (!alive) return;
    alive = false;
    window.removeEventListener('pagehide', onPageHide);
    stopConnection();
    stopBroadcast();
    stopBrightness();
    stopMenu();
    speed.onchange = null;
    videoRow?.dispose();
    iconSets?.dispose();
    closeImportCard?.();
    importButton.removeEventListener('click', onImportClick);
    fileActions.remove();
    host.removeEventListener('click', onClick);
    host.removeEventListener('keydown', onKey);
  };
  // Keep handlers on persisted pagehide into bfcache so controls still work after web back navigation.
  function onPageHide(event: PageTransitionEvent): void { if (!event.persisted) stop(); }
  window.addEventListener('pagehide', onPageHide);
  return stop;
}
