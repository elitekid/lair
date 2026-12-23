// Output and new worktree location rows in working folder and rules settings.
// Read only outputRoot and worktreeRoot from view state. Use one set-save-locations request for selection or clearing. Defaults lie under the app working folder.
import { t as modelsText } from '../shared/i18n/models.js';
import { chooseFolder } from './host-folder.js';
import { runRowSave } from './inline-save.js';
import { toast } from './modals.js';
import { app, refreshAllAndWait, scheduleRender } from './state.js';
import { inputBlockReason, inputOpen } from './view-only.js';
import { escapeHtml, messageOf } from './util.js';

type Which = 'outputRoot' | 'worktreeRoot';
const LINES: readonly { which: Which; row: string; host: string }[] = [
  { which: 'outputRoot', row: 'row-output-root', host: 'output-root' },
  { which: 'worktreeRoot', row: 'row-worktree-root', host: 'worktree-root' },
];
const saving = new Set<Which>();

export function renderSaveLocations(): void {
  for (const { which, host } of LINES) {
    const node = document.getElementById(host);
    if (!node) continue;
    const snapshot = app.snapshot;
    if (!snapshot) { node.replaceChildren(); delete node.dataset.key; continue; }
    const value = snapshot[which];
    const disabled = saving.has(which) || app.backendUnavailable || !inputOpen();
    const key = JSON.stringify([value ?? null, disabled, inputBlockReason()]);
    if (node.dataset.key === key) continue;
    node.dataset.key = key;
    const why = !inputOpen() ? ` title="${escapeHtml(inputBlockReason())}"` : '';
    const shown = value ? `<span class="lair-folder-path" title="${escapeHtml(value)}">${escapeHtml(value)}</span>` : `<span class="lair-folder-path">${escapeHtml(modelsText('models.saveLocations.default'))}</span>`;
    const clear = value ? `<button type="button" class="btn btn-ghost" data-save-clear="${which}"${disabled ? ' disabled' : ''}${why}>${escapeHtml(modelsText('models.saveLocations.clear'))}</button>` : '';
    node.innerHTML = `<div class="lair-folder-row">${shown}<button type="button" class="btn btn-ghost" data-save-pick="${which}"${disabled ? ' disabled' : ''}${why}>${escapeHtml(modelsText('models.folderRoot.change'))}</button>${clear}</div>`;
  }
}

async function send(which: Which, value: string | null): Promise<boolean> {
  const row = LINES.find(line => line.which === which)!.row;
  return runRowSave(row, () => window.lair.request({ kind: 'set-save-locations', [which]: value }), async () => {
    saving.delete(which); renderSaveLocations();
    try { await refreshAllAndWait(); } finally { scheduleRender(); }
  }, () => send(which, value));
}

async function pick(which: Which): Promise<void> {
  if (saving.has(which) || app.backendUnavailable || !inputOpen()) return;
  saving.add(which); renderSaveLocations();
  let path: string | null | undefined;
  try { path = await chooseFolder('folder-root', modelsText(`models.saveLocations.${which}.pickTitle`), modelsText(`models.saveLocations.${which}.pickHint`)); }
  catch (reason) { toast(modelsText('models.error.saveLocations', { reason: messageOf(reason) }), 5000); }
  if (!path) { saving.delete(which); renderSaveLocations(); return; }
  await send(which, path);
}

async function clear(which: Which): Promise<void> {
  if (saving.has(which) || app.backendUnavailable || !inputOpen()) return;
  saving.add(which); renderSaveLocations();
  await send(which, null);
}

export function wireSaveLocations(): void {
  // Remove click listeners on close except for persisted pages that may return from the back-forward cache.
  const life = new AbortController();
  window.addEventListener('pagehide', event => { if (!event.persisted) life.abort(); });
  for (const { host } of LINES) {
    document.getElementById(host)?.addEventListener('click', event => {
      const target = event.target as HTMLElement;
      const choose = target.closest<HTMLButtonElement>('[data-save-pick]');
      if (choose && !choose.disabled) { void pick(choose.dataset.savePick as Which); return; }
      const erase = target.closest<HTMLButtonElement>('[data-save-clear]');
      if (erase && !erase.disabled) void clear(erase.dataset.saveClear as Which);
    }, { signal: life.signal });
  }
}
