import { hasInstalledFont, localFontFamilies } from '../logic/local-fonts.js';
import { cleanThemeName } from '../logic/theme-values.js';
import { t as commonText } from '../shared/i18n/common.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t } from '../shared/i18n/settings.js';
import type { ThemeExportError, ThemeImportPreview } from '../shared/requests/transfer.js';
import { THEME_BG_AREAS, THEME_LIMITS, type ThemePackageError, type ThemePackageImportResult } from '../shared/theme-catalog.js';
import { isTopModal, openModal } from './modals.js';
import { checkPatchContrast, readVariables } from './theme-contrast.js';
import { node } from './util.js';

export function themePackageError(code: ThemeExportError): string {
  return code === 'bad-name' ? t('settings.themeList.err.badName') : t(`settings.themePackage.err.${code}`);
}

export function createThemeImportCard(preview: ThemeImportPreview, suggestedName = preview.name, editable = true, checkLocalFonts = true): {
  card: HTMLElement;
  name: HTMLInputElement;
} {
  const card = node('section', 'theme-import-card');
  const header = node('div', 'theme-import-header');
  const thumbnail = node('div', 'theme-import-thumbnail');
  thumbnail.setAttribute('aria-hidden', 'true');
  const swatches = node('div', 'theme-import-swatches');
  swatches.setAttribute('aria-hidden', 'true');
  const scheme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  const colors = preview.colors[scheme];
  for (const [key, fallback] of [
    ['surface.frame', '--ui-frame'],
    ['surface.paper', '--ui-paper'],
    ['surface.pop', '--ui-pop'],
    ['text.primary', '--text-primary'],
    ['accent.action', '--action'],
  ]) {
    const swatch = node('span');
    const color = colors[key];
    swatch.style.backgroundColor = typeof color === 'string' ? color : `var(${fallback})`;
    swatches.append(swatch);
  }
  if (preview.thumbnail?.startsWith('data:image/')) {
    const image = node('img');
    image.decoding = 'async';
    image.src = preview.thumbnail;
    image.alt = '';
    thumbnail.append(image);
  } else {
    thumbnail.append(swatches.cloneNode(true));
  }

  const fields = node('div', 'theme-import-fields');
  const label = node('label', 'theme-import-name', t('settings.themePackage.name'));
  const name = node('input', 'rename-modal-input');
  name.type = 'text';
  name.maxLength = THEME_LIMITS.nameMax;
  name.value = suggestedName;
  label.append(name);
  fields.append(editable ? label : node('div', 'tp-title', preview.name));
  if (suggestedName !== preview.name) fields.append(node('p', 'theme-import-note', t('settings.themePackage.renamed')));
  const size = new Intl.NumberFormat(uiLocale(), { style: 'unit', unit: 'byte', unitDisplay: 'short' }).format(preview.assets.bytes);
  fields.append(swatches, node('p', 'theme-import-note', t('settings.themePackage.assets', { ...preview.assets, size })));
  header.append(thumbnail, fields);
  card.append(header);
  const colorPatch = Object.fromEntries(
    Object.entries(colors).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
  const images = THEME_BG_AREAS.flatMap(scope => {
    const bg = preview.backgrounds?.[scope];
    if (!bg?.image) return [];
    return [{
      scope, opacity: bg.opacity, range: bg.range,
      partial: bg.fit === 'contain' || bg.fit === 'center' || bg.blur > 0,
    }];
  });
  const base = { vars: {} };
  if (images.length && !colorPatch['text.primary']) {
    const primary = readVariables(['--text-primary'], base).get('--text-primary');
    if (primary) colorPatch['text.primary'] = primary;
  }
  const contrast = checkPatchContrast(colorPatch, images, [], base);
  if (contrast.rejected.length || contrast.weak !== null) {
    card.append(node('p', 'theme-import-note theme-import-warning', t('settings.themePackage.contrastWarning')));
  }
  card.append(licenseTable(preview, checkLocalFonts));

  if (preview.dropped > 0) card.append(node('p', 'theme-import-note', t('settings.themePackage.dropped', { count: preview.dropped })));
  if (preview.missingAssets.length) {
    const details = node('details', 'theme-import-note theme-import-missing');
    const list = node('ul');
    for (const { path, reason } of preview.missingAssets) {
      const item = node('li');
      item.append(node('code', '', path), ' ', node('span', 'theme-import-warning', t(`settings.themePackage.assetIssue.${reason}`)));
      list.append(item);
    }
    details.append(node('summary', '', t('settings.themePackage.missing', { count: preview.missingAssets.length })), list);
    card.append(details);
  }
  return { card, name };
}

function licenseTable(preview: ThemeImportPreview, checkLocalFonts: boolean): HTMLElement {
  const section = node('section', 'theme-import-licenses');
  section.append(node('h3', '', t('settings.themePackage.licenses')));
  if (!preview.licenses.length && !preview.systemFontNames.length) {
    section.append(node('p', 'theme-import-note', t('settings.themePackage.noLicenses')));
    return section;
  }
  const table = node('table');
  const headings = table.createTHead().insertRow();
  for (const label of [t('settings.themePackage.kind'), t('settings.themePackage.assetName'),
    t('settings.themePackage.license'), t('settings.themePackage.source')]) {
    const heading = node('th', '', label);
    heading.scope = 'col';
    headings.append(heading);
  }
  const body = table.createTBody();
  for (const item of preview.licenses) {
    const row = body.insertRow();
    row.insertCell().textContent = item.kind === 'font' ? t('settings.themePackage.font') : t('settings.themePackage.icons');
    row.insertCell().textContent = item.name;
    const license = row.insertCell();
    license.textContent = item.license === 'user' ? t('settings.themePackage.user')
      : item.license === 'own' ? t('settings.themePackage.own') : item.license;
    if (item.noticeText !== undefined) {
      const details = node('details');
      details.append(node('summary', '', t('settings.themePackage.notice')), node('pre', '', item.noticeText));
      license.append(details);
    } else if (!item.notice) {
      license.append(node('div', 'theme-import-note', t('settings.themePackage.noNotice')));
    }
    row.insertCell().textContent = item.source || t('settings.themePackage.noSource');
  }
  const fontStatuses = new Map<string, HTMLTableCellElement>();
  for (const font of preview.systemFontNames) {
    const row = body.insertRow();
    row.insertCell().textContent = t('settings.themePackage.system');
    row.insertCell().textContent = font;
    const note = row.insertCell();
    note.colSpan = 2;
    note.className = 'theme-import-note';
    note.textContent = t(checkLocalFonts ? 'settings.themePackage.fontChecking' : 'settings.themePackage.fontUnchecked');
    fontStatuses.set(font, note);
  }
  if (checkLocalFonts && fontStatuses.size) {
    const showFontStatuses = (installed: string[] | null): void => {
      for (const [font, note] of fontStatuses) {
        if (installed === null) {
          note.textContent = t('settings.themePackage.fontUnchecked');
        } else if (hasInstalledFont(installed, font)) {
          note.classList.add('theme-import-installed');
          note.textContent = t('settings.themePackage.fontInstalled');
        } else {
          note.classList.add('theme-import-warning');
          note.textContent = t('settings.themePackage.fontMissing');
        }
      }
    };
    void localFontFamilies().then(
      result => showFontStatuses(Array.isArray(result) ? result : null),
      () => showFontStatuses(null),
    );
  }
  section.append(table);
  return section;
}

export function showThemeImportModal(options: {
  preview: ThemeImportPreview;
  suggestedName: string;
  commit: (name: string) => Promise<ThemePackageImportResult>;
  discard: () => void;
  onClose: () => void;
}): () => void {
  const { card, name } = createThemeImportCard(options.preview, options.suggestedName);
  const overlay = node('div', 'modal-overlay');
  const modal = node('form', 'modal theme-import-modal');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  const title = node('div', 'modal-title', t('settings.themePackage.title'));
  const note = node('p', 'theme-import-note', t('settings.themePackage.inactive'));
  const error = node('p', 'rename-modal-note');
  error.hidden = true;
  error.setAttribute('role', 'alert');
  error.tabIndex = -1;
  const buttons = node('div', 'modal-buttons');
  const cancel = node('button', 'btn btn-ghost modal-cancel', commonText('common.cancel'));
  cancel.type = 'button';
  const submit = node('button', 'btn btn-primary modal-confirm', t('settings.themePackage.import'));
  submit.type = 'submit';
  buttons.append(cancel, submit);
  modal.append(title, card, note, error, buttons);
  overlay.append(modal);
  document.body.append(overlay);
  const release = openModal(overlay, modal, name);
  const listeners = new AbortController();
  const { signal } = listeners;
  let closed = false;
  let pending = false;
  let downOnBackdrop = false;

  const close = (discard: boolean): void => {
    if (closed) return;
    closed = true;
    listeners.abort();
    overlay.remove();
    release();
    if (discard) options.discard();
    options.onClose();
  };
  const cancelImport = (): void => {
    if (!pending) close(true);
  };
  const showError = (code: ThemePackageError): void => {
    error.textContent = themePackageError(code);
    error.hidden = false;
    error.focus();
  };
  const commit = async (): Promise<void> => {
    if (pending || submit.disabled) return;
    const cleaned = cleanThemeName(name.value);
    if (cleaned === null) {
      showError('bad-name');
      name.focus();
      return;
    }
    pending = true;
    name.readOnly = true;
    submit.disabled = true;
    cancel.disabled = true;
    error.hidden = true;
    const result = await options.commit(cleaned).catch(() => ({ ok: false as const, code: 'internal' as const }));
    if (closed) return;
    pending = false;
    if (result.ok) {
      close(false);
      return;
    }
    // Bind the confirmed result to this check ID so users can read and dismiss errors.
    cancel.disabled = false;
    showError(result.code);
  };
  cancel.addEventListener('click', cancelImport, { signal });
  modal.addEventListener('submit', event => {
    event.preventDefault();
    void commit();
  }, { signal });
  overlay.addEventListener('pointerdown', event => {
    downOnBackdrop = event.target === overlay;
  }, { signal });
  overlay.addEventListener('click', event => {
    if (downOnBackdrop && event.target === overlay) cancelImport();
    downOnBackdrop = false;
  }, { signal });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || !isTopModal(overlay)) return;
    event.preventDefault();
    event.stopPropagation();
    cancelImport();
  }, { capture: true, signal });
  return () => close(true);
}
