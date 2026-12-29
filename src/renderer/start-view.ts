/**
 * Startup covers the entire body below the header while first-run guidance remains incomplete
 * and displays the single-column Getting Started board (start-board.ts). Reopen the same board after completion via startup help.
 * Choosing another computer opens connection setup in place. Build this new view from settings card components.
 * Keep start-gate.ts closed during the board, connection setup and preparation. The runtime records the first-run route and guest settings store
 * the first host connection time. This module selects the view from snapshots and host lists.
 */
import type { Snapshot } from '../shared/contracts.js';
import { confirmSkip, sendSkip } from './first-run.js';
import { setInert } from './inert.js';
import { confirmDialog } from './modals.js';
import { connectBusy, connectOnStart, discardConnectInput, hostHistory, mountConnectBody, onConnectBusy, onHostsRead, startConnectDirty } from './remote-settings.js';
import { noteInSettings, settingsOpen } from './settings-view.js';
import { boardLater, boardWasOpen, forgetBoard, renderBoard, rememberBoardOpen, type BoardHooks } from './start-board.js';
import { START_GATED, wireStartGate } from './start-gate.js';
import { leaveWork } from './start-work.js';
import { termsPending } from './terms-gate.js';
import { app, refreshAllAndWait, scheduleRender, setGuidePlace } from './state.js';
import { messageOf } from './util.js';
import { inputOpen } from './view-only.js';
import { t as startText } from '../shared/i18n/start.js';

type Mode = 'pending' | 'board' | 'connect';
/** Startup decision. board covers local and remote windows and initial route selection. returned resumes remaining setup after a previous host connection. */
type Decision = 'none' | Mode | 'returned';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;
const remoteWindow = () => window.lair?.remote.mode === 'remote';

/**
 * Remote windows neither use nor wait for route, connect, returned or pending. The connecting device chooses local or remote use.
 * With full remote access show the board immediately while host setup is incomplete. Show nothing for view-only access.
 * Decide local routes without host history. Before selection use the board's computer chooser.
 */
function decide(snapshot: Snapshot | null = app.snapshot): Decision {
  if (!window.lair || !snapshot) return 'none';
  // An explicit connection choice this run shows connection setup regardless of history or completion.
  if (connectRequested && !remoteWindow()) return 'connect';
  if (snapshot.firstRun.finished) return 'none';
  if (remoteWindow()) return inputOpen() ? 'board' : 'none';
  // The terms of use come before the route, including a saved or previous connection to another computer.
  if (!snapshot.firstRun.termsAgreed) return 'board';
  const route = snapshot.firstRun.route;
  if (route === 'local') return 'board';
  const history = hostHistory();
  if (history.read === 'unknown') return 'pending';
  if (history.connected) return 'returned';
  return route === 'remote' ? 'connect' : 'board';
}

/** Track manual and automatic board opening. Closing leaves only a resume line even if incomplete. Restore this flag on language reload. */
let boardOpen = boardWasOpen();

/** Remember whether the route was local before connection setup. Back restores it without changing the target computer. */
let routeBefore: 'local' | null = null;
/** Track explicit connection clicks this run to allow setup after returning from a connection or reopening completed guidance. */
let connectRequested = false;

/** Combine decision and board visibility. Allow reopening after completion (none) except for view-only remote access. */
function modeOf(decision: Decision, snapshot: Snapshot | null = app.snapshot): Mode | null {
  if (decision === 'pending' || decision === 'connect') return decision;
  if (!boardOpen || !snapshot || !window.lair) return null;
  if (decision === 'none' && remoteWindow() && !inputOpen()) return null;
  return 'board';
}
/**
 * Hide startup on runtime disconnection because choices are unavailable and the underlying workspace disconnection banner offers app restart.
 * Block all runtime-dependent actions meanwhile. Resume normal selection on reconnection.
 */
const currentMode = (): Mode | null => app.backendUnavailable ? null : modeOf(decide());

/** Disable startup buttons during route save or skip requests to the runtime. */
let busy: '' | 'route' | 'skip' = '';
/** Bottom startup line shows gate reasons or save failures. Clear on view changes. */
let note: { text: string; error: boolean } | null = null;
let shownMode: Mode | null = null;
/** Remember the last focused startup control by ID or data-role across renders. */
let lastFocus: { id?: string; role?: string } | null = null;
/** Decide initially only once when initial state and any required host history are both available. */
let decided = false;
/** Focus the first choice after view changes. Wait for buttons disabled during route saving to become available. */
let wantFocus: { mode: Mode } | null = null;
/** On startup appearance close transient menus and windows such as plus and Quick Open opened before initial state so they cannot modify covered panes. */
const shownHooks: Array<() => void> = [];
export function onStartShown(run: () => void): void { shownHooks.push(run); }

function showNote(text: string, error = false): void {
  note = { text, error };
  paintNote();
}

function paintNote(): void {
  const element = $('start-note');
  if (!element) return;
  element.hidden = !note;
  element.textContent = note?.text ?? '';
  element.classList.toggle('is-error', Boolean(note?.error));
  element.setAttribute('role', note?.error ? 'alert' : 'status');
}

/** Show the gate reason in the foreground view, including settings when on top. */
function tell(): void {
  if (settingsOpen()) { noteInSettings(startText('start.gate.inSettings')); return; }
  const mode = currentMode();
  showNote(mode === 'pending' ? startText('start.gate.pending')
    : mode === 'connect' ? startText('start.gate.connect')
      // Esc does not close the board before the terms are agreed to, so do not offer it.
      : startText(termsPending(app.snapshot) ? 'start.gate.terms' : 'start.gate.board'));
}

/** Require an attached, unblocked, visible focus target and an enabled button. */
const usable = (element: HTMLElement | null | undefined): element is HTMLElement => Boolean(element?.isConnected
  && !element.closest('[inert], .hidden, [hidden]') && !(element as HTMLButtonElement).disabled);

/** Focus the heading for board and connection setup or the screen itself during preparation. */
function firstTarget(mode: Mode | null): HTMLElement | null {
  const view = $('start-view');
  if (!view || !mode) return null;
  if (mode === 'board') return $('sb-title');
  if (mode === 'connect') return $('start-connect-title');
  return view;
}

/** After settings or confirmation closes over startup restore the last focused control or first choice. */
function focusTarget(): HTMLElement | null {
  const view = $('start-view');
  if (!view || view.hidden) return null;
  if (lastFocus) {
    const found = lastFocus.id ? view.querySelector<HTMLElement>(`#${CSS.escape(lastFocus.id)}`)
      : lastFocus.role ? view.querySelector<HTMLElement>(`[data-role="${CSS.escape(lastFocus.role)}"]`) : null;
    if (usable(found)) return found;
  }
  const first = firstTarget(shownMode);
  return usable(first) || first === view ? first : null;
}

const modalOpen = () => Boolean(document.querySelector('.modal-overlay:not(.hidden), .rename-modal-overlay, .folder-picker-overlay:not(.hidden), .quick-open-overlay, dialog[open]'));

/**
 * Open and focus the board heading on first display, first return, resume or reopening even after completion. If already open just focus the heading.
 * On first appearance rendering applies wantFocus after the view changes.
 */
export function openStartBoard(): void {
  if (boardOpen && currentMode() === 'board') {
    requestAnimationFrame(() => { if (!settingsOpen() && !modalOpen()) $('sb-title')?.focus(); });
    return;
  }
  boardOpen = true;
  rememberBoardOpen(true);
  scheduleRender();
  // Closing palettes or menus can reset focus to the body. Refocus the heading afterward if focus is still empty.
  setTimeout(() => {
    if (currentMode() !== 'board' || settingsOpen() || modalOpen()) return;
    const active = document.activeElement;
    if (!active || active === document.body || active === $('start-view')) $('sb-title')?.focus();
  }, 120);
}

/** Close the board. Leave a resume line on the welcome screen if incomplete. */
function closeBoard(): void {
  if (!boardOpen) return;
  boardOpen = false;
  rememberBoardOpen(false);
  scheduleRender();
}

/**
 * Global Esc in app.ts closes a foreground board like Later when no dialog or settings are open. Return true on attempted closure.
 * For incomplete setup save later without confirmation and close on success. Show failure inline. Close completed guidance without saving.
 */
export function startBoardEscape(): boolean {
  if (currentMode() !== 'board' || settingsOpen() || modalOpen()) return false;
  void boardLater();
  return true;
}

/** Save the chosen route to the runtime and fetch new state. Report failure inline and return false. */
async function saveRoute(route: 'local' | 'remote' | null): Promise<boolean> {
  if (busy || app.backendUnavailable || remoteWindow()) return false;
  busy = 'route'; note = null; renderStartView();
  try {
    await window.lair.request({ kind: 'first-run', action: 'route', route });
    await refreshAllAndWait();
    return true;
  } catch (reason) {
    note = { text: startText('start.routeSaveFailed', { reason: messageOf(reason) }), error: true };
    return false;
  } finally { busy = ''; scheduleRender(); }
}

/** From the board save the remote route and open connection setup in place. Remember whether to return to local use. */
async function chooseRemote(): Promise<void> {
  // After completion just open connection setup because the runtime rejects further route saves.
  if (app.snapshot?.firstRun.finished) { connectRequested = true; scheduleRender(); return; }
  const route = app.snapshot?.firstRun.route;
  if (route !== 'remote') routeBefore = route === 'local' ? 'local' : null;
  if (await saveRoute('remote')) { connectRequested = true; scheduleRender(); }
}

/** Back prompts before discarding input with return as default. Restore the prior route before clearing input. Ignore during registration. */
async function back(): Promise<void> {
  if (busy || connectBusy()) return;
  const dirty = startConnectDirty();
  if (dirty) {
    const ok = await confirmDialog({ title: startText('start.discardConnect.title'), body: startText('start.discardConnect.body'),
      confirmLabel: startText('start.discardConnect.confirm'), cancelLabel: startText('start.discardConnect.cancel'), defaultCancel: true });
    if (!ok) return;
  }
  // Open the board on return even after restarting directly into connection setup.
  // Render once more to dismiss connection setup because openStartBoard skips rendering when already considered open.
  if (app.snapshot?.firstRun.finished) { connectRequested = false; if (dirty) discardConnectInput(); openStartBoard(); scheduleRender(); return; }
  if (await saveRoute(routeBefore)) { routeBefore = null; connectRequested = false; if (dirty) discardConnectInput(); openStartBoard(); scheduleRender(); }
}

/**
 * Confirm skipping once, mentioning any connection input to discard. Send to the runtime and clear input only after successful save.
 * Preserve route and input on return or save failure.
 */
async function skipFromStart(): Promise<void> {
  if (busy || connectBusy() || app.backendUnavailable) return;
  if (!await confirmSkip(startConnectDirty())) return;
  // Just close a board or connection screen reopened after completion because the runtime rejects another skip.
  if (app.snapshot?.firstRun.finished) {
    if (connectOnStart()) discardConnectInput();
    connectRequested = false; boardOpen = false; forgetBoard(); scheduleRender();
    return;
  }
  // After successful save clear the connection input captured on click even if a save notification already closed the view and moved the group back to settings.
  const hosted = connectOnStart();
  busy = 'skip'; note = null; renderStartView();
  try {
    await sendSkip();
    if (hosted) discardConnectInput();
    // Skipping clears pending choices and remembered board visibility. Reopen through startup help.
    boardOpen = false;
    connectRequested = false;
    forgetBoard();
    await refreshAllAndWait();
  } catch (reason) {
    note = { text: startText('start.skipFailed', { reason: messageOf(reason) }), error: true };
  } finally { busy = ''; scheduleRender(); }
}

/**
 * The connect menu saves the remote route from the board and opens setup, focuses its heading if already there and returns false during preparation.
 * Remote boards omit computer selection.
 */
const canConnect = (): boolean => { const mode = currentMode(); return mode === 'connect' || (mode === 'board' && !remoteWindow() && !busy && !termsPending(app.snapshot)); };
function menuConnect(): boolean {
  if (!canConnect()) return false;
  if (currentMode() === 'connect') { requestAnimationFrame(() => { if (!settingsOpen() && !modalOpen()) $('start-connect-title')?.focus(); }); return true; }
  void chooseRemote();
  return true;
}

/**
 * Decide once when initial state and host history (unless local) arrive. Open the board on first return or before route selection.
 * Save the local route only on explicit board selection, never automatically on first return.
 * accept handles initial local opening on receipt of initial state as before.
 */
function firstDecision(): void {
  if (decided) return;
  const decision = decide();
  if (decision === 'pending' || !app.snapshot) return;
  decided = true;
  if (decision !== 'board' && decision !== 'returned') return;
  // Even fresh data with completed preparation passes through the board. The choice card's start action submits completion via start-board.ts settle.
  openStartBoard();
}

/** Board hooks use this module's busy state and notice line for saving computer choices, connecting and skipping. */
const boardHooks: BoardHooks = {
  busy: () => Boolean(busy) || connectBusy(),
  route: saveRoute,
  close: closeBoard,
};

/** Dim header chat pane buttons and indicate unavailability during startup. Clicking shows a gate explanation. */
function gateHeader(on: boolean): void {
  if (on) {
    for (const element of Array.from(document.querySelectorAll<HTMLElement>(START_GATED))) {
      if (element.classList.contains('is-start-gated')) continue;
      element.classList.add('is-start-gated');
      element.setAttribute('aria-disabled', 'true');
    }
    return;
  }
  // Startup is usually closed. Check only marked locked elements for the same result without scanning the document on every render.
  for (const element of Array.from(document.getElementsByClassName('is-start-gated'))) {
    if (!element.matches(START_GATED)) continue;
    element.classList.remove('is-start-gated');
    element.removeAttribute('aria-disabled');
  }
}

/** Before rendering panes each time select the startup view and sync coverage, header, connection group placement and focus. */
export function renderStartView(): void {
  const view = $('start-view');
  if (!view) return;
  firstDecision();
  const mode = currentMode();
  const was = shownMode;
  shownMode = mode;
  // Block the status bar too because startup covers it.
  for (const id of ['workspace', 'sidebar', 'sidebar-overlay', 'status-bar']) { const element = $(id); if (element) setInert(element, 'start', Boolean(mode)); }
  gateHeader(Boolean(mode));
  if (mode !== was) note = null;
  if (!mode) {
    leaveWork();
    document.body.classList.remove('is-start-board');
    mountConnectBody(null);
    if (!view.hidden) {
      const inside = view.contains(document.activeElement);
      view.hidden = true;
      if (inside || document.activeElement === document.body) {
        requestAnimationFrame(() => {
          if (settingsOpen() || modalOpen() || (document.activeElement && document.activeElement !== document.body)) return;
          $('prompt-input')?.focus();
        });
      }
    }
    return;
  }
  if (!was) for (const run of shownHooks) { try { run(); } catch { /* Let other callbacks continue. */ } }
  view.hidden = false;
  view.dataset.mode = mode;
  // Only logo and settings remain in the header during board display (start-board.css). Use a body marker to avoid document-wide :has() recalculation.
  document.body.classList.toggle('is-start-board', mode === 'board');
  for (const part of Array.from(view.querySelectorAll<HTMLElement>('[data-part]'))) part.hidden = part.dataset.part !== mode;
  mountConnectBody(mode === 'connect' ? $('start-connect-slot') : null);
  const blocked = Boolean(busy) || app.backendUnavailable;
  for (const role of ['start-connect-skip', 'start-back']) {
    const button = view.querySelector<HTMLButtonElement>(`[data-role="${role}"]`);
    if (!button) continue;
    // Stay on connection setup during registration so its form receives the result.
    button.disabled = blocked || connectBusy();
  }
  const board = $('start-board');
  if (mode === 'board' && board) renderBoard(board, boardHooks);
  else leaveWork();
  paintNote();
  if (mode !== was) { lastFocus = null; wantFocus = { mode }; }
  // Focus the first choice on appearance or view change. If saving disables buttons defer until the next render after unlocking.
  // Leave focus with overlying settings or confirmations. Restore the last focused control on close.
  if (wantFocus && !blocked) {
    const want = wantFocus;
    requestAnimationFrame(() => {
      if (wantFocus !== want) return;
      wantFocus = null;
      if (settingsOpen() || modalOpen() || currentMode() !== want.mode) return;
      firstTarget(want.mode)?.focus({ preventScroll: true });
    });
  }
}

/** Wire startup buttons, focus tracking and gate once at app launch. */
export function wireStartView(): void {
  const view = $('start-view');
  wireStartGate({ closed: () => currentMode() !== null, tell, focus: focusTarget, canConnect, connect: menuConnect });
  setGuidePlace(value => {
    const decision = decide(value);
    return decision === 'board' || decision === 'returned' ? 'board' : decision === 'pending' || decision === 'connect' ? 'start' : 'none';
  }, firstDecision, openStartBoard);
  // Reevaluate when the host list arrives and resolve pending decisions regardless of arrival order.
  onHostsRead(() => { firstDecision(); scheduleRender(); });
  // Resync Back and Skip availability at registration start and finish because results may follow list notifications.
  onConnectBusy(() => scheduleRender());
  if (!view) return;
  view.addEventListener('click', event => {
    const role = (event.target as Element | null)?.closest<HTMLElement>('[data-role]')?.dataset.role;
    if (role === 'start-connect-skip') void skipFromStart();
    else if (role === 'start-back') void back();
  });
  view.addEventListener('focusin', event => {
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (!target || target === view) return;
    lastFocus = target.id ? { id: target.id } : target.dataset.role ? { role: target.dataset.role } : lastFocus;
  });
}
