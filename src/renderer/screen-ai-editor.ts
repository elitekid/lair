// AI editor handlers for editor-state, editor-save, editor-find, editor-mode, viewer-tab-pin and open-file. See src/shared/screen-ai-commands.ts.
// Find and view changes target only the foreground file tab (tabKey). Background reads, edits and saves use the file's draft.
// Saving, searching and buffer access require an exact folder string match with the calling conversation. Only buffer reads return text. State reads use memory only.
import { SCREEN_COMMAND_DATA_MAX_BYTES, SCREEN_CUT_MARK, type ScreenCommandResult } from '../shared/app-action-wire.js';
import { t } from '../shared/i18n/app-actions.js';
import { SCREEN_AI_COMMANDS } from '../shared/screen-ai-commands.js';
import { draftRev, drafts, liveEditorOn, type Draft } from './edit-drafts.js';
import { draftSaveBusy, draftWritable, saveDraftFile } from './files-panel.js';
import { activeEditorRow, editorRowByKey, noteDraftTab, openProjectFile, openQuietly, pinViewerTabByKey, setActiveDocMode, type ActiveEditorRow, type TextDoc } from './panels/viewer.js';
import { existingProjectFiles, relativePath } from './screen-ai-image.js';
import { bytes, done, fail, invalid, isPreview, noTarget, num, pageOffset, previewDone, reasonArgs, shown, str, type Failure, type Handler, type HandlerContext, st, withReasonKey } from './screen-ai-result.js';
import { app, paneSession, paneVisible } from './state.js';

const FIND_DIRECTIONS = SCREEN_AI_COMMANDS['editor-find'].args.direction.values;
const MODES: readonly string[] = SCREEN_AI_COMMANDS['editor-mode'].args.mode.values;

/** Calling conversation's working directory, or undefined if the conversation is missing. */
const callerFolder = (context: HandlerContext | undefined): string | undefined => (context?.sessionId ? app.snapshot?.sessions.find(item => item.id === context.sessionId)?.projectPath : undefined);

/** Fail unless tabKey identifies the foreground tab. */
function activeTab(tabKey: string): ActiveEditorRow | Failure {
  const row = activeEditorRow();
  return row && row.key === tabKey ? row : fail('failed', st('appActions.screen.editorTabNotActive'));
}

/** Return the open foreground or background tab row for a file in the caller's folder. Report a missing tab if absent. */
function folderTab(tabKey: string, context: HandlerContext | undefined): ActiveEditorRow | Failure {
  const row = editorRowByKey(tabKey);
  if (!row) return fail('failed', st('appActions.screen.tabsAllGone'));
  const folder = callerFolder(context);
  return folder !== undefined && row.folder === folder ? row : fail('failed', st('appActions.screen.editorOtherFolder'));
}

/** Fail if the background draft is absent or another editor such as a diff view owns the same file's text. */
function backDraft(row: ActiveEditorRow): { abs: string; folder: string; rel: string; draft: Draft } | Failure {
  const { abs, folder, rel } = row;
  const draft = abs ? drafts.get(abs) : undefined;
  if (!abs || folder === undefined || rel === undefined || !draft || liveEditorOn(abs)) return fail('failed', st('appActions.screen.editorTabNotActive'));
  return { abs, folder, rel, draft };
}

export const editorState: Handler = async (args, _pane, context) => {
  const tabKey = str(args, 'tabKey');
  if (tabKey !== undefined && !tabKey) return invalid('tabKey');
  const row = tabKey === undefined ? activeEditorRow() : editorRowByKey(tabKey);
  if (!row) return tabKey === undefined ? done({ open: false }) : fail('failed', st('appActions.screen.tabsAllGone'));
  const folder = callerFolder(context);
  const sameFolder = folder !== undefined && row.folder === folder;
  const head = { open: true, tabKey: row.key, active: row.active, kind: row.kind, path: shown(row.label, 120), mode: row.mode, modes: row.modes, temp: row.temp, dirty: row.dirty };
  if (!row.active) {
    // Background tabs have no editor. Only the draft holds unsaved text and bufferRev changes with every draft change.
    const draft = row.abs && !liveEditorOn(row.abs) ? drafts.get(row.abs) : undefined;
    return done({
      ...head, editing: false, writable: Boolean(draft) && row.folder !== undefined && draftWritable(row.folder), sameFolder,
      ...(draft && sameFolder ? { draft: true, bufferRev: draftRev(draft) } : {}),
    });
  }
  const editor = row.editor;
  const editing = Boolean(editor) && row.mode === 'code';
  const find = editor && sameFolder ? editor.searchState() : undefined;
  return done({
    ...head, editing, writable: editor ? editor.writable() : false, sameFolder,
    ...(editor && sameFolder ? { bufferRev: editor.rev() } : {}),
    ...(find ? { find: { open: find.open, query: shown(find.query, 80) } } : {}),
  });
};

/** Apply active tab save guards in order, checking write access, renaming, saves in progress and revision. */
async function saveBackDraft(row: ActiveEditorRow, bufferRev: string, previewOnly: boolean): Promise<ScreenCommandResult> {
  const draft = row.abs ? drafts.get(row.abs) : undefined;
  if (!draft) return fail('failed', st('appActions.screen.editorClean'));
  const target = backDraft(row);
  if ('ok' in target) return target;
  if (!draftWritable(target.folder)) return fail('failed', st('appActions.screen.editorReadOnly'));
  if (row.locked || draftSaveBusy(target.abs)) return fail('failed', st('appActions.screen.editorSaveBusy'));
  if (draftRev(target.draft) !== bufferRev) return fail('failed', st('appActions.screen.editorChanged'));
  if (previewOnly) return previewDone(t('appActions.screen.editorSaveSummary', { path: shown(row.label, 120) }));
  // Start saving synchronously immediately after validation without awaiting to write the approved draft revision.
  const pending = saveDraftFile(target.folder, target.rel, target.abs);
  const result = await pending;
  if (result.outcome === 'saved') {
    settleSavedDraft(row.key, target.abs, result);
    return done({ path: shown(row.label, 120), saved: true });
  }
  if (result.outcome === 'conflict') return fail('failed', st('appActions.screen.editorSaveConflict'));
  if (result.outcome === 'failed') return fail('failed', st('appActions.screen.editorSaveFailed'));
  return fail('failed', st('appActions.screen.editorSaveBusy'));
}

/**
 * After a background save, update the tab indicator and baseline. If reopening during the save transferred the draft to an editor still based on the old revision,
 * set its baseline to the saved revision and text and display its current dirty state. If released again with the old draft revision and no editor, advance only the draft version.
 * Even a clean editor reverted to old text leaves a draft on release in files-panel if it differs from the pending save. Retain that text against the new version.
 */
function settleSavedDraft(key: string, abs: string, saved: { from: string; version: string; text: string }): void {
  const row = editorRowByKey(key);
  const editor = row?.abs === abs ? row.editor : null;
  if (editor) {
    if (editor.baseVersion?.() === saved.from) editor.rebase(saved.version, saved.text);
    noteDraftTab(key, editor.dirty());
    return;
  }
  const left = drafts.get(abs);
  if (left && left.version === saved.from) {
    // One file key identifies this draft across panes and conversations. Discard it if the text matches the save.
    if (left.text === saved.text) drafts.delete(abs);
    else drafts.set(abs, { ...left, version: saved.version });
  }
  noteDraftTab(key, drafts.has(abs));
}

export const editorSave: Handler = async (args, _pane, context) => {
  const tabKey = str(args, 'tabKey');
  const bufferRev = str(args, 'bufferRev');
  if (!tabKey) return invalid('tabKey');
  if (!bufferRev) return invalid('bufferRev');
  const row = folderTab(tabKey, context);
  if ('ok' in row) return row;
  if (!row.active) return saveBackDraft(row, bufferRev, isPreview(args));
  const editor = row.editor;
  if (!editor) return fail('failed', st('appActions.screen.editorNotCode'));
  if (!editor.writable()) return fail('failed', st('appActions.screen.editorReadOnly'));
  if (!editor.dirty()) return fail('failed', st('appActions.screen.editorClean'));
  if (editor.rev() !== bufferRev) return fail('failed', st('appActions.screen.editorChanged'));
  if (isPreview(args)) return previewDone(t('appActions.screen.editorSaveSummary', { path: shown(row.label, 120) }));
  // Start saving synchronously immediately after validation without awaiting to read the approved revision's text.
  const pending = editor.saveNow();
  const outcome = await pending;
  if (outcome === 'saved') return done({ path: shown(row.label, 120), saved: true });
  if (outcome === 'conflict') return fail('failed', st('appActions.screen.editorSaveConflict'));
  if (outcome === 'failed') return fail('failed', st('appActions.screen.editorSaveFailed'));
  return fail('failed', st('appActions.screen.editorSaveBusy'));
};

/** Read unsaved editor text from offset up to the result limit. Extract only that page from the document and stop at a line ending within it. */
export const editorBufferRead: Handler = async (args, _pane, context) => {
  const tabKey = str(args, 'tabKey');
  let offset = pageOffset(args);
  if (!tabKey) return invalid('tabKey');
  if (offset === undefined) return invalid('offset');
  const row = folderTab(tabKey, context);
  if ('ok' in row) return row;
  let buffer: { rev: string; total: number; dirty: boolean; slice(from: number, to: number): string };
  if (row.active) {
    const editor = row.editor;
    if (!editor || row.mode !== 'code') return fail('failed', st('appActions.screen.editorNotCode'));
    buffer = { rev: editor.rev(), total: editor.length(), dirty: editor.dirty(), slice: (from, to) => editor.slice(from, to) };
  } else {
    // Read background tab text from the file's draft regardless of view mode.
    const target = backDraft(row);
    if ('ok' in target) return target;
    const text = target.draft.text;
    buffer = { rev: draftRev(target.draft), total: text.length, dirty: true, slice: (from, to) => text.slice(from, to) };
  }
  const total = buffer.total;
  if (offset > total) return invalid('offset');
  const base = { tabKey, bufferRev: buffer.rev, total, offset, dirty: buffer.dirty };
  const budget = SCREEN_COMMAND_DATA_MAX_BYTES - bytes({ ...base, text: SCREEN_CUT_MARK + SCREEN_CUT_MARK, nextOffset: Number.MAX_SAFE_INTEGER }) - 16;
  // Read two extra units to detect a line start even after backing up one unit from inside a surrogate pair.
  let before = Math.min(offset, 2);
  const read = buffer.slice(offset - before, Math.max(offset, Math.min(total, offset + budget)));
  if (before && (read.charCodeAt(before) & 0xfc00) === 0xdc00 && (read.charCodeAt(before - 1) & 0xfc00) === 0xd800) {
    before--;
    base.offset = --offset;
  }
  const page = read.slice(before);
  let size = page.length;
  while (size > 0 && bytes(page.slice(0, size)) > budget) size = Math.floor(size * 0.9);
  let cutLine = false;
  if (offset + size < total) {
    const newline = size > 0 ? page.lastIndexOf('\n', size - 1) : -1;
    if (newline >= 0) size = newline + 1;
    else {
      const last = page.charCodeAt(size - 1);
      if (last >= 0xd800 && last <= 0xdbff) size--;
      cutLine = true;
    }
  }
  if (size <= 0 && offset < total) return fail('failed', st('appActions.screen.readFailed'));
  const end = offset + size;
  // Mark both edges cut within lines. Arbitrary offsets can expose secret fragments as short as one character,
  // so avoid SCREEN_EDGE_MARK, which masks only from four characters onward. Offsets refer to original text.
  const head = before && read[before - 1] !== '\n' ? SCREEN_CUT_MARK : '';
  return done({ ...base, text: head + page.slice(0, size) + (cutLine ? SCREEN_CUT_MARK : ''), ...(end < total ? { nextOffset: end } : {}) });
};

/** Position of the sole oldText occurrence in text. Allow empty oldText only in empty text. Return -1 for zero or multiple matches. */
function onlyPlace(text: string, oldText: string): number {
  const at = oldText ? text.indexOf(oldText) : text ? -1 : 0;
  return at < 0 || (oldText && text.indexOf(oldText, at + 1) >= 0) ? -1 : at;
}

/** Edit the unsaved draft only while the same file remains in the background
 * and no live editor has taken ownership of its text. */
async function editBackDraft(row: ActiveEditorRow, bufferRev: string, oldText: string, newText: string, previewOnly: boolean): Promise<ScreenCommandResult> {
  const target = backDraft(row);
  if ('ok' in target) return target;
  if (!draftWritable(target.folder) || row.locked) return fail('failed', st('appActions.screen.editorReadOnly'));
  if (draftSaveBusy(target.abs)) return fail('failed', st('appActions.screen.editorSaveBusy'));
  if (draftRev(target.draft) !== bufferRev) return fail('failed', st('appActions.screen.editorChanged'));
  const text = target.draft.text;
  const at = onlyPlace(text, oldText);
  if (at < 0) return fail('failed', st('appActions.screen.editorTextMismatch'));
  const again = editorRowByKey(row.key);
  if (!again || again.active || again.abs !== target.abs) return fail('failed', st('appActions.screen.editorTabNotActive'));
  if (!draftWritable(target.folder) || again.locked) return fail('failed', st('appActions.screen.editorReadOnly'));
  if (draftSaveBusy(target.abs)) return fail('failed', st('appActions.screen.editorSaveBusy'));
  if (drafts.get(target.abs) !== target.draft || liveEditorOn(target.abs)) return fail('failed', st('appActions.screen.editorChanged'));
  if (previewOnly) return previewDone(t('appActions.screen.editorEditSummary', { path: shown(row.label, 120), before: shown(oldText, 60), after: shown(newText, 60) }));
  // Always replace the draft object because draftRev is per object. Preserve the on-disk version.
  const next: Draft = { ...target.draft, text: text.slice(0, at) + newText + text.slice(at + oldText.length) };
  drafts.set(target.abs, next);
  noteDraftTab(row.key, true);
  return done({ path: shown(row.label, 120), bufferRev: draftRev(next), saved: false });
}

/** Replace the sole oldText match with newText in the unsaved buffer without saving. Update the file's draft for background tabs. */
export const editorBufferEdit: Handler = async (args, _pane, context) => {
  const tabKey = str(args, 'tabKey');
  const bufferRev = str(args, 'bufferRev');
  const oldText = str(args, 'oldText')?.replace(/\r\n?/g, '\n');
  const newText = str(args, 'newText')?.replace(/\r\n?/g, '\n');
  if (!tabKey) return invalid('tabKey');
  if (!bufferRev) return invalid('bufferRev');
  if (oldText === undefined) return invalid('oldText');
  if (newText === undefined) return invalid('newText');
  const row = folderTab(tabKey, context);
  if ('ok' in row) return row;
  if (!row.active) return editBackDraft(row, bufferRev, oldText, newText, isPreview(args));
  const editor = row.editor;
  if (!editor || row.mode !== 'code') return fail('failed', st('appActions.screen.editorNotCode'));
  if (!editor.writable()) return fail('failed', st('appActions.screen.editorReadOnly'));
  if (editor.rev() !== bufferRev) return fail('failed', st('appActions.screen.editorChanged'));
  const text = editor.text();
  // Allow empty oldText only in an empty buffer.
  const at = oldText ? text.indexOf(oldText) : text ? -1 : 0;
  if (at < 0 || (oldText && text.indexOf(oldText, at + 1) >= 0)) return fail('failed', st('appActions.screen.editorTextMismatch'));
  if (isPreview(args)) return previewDone(t('appActions.screen.editorEditSummary', { path: shown(row.label, 120), before: shown(oldText, 60), after: shown(newText, 60) }));
  if (!editor.replace(at, at + oldText.length, newText)) return fail('failed', st('appActions.screen.editorReadOnly'));
  return done({ path: shown(row.label, 120), bufferRev: editor.rev(), saved: false });
};

export const editorFind: Handler = async (args, _pane, context) => {
  const tabKey = str(args, 'tabKey');
  if (!tabKey) return invalid('tabKey');
  const row = activeTab(tabKey);
  if ('ok' in row) return row;
  const folder = callerFolder(context);
  if (folder === undefined || row.folder !== folder) return fail('failed', st('appActions.screen.editorOtherFolder'));
  const editor = row.editor;
  if (!editor || row.mode !== 'code') return fail('failed', st('appActions.screen.editorNotCode'));
  const direction = str(args, 'direction') ?? 'next';
  if (!(FIND_DIRECTIONS as readonly string[]).includes(direction)) return invalid('direction', FIND_DIRECTIONS);
  const way = direction as (typeof FIND_DIRECTIONS)[number];
  let query: Parameters<typeof editor.search>[0] = null;
  if (way !== 'close') {
    const text = str(args, 'query');
    if (text === undefined || !text.trim()) return invalid('query');
    query = {
      query: text,
      ...(args.caseSensitive === true ? { caseSensitive: true } : {}), ...(args.regexp === true ? { regexp: true } : {}), ...(args.wholeWord === true ? { wholeWord: true } : {}),
    };
  }
  const found = editor.search(query, way);
  if (found === 'invalid') return fail('failed', st('appActions.screen.editorFindInvalid'));
  return done({ matches: found.matches, index: found.index, ...(found.capped ? { capped: true } : {}) });
};

export const editorMode: Handler = async args => {
  const tabKey = str(args, 'tabKey');
  const mode = str(args, 'mode');
  if (!tabKey) return invalid('tabKey');
  const row = activeTab(tabKey);
  if ('ok' in row) return row;
  if (!mode || !MODES.includes(mode)) return invalid('mode', MODES);
  const wanted = mode as TextDoc['mode'];
  const result = await setActiveDocMode(wanted);
  if (result === 'none') return noTarget();
  if (result === 'unavailable') return fail('failed', st('appActions.screen.editorModeUnavailable', { modes: row.modes.join(', ') }));
  if (result === 'same') return done({ mode: wanted, changed: false });
  // Wait for editor attachment. If the active tab changed meanwhile, report a missing target without returning its data.
  const after = activeEditorRow();
  if (!after || after.key !== tabKey) return noTarget();
  return done({ mode: wanted, changed: true, editing: Boolean(after.editor) && after.mode === 'code' });
};

export const viewerTabPin: Handler = async args => {
  const tabKey = str(args, 'tabKey');
  if (!tabKey) return invalid('tabKey');
  const result = pinViewerTabByKey(tabKey);
  if (result === 'missing') return fail('failed', st('appActions.screen.tabsAllGone'));
  return done({ pinned: true, changed: result === 'pinned' });
};

/**
 * open-file opens a file from the conversation pane's working directory in a viewer tab without taking focus.
 * After opening (immediately for an open tab), return the actual tab key and cursor line. Omit line for files without a text editor.
 * Fail on tab switch, closure, read failure or failure to start opening. If the same tab began reloading, leave the uncertain result as started.
 */
export const openFile: Handler = async (args, pane) => {
  if (!pane) return noTarget();
  if (pane.terminal) return fail('failed', st('appActions.screen.noChatPane'));
  const target = pane;
  const rel = relativePath(str(args, 'path') ?? '');
  if (!rel) return fail('failed', st('appActions.screen.pathInvalid'));
  const line = num(args, 'line');
  if (line !== undefined && (!Number.isInteger(line) || line < 1 || line > 10_000_000)) return invalid('line');
  const sessionId = paneSession(target)?.id;
  const folder = paneSession(target)?.projectPath;
  if (!folder) return fail('failed', st('appActions.screen.noFolder'));
  // Validate via the project file request before opening. Only regular files inside the working directory qualify for exists, excluding symlinks leading outside.
  let existing: string[];
  try { existing = await existingProjectFiles(folder, [rel]); }
  catch (reason) { return fail('failed', st('appActions.screen.openFailed', reasonArgs(reason, 120))); }
  if (!existing.length) return fail('failed', st('appActions.screen.fileMissing'));
  // Do not open the previous conversation's file if the pane closed or switched conversations or folders while waiting.
  const after = paneSession(target);
  if (!app.panes.includes(target) || target.terminal || !paneVisible(target) || !after || after.id !== sessionId || after.projectPath !== folder) return noTarget();
  const path = existing[0];
  const opening = openQuietly(() => openProjectFile(folder, path, target.host ?? document.body, line === undefined ? { focus: false } : { line, focus: false }));
  // Fail if opening could not start because the runtime is absent or restarting. Use the shell dictionary's connection status as the reason.
  if (!opening) return fail('failed', st('appActions.screen.openFailed', reasonArgs(withReasonKey(new Error('open'), app.restarting ? 'shell.workspaceRestarting' : 'shell.engineBackendDown'), 120)));
  // Use the tab read promise (reuse an ongoing read) and its load generation. Do not reread or monitor the cursor.
  const opened = await opening.ready;
  if (opened.state === 'gone') {
    if (editorRowByKey(opening.tab.key)) return fail('failed', st('appActions.screen.editorTabNotActive'));
    return fail('failed', st('appActions.screen.tabsAllGone'));
  }
  // The read failed and the tab displays an error.
  if (opened.state === 'failed') return fail('failed', st('appActions.screen.openFailed', reasonArgs(opened.reason, 120)), { tabKey: opened.key });
  if (opened.state === 'reloading') return { ok: true, status: 'started', data: { path, tabKey: opened.key } };
  return done({ path, tabKey: opened.key, ...(opened.line === undefined ? {} : { line: opened.line }) });
};
