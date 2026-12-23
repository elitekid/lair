// Pass the remote gateway port to the capture page and forward its status reports to the main process.
// This window loads only the bundled capture page. Expose only these two operations.
import { contextBridge, ipcRenderer } from 'electron';
import type { IpcEventChannel, IpcSendChannel } from '../shared/ipc-channels';

const send = (channel: IpcSendChannel, ...args: unknown[]): void => ipcRenderer.send(channel, ...args);
const listenEvent = (channel: IpcEventChannel, listener: Parameters<typeof ipcRenderer.on>[1]): void => { ipcRenderer.on(channel, listener); };

listenEvent('lair:screen-port', event => { window.postMessage('lair-screen-port', '*', event.ports); });
// The page receives the secure desktop BGRX frame port via 'lair-screen-frames-port'.
listenEvent('lair:screen-frames-port', event => { window.postMessage('lair-screen-frames-port', '*', event.ports); });

contextBridge.exposeInMainWorld('lairCaptureHost', {
  report: (message: unknown) => send('lair:screen-capture', message),
});
