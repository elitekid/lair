// A small bar over every app while the AI operates this Mac, with a Stop button. Clicking it leaves the user's front app in front.
import { BrowserWindow, globalShortcut, screen } from 'electron';
import type { ComputerPermission } from '../../shared/computer-use';
import { t } from '../../shared/i18n/desktop-system';

const MAC = process.platform === 'darwin';
/** Plain Escape belongs to the app the user is working in. Ctrl+Shift+Esc is the Windows task manager. */
export const STOP_SHORTCUT = MAC ? 'Command+Shift+Escape' : 'Control+Alt+Shift+Escape';
const STOP_KEYS = MAC ? 'Command+Shift+Esc' : 'Ctrl+Alt+Shift+Esc';
// On Windows and Linux a press the AI makes under this window lands on it, so the window is narrow and at the very top.
const WIDTH = MAC ? 640 : 420, HEIGHT = 40;
/** Below the remote screen bar (screen-host.ts), which sits at the top of the same area. */
const TOP = MAC ? 44 : 0;
const STOP_URL = 'https://computer.invalid/stop', SETTINGS_URL = 'https://computer.invalid/settings';

const html = (text: string): string => text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

/** What of the app the last reply held, or that input stopped with its result unknown. */
export type ComputerShared = 'text' | 'image' | 'checking';
export type IndicatorView = { kind: 'working'; app: string; shared?: ComputerShared } | { kind: 'permission'; missing: readonly ComputerPermission[] };
export interface ComputerIndicator { show(view: IndicatorView): void; hide(): void }

function page(view: IndicatorView): string {
  const names = { screen: t('desktopSystem.computer.permissionScreen'), input: t('desktopSystem.computer.permissionInput') };
  const text = view.kind === 'permission' ? t('desktopSystem.computer.permission', { names: view.missing.map(name => names[name]).join(', ') })
    : [view.app ? t('desktopSystem.computer.workingIn', { app: view.app }) : t('desktopSystem.computer.working'),
      ...view.shared ? [t(`desktopSystem.computer.shared.${view.shared}`)] : []].join(' · ');
  const settings = view.kind === 'permission' ? `<a href="${SETTINGS_URL}">${html(t('desktopSystem.computer.openSettings'))}</a>` : '';
  return `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:transparent;overflow:hidden;user-select:none;cursor:default}
div{box-sizing:border-box;display:flex;gap:10px;align-items:center;height:34px;margin:3px auto 0;max-width:${WIDTH - 6}px;width:fit-content;padding:0 5px 0 14px;border-radius:4px;background:rgba(32,33,36,.94);color:#fff;font:600 13px -apple-system,sans-serif;white-space:nowrap}
span{overflow:hidden;text-overflow:ellipsis}a{flex:none;padding:4px 10px;border-radius:4px;background:rgba(255,255,255,.18);color:#fff;text-decoration:none;-webkit-user-drag:none}a:hover{background:rgba(255,255,255,.3)}</style>
<div><span>${html(text)}</span>${settings}<a href="${STOP_URL}" title="${html(t('desktopSystem.computer.stopTitle', { keys: STOP_KEYS }))}">${html(t('desktopSystem.computer.stop'))}</a></div>`;
}

export function createIndicator(actions: { stop(): void; openSettings(which: ComputerPermission): void; log(line: string): void }): ComputerIndicator {
  let win: BrowserWindow | null = null;
  let shown = '';
  let missing: readonly ComputerPermission[] = [];
  let shortcut = false;

  function open(): BrowserWindow {
    const area = screen.getPrimaryDisplay().workArea;
    const created = new BrowserWindow({ width: WIDTH, height: HEIGHT, x: Math.round(area.x + (area.width - WIDTH) / 2), y: area.y + TOP, type: 'panel', acceptFirstMouse: true,
      frame: false, transparent: true, resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false, focusable: false, skipTaskbar: true,
      hasShadow: false, show: false, alwaysOnTop: true, title: t('desktopSystem.computer.title'), webPreferences: { sandbox: true, contextIsolation: true, javascript: false, spellcheck: false } });
    created.setAlwaysOnTop(true, 'screen-saver');
    // Preserve process type to avoid briefly hiding the main window and Dock.
    created.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    // The page has no scripts. Its two links are the buttons.
    created.webContents.on('will-navigate', (event, url) => {
      event.preventDefault();
      if (url === STOP_URL) actions.stop();
      else if (url === SETTINGS_URL && missing[0]) actions.openSettings(missing[0]);
    });
    return created;
  }

  return {
    show(view) {
      missing = view.kind === 'permission' ? view.missing : [];
      const next = page(view);
      if (win && !win.isDestroyed() && next === shown) return;
      if (!win || win.isDestroyed()) win = open();
      shown = next;
      const target = win;
      void target.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(next)}`).then(() => { if (!target.isDestroyed()) target.showInactive(); }, () => undefined);
      if (!shortcut) {
        try { shortcut = globalShortcut.register(STOP_SHORTCUT, actions.stop); } catch { /* Logged below. */ }
        if (!shortcut) actions.log('computer use stop shortcut not registered');
      }
    },
    hide() {
      if (shortcut) globalShortcut.unregister(STOP_SHORTCUT);
      shortcut = false;
      const old = win;
      win = null;
      shown = '';
      if (old && !old.isDestroyed()) old.destroy();
    },
  };
}
