/**
 * Header remote button menu.
 * Select saved computers, connect a new one, check incoming connections or open remote settings. Build only on open from cached arrays without IPC or disk access.
 * Pass status bar dependencies through wireRemoteQuick to avoid importing status-bar.ts.
 */
import { openContextMenu, registerContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { runCommand } from './command-handlers.js';
import { connectBusy, savedHosts, savedHostsState, switchToHost } from './remote-settings.js';
import { revealSetting } from './settings-view.js';
import { t } from '../shared/i18n/remote.js';

/** Menu open state for the button's aria-expanded. */
let menuOpen = false;

export function remoteMenuOpen(): boolean { return menuOpen; }

/** Open remote-connect from both the new connection menu item and the computer pill's alternate connection item. */
export function openConnectNew(): void { runCommand('remote-connect'); }

/**
 * Show saved computers as a group. While loading or on failure, show one disabled row with the reason.
 * Omit an empty group to avoid repeating the disabled reason below. The new connection item takes its place.
 */
function savedGroup(): MenuItem[] {
  const state = savedHostsState();
  if (state === 'failed') return [{ label: t('remote.quick.loadFailed'), disabled: t('remote.quick.loadFailed') }];
  if (state === 'unknown') return [{ label: t('remote.quick.loading'), disabled: t('remote.quick.loading') }];
  const hosts = savedHosts();
  if (!hosts.length) return [];
  const busy = connectBusy();
  return hosts.map(entry => ({
    label: entry.hostName,
    icon: 'monitor',
    checked: entry.current || undefined,
    disabled: entry.current ? t('remote.quick.current') : busy ? t('remote.quick.busy') : undefined,
    run: () => switchToHost(entry),
  }));
}

export function wireRemoteQuick(deps: {
  button: HTMLElement;
  /** Short incoming connection status in local windows. Return null in remote windows or while unknown. */
  incoming: () => { text: string } | null;
  /** Anchor the incoming connection status popover to the button. */
  openIncoming: () => void;
  /** Called on menu open and close. */
  onOpenChange: () => void;
}): () => void {
  const { button } = deps;

  const groups = (): MenuGroup[] => {
    const remoteMode = window.lair.remote.mode === 'remote';
    const result: MenuGroup[] = [
      savedGroup(),
      [{ label: t('remote.quick.newComputer'), icon: 'plus', run: openConnectNew }],
    ];
    const incoming = remoteMode ? null : deps.incoming();
    if (incoming) result.push([{ label: t('remote.quick.incoming', { state: incoming.text }), icon: 'shield-check', run: deps.openIncoming }]);
    result.push([{
      label: t('remote.quick.openSettings'),
      icon: 'gear-six',
      run: () => { if (remoteMode) revealSetting({ target: 'device', page: 'remote-device' }); else revealSetting({ page: 'remote' }); },
    }]);
    return result.filter(group => group.length > 0);
  };

  // Share open and close handling across clicks and registered context menu or Shift+F10 actions.
  const handleOpen = () => { menuOpen = true; deps.onOpenChange(); };
  const handleClose = () => { menuOpen = false; deps.onOpenChange(); };

  const onClick = () => {
    // Clicking again toggles the shared menu closed and returns false for this open attempt.
    const opened = openContextMenu(groups(), button, {
      title: t('remote.quick.title'),
      onClose: handleClose,
    });
    if (opened) handleOpen();
  };
  button.addEventListener('click', onClick);

  // Anchor registered menus to the button too so a second press only closes and aria-expanded stays accurate.
  const unregister = registerContextMenu({ selector: '#remote-btn', build: () => groups(), anchored: true, onOpen: handleOpen, onClose: handleClose });

  return () => {
    button.removeEventListener('click', onClick);
    unregister();
  };
}
