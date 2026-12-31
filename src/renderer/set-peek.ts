import { t } from '../shared/i18n/panes.js';
import { t as common } from '../shared/i18n/common.js';
import { closeContextMenuIn, isContextMenuOpen, openContextMenuFor, registerContextMenu } from './context-menu.js';
import { preferSetOnClick } from './experiments.js';
import { icon } from './icon-render.js';
import { MODALS, toast } from './modals.js';
import { currentSetId, heldInOtherSet, onSetsChange, revealInOtherSet } from './pane-sets.js';
import { app, beginNewPeek, beginPeek, beginShellPeek, endPeek, focusedPane, focusPane, growPane, hasNewChatInput, newChatInput, onLayoutChanged, openSession, paneShowing, paneTargetSession, peekPane, placeNewChatInput, placeShellTerminal, placeTerminalSession, scheduleRender, type Pane, type PeekControls } from './state.js';
import { shellEnded } from './shell-terminals.js';
import { terminalTitle, type TerminalState } from './terminal.js';
import { setPeekBack } from './session-history.js';
import { node } from './util.js';

const widthKey = 'lair.setPeek.width';

export type PeekMode = 'sidebar' | 'attention' | 'open';
type PaneHosts = { paneHost: (pane: Pane) => HTMLElement; forgetPaneView: (pane: Pane) => void };
type PeekStart = {
  title: string;
  begin(controls: PeekControls): Pane;
  /** Mode for previewing the chat that continues this one. */
  followMode: PeekMode;
  keepOnBlur?: boolean;
  full?: boolean;
};

/** Preview an unsent new chat without touching the set. A set with one pane opens it full size. */
export function openNewPeek(open: Parameters<typeof beginNewPeek>[0], hosts: PaneHosts): boolean {
  if (!currentSetId()) return false;
  // renderPane replaces the empty title with the new chat or temporary chat label.
  showPeek({ title: '', begin: controls => beginNewPeek(open, controls), followMode: 'attention', full: app.panes.length < 2 }, hosts);
  return true;
}

/** Preview a shell terminal. Closing the preview leaves the shell running. As in other terminal previews, outside clicks keep it. */
export function openShellPeek(terminal: TerminalState, hosts: PaneHosts): boolean {
  if (!currentSetId()) return false;
  showPeek({ title: terminalTitle(terminal), begin: controls => beginShellPeek(terminal, controls), followMode: 'open', keepOnBlur: true, full: app.panes.length < 2 }, hosts);
  return true;
}

export function openSetPeek(sessionId: string, mode: PeekMode, paneHost: (pane: Pane) => HTMLElement, forgetPaneView: (pane: Pane) => void, keepOnBlur = false): boolean {
  const fromSidebar = mode === 'sidebar';
  const heldElsewhere = fromSidebar && heldInOtherSet(sessionId);
  if (peekPane && paneTargetSession(peekPane) === sessionId) return true;
  if (heldElsewhere && preferSetOnClick()) return false;
  if (mode !== 'attention' && (app.panes.length < 2 || !currentSetId())) return false;
  if (paneShowing(sessionId)) return false;
  const summary = app.snapshot?.sessions.find(item => item.id === sessionId);
  if (!summary) return false;
  // Switch to the set holding an engine terminal. Taking it for preview would remove that set's pane.
  if (summary.terminal && (heldElsewhere || heldInOtherSet(sessionId))) return false;

  // Open only unaffiliated conversations explicitly selected in the sidebar in empty panes. Starting an attachment already creates a conversation.
  if (fromSidebar && !heldElsewhere) {
    const empty = app.panes.filter(pane => pane.showingNew && !pane.terminal && !pane.sessionId && !hasNewChatInput(pane));
    const target = empty.find(pane => pane.id === app.focusedId) ?? empty[0];
    if (target) {
      if (summary.terminal) placeTerminalSession(sessionId, target);
      else openSession(sessionId, target, 'human');
      return true;
    }
  }

  showPeek({ title: summary.title, begin: controls => beginPeek(summary, controls), followMode: mode === 'attention' ? 'attention' : 'open', keepOnBlur }, { paneHost, forgetPaneView });
  return true;
}

function showPeek({ title: initialTitle, begin, followMode, keepOnBlur = false, full: startFull = false }: PeekStart, { paneHost, forgetPaneView }: PaneHosts): void {
  const main = document.getElementById('main')!;
  const input = document.getElementById('input-area')!;
  const existing = peekPane && input.closest<HTMLElement>('.set-peek-layer');
  peekPane?.peek.close(true);
  const layer = existing ?? node('div', 'set-peek-layer');
  const drawer = existing?.querySelector<HTMLElement>('.set-peek') ?? node('aside', 'set-peek');
  const space = (existing && main.querySelector<HTMLElement>(':scope > .set-peek-space')) ?? node('div', 'set-peek-space');
  if (!existing) {
    main.querySelector('.set-peek-layer.is-closing')?.remove();
    space.style.flex = '0 0 ' + input.getBoundingClientRect().height + 'px';
    space.style.margin = getComputedStyle(input).margin;
    input.before(space);
    layer.append(drawer);
  }
  const grip = node('div', 'set-peek-grip');
  const header = node('div', 'set-peek-header');
  const title = node('strong', 'pane-title', initialTitle);
  title.title = initialTitle;
  const add = node('button', 'set-peek-action');
  const full = node('button', 'set-peek-action', t('panes.peek.full'));
  const close = node('button', 'icon-btn');
  close.title = common('common.close') + ' (Esc)';
  close.setAttribute('aria-label', close.title);
  close.innerHTML = icon('x', 14);
  header.append(node('span', 'set-peek-label', t('panes.peek.label')), title);
  header.append(add, full, close);
  drawer.setAttribute('aria-label', t('panes.peek.label'));
  const isFull = () => layer.classList.contains('is-full');
  let inSet: boolean | undefined;
  const pane = begin({
    keepOnBlur,
    close: hide, expand, insert, updateAction, full: isFull,
    follow(id) { openSetPeek(id, followMode, paneHost, forgetPaneView); },
    rename(value) {
      if (title.title !== value) title.textContent = title.title = value;
    },
    resize(width) {
      drawer.style.width = width + 'px';
      saveWidth();
    },
    size: () => ({ full: isFull(), width: drawer.offsetWidth }),
  });
  // A new chat gets its ID on the first send, so read it each time. endPeek clears terminal, so remember that here.
  const terminal = Boolean(pane.terminal);
  const shell = pane.terminal && !pane.terminal.sessionId ? pane.terminal : undefined;
  const currentId = () => paneTargetSession(pane) || undefined;
  const held = () => { const id = currentId(); return id !== undefined && heldInOtherSet(id); };
  const shownInSet = () => { const id = currentId(); return id !== undefined && Boolean(paneShowing(id)); };
  const host = paneHost(pane);
  if (existing) {
    host.classList.add('set-peek-swapped');
    title.classList.add('set-peek-swapped');
  }
  drawer.replaceChildren(grip, header, host, input);
  if (!existing) main.append(layer);
  const controller = new AbortController();
  const { signal } = controller;
  const unsubscribe = onSetsChange(updateAction);
  const stopLayout = onLayoutChanged(() => {
    // Preserve drawer input if automatic placement opens the same conversation behind it. Prevent only duplicate insertion.
    const shown = shownInSet();
    if (add.disabled === shown) return;
    add.disabled = shown;
    if (shown) closeContextMenuIn(header);
  });
  const replaceable = (target: Pane) => !target.terminal && !(target.showingNew && target.newText?.trim());
  const stopMenu = registerContextMenu({
    selector: '.set-peek-header',
    build: () => add.disabled ? null : held() ? [[{ label: t('panes.peek.move'), run: reveal }]] : [
      [{ label: t('panes.peek.new'), run: () => { insert(); } }],
      app.panes.flatMap((candidate, i) => !replaceable(candidate) ? [] : [{
        label: t('panes.peek.replace', { n: i + 1 }), run: () => { insert(candidate); },
      }]),
    ],
  });
  function hide(switching = false) {
    if (signal.aborted) return;
    controller.abort();
    unsubscribe?.();
    setPeekBack();
    stopMenu?.();
    stopLayout?.();
    closeContextMenuIn(drawer);
    forgetPaneView(pane);
    if (!switching) {
      // Restore input and focus immediately. Keep the closing drawer visual only.
      layer.inert = true;
      layer.classList.add('is-closing');
      space.replaceWith(input);
      drawer.append(space);
    }
    endPeek(pane);
    if (switching) return;
    // Settings hide the workspace with content-visibility. Nothing slides there, and asking the drawer for its
    // animations under it can stop the window on a Chromium style check.
    const covered = document.getElementById('workspace')!.style.contentVisibility === 'hidden';
    const slide = covered ? undefined : drawer.getAnimations().find(a => a instanceof CSSTransition && a.transitionProperty === 'transform');
    if (slide) void slide.finished.then(() => layer.remove(), () => layer.remove());
    else layer.remove();
  }
  setPeekBack(hide);
  close.onclick = () => hide();
  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || isContextMenuOpen()) return;
    // When the delegation list is open, the shared popover closes it first and restores focus to progress.
    if (drawer.querySelector('.pane-deleg .ds-list.is-open')) return;
    const active = document.activeElement;
    if (active?.closest('.right-split-panel, #settings-panel') &&
      (active.matches('input, textarea') || active.closest('.xterm') || (active instanceof HTMLElement && active.isContentEditable))) return;
    // In login terminal previews, pass internal Esc to the terminal's login menus. Close via the close button or Esc with outside focus.
    if (keepOnBlur && document.activeElement?.closest('.xterm') && drawer.contains(document.activeElement)) return;
    // Window capture runs before the document handlers of the enlarged view and of settings, which cover the preview.
    // Closing visuals never block the next Esc.
    if (document.fullscreenElement || document.querySelector(`${MODALS}, dialog[open], .lightbox:not(.is-closing), .rsplit-focus, #settings-panel:not(.hidden)`)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    hide();
  }, { capture: true, signal });
  // Consider only the underlying pane body immediately beneath the overlay for focus transfer.
  let outside: { down: PointerEvent; behind: Element } | undefined;
  document.addEventListener('pointerdown', event => {
    outside = undefined;
    if (keepOnBlur || event.button !== 0 || event.target !== layer) return;
    const behind = document.elementsFromPoint(event.clientX, event.clientY)[1];
    if (!behind?.closest('.pane-host') || behind.closest('[data-role="pane-bar"]')) return;
    outside = { down: event, behind };
  }, { capture: true, signal });
  document.addEventListener('pointerup', event => {
    if (outside?.down.pointerId !== event.pointerId) return;
    const { down, behind } = outside;
    outside = undefined;
    if (Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) >= 4 || window.getSelection()?.isCollapsed === false) return;
    const host = behind.closest('.pane-host');
    const target = host && app.panes.find(candidate => candidate.host === host);
    if (!target) return;
    // Activate suggestions only on press and release in the same row. Never synthesize clicks on files or other buttons.
    const row = !down.shiftKey && !event.shiftKey && behind.closest<HTMLButtonElement>('.next-suggestion-row');
    const suggest = row && event.target === layer && row.contains(document.elementsFromPoint(event.clientX, event.clientY)[1] ?? null);
    focusPane(target);
    if (suggest) row.click();
  }, { capture: true, signal });
  window.addEventListener('pagehide', () => hide(), { signal });

  function reveal() {
    const id = currentId();
    if (id !== undefined) revealInOtherSet(id, 'human');
  }
  function insert(target?: Pane): boolean {
    if (signal.aborted || (target && (!app.panes.includes(target) || !replaceable(target)))) return false;
    if (shell) {
      if (shellEnded(shell)) return false;
      if (!target && growPane({ carry: false }) !== 'ok') { toast(t('panes.peek.short')); return false; }
      hide();
      return placeShellTerminal(shell, target ?? focusedPane());
    }
    const sessionId = currentId();
    // While the first send creates the chat, wait for its ID instead of moving text that is already on its way.
    if (sessionId === undefined ? app.creating : !app.snapshot?.sessions.some(item => item.id === sessionId) || shownInSet() || held()) return false;
    if (!target && growPane({ carry: false }) !== 'ok') {
      toast(t('panes.peek.short'));
      return false;
    }
    // Before the first send, move the written input itself into the set pane.
    const input = sessionId === undefined ? newChatInput(pane) : undefined;
    hide();
    if (input) return placeNewChatInput(target ?? focusedPane(), input);
    // Reattach the engine terminal pane to the shell detached by preview without closing and reopening it.
    if (terminal) return placeTerminalSession(sessionId!, target ?? focusedPane()) !== null;
    return openSession(sessionId!, target ?? focusedPane(), 'human').sessionId === sessionId;
  }
  function updateAction() {
    const elsewhere = held();
    if (elsewhere === inSet) return;
    if (inSet !== undefined) closeContextMenuIn(drawer);
    inSet = elsewhere;
    if (elsewhere) {
      add.textContent = t('panes.peek.move');
      add.removeAttribute('aria-haspopup');
      add.onclick = reveal;
    } else {
      add.textContent = t('panes.peek.add') + ' ▾';
      add.setAttribute('aria-haspopup', 'menu');
      add.onclick = () => openContextMenuFor(header, add);
    }
  }
  updateAction();
  function expand() {
    layer.classList.add('is-full');
    full.textContent = t('panes.peek.back');
    full.onclick = () => hide();
    scheduleRender();
  }
  if (startFull || isFull()) expand();
  else full.onclick = expand;

  if (!existing) {
    try {
      const width = Number(localStorage.getItem(widthKey));
      if (width > 0) drawer.style.width = width + 'px';
    } catch { /* Use default width when storage is unavailable. */ }
  }
  grip.onpointerdown = event => {
    if (event.button !== 0) return;
    event.preventDefault();
    grip.setPointerCapture(event.pointerId);
    const start = event.clientX;
    const width = drawer.getBoundingClientRect().width;
    grip.onpointermove = move => { drawer.style.width = Math.max(0, width + move.clientX - start) + 'px'; };
  };
  grip.onlostpointercapture = () => {
    grip.onpointermove = null;
    if (!signal.aborted) saveWidth();
  };
  function saveWidth() {
    try { localStorage.setItem(widthKey, String(drawer.offsetWidth)); } catch { /* Apply this time only. */ }
  }
}
