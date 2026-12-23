// File tree and file list rows, viewer tabs, reply path links, file chips and work material cards share menu order, labels and shortcuts.
// Each view supplies a FileMenuSpec with name, path and callbacks. fileMenuGroups returns open, attach/copy/move and rename/trash groups.
// Append view-specific groups afterward, except viewer tabs place their close group first.
// Keep providers synchronous and lightweight. Cache installed editors in editorMemo at startup via wireFileContextMenus. build only reads the cache.
// Refresh stale entries inside submenu item run callbacks. Without a cache, offer open with another app (pickEditor) and choose app.
// FILE_KEYS drives both MenuItem.shortcut and onFileRowKey. Accept keys only when a file row has focus.
import type { MenuContext, MenuGroup, MenuItem } from './context-menu.js';
import { copyText, pickEditor, terminalItem } from './context-menu-open.js';
import { EDITOR_KEY, editorLabel } from './external-editor.js';
import { editorBlocked, openWith, revealFile, revealItem, where, type Source } from './file-open-actions.js';
import { favoriteMenuItem, favoritesHidden } from './file-favorite-cache.js';
import { MAC_KEYS } from './mac-keys.js';
import { remoteGuestWindow } from './view-only.js';
import { isWebClient } from './web-notify.js';
import type { ExternalEditor, FileTarget } from '../shared/contracts.js';
import { CHOOSE_EDITOR_ID } from '../shared/external-open.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as menuText } from '../shared/i18n/context-menu-files.js';

// ---- Keyboard shortcuts ----

type Mods = { meta?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean };
interface FileKeyDef { code: string; macCode?: string; mac: Mods; other: Mods; macLabel: string; otherLabel: string }
export type FileKeyId = 'openDefault' | 'reveal' | 'copyPath' | 'copyRelative' | 'rename' | 'trash';

/** Single source for key combinations and menu labels. code uses event.code, stable for letter keys even with Alt. */
export const FILE_KEYS: Record<FileKeyId, FileKeyDef> = {
  openDefault: { code: 'Enter', mac: { meta: true }, other: { ctrl: true }, macLabel: '⌘↩', otherLabel: 'Ctrl+Enter' },
  reveal: { code: 'KeyR', mac: { meta: true, alt: true }, other: { shift: true, alt: true }, macLabel: '⌥⌘R', otherLabel: 'Shift+Alt+R' },
  copyPath: { code: 'KeyC', mac: { meta: true, alt: true }, other: { shift: true, alt: true }, macLabel: '⌥⌘C', otherLabel: 'Shift+Alt+C' },
  copyRelative: { code: 'KeyC', mac: { meta: true, alt: true, shift: true }, other: { ctrl: true, shift: true, alt: true }, macLabel: '⌥⇧⌘C', otherLabel: 'Ctrl+Shift+Alt+C' },
  rename: { code: 'F2', mac: {}, other: {}, macLabel: 'F2', otherLabel: 'F2' },
  trash: { code: 'Delete', macCode: 'Backspace', mac: { meta: true }, other: {}, macLabel: '⌘⌫', otherLabel: 'Delete' },
};

/** On the web, omit the file manager shortcut and ignore it to avoid conflicting with Firefox Reader View on Mac (⌥⌘R). */
const keyOff = (id: FileKeyId): boolean => id === 'reveal' && isWebClient();

function keyLabel(id: FileKeyId): string | undefined {
  if (keyOff(id)) return undefined;
  const def = FILE_KEYS[id];
  return MAC_KEYS ? def.macLabel : def.otherLabel;
}

function keyIdOf(event: KeyboardEvent): FileKeyId | null {
  for (const id of Object.keys(FILE_KEYS) as FileKeyId[]) {
    if (keyOff(id)) continue;
    const def = FILE_KEYS[id];
    if (event.code !== (MAC_KEYS ? def.macCode ?? def.code : def.code)) continue;
    const mods = MAC_KEYS ? def.mac : def.other;
    if (event.metaKey === Boolean(mods.meta) && event.ctrlKey === Boolean(mods.ctrl) && event.altKey === Boolean(mods.alt) && event.shiftKey === Boolean(mods.shift)) return id;
  }
  return null;
}

// ---- Installed editor cache ----

const MEMO_MAX_AGE_MS = 5 * 60 * 1000;
let editorMemo: { list: ExternalEditor[]; at: number } | null = null;
let editorMemoLoading = false;

/** Fetch installed editors in the background unless pending or recent. Never call from build. On failure retain the cache and retry on the next run. No timers or subscriptions. */
export function primeEditors(): void {
  if (editorMemoLoading || (editorMemo && Date.now() - editorMemo.at < MEMO_MAX_AGE_MS)) return;
  editorMemoLoading = true;
  void window.lair.editors().then(list => { editorMemo = { list, at: Date.now() }; }, () => { /* pickEditor reports errors on click. */ }).finally(() => { editorMemoLoading = false; });
}

/** Submenu editors with the last used first. Exclude the default app and file manager already in group one. */
function memoEditors(): ExternalEditor[] | null {
  if (!editorMemo) return null;
  const last = localStorage.getItem(EDITOR_KEY);
  return editorMemo.list.filter(editor => editor.id !== 'default' && editor.id !== 'reveal')
    .sort((a, b) => Number(b.id === last) - Number(a.id === last));
}

// ---- Menu specification ----

export interface FileMenuAction { run: () => void; /** A reason disables the item and its shortcut. */ block?: string }

export interface FileMenuSpec {
  name: string;
  /** True for folders. Open the folder itself in the terminal or the parent for files. */
  dir?: boolean;
  /**
   * External open and file manager parameters (openInEditor folder, path and source). Omit default app, other app and file manager actions when absent
   * because the actual path is hidden or the backend cannot open the folder entry.
   */
  open?: { folder: string; path: string; source: Source; line?: () => number | undefined; target?: FileTarget };
  /** Full path for copying and opening a terminal directory. Omit both actions if unknown or hidden. */
  abs?: string;
  /** Path relative to the project working folder. Absent without a base. */
  rel?: string;
  /** Open a preview. */
  preview?: FileMenuAction;
  /** Attach to the conversation. */
  attach?: FileMenuAction;
  /** Jump to message for conversation files only. */
  jump?: () => void;
  /** Rename and trash only in views supporting the tree workflow. */
  rename?: FileMenuAction;
  trash?: FileMenuAction;
  /** Show shortcuts only in views with row key handling. */
  keys?: boolean;
  /** Toggle favorites for regular files with a known conversation. Use the full path or a path relative to the conversation's working folder. */
  favorite?: { sessionId: string; path: string };
}

const DEFAULT_EDITOR = { id: 'default', name: '', line: false } as ExternalEditor;
const CHOOSE_EDITOR = { id: CHOOSE_EDITOR_ID, name: '', line: false } as ExternalEditor;

/** Open an in-app terminal pane in the folder itself or the parent of a file. */
function terminalFolder(spec: FileMenuSpec): string | undefined {
  const abs = spec.abs;
  if (!abs) return undefined;
  if (spec.dir) return abs;
  const cut = Math.max(abs.lastIndexOf('/'), abs.lastIndexOf('\\'));
  if (cut < 0) return undefined;
  if (cut === 0) return abs.slice(0, 1);
  return abs[cut - 1] === ':' ? abs.slice(0, cut + 1) : abs.slice(0, cut);
}

function openWithItem(open: NonNullable<FileMenuSpec['open']>): MenuItem {
  const { folder, path, source, line } = open;
  const blocked = editorBlocked();
  // build reads only the cache without IPC. Fetch only at startup (wireFileContextMenus) and in item run callbacks below.
  const editors = memoEditors();
  const pick: MenuItem = {
    label: where(menuText('contextMenu.files.openWithMore')),
    run: (ctx: MenuContext) => { primeEditors(); void pickEditor(folder, path, ctx, source, line); },
  };
  // The picker appears on the computer running Lair and is invisible to remote users.
  const choose: MenuItem[] = remoteGuestWindow() ? [] : [{ label: menuText('contextMenu.files.chooseApp'), run: () => { void openWith(folder, path, CHOOSE_EDITOR, source); } }];
  const installed: MenuItem[] = editors && editors.length
    ? editors.map(editor => ({
      label: editorLabel(editor),
      run: () => { primeEditors(); localStorage.setItem(EDITOR_KEY, editor.id); void openWith(folder, path, editor, source, line?.()); },
    }))
    : [pick];
  // Separate installed editors and the app picker with a divider. Without the picker only one group remains.
  const submenu: MenuItem[][] = [installed, choose];
  return { label: where(menuText('contextMenu.files.openWith')), disabled: blocked, submenu };
}

/** Three shared groups, omitting empty ones. */
export function fileMenuGroups(spec: FileMenuSpec): MenuGroup[] {
  const keys = spec.keys === true;
  const shortcut = (id: FileKeyId): { shortcut?: string } => { const label = keys ? keyLabel(id) : undefined; return label ? { shortcut: label } : {}; };
  const open = spec.open;

  const first: MenuGroup = [];
  if (spec.preview) first.push({ label: commonText('common.open'), ...(keys ? { shortcut: 'Enter' } : {}), disabled: spec.preview.block, run: spec.preview.run });
  if (open) {
    first.push({
      label: where(menuText('contextMenu.files.openDefault')), ...shortcut('openDefault'), disabled: editorBlocked(),
      run: () => { void openWith(open.folder, open.path, DEFAULT_EDITOR, open.source); },
    });
    first.push(openWithItem(open));
    first.push({ ...revealItem(open.folder, open.path, open.source), ...shortcut('reveal') });
  }
  const cwd = terminalFolder(spec);
  if (cwd) first.push(terminalItem(cwd));

  const second: MenuGroup = [];
  if (spec.attach) second.push({ label: menuText('contextMenu.files.attach'), disabled: spec.attach.block, run: spec.attach.run });
  const abs = spec.abs;
  if (abs) second.push({ label: menuText('contextMenu.files.copyPath'), ...shortcut('copyPath'), run: () => copyText(abs) });
  const rel = spec.rel;
  if (rel) second.push({ label: menuText('contextMenu.files.copyRelative'), ...shortcut('copyRelative'), run: () => copyText(rel) });
  const name = spec.name;
  if (name) second.push({ label: menuText('contextMenu.files.copyName'), run: () => copyText(name) });
  if (spec.jump) second.push({ label: menuText('contextMenu.files.gotoMessage'), run: spec.jump });
  // Omit the add action in remote guest windows that hide favorites.
  if (spec.favorite && !spec.dir && !favoritesHidden()) second.push(favoriteMenuItem(spec.favorite.sessionId, spec.favorite.path));

  const third: MenuGroup = [];
  if (spec.rename) third.push({ label: `${commonText('common.rename')}…`, ...shortcut('rename'), disabled: spec.rename.block, run: spec.rename.run });
  if (spec.trash) third.push({ label: menuText('contextMenu.files.trash'), ...shortcut('trash'), danger: true, disabled: spec.trash.block, run: spec.trash.run });

  return [first, second, third].filter(group => group.length > 0);
}

// ---- Row keyboard handling ----

/** Current action for this key. Return undefined without consuming unavailable or disabled keys. */
function keyAction(spec: FileMenuSpec, id: FileKeyId): (() => void) | undefined {
  const open = spec.open;
  switch (id) {
    case 'openDefault': return open ? () => { void openWith(open.folder, open.path, DEFAULT_EDITOR, open.source); } : undefined;
    case 'reveal': return open ? () => { revealFile(open.folder, open.path, open.source); } : undefined;
    case 'copyPath': { const abs = spec.abs; return abs ? () => copyText(abs) : undefined; }
    case 'copyRelative': { const rel = spec.rel; return rel ? () => copyText(rel) : undefined; }
    case 'rename': return spec.rename && !spec.rename.block ? spec.rename.run : undefined;
    case 'trash': return spec.trash && !spec.trash.block ? spec.trash.run : undefined;
  }
}

/**
 * Shared keydown handler for file row primary buttons. Require focus on the row itself (event.target equals the handler element or delegated rowTarget).
 * Call preventDefault on handled keys so the global handler in keybindings.ts skips them.
 * Consume F2 even when rename is unavailable (missing or disabled spec) to prevent triggering global conversation rename.
 */
export function onFileRowKey(event: KeyboardEvent, spec: FileMenuSpec | null, rowTarget?: EventTarget | null): void {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.target !== (rowTarget ?? event.currentTarget)) return;
  const id = keyIdOf(event);
  if (!id) return;
  if (id === 'rename') {
    event.preventDefault();
    if (spec) keyAction(spec, id)?.();
    return;
  }
  const action = spec ? keyAction(spec, id) : undefined;
  if (!action) return;
  event.preventDefault();
  action();
}
