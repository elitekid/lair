// Supply context menu items for the terminal pane body.
// Register only terminal: true with context-menu.ts. Let mouse-reporting applications such as vim or tmux receive right-clicks without opening menus.
// Build synchronously from pane and xterm memory only without IPC, disk or await. Read the clipboard on activation in run.
import { registerContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { copyText } from './context-menu-actions.js';
import { toast } from './modals.js';
import { narrowHint } from './pane-tree.js';
import { keyOf } from './keys.js';
import { app, closePane, peekPane, sessionPanes, splitPane, splitVertically, type Pane } from './state.js';
import { openTerminalSearch } from './terminal.js';
import { sendSelectionToChat } from './terminal-chat.js';
import { messageOf } from './util.js';
import { inputBlockReason, inputOpen } from './view-only.js';
import { t as terminalText } from '../shared/i18n/context-menu-terminal.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { t as miscText } from '../shared/i18n/work-misc.js';

/** Paste clipboard text using only term.paste so xterm honors bracketed paste without sending Enter. */
async function pasteFromClipboard(pane: Pane): Promise<void> {
  const term = pane.terminal?.term;
  if (!term) return;
  let text: string;
  try {
    text = await navigator.clipboard.readText();
  } catch (reason) {
    toast(terminalText('contextMenu.terminal.pasteFailed', { reason: messageOf(reason) }), 6000);
    term.focus();
    return;
  }
  if (!text) { toast(terminalText('contextMenu.terminal.pasteEmpty'), 3000); term.focus(); return; }
  if (pane.terminal?.term !== term || pane.terminal?.disposed) return;
  term.focus();
  term.paste(text);
}

function terminalGroups(el: Element): MenuGroup[] | null {
  const id = el.closest<HTMLElement>('[data-pane-id]')?.dataset.paneId;
  const pane: Pane | undefined = id ? sessionPanes().find(item => item.id === id) : undefined;
  const state = pane?.terminal;
  const term = state?.term;
  if (!pane || !state || !term) return null;
  // Mouse-reporting applications such as vim or tmux receive right-clicks directly.
  if (term.modes.mouseTrackingMode !== 'none') return null;
  const selected = term.hasSelection();

  const clip: MenuGroup = [];
  if (selected) clip.push({ label: commonText('common.copy'), run: () => { copyText(term.getSelection()); term.focus(); } });
  const pasteWhy = !inputOpen() ? (inputBlockReason() || undefined) : state.status !== 'running' ? terminalText('contextMenu.terminal.notRunning') : undefined;
  clip.push({ label: terminalText('contextMenu.terminal.paste'), disabled: pasteWhy, run: () => { void pasteFromClipboard(pane); } });
  clip.push({ label: terminalText('contextMenu.terminal.selectAll'), run: () => { term.selectAll(); term.focus(); } });
  clip.push({ label: terminalText('contextMenu.terminal.clear'), run: () => { term.clear(); term.focus(); } });

  const chat: MenuGroup = [];
  if (selected) chat.push({ label: panesText('panes.host.toChat'), run: () => sendSelectionToChat(pane) });
  chat.push({ label: miscText('workMisc.terminal.search'), shortcut: keyOf('find-in-chat') || undefined, run: () => openTerminalSearch(state, 'open') });

  // Share pane header actions and restrictions with context-menu-lists.ts. Terminal panes can always close.
  const narrow = app.display.narrow ? narrowHint() : undefined;
  // A preview is not a set pane, so it cannot be split.
  const layout: MenuItem[] = [
    ...(pane === peekPane ? [] : [
      { label: panesText('panes.host.splitH'), disabled: narrow, run: () => splitPane(pane.id, 'h') },
      { label: panesText('panes.host.splitV'), run: () => splitVertically(pane) },
    ]),
    { label: panesText('panes.host.close'), run: () => closePane(pane) },
  ];
  return [clip, chat, layout];
}

export function wireTerminalContextMenus(): void {
  // Target .xterm inside .terminal-body. Shared filters exclude completion and search inputs outside .xterm. Skip mobile long presses.
  registerContextMenu({ selector: '.terminal-body', terminal: true, build: el => terminalGroups(el) });
}
