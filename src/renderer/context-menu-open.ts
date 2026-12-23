// File menu helpers for opening, copying and terminal actions moved from context-menu-actions.ts. Avoid heavy UI imports such as the composer
// so the file tree, library and shared file-menu.ts can use these without cycles. context-menu-actions.ts re-exports them unchanged.
import { closeContextMenu, isContextMenuOpen, openContextMenu, type MenuContext, type MenuItem } from './context-menu.js';
import { EDITOR_KEY, editorLabel } from './external-editor.js';
import { editorBlocked, openWith, where, type Source } from './file-open-actions.js';
import { toast } from './modals.js';
import { openShellTerminal } from './state.js';
import { messageOf } from './util.js';
import { inputBlockReason, remoteGuestWindow } from './view-only.js';
import type { ExternalEditor } from '../shared/contracts.js';
import { t as changesText } from '../shared/i18n/changes.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as contextText } from '../shared/i18n/context-menu.js';

export function copyText(text: string): void {
  void window.lair.copyText(text).then(() => toast(commonText('common.copied'), 2000), () => toast(commonText('common.copyFailed'), 3500));
}

/** On external editor action, fetch editors and reopen the list menu in place. Keep IPC out of build. */
export function editorItem(folder: string, path: string, source?: Source, line?: () => number | undefined): MenuItem {
  return {
    label: where(contextText('contextMenu.act.editor')),
    disabled: editorBlocked(),
    run: (ctx: MenuContext) => { void pickEditor(folder, path, ctx, source, line); },
  };
}

/** Editor list request ID and cancellation function. Repeated clicks discard the previous temporary menu, timer and late response. */
let editorPickTurn = 0;
let cancelEditorPick: (() => void) | null = null;
const HINT_AFTER_MS = 250;

export async function pickEditor(folder: string, path: string, ctx: MenuContext, source?: Source, line?: () => number | undefined) {
  cancelEditorPick?.();
  const turn = ++editorPickTurn;
  /** Track loading menu visibility, replacement with results (closing then is not cancellation) and user dismissal. */
  let hinting = false;
  let swapping = false;
  let dismissed = false;
  const stale = () => turn !== editorPickTurn || dismissed;
  // Yield display rights if the user opens another menu, confirmation or sheet while waiting. Never dismiss or cover it.
  const othersOpen = () => (isContextMenuOpen() && !hinting) || Boolean(document.querySelector('.modal-overlay, .folder-picker-overlay'));
  const closeHint = () => {
    if (!hinting) return;
    swapping = true;
    try { closeContextMenu(); } finally { swapping = false; }
  };
  // After 250 ms without results, show a single disabled row at the click location.
  const timer = setTimeout(() => {
    if (stale() || !ctx.target.isConnected) return;
    if (othersOpen()) { dismissed = true; return; }
    const wait = contextText('contextMenu.editor.loading');
    hinting = true;
    const opened = openContextMenu([[{ label: wait, disabled: wait }]], { x: ctx.x, y: ctx.y }, {
      source: ctx.source, target: ctx.target,
      onClose: () => { hinting = false; if (!swapping) dismissed = true; },
    });
    if (!opened) hinting = false;
  }, HINT_AFTER_MS);
  const cancel = () => { clearTimeout(timer); dismissed = true; closeHint(); };
  cancelEditorPick = cancel;
  const settle = () => { clearTimeout(timer); if (cancelEditorPick === cancel) cancelEditorPick = null; };
  let editors: ExternalEditor[];
  try { editors = await window.lair.editors(); }
  catch (reason) {
    settle();
    if (stale()) return;
    closeHint();
    toast(changesText('changes.editor.listError', { reason: messageOf(reason) }), 5000);
    return;
  }
  settle();
  if (stale()) return;
  if (othersOpen()) return;
  editors = editors.filter(editor => editor.id !== 'reveal');
  if (!editors.length) { closeHint(); toast(changesText(remoteGuestWindow() ? 'changes.editor.remoteHostNone' : 'changes.editor.none'), 4000); return; }
  const last = localStorage.getItem(EDITOR_KEY);
  editors.sort((a, b) => Number(b.id === last) - Number(a.id === last));
  const items: MenuItem[] = editors.map(editor => ({
    label: editorLabel(editor),
    run: () => { localStorage.setItem(EDITOR_KEY, editor.id); void openWith(folder, path, editor, source, line?.()); },
  }));
  // Skip opening if the target disappeared while waiting for the list.
  if (!ctx.target.isConnected) { closeHint(); return; }
  closeHint();
  openContextMenu([items], { x: ctx.x, y: ctx.y }, { source: ctx.source, target: ctx.target });
}

/** Open a terminal in that folder via openShellTerminal, which handles narrow screen and pane limit messages. */
export function terminalItem(folder: string): MenuItem {
  return {
    label: where(contextText('contextMenu.act.terminal')),
    disabled: undefined,
    run: () => openShellTerminal(undefined, { cwd: folder }),
  };
}
