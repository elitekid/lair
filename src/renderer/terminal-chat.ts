// Transfer selected text or recent terminal output to chat only on explicit button clicks.
// Chat has read-only access and cannot write to the terminal.
import { engineDisplayName } from './engine-label.js';
import { attachBlocked, createSessionFor, focusComposer, syncComposer } from './composer.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { ATTACHMENTS_PER_REQUEST } from '../shared/session-run.js';
import { toast } from './modals.js';
import { app, chatPaneFor, drafts, executionBlock, focusPane, paneSession, refreshAllAndWait, scheduleRender, sessionBlock, isNoFolderPathShape, newChatText, setNewChatText, setPaneDestNoFolder, setPaneDestPath, setAttachmentBusy, type Pane } from './state.js';
import { recentOutput, terminalSelection, terminalTitle, type TerminalState } from './terminal.js';
import { basename, messageOf } from './util.js';
import type { MenuItem } from './context-menu.js';

/** Composer selection limit. Keep only the tail on overflow. */
const SELECTION_LIMIT = 20_000;
/** Recent output line count matching ChatGPT desktop Work with Apps. */
const OUTPUT_LINES = 200;

function shellName(state: TerminalState): string {
  return state.engine ? panesText('panes.terminal.engineName', { engine: engineDisplayName(state.engine) }) : state.shellLabel || panesText('panes.terminal.shell');
}

function terminalLabel(state: TerminalState): string {
  return `${shellName(state)} · ${basename(state.cwd) || state.cwd}`;
}

function joinDraft(current: string, block: string): string {
  return current.trim() ? `${current.replace(/\s+$/, '')}\n\n${block}` : block;
}

/**
 * Append the terminal selection to the last selected chat pane's draft and switch there without sending.
 * If no chat pane exists, split off a new adjacent chat in the terminal folder.
 */
export function sendSelectionToChat(pane: Pane) {
  const state = pane.terminal;
  let text = state ? terminalSelection(state).replace(/\s+$/, '') : '';
  if (!state || !text.trim()) { toast(panesText('panes.terminal.pickFirst'), 3000); return; }
  let cut = '';
  if (text.length > SELECTION_LIMIT) {
    const kept = text.slice(-SELECTION_LIMIT).replace(/^[\uDC00-\uDFFF]/, '');
    cut = ` (${panesText('panes.terminal.cut', { n: text.length - kept.length })})`;
    text = kept;
  }
  // Use a longer fence when the selection contains code fences.
  const fence = text.includes('```') ? '~~~~' : '```';
  const block = `${panesText('panes.terminal.selected', { label: terminalLabel(state), cut })}\n${fence}text\n${text}\n${fence}\n`;
  const existed = new Set(app.panes.map(item => item.id));
  const target = chatPaneFor(pane);
  if (!target) return;
  const created = !existed.has(target.id);
  const session = paneSession(target);
  if (session) {
    const current = drafts.get(session.id);
    if (!current) { toast(panesText('panes.terminal.inputNotLoaded'), 3000); return; }
    drafts.edit(session.id, joinDraft(current.text, block));
  } else if (target.showingNew) {
    // Set only the new split pane's working directory to the terminal folder. Its pinned destination preserves its existing association.
    // For a neutral source folder from a folderless chat, use a folderless destination without saving that path on the new pane.
    if (created) { if (isNoFolderPathShape(state.cwd)) setPaneDestNoFolder(target); else setPaneDestPath(target, state.cwd); }
    setNewChatText(joinDraft(newChatText(target), block), target);
  } else {
    toast(panesText('panes.terminal.chatNotLoaded'), 3000);
    return;
  }
  focusPane(target);
  syncComposer();
  scheduleRender();
  requestAnimationFrame(() => focusComposer());
}

/**
 * Selecting an open terminal pane in the plus submenu attaches its recent output to this request.
 * Dim unavailable entries with the caller's disabled reason.
 */
export function terminalOutputMenuItem(label: string, unavailable: string | undefined): MenuItem {
  const target = app.panes.find(pane => pane.id === app.focusedId);
  const terminals = app.panes.filter(pane => pane.terminal?.term).map(pane => pane.terminal!);
  if (unavailable || !target || target.terminal || !terminals.length) return { label, icon: 'terminal-window', disabled: unavailable || panesText('panes.terminal.noPane') };
  return {
    label,
    icon: 'terminal-window',
    submenuHint: panesText('panes.terminal.menuHead', { n: OUTPUT_LINES }),
    submenu: terminals.map(state => {
      const title = state.engine ? '' : terminalTitle(state);
      return {
        label: terminalLabel(state),
        icon: 'terminal-window',
        shortcut: title && title !== basename(state.cwd) ? title : undefined,
        run: () => { void attachOutput(target, state); },
      };
    }),
  };
}

/** List open terminal panes for @ suggestions from cached UI state only. Use the same terminalLabel as the plus menu. */
export function mentionTerminals(): Array<{ id: string; label: string; running: boolean; lastOutputAt: number | null }> {
  return app.panes.filter(pane => pane.terminal?.term).map(pane => {
    const state = pane.terminal!;
    return { id: state.id, label: terminalLabel(state), running: state.status === 'running', lastOutputAt: state.lastOutputAt ?? null };
  });
}

/**
 * Strip invalid filename characters from `base · time`, truncate to 140 characters and append the extension.
 * Use only .txt or .md as required by attachText. Shared by terminal output, @ notes and change attachments.
 */
export function attachFileName(base: string, ext: '.txt' | '.md' = '.txt'): string {
  const now = new Date();
  const stamp = `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
  return `${base} · ${stamp}`.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').slice(0, 140) + ext;
}

/** Build one named text attachment from recent output. Notify and return null if empty. */
function outputFile(state: TerminalState): { name: string; text: string } | null {
  const text = recentOutput(state, OUTPUT_LINES);
  if (!text.trim()) { toast(panesText('panes.terminal.noOutput'), 3000); return null; }
  return { name: attachFileName(`${panesText('panes.terminal.attachName')} · ${terminalLabel(state)}`), text: `${text}\n` };
}

/** Prepare output for the terminal ID selected via @. Notify and return null if closed meanwhile or empty. The caller attaches it. */
export function terminalAttachment(terminalId: string): { name: string; text: string } | null {
  const state = app.panes.find(pane => pane.terminal?.id === terminalId)?.terminal;
  if (!state) { toast(panesText('panes.terminal.noOutput'), 3000); return null; }
  return outputFile(state);
}

async function attachOutput(target: Pane, state: TerminalState) {
  const file = outputFile(state);
  if (file) await attachPaneText(target, file.name, file.text);
}

/** Attach text as name to the target pane's chat, creating the chat first for a new pane. Report blocks and failures here. */
export async function attachPaneText(target: Pane, name: string, text: string) {
  if (attachBlocked(target)) {
    toast(executionBlock() || sessionBlock(target) || panesText('panes.terminal.cantAttach', { max: ATTACHMENTS_PER_REQUEST }), 4000);
    return;
  }
  let session = paneSession(target);
  if (!session && target.showingNew) session = await createSessionFor(target);
  if (!session) return;
  const id = session.id;
  setAttachmentBusy(id, true);
  scheduleRender();
  try {
    await window.lair.attachText(id, name, text);
    await refreshAllAndWait();
  } catch (reason) {
    toast(panesText('panes.terminal.attachFailed', { reason: messageOf(reason) }), 6000);
  } finally {
    setAttachmentBusy(id, false);
    scheduleRender();
  }
}
