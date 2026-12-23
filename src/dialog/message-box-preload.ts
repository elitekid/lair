// Expose only initial settings, size reporting and response submission to the Lair confirmation dialog.
import { contextBridge, ipcRenderer } from 'electron';
import type { IpcEventChannel, IpcSendChannel } from '../shared/ipc-channels';

const send = (channel: IpcSendChannel, ...args: unknown[]): void => ipcRenderer.send(channel, ...args);
const onceEvent = (channel: IpcEventChannel, listener: Parameters<typeof ipcRenderer.once>[1]): void => { ipcRenderer.once(channel, listener); };

contextBridge.exposeInMainWorld('lairDialog', {
  onStart: (listener: (message: unknown) => void): void => {
    onceEvent('lair:dialog-start', (_event, message: unknown) => listener(message));
  },
  size: (width: unknown, height: unknown): void => { send('lair:dialog-size', { width, height }); },
  answer: (index: unknown): void => { send('lair:dialog-answer', index); },
});
