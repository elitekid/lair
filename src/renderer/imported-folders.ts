// Map project paths by sidebar folder for conversations imported from an earlier version of Lair.
// Choosing an actual repository folder updates imported conversations' project folders and links the sidebar folder to that directory.
// There is no option to create an empty folder and move into it. Leave blank rows unchanged.
import type { ImportedFolderOutcome, ImportedFolderRow } from '../shared/contracts.js';
import { PATH_MAX } from '../shared/input-limits.js';
import { t } from '../shared/i18n/settings.js';
import { t as commonText } from '../shared/i18n/common.js';
import { chooseFolder } from './host-folder.js';
import { dismissModal, isTopModal, onModalDismiss, openModal, toast } from './modals.js';
import { insideFolder } from './project-paths.js';
import { app, refreshAllAndWait } from './state.js';
import { messageOf, node } from './util.js';
import { inputBlockReason, inputOpen } from './view-only.js';

const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/;

export async function openImportedFolders(): Promise<void> {
  if (!inputOpen()) { toast(inputBlockReason(), 4000); return; }
  if (app.backendUnavailable || app.restarting) { toast(t('settings.imported.noBackend'), 4000); return; }
  let rows: ImportedFolderRow[];
  try { rows = (await window.lair.request({ kind: 'inspect-imported-folders' })).folders; }
  catch (reason) { toast(t('settings.imported.loadFailed', { reason: messageOf(reason) }), 6000); return; }
  if (!rows.length) { toast(t('settings.imported.none'), 4000); return; }
  showWindow(rows);
}

function showWindow(rows: ImportedFolderRow[]): void {
  dismissModal('.modal-overlay[data-imported-folders]');
  const overlay = node('div', 'modal-overlay');
  overlay.dataset.importedFolders = '';
  const modal = node('div', 'modal lair-imported-folders');
  modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); modal.setAttribute('aria-label', t('settings.imported.title'));
  const title = node('div', 'modal-title', t('settings.imported.title'));
  const intro = node('div', 'modal-body', t('settings.imported.intro'));
  const list = node('div', 'lair-imported-folders-list');
  const inputs = new Map<string, HTMLInputElement>();
  for (const row of rows) {
    const line = node('div', 'lair-imported-folders-row');
    const label = node('div', 'lair-imported-folders-name', row.name);
    const count = node('div', 'sp-desc', t('settings.imported.count', { conversations: row.conversations, atRoot: row.atRoot }));
    const field = node('div', 'lair-imported-folders-field');
    const input = node('input', 'rename-modal-input'); input.type = 'text'; input.autocomplete = 'off'; input.spellcheck = false;
    // Populate paths only via the picker, using the host picker remotely. Request validation accepts only selected folders.
    input.readOnly = true;
    input.placeholder = t('settings.imported.placeholder'); input.value = row.path ?? ''; input.maxLength = PATH_MAX;
    input.setAttribute('aria-label', t('settings.imported.inputAria', { name: row.name }));
    field.append(input);
    {
      const pick = node('button', 'btn btn-ghost', t('settings.imported.pick')); pick.type = 'button';
      pick.addEventListener('click', () => {
        void chooseFolder('project', t('settings.imported.pickTitle', { name: row.name })).then(
          path => { if (path) { input.value = path; refresh(); } },
          reason => toast(t('settings.imported.pickFailed', { reason: messageOf(reason) }), 5000));
      });
      field.append(pick);
    }
    line.append(label, count, field);
    inputs.set(row.folderId, input);
    list.append(line);
  }
  const trustLabel = node('label', 'lair-imported-folders-trust');
  const trust = node('input'); trust.type = 'checkbox';
  trustLabel.append(trust, node('span', '', t('settings.imported.trust')));
  const note = node('div', 'sp-desc'); note.setAttribute('role', 'alert');
  const buttons = node('div', 'modal-buttons');
  const cancel = node('button', 'btn btn-ghost modal-cancel', commonText('common.close')); cancel.type = 'button';
  const apply = node('button', 'btn btn-primary modal-confirm', commonText('common.apply')); apply.type = 'button';
  buttons.append(cancel, apply);
  modal.append(title, intro, list, trustLabel, note, buttons);
  overlay.append(modal);
  document.body.append(overlay);
  const release = openModal(overlay, modal, [...inputs.values()][0] ?? cancel);
  let finished = false;
  let busy = false;
  const close = () => {
    if (finished) return;
    finished = true;
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
    release();
  };
  const onKey = (event: KeyboardEvent) => { if (event.isComposing || event.keyCode === 229) return; if (isTopModal(overlay) && event.key === 'Escape' && !busy) { event.preventDefault(); event.stopPropagation(); close(); } };
  document.addEventListener('keydown', onKey, true);

  type Item = { folderId: string; path: string };
  const filled = (): Item[] => rows.flatMap((row): Item[] => {
    const path = inputs.get(row.folderId)!.value.trim();
    return path ? [{ folderId: row.folderId, path }] : [];
  });
  const pathOf = (item: Item) => item.path;
  const outside = (path: string) => { if (!path) return false; const root = app.snapshot?.workspace.path; return Boolean(root) && !insideFolder(path, root!); };
  const refresh = () => {
    const items = filled();
    const needsTrust = items.some(item => outside(pathOf(item)));
    trustLabel.hidden = !needsTrust;
    const bad = items.find(item => !ABSOLUTE.test(item.path));
    note.textContent = bad ? t('settings.imported.needAbsolute', { path: pathOf(bad) }) : needsTrust && !trust.checked ? t('settings.imported.needTrust') : '';
    apply.disabled = busy || !items.length || Boolean(bad) || (needsTrust && !trust.checked);
  };
  for (const input of inputs.values()) input.addEventListener('input', refresh);
  trust.addEventListener('change', refresh);
  refresh();

  cancel.addEventListener('click', () => { if (!busy) close(); });
  overlay.addEventListener('click', event => { if (event.target === overlay && !busy) close(); });
  onModalDismiss(overlay, close);
  apply.addEventListener('click', () => {
    const items = filled();
    if (!items.length || busy) return;
    if (!inputOpen()) { toast(inputBlockReason(), 4000); return; }
    busy = true; apply.disabled = true; apply.textContent = t('settings.imported.applying');
    void window.lair.request({ kind: 'map-imported-folders', items, trust: items.some(item => outside(pathOf(item))) && trust.checked }).then(
      async ({ results }) => {
        await refreshAllAndWait();
        busy = false;
        showResults(results);
      },
      reason => { busy = false; apply.textContent = commonText('common.apply'); refresh(); note.textContent = t('settings.imported.applyFailed', { reason: messageOf(reason) }); });
  });

  const showResults = (results: ImportedFolderOutcome[]) => {
    const lines = node('div', 'lair-imported-folders-list');
    for (const result of results) {
      const parts = result.failed ? [t('settings.imported.failed', { reason: result.failed })]
        : [result.linked ? t('settings.imported.linked') : t('settings.imported.notLinked'),
          t('settings.imported.changed', { n: result.changed }), ...result.skipped.map(item => t('settings.imported.skipped', { reason: item.reason, n: item.count }))];
      lines.append(node('div', 'lair-imported-folders-name', result.name || t('settings.imported.unknownFolder')), node('div', 'sp-desc', parts.join(' ')));
    }
    title.textContent = t('settings.imported.resultTitle');
    modal.replaceChildren(title, lines, buttons);
    buttons.replaceChildren(cancel);
    cancel.textContent = commonText('common.confirm');
    cancel.focus();
  };
}
