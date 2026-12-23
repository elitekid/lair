// Render and wire the enable, microphone button and shortcut rows atop voice settings.
// anywhereSettings/setAnywhereSettings in dictation-anywhere.ts own values. Keep these rows free of Node and Electron for web reuse.
import { anywhereSettings, onAnywhereSettingsChange, setAnywhereSettings } from './dictation-anywhere.js';
import { keyLabel, onKeysChange } from './keybindings.js';
import { t as shellText } from '../shared/i18n/shell.js';

const KEY_ROOT = 'row-keyboard';
const KEY_COMMAND = 'dictation';

const field = <T extends HTMLElement>(id: string): T | null => document.getElementById(id) as T | null;

/** Render current settings and primary dictation binding (Cmd+Shift+Space or Ctrl+Shift+Space). */
export function renderAnywhereSettings(): void {
  const settings = anywhereSettings();
  const enabled = field<HTMLInputElement>('speech-anywhere-enabled');
  const button = field<HTMLInputElement>('speech-anywhere-button');
  if (enabled && enabled.checked !== settings.enabled) enabled.checked = settings.enabled;
  if (button) {
    if (button.checked !== settings.button) button.checked = settings.button;
    // Dim and disable the button row when off.
    button.disabled = !settings.enabled;
    field('speech-anywhere-button-row')?.classList.toggle('is-dim', !settings.enabled);
  }
  const key = field('speech-anywhere-key');
  if (key) {
    const label = keyLabel(KEY_COMMAND);
    const text = label || shellText('shell.dictationAnywhere.noKey');
    if (key.textContent !== text) key.textContent = text;
    key.classList.toggle('is-off', !label);
  }
}

/** dictation.ts supplies navigation to #row-keyboard to avoid circular settings-view imports. */
let reveal: (() => void) | null = null;

/** Highlight dictation in shortcuts via data-kb-cmd because the row lacks an ID. */
function openShortcut(): void {
  if (!reveal) return;
  reveal();
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const row = document.getElementById(KEY_ROOT)?.querySelector<HTMLElement>(`[data-kb-cmd="${KEY_COMMAND}"]`);
    if (!row) return;
    row.scrollIntoView({ block: 'center' });
    row.classList.remove('sv-flash');
    void row.offsetWidth;
    row.classList.add('sv-flash');
  }));
}

/** Call once at startup and run returned cleanup on pagehide. */
export function wireAnywhereSettings(openKeyboardSettings: () => void): () => void {
  reveal = openKeyboardSettings;
  const enabled = field<HTMLInputElement>('speech-anywhere-enabled');
  const button = field<HTMLInputElement>('speech-anywhere-button');
  const change = field<HTMLButtonElement>('speech-anywhere-change');
  const onEnabled = (): void => { if (enabled) setAnywhereSettings({ enabled: enabled.checked }); renderAnywhereSettings(); };
  const onButton = (): void => { if (button) setAnywhereSettings({ button: button.checked }); renderAnywhereSettings(); };
  enabled?.addEventListener('change', onEnabled);
  button?.addEventListener('change', onButton);
  change?.addEventListener('click', openShortcut);
  const offKeys = onKeysChange(renderAnywhereSettings);
  // Refresh for changes from these rows, AI screen commands or storage events from other windows.
  const offSettings = onAnywhereSettingsChange(renderAnywhereSettings);
  renderAnywhereSettings();
  return () => {
    enabled?.removeEventListener('change', onEnabled);
    button?.removeEventListener('change', onButton);
    change?.removeEventListener('click', openShortcut);
    offKeys();
    offSettings();
    reveal = null;
  };
}
