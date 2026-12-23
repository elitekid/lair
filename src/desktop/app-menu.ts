import { Menu } from 'electron';
import type { AppCommand, FindAction } from '../shared/contracts';
import { COMMAND_INFO, MAIN_COMMANDS, MENU_LAYOUT, type CommandId, type MainCommandId, type MenuEntry, type MenuRole } from '../shared/commands';
import { effectiveKeys, menuTakesKey } from '../logic/keybindings';
import { t } from '../shared/i18n/desktop';
import { t as commandNames } from '../shared/i18n/commands';
import type { GuestState } from './remote-guest';

/** main.ts supplies menu actions only, keeping services and settings private. */
export interface AppMenuDeps {
  mainActions: Record<MainCommandId, () => void>;
  sendCommand: (command: AppCommand, notKey?: boolean) => void;
  sendFind: (find: FindAction) => void;
  guestState: () => GuestState | null;
  /** Read local and registered computers for the Window submenu on each build. */
  computers: () => Array<{ targetId: string; name: string }>;
  /** Open a new window, connecting first if needed. The caller logs failures and alerts the front window. */
  openComputerWindow: (targetId: string) => void;
  /** Read effective command keys from src/desktop/keybindings.ts on each build. Defaults apply if omitted. */
  keys?: () => Record<CommandId, string[]>;
}

/** The renderer owns all three find commands. Desktop routes menu clicks via lair:find. */
const FIND_FORWARD: Partial<Record<CommandId, FindAction>> = { 'find-in-chat': 'open', 'find-next': 'next', 'find-previous': 'previous' };

/** Default unmodified bindings when keys is absent. */
const defaultEffectiveKeys = (): Record<CommandId, string[]> => effectiveKeys({ v: 1, overrides: {} }, { mac: process.platform === 'darwin', web: false });

const isMainCommand = (id: CommandId): id is MainCommandId => (MAIN_COMMANDS as readonly CommandId[]).includes(id);

/** Resolve menu text using dictionary keys supplied by the table. */
const menuText = t as unknown as (key: string, args?: Record<string, unknown>) => string;

/** Only numbered project workspaces interpolate a number into menu text. */
function menuLabelOf(id: CommandId): string {
  // Zoom in, zoom out and actual size share palette names, so use the name dictionary when menuLabel is absent.
  const key = (COMMAND_INFO[id].menuLabel ?? `commands.${id}`) as string;
  if (!COMMAND_INFO[id].menuLabel) return (commandNames as unknown as (key: string) => string)(key);
  const number = /^workspace-([2-8])$/.exec(id);
  return menuText(key, number ? { n: Number(number[1]) - 1 } : undefined);
}

/**
 * Enable guest Lair menu commands for host startup and history only when actionable.
 * Disable them for read-only sessions and older hosts lacking those capabilities since renderer handlers would ignore clicks.
 */
const REMOTE_HOST_COMMAND_FEATURE: Partial<Record<CommandId, string>> = {
  'remote-restart': 'restart', 'remote-backup': 'backup', 'remote-restore': 'restore', 'remote-import': 'backup',
};

/** Check guest command availability for the current connection. Unlisted commands stay enabled. */
function remoteCommandEnabled(id: CommandId, state: GuestState | null): boolean {
  const feature = REMOTE_HOST_COMMAND_FEATURE[id];
  if (!feature) return true;
  return state?.phase === 'connected' && state.permission === 'full' && (state.hostFeatures ?? []).includes(feature);
}

function remoteMenuKey(state: GuestState | null): string {
  return Object.keys(REMOTE_HOST_COMMAND_FEATURE).map(id => (remoteCommandEnabled(id as CommandId, state) ? '1' : '0')).join('');
}

export function createAppMenu(deps: AppMenuDeps): { setAppMenu: (mode: 'local' | 'remote') => void; refreshRemoteMenu: () => void } {
  /** Cache the menu mode and last rendered guest command states to avoid unnecessary rebuilds. */
  let appMenuMode: 'local' | 'remote' = 'local';
  let remoteMenuEnabledKey = '';
  const keys = deps.keys ?? defaultEffectiveKeys;
  /** Effective keys read once per menu build. */
  let menuKeys = keys();

  /** After connection or permission changes, rebuild the guest menu only if one of four enabled states changed. */
  function refreshRemoteMenu(): void {
    if (appMenuMode !== 'remote') return;
    if (remoteMenuKey(deps.guestState()) !== remoteMenuEnabledKey) setAppMenu('remote');
  }

  function computerWindowsItem(): Electron.MenuItemConstructorOptions {
    return { label: menuText('desktop.menu.otherComputerWindow'), submenu: deps.computers().map(item => ({ label: item.name, click: () => deps.openComputerWindow(item.targetId) })) };
  }

  function menuItemOf(entry: MenuEntry): Electron.MenuItemConstructorOptions {
    if (entry === '-') return { type: 'separator' };
    if (typeof entry === 'object') return { label: menuText(entry.sub), submenu: entry.items.map(menuItemOf) };
    if (entry.startsWith('role:')) {
      // Supply labels to avoid Electron's English defaults and partial macOS localization. Keep role behavior.
      const role = entry.slice('role:'.length) as MenuRole;
      return { role, label: menuText(`desktop.menu.role.${role}`) };
    }
    const id = entry as CommandId;
    // Use the first effective binding for MENU_LAYOUT commands if available.
    // Leave keys without CmdOrCtrl or Ctrl (function keys or Alt alone) to the renderer to avoid triggering in text fields (menuTakesKey).
    // Display renderer-owned bindings (keyOwner) without registering them (registerAccelerator: false).
    const first = menuKeys[id]?.[0];
    const rendererOwned = COMMAND_INFO[id].keyOwner === 'renderer';
    // Electron 44 honors registerAccelerator only on Windows and Linux. Omit macOS shortcuts here because the menu would capture them.
    const accelerator = first && (rendererOwned ? process.platform !== 'darwin' : menuTakesKey(first)) ? first : undefined;
    const find = FIND_FORWARD[id];
    const click = isMainCommand(id) ? deps.mainActions[id] : find ? () => deps.sendFind(find) : (_item: unknown, _win: unknown, event: { triggeredByAccelerator?: boolean }) => deps.sendCommand(id as AppCommand, !event.triggeredByAccelerator);
    const gated = appMenuMode === 'remote' && id in REMOTE_HOST_COMMAND_FEATURE;
    // guestHidden controls guest visibility. Rebuild the menu on mode changes.
    const guestOff = appMenuMode === 'remote' && COMMAND_INFO[id].guestHidden === true;
    return { label: menuLabelOf(id), ...(accelerator ? { accelerator } : {}), ...(accelerator && rendererOwned ? { registerAccelerator: false } : {}), ...(gated ? { enabled: remoteCommandEnabled(id, deps.guestState()) } : guestOff ? { enabled: false } : {}), click };
  }

  /**
   * Follow MENU_LAYOUT. Only the Lair menu varies between local and guest modes.
   * Use the command palette's commands and cmux default shortcuts.
   * Only this menu handles ⌘W. The renderer chooses what to close and requests window closure if nothing remains.
   * The renderer handles Ctrl+Tab and Ctrl+Shift+Tab for next and previous tabs. Workspace switching follows cmux.
   * For guest history backup, restore and import, the renderer selects a host folder and sends the request to the host.
   * The log folder command opens local logs.
   */
  function setAppMenu(mode: 'local' | 'remote'): void {
    const layout = MENU_LAYOUT[mode];
    appMenuMode = mode;
    menuKeys = keys();
    remoteMenuEnabledKey = remoteMenuKey(deps.guestState());
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: 'Lair', submenu: layout.lair.map(menuItemOf) },
      { label: t('desktop.menu.file'), submenu: layout.file.map(menuItemOf) },
      // Search the open conversation using the browser find shortcut.
      { label: t('desktop.menu.edit'), submenu: layout.edit.map(menuItemOf) },
      { label: t('desktop.menu.view'), submenu: layout.view.map(menuItemOf) },
      // Populate the bottom of Window at build time. Each computer entry, including local, opens a new window.
      { label: t('desktop.menu.window'), submenu: [...layout.window.map(menuItemOf), { type: 'separator' }, computerWindowsItem()] },
    ]));
  }

  return { setAppMenu, refreshRemoteMenu };
}
