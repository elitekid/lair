import type { ExternalEditor } from '../shared/contracts.js';
import { BROWSER_EDITOR_ID } from '../shared/external-open.js';
import { t } from '../shared/i18n/changes.js';

export const EDITOR_KEY = 'lair-next.external-editor';

/** Use IDs to relocalize default and reveal-folder labels sent in the source computer's language. Preserve installed editors' proper names. */
export function editorLabel(editor: ExternalEditor): string {
  if (editor.id === 'default') return t('changes.editor.defaultApp');
  if (editor.id === BROWSER_EDITOR_ID) return t('changes.editor.browser');
  if (editor.id === 'reveal') return t(window.lair.hostPlatform === 'darwin' ? 'changes.editor.revealMac' : window.lair.hostPlatform === 'win32' ? 'changes.editor.revealWin' : 'changes.editor.revealOther');
  return editor.name;
}
