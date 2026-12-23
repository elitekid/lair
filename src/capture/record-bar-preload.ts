// Expose only main-process messages and six signals to the recording bar. Only retry uses a dedicated channel (record-retry).
// Reuse overlay channels for started (ready), stopping (busy), done (bundle or null under one second), cancel (discard after save failure) and fail.
import { contextBridge, ipcRenderer } from 'electron';
import type { IpcEventChannel, IpcSendChannel } from '../shared/ipc-channels';

const send = (channel: IpcSendChannel, ...args: unknown[]): void => ipcRenderer.send(channel, ...args);
const listen = (channel: IpcEventChannel, listener: Parameters<typeof ipcRenderer.on>[1]): void => { ipcRenderer.on(channel, listener); };

contextBridge.exposeInMainWorld('lairRecordBar', {
  onMessage: (listener: (message: unknown) => void): void => {
    listen('lair:overlay-start', (_event, message: unknown) => listener(message));
  },
  started: (): void => { send('lair:overlay-ready'); },
  stopping: (): void => { send('lair:overlay-busy'); },
  done: (bundle: unknown): void => { send('lair:overlay-done', bundle); },
  // The main process accepts retries only while awaiting a decision after a failed save.
  retry: (): void => { send('lair:record-retry'); },
  cancel: (): void => { send('lair:overlay-cancel'); },
  fail: (message: unknown, detail?: unknown): void => { send('lair:overlay-fail', typeof message === 'string' ? message.slice(0, 500).replace(/[\uD800-\uDBFF]$/, '') : '', typeof detail === 'string' ? detail.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '') : ''); },
});
