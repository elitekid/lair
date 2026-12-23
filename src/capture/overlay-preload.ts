// Expose only start parameters and four signals to the capture picker.
import { contextBridge, ipcRenderer } from 'electron';
import type { IpcEventChannel, IpcSendChannel } from '../shared/ipc-channels';

const send = (channel: IpcSendChannel, ...args: unknown[]): void => ipcRenderer.send(channel, ...args);
const onceEvent = (channel: IpcEventChannel, listener: Parameters<typeof ipcRenderer.once>[1]): void => { ipcRenderer.once(channel, listener); };

contextBridge.exposeInMainWorld('lairOverlay', {
  onStart: (listener: (message: unknown) => void): void => {
    onceEvent('lair:overlay-start', (_event, message: unknown) => listener(message));
  },
  ready: (): void => { send('lair:overlay-ready'); },
  done: (result: unknown): void => { send('lair:overlay-done', result); },
  cancel: (): void => { send('lair:overlay-cancel'); },
  busy: (): void => { send('lair:overlay-busy'); },
  fail: (message: unknown, detail?: unknown): void => { send('lair:overlay-fail', typeof message === 'string' ? message.slice(0, 500).replace(/[\uD800-\uDBFF]$/, '') : '', typeof detail === 'string' ? detail.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '') : ''); },
});
