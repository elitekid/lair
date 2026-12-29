/**
 * Window header computer pill and computer list.
 * Desktop #remote-pill shows this computer locally or the remote computer name and connection dot when connected. Click to open the list.
 * Click a row to switch this window via switchTarget. Shift-click or New window uses openTargetWindow. Register a shared context menu per row.
 * Do nothing on web workspaces without switchTarget. remote-settings.ts displays only the computer name there.
 * command-handlers.ts imports this module. Avoid importing command-handlers or remote-settings by receiving actions through wireRemoteSwitcher.
 */
import type { ComputerEntry } from '../shared/window-bridge.js';
import { t } from '../shared/i18n/remote.js';
import { registerContextMenu, type MenuGroup } from './context-menu.js';
import { icon } from './icon-render.js';
import { keyLabel } from './keybindings.js';
import { toast } from './modals.js';
import { openPopover, type PopoverHandle } from './popover.js';
import { refuseUntilTerms } from './terms-gate.js';
import { messageOf, node } from './util.js';

type ConnectionState = ComputerEntry['state'];

interface Controller {
  /** Open if closed or advance one row on repeated shortcut while open. */
  openOrNext(): void;
  isOpen(): boolean;
  /** Switch this window to the target computer for the return to local command. */
  switchTo(targetId: string): void;
}

let controller: Controller | null = null;

/** Whether this desktop window has a computer pill. Controls command visibility. */
export function computerSwitchAvailable(): boolean { return controller !== null; }
export function computerListOpen(): boolean { return controller?.isOpen() === true; }
/** open-computer-list opens the list or advances to the next row when open. */
export function openComputerList(): void { controller?.openOrNext(); }
/** switch-to-local switches this window to this computer. */
export function switchToLocal(): void { controller?.switchTo('local'); }
/** Switch to 'local' or a registered host ID. Without a pill do nothing and return false for caller handling. The pill reports failures. */
export function switchWindowTo(targetId: string): boolean {
  if (!controller) return false;
  controller.switchTo(targetId);
  return true;
}

/** Pill event toggling the connection details popover in remote-settings.ts. Desktop clicks open the computer list, so use this event for details. */
export const CONNECTION_INFO_EVENT = 'lair:connection-info';
export function requestConnectionInfo(): void { document.getElementById('remote-pill')?.dispatchEvent(new Event(CONNECTION_INFO_EVENT)); }

/** Map remote window connection event phases to list states. */
function stateOfPhase(phase: string): ConnectionState {
  if (phase === 'connected') return 'connected';
  return phase === 'connecting' || phase === 'reconnecting' ? 'connecting' : 'disconnected';
}

const dot = (state: ConnectionState): HTMLElement => {
  const element = node('span', 'lair-cs-dot');
  element.dataset.state = state;
  return element;
};

/**
 * Mount the pill and wire the list, context menus and switching indicators. Return null outside desktop windows.
 * deps.connectNew opens existing connection setup from the last list item. Returned cleanup removes all subscriptions and registrations.
 */
export function wireRemoteSwitcher(deps: { connectNew: () => void }): (() => void) | null {
  const bridge = window.lair;
  const found = document.getElementById('remote-pill');
  const { switchTarget, openTargetWindow, computers, disconnectComputer, onComputersChanged, onWindowSwitchState } = bridge;
  if (!found || !switchTarget || !openTargetWindow || !computers) return null;
  const pill: HTMLElement = found;

  const currentId = bridge.remote.hostId ?? 'local';
  let entries: ComputerEntry[] = [];
  /** Index rows by target for direct lookup by context menu providers and pill. Rebuild only on entries changes. */
  let byTarget = new Map<string, ComputerEntry>();
  let loadFailed = false;
  /** Connection state and name for this remote window. Connection events arrive before list updates. */
  let remoteState: ConnectionState | null = null;
  let remoteName = '';
  let switching: { targetId: string } | null = null;
  /** Row selection IDs distinguish same-window switches (switchSeq), pending responses (inflightSwitch) and already reported failures (toastedSeq). */
  let seq = 0;
  let switchSeq = 0;
  let inflightSwitch = 0;
  let toastedSeq = 0;
  let list: { box: HTMLElement; handle: PopoverHandle } | null = null;
  const stops: Array<() => void> = [];

  const nameOf = (targetId: string): string => (targetId === 'local' ? t('remote.switch.thisComputer') : byTarget.get(targetId)?.name ?? '');

  // Show only a thin switching banner over the previous page until the new screen replaces both.
  const banner = node('div', 'lair-cs-banner');
  banner.setAttribute('role', 'status');
  banner.hidden = true;
  document.body.append(banner);

  // Computer pill
  function renderPill(): void {
    const self = byTarget.get(currentId);
    const name = currentId === 'local' ? t('remote.switch.thisComputer') : (remoteName || self?.name || '');
    const state: ConnectionState = currentId === 'local' ? 'connected' : (remoteState ?? self?.state ?? 'connecting');
    const stateText = state === 'connected' ? t('remote.switch.stateConnected') : state === 'connecting' ? t('remote.switch.stateConnecting') : t('remote.switch.stateOffline');
    const caret = node('span', 'lair-cs-caret');
    caret.innerHTML = icon('caret-down', 10);
    pill.hidden = false;
    pill.replaceChildren(dot(state), node('span', 'lair-remote-pill-host', name), switching ? node('span', 'lair-cs-switching', t('remote.switch.connecting')) : caret);
    pill.classList.add('lair-computer-pill');
    pill.dataset.state = state;
    delete pill.dataset.phase;
    pill.title = t('remote.switch.pillTitle', { name });
    pill.setAttribute('aria-label', t('remote.switch.pillAria', { name, state: switching ? t('remote.switch.connecting') : stateText }));
  }

  // Computer list
  const viewEntries = (): ComputerEntry[] => (entries.length ? entries : [{ targetId: 'local', name: t('remote.switch.thisComputer'), detail: '', state: 'connected', waiting: null }]);

  function statusText(entry: ComputerEntry): string {
    if (entry.state === 'connecting') return t('remote.switch.connecting');
    if (entry.state !== 'connected') return t('remote.switch.offline');
    return entry.waiting ? t('remote.switch.waiting', { count: entry.waiting }) : '';
  }

  function rowOf(entry: ComputerEntry, index: number): HTMLElement {
    const row = node('div', 'lair-cs-row');
    row.dataset.target = entry.targetId;
    const here = entry.targetId === currentId;
    const main = node('button', 'lair-cs-main');
    main.type = 'button';
    main.dataset.target = entry.targetId;
    main.dataset.act = 'pick';
    if (here) main.setAttribute('aria-current', 'true');
    const check = node('span', 'lair-cs-check');
    if (here) { check.innerHTML = icon('check', 14); check.title = t('remote.switch.current'); }
    const text = node('span', 'lair-cs-text');
    text.append(node('span', 'lair-cs-name', entry.name));
    if (entry.detail) text.append(node('span', 'lair-cs-detail', entry.detail));
    const status = node('span', 'lair-cs-status', statusText(entry));
    status.dataset.state = entry.state;
    main.append(node('span', 'lair-cs-num', index < 9 ? String(index + 1) : ''), check, dot(entry.state), text, status);
    // Shift-click including keyboard Shift+Enter opens a new window.
    main.addEventListener('click', event => { void pick(entry.targetId, event.shiftKey); });
    const fresh = node('button', 'lair-cs-new', t('remote.switch.newWindow'));
    fresh.type = 'button';
    fresh.dataset.target = entry.targetId;
    fresh.dataset.act = 'new';
    fresh.setAttribute('aria-label', t('remote.switch.newWindowAria', { name: entry.name }));
    fresh.addEventListener('click', () => { void pick(entry.targetId, true); });
    row.append(main, fresh);
    return row;
  }

  /** Keyboard-accessible buttons inside the list include row bodies and the bottom connect button. */
  const stepButtons = (box: HTMLElement): HTMLButtonElement[] => Array.from(box.querySelectorAll<HTMLButtonElement>('.lair-cs-main, .lair-cs-connect'));

  function renderList(box: HTMLElement, focus: 'current' | 'keep'): void {
    // After refresh redraws restore focus to the same target and button type (body, new window or bottom connect).
    const focused = box.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    const active = focused?.dataset.act ? { act: focused.dataset.act, target: focused.dataset.target ?? '' } : null;
    const head = node('div', 'lair-cs-head');
    head.append(node('span', 'lair-cs-title', t('remote.switch.title')));
    const key = keyLabel('open-computer-list');
    if (key) head.append(node('kbd', 'lair-cs-key', key));
    const rows = node('div', 'lair-cs-rows');
    viewEntries().forEach((entry, index) => rows.append(rowOf(entry, index)));
    const parts: HTMLElement[] = [head, rows];
    if (loadFailed) parts.push(node('div', 'lair-cs-note', t('remote.switch.listFailed')));
    const connect = node('button', 'lair-cs-connect');
    connect.type = 'button';
    connect.dataset.act = 'connect';
    connect.innerHTML = icon('plus', 14);
    connect.append(node('span', '', t('remote.switch.connectOther')));
    connect.addEventListener('click', () => { closeList(false); deps.connectNew(); });
    parts.push(node('div', 'lair-cs-sep'), connect);
    box.replaceChildren(...parts);
    const kept = active && (active.act === 'connect' ? '.lair-cs-connect' : `[data-act="${CSS.escape(active.act)}"][data-target="${CSS.escape(active.target)}"]`);
    const target = focus === 'keep' && kept ? box.querySelector<HTMLElement>(kept) : null;
    (target ?? box.querySelector<HTMLElement>(`.lair-cs-main[data-target="${CSS.escape(currentId)}"]`) ?? box.querySelector<HTMLElement>('.lair-cs-main'))?.focus();
  }

  function place(box: HTMLElement): void {
    const rect = pill.getBoundingClientRect();
    box.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 348))}px`;
    box.style.top = `${rect.bottom + 8}px`;
  }

  /** Wrap up and down across rows. Select directly with digits 1 through 9. Enter uses button defaults and the popover handles Escape. */
  function onListKey(box: HTMLElement, event: KeyboardEvent): void {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const buttons = stepButtons(box);
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      buttons[(at + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      buttons[event.key === 'Home' ? 0 : buttons.length - 1]?.focus();
    } else if (/^[1-9]$/.test(event.key) && !event.shiftKey) {
      const entry = viewEntries()[Number(event.key) - 1];
      if (entry) { event.preventDefault(); void pick(entry.targetId, false); }
    }
  }

  function closeList(restoreFocus: boolean): void {
    if (!list) return;
    const { handle } = list;
    handle.close('external');
    if (restoreFocus) pill.focus();
  }

  function openList(): void {
    if (list) return;
    const box = node('div', 'lair-cs-pop');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', t('remote.switch.dialog'));
    box.tabIndex = -1;
    document.body.append(box);
    const onKey = (event: KeyboardEvent) => onListKey(box, event);
    box.addEventListener('keydown', onKey);
    const handle = openPopover({
      anchor: pill, content: box, place: () => place(box),
      onClose: () => { box.removeEventListener('keydown', onKey); box.remove(); list = null; pill.setAttribute('aria-expanded', 'false'); },
    });
    if (!handle) { box.removeEventListener('keydown', onKey); box.remove(); return; }
    list = { box, handle };
    pill.setAttribute('aria-expanded', 'true');
    renderList(box, 'current');
    void refresh();
  }

  function nextRow(): void {
    if (!list) return;
    const buttons = stepButtons(list.box).filter(item => item.classList.contains('lair-cs-main'));
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    buttons[(at + 1) % buttons.length]?.focus();
  }

  // List data and switching
  async function refresh(): Promise<void> {
    try {
      entries = await computers!();
      byTarget = new Map(entries.map(item => [item.targetId, item]));
      loadFailed = false;
    } catch { loadFailed = true; }
    renderPill();
    if (list) renderList(list.box, 'keep');
  }

  /**
   * Open the target in a new window for newWindow or switch this window. Selecting the current target simply closes the list unless a switch is pending.
   * Then send that selection to the main process to cancel the prior switch. New windows leave current switch indicators and notifications untouched.
   */
  async function pick(targetId: string, newWindow: boolean): Promise<void> {
    closeList(false);
    if (targetId !== currentId && refuseUntilTerms()) return;
    const id = ++seq;
    const sendsSwitch = !newWindow && (targetId !== currentId || switching !== null || inflightSwitch !== 0);
    if (sendsSwitch) { switchSeq = id; inflightSwitch = id; }
    try {
      if (newWindow) await openTargetWindow!(targetId);
      else if (sendsSwitch) await switchTarget!(targetId);
    } catch (reason) {
      // A failed event may already have reported switch failure. Report only exceptions without events and new window failures here.
      if (newWindow || toastedSeq !== id) toast(t('remote.switch.failed', { name: nameOf(targetId), reason: messageOf(reason) }), 6000);
    } finally {
      if (sendsSwitch) {
        if (inflightSwitch === id) inflightSwitch = 0;
        if (id === switchSeq && switching) { switching = null; banner.hidden = true; renderPill(); }
      }
    }
  }

  const disconnect = (entry: ComputerEntry): void => {
    void disconnectComputer?.(entry.targetId).then(() => toast(t('remote.switch.disconnected', { name: entry.name }), 3000))
      .catch(reason => toast(t('remote.switch.disconnectFailed', { reason: messageOf(reason) }), 6000));
  };

  // Subscriptions
  const onPillClick = (): void => { if (list) closeList(true); else openList(); };
  pill.addEventListener('click', onPillClick);
  document.documentElement.classList.add('lair-computer-switch');
  stops.push(() => { pill.removeEventListener('click', onPillClick); document.documentElement.classList.remove('lair-computer-switch'); });
  // Skip queries while closed. Update the pill via onConnection and query the list only on openList and while open.
  if (onComputersChanged) stops.push(onComputersChanged(() => { if (list) void refresh(); }));
  if (onWindowSwitchState) {
    stops.push(onWindowSwitchState(state => {
      if (state.phase === 'failed') {
        switching = null;
        banner.hidden = true;
        toastedSeq = switchSeq;
        toast(t('remote.switch.failed', { name: nameOf(state.targetId), reason: state.message ?? '' }), 6000);
      } else {
        switching = { targetId: state.targetId };
        banner.textContent = t('remote.switch.banner', { name: nameOf(state.targetId) });
        banner.hidden = false;
      }
      renderPill();
    }));
  }
  if (bridge.remote.mode === 'remote') {
    stops.push(bridge.remote.onConnection(next => { remoteState = stateOfPhase(next.phase); remoteName = next.hostName; renderPill(); }));
  }
  // One shared context menu per row for this window, new window or disconnect (remote only). One registration handles right click and Shift+F10.
  stops.push(registerContextMenu({
    selector: '.lair-cs-row',
    build: element => {
      const id = (element as HTMLElement).dataset.target ?? '';
      const entry = byTarget.get(id) ?? (entries.length ? undefined : viewEntries().find(item => item.targetId === id));
      if (!entry) return null;
      const here = entry.targetId === currentId;
      const groups: MenuGroup[] = [[
        { label: t('remote.switch.openHere'), icon: 'monitor', ...(here ? { disabled: t('remote.switch.alreadyHere') } : {}), run: () => { void pick(entry.targetId, false); } },
        { label: t('remote.switch.openNewWindow'), icon: 'arrow-square-out', run: () => { void pick(entry.targetId, true); } },
      ]];
      if (entry.targetId !== 'local') {
        const blocked = here ? t('remote.switch.disconnectInUse') : entry.state === 'idle' ? t('remote.switch.notConnected') : undefined;
        groups.push([{ label: t('remote.switch.disconnect'), icon: 'x', ...(blocked ? { disabled: blocked } : {}), run: () => disconnect(entry) }]);
      }
      return groups;
    },
  }));
  stops.push(() => { closeList(false); banner.remove(); });

  controller = {
    openOrNext: () => { if (list) nextRow(); else openList(); },
    isOpen: () => list !== null,
    switchTo: targetId => { void pick(targetId, false); },
  };
  stops.push(() => { controller = null; });
  renderPill();
  void refresh();
  return () => { for (const stop of stops.splice(0).reverse()) stop(); };
}
