// Diagnostics below Report a problem in About settings. Show the full backend text for the selected items unchanged.
// Save and copy exactly the displayed text. The app never sends it anywhere.
import { t as shellText } from '../shared/i18n/shell.js';
import { DIAGNOSTICS_SECTIONS, type Diagnostics, type DiagnosticsSection } from '../shared/contracts.js';
import { toast } from './modals.js';
import { app, scheduleRender } from './state.js';
import { messageOf } from './util.js';
import { t as mt } from '../shared/i18n/work-misc.js';

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/**
 * From generation start scroll this section into view on each visible settings render, once more after full text appears, then stop.
 * This last settings section has no room to scroll up before the text appears. Hidden panels do not scroll.
 */
let scrollPending = false;

const state = {
  chosen: new Set<DiagnosticsSection>(DIAGNOSTICS_SECTIONS.filter(item => item.on).map(item => item.id)),
  current: null as Diagnostics | null,
  building: false,
  saving: false,
  ticket: 0,
  error: '',
  status: '',
};

/** Generate from selected items. Discard late earlier results. */
/** Restore keyboard focus to Generate after completion if disabling it during generation lost focus following keyboard activation. */
let refocusBuild = false;

async function build(): Promise<void> {
  const ticket = ++state.ticket;
  if (document.activeElement === el('diagnostics-build')) refocusBuild = true;
  scrollPending = true;
  state.building = true;
  state.error = '';
  state.status = '';
  scheduleRender();
  try {
    const value = await window.lair.buildDiagnostics([...state.chosen]);
    if (ticket === state.ticket) state.current = value;
  } catch (reason) {
    if (ticket !== state.ticket) return;
    state.current = null;
    state.error = mt('workMisc.diag.buildFailed', { reason: messageOf(reason) });
  } finally {
    if (ticket === state.ticket) { state.building = false; scheduleRender(); }
  }
}

/** The backend retrieves displayed text by ID and writes to the chosen destination. Write nothing if the save dialog is canceled. */
async function save(): Promise<void> {
  const current = state.current;
  if (!current || state.saving || state.building) return;
  state.saving = true;
  state.status = '';
  scheduleRender();
  try {
    const saved = await window.lair.saveDiagnostics(current.id);
    if (saved) {
      state.status = mt('workMisc.diag.savedAt', { path: saved.path });
      toast(mt('workMisc.diag.savedToast'));
    }
  } catch (reason) {
    state.status = mt('workMisc.diag.saveFailed', { reason: messageOf(reason) });
  } finally {
    state.saving = false;
    scheduleRender();
  }
}

async function copy(): Promise<void> {
  const current = state.current;
  if (!current || state.building) return;
  try {
    // Use the main process because renderer clipboard writes are blocked.
    await window.lair.copyText(current.text);
    toast(mt('workMisc.diag.copied'));
  } catch (reason) {
    toast(mt('workMisc.diag.copyFailed', { reason: messageOf(reason) }), 5000);
  }
}

const SECTION_KEY: Record<DiagnosticsSection, `workMisc.diag.section.${DiagnosticsSection}`> = {
  app: 'workMisc.diag.section.app', engines: 'workMisc.diag.section.engines', storage: 'workMisc.diag.section.storage', failures: 'workMisc.diag.section.failures',
  errors: 'workMisc.diag.section.errors', settings: 'workMisc.diag.section.settings', workspace: 'workMisc.diag.section.workspace', log: 'workMisc.diag.section.log',
};
const sectionLabel = (id: DiagnosticsSection): string => mt(SECTION_KEY[id]);

/**
 * Share log handling between the diagnostics card button and remote-logs screen command.
 * On the web announce download start. Connected computer windows show a save dialog.
 */
export async function openLogs(): Promise<void> {
  const remote = window.lair.remote.mode === 'remote';
  const web = window.lair.appInfo.version === 'web';
  try {
    await window.lair.openLogFolder(remote ? 'host' : undefined);
    if (remote && web) toast(mt('workMisc.diag.fetchLogStarted'), 4000);
  } catch (reason) {
    toast(mt(remote ? 'workMisc.diag.fetchLogFailed' : 'workMisc.diag.openLogFailed', { reason: messageOf(reason) }), 5000);
  }
}

/** Toggle diagnostics below Report a problem in About without generating. Generation uses the section button or app menu. */
function setDiagnosticsOpen(open: boolean): void {
  el('diagnostics-card').hidden = !open;
  el('diagnostics-open').setAttribute('aria-expanded', String(open));
}

export function wireDiagnostics(): void {
  el('diagnostics-open').addEventListener('click', () => { setDiagnosticsOpen(!!el('diagnostics-card').hidden); });
  const options = el('diagnostics-options');
  options.replaceChildren(...DIAGNOSTICS_SECTIONS.map(item => {
    const label = document.createElement('label');
    label.className = 'lair-diag-option';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = item.id;
    input.checked = state.chosen.has(item.id);
    label.append(input, document.createTextNode(sectionLabel(item.id)));
    return label;
  }));
  options.addEventListener('change', event => {
    const input = event.target as HTMLInputElement;
    if (input.type !== 'checkbox') return;
    const id = input.value as DiagnosticsSection;
    if (input.checked) state.chosen.add(id); else state.chosen.delete(id);
    // Regenerate full text when selection changes. Before initial generation wait for the Generate button.
    if ((state.current || state.building) && state.chosen.size) void build();
    else {
      if (!state.chosen.size) { state.current = null; ++state.ticket; state.building = false; }
      scheduleRender();
    }
  });
  el('diagnostics-build').addEventListener('click', () => { void build(); });
  el('diagnostics-save').addEventListener('click', () => { void save(); });
  el('diagnostics-copy').addEventListener('click', () => { void copy(); });
  // Open the log folder via the main process so it works even with a stalled backend.
  // Remote windows route directly without prompting. Host settings diagnostics download host logs,
  // while About in device settings opens this device's log folder.
  const remote = window.lair.remote.mode === 'remote';
  const logs = el<HTMLButtonElement>('diagnostics-logs');
  if (remote) logs.textContent = shellText('shell.diagnosticsLogsRemote');
  logs.addEventListener('click', () => { void openLogs(); });
  document.getElementById('device-logs')?.addEventListener('click', () => {
    void window.lair.openLogFolder('this').catch(reason => toast(mt('workMisc.diag.openLogFolderFailed', { reason: messageOf(reason) }), 5000));
  });
}

export function renderDiagnostics(): void {
  const current = state.current;
  const offline = app.backendUnavailable || app.restarting;
  const buildButton = el<HTMLButtonElement>('diagnostics-build');
  buildButton.disabled = offline || state.building || !state.chosen.size;
  buildButton.textContent = state.building ? shellText('shell.diagnosticsBuilding') : current ? shellText('shell.diagnosticsRebuild') : shellText('shell.diagnosticsBuild');
  // After unlocking restore lost focus to Generate only if nothing else has taken focus.
  if (refocusBuild && !state.building) {
    refocusBuild = false;
    const active = document.activeElement;
    if (!buildButton.disabled && (!active || active === document.body)) buildButton.focus({ preventScroll: true });
  }
  const text = el('diagnostics-text');
  text.hidden = !current;
  if (current && text.textContent !== current.text) text.textContent = current.text;
  el('diagnostics-actions').hidden = !current;
  const saveButton = el<HTMLButtonElement>('diagnostics-save');
  saveButton.disabled = !current || state.saving || state.building || offline;
  saveButton.textContent = state.saving ? shellText('shell.diagnosticsSaving') : shellText('shell.diagnosticsSave');
  el<HTMLButtonElement>('diagnostics-copy').disabled = !current || state.building;
  const counts = current?.redactions;
  el('diagnostics-note').textContent = counts
    ? mt('workMisc.diag.redactions', { secrets: counts.secrets, emails: counts.emails, paths: counts.paths })
    : '';
  const status = el('diagnostics-status');
  status.textContent = state.error || (state.chosen.size ? state.status : mt('workMisc.diag.chooseItems'));
  status.classList.toggle('is-error', Boolean(state.error));
  if (scrollPending && !el('settings-panel').classList.contains('hidden')) {
    el('diagnostics-card').scrollIntoView({ block: 'nearest' });
    if (!state.building) scrollPending = false;
  }
}

/** App menu diagnostics generation expands the section and generates immediately. The caller opens settings. */
export function showDiagnostics(): void {
  setDiagnosticsOpen(true);
  if (!state.chosen.size) state.chosen = new Set(DIAGNOSTICS_SECTIONS.filter(item => item.on).map(item => item.id));
  for (const input of Array.from(el('diagnostics-options').querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))) {
    input.checked = state.chosen.has(input.value as DiagnosticsSection);
  }
  void build();
}
