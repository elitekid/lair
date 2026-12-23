// AI screen handlers for file viewer tabs, note tabs and work materials. See src/shared/screen-ai-commands.ts.
// Both close commands accept only tabKeys returned by reads. Before approval, preview only summarizes names without side effects or waiting for saves.
// For view commands that clear viewer tabs (opening notes, opening or closing work materials, narrow-screen navigation), require users to close open tabs first.
import { t } from '../shared/i18n/app-actions.js';
import { SCREEN_AI_COMMANDS } from '../shared/screen-ai-commands.js';
import { closeNoteTabsByKeys, noteTabRows, notepadPanelOpen, openNoteTab } from './notepad-panel.js';
import { closeViewerTabByKey, viewerTabCount, viewerTabRows } from './panels/viewer.js';
import { done, fail, invalid, isPreview, noTarget, pageOffset, pagedData, previewDone, shown, str, type Failure, type Handler, st } from './screen-ai-result.js';
import { app } from './state.js';
import { } from './view-only.js';
import {
  jumpToMaterial, materialItemRows, materialJumpCheck, materialJumpClosesPanel, materialsPanelOpen, materialsShownFor, materialsState, setMaterialsScope, setWorkMaterialsOpen,
} from './work-materials.js';

const TAB_KEYS_MAX = 30;
const MATERIALS_SCOPE_MODES = SCREEN_AI_COMMANDS['work-materials-scope'].args.mode.values;
/** Number of tab names in the close summary. Report the rest by count. */
const SUMMARY_NAMES = 8;

/** Parse tabKeys as JSON containing 1–30 nonempty strings and deduplicate keys. Return undefined otherwise. */
function parseTabKeys(args: Parameters<Handler>[0]): string[] | undefined {
  const text = str(args, 'tabKeys');
  if (text === undefined) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > TAB_KEYS_MAX) return undefined;
  if (!parsed.every((item): item is string => typeof item === 'string' && item.length > 0)) return undefined;
  return [...new Set(parsed)];
}

const namesOf = (names: string[]): string => shown(names.slice(0, SUMMARY_NAMES).map(name => shown(name, 40)).join(', ') + (names.length > SUMMARY_NAMES ? ` +${names.length - SUMMARY_NAMES}` : ''), 200);

/** Block actions that would remove open viewer tabs. Return undefined if none are open. */
function fileTabsBlock(): Failure | undefined {
  const count = viewerTabCount();
  return count > 0 ? fail('failed', st('appActions.screen.viewerTabsOpen', { count })) : undefined;
}

// File viewer tabs

export const viewerTabs: Handler = async args => {
  const offset = pageOffset(args);
  if (offset === undefined) return invalid('offset');
  const rows = viewerTabRows();
  const items = rows.map(row => ({ key: row.key, kind: row.kind, path: shown(row.label, 120), active: row.active, ...(row.dirty ? { dirty: true } : {}), ...(row.temp ? { temp: true } : {}) }));
  const data = pagedData('tabs', items, offset, { total: items.length });
  if (!data) return fail('failed', st('appActions.screen.readFailed'));
  return done(data);
};

export const viewerTabsClose: Handler = async args => {
  const keys = parseTabKeys(args);
  if (!keys) return fail('failed', st('appActions.screen.tabKeysInvalid'));
  const rows = viewerTabRows();
  const present = rows.filter(row => keys.includes(row.key));
  if (!present.length) {
    return fail('failed', isPreview(args) ? st('appActions.screen.tabsAllGone') : st('appActions.screen.tabsCloseResult', { closed: 0, kept: 0, gone: keys.length, read: 'screen.viewer-tabs' }));
  }
  if (isPreview(args)) return previewDone(t('appActions.screen.viewerCloseSummary', { count: present.length, names: namesOf(present.map(row => row.label)) }));
  // Recheck each key before closing because closing the last tab can remove the viewer.
  let closed = 0;
  for (const key of keys) {
    if (!viewerTabRows().some(row => row.key === key)) continue;
    closeViewerTabByKey(key);
    closed++;
  }
  const gone = keys.length - closed;
  if (gone === 0) return done({ closed });
  return fail('failed', st('appActions.screen.tabsCloseResult', { closed, kept: 0, gone, read: 'screen.viewer-tabs' }));
};

// Note tabs

export const noteTabs: Handler = async args => {
  const offset = pageOffset(args);
  if (offset === undefined) return invalid('offset');
  const items = noteTabRows().map(row => ({ key: row.key, title: shown(row.title, 80), active: row.active, unsaved: row.unsaved, saving: row.saving }));
  const data = pagedData('tabs', items, offset, { total: items.length });
  if (!data) return fail('failed', st('appActions.screen.readFailed'));
  return done(data);
};

export const noteTabOpen: Handler = async args => {
  const noteId = str(args, 'noteId');
  if (!noteId || !noteId.trim()) return invalid('noteId');

  // Opening the notepad clears the right panel. Block opening a closed notepad while viewer tabs are open.
  const blockedBefore = notepadPanelOpen() ? undefined : fileTabsBlock();
  if (blockedBefore) return blockedBefore;
  let note: Awaited<ReturnType<typeof window.lair.readNote>>;
  try { note = await window.lair.readNote(noteId); } catch { return fail('failed', st('appActions.screen.noteNotFound')); }
  if (!note) return fail('failed', st('appActions.screen.noteNotFound'));
  // New viewer tabs may have opened during the read.
  const blocked = notepadPanelOpen() ? undefined : fileTabsBlock();
  if (blocked) return blocked;
  const already = noteTabRows().some(row => row.key === noteId);
  if (!openNoteTab(noteId)) return fail('failed', st('appActions.screen.noteOpenFailed'));
  return done({ noteId, ...(already ? { already: true } : {}) });
};

export const noteTabsClose: Handler = async args => {
  const keys = parseTabKeys(args);
  if (!keys) return fail('failed', st('appActions.screen.tabKeysInvalid'));
  const present = noteTabRows().filter(row => keys.includes(row.key));
  if (!present.length) {
    return fail('failed', isPreview(args) ? st('appActions.screen.tabsAllGone') : st('appActions.screen.tabsCloseResult', { closed: 0, kept: 0, gone: keys.length, read: 'screen.note-tabs' }));
  }
  // Preview never waits for saves or calls closeNoteTabsByKeys.
  if (isPreview(args)) return previewDone(t('appActions.screen.noteCloseSummary', { count: present.length, names: namesOf(present.map(row => row.title)) }));
  const result = await closeNoteTabsByKeys(keys);
  if (result.kept === 0 && result.gone === 0) return done({ closed: result.closed });
  return fail('failed', st('appActions.screen.tabsCloseResult', { ...result, read: 'screen.note-tabs' }));
};

// Work materials

export const workMaterialsState: Handler = async args => {
  const offset = pageOffset(args);
  if (offset === undefined) return invalid('offset');
  const panel = materialsState();
  const rows = materialItemRows();
  const items = rows.items.map(row => ({ key: row.key, name: shown(row.name, 80), kind: row.kind }));
  const base = {
    open: panel.open, scope: panel.scope, ...(panel.sessionId ? { sessionId: panel.sessionId } : {}),
    ...(panel.pinnedSessionId ? { pinnedSessionId: panel.pinnedSessionId } : {}), loaded: rows.loaded, total: items.length,
  };
  const data = pagedData('items', items, offset, base);
  if (!data) return fail('failed', st('appActions.screen.readFailed'));
  return done(data);
};

export const workMaterials: Handler = async (args, pane) => {
  const open = args.open;
  if (typeof open !== 'boolean') return invalid('open');
  if (!pane) return noTarget();
  if (pane.terminal) return fail('failed', st('appActions.screen.noChatPane'));
  const already = open ? materialsShownFor(pane) : !materialsPanelOpen();
  if (!already) {
    // Opening switches panels and closing dismisses the preview, both removing viewer tabs.
    const blocked = fileTabsBlock();
    if (blocked) return blocked;
    setWorkMaterialsOpen(pane, open);
  }
  return done({ open: materialsPanelOpen(), ...(already ? { already: true } : {}) });
};

export const workMaterialsScope: Handler = async (args, _pane, context) => {
  const asked = str(args, 'mode');
  const mode = MATERIALS_SCOPE_MODES.find(value => value === asked);
  if (mode === undefined) return invalid('mode');
  // pinned targets the calling conversation regardless of pane focus.
  if (!setMaterialsScope(mode, context?.sessionId ?? '')) return fail('failed', st('appActions.screen.scopeNoSession'));
  const panel = materialsState();
  return done({ scope: panel.scope, ...(panel.pinnedSessionId ? { pinnedSessionId: panel.pinnedSessionId } : {}) });
};

export const workMaterialJump: Handler = async args => {
  const itemKey = str(args, 'itemKey');
  if (!itemKey) return invalid('itemKey');
  const check = materialJumpCheck(itemKey);
  if (check === 'missing') return fail('failed', st('appActions.screen.materialMissing'));
  if (check === 'no-request') return fail('failed', st('appActions.screen.materialNoRequest'));
  // Narrow-screen navigation closes the right panel.
  if (materialJumpClosesPanel() && app.panel !== null) {
    const blocked = fileTabsBlock();
    if (blocked) return blocked;
  }
  jumpToMaterial(itemKey);
  return { ok: true, status: 'started' };
};
