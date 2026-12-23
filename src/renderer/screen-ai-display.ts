// AI display settings handlers for suggestions-setting, external-editor-default and terminal-composer. See src/shared/screen-ai-commands.ts.
// Reuse settings save functions and keys. Verify by rereading because saves swallow failures. Never launch the editor.
import { t } from '../shared/i18n/app-actions.js';
import { preferSetOnClick, savePreferSet } from './experiments.js';
import { EDITOR_KEY } from './external-editor.js';
import { setSuggestionsEnabled, suggestionsEnabled } from './result-card.js';
import { done, fail, invalid, shown, str, type Handler, st } from './screen-ai-result.js';
import { syncEditorSelect } from './settings-browser.js';
import { scheduleRender } from './state.js';
import { saveTerminalSettings, terminalSettings } from './terminal.js';

export const setPeekSetting: Handler = async args => {
  const preferSet = args.preferSet;
  if (typeof preferSet !== 'boolean') return invalid('preferSet');
  savePreferSet(preferSet);
  if ((preferSetOnClick() !== preferSet)) return fail('failed', st('appActions.screen.notSaved'));
  scheduleRender();
  return done({ preferSet: preferSetOnClick() });
};

export const suggestionsSetting: Handler = async args => {
  const enabled = args.enabled;
  if (typeof enabled !== 'boolean') return invalid('enabled');
  setSuggestionsEnabled(enabled);
  if (suggestionsEnabled() !== enabled) return fail('failed', st('appActions.screen.notSaved'));
  return done({ enabled });
};

/** Saved default external editor ID, empty string when unset or null on read failure. */
export function savedEditorId(): string | null {
  try { return localStorage.getItem(EDITOR_KEY) ?? ''; } catch { return null; }
}

export const externalEditorDefault: Handler = async args => {
  const editorId = str(args, 'editorId');
  if (editorId === undefined) return invalid('editorId');
  if (typeof window.lair.editors !== 'function') return fail('closed', st('appActions.screen.unavailableHere'));
  let ids: string[];
  try { ids = (await window.lair.editors()).filter(editor => editor.id !== 'reveal').map(editor => editor.id); }
  catch { return fail('failed', st('appActions.screen.readFailed')); }
  // '' clears the key and need not appear in the list.
  if (editorId !== '' && !ids.includes(editorId)) return fail('failed', st('appActions.screen.editorUnknown', { ids: shown(ids.join(', '), 200) }));
  try {
    if (editorId) localStorage.setItem(EDITOR_KEY, editorId);
    else localStorage.removeItem(EDITOR_KEY);
  } catch { return fail('failed', st('appActions.screen.notSaved')); }
  if (savedEditorId() !== editorId) return fail('failed', st('appActions.screen.notSaved'));
  syncEditorSelect(editorId);
  return done({ editorId });
};

export const terminalComposer: Handler = async args => {
  const enabled = args.enabled;
  if (typeof enabled !== 'boolean') return invalid('enabled');
  const saved = saveTerminalSettings({ composer: enabled });
  // Redraw settings checkbox and input availability regardless of save outcome, matching manual toggles.
  scheduleRender();
  if (!saved) return fail('failed', st('appActions.screen.notSaved'));
  return done({ enabled: terminalSettings().composer });
};
