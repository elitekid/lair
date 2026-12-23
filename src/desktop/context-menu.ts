import { Menu, type MenuItemConstructorOptions, type WebContents } from 'electron';
import { uiLanguage, type UiLanguage } from '../shared/i18n/core';
import { t } from '../shared/i18n/desktop';

/**
 * Default text editing context menu.
 * Show the native menu for editable areas and selected text without app items. The renderer handles app-specific menus separately.
 * The renderer supplies targets and actions for selected notepad text to append to the same edit menu.
 */

const MAX_SUGGESTIONS = 5;

/** Cache the last UI language used for spellchecking to avoid reconfiguration. */
const spellLanguageApplied = new WeakMap<Electron.Session, UiLanguage>();

/** On Windows and Linux set the UI language and en-US only when dictionaries exist. macOS controls spellchecking system-wide. */
function applySpellCheckerLanguages(session: Electron.Session, language: UiLanguage): void {
  if (process.platform === 'darwin' || spellLanguageApplied.get(session) === language) return;
  spellLanguageApplied.set(session, language);
  const available = new Set(session.availableSpellCheckerLanguages);
  const wanted = [language === 'ko' ? 'ko' : 'en-US', 'en-US'].filter((code, index, all) => all.indexOf(code) === index && available.has(code));
  if (wanted.length) session.setSpellCheckerLanguages(wanted);
}

function buildTemplate(contents: WebContents, params: Electron.ContextMenuParams): MenuItemConstructorOptions[] {
  if (!params.isEditable) {
    if (!params.selectionText) return [];
    return [{ role: 'copy', label: t('desktop.menu.role.copy') }];
  }
  const flags = params.editFlags;
  const template: MenuItemConstructorOptions[] = [];
  if (params.misspelledWord) {
    for (const suggestion of params.dictionarySuggestions.slice(0, MAX_SUGGESTIONS)) {
      template.push({ label: suggestion, click: () => { if (!contents.isDestroyed()) contents.replaceMisspelling(suggestion); } });
    }
    const word = params.misspelledWord;
    template.push({ label: t('desktop.contextMenu.addToDictionary'),
      click: () => { if (!contents.isDestroyed()) contents.session.addWordToSpellCheckerDictionary(word); } });
    template.push({ type: 'separator' });
  }
  template.push(
    { role: 'undo', label: t('desktop.menu.role.undo'), enabled: flags.canUndo },
    { role: 'redo', label: t('desktop.menu.role.redo'), enabled: flags.canRedo },
    { type: 'separator' },
    { role: 'cut', label: t('desktop.menu.role.cut'), enabled: flags.canCut },
    { role: 'copy', label: t('desktop.menu.role.copy'), enabled: flags.canCopy },
    { role: 'paste', label: t('desktop.menu.role.paste'), enabled: flags.canPaste },
    { role: 'pasteAndMatchStyle', label: t('desktop.contextMenu.pasteAsPlain'), enabled: flags.canPaste },
    { type: 'separator' },
    { role: 'selectAll', label: t('desktop.menu.role.selectAll'), enabled: flags.canSelectAll },
  );
  return template;
}

/** Attach only to webContents loading index.html. Exclude remote screens, message boxes and preview views. */
export function attachContextMenu(contents: WebContents): void {
  applySpellCheckerLanguages(contents.session, uiLanguage());
  let menuId = 0;
  contents.on('context-menu', async (_event, params) => {
    if (contents.isDestroyed()) return;
    const id = ++menuId;
    const template = buildTemplate(contents, params);
    if (!template.length) return;
    const frame = params.frame;
    if (params.isEditable && params.selectionText && params.menuSourceType === 'mouse' && frame && frame === contents.mainFrame) {
      const zoom = contents.getZoomFactor();
      const item = await frame.executeJavaScript(
        `window.__lairNotepadSelectionMenu?.prepare(${id}, ${params.x / zoom}, ${params.y / zoom})`,
      ).catch(() => null) as { label: string; enabled: boolean } | null | undefined;
      if (id !== menuId || contents.isDestroyed() || frame !== contents.mainFrame) return;
      if (item) {
        template.push({ type: 'separator' }, {
          label: item.label,
          enabled: item.enabled,
          click: () => {
            if (contents.isDestroyed() || frame !== contents.mainFrame) return;
            void frame.executeJavaScript(`window.__lairNotepadSelectionMenu?.run(${id})`).catch(() => {});
          },
        });
      }
    }
    applySpellCheckerLanguages(contents.session, uiLanguage());
    const menu = Menu.buildFromTemplate(template);
    // Pass frame on macOS for Writing Tools, autocomplete and Services. Forward sourceType unchanged on Windows and Linux per API guidance.
    if (process.platform === 'darwin') menu.popup(params.frame ? { frame: params.frame } : {});
    else menu.popup({ sourceType: params.menuSourceType });
  });
}
