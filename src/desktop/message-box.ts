import { app, BrowserWindow, dialog, nativeTheme, screen, type IpcMainEvent } from 'electron';
import { join } from 'node:path';
import { uiLanguage } from '../shared/i18n/core';
import { t } from '../shared/i18n/desktop';
import { macDevDockIconPath, windowIconPath } from './app-icon';
import { createIpcRegister } from './ipc-register';
import { testHidden } from './test-hidden';

/** Reuse startupMessageBox's small parent options for native macOS fallback when the custom window fails. */
const MESSAGE_BOX_HOST_OPTIONS: Electron.BrowserWindowConstructorOptions = {
  width: 420, height: 160, resizable: false, minimizable: false, maximizable: false, fullscreenable: false, title: 'Lair', backgroundColor: '#1e1e1e', webPreferences: { sandbox: true, spellcheck: false },
};

// Validate Lair dialog IPC by matching sender webContents to the dialog window.
const ipc = createIpcRegister({ trusted: () => { throw new Error('message box channels use caller checks'); } });
/** main-window.ts supplies brightness, UI style and background on window creation. Use OS brightness for earlier startup failures. */
type DialogTheme = { effective: 'dark' | 'light'; style: string; backgroundColor: string };
let themeOf: (() => DialogTheme) | null = null;
export function useMessageBoxTheme(get: () => DialogTheme): void { themeOf = get; }
export const currentDialogTheme = (): DialogTheme | undefined => themeOf?.();
const READY_TIMEOUT_MS = 4000;
const MIN_WIDTH = 420;
const MAX_WIDTH = 480;

const cancelledAnswer = (options: Electron.MessageBoxOptions): Electron.MessageBoxReturnValue => ({ response: options.cancelId ?? 0, checkboxChecked: false });
const validIndex = (value: unknown, count: number): number | null => (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < count ? value : null);
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

/** Native dialog icon. Packaged macOS builds already use the bundle icon. */
function withAppIcon(options: Electron.MessageBoxOptions): Electron.MessageBoxOptions {
  if (options.icon) return options;
  const icon = windowIconPath() ?? (app.isPackaged ? undefined : macDevDockIconPath());
  return icon ? { ...options, icon } : options;
}

/**
 * Attach the native dialog to a window. Abort via signal on parent close and race cancellation against Electron in case its callback never arrives.
 */
async function attachedMessageBox(win: BrowserWindow, options: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> {
  if (win.isDestroyed()) return cancelledAnswer(options);
  const controller = new AbortController();
  let onClosed = (): void => {};
  const closed = new Promise<Electron.MessageBoxReturnValue>(resolve => {
    onClosed = () => { controller.abort(); resolve(cancelledAnswer(options)); };
    win.once('closed', onClosed);
  });
  const shown = dialog.showMessageBox(win, { ...options, signal: options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal });
  shown.catch(() => { /* Ignore rejection after losing the race. */ });
  try { return await Promise.race([shown, closed]); }
  finally { if (!win.isDestroyed()) win.removeListener('closed', onClosed); }
}

/**
 * Native fallback for unavailable custom dialogs. Parentless macOS dialogs block second-instance replies and can cause forced termination.
 * Attach to an available window or use a small parent sheet on macOS to keep the event loop running. Never show a parentless macOS dialog.
 * Return null if no suitable parent can be created.
 */
async function nativeMessageBox(options: Electron.MessageBoxOptions, owner?: BrowserWindow | null): Promise<Electron.MessageBoxReturnValue | null> {
  const usable = !!owner && !owner.isDestroyed();
  if (usable && owner.isVisible() && !owner.isMinimized()) return attachedMessageBox(owner, options);
  if (process.platform !== 'darwin') return usable ? attachedMessageBox(owner, options) : dialog.showMessageBox(options);
  let host: BrowserWindow | null = null;
  try { host = new BrowserWindow(MESSAGE_BOX_HOST_OPTIONS); }
  catch { /* Fall back to owner below. */ }
  if (host) {
    try { return await attachedMessageBox(host, options); }
    finally { if (!host.isDestroyed()) host.destroy(); }
  }
  if (owner && !owner.isDestroyed()) {
    if (owner.isMinimized()) owner.restore();
    owner.show();
    return attachedMessageBox(owner, options);
  }
  return null;
}

/**
 * Return the custom dialog answer or null for native fallback on creation failure, readiness timeout or renderer loss.
 * finish settles once after clearing the window, timer, IPC and parent close listener. No handler blocks close or before-quit.
 */
function lairMessageBox(options: Electron.MessageBoxOptions, owner?: BrowserWindow | null): Promise<Electron.MessageBoxReturnValue | null> {
  const buttons = options.buttons?.length ? options.buttons : [t('desktop.dialog.ok')];
  const defaultId = validIndex(options.defaultId, buttons.length) ?? 0;
  // Ignore localized labels. Without an explicit cancel ID, use 0 for a single button or the first nondefault button to avoid confirming the default on Esc.
  const cancelId = validIndex(options.cancelId, buttons.length) ?? (buttons.length === 1 || defaultId !== 0 ? 0 : 1);
  const cancelled: Electron.MessageBoxReturnValue = { response: cancelId, checkboxChecked: false };
  if (options.signal?.aborted) return Promise.resolve(cancelled);
  const parent = owner && !owner.isDestroyed() && owner.isVisible() && !owner.isMinimized() ? owner : null;

  return new Promise(resolve => {
    let win: BrowserWindow | null = null;
    let settled = false;
    let shown = false;
    let timer: NodeJS.Timeout | null = null;
    const stops: Array<() => void> = [];

    const finish = (result: Electron.MessageBoxReturnValue | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      for (const stop of stops) stop();
      if (win && !win.isDestroyed()) win.destroy();
      resolve(result);
    };

    try {
      const display = parent ? screen.getDisplayMatching(parent.getBounds()) : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      const icon = windowIconPath();
      const theme = themeOf?.();
      // A disabled parent during close preparation can leave a macOS modal sheet queued behind the blocking sheet. Use a nonmodal window.
      win = new BrowserWindow({ show: false, frame: false, width: MIN_WIDTH, height: 160, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
        title: 'Lair', backgroundColor: theme?.backgroundColor ?? (nativeTheme.shouldUseDarkColors ? '#0d1117' : '#f9f9f7'), ...(icon ? { icon } : {}), ...(parent ? { parent, modal: parent.isEnabled() } : {}),
        webPreferences: { preload: join(__dirname, '../dialog/message-box-preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false } });
      const dialogWindow = win;
      dialogWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      dialogWindow.webContents.on('will-navigate', event => event.preventDefault());
      dialogWindow.webContents.on('render-process-gone', () => finish(null));
      dialogWindow.webContents.on('did-fail-load', (_event, _code, _description, _url, isMainFrame) => { if (isMainFrame) finish(null); });
      dialogWindow.on('closed', () => finish(cancelled));

      const mine = (event: IpcMainEvent): boolean => !dialogWindow.isDestroyed() && event.sender === dialogWindow.webContents;
      const place = (width: number, height: number): void => {
        const area = display.workArea;
        const w = Math.min(Math.max(Math.round(width), MIN_WIDTH), MAX_WIDTH, area.width);
        const h = Math.min(Math.ceil(height), area.height);
        dialogWindow.setContentSize(w, h);
        const anchor = parent && !parent.isDestroyed() ? parent.getBounds() : area;
        const x = Math.min(Math.max(Math.round(anchor.x + (anchor.width - w) / 2), area.x), area.x + area.width - w);
        const y = Math.min(Math.max(Math.round(anchor.y + (anchor.height - h) / 2), area.y), area.y + area.height - h);
        // Show even if positioning is unavailable, e.g. on Wayland.
        try { dialogWindow.setPosition(x, y); } catch { /* Keep OS placement. */ }
      };
      stops.push(
        ipc.on('lair:dialog-size', (_event, value: unknown) => {
          if (settled || dialogWindow.isDestroyed()) return;
          const { width, height } = (value && typeof value === 'object' ? value : {}) as { width?: unknown; height?: unknown };
          if (!positive(width) || !positive(height)) return;
          place(width, height);
          if (shown) return;
          shown = true;
          if (timer) { clearTimeout(timer); timer = null; }
          // Hidden tests retain the window and reply channel for CDP without showing it.
          if (!testHidden()) {
            dialogWindow.show();
            dialogWindow.webContents.focus();
          }
        }, mine),
        ipc.on('lair:dialog-answer', (_event, index: unknown) => {
          const response = validIndex(index, buttons.length);
          if (response !== null) finish({ response, checkboxChecked: false });
        }, mine),
      );
      if (parent) {
        const onParentClosed = (): void => finish(cancelled);
        parent.once('closed', onParentClosed);
        stops.push(() => { if (!parent.isDestroyed()) parent.removeListener('closed', onParentClosed); });
      }
      if (options.signal) {
        const signal = options.signal;
        const onAbort = (): void => finish(cancelled);
        signal.addEventListener('abort', onAbort);
        stops.push(() => signal.removeEventListener('abort', onAbort));
      }
      timer = setTimeout(() => finish(null), READY_TIMEOUT_MS);
      dialogWindow.loadFile(join(__dirname, '../dialog/message-box.html')).then(() => {
        if (settled || dialogWindow.isDestroyed()) return;
        dialogWindow.webContents.send('lair:dialog-start', { message: options.message, detail: options.detail ?? '', buttons, defaultId, cancelId, type: options.type ?? 'none', lang: uiLanguage(),
          ...(theme ? { theme: theme.effective, uiStyle: theme.style } : {}) });
      }).catch(() => finish(null));
    } catch {
      finish(null);
    }
  });
}

/** Try the custom window then native fallback. Return null if both fail. Skip native fallback in hidden tests. */
async function showMessageBox(options: Electron.MessageBoxOptions, owner?: BrowserWindow | null): Promise<Electron.MessageBoxReturnValue | null> {
  const lair = await lairMessageBox(options, owner);
  if (lair || testHidden()) return lair;
  return nativeMessageBox(withAppIcon(options), owner);
}

/**
 * Prefer a custom confirmation window, modal with a visible parent or standalone to keep the macOS event loop responsive.
 * Fall back to a native dialog and return cancellation if neither can be shown.
 */
export async function ownedMessageBox(options: Electron.MessageBoxOptions, owner?: BrowserWindow | null): Promise<Electron.MessageBoxReturnValue> {
  const answer = await showMessageBox(options, owner);
  if (answer) return answer;
  console.error(`Lair 확인 상자: 붙일 창이 없어 취소로 돌려(${options.message})`);
  return cancelledAnswer(options);
}

/** On startup failure, exit if no parent or fallback is available. A parentless dialog would block shutdown signals. */
export async function startupMessageBox(options: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> {
  const answer = await showMessageBox(options);
  if (answer) return answer;
  console.error(`Lair startup dialog skipped: 붙일 창을 만들지 못했어 · ${options.message}${options.detail ? ` · ${options.detail}` : ''}`);
  app.exit(1);
  return await new Promise<never>(() => undefined);
}
