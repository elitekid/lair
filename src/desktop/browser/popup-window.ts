// Small windows for page popups with window options, e.g. identity checks and payments. Each shows the tab's own view under an address bar.
// The tab stays in the tab table but not in the tab strip until it moves to the panel.
import { BrowserWindow, nativeTheme, screen, WebContentsView, type Rectangle, type WebContents } from 'electron';
import { join } from 'node:path';
import type { IpcEventChannel } from '../../shared/ipc-channels';
import type { PreviewBrowserTabKey, PreviewTab } from '../../shared/preview-tab';
import { t } from '../../shared/i18n/browser';
import { uiLanguage } from '../../shared/i18n/core';
import { windowIconPath } from '../app-icon';
import { currentDialogTheme } from '../message-box';
import { bindScreenPage } from '../targets/screen-page';
import { testHidden } from '../test-hidden';
import { tableAction } from './page-basics';

/** Size and position requested by the page. */
export interface PopupSize { width: number; height: number; x?: number; y?: number }

export interface PopupWindowTab {
  view: WebContentsView;
  closed: boolean;
  shown: boolean;
  covered: boolean;
  parked: boolean;
  lastBounds: Rectangle | null;
  lastSize: { width: number; height: number } | null;
  info: PreviewTab;
}

export interface PopupWindowDeps<T extends PopupWindowTab> {
  /** Window hosting the panel views. Small windows belong to it. */
  host(): BrowserWindow;
  /** Confirmed teardown closes the windows and keeps the tabs. */
  ending(): boolean;
  snapshot(tab: T): PreviewTab;
  /** Notify the UI of this window only, not remote screens. */
  send(channel: IpcEventChannel, payload: unknown): void;
  /** Are there saved logins for this page? Only the panel can fill them. */
  fillable(tab: T): boolean;
  applyLayout(tab: T): void;
  setViewVisible(tab: T, visible: boolean): void;
  answer(tab: T, accept: boolean, text: string | undefined, seq: number | undefined): Promise<void>;
  /** The person closed the window. */
  closed(tab: T): void;
  /** The tab moved to the panel. Place it in the strip. */
  joined(tab: T): void;
  log(line: string): void;
}

interface PopupWindow { win: BrowserWindow; shell: WebContentsView; ready: boolean; asking: boolean }

const BAR_HEIGHT = 36;
const MIN_WIDTH = 240;
const MIN_HEIGHT = 100 + BAR_HEIGHT;
/** These keys act on the panel, which does not show this tab. */
const PANEL_ACTIONS = new Set(['address', 'new-tab', 'next-tab', 'previous-tab', 'select-tab']);
const PANEL_KEYS = new Set(['f', 'g', 'd']);
const PANEL_SHIFT_KEYS = new Set(['c', 't']);

/** Shrink to the display and keep the whole window on it. */
function fit(bounds: Rectangle, area: Rectangle): Rectangle {
  const width = Math.min(Math.max(bounds.width, MIN_WIDTH), area.width);
  const height = Math.min(Math.max(bounds.height, MIN_HEIGHT), area.height);
  return {
    x: Math.round(Math.min(Math.max(bounds.x, area.x), area.x + area.width - width)),
    y: Math.round(Math.min(Math.max(bounds.y, area.y), area.y + area.height - height)),
    width: Math.round(width), height: Math.round(height),
  };
}

export function createPopupWindows<T extends PopupWindowTab>(deps: PopupWindowDeps<T>) {
  const windows = new Map<T, PopupWindow>();
  const windowOf = (tab: T): BrowserWindow | undefined => windows.get(tab)?.win;
  const frontContents = (tab: T, { shell, asking }: PopupWindow): WebContents => (asking ? shell : tab.view).webContents;

  /** Is the person in the panel window or in one of the small windows? */
  const inUse = (): boolean => deps.host().isFocused() || [...windows.values()].some(({ win }) => !win.isDestroyed() && win.isFocused());

  /** Show a listed tab in the panel, whichever tab is on screen. */
  function select(tab: T, asked: boolean, focus: boolean): void {
    const event: PreviewBrowserTabKey = { tabId: tab.info.id, action: 'show-tab', asked };
    deps.send('lair:browser-tab-key', event);
    if (asked && focus && !testHidden()) deps.host().focus();
  }

  function layout(tab: T, { win, shell }: PopupWindow): void {
    if (win.isDestroyed()) return;
    const { width, height } = win.getContentBounds();
    shell.setBounds({ x: 0, y: 0, width, height });
    tab.lastSize = { width, height: Math.max(1, height - BAR_HEIGHT) };
    tab.lastBounds = { x: 0, y: BAR_HEIGHT, ...tab.lastSize };
    deps.applyLayout(tab);
  }

  function focusPage(tab: T, entry: PopupWindow): void {
    const contents = frontContents(tab, entry);
    if (!contents.isDestroyed()) contents.focus();
  }

  /** Send the current address, title, notice and dialog. Return false when the tab belongs to the panel. */
  function paint(tab: T): boolean {
    const entry = windows.get(tab);
    if (!entry || entry.win.isDestroyed()) return false;
    const info = deps.snapshot(tab);
    // Only the panel can ask about site permissions and certificates.
    if (info.permission || info.certificate) { toPanel(tab, entry.win.isFocused()); return false; }
    entry.win.setTitle(info.title || info.url);
    const asking = Boolean(info.dialog);
    if (entry.asking !== asking) {
      entry.asking = asking;
      // The transparent shell covers the live page while its dialog is up.
      entry.win.contentView.addChildView(asking ? entry.shell : tab.view);
      if (entry.win.isFocused()) focusPage(tab, entry);
    }
    if (entry.ready) {
      const theme = currentDialogTheme();
      entry.shell.webContents.send('lair:popup-window', { url: info.url, notice: info.notice || (deps.fillable(tab) ? t('browser.popupWindow.fillInTab') : ''), dialog: info.dialog ?? null, lang: uiLanguage(),
        theme: theme?.effective ?? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light'), uiStyle: theme?.style ?? 'main' });
    }
    return true;
  }

  /** Forget the window without closing the tab. */
  function drop(tab: T): void {
    const entry = windows.get(tab);
    if (!entry) return;
    windows.delete(tab);
    if (!entry.shell.webContents.isDestroyed()) entry.shell.webContents.close({ waitForBeforeUnload: false });
    if (!entry.win.isDestroyed()) entry.win.destroy();
  }

  /** Continue as an ordinary tab in the panel. asked is false when the page caused it while the person was elsewhere. */
  function toPanel(tab: T, asked: boolean): void {
    const focus = inUse();
    deps.host().contentView.addChildView(tab.view);
    tab.shown = false;
    deps.setViewVisible(tab, false);
    drop(tab);
    deps.joined(tab);
    deps.send('lair:browser-tab', deps.snapshot(tab));
    select(tab, asked, focus);
  }

  function act(tab: T, value: unknown): void {
    const entry = windows.get(tab);
    const { kind, accept, text, seq } = (value && typeof value === 'object' ? value : {}) as { kind?: unknown; accept?: unknown; text?: unknown; seq?: unknown };
    if (!entry) return;
    if (kind === 'ready') { entry.ready = true; paint(tab); }
    else if (kind === 'join') toPanel(tab, true);
    else if (kind === 'answer' && tab.info.dialog) deps.answer(tab, accept === true, typeof text === 'string' ? text : undefined, typeof seq === 'number' ? seq : undefined).catch(error => deps.log(`popup window dialog answer failed · ${(error as Error)?.message ?? error}`));
  }

  /** Move a new popup tab into its own window. Return false to keep it in the panel. */
  function open(tab: T, size: PopupSize): boolean {
    const parent = deps.host();
    const focus = inUse();
    let win: BrowserWindow | null = null;
    try {
      const area = screen.getDisplayMatching(parent.getBounds()).workArea;
      const theme = currentDialogTheme();
      const icon = windowIconPath();
      win = new BrowserWindow({ show: false, parent, useContentSize: true, width: Math.max(size.width, MIN_WIDTH), height: Math.max(size.height + BAR_HEIGHT, MIN_HEIGHT), minWidth: MIN_WIDTH, minHeight: MIN_HEIGHT,
        minimizable: false, fullscreenable: false, title: 'Lair', backgroundColor: theme?.backgroundColor ?? (nativeTheme.shouldUseDarkColors ? '#0d1117' : '#f9f9f7'), ...(icon ? { icon } : {}), webPreferences: { sandbox: true, spellcheck: false } });
      const shell = new WebContentsView({ webPreferences: { preload: join(__dirname, '../dialog/popup-window-preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false } });
      const entry: PopupWindow = { win, shell, ready: false, asking: false };
      const outer = win.getBounds();
      const over = parent.getBounds();
      win.setBounds(fit({ width: outer.width, height: outer.height, x: size.x ?? over.x + (over.width - outer.width) / 2, y: size.y ?? over.y + (over.height - outer.height) / 2 }, area));
      if (process.platform !== 'darwin') win.removeMenu();
      shell.setBackgroundColor('#00000000');
      shell.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      shell.webContents.on('will-navigate', event => event.preventDefault());
      shell.webContents.on('before-input-event', (event, input) => { key(tab, event, input); });
      shell.webContents.ipc.on('lair:popup-window-act', (_event, value: unknown) => act(tab, value));
      win.contentView.addChildView(shell);
      win.contentView.addChildView(tab.view);
      bindScreenPage(win, shell.webContents);
      windows.set(tab, entry);
      win.on('resize', () => layout(tab, entry));
      win.on('focus', () => focusPage(tab, entry));
      win.on('closed', () => {
        if (windows.get(tab) !== entry) return;
        if (deps.ending()) { drop(tab); return; }
        deps.closed(tab);
        deps.send('lair:browser-tab', { id: tab.info.id, closed: true });
      });
      // window.resizeTo and moveTo.
      tab.view.webContents.on('content-bounds-updated', (_event, bounds) => {
        if (windows.get(tab) === entry && !entry.win.isDestroyed()) entry.win.setBounds(fit(bounds, screen.getDisplayMatching(bounds).workArea));
      });
      tab.shown = true;
      tab.covered = false;
      tab.parked = false;
      layout(tab, entry);
      deps.setViewVisible(tab, true);
      shell.webContents.loadFile(join(__dirname, '../dialog/popup-window.html')).catch(error => deps.log(`popup window page load failed · ${(error as Error)?.message ?? error}`));
      if (!testHidden()) {
        if (focus) { win.show(); focusPage(tab, entry); } else win.showInactive();
      }
      return true;
    } catch (error) {
      deps.log(`popup window failed · opened as a tab · ${(error as Error)?.message ?? error}`);
      tab.shown = false;
      if (!parent.isDestroyed()) parent.contentView.addChildView(tab.view);
      deps.setViewVisible(tab, false);
      if (windows.has(tab)) drop(tab); else if (win && !win.isDestroyed()) win.destroy();
      return false;
    }
  }

  /** Close with the close-tab key and swallow keys meant for the panel. Return true when handled. */
  function key(tab: T, event: { preventDefault(): void }, input: Electron.Input): boolean {
    const entry = windows.get(tab);
    if (!entry || input.type !== 'keyDown') return false;
    const mac = process.platform === 'darwin';
    const action = tableAction(input, mac)?.action;
    const letter = !input.alt && (mac ? input.meta : input.control) ? input.key.toLowerCase() : '';
    if (action === 'close-tab') { event.preventDefault(); entry.win.close(); return true; }
    if (!(action && PANEL_ACTIONS.has(action)) && !PANEL_KEYS.has(letter) && !(input.shift && PANEL_SHIFT_KEYS.has(letter))) return false;
    event.preventDefault();
    return true;
  }

  /** Bring forward a window whose name the opener reused, or a panel tab that a person opened from a small window. */
  function front(tab: T, opener: T | undefined): void {
    const win = windowOf(tab);
    if (!win) {
      if (tab.info.raised && opener && windows.has(opener)) select(tab, true, inUse());
      return;
    }
    if (win.isDestroyed() || testHidden()) return;
    if (inUse()) win.show(); else win.moveTop();
  }

  /** Show a newly opened popup in its window or in the panel. */
  function announce(tab: T, opener: T | undefined): void {
    if (paint(tab)) return;
    deps.send('lair:browser-tab', deps.snapshot(tab));
    front(tab, opener);
  }

  /** Follow the panel to another window. */
  function reparent(target: BrowserWindow): void {
    for (const { win } of windows.values()) if (!win.isDestroyed()) win.setParentWindow(target);
  }

  return { has: (tab: T): boolean => windows.has(tab), windowOf, open, announce, paint, drop, key, front, reparent };
}
