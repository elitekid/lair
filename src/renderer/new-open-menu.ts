// Share new-item menu entries between the header plus button and empty panes (.pane-placeholder).
// Lock the target pane at menu opening and recheck its existence immediately before execution.
import { ENGINE_LABELS } from '../shared/contracts.js';
import { t as convoText } from '../shared/i18n/convo.js';
import { focusComposer } from './composer.js';
import { closeContextMenu, openContextMenu, registerContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { openEngineImport } from './engine-import.js';
import { issuesAvailable, openIssuePicker } from './github-issues.js';
import { KEYS } from './keys.js';
import { toast } from './modals.js';
import { folderMissing } from './projects.js';
import { remoteTempOpen } from './remote-secrets.js';
import { app, focusPane, isFocusedPane, livePane, openEngineTerminal, openingDest, openNewChat, openShellTerminal, peekPane, sessionPanes, showNewChat, temporaryChatBlock, type Pane } from './state.js';
import { inputBlockReason, inputOpen, onInputOpenChange } from './view-only.js';

/** Current header or empty pane button menu, or null. */
let current: { anchor: HTMLElement; pane: Pane } | null = null;

/** Use the header plus items with the target pane's folder. */
export function newOpenGroups(pane: Pane, anchor: HTMLElement): MenuItem[][] {
  // Do nothing if the pane closed after the menu opened.
  const onPane = (run: () => void) => () => { if (!livePane(pane)) return; run(); };
  const basics: MenuItem[] = [{ label: convoText('convo.newMenu.chat'), icon: 'plus', shortcut: KEYS.newChat || undefined, run: onPane(() => { openNewChat(); focusComposer(); }) },
    // Only this item turns the target pane itself into a new chat. A preview is not a set pane, so it has no such item.
    ...(pane === peekPane ? [] : [{ label: convoText('convo.newMenu.chatHere'), icon: 'chat-circle' as const, run: onPane(() => { showNewChat(pane); focusComposer(); }) }])];
  // Temporary conversations leave no history. Disable for Grok and show the reason on the item.
  // Omit temporary creation in read-only mode, older connections and phones where unavailable.
  // Show the same options locally and on remote connections supporting temporary views.
  if (remoteTempOpen()) {
    const temporary: MenuItem = { label: convoText('convo.newMenu.temporary'), icon: 'circle', run: onPane(() => { openNewChat(true); focusComposer(); }) };
    if (temporaryChatBlock()) temporary.disabled = convoText('convo.newMenu.temporaryBlocked', { engine: ENGINE_LABELS.grok });
    else {
      temporary.shortcut = convoText('convo.newMenu.temporaryNote');
      if (window.lair.remote.mode === 'remote') temporary.hint = convoText('convo.newMenu.temporaryNoteRemote');
    }
    basics.push(temporary);
  }
  // Hosts reject terminal actions in remote read-only mode. Recheck on every opening and disable with a reason.
  const viewOnly = !inputOpen();
  const lockReason = (reason?: string) => (viewOnly ? inputBlockReason() || reason : reason) || undefined;
  // Recheck permissions at click time in case they changed while open.
  const guardInput = (run: () => void) => onPane(() => {
    if (!inputOpen()) { toast(inputBlockReason()); return; }
    run();
  });
  const terminals: MenuItem[] = [{ label: convoText('convo.newMenu.shell'), icon: 'terminal-window', shortcut: KEYS.terminal || undefined, disabled: lockReason(), run: guardInput(() => openShellTerminal(pane)) }];
  // Offer starting from project issues only when the current destination is a project.
  const issueDest = openingDest();
  const issueGithub = issuesAvailable() && Boolean(issueDest?.projectId);
  if (issueDest?.path && issueGithub) {
    const issuePath = issueDest.path;
    terminals.push({
      label: convoText('convo.newMenu.issue'),
      icon: 'tag',
      disabled: folderMissing(issuePath) ? convoText('convo.newMenu.folderMissing') : undefined,
      run: onPane(() => {
        // Focus the target pane first since the picker continues in the focused chat when its folder matches.
        if (!isFocusedPane(pane)) focusPane(pane);
        openIssuePicker(issuePath, anchor, issueGithub);
      }),
    });
  }
  // Disable engines requiring installation or sign-in and explain why.
  const blocked: Partial<Record<string, string>> = { missing: convoText('convo.newMenu.missing'), 'login-required': convoText('convo.newMenu.loginRequired'), checking: convoText('convo.newMenu.checking'), 'unsupported-version': convoText('convo.newMenu.unsupportedVersion') };
  for (const engine of ['claude', 'codex', 'agy', 'grok'] as const) {
    const info = app.snapshot?.engines[engine];
    terminals.push({
      label: convoText('convo.newMenu.engineTerminal', { engine: ENGINE_LABELS[engine] }),
      icon: 'terminal-window',
      disabled: lockReason(info ? blocked[info.state] : convoText('convo.newMenu.checking')),
      run: guardInput(() => { void openEngineTerminal(engine, pane, undefined, { peek: true }); }),
    });
  }
  // Continue an external terminal engine conversation as a Lair conversation.
  terminals.push({ label: convoText('convo.newMenu.importTerminal'), icon: 'clock', disabled: lockReason(), run: guardInput(() => openEngineImport(pane)) });
  return [basics, terminals];
}

/** Anchor the menu to the button. Clicking it again closes the menu. Another button closes and reopens it. */
export function toggleNewOpenMenu(anchor: HTMLElement, pane: Pane) {
  if (current) {
    const same = current.anchor === anchor;
    closeContextMenu();
    current = null;
    if (same) return;
  }
  const mine = { anchor, pane };
  const opened = openContextMenu(newOpenGroups(pane, anchor), anchor, {
    title: convoText('convo.newMenu.head'),
    onClose: () => {
      if (current === mine) current = null;
      anchor.setAttribute('aria-expanded', 'false');
    },
  });
  if (!opened) return;
  current = mine;
  anchor.setAttribute('aria-expanded', 'true');
}

// Reopen on the same pane and button after remote permission changes to refresh terminal availability. Focus the first item.
onInputOpenChange(() => {
  const open = current;
  if (!open) return;
  closeContextMenu();
  current = null;
  if (open.anchor.isConnected && livePane(open.pane)) toggleNewOpenMenu(open.anchor, open.pane);
});

// Open on right-click only in empty new conversation panes. Exclude loading and error placeholders sharing .pane-placeholder and terminal panes.
registerContextMenu({
  selector: '.pane-placeholder',
  longPress: true,
  build: (el): MenuGroup[] | null => {
    const id = el.closest<HTMLElement>('.pane-host[data-pane-id]')?.dataset.paneId;
    const pane = id ? sessionPanes().find(item => item.id === id) : undefined;
    if (!pane || !pane.showingNew || pane.terminal) return null;
    if (el.querySelector('[data-role="pane-wait"]')) return null;
    return newOpenGroups(pane, el as HTMLElement);
  },
});
