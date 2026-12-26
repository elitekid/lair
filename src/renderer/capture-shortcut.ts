// Rows for global capture shortcuts, shown in the first section of the Keyboard page.
// Only local desktop windows with window.lair.captureShortcut have them. Web and connected windows have none.
// The two row elements are created once and reused, so redrawing the Keyboard page keeps their listeners.
// Register one handler at startup and fetch state on opening settings or when the Keyboard page asks, without polling.
import type { CaptureKeyState, CaptureShortcutState } from '../shared/keybindings.js';
import { t as commandsText } from '../shared/i18n/commands.js';
import { t } from '../shared/i18n/board.js';
import { t as keyboardText } from '../shared/i18n/keyboard.js';
import { concreteKey, normalizeKey } from '../logic/keybindings.js';
import { formatAccelerator } from './accelerator.js';
import { registerContextMenu, type MenuGroup } from './context-menu.js';
import { runRowSave } from './inline-save.js';
import { CAPTURE_SAME_COMMAND, commandsOnAccelerator, onKeysChange, setRecording } from './keybindings.js';
import { MAC_KEYS } from './mac-keys.js';
import { onSettingsClose, onSettingsOpen, revealSetting, settingsOpen, settingsPageNow } from './settings-view.js';
import { node } from './util.js';

const ROW_ID = 'row-capture-shortcut';
const RECORD_ROW_ID = 'row-capture-record-shortcut';
let loading: Promise<void> | undefined;

// On first open, show capture and recording rows only after receiving state.
export async function revealCaptureShortcuts(): Promise<void> {
  revealSetting({ page: 'keyboard' });
  const pending = loading;
  await pending;
  if (pending === loading && settingsOpen() && settingsPageNow() === 'keyboard' && !document.getElementById(ROW_ID)?.hidden) {
    revealSetting({ page: 'keyboard', row: ROW_ID });
  }
}

/** What the Keyboard page needs from one capture row to filter it. */
export interface CaptureRowInfo { el: HTMLElement; search: string; concretes: ReadonlySet<string>; changed: boolean }

interface CaptureRows {
  list(): CaptureRowInfo[];
  refresh(): void;
}
let rowsApi: CaptureRows | null = null;
const stateListeners = new Set<(state: CaptureShortcutState) => void>();

/** Capture rows in display order, empty in windows without the bridge. */
export const captureRows = (): CaptureRowInfo[] => rowsApi?.list() ?? [];
/** Query the bridge again, for example to recheck which keys another program holds. */
export const refreshCaptureShortcuts = (): void => rowsApi?.refresh();
/** Run after the rows are repainted from a new state. Return an unsubscribe function. */
export function onCaptureState(run: (state: CaptureShortcutState) => void): () => void {
  stateListeners.add(run);
  return () => { stateListeners.delete(run); };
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

type KeyRow = 'photo' | 'record';

interface RowControl { el: HTMLElement; paint(): void; stop(): void; info(): CaptureRowInfo; menu(): MenuGroup[] | null }

/** Screenshot and recording rows share toggle, rebinding and error controls. Save both fields together. */
export function wireCaptureShortcut(): void {
  const api = window.lair.captureShortcut;
  if (!api) return;
  const mac = window.lair.platform === 'darwin';
  let state: CaptureShortcutState | null = null;
  let saving = false;
  const rows: RowControl[] = [];

  const keyOf = (kind: KeyRow): CaptureKeyState | null => (kind === 'photo' ? state : state?.record ?? null);

  /** Save one row alongside the other row's current value. */
  const payload = (kind: KeyRow, enabled: boolean, accelerator: string) => {
    const keep = (k: CaptureKeyState | null | undefined) => (k ? { enabled: k.enabled, accelerator: k.accelerator } : undefined);
    const photo = kind === 'photo' ? { enabled, accelerator } : keep(state) ?? { enabled, accelerator };
    const record = kind === 'record' ? { enabled, accelerator } : keep(state?.record);
    return { ...photo, ...(record ? { record } : {}) };
  };

  const paintAll = (): void => {
    for (const item of rows) item.paint();
    const current = state;
    if (current) for (const run of stateListeners) run(current);
  };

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

  const makeRow = (rowId: string, kind: KeyRow): RowControl => {
    // A page that still carries the static row hands it over to the Keyboard page.
    const row = document.getElementById(rowId) ?? node('div');
    // It stays out of the document until the Keyboard page places it.
    row.remove();
    row.id = rowId;
    row.className = 'sp-row kb-row kb-capture';
    row.dataset.captureKey = kind;
    row.hidden = true;
    const text = kind === 'photo'
      ? { label: keyboardText('keyboard.outside.name'), toggle: t('board.shortcut.toggle.aria') }
      : { label: keyboardText('keyboard.outside.record'), toggle: t('board.shortcut.record.toggle.aria') };
    let listening = false;
    let note = '';
    const label = node('div', 'sp-label');
    const name = node('span', 'cv-name', text.label);
    const problemEl = node('div', 'bd-sc-problem');
    problemEl.setAttribute('role', 'status');
    problemEl.hidden = true;
    label.append(name, problemEl);
    const side = node('div', 'cv-side kb-side');
    const chips = node('span', 'kb-keys');
    const chip = node('span', 'kb-chip');
    const keyButton = node('button', 'kb-chip-main');
    keyButton.type = 'button';
    keyButton.title = keyboardText('keyboard.menu.change');
    const keyEl = node('kbd', 'bd-sc-key');
    keyButton.append(keyEl);
    chip.append(keyButton);
    chips.append(chip);
    const defaultBtn = node('button', 'btn btn-sm btn-ghost kb-default', t('board.shortcut.default'));
    defaultBtn.type = 'button';
    const toggleLabel = node('label', 'toggle');
    const toggle = node('input');
    toggle.type = 'checkbox';
    toggle.setAttribute('aria-label', text.toggle);
    toggleLabel.append(toggle, node('span', 'toggle-slider'));
    side.append(chips, defaultBtn, toggleLabel);
    row.replaceChildren(label, side);

    const problemText = (): string => {
      if (note) return note;
      const key = keyOf(kind);
      const problem = key?.problem;
      if (problem === 'in-use') return t('board.shortcut.inUse');
      if (problem === 'unavailable') return t('board.shortcut.unavailable');
      if (problem === 'invalid') return t('board.shortcut.invalid');
      if (!key?.enabled) return '';
      const overlap = commandsOnAccelerator(key.accelerator, CAPTURE_SAME_COMMAND[kind])[0];
      if (overlap) return t('board.shortcut.overlap', { name: commandsText(`commands.${overlap}`) });
      const mine = concreteKey(key.accelerator, MAC_KEYS);
      return (state?.taken ?? []).some(other => concreteKey(other, MAC_KEYS) === mine) ? keyboardText('keyboard.row.taken') : '';
    };

    const paint = (): void => {
      const key = keyOf(kind);
      // Older runtimes have no recording shortcut field.
      row.hidden = !key;
      if (!key) return;
      const shown = formatAccelerator(key.accelerator, window.lair.platform);
      toggle.checked = key.enabled;
      toggle.disabled = saving;
      keyEl.textContent = listening ? t('board.shortcut.listening') : shown;
      keyEl.classList.toggle('is-off', !key.enabled && !listening);
      chip.classList.toggle('is-listening', listening);
      keyButton.disabled = saving;
      keyButton.setAttribute('aria-label', keyboardText('keyboard.chip.aria', { name: text.label, key: shown }));
      defaultBtn.hidden = key.accelerator === key.defaultAccelerator;
      defaultBtn.disabled = saving;
      defaultBtn.setAttribute('aria-label', keyboardText('keyboard.row.defaultAria', { name: text.label }));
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
      // Blur ends listening, so the button needs focus even when started from the context menu.
      keyButton.focus({ preventScroll: true });
    }

    const setEnabled = (enabled: boolean): void => { const key = keyOf(kind); if (key && !saving) void save(rowId, kind, enabled, key.accelerator); };
    const useDefault = (): void => { const key = keyOf(kind); if (key && !saving) void save(rowId, kind, key.enabled, key.defaultAccelerator); };

    toggle.addEventListener('change', () => setEnabled(toggle.checked));
    keyButton.addEventListener('click', () => { if (listening) stop(); else start(); });
    keyButton.addEventListener('blur', () => stop());
    defaultBtn.addEventListener('click', useDefault);

    const info = (): CaptureRowInfo => {
      const key = keyOf(kind);
      const normal = key ? normalizeKey(key.accelerator) : null;
      return {
        el: row,
        search: [keyboardText('keyboard.group.outside'), text.label, ...(key ? [formatAccelerator(key.accelerator, window.lair.platform), key.accelerator] : [])].join(' ').toLowerCase(),
        concretes: new Set(normal ? [concreteKey(normal, MAC_KEYS)] : []),
        changed: Boolean(key && key.accelerator !== key.defaultAccelerator),
      };
    };

    const menu = (): MenuGroup[] | null => {
      const key = keyOf(kind);
      if (!key) return null;
      const busy = saving ? keyboardText('keyboard.menu.saving') : undefined;
      const isDefault = key.accelerator === key.defaultAccelerator ? keyboardText('keyboard.menu.isDefault') : undefined;
      const why = (reason: string | undefined): { disabled?: string } => (reason ? { disabled: reason } : {});
      return [[
        { label: keyboardText('keyboard.menu.change'), icon: 'pencil-simple', ...why(busy), run: start },
        { label: keyboardText(key.enabled ? 'keyboard.outside.turnOff' : 'keyboard.outside.turnOn'), ...why(busy), run: () => setEnabled(!key.enabled) },
      ], [{ label: keyboardText('keyboard.menu.default'), icon: 'arrows-clockwise', ...why(busy ?? isDefault), run: useDefault }]];
    };

    return { el: row, paint, stop, info, menu };
  };

  rows.push(makeRow(ROW_ID, 'photo'), makeRow(RECORD_ROW_ID, 'record'));

  const refresh = (): void => {
    loading = api.get().then(next => {
      // A pending save renders its own result, which is newer than this read.
      if (saving) return;
      state = next;
      paintAll();
    }, () => undefined);
  };
  rowsApi = { list: () => rows.map(item => item.info()), refresh };

  const unregister = registerContextMenu({
    selector: '.sv-page[data-page="keyboard"] [data-capture-key]',
    longPress: true,
    build: element => rows.find(item => item.el === element)?.menu() ?? null,
  });

  // Refresh conflicts on app shortcut changes while settings are open. Unsubscribe on close to avoid duplicate subscriptions.
  let stopKeys: (() => void) | null = null;
  onSettingsOpen(() => {
    if (!stopKeys) stopKeys = onKeysChange(paintAll);
    refresh();
  });
  onSettingsClose(() => {
    stopKeys?.();
    stopKeys = null;
    for (const item of rows) item.stop();
  });
  window.addEventListener('pagehide', unregister, { once: true });
}
