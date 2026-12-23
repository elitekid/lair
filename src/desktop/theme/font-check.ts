/**
 * Check once whether Chromium can load the font through OTS. Create a hidden window on demand and destroy it after validation.
 * The sandboxed about:blank window has no Node access and opens no files or network connections. Its preload receives raw bytes for FontFace without base64 or script copies.
 * Serialize concurrent checks to avoid the memory cost of overlapping windows.
 */
import { BrowserWindow, ipcMain } from 'electron';
import { join } from 'node:path';
import type { FontLoads } from './font-import';

const TIMEOUT_MS = 15_000;
let chain: Promise<unknown> = Promise.resolve();

async function loadsOnce(bytes: Uint8Array): Promise<boolean> {
  const win = new BrowserWindow({
    show: false, width: 64, height: 64, skipTaskbar: true,
    webPreferences: { preload: join(__dirname, 'theme/font-check-preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, javascript: true, backgroundThrottling: false },
  });
  const contents = win.webContents;
  let listener: ((event: Electron.IpcMainEvent, ok: unknown) => void) | null = null;
  const timer = setTimeout(() => { if (!win.isDestroyed()) win.destroy(); }, TIMEOUT_MS);
  try {
    const answer = new Promise<boolean>(resolve => {
      listener = (event, ok) => { if (event.sender === contents) resolve(ok === true); };
      ipcMain.on('lair-font-check:result', listener);
      win.once('closed', () => resolve(false));
    });
    // Block navigation and new windows.
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', event => event.preventDefault());
    await win.loadURL('about:blank');
    contents.send('lair-font-check:bytes', bytes);
    return await answer;
  } catch { return false; } finally {
    clearTimeout(timer);
    if (listener) ipcMain.removeListener('lair-font-check:result', listener);
    if (!win.isDestroyed()) win.destroy();
  }
}

export const checkFontLoads: FontLoads = bytes => {
  const run = chain.then(() => loadsOnce(bytes), () => loadsOnce(bytes));
  chain = run.catch(() => undefined);
  return run;
};
