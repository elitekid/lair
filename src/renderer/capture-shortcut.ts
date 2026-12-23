// Settings row for global capture shortcuts.
// Only local desktop windows with window.lair.captureShortcut show it. Web and connected windows stay hidden.
// Register one handler at startup and fetch state once on opening settings without polling.
import type { CaptureKeyState, CaptureShortcutState } from '../shared/keybindings.js';
import { t as commandsText } from '../shared/i18n/commands.js';
import { t } from '../shared/i18n/board.js';
import { formatAccelerator } from './accelerator.js';
import { runRowSave } from './inline-save.js';
import { CAPTURE_SAME_COMMAND, commandsOnAccelerator, onKeysChange, setRecording } from './keybindings.js';
import { onSettingsClose, onSettingsOpen, revealSetting, settingsOpen, settingsPageNow } from './settings-view.js';
import { node } from './util.js';

const ROW_ID = 'row-capture-shortcut';
let loading: Promise<void> | undefined;

// On first open, show capture and recording rows only after receiving state.
export async function revealCaptureShortcuts(): Promise<void> {
  revealSetting({ page: 'general' });
  const pending = loading;
  await pending;
  if (pending === loading && settingsOpen() && settingsPageNow() === 'general' && !document.getElementById(ROW_ID)?.hidden) {
    revealSetting({ page: 'general', row: ROW_ID });
  }
}

const KEY_BY_CODE: Record<string, string> = {
  Space: 'Space', Enter: 'Return', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  Minus: '-', Equal: '=', Comma: ',', Period: '.', Slash: '/', Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']', Backslash: '\\', Backquote: '`',
};

// Re-export the formatter moved to accelerator.ts for board-panel.ts.
export { formatAccelerator };

/** Convert keydown to an accelerator string. Return null for modifiers alone and keep listening. */
function acceleratorOf(event: KeyboardEvent, mac: boolean): { accelerator: string } | { error: 'needModifier' | 'invalid' } | null {
  if (['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'OS'].includes(event.key)) return null;
  const mods: string[] = [];
  if (mac) {
    if (event.metaKey) mods.push('Command');
    if (event.ctrlKey) mods.push('Control');
  } else {
    if (event.ctrlKey) mods.push('Control');
    if (event.metaKey) mods.push('Super');
  }
  if (event.altKey) mods.push('Alt');
  if (event.shiftKey) mods.push('Shift');
  const code = event.code;
  let key = KEY_BY_CODE[code] ?? '';
  if (!key) {
    const letter = /^Key([A-Z])$/.exec(code);
    const digit = /^Digit([0-9])$/.exec(code);
    const fn = /^F([1-9]|1[0-9]|2[0-4])$/.exec(code);
    const pad = /^Numpad([0-9])$/.exec(code);
    key = letter ? letter[1] : digit ? digit[1] : fn ? code : pad ? `num${pad[1]}` : '';
  }
  if (!key) return { error: 'invalid' };
  if (!mods.length) return { error: 'needModifier' };
  return { accelerator: [...mods, key].join('+') };
}

const RECORD_ROW_ID = 'row-capture-record-shortcut';

type KeyRow = 'photo' | 'record';

/** Screenshot and recording rows share toggle, rebinding and error controls. Save both fields together. */
export function wireCaptureShortcut(): void {
  const api = window.lair.captureShortcut;
  const photoRow = document.getElementById(ROW_ID);
  if (!api || !photoRow) return;
  const mac = window.lair.platform === 'darwin';
  let state: CaptureShortcutState | null = null;
  let saving = false;
  const rows: { paint(): void; stop(): void }[] = [];

  const keyOf = (kind: KeyRow): CaptureKeyState | null => (kind === 'photo' ? state : state?.record ?? null);

  /** Save one row alongside the other row's current value. */
  const payload = (kind: KeyRow, enabled: boolean, accelerator: string) => {
    const keep = (k: CaptureKeyState | null | undefined) => (k ? { enabled: k.enabled, accelerator: k.accelerator } : undefined);
    const photo = kind === 'photo' ? { enabled, accelerator } : keep(state) ?? { enabled, accelerator };
    const record = kind === 'record' ? { enabled, accelerator } : keep(state?.record);
    return { ...photo, ...(record ? { record } : {}) };
  };

  const paintAll = (): void => { for (const item of rows) item.paint(); };

  const save = (rowId: string, kind: KeyRow, enabled: boolean, accelerator: string): Promise<boolean> => {
    let saved: CaptureShortcutState | null = null;
    saving = true;
    paintAll();
    return runRowSave(rowId, async () => {
      saved = await api.set(payload(kind, enabled, accelerator));
    }, async () => {
      // On failure, render the saved value again.
      state = saved ?? await api.get().catch(() => null) ?? state;
      saving = false;
      paintAll();
    }, () => save(rowId, kind, enabled, accelerator));
  };

  const makeRow = (row: HTMLElement, kind: KeyRow): { paint(): void; stop(): void } => {
    const rowId = row.id;
    const text = kind === 'photo'
      ? { label: t('board.shortcut.label'), desc: t('board.shortcut.desc'), toggle: t('board.shortcut.toggle.aria'), key: t('board.shortcut.key.aria') }
      : { label: t('board.shortcut.record.label'), desc: t('board.shortcut.record.desc'), toggle: t('board.shortcut.record.toggle.aria'), key: t('board.shortcut.record.key.aria') };
    let listening = false;
    let note = '';
    const label = node('div', 'sp-label');
    const name = node('span', 'cv-name');
    name.append(node('span', '', text.label));
    const problemEl = node('div', 'bd-sc-problem');
    problemEl.setAttribute('role', 'status');
    problemEl.hidden = true;
    label.append(name, node('span', 'cv-desc', text.desc), problemEl);
    const ctl = node('div', 'bd-sc-ctl');
    const keyEl = node('kbd', 'bd-sc-key');
    keyEl.setAttribute('aria-label', text.key);
    const changeBtn = node('button', 'btn btn-sm btn-ghost', t('board.shortcut.change'));
    changeBtn.type = 'button';
    const defaultBtn = node('button', 'btn btn-sm btn-ghost', t('board.shortcut.default'));
    defaultBtn.type = 'button';
    const toggleLabel = node('label', 'toggle');
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.setAttribute('aria-label', text.toggle);
    toggleLabel.append(toggle, node('span', 'toggle-slider'));
    ctl.append(keyEl, changeBtn, defaultBtn, toggleLabel);
    row.replaceChildren(label, ctl);

    const problemText = (): string => {
      if (note) return note;
      const problem = keyOf(kind)?.problem;
      if (problem === 'in-use') return t('board.shortcut.inUse');
      if (problem === 'unavailable') return t('board.shortcut.unavailable');
      if (problem === 'invalid') return t('board.shortcut.invalid');
      const key = keyOf(kind);
      const overlap = key?.enabled ? commandsOnAccelerator(key.accelerator, CAPTURE_SAME_COMMAND[kind])[0] : undefined;
      if (overlap) return t('board.shortcut.overlap', { name: commandsText(`commands.${overlap}`) });
      return '';
    };

    const paint = (): void => {
      const key = keyOf(kind);
      if (!key) return;
      toggle.checked = key.enabled;
      toggle.disabled = saving;
      keyEl.textContent = formatAccelerator(key.accelerator, window.lair.platform);
      keyEl.classList.toggle('is-off', !key.enabled);
      changeBtn.textContent = listening ? t('board.shortcut.listening') : t('board.shortcut.change');
      changeBtn.disabled = saving;
      defaultBtn.disabled = saving || key.accelerator === key.defaultAccelerator;
      const problem = problemText();
      problemEl.textContent = problem;
      problemEl.hidden = !problem;
    };

    const onKey = (event: KeyboardEvent): void => {
      if (event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') { stop(); return; }
      const result = acceleratorOf(event, mac);
      if (!result) return;
      if ('error' in result) { note = t(result.error === 'needModifier' ? 'board.shortcut.needModifier' : 'board.shortcut.invalid'); paint(); return; }
      const enabled = keyOf(kind)?.enabled ?? true;
      stop();
      void save(rowId, kind, enabled, result.accelerator);
    };

    function stop(): void {
      if (!listening) return;
      listening = false;
      note = '';
      document.removeEventListener('keydown', onKey, true);
      setRecording(false);
      paint();
    }

    function start(): void {
      if (listening || saving) return;
      listening = true;
      note = '';
      setRecording(true);
      document.addEventListener('keydown', onKey, true);
      paint();
    }

    toggle.addEventListener('change', () => { const key = keyOf(kind); if (key && !saving) void save(rowId, kind, toggle.checked, key.accelerator); });
    changeBtn.addEventListener('click', () => { if (listening) stop(); else start(); });
    changeBtn.addEventListener('blur', () => stop());
    defaultBtn.addEventListener('click', () => { const key = keyOf(kind); if (key && !saving) void save(rowId, kind, key.enabled, key.defaultAccelerator); });
    return { paint, stop };
  };

  let built = false;
  let recordRow: HTMLElement | null = null;
  const build = (): void => {
    if (built) return;
    built = true;
    rows.push(makeRow(photoRow, 'photo'));
    // Add a matching recording shortcut row immediately below the screenshot row.
    recordRow = document.createElement('div');
    recordRow.id = RECORD_ROW_ID;
    recordRow.className = photoRow.className;
    recordRow.hidden = true;
    photoRow.after(recordRow);
    rows.push(makeRow(recordRow, 'record'));
  };

  // Refresh conflicts on app shortcut changes while settings are open. Unsubscribe on close to avoid duplicate subscriptions.
  let stopKeys: (() => void) | null = null;
  onSettingsOpen(() => {
    if (!stopKeys) stopKeys = onKeysChange(paintAll);
    loading = api.get().then(next => {
      build();
      state = next;
      photoRow.hidden = false;
      // Hide recording on older runtimes without its shortcut field.
      if (recordRow) recordRow.hidden = !next.record;
      paintAll();
    }, () => undefined);
  });
  onSettingsClose(() => {
    stopKeys?.();
    stopKeys = null;
    for (const item of rows) item.stop();
  });
}
