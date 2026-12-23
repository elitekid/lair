// Mark wire text on all invoke rejections sent to the renderer.
// main.ts imports this first to wrap ipcMain.handle once before any handlers register.
import { ipcMain } from 'electron';
import { markIpcError } from '../shared/i18n/wire';

const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = ((channel: string, listener: Parameters<typeof ipcMain.handle>[1]) =>
  handle(channel, async (event, ...args) => {
    try { return await listener(event, ...args); } catch (error) { throw markIpcError(error); }
  })) as typeof ipcMain.handle;
